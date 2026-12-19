import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { detectUnredactedSecrets, redactHeaders, redactSensitiveText } from '@ape/policy';
import {
  BusinessTransactionSchema,
  CURRENT_SCHEMA_VERSION,
  DynamicValueCandidateSchema,
  EvidenceReferenceSchema,
  JOURNEY_IR_VERSION,
  JourneyCatalogSchema,
  JourneyIRSchema,
  JourneyStepSchema,
  JourneyValidationReportSchema,
  atomicWriteJson,
  safeReadText,
  type ApiEndpoint,
  type AuthFlowModel,
  type BrowserExplorationTrace,
  type BusinessTransaction,
  type DiscoveryBundle,
  type DynamicValueCandidate,
  type EvidenceReference,
  type HttpMethod,
  type JourneyApiDependency,
  type JourneyCatalog,
  type JourneyIR,
  type JourneyStep,
  type JourneyValidationIssue,
  type JourneyValidationReport,
} from '@ape/shared';
import type { RedactedHarTransaction } from './har-discovery.js';

export interface JourneyObservationInput {
  readonly applicationId: string;
  readonly environment: string;
  readonly baseUrl: string;
  readonly discoveryBundle?: DiscoveryBundle;
  readonly harTransactions?: readonly RedactedHarTransaction[];
  readonly browserTrace?: BrowserExplorationTrace;
}

interface RawStepObservation {
  method: HttpMethod;
  path: string;
  normalizedPath: string;
  status: number;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  requestBodyTemplate?: string;
  requiresAuth: boolean;
  isStateChanging: boolean;
  source: 'openapi' | 'har' | 'browser' | 'source_code' | 'synthesized';
  evidenceIds: string[];
  hasCsrfHeader?: string;
  emitsAuthToken?: boolean;
  emitsCsrfToken?: boolean;
}

function classifyTransactionCategory(
  path: string,
  method: HttpMethod,
): BusinessTransaction['category'] {
  const lower = path.toLowerCase();
  if (/\/(login|signin|sign-in|auth|oauth|token|session|csrf|logout)/.test(lower)) {
    return 'authentication';
  }
  if (/\/(health|ready|live|status|ping)/.test(lower)) {
    return 'health_check';
  }
  if (/\/(cart|basket|checkout|order|payment|pay)/.test(lower)) {
    return 'cart_checkout';
  }
  if (/\/(search|query|suggest)/.test(lower)) {
    return 'search';
  }
  if (/\/(account|profile|user|me|settings)/.test(lower)) {
    return 'account_management';
  }
  if (
    lower.includes('{id}') ||
    lower.includes('{uuid}') ||
    lower.includes('{objectid}') ||
    /\/sku-/.test(lower)
  ) {
    return 'detail_view';
  }
  if (method === 'GET' && /\/(catalog|product|item|featured|list|categor)/.test(lower)) {
    return 'browse_catalog';
  }
  return 'general_api';
}

function computeSignature(steps: readonly { method: string; normalizedPath: string }[]): string {
  const canonical = steps.map((s) => `${s.method}:${s.normalizedPath}`).join(' -> ');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function buildJourneyFromSequence(params: {
  applicationId: string;
  environment: string;
  baseUrl: string;
  name: string;
  clusterKey: string;
  observations: readonly RawStepObservation[];
  authModel?: AuthFlowModel;
  evidence: readonly EvidenceReference[];
}): JourneyIR {
  const now = new Date().toISOString();
  const signature = computeSignature(params.observations);
  const journeyId = `jrn-${params.clusterKey
    .replace(/[^a-z0-9-]+/gi, '-')
    .toLowerCase()
    .slice(0, 24)}-${signature.slice(0, 8)}`;

  const steps: JourneyStep[] = [];
  const dependencies: JourneyApiDependency[] = [];
  const dynamicValues: DynamicValueCandidate[] = [];
  const transactionBuckets = new Map<BusinessTransaction['category'], string[]>();

  let authProducerStepId: string | undefined;
  let csrfProducerStepId: string | undefined;
  let lastListProducerStepId: string | undefined;

  for (let idx = 0; idx < params.observations.length; idx++) {
    const obs = params.observations[idx];
    if (!obs) {
      continue;
    }
    const stepId = `step-${idx + 1}`;
    const cat = classifyTransactionCategory(obs.normalizedPath, obs.method);
    const txId = `tx-${cat}`;
    const stepDeps = new Set<string>();

    if (obs.requiresAuth && authProducerStepId && authProducerStepId !== stepId) {
      stepDeps.add(authProducerStepId);
      dependencies.push({
        fromStepId: authProducerStepId,
        toStepId: stepId,
        reason: 'auth_prerequisite',
        fieldOrHeader:
          params.authModel?.primaryStrategy === 'cookie_session' ? 'Cookie' : 'Authorization',
      });
    }

    if (obs.hasCsrfHeader && csrfProducerStepId && csrfProducerStepId !== stepId) {
      stepDeps.add(csrfProducerStepId);
      dependencies.push({
        fromStepId: csrfProducerStepId,
        toStepId: stepId,
        reason: 'csrf_prerequisite',
        fieldOrHeader: obs.hasCsrfHeader,
      });
    }

    const pathParams = Array.from(obs.normalizedPath.matchAll(/\{([^}]+)\}/g)).map(
      (m) => m[1] ?? 'id',
    );
    for (const pName of pathParams) {
      if (lastListProducerStepId && lastListProducerStepId !== stepId) {
        stepDeps.add(lastListProducerStepId);
        dependencies.push({
          fromStepId: lastListProducerStepId,
          toStepId: stepId,
          reason: 'entity_id_flow',
          fieldOrHeader: pName,
        });
      }
      dynamicValues.push(
        DynamicValueCandidateSchema.parse({
          id: `dyn-path-${stepId}-${pName}`,
          name: pName,
          kind: pName.toLowerCase().includes('uuid') ? 'uuid' : 'entity_id',
          location: 'path',
          ...(lastListProducerStepId ? { producedByStepId: lastListProducerStepId } : {}),
          consumedByStepIds: [stepId],
          mandatory: true,
          confidence: lastListProducerStepId ? 0.88 : 0.72,
          rationale: `Dynamic path segment "{${pName}}" in ${obs.method} ${obs.normalizedPath}`,
        }),
      );
    }

    // Track auth & CSRF producers
    if (
      obs.emitsAuthToken ||
      (cat === 'authentication' &&
        obs.method === 'POST' &&
        /login|signin|token|session|auth/i.test(obs.normalizedPath))
    ) {
      authProducerStepId = stepId;
      dynamicValues.push(
        DynamicValueCandidateSchema.parse({
          id: `dyn-auth-${stepId}`,
          name:
            params.authModel?.primaryStrategy === 'cookie_session'
              ? 'session_cookie'
              : 'access_token',
          kind:
            params.authModel?.primaryStrategy === 'cookie_session'
              ? 'session_cookie'
              : 'auth_token',
          location:
            params.authModel?.primaryStrategy === 'cookie_session' ? 'cookie' : 'response_body',
          producedByStepId: stepId,
          consumedByStepIds: [],
          mandatory: true,
          confidence: 0.92,
          rationale: `Authentication token issued by ${obs.method} ${obs.normalizedPath}`,
        }),
      );
    }

    if (obs.emitsCsrfToken || /csrf|xsrf/i.test(obs.normalizedPath)) {
      csrfProducerStepId = stepId;
      dynamicValues.push(
        DynamicValueCandidateSchema.parse({
          id: `dyn-csrf-${stepId}`,
          name: obs.hasCsrfHeader ?? 'csrf_token',
          kind: 'csrf_token',
          location: 'header',
          producedByStepId: stepId,
          consumedByStepIds: [],
          mandatory: true,
          confidence: 0.9,
          rationale: `CSRF token issued by ${obs.method} ${obs.normalizedPath}`,
        }),
      );
    }

    if (obs.method === 'GET' && !obs.normalizedPath.includes('{')) {
      lastListProducerStepId = stepId;
    }

    // Redact headers and body template defensively
    const safeHeaders = redactHeaders(obs.headers).value;
    const safeBody = obs.requestBodyTemplate
      ? redactSensitiveText(obs.requestBodyTemplate).value
      : undefined;

    const bucket = transactionBuckets.get(cat) ?? [];
    bucket.push(stepId);
    transactionBuckets.set(cat, bucket);

    steps.push(
      JourneyStepSchema.parse({
        id: stepId,
        order: idx + 1,
        name: `${obs.method} ${obs.normalizedPath}`,
        transactionId: txId,
        method: obs.method,
        path: obs.path,
        normalizedPath: obs.normalizedPath,
        queryParams: obs.queryParams,
        headers: safeHeaders,
        ...(safeBody ? { requestBodyTemplate: safeBody } : {}),
        expectedStatuses: [obs.status >= 100 && obs.status <= 599 ? obs.status : 200],
        requiresAuth: obs.requiresAuth,
        isStateChanging: obs.isStateChanging,
        dependsOnStepIds: Array.from(stepDeps),
        thinkTimeMs: cat === 'health_check' ? 250 : 1000,
        assertions: [
          {
            kind: 'status_in',
            expected: [obs.status >= 100 && obs.status <= 599 ? obs.status : 200],
          },
        ],
        evidenceIds: obs.evidenceIds,
      }),
    );
  }

  // Link auth/csrf dynamic value consumers
  for (const dyn of dynamicValues) {
    if (dyn.kind === 'auth_token' || dyn.kind === 'session_cookie') {
      dyn.consumedByStepIds = steps
        .filter((s) => s.requiresAuth && s.id !== dyn.producedByStepId)
        .map((s) => s.id);
    } else if (dyn.kind === 'csrf_token') {
      dyn.consumedByStepIds = steps
        .filter((s) => s.isStateChanging && s.id !== dyn.producedByStepId)
        .map((s) => s.id);
    }
  }

  const transactions: BusinessTransaction[] = Array.from(transactionBuckets.entries()).map(
    ([category, stepIds]) =>
      BusinessTransactionSchema.parse({
        id: `tx-${category}`,
        name: category.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
        category,
        stepIds,
        critical: category === 'authentication' || category === 'cart_checkout',
        slaP95Ms: category === 'cart_checkout' ? 800 : category === 'authentication' ? 500 : 400,
      }),
  );

  const uniqueSources = Array.from(new Set(params.observations.map((o) => o.source)));
  const sourceBonus = Math.min(0.15, (uniqueSources.length - 1) * 0.08);
  const stepBonus = Math.min(0.1, steps.length * 0.02);
  const confidence = Number(Math.min(0.98, 0.72 + sourceBonus + stepBonus).toFixed(3));

  const journeyEv: EvidenceReference = EvidenceReferenceSchema.parse({
    id: `ev-${journeyId}`,
    type: 'analysis_note',
    source: 'journey-intelligence-engine',
    summary: `Reconstructed canonical Journey IR "${params.name}" (${steps.length} steps, ${transactions.length} transactions, ${dynamicValues.length} dynamic values)`,
    capturedAt: now,
  });

  return JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    irVersion: JOURNEY_IR_VERSION,
    id: journeyId,
    applicationId: params.applicationId,
    environment: params.environment,
    name: params.name,
    description: `Engine-independent canonical user journey clustered under "${params.clusterKey}"`,
    clusterKey: params.clusterKey,
    signatureFingerprint: signature,
    baseUrl: params.baseUrl,
    entryPoint: steps[0]?.normalizedPath ?? '/',
    steps,
    transactions,
    dependencies,
    dynamicValues,
    observationCount: 1,
    sources: uniqueSources,
    confidence,
    evidence: [...params.evidence, journeyEv],
    createdAt: now,
    updatedAt: now,
  });
}

function buildClusteredSequencesFromEndpoints(
  endpoints: readonly ApiEndpoint[],
): { name: string; clusterKey: string; steps: RawStepObservation[] }[] {
  const clusters = new Map<string, ApiEndpoint[]>();
  const authEndpoints: ApiEndpoint[] = [];

  for (const ep of endpoints) {
    const cat = classifyTransactionCategory(ep.normalizedPath, ep.method);
    if (cat === 'authentication') {
      authEndpoints.push(ep);
      continue;
    }
    const clusterKey =
      cat === 'browse_catalog' || cat === 'detail_view' || cat === 'search'
        ? 'browse-and-discover'
        : cat === 'cart_checkout'
          ? 'checkout-flow'
          : cat === 'account_management'
            ? 'account-workflow'
            : cat === 'health_check'
              ? 'platform-health'
              : 'core-api-flow';
    const arr = clusters.get(clusterKey) ?? [];
    arr.push(ep);
    clusters.set(clusterKey, arr);
  }

  const sequences: { name: string; clusterKey: string; steps: RawStepObservation[] }[] = [];
  for (const [clusterKey, eps] of clusters.entries()) {
    // Order: auth prerequisites first if any step needs auth, then GETs before mutations
    const needsAuth = eps.some((e) => e.requiresAuth);
    const ordered: ApiEndpoint[] = [
      ...(needsAuth ? authEndpoints : []),
      ...eps.sort((a, b) => {
        if (a.isStateChanging !== b.isStateChanging) {
          return a.isStateChanging ? 1 : -1;
        }
        return a.normalizedPath.localeCompare(b.normalizedPath);
      }),
    ];
    if (ordered.length === 0) {
      continue;
    }
    sequences.push({
      clusterKey,
      name: clusterKey
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' '),
      steps: ordered.map((ep) => ({
        method: ep.method,
        path: ep.path,
        normalizedPath: ep.normalizedPath,
        status: ep.responseStatuses[0] ?? 200,
        headers: {},
        queryParams: {},
        requiresAuth: ep.requiresAuth,
        isStateChanging: ep.isStateChanging,
        source: ep.sources[0] === 'manual' ? 'synthesized' : (ep.sources[0] ?? 'synthesized'),
        evidenceIds: ep.evidenceIds,
        emitsAuthToken:
          classifyTransactionCategory(ep.normalizedPath, ep.method) === 'authentication' &&
          ep.method === 'POST',
        emitsCsrfToken: /csrf|xsrf/i.test(ep.normalizedPath),
      })),
    });
  }

  if (sequences.length === 0 && authEndpoints.length > 0) {
    sequences.push({
      clusterKey: 'authentication-flow',
      name: 'Authentication Flow',
      steps: authEndpoints.map((ep) => ({
        method: ep.method,
        path: ep.path,
        normalizedPath: ep.normalizedPath,
        status: ep.responseStatuses[0] ?? 200,
        headers: {},
        queryParams: {},
        requiresAuth: ep.requiresAuth,
        isStateChanging: ep.isStateChanging,
        source: ep.sources[0] === 'manual' ? 'synthesized' : (ep.sources[0] ?? 'synthesized'),
        evidenceIds: ep.evidenceIds,
        emitsAuthToken: ep.method === 'POST',
        emitsCsrfToken: /csrf|xsrf/i.test(ep.normalizedPath),
      })),
    });
  }

  return sequences;
}

/**
 * Reconstructs, clusters, deduplicates, and scores canonical engine-independent
 * Journey IRs from discovery bundles, browser traces, and redacted HAR captures.
 */
export function analyzeJourneys(input: JourneyObservationInput): JourneyCatalog {
  const candidates: JourneyIR[] = [];
  const bundleEvidence = input.discoveryBundle?.evidence ?? [];
  const authModel = input.discoveryBundle?.authModel;

  // 1. Reconstruct from sequential HAR transactions if provided
  if (input.harTransactions && input.harTransactions.length > 0) {
    const harSteps: RawStepObservation[] = input.harTransactions.map((tx) => ({
      method: tx.method,
      path: tx.path,
      normalizedPath: tx.normalizedPath,
      status: tx.status,
      headers: tx.requestHeaders,
      queryParams: Object.fromEntries(tx.queryParamNames.map((q) => [q, `{${q}}`])),
      ...(tx.requestBodyPreview ? { requestBodyTemplate: tx.requestBodyPreview } : {}),
      requiresAuth: tx.hadAuthHeader || tx.hadCookieHeader,
      isStateChanging: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(tx.method),
      source: 'har',
      evidenceIds: bundleEvidence.map((e) => e.id),
      ...(tx.hadCsrfHeader ? { hasCsrfHeader: tx.hadCsrfHeader } : {}),
      emitsAuthToken:
        tx.setCookieNames.some((c) => !/csrf|xsrf/i.test(c)) ||
        tx.responseJsonKeys.some((k) =>
          /^(?:access_?token|id_?token|refresh_?token|auth_?token|jwt|session_?id|token)$/i.test(k),
        ),
      emitsCsrfToken:
        tx.setCookieNames.some((c) => /csrf|xsrf/i.test(c)) ||
        tx.responseJsonKeys.some((k) => /csrf|xsrf/i.test(k)),
    }));
    candidates.push(
      buildJourneyFromSequence({
        applicationId: input.applicationId,
        environment: input.environment,
        baseUrl: input.baseUrl,
        name: 'Observed HAR User Journey',
        clusterKey: 'har-observed-flow',
        observations: harSteps,
        ...(authModel ? { authModel } : {}),
        evidence: bundleEvidence,
      }),
    );
  }

  // 2. Reconstruct from BrowserExplorationTrace if present
  const trace = input.browserTrace ?? input.discoveryBundle?.browserTrace;
  if (trace && trace.networkCalls.length > 0) {
    const browserSteps: RawStepObservation[] = trace.networkCalls.map((call) => ({
      method: call.method,
      path: new URL(call.url).pathname,
      normalizedPath: call.normalizedPath,
      status: call.status,
      headers: call.requestHeaders,
      queryParams: {},
      ...(call.requestBodyPreview ? { requestBodyTemplate: call.requestBodyPreview } : {}),
      requiresAuth: Boolean(
        call.requestHeaders['Authorization'] ??
        call.requestHeaders['authorization'] ??
        call.requestHeaders['Cookie'] ??
        call.requestHeaders['cookie'],
      ),
      isStateChanging: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method),
      source: 'browser',
      evidenceIds: trace.evidence.map((e) => e.id),
      emitsCsrfToken: /csrf|xsrf/i.test(call.normalizedPath),
    }));
    candidates.push(
      buildJourneyFromSequence({
        applicationId: input.applicationId,
        environment: input.environment,
        baseUrl: input.baseUrl,
        name: 'Browser Explored User Journey',
        clusterKey: 'browser-explored-flow',
        observations: browserSteps,
        ...(authModel ? { authModel } : {}),
        evidence: trace.evidence,
      }),
    );
  }

  // 3. Reconstruct clustered journeys from EndpointInventory
  const endpoints = input.discoveryBundle?.endpointInventory.endpoints ?? [];
  if (endpoints.length > 0) {
    const clustered = buildClusteredSequencesFromEndpoints(endpoints);
    for (const seq of clustered) {
      candidates.push(
        buildJourneyFromSequence({
          applicationId: input.applicationId,
          environment: input.environment,
          baseUrl: input.baseUrl,
          name: seq.name,
          clusterKey: seq.clusterKey,
          observations: seq.steps,
          ...(authModel ? { authModel } : {}),
          evidence: bundleEvidence,
        }),
      );
    }
  }

  // 4. Deduplicate by canonical signatureFingerprint
  const bySignature = new Map<string, JourneyIR>();
  let deduplicatedCount = 0;

  for (const cand of candidates) {
    const existing = bySignature.get(cand.signatureFingerprint);
    if (!existing) {
      bySignature.set(cand.signatureFingerprint, cand);
    } else {
      deduplicatedCount += 1;
      const mergedSources = Array.from(new Set([...existing.sources, ...cand.sources]));
      const mergedEvidenceMap = new Map(existing.evidence.map((e) => [e.id, e]));
      for (const e of cand.evidence) {
        if (!mergedEvidenceMap.has(e.id)) {
          mergedEvidenceMap.set(e.id, e);
        }
      }
      bySignature.set(
        cand.signatureFingerprint,
        JourneyIRSchema.parse({
          ...existing,
          observationCount: existing.observationCount + cand.observationCount,
          sources: mergedSources,
          confidence: Number(
            Math.min(0.99, Math.max(existing.confidence, cand.confidence) + 0.04).toFixed(3),
          ),
          evidence: Array.from(mergedEvidenceMap.values()),
          updatedAt: new Date().toISOString(),
        }),
      );
    }
  }

  return JourneyCatalogSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: input.applicationId,
    environment: input.environment,
    journeys: Array.from(bySignature.values()),
    deduplicatedCount,
    generatedAt: new Date().toISOString(),
  });
}

const ENGINE_LEAKAGE_PATTERNS: readonly RegExp[] = [
  /\bk6\/http\b/i,
  /\b__VU\b/,
  /\bHTTPSamplerProxy\b/,
  /\bjmeterTestPlan\b/i,
];

/**
 * Validates a Canonical Journey IR for schema integrity, DAG acyclicity,
 * engine-independence, zero raw secrets, and dynamic dependency completeness.
 */
export function validateJourneyIR(journey: JourneyIR): JourneyValidationReport {
  const errors: JourneyValidationIssue[] = [];
  const warnings: JourneyValidationIssue[] = [];

  const parsed = JourneyIRSchema.safeParse(journey);
  if (!parsed.success) {
    errors.push({
      severity: 'error',
      code: 'SCHEMA_INVALID',
      message: parsed.error.message,
    });
  }

  // Check unique step IDs and strictly increasing order
  const stepIds = new Set<string>();
  const stepOrder = new Map<string, number>();
  for (const step of journey.steps) {
    if (stepIds.has(step.id)) {
      errors.push({
        severity: 'error',
        code: 'DUPLICATE_STEP_ID',
        message: `Duplicate step ID "${step.id}"`,
        stepId: step.id,
      });
    }
    stepIds.add(step.id);
    stepOrder.set(step.id, step.order);
  }

  // Validate step dependencies exist and point strictly backwards (acyclic causal order)
  for (const step of journey.steps) {
    for (const depId of step.dependsOnStepIds) {
      if (!stepIds.has(depId)) {
        errors.push({
          severity: 'error',
          code: 'MISSING_STEP_DEPENDENCY',
          message: `Step "${step.id}" depends on unknown step "${depId}"`,
          stepId: step.id,
        });
      } else {
        const depOrder = stepOrder.get(depId) ?? 0;
        if (depOrder >= step.order) {
          errors.push({
            severity: 'error',
            code: 'NON_CAUSAL_DEPENDENCY',
            message: `Step "${step.id}" (order ${step.order}) cannot depend on step "${depId}" (order ${depOrder})`,
            stepId: step.id,
          });
        }
      }
    }
  }

  // Verify engine-independence (no k6/JMeter syntax inside canonical IR)
  const serialized = JSON.stringify(journey);
  for (const pat of ENGINE_LEAKAGE_PATTERNS) {
    if (pat.test(serialized)) {
      errors.push({
        severity: 'error',
        code: 'ENGINE_SPECIFIC_LEAKAGE',
        message: `Canonical Journey IR must remain engine-independent (matched ${pat.source})`,
      });
    }
  }

  // Verify zero unredacted secrets inside IR
  const leakedSecrets = detectUnredactedSecrets(serialized);
  if (leakedSecrets.length > 0) {
    errors.push({
      severity: 'error',
      code: 'UNREDACTED_SECRET_DETECTED',
      message: `Unredacted sensitive material found in Journey IR: ${leakedSecrets.join(', ')}`,
    });
  }

  // Warn on unproduced mandatory dynamic values (hand-off cue for P4 Correlation)
  for (const dyn of journey.dynamicValues) {
    if (dyn.mandatory && !dyn.producedByStepId) {
      warnings.push({
        severity: 'warning',
        code: 'DYNAMIC_VALUE_NEEDS_CORRELATION_OR_DATA',
        message: `Mandatory dynamic value "${dyn.name}" (${dyn.kind}) has no upstream producer step; resolve via P4 correlation or parameterization.`,
      });
    }
  }

  // Warn on authenticated steps with no auth producer
  const hasAuthStep = journey.steps.some((s) => s.requiresAuth);
  const hasAuthDyn = journey.dynamicValues.some(
    (d) => d.kind === 'auth_token' || d.kind === 'session_cookie',
  );
  if (hasAuthStep && !hasAuthDyn) {
    warnings.push({
      severity: 'warning',
      code: 'AUTH_PRODUCER_MISSING',
      message:
        'Journey contains authenticated steps without an identified auth token/session producer step.',
    });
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

/**
 * Local-first Journey Catalog persistence under `artifacts/<appId>/journeys/`.
 */
export class JourneyCatalogStore {
  private readonly workspaceRoot: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
  }

  public getJourneysDir(applicationId: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'journeys');
  }

  public async saveCatalog(catalog: JourneyCatalog): Promise<string> {
    const dir = this.getJourneysDir(catalog.applicationId);
    await mkdir(dir, { recursive: true });
    const catalogFile = join(dir, 'journey-catalog.json');
    await atomicWriteJson(catalogFile, catalog);
    for (const j of catalog.journeys) {
      await atomicWriteJson(join(dir, `${j.id}.ir.json`), j);
    }
    return catalogFile;
  }

  public async loadCatalog(applicationId: string): Promise<JourneyCatalog | null> {
    const raw = await safeReadText(
      join(this.getJourneysDir(applicationId), 'journey-catalog.json'),
    );
    if (raw === null) {
      return null;
    }
    return JourneyCatalogSchema.parse(JSON.parse(raw));
  }

  public async loadJourney(applicationId: string, journeyId: string): Promise<JourneyIR | null> {
    const raw = await safeReadText(
      join(this.getJourneysDir(applicationId), `${journeyId}.ir.json`),
    );
    if (raw === null) {
      return null;
    }
    return JourneyIRSchema.parse(JSON.parse(raw));
  }
}
