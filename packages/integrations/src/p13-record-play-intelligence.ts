import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { detectUnredactedSecrets } from '@ape/policy';
import {
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  JourneyIRSchema,
  JourneyValidationReportSchema,
  P13_JOURNEY_IR_VERSION,
  TestDataPlanSchema,
  atomicWriteJson,
  type BusinessTransaction,
  type CorrelationPlan,
  type CorrelationRule,
  type DataDependencyEdge,
  type DynamicValueCandidate,
  type EvidenceReference,
  type FalsePositiveCandidate,
  type InjectionTarget,
  type JourneyApiDependency,
  type JourneyBrowserActionRef,
  type JourneyCorrelationCandidate,
  type JourneyCorrelationCategory,
  type JourneyIR,
  type JourneyStep,
  type JourneyStepAssertion,
  type JourneyTestDataRequirement,
  type JourneyValidationIssue,
  type JourneyValidationReport,
  type JourneyWorkflowStage,
  type ParameterizationRule,
  type RecordedHttpRequest,
  type RecordedHttpResponse,
  type TestDataBinding,
  type TestDataCleanupPolicy,
  type TestDataDatasetArtifact,
  type TestDataPlan,
} from '@ape/shared';
import type { RecordingBundle } from './intelligent-recorder.js';
import { validateJourneyIR } from './journey-intelligence.js';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function safeId(input: string, fallback: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

function safeVarName(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function tryParseJsonObject(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

interface ExtractedJsonField {
  key: string;
  jsonPath: string;
  value: string;
}

function flattenJsonPrimitives(
  obj: unknown,
  prefix = '$',
  results: ExtractedJsonField[] = [],
): ExtractedJsonField[] {
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      if (idx < 5) {
        flattenJsonPrimitives(item, `${prefix}[${idx}]`, results);
      }
    });
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const nextPath = `${prefix}.${k}`;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        results.push({ key: k, jsonPath: nextPath, value: String(v) });
      } else if (v && typeof v === 'object') {
        flattenJsonPrimitives(v, nextPath, results);
      }
    }
  }
  return results;
}

function classifyDynamicCategory(fieldName: string): JourneyCorrelationCategory {
  const lower = fieldName.toLowerCase();
  if (lower.includes('csrf') || lower.includes('xsrf')) return 'csrf_token';
  if (lower.includes('refresh')) return 'refresh_token';
  if (
    lower.includes('jwt') ||
    lower.includes('access_token') ||
    lower.includes('accesstoken') ||
    lower === 'token'
  ) {
    return 'jwt_access_token';
  }
  if (lower.includes('session') || lower === 'sid' || lower === 'jsessionid') return 'session_id';
  if (lower.includes('customer')) return 'customer_id';
  if (lower.includes('account')) return 'account_id';
  if (
    lower.includes('transaction') ||
    lower.includes('payment') ||
    lower === 'txnid' ||
    lower === 'txid'
  ) {
    return 'transaction_id';
  }
  if (lower.includes('claim')) return 'claim_id';
  if (lower.includes('workflow') || lower.includes('reference') || lower.includes('ref')) {
    return 'workflow_ref';
  }
  if (lower.endsWith('id') || lower.endsWith('_id')) return 'resource_id';
  return 'other';
}

function mapCategoryToRuleKind(category: JourneyCorrelationCategory): CorrelationRule['kind'] {
  switch (category) {
    case 'csrf_token':
      return 'csrf_token';
    case 'session_id':
      return 'session_cookie';
    case 'jwt_access_token':
    case 'refresh_token':
      return 'auth_token';
    case 'customer_id':
    case 'account_id':
    case 'transaction_id':
    case 'claim_id':
    case 'resource_id':
    case 'workflow_ref':
      return 'entity_id';
    default:
      return 'custom';
  }
}

function mapCategoryToDynamicKind(
  category: JourneyCorrelationCategory,
): DynamicValueCandidate['kind'] {
  switch (category) {
    case 'csrf_token':
      return 'csrf_token';
    case 'session_id':
      return 'session_cookie';
    case 'jwt_access_token':
    case 'refresh_token':
      return 'auth_token';
    case 'customer_id':
    case 'account_id':
    case 'transaction_id':
    case 'claim_id':
    case 'resource_id':
    case 'workflow_ref':
      return 'entity_id';
    default:
      return 'body_field';
  }
}

function inferTransactionCategory(req: RecordedHttpRequest): BusinessTransaction['category'] {
  const lower = req.path.toLowerCase();
  if (req.apiCategory === 'auth' || /\/(auth|login|csrf|token|session|refresh)/.test(lower)) {
    return 'authentication';
  }
  if (/search|query|find/.test(lower) || Object.keys(req.queryParams).length > 0) {
    return 'search';
  }
  if (/payment|transaction|checkout|cart|transfer|submit|order|claim/.test(lower)) {
    return 'cart_checkout';
  }
  if (/account|customer|profile|user/.test(lower)) {
    return req.normalizedPath.includes('{id}') || req.normalizedPath.includes('{uuid}')
      ? 'detail_view'
      : 'account_management';
  }
  if (/health|status|ready/.test(lower)) {
    return 'health_check';
  }
  return 'general_api';
}

function stageLabelForCategory(cat: BusinessTransaction['category'], fallbackPath: string): string {
  switch (cat) {
    case 'authentication':
      return 'Authentication & Session Setup';
    case 'search':
      return 'Search & Lookup';
    case 'detail_view':
      return 'Entity Detail Retrieval';
    case 'cart_checkout':
      return 'Business Transaction Execution';
    case 'account_management':
      return 'Account & Customer Management';
    case 'health_check':
      return 'Health Verification';
    default:
      return `API Operation (${fallbackPath})`;
  }
}

function isDynamicIdLikeValue(val: string): boolean {
  if (!val || val === '[REDACTED]' || val.length < 3 || val.length > 128) return false;
  if (
    /^(true|false|null|ok|success|completed|pending|usd|eur|gbp|get|post|put|delete)$/i.test(val)
  ) {
    return false;
  }
  // Matches IDs like cust-1001, acct-9001, txn-2026-01, clm-44, UUIDs, numeric IDs >= 3 digits
  return (
    /^[a-z]{2,12}[-_][a-z0-9_-]{2,}$/i.test(val) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
    /^\d{3,}$/.test(val)
  );
}

function isBusinessStateKey(key: string): boolean {
  return /^(status|state|verified|authenticated|completed|approved|result|decision)$/i.test(key);
}

export interface BuildJourneyFromRecordingOptions {
  journeyId?: string;
  journeyName?: string;
  authCredentialRefNames?: string[];
  includeNavigationHtmlSteps?: boolean;
}

/**
 * P13.2 Canonical Journey IR Builder.
 * Transforms a sanitized P13.1 RecordingBundle into a fully traceable,
 * engine-independent Canonical Journey IR (`irVersion: '2.0.0'`).
 * Never compiles directly from raw HAR or raw events.
 */
export function buildJourneyIRFromRecording(
  bundle: RecordingBundle,
  options: BuildJourneyFromRecordingOptions = {},
): JourneyIR {
  const now = new Date().toISOString();
  const responseByReqId = new Map<string, RecordedHttpResponse>();
  for (const res of bundle.networkResponses) {
    responseByReqId.set(res.requestId, res);
  }
  const actionById = new Map(bundle.browserActions.map((a) => [a.id, a]));

  const includeHtml = options.includeNavigationHtmlSteps ?? false;
  const workflowRequests = bundle.networkRequests.filter((req) => {
    if (req.apiCategory === 'static') return false;
    if (!includeHtml && req.apiCategory === 'navigation') return false;
    return true;
  });

  // If recording only had navigation requests (e.g. simple HTML exploration), keep them
  const selectedRequests =
    workflowRequests.length > 0
      ? workflowRequests
      : bundle.networkRequests.filter((req) => req.apiCategory !== 'static');

  if (selectedRequests.length === 0) {
    throw new Error(
      `Recording "${bundle.recording.recordingId}" contains zero non-static HTTP requests; cannot build Canonical Journey IR.`,
    );
  }

  const baseUrlObj = new URL(bundle.recording.startUrl);
  const baseUrl = baseUrlObj.origin;

  const steps: JourneyStep[] = [];
  const stepByReqId = new Map<string, JourneyStep>();
  const reqByStepId = new Map<string, RecordedHttpRequest>();
  const resByStepId = new Map<string, RecordedHttpResponse>();

  const stagesByKey = new Map<string, JourneyWorkflowStage>();
  const transactionsByKey = new Map<string, BusinessTransaction>();
  const observedCookies = new Set<string>();

  let loginStepId: string | undefined;
  let csrfStepId: string | undefined;
  let refreshStepId: string | undefined;
  let detectedAuthMechanism = 'none';

  selectedRequests.forEach((req, index) => {
    const res = responseByReqId.get(req.id);
    const action = req.initiatorActionId ? actionById.get(req.initiatorActionId) : undefined;
    const stepId = `step-${String(index + 1).padStart(2, '0')}-${safeId(
      `${req.method}-${req.normalizedPath}`,
      `op-${index + 1}`,
    ).slice(0, 32)}`;

    const txCat = inferTransactionCategory(req);
    const txId = `tx-${safeId(txCat, 'general')}`;
    const stageName = stageLabelForCategory(txCat, req.normalizedPath);

    const existingTx = transactionsByKey.get(txId);
    if (existingTx) {
      existingTx.stepIds.push(stepId);
    } else {
      transactionsByKey.set(txId, {
        id: txId,
        name: stageName,
        category: txCat,
        stepIds: [stepId],
        critical: txCat === 'authentication' || txCat === 'cart_checkout',
        slaP95Ms: txCat === 'cart_checkout' ? 1500 : 1000,
      });
    }

    const existingStage = stagesByKey.get(txId);
    if (existingStage) {
      existingStage.stepIds.push(stepId);
    } else {
      stagesByKey.set(txId, {
        id: `stage-${txId}`,
        name: stageName,
        description: `Grouped workflow stage for ${txCat.replace(/_/g, ' ')}`,
        stepIds: [stepId],
      });
    }

    // Track auth & session cookies
    for (const cookieName of Object.keys(req.cookies)) {
      observedCookies.add(cookieName);
    }
    for (const sc of res?.setCookies ?? []) {
      observedCookies.add(sc.name);
    }

    const hasAuthHeader = Boolean(req.headers['authorization']);
    const hasSessionCookie = Object.keys(req.cookies).some((c) => /sess|sid|auth|token/i.test(c));
    const requiresAuth = req.apiCategory !== 'auth' && (hasAuthHeader || hasSessionCookie);

    const lowerPath = req.path.toLowerCase();
    if (/csrf|xsrf/.test(lowerPath) && !csrfStepId) {
      csrfStepId = stepId;
    }
    if (
      /\/(login|signin|auth\/token|oauth\/token)/.test(lowerPath) &&
      req.method === 'POST' &&
      !loginStepId
    ) {
      loginStepId = stepId;
      detectedAuthMechanism =
        hasAuthHeader || (res?.body?.includes('accessToken') ?? false)
          ? 'bearer_jwt_and_session'
          : 'session_cookie';
    }
    if (/refresh/.test(lowerPath) && !refreshStepId) {
      refreshStepId = stepId;
    }
    if (detectedAuthMechanism === 'none' && hasAuthHeader) {
      detectedAuthMechanism = 'bearer_jwt';
    } else if (detectedAuthMechanism === 'none' && hasSessionCookie) {
      detectedAuthMechanism = 'session_cookie';
    }

    // Build deterministic HTTP & business state assertions from recorded responses
    const expectedStatus = res?.status ?? 200;
    const assertions: JourneyStepAssertion[] = [{ kind: 'status_in', expected: [expectedStatus] }];
    if (res?.contentType?.toLowerCase().includes('json')) {
      assertions.push({ kind: 'content_type_contains', expected: 'application/json' });
      const parsedRes = tryParseJsonObject(res.body);
      if (parsedRes) {
        const flat = flattenJsonPrimitives(parsedRes);
        let addedBusinessAssertions = 0;
        for (const item of flat) {
          if (
            isBusinessStateKey(item.key) &&
            item.value !== '[REDACTED]' &&
            addedBusinessAssertions < 2
          ) {
            assertions.push({
              kind: 'business_state_equals',
              path: item.jsonPath,
              expected: item.value,
            });
            addedBusinessAssertions += 1;
          }
        }
        // Assert key ID presence if returned
        const firstIdField = flat.find(
          (f) =>
            /(id|token|status|customer|account|transaction|claim)$/i.test(f.key) &&
            f.jsonPath.split('.').length <= 3,
        );
        if (firstIdField && !assertions.some((a) => a.path === firstIdField.jsonPath)) {
          assertions.push({
            kind: 'json_field_exists',
            path: firstIdField.jsonPath,
            expected: firstIdField.key,
          });
        }
      }
    }

    // Sanitize step headers (drop host/content-length/cookie which JMeter/k6 CookieManager handles)
    const stepHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(req.headers)) {
      const lhk = hk.toLowerCase();
      if (
        lhk === 'host' ||
        lhk === 'content-length' ||
        lhk === 'cookie' ||
        lhk === 'connection' ||
        lhk === 'accept-encoding' ||
        lhk === 'user-agent'
      ) {
        continue;
      }
      stepHeaders[lhk] = hv;
    }

    const step: JourneyStep = {
      id: stepId,
      order: index + 1,
      name: action
        ? `${action.label} (${req.method} ${req.normalizedPath})`
        : `${req.method} ${req.normalizedPath}`,
      transactionId: txId,
      method: req.method,
      path: req.path,
      normalizedPath: req.normalizedPath,
      queryParams: { ...req.queryParams },
      headers: stepHeaders,
      ...(req.body !== undefined ? { requestBodyTemplate: req.body } : {}),
      ...(req.contentType ? { contentType: req.contentType } : {}),
      expectedStatuses: [expectedStatus],
      requiresAuth,
      ...(hasAuthHeader
        ? { authTokenKind: 'bearer_jwt' }
        : hasSessionCookie
          ? { authTokenKind: 'session_cookie' }
          : {}),
      isStateChanging: req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS',
      dependsOnStepIds: index > 0 && steps[index - 1] ? [steps[index - 1]?.id ?? ''] : [],
      thinkTimeMs: index === 0 ? 0 : 500,
      assertions,
      evidenceIds: [req.id, ...(res ? [res.id] : [])],
      apiCategory: req.apiCategory,
      ...(action ? { businessActionLabel: action.label } : {}),
      sourceTraceability: {
        recordingId: bundle.recording.recordingId,
        browserActionIds: req.initiatorActionId ? [req.initiatorActionId] : [],
        requestIds: [req.id],
        responseIds: res ? [res.id] : [],
        provenance: 'recorded_fact',
      },
    };

    steps.push(step);
    stepByReqId.set(req.id, step);
    reqByStepId.set(step.id, req);
    if (res) resByStepId.set(step.id, res);
  });

  // Discover dynamic values & producer-consumer correlation candidates across all 8 fields
  const correlationCandidates: JourneyCorrelationCandidate[] = [];
  const dynamicValues: DynamicValueCandidate[] = [];
  const dependencies: JourneyApiDependency[] = [];
  const seenCandidateVars = new Set<string>();

  // Index produced values by earlier steps
  interface ProducedEntry {
    stepId: string;
    reqId: string;
    key: string;
    category: JourneyCorrelationCategory;
    location: 'json_body' | 'header' | 'cookie' | 'html_form' | 'regex_body';
    expression: string;
    extractionMethod: 'jsonpath' | 'regex' | 'header' | 'cookie';
    value?: string;
    isRedactedToken: boolean;
  }

  const producedEntries: ProducedEntry[] = [];

  for (const step of steps) {
    const res = resByStepId.get(step.id);
    const req = reqByStepId.get(step.id);
    if (!res || !req) continue;

    // 1. Set-Cookie producers (session IDs & CSRF cookies)
    for (const sc of res.setCookies) {
      const cat = classifyDynamicCategory(sc.name);
      if (
        cat === 'csrf_token' ||
        cat === 'session_id' ||
        /sess|sid|csrf|xsrf|token/i.test(sc.name)
      ) {
        producedEntries.push({
          stepId: step.id,
          reqId: req.id,
          key: sc.name,
          category: cat === 'other' ? 'session_id' : cat,
          location: 'cookie',
          expression: sc.name,
          extractionMethod: 'cookie',
          isRedactedToken: true,
        });
      }
    }

    // 2. Response header producers (x-csrf-token, x-session-id, x-request-token, authorization)
    for (const [hk, hv] of Object.entries(res.headers)) {
      if (
        /^(x-csrf-token|x-xsrf-token|x-session-id|x-auth-token|x-transaction-id|x-workflow-ref)$/i.test(
          hk,
        )
      ) {
        producedEntries.push({
          stepId: step.id,
          reqId: req.id,
          key: hk,
          category: classifyDynamicCategory(hk),
          location: 'header',
          expression: hk,
          extractionMethod: 'header',
          value: hv !== '[REDACTED]' ? hv : undefined,
          isRedactedToken: hv === '[REDACTED]',
        });
      }
    }

    // 3. JSON response body producers
    const parsedJson = tryParseJsonObject(res.body);
    if (parsedJson) {
      const flat = flattenJsonPrimitives(parsedJson);
      for (const field of flat) {
        const cat = classifyDynamicCategory(field.key);
        const isTokenField =
          cat === 'csrf_token' ||
          cat === 'jwt_access_token' ||
          cat === 'refresh_token' ||
          cat === 'session_id';
        const isEntityField =
          cat === 'customer_id' ||
          cat === 'account_id' ||
          cat === 'transaction_id' ||
          cat === 'claim_id' ||
          cat === 'resource_id' ||
          cat === 'workflow_ref';

        if (isTokenField) {
          producedEntries.push({
            stepId: step.id,
            reqId: req.id,
            key: field.key,
            category: cat,
            location: 'json_body',
            expression: field.jsonPath,
            extractionMethod: 'jsonpath',
            isRedactedToken: true,
          });
        } else if (isEntityField && isDynamicIdLikeValue(field.value)) {
          producedEntries.push({
            stepId: step.id,
            reqId: req.id,
            key: field.key,
            category: cat,
            location: 'json_body',
            expression: field.jsonPath,
            extractionMethod: 'jsonpath',
            value: field.value,
            isRedactedToken: false,
          });
        }
      }
    }

    // 4. HTML hidden form field CSRF producer
    if (res.contentType?.toLowerCase().includes('text/html') && res.body) {
      const hiddenMatch = res.body.match(
        /name=["']([^"']*(?:csrf|xsrf|_token)[^"']*)["'][^>]*value=["']([^"']*)["']/i,
      );
      if (hiddenMatch && hiddenMatch[1]) {
        producedEntries.push({
          stepId: step.id,
          reqId: req.id,
          key: hiddenMatch[1],
          category: 'csrf_token',
          location: 'html_form',
          expression: `name="${hiddenMatch[1]}"[^>]*value="([^"]+)"`,
          extractionMethod: 'regex',
          isRedactedToken: true,
        });
      }
    }
  }

  // Helper to add a candidate cleanly
  const registerCandidate = (
    cand: JourneyCorrelationCandidate,
    depReason?: JourneyApiDependency['reason'],
  ): void => {
    if (seenCandidateVars.has(cand.variableName)) {
      const existing = correlationCandidates.find((c) => c.variableName === cand.variableName);
      if (existing) {
        for (const cid of cand.consumerStepIds) {
          if (!existing.consumerStepIds.includes(cid)) existing.consumerStepIds.push(cid);
        }
        for (const rid of cand.sourceRequestIds) {
          if (!existing.sourceRequestIds.includes(rid)) existing.sourceRequestIds.push(rid);
        }
      }
      return;
    }
    seenCandidateVars.add(cand.variableName);
    correlationCandidates.push(cand);

    dynamicValues.push({
      id: `dyn-${cand.id}`,
      name: cand.variableName,
      kind: mapCategoryToDynamicKind(cand.category),
      location:
        cand.consumerLocation === 'form'
          ? 'request_body'
          : cand.consumerLocation === 'body'
            ? 'request_body'
            : (cand.consumerLocation ?? 'header'),
      ...(cand.producerStepId ? { producedByStepId: cand.producerStepId } : {}),
      consumedByStepIds: [...cand.consumerStepIds],
      mandatory: cand.highImpact,
      confidence: cand.confidenceScore,
      rationale: cand.rationale,
    });

    if (cand.producerStepId && depReason) {
      for (const consumerId of cand.consumerStepIds) {
        if (consumerId === cand.producerStepId) continue;
        if (
          !dependencies.some(
            (d) =>
              d.fromStepId === cand.producerStepId &&
              d.toStepId === consumerId &&
              d.fieldOrHeader === cand.variableName,
          )
        ) {
          dependencies.push({
            fromStepId: cand.producerStepId,
            toStepId: consumerId,
            reason: depReason,
            fieldOrHeader: cand.variableName,
          });
        }
      }
    }
  };

  // Match consumer steps against earlier producers (AND detect missing producers!)
  for (let i = 0; i < steps.length; i += 1) {
    const consumerStep = steps[i];
    if (!consumerStep) continue;
    const consumerReq = reqByStepId.get(consumerStep.id);
    if (!consumerReq) continue;
    const earlierStepIds = new Set(steps.slice(0, i).map((s) => s.id));
    const earlierProducers = producedEntries.filter((p) => earlierStepIds.has(p.stepId));

    // A) Bearer JWT header consumption
    const authHeader = consumerReq.headers['authorization'];
    if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      const jwtProducer = [...earlierProducers]
        .reverse()
        .find((p) => p.category === 'jwt_access_token');
      const varName = 'ape_corr_access_token';
      if (jwtProducer) {
        consumerStep.headers['authorization'] = `Bearer \${${varName}}`;
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'jwt')}`,
            variableName: varName,
            category: 'jwt_access_token',
            producerStepId: jwtProducer.stepId,
            producerLocation: jwtProducer.location,
            producerExpression: jwtProducer.expression,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'header',
            extractionMethod: jwtProducer.extractionMethod,
            replacementTemplate: `Bearer \${${varName}}`,
            scope: 'vu',
            validationRule: 'non-empty JWT/Bearer access token',
            confidenceLevel: 'high',
            confidenceScore: 0.96,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [jwtProducer.reqId, consumerReq.id],
            rationale: `Extracted from ${jwtProducer.stepId} (${jwtProducer.expression}) and injected into Authorization Bearer header.`,
          },
          'auth_prerequisite',
        );
      } else {
        // Missing JWT producer! Flag as unresolved high-impact candidate (blocks blind compilation)
        registerCandidate({
          id: `corr-missing-${safeId(varName, 'jwt')}`,
          variableName: varName,
          category: 'jwt_access_token',
          consumerStepIds: [consumerStep.id],
          consumerLocation: 'header',
          replacementTemplate: `Bearer \${${varName}}`,
          scope: 'vu',
          validationRule: 'non-empty Bearer token required',
          confidenceLevel: 'low',
          confidenceScore: 0.25,
          highImpact: true,
          approvalState: 'pending_approval',
          provenance: 'deterministic_validation',
          sourceRequestIds: [consumerReq.id],
          rationale: `Consumer step ${consumerStep.id} requires Authorization Bearer token, but no upstream login/token producer was recorded.`,
        });
      }
    }

    // B) CSRF token header consumption
    const csrfHeaderKey = Object.keys(consumerReq.headers).find((h) =>
      /^(x-csrf-token|x-xsrf-token|csrf-token)$/i.test(h),
    );
    if (csrfHeaderKey) {
      const csrfProducer =
        [...earlierProducers]
          .reverse()
          .find((p) => p.category === 'csrf_token' && p.location === 'json_body') ??
        [...earlierProducers].reverse().find((p) => p.category === 'csrf_token');
      const varName = 'ape_corr_csrf_token';
      if (csrfProducer) {
        consumerStep.headers[csrfHeaderKey] = `\${${varName}}`;
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'csrf')}`,
            variableName: varName,
            category: 'csrf_token',
            producerStepId: csrfProducer.stepId,
            producerLocation: csrfProducer.location,
            producerExpression: csrfProducer.expression,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'header',
            extractionMethod: csrfProducer.extractionMethod,
            replacementTemplate: `\${${varName}}`,
            scope: 'session',
            validationRule: 'non-empty CSRF token',
            confidenceLevel: 'high',
            confidenceScore: 0.95,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [csrfProducer.reqId, consumerReq.id],
            rationale: `Extracted CSRF token from ${csrfProducer.stepId} (${csrfProducer.expression}) and injected into ${csrfHeaderKey} header.`,
          },
          'csrf_prerequisite',
        );
      } else {
        registerCandidate({
          id: `corr-missing-${safeId(varName, 'csrf')}`,
          variableName: varName,
          category: 'csrf_token',
          consumerStepIds: [consumerStep.id],
          consumerLocation: 'header',
          replacementTemplate: `\${${varName}}`,
          scope: 'session',
          validationRule: 'non-empty CSRF token required',
          confidenceLevel: 'low',
          confidenceScore: 0.25,
          highImpact: true,
          approvalState: 'pending_approval',
          provenance: 'deterministic_validation',
          sourceRequestIds: [consumerReq.id],
          rationale: `Consumer step ${consumerStep.id} sends ${csrfHeaderKey}, but no upstream CSRF token producer was recorded.`,
        });
      }
    }

    // B2) Session ID header consumption (e.g., x-session-id)
    const sessionHeaderKey = Object.keys(consumerStep.headers).find((h) =>
      /^(x-session-id|session-id|x-sid)$/i.test(h),
    );
    if (sessionHeaderKey) {
      const sessionProducer = [...earlierProducers]
        .reverse()
        .find((p) => p.category === 'session_id' && p.location !== 'cookie');
      const varName = 'ape_corr_session_id';
      if (sessionProducer) {
        consumerStep.headers[sessionHeaderKey] = `\${${varName}}`;
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'session')}`,
            variableName: varName,
            category: 'session_id',
            producerStepId: sessionProducer.stepId,
            producerLocation: sessionProducer.location,
            producerExpression: sessionProducer.expression,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'header',
            extractionMethod: sessionProducer.extractionMethod,
            replacementTemplate: `\${${varName}}`,
            scope: 'vu',
            validationRule: 'non-empty per-VU session ID',
            confidenceLevel: 'high',
            confidenceScore: 0.95,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [sessionProducer.reqId, consumerReq.id],
            rationale: `Extracted session ID from ${sessionProducer.stepId} (${sessionProducer.expression}) and injected into ${sessionHeaderKey} header.`,
          },
          'auth_prerequisite',
        );
      }
    }

    // C) Session cookie consumption
    for (const cookieName of Object.keys(consumerReq.cookies)) {
      if (!/sess|sid|auth/i.test(cookieName)) continue;
      const cookieProducer = [...earlierProducers]
        .reverse()
        .find((p) => p.location === 'cookie' && p.key.toLowerCase() === cookieName.toLowerCase());
      const varName = `ape_corr_${safeVarName(cookieName)}`;
      if (cookieProducer) {
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'session')}`,
            variableName: varName,
            category: 'session_id',
            producerStepId: cookieProducer.stepId,
            producerLocation: 'cookie',
            producerExpression: cookieProducer.key,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'cookie',
            extractionMethod: 'cookie',
            replacementTemplate: `\${${varName}}`,
            scope: 'vu',
            validationRule: 'per-VU isolated session cookie',
            confidenceLevel: 'high',
            confidenceScore: 0.94,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [cookieProducer.reqId, consumerReq.id],
            rationale: `Session cookie "${cookieName}" issued by ${cookieProducer.stepId} and managed per-VU via HTTP Cookie Manager.`,
          },
          'auth_prerequisite',
        );
      } else if (!loginStepId) {
        registerCandidate({
          id: `corr-missing-${safeId(varName, 'session')}`,
          variableName: varName,
          category: 'session_id',
          consumerStepIds: [consumerStep.id],
          consumerLocation: 'cookie',
          replacementTemplate: `\${${varName}}`,
          scope: 'vu',
          validationRule: 'session cookie required',
          confidenceLevel: 'low',
          confidenceScore: 0.2,
          highImpact: true,
          approvalState: 'pending_approval',
          provenance: 'deterministic_validation',
          sourceRequestIds: [consumerReq.id],
          rationale: `Consumer step ${consumerStep.id} requires session cookie "${cookieName}" with no upstream Set-Cookie producer.`,
        });
      }
    }

    // D) Exact value-flow correlation for business IDs across URL path, query params, and JSON body
    const valueProducers = earlierProducers.filter((p) => !p.isRedactedToken && p.value);
    for (const producer of valueProducers) {
      const val = producer.value;
      if (!val) continue;
      const varName = `ape_corr_${safeVarName(producer.key)}`;
      const placeholder = `\${${varName}}`;

      // Check URL path segments
      if (consumerStep.path.includes(val)) {
        consumerStep.path = consumerStep.path.replaceAll(val, placeholder);
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'entity')}`,
            variableName: varName,
            category: producer.category,
            producerStepId: producer.stepId,
            producerLocation: producer.location,
            producerExpression: producer.expression,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'path',
            extractionMethod: producer.extractionMethod,
            replacementTemplate: placeholder,
            scope: 'transaction',
            validationRule: `non-empty ${producer.category}`,
            confidenceLevel: 'high',
            confidenceScore: 0.93,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [producer.reqId, consumerReq.id],
            rationale: `Exact value match: "${producer.key}" produced at ${producer.stepId} (${producer.expression}) and consumed in URL path of ${consumerStep.id}.`,
          },
          'entity_id_flow',
        );
      }

      // Check query parameters
      for (const [qk, qv] of Object.entries(consumerStep.queryParams)) {
        if (qv === val) {
          consumerStep.queryParams[qk] = placeholder;
          registerCandidate(
            {
              id: `corr-${safeId(varName, 'entity')}`,
              variableName: varName,
              category: producer.category,
              producerStepId: producer.stepId,
              producerLocation: producer.location,
              producerExpression: producer.expression,
              consumerStepIds: [consumerStep.id],
              consumerLocation: 'query',
              extractionMethod: producer.extractionMethod,
              replacementTemplate: placeholder,
              scope: 'transaction',
              validationRule: `non-empty ${producer.category}`,
              confidenceLevel: 'high',
              confidenceScore: 0.91,
              highImpact: true,
              approvalState: 'auto_approved',
              provenance: 'recorded_fact',
              sourceRequestIds: [producer.reqId, consumerReq.id],
              rationale: `Exact value match: "${producer.key}" produced at ${producer.stepId} and consumed in query param "${qk}" of ${consumerStep.id}.`,
            },
            'entity_id_flow',
          );
        }
      }

      // Check JSON request body
      if (consumerStep.requestBodyTemplate && consumerStep.requestBodyTemplate.includes(val)) {
        consumerStep.requestBodyTemplate = consumerStep.requestBodyTemplate.replaceAll(
          val,
          placeholder,
        );
        registerCandidate(
          {
            id: `corr-${safeId(varName, 'entity')}`,
            variableName: varName,
            category: producer.category,
            producerStepId: producer.stepId,
            producerLocation: producer.location,
            producerExpression: producer.expression,
            consumerStepIds: [consumerStep.id],
            consumerLocation: 'body',
            extractionMethod: producer.extractionMethod,
            replacementTemplate: placeholder,
            scope: 'transaction',
            validationRule: `non-empty ${producer.category}`,
            confidenceLevel: 'high',
            confidenceScore: 0.92,
            highImpact: true,
            approvalState: 'auto_approved',
            provenance: 'recorded_fact',
            sourceRequestIds: [producer.reqId, consumerReq.id],
            rationale: `Exact value match: "${producer.key}" produced at ${producer.stepId} (${producer.expression}) and consumed in request body of ${consumerStep.id}.`,
          },
          'entity_id_flow',
        );
      }
    }

    // E) Detect unproduced entity IDs in mutating/detail consumer bodies or paths (incomplete journey check!)
    const parsedReqBody = tryParseJsonObject(consumerStep.requestBodyTemplate);
    if (parsedReqBody) {
      for (const field of flattenJsonPrimitives(parsedReqBody)) {
        const cat = classifyDynamicCategory(field.key);
        const isEntityCat =
          cat === 'customer_id' ||
          cat === 'account_id' ||
          cat === 'transaction_id' ||
          cat === 'claim_id' ||
          cat === 'workflow_ref';
        if (
          isEntityCat &&
          isDynamicIdLikeValue(field.value) &&
          !field.value.includes('${ape_corr_')
        ) {
          const varName = `ape_corr_${safeVarName(field.key)}`;
          if (!seenCandidateVars.has(varName)) {
            registerCandidate({
              id: `corr-unproduced-${safeId(varName, 'entity')}`,
              variableName: varName,
              category: cat,
              consumerStepIds: [consumerStep.id],
              consumerLocation: 'body',
              replacementTemplate: `\${${varName}}`,
              scope: 'transaction',
              validationRule: `non-empty ${cat}`,
              confidenceLevel: 'low',
              confidenceScore: 0.35,
              highImpact: true,
              approvalState: 'pending_approval',
              provenance: 'ai_inference',
              sourceRequestIds: [consumerReq.id],
              rationale: `Dynamic entity field "${field.key}" in ${consumerStep.id} has no matching upstream producer in the recorded journey.`,
            });
          }
        }
      }
    }
  }

  // Replace redacted credential fields in login request body with safe JMeter/k6 auth placeholders
  if (loginStepId) {
    const loginStep = steps.find((s) => s.id === loginStepId);
    if (loginStep?.requestBodyTemplate) {
      const parsedLogin = tryParseJsonObject(loginStep.requestBodyTemplate);
      if (parsedLogin) {
        const templated: Record<string, unknown> = { ...parsedLogin };
        for (const [k, v] of Object.entries(templated)) {
          if (/^(username|user|email|login)$/i.test(k)) {
            templated[k] = '${ape_auth_username}';
          } else if (/^(password|passwd|pwd|secret)$/i.test(k) || v === '[REDACTED]') {
            templated[k] = '${ape_auth_password}';
          }
        }
        loginStep.requestBodyTemplate = JSON.stringify(templated);
      }
    }
  }

  // Build Test-Data Requirements
  const testDataRequirements: JourneyTestDataRequirement[] = [];
  if (loginStepId) {
    testDataRequirements.push({
      id: 'td-req-auth-credentials',
      name: 'auth_credentials',
      classification: 'authentication',
      uniqueness: 'unique_per_vu',
      required: true,
      sourceHint: 'vault_secret_ref',
      cleanupPolicy: 'unique_per_vu',
      usedInStepIds: [loginStepId],
    });
  }
  const searchSteps = steps.filter((s) => Object.keys(s.queryParams).length > 0);
  if (searchSteps.length > 0) {
    testDataRequirements.push({
      id: 'td-req-search-query',
      name: 'search_query_terms',
      classification: 'business_test_data',
      uniqueness: 'shared_read_only',
      required: true,
      sourceHint: 'csv_dataset',
      cleanupPolicy: 'recycle',
      usedInStepIds: searchSteps.map((s) => s.id),
    });
  }
  const mutatingBusinessSteps = steps.filter(
    (s) => s.isStateChanging && s.apiCategory === 'mutation',
  );
  if (mutatingBusinessSteps.length > 0) {
    testDataRequirements.push({
      id: 'td-req-business-payload',
      name: 'business_transaction_data',
      classification: 'business_test_data',
      uniqueness: 'unique_per_vu',
      required: true,
      sourceHint: 'csv_dataset',
      cleanupPolicy: 'unique_per_vu',
      usedInStepIds: mutatingBusinessSteps.map((s) => s.id),
    });
  }
  if (correlationCandidates.length > 0) {
    testDataRequirements.push({
      id: 'td-req-runtime-correlations',
      name: 'runtime_correlated_values',
      classification: 'runtime_generated',
      uniqueness: 'runtime_extracted',
      required: true,
      sourceHint: 'correlation_extractors',
      cleanupPolicy: 'recycle',
      usedInStepIds: Array.from(new Set(correlationCandidates.flatMap((c) => c.consumerStepIds))),
    });
  }
  testDataRequirements.push({
    id: 'td-req-static-config',
    name: 'target_base_config',
    classification: 'static_config',
    uniqueness: 'shared_read_only',
    required: true,
    sourceHint: 'environment_config',
    cleanupPolicy: 'recycle',
    usedInStepIds: steps.map((s) => s.id),
  });

  // Build Browser Action Refs
  const browserActions: JourneyBrowserActionRef[] = bundle.browserActions.map((act) => ({
    actionId: act.id,
    sequence: act.sequence,
    actionType: act.actionType,
    label: act.label,
    pageUrl: act.pageUrl,
    triggeredStepIds: act.triggeredRequestIds
      .map((rid) => stepByReqId.get(rid)?.id)
      .filter((id): id is string => Boolean(id)),
  }));

  const signatureSource = steps.map((s) => `${s.method}:${s.normalizedPath}`).join('|');
  const signatureFingerprint = sha256(signatureSource).slice(0, 16);
  const journeyId =
    options.journeyId ??
    `jrn-${safeId(bundle.recording.applicationId, 'app')}-${safeId(bundle.recording.workflowName, 'flow').slice(0, 24)}-${signatureFingerprint.slice(0, 6)}`;

  const evidence: EvidenceReference[] = [
    {
      id: `ev-rec-${bundle.recording.recordingId}`,
      type: 'http_observation',
      source: `recording:${bundle.recording.recordingId}`,
      summary: `Derived Canonical Journey IR from sanitized recording (${bundle.recording.engine}, ${steps.length} steps, manifest=${bundle.manifest.manifestSha256.slice(0, 12)})`,
      capturedAt: bundle.recording.completedAt,
    },
  ];

  const resolvedCorrCount = correlationCandidates.filter((c) => Boolean(c.producerStepId)).length;
  const unresolvedCorrCount = correlationCandidates.length - resolvedCorrCount;
  const confidence =
    unresolvedCorrCount === 0 && bundle.diagnostics.completenessStatus === 'complete'
      ? 0.94
      : unresolvedCorrCount === 0
        ? 0.85
        : 0.55;

  return JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    irVersion: P13_JOURNEY_IR_VERSION,
    id: journeyId,
    applicationId: bundle.recording.applicationId,
    environment: bundle.recording.environment,
    name: options.journeyName ?? bundle.recording.workflowName,
    description: `Canonical Journey IR reconstructed from recording ${bundle.recording.recordingId} (${bundle.recording.engine})`,
    clusterKey: safeId(bundle.recording.workflowName, 'recorded-journey'),
    signatureFingerprint,
    baseUrl,
    entryPoint: steps[0]?.normalizedPath ?? '/',
    steps,
    transactions: Array.from(transactionsByKey.values()),
    dependencies,
    dynamicValues,
    observationCount: 1,
    sources: ['recording', 'browser'],
    confidence,
    evidence,
    recordingId: bundle.recording.recordingId,
    workflow: {
      name: options.journeyName ?? bundle.recording.workflowName,
      domain: bundle.recording.applicationId,
      stages: Array.from(stagesByKey.values()),
      entryCriteria: [`Authorized target ${baseUrl}`, `Session starts at ${steps[0]?.path ?? '/'}`],
      exitCriteria: [
        `Final step ${steps[steps.length - 1]?.method ?? 'GET'} ${steps[steps.length - 1]?.normalizedPath ?? '/'} returns expected status`,
      ],
      expectedOutcomes: steps.flatMap((s) =>
        s.assertions
          .filter((a) => a.kind === 'business_state_equals')
          .map((a) => `${s.id}: ${a.path ?? 'state'} == ${String(a.expected)}`),
      ),
    },
    browserActions,
    authRequirements: {
      required: Boolean(loginStepId) || steps.some((s) => s.requiresAuth),
      mechanism: detectedAuthMechanism,
      ...(loginStepId ? { loginStepId } : {}),
      ...(refreshStepId ? { refreshStepId } : {}),
      ...(csrfStepId ? { csrfStepId } : {}),
      credentialRefNames:
        options.authCredentialRefNames ??
        (loginStepId ? ['ape_auth_username', 'ape_auth_password'] : []),
      perVuIsolation: true,
    },
    sessionRequirements: {
      usesCookies: observedCookies.size > 0,
      cookieNames: Array.from(observedCookies),
      clearCookiesPerIteration: true,
      isolationMode: 'per_vu_isolated',
    },
    correlationCandidates,
    testDataRequirements,
    provenanceSummary: {
      recordedFacts: [
        `Captured ${bundle.browserActions.length} browser action(s) and ${bundle.networkRequests.length} HTTP exchange(s) via ${bundle.recording.engine}`,
        `Recording manifest SHA-256: ${bundle.manifest.manifestSha256}`,
      ],
      aiInferences: [
        `Grouped ${steps.length} HTTP step(s) into ${transactionsByKey.size} business transaction(s)`,
        `Identified ${correlationCandidates.length} correlation candidate(s) (${resolvedCorrCount} with producer, ${unresolvedCorrCount} unresolved)`,
      ],
      deterministicValidations: [
        `All request/response evidence redacted prior to persistence (${bundle.diagnostics.redactedSecretsCount} secret occurrences scrubbed)`,
      ],
    },
    sourceTraceability: {
      recordingId: bundle.recording.recordingId,
      browserActionIds: bundle.browserActions.map((a) => a.id),
      requestIds: selectedRequests.map((r) => r.id),
      responseIds: selectedRequests
        .map((r) => responseByReqId.get(r.id)?.id)
        .filter((id): id is string => Boolean(id)),
      provenance: 'recorded_fact',
    },
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * P13.2 / P13.3 Validation Agent Deterministic Validator.
 * Validates Canonical Journey IR completeness, missing dependencies,
 * correlation producer coverage, traceability, and auth prerequisites.
 * Fails closed (`valid: false`) on any incomplete or unsafe journey.
 */
export function validateP13JourneyIR(journey: JourneyIR): JourneyValidationReport {
  const baseReport = validateJourneyIR(journey);
  const errors: JourneyValidationIssue[] = [...baseReport.errors];
  const warnings: JourneyValidationIssue[] = [...baseReport.warnings];

  const stepIndexById = new Map<string, number>();
  journey.steps.forEach((s, idx) => stepIndexById.set(s.id, idx));

  // 1. Check auth prerequisite completeness
  const authenticatedSteps = journey.steps.filter((s) => s.requiresAuth);
  if (
    authenticatedSteps.length > 0 &&
    journey.authRequirements?.required &&
    !journey.authRequirements.loginStepId &&
    !journey.authProfileId
  ) {
    errors.push({
      severity: 'error',
      code: 'MISSING_AUTH_PREREQUISITE',
      message: `Journey has ${authenticatedSteps.length} authenticated step(s) but no recorded login/token producer step or linked auth profile.`,
      ...(authenticatedSteps[0] ? { stepId: authenticatedSteps[0].id } : {}),
    });
  }

  // 2. Check correlation candidate producer & ordering completeness
  for (const cand of journey.correlationCandidates ?? []) {
    if (!cand.producerStepId) {
      if (cand.highImpact) {
        errors.push({
          severity: 'error',
          code: 'MISSING_CORRELATION_PRODUCER',
          message: `High-impact dynamic value "${cand.variableName}" (${cand.category}) has no upstream producer step.`,
          ...(cand.consumerStepIds[0] ? { stepId: cand.consumerStepIds[0] } : {}),
        });
      } else {
        warnings.push({
          severity: 'warning',
          code: 'UNPRODUCED_OPTIONAL_CORRELATION',
          message: `Optional dynamic value "${cand.variableName}" has no recorded producer step.`,
        });
      }
      continue;
    }

    const prodIdx = stepIndexById.get(cand.producerStepId);
    if (prodIdx === undefined) {
      errors.push({
        severity: 'error',
        code: 'INVALID_PRODUCER_STEP',
        message: `Correlation "${cand.variableName}" references non-existent producer step "${cand.producerStepId}".`,
      });
      continue;
    }

    for (const consumerId of cand.consumerStepIds) {
      const consIdx = stepIndexById.get(consumerId);
      if (consIdx === undefined) {
        errors.push({
          severity: 'error',
          code: 'INVALID_CONSUMER_STEP',
          message: `Correlation "${cand.variableName}" references non-existent consumer step "${consumerId}".`,
        });
      } else if (consIdx <= prodIdx) {
        errors.push({
          severity: 'error',
          code: 'OUT_OF_ORDER_CORRELATION',
          message: `Correlation "${cand.variableName}" consumer step "${consumerId}" executes before or at producer "${cand.producerStepId}".`,
          stepId: consumerId,
        });
      }
    }

    if (cand.approvalState === 'pending_approval' && cand.highImpact) {
      warnings.push({
        severity: 'warning',
        code: 'CORRELATION_PENDING_APPROVAL',
        message: `Uncertain high-impact correlation "${cand.variableName}" (${cand.confidenceLevel}) requires explicit approval before compilation.`,
      });
    }
  }

  // 3. Check source traceability for P13 recording-derived IRs
  if (journey.irVersion === P13_JOURNEY_IR_VERSION) {
    for (const step of journey.steps) {
      if (!step.sourceTraceability || step.sourceTraceability.requestIds.length === 0) {
        warnings.push({
          severity: 'warning',
          code: 'MISSING_STEP_TRACEABILITY',
          message: `Step "${step.id}" is missing source recording traceability metadata.`,
          stepId: step.id,
        });
      }
    }
  }

  return JourneyValidationReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    journeyId: journey.id,
    applicationId: journey.applicationId,
    valid: errors.length === 0,
    errors,
    warnings,
    stepCount: journey.steps.length,
    transactionCount: journey.transactions.length,
    dynamicValueCount: journey.dynamicValues.length,
    confidence: journey.confidence,
    validatedAt: new Date().toISOString(),
  });
}

export interface BuildP13CorrelationPlanOptions {
  approvedRuleIds?: string[];
  approvedBy?: string;
}

/**
 * P13.4 Correlation Intelligence Engine.
 * Produces a complete 8-field CorrelationPlan with confidence scoring & explicit approval gating.
 * Never auto-accepts low-confidence or uncertain high-impact correlations.
 */
export function buildP13CorrelationPlan(
  journey: JourneyIR,
  options: BuildP13CorrelationPlanOptions = {},
): CorrelationPlan {
  const approvedSet = new Set(options.approvedRuleIds ?? []);
  const rules: CorrelationRule[] = [];
  const unresolvedMandatoryValues: string[] = [];
  const pendingApprovalRuleIds: string[] = [];
  const filteredFalsePositives: FalsePositiveCandidate[] = [];
  const edges: DataDependencyEdge[] = [];
  const validationErrors: string[] = [];

  for (const cand of journey.correlationCandidates ?? []) {
    if (!cand.producerStepId || !cand.producerExpression) {
      if (cand.highImpact) {
        unresolvedMandatoryValues.push(cand.variableName);
        validationErrors.push(
          `Mandatory dynamic value "${cand.variableName}" (${cand.category}) has no upstream producer step.`,
        );
      }
      continue;
    }

    const injections: InjectionTarget[] = cand.consumerStepIds.map((stepId) => {
      const step = journey.steps.find((s) => s.id === stepId);
      const loc = cand.consumerLocation === 'form' ? 'body' : (cand.consumerLocation ?? 'header');
      let targetName = cand.variableName;
      if (loc === 'header') {
        if (cand.category === 'jwt_access_token') targetName = 'authorization';
        else if (cand.category === 'csrf_token') {
          targetName =
            Object.keys(step?.headers ?? {}).find((h) => /csrf|xsrf/i.test(h)) ?? 'x-csrf-token';
        } else if (cand.category === 'session_id') {
          targetName =
            Object.keys(step?.headers ?? {}).find((h) => /session-id|x-sid/i.test(h)) ??
            'x-session-id';
        }
      } else if (loc === 'cookie') {
        targetName = cand.producerExpression ?? cand.variableName;
      } else if (loc === 'path') {
        targetName = step?.normalizedPath ?? step?.path ?? 'path';
      }

      return {
        stepId,
        location: loc,
        targetName,
        templatePattern: cand.replacementTemplate ?? `\${${cand.variableName}}`,
      };
    });

    if (injections.length === 0) {
      filteredFalsePositives.push({
        name: cand.variableName,
        reason: 'Dynamic value had no downstream consumer step.',
      });
      continue;
    }

    const extractorType: CorrelationRule['extractorType'] =
      cand.extractionMethod === 'jmeter_extractor'
        ? 'regex'
        : (cand.extractionMethod ?? 'jsonpath');

    const ruleId = cand.id;
    const isExplicitlyApproved =
      approvedSet.has(ruleId) ||
      approvedSet.has(cand.variableName) ||
      cand.approvalState === 'approved';
    const isHighConfidence = cand.confidenceLevel === 'high' && cand.confidenceScore >= 0.85;

    const approvalState: NonNullable<CorrelationRule['approvalState']> = isExplicitlyApproved
      ? 'approved'
      : isHighConfidence
        ? 'auto_approved'
        : 'pending_approval';

    if (approvalState === 'pending_approval') {
      pendingApprovalRuleIds.push(ruleId);
      validationErrors.push(
        `Correlation rule "${ruleId}" (${cand.variableName}, confidence=${cand.confidenceLevel}/${cand.confidenceScore}) requires explicit approval before compilation.`,
      );
    }

    const rule: CorrelationRule = {
      id: ruleId,
      variableName: cand.variableName,
      kind: mapCategoryToRuleKind(cand.category),
      mandatory: cand.highImpact,
      producerStepId: cand.producerStepId,
      extractorType,
      expression: cand.producerExpression,
      matchGroup: 1,
      injections,
      reviewStatus: approvalState === 'pending_approval' ? 'proposed' : 'verified',
      confidence: cand.confidenceScore,
      evidenceIds: cand.sourceRequestIds,
      rationale: cand.rationale,
      lifecycleScope: cand.scope === 'global' ? 'setup' : 'per_vu',
      refreshable: cand.category === 'jwt_access_token' || cand.category === 'refresh_token',
      category: cand.category === 'other' ? 'custom' : cand.category,
      producerResponseLocation: cand.producerLocation ?? 'json_body',
      scope: cand.scope,
      validationRule: {
        nonEmpty: true,
        ...(cand.validationRule ? { description: cand.validationRule } : {}),
      },
      confidenceLevel: cand.confidenceLevel,
      highImpact: cand.highImpact,
      approvalState,
      ...(isExplicitlyApproved && (options.approvedBy ?? cand.approvedBy)
        ? { approvedBy: options.approvedBy ?? cand.approvedBy }
        : {}),
      provenance:
        cand.provenance === 'execution_evidence' ? 'deterministic_validation' : cand.provenance,
    };

    rules.push(rule);

    for (const inj of injections) {
      edges.push({
        fromStepId: rule.producerStepId,
        toStepId: inj.stepId,
        variableName: rule.variableName,
        extractorType: rule.extractorType,
        injectionLocation: inj.location,
        mandatory: rule.mandatory,
      });
    }
  }

  const parameterRules: ParameterizationRule[] = [];
  if (journey.authRequirements?.required) {
    parameterRules.push({
      id: 'param-auth-credentials',
      parameterName: 'ape_auth_credentials',
      sourceType: 'secret_ref',
      columnOrField: 'username_and_password',
      sharingMode: 'per_vu_unique',
      usedInStepIds: journey.authRequirements.loginStepId
        ? [journey.authRequirements.loginStepId]
        : [],
      secretRefName: 'ape_auth_username',
      rationale:
        'Credentials injected at runtime via secure vault/property reference (never plaintext).',
    });
  }

  const blockedByUnapprovedCorrelations =
    pendingApprovalRuleIds.length > 0 || unresolvedMandatoryValues.length > 0;

  return CorrelationPlanSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: `corr-plan-${journey.id}`,
    applicationId: journey.applicationId,
    journeyId: journey.id,
    ...(journey.authProfileId ? { authProfileId: journey.authProfileId } : {}),
    rules,
    unresolvedMandatoryValues,
    filteredFalsePositives,
    dependencyGraph: {
      journeyId: journey.id,
      nodes: journey.steps.map((s) => s.id),
      edges,
    },
    testDataStrategy: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      applicationId: journey.applicationId,
      journeyId: journey.id,
      isolationModel: journey.authRequirements?.required
        ? 'dedicated_test_accounts'
        : 'synthetic_per_vu',
      minimumDatasetRows: 100,
      recyclable: true,
      cleanupRequired: journey.steps.some((s) => s.isStateChanging),
      parameterRules,
      notes: [
        'Dynamic values correlated via producer-consumer extractors.',
        'Authentication secrets supplied exclusively through secure references.',
      ],
      generatedAt: new Date().toISOString(),
    },
    evidence: [
      {
        id: `ev-corr-plan-${journey.id}`,
        type: 'analysis_note',
        source: 'p13-correlation-intelligence',
        summary: `Generated ${rules.length} correlation rule(s), ${unresolvedMandatoryValues.length} unresolved, ${pendingApprovalRuleIds.length} pending approval.`,
        capturedAt: new Date().toISOString(),
      },
    ],
    validated: !blockedByUnapprovedCorrelations && validationErrors.length === 0,
    validationErrors,
    pendingApprovalRuleIds,
    blockedByUnapprovedCorrelations,
    generatedAt: new Date().toISOString(),
  });
}

export interface BuildP13TestDataPlanParams {
  rootDir: string;
  journey: JourneyIR;
  correlationPlan: CorrelationPlan;
  virtualUsers: number;
  businessRows?: Array<Record<string, string | number>>;
  cleanupPolicy?: TestDataCleanupPolicy;
}

const FORBIDDEN_CSV_COLUMNS =
  /(password|passwd|pwd|secret|token|apikey|api_key|authorization|jwt|cookie)/i;

/**
 * P13.5 Test-Data Intelligence Engine.
 * Classifies data (`static_config`, `authentication`, `business_test_data`, `runtime_generated`),
 * generates collision-safe per-VU CSV datasets (NEVER writing plaintext credentials),
 * checks availability & uniqueness, and persists `test-data-plan.json`.
 */
export async function buildP13TestDataPlan(
  params: BuildP13TestDataPlanParams,
): Promise<TestDataPlan> {
  const { rootDir, journey, correlationPlan, virtualUsers } = params;
  const dataDir = path.join(rootDir, 'artifacts', 'test-data', journey.applicationId, journey.id);
  await mkdir(dataDir, { recursive: true });

  const bindings: TestDataBinding[] = [];
  const datasetArtifacts: TestDataDatasetArtifact[] = [];
  const validationErrors: string[] = [];
  const warnings: string[] = [];
  let collisionRiskDetected = false;
  let availabilityPassed = true;
  let secretsClean = true;

  // 1. static_config binding
  bindings.push({
    id: 'td-static-base',
    name: 'target_environment_config',
    classification: 'static_config',
    columnNames: ['base_url'],
    allocationPolicy: 'shared_read_only',
    cleanupPolicy: 'recycle',
    rowCount: 1,
    minRequiredRows: 1,
    uniquePerVu: false,
    usedInStepIds: journey.steps.map((s) => s.id),
    validated: true,
  });

  // 2. authentication binding (vault / env refs ONLY — zero plaintext in CSV or JMX!)
  if (journey.authRequirements?.required) {
    bindings.push({
      id: 'td-auth-vault-ref',
      name: 'auth_vault_credentials',
      classification: 'authentication',
      columnNames: [],
      secretRefName: journey.authRequirements.credentialRefNames[0] ?? 'ape_auth_username',
      envVarName: 'APE_AUTH_USERNAME / APE_AUTH_PASSWORD',
      allocationPolicy: 'unique_per_vu',
      cleanupPolicy: 'unique_per_vu',
      rowCount: virtualUsers,
      minRequiredRows: virtualUsers,
      uniquePerVu: true,
      usedInStepIds: journey.authRequirements.loginStepId
        ? [journey.authRequirements.loginStepId]
        : [],
      validated: true,
    });
  }

  // 3. business_test_data binding + CSV generation
  const hasBusinessMutation = journey.steps.some(
    (s) => s.isStateChanging && s.apiCategory === 'mutation',
  );
  const hasSearch = journey.steps.some((s) => Object.keys(s.queryParams).length > 0);
  if (hasBusinessMutation || hasSearch || (params.businessRows && params.businessRows.length > 0)) {
    const uniquePerVu = hasBusinessMutation;
    const minRequiredRows = uniquePerVu ? Math.max(virtualUsers, 1) : 1;
    const cleanupPolicy: TestDataCleanupPolicy =
      params.cleanupPolicy ?? (uniquePerVu ? 'unique_per_vu' : 'recycle');

    const rows: Array<Record<string, string | number>> =
      params.businessRows ??
      Array.from({ length: Math.max(virtualUsers, 10) }, (_, idx) => ({
        vuIndex: idx + 1,
        searchQuery: 'Acme',
        paymentAmount: Number((25 + idx * 5).toFixed(2)),
        paymentCurrency: 'USD',
        paymentReference: `pay-ref-${String(idx + 1).padStart(4, '0')}`,
      }));

    // Enforce zero secret columns or secret values in CSV
    const firstRow = rows[0];
    const columns = firstRow ? Object.keys(firstRow) : ['vuIndex', 'searchQuery', 'paymentAmount'];
    for (const col of columns) {
      if (FORBIDDEN_CSV_COLUMNS.test(col)) {
        secretsClean = false;
        validationErrors.push(
          `Refusing to write sensitive column "${col}" to CSV dataset; authentication credentials must use secure vault/env references.`,
        );
      }
    }

    if (uniquePerVu && rows.length < minRequiredRows) {
      collisionRiskDetected = true;
      availabilityPassed = false;
      validationErrors.push(
        `Insufficient unique business test-data rows (${rows.length}) for ${virtualUsers} virtual user(s); collision risk detected.`,
      );
    }

    // Check uniqueness of paymentReference / first unique-looking column
    if (uniquePerVu && rows.length > 1) {
      const refCol = columns.find((c) => /ref|id|code|index/i.test(c));
      if (refCol) {
        const vals = rows.map((r) => String(r[refCol] ?? ''));
        if (new Set(vals).size < vals.length) {
          collisionRiskDetected = true;
          validationErrors.push(
            `Duplicate values detected in unique-per-VU column "${refCol}"; collision prevention check failed.`,
          );
        }
      }
    }

    let csvFilePath: string | undefined;
    if (secretsClean && rows.length > 0) {
      const csvLines = [
        columns.join(','),
        ...rows.map((row) =>
          columns
            .map((col) => {
              const rawVal = String(row[col] ?? '');
              return rawVal.includes(',') || rawVal.includes('"')
                ? `"${rawVal.replace(/"/g, '""')}"`
                : rawVal;
            })
            .join(','),
        ),
      ];
      const csvContent = `${csvLines.join('\n')}\n`;

      const secretHits = detectUnredactedSecrets(csvContent);
      if (secretHits.length > 0) {
        secretsClean = false;
        validationErrors.push(
          `Secret detector flagged generated CSV content (${secretHits.join(', ')}); refusing to persist.`,
        );
      } else {
        csvFilePath = path.join(dataDir, 'business-data.csv');
        await writeFile(csvFilePath, csvContent, 'utf8');
        const buf = await readFile(csvFilePath);
        datasetArtifacts.push({
          name: 'business-data.csv',
          filePath: csvFilePath,
          sha256: sha256(buf),
          rowCount: rows.length,
          columns,
        });
      }
    }

    bindings.push({
      id: 'td-business-csv',
      name: 'business_workflow_dataset',
      classification: 'business_test_data',
      columnNames: columns,
      ...(csvFilePath ? { csvFilePath } : {}),
      allocationPolicy: uniquePerVu ? 'unique_per_vu' : 'per_iteration',
      cleanupPolicy,
      rowCount: rows.length,
      minRequiredRows,
      uniquePerVu,
      usedInStepIds: journey.steps
        .filter((s) => s.isStateChanging || Object.keys(s.queryParams).length > 0)
        .map((s) => s.id),
      validated: secretsClean && !collisionRiskDetected && availabilityPassed,
    });
  }

  // 4. runtime_generated bindings from CorrelationPlan
  if (correlationPlan.rules.length > 0) {
    bindings.push({
      id: 'td-runtime-correlated',
      name: 'runtime_correlated_extractors',
      classification: 'runtime_generated',
      columnNames: correlationPlan.rules.map((r) => r.variableName),
      allocationPolicy: 'runtime_extracted',
      cleanupPolicy: 'recycle',
      rowCount: correlationPlan.rules.length,
      minRequiredRows: correlationPlan.rules.length,
      uniquePerVu: true,
      usedInStepIds: Array.from(
        new Set(correlationPlan.rules.flatMap((r) => r.injections.map((i) => i.stepId))),
      ),
      validated: correlationPlan.validated,
    });
  }

  const plan = TestDataPlanSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: `td-plan-${journey.id}`,
    applicationId: journey.applicationId,
    journeyId: journey.id,
    virtualUsers,
    bindings,
    datasetArtifacts,
    collisionRiskDetected,
    availabilityPassed,
    secretsClean,
    validationErrors,
    warnings,
    generatedAt: new Date().toISOString(),
  });

  await atomicWriteJson(path.join(dataDir, 'test-data-plan.json'), plan);
  return plan;
}
