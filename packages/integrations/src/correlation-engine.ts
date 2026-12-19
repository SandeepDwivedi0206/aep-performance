import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  CorrelationRuleSchema,
  DataDependencyGraphSchema,
  EvidenceReferenceSchema,
  ParameterizationRuleSchema,
  TestDataStrategySchema,
  atomicWriteJson,
  safeReadText,
  type AuthenticationProfile,
  type CorrelationPlan,
  type CorrelationRule,
  type DataDependencyEdge,
  type FalsePositiveCandidate,
  type JourneyIR,
  type ParameterizationRule,
  type TestDataStrategy,
  type TokenLifecycleMetadata,
} from '@ape/shared';

const STATIC_FALSE_POSITIVE_NAMES = new Set([
  'status',
  'ok',
  'true',
  'false',
  'null',
  'version',
  'type',
  'content-type',
  'accept',
  'user-agent',
  'host',
  'connection',
  'cache-control',
  'locale',
  'lang',
  'currency',
]);

const STATIC_FALSE_POSITIVE_VALUES = new Set([
  'ok',
  'true',
  'false',
  'null',
  'undefined',
  'success',
  'application/json',
  'text/html',
  'utf-8',
]);

/**
 * Evaluates a simplified deterministic JSONPath expression (e.g., `$.access_token`, `$.items[0].id`, `$.data.user.id`).
 */
export function evaluateJsonPath(payload: unknown, expression: string): string | undefined {
  if (!expression.startsWith('$.')) {
    return undefined;
  }
  const tokens = expression
    .slice(2)
    .split('.')
    .flatMap((part) => {
      const m = /^([^[]+)\[(\d+)\]$/.exec(part);
      if (m) {
        return [m[1] ?? '', Number.parseInt(m[2] ?? '0', 10)];
      }
      return [part];
    });

  let current: unknown = payload;
  for (const tok of tokens) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (typeof tok === 'number') {
      if (!Array.isArray(current)) {
        return undefined;
      }
      current = current[tok];
    } else {
      if (typeof current !== 'object' || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[tok];
    }
  }
  if (typeof current === 'string' || typeof current === 'number' || typeof current === 'boolean') {
    return String(current);
  }
  return undefined;
}

/**
 * Evaluates a regex extractor safely against response text.
 */
export function evaluateRegexExtractor(
  body: string,
  pattern: string,
  matchGroup = 1,
): string | undefined {
  try {
    const rx = new RegExp(pattern);
    const m = rx.exec(body);
    return m ? m[matchGroup] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detects false-positive correlation candidates (static constants, booleans,
 * MIME types, short trivial values, or non-dynamic header names).
 */
export function detectFalsePositiveCandidate(
  name: string,
  sampleValue?: string,
): FalsePositiveCandidate | null {
  const lowerName = name.trim().toLowerCase();
  if (STATIC_FALSE_POSITIVE_NAMES.has(lowerName)) {
    return {
      name,
      ...(sampleValue !== undefined ? { sampleValue } : {}),
      reason: `Field "${name}" is a static/protocol constant, not a dynamic session or entity value`,
    };
  }
  if (sampleValue !== undefined) {
    const trimmed = sampleValue.trim();
    if (trimmed.length < 3) {
      return {
        name,
        sampleValue,
        reason: `Sample value "${trimmed}" is too short (<3 chars) to safely correlate without false matches`,
      };
    }
    if (STATIC_FALSE_POSITIVE_VALUES.has(trimmed.toLowerCase())) {
      return {
        name,
        sampleValue,
        reason: `Sample value "${trimmed}" is a constant literal`,
      };
    }
  }
  return null;
}

function sanitizeVarName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'dyn_var';
}

function mapSessionIsolationToLifecycleScope(
  isolation: AuthenticationProfile['sessionIsolation'],
): CorrelationRule['lifecycleScope'] {
  if (isolation === 'shared_setup_token') {
    return 'setup';
  }
  if (isolation === 'per_iteration_fresh') {
    return 'per_iteration';
  }
  return 'per_vu';
}

function mapTokenExtractionLocationToExtractorType(
  loc: TokenLifecycleMetadata['extractionLocation'],
): CorrelationRule['extractorType'] {
  if (loc === 'json_body') return 'jsonpath';
  if (loc === 'header') return 'header';
  if (loc === 'cookie') return 'cookie';
  return 'regex';
}

export interface AnalyzeCorrelationOptions {
  readonly journey: JourneyIR;
  readonly authProfile?: AuthenticationProfile;
  readonly sampleResponsesByStepId?: Readonly<
    Record<string, { body?: string; headers?: Record<string, string> }>
  >;
  readonly additionalCandidates?: readonly { name: string; sampleValue?: string }[];
  readonly customRules?: readonly CorrelationRule[];
}

/**
 * Builds an evidence-backed CorrelationPlan (extractors, dependency graph,
 * false-positive filtering, parameterization rules, and test data strategy)
 * from a Canonical Journey IR.
 */
export function buildCorrelationPlan(options: AnalyzeCorrelationOptions): CorrelationPlan {
  const { journey, authProfile } = options;
  const now = new Date().toISOString();
  const planId = `corr-${journey.id}-${createHash('sha256').update(journey.signatureFingerprint).digest('hex').slice(0, 8)}`;

  const rules: CorrelationRule[] = [...(options.customRules ?? [])];
  const unresolvedMandatoryValues: string[] = [];
  const filteredFalsePositives: FalsePositiveCandidate[] = [];
  const edges: DataDependencyEdge[] = [];

  const authLifecycleScope = authProfile
    ? mapSessionIsolationToLifecycleScope(authProfile.sessionIsolation)
    : undefined;
  const authIsRefreshable = Boolean(
    authProfile?.authEndpoints.refresh ||
    authProfile?.tokens.some((t) => t.tokenKind === 'refresh_token'),
  );
  const accessTokenMeta = authProfile?.tokens.find((t) => t.tokenKind === 'access_token');
  const sessionCookieMeta = authProfile?.tokens.find((t) => t.tokenKind === 'session_cookie');
  const csrfTokenMeta = authProfile?.tokens.find((t) => t.tokenKind === 'csrf_token');
  const refreshTokenMeta = authProfile?.tokens.find((t) => t.tokenKind === 'refresh_token');

  for (const extra of options.additionalCandidates ?? []) {
    const fp = detectFalsePositiveCandidate(extra.name, extra.sampleValue);
    if (fp) {
      filteredFalsePositives.push(fp);
    }
  }

  const evidenceId = `ev-${planId}`;
  const stepById = new Map(journey.steps.map((s) => [s.id, s]));

  // Derive correlation rules from JourneyIR dynamicValues
  for (const dyn of journey.dynamicValues) {
    const fp = detectFalsePositiveCandidate(dyn.name);
    if (fp) {
      filteredFalsePositives.push(fp);
      continue;
    }

    const varName = sanitizeVarName(dyn.name);
    if (rules.some((r) => r.variableName === varName)) {
      continue;
    }

    if (!dyn.producedByStepId || !stepById.has(dyn.producedByStepId)) {
      if (dyn.mandatory) {
        unresolvedMandatoryValues.push(dyn.name);
      }
      continue;
    }

    const consumers =
      dyn.consumedByStepIds.length > 0
        ? dyn.consumedByStepIds.filter((id) => stepById.has(id))
        : journey.steps
            .filter((s) => s.order > (stepById.get(dyn.producedByStepId ?? '')?.order ?? 0))
            .slice(0, 1)
            .map((s) => s.id);

    if (consumers.length === 0) {
      // Dynamic value is produced (e.g. login at end of journey) with no downstream consumer yet
      continue;
    }

    const sample = options.sampleResponsesByStepId?.[dyn.producedByStepId];
    let extractorType: CorrelationRule['extractorType'] = 'jsonpath';
    let expression = `$.${dyn.name}`;
    let kind: CorrelationRule['kind'] = 'custom';
    let injectionLocation: 'header' | 'cookie' | 'path' | 'query' | 'body' = 'path';
    let targetName = dyn.name;
    let templatePattern = `{{${varName}}}`;

    let ruleLifecycleScope: CorrelationRule['lifecycleScope'] | undefined;
    let ruleRefreshable: boolean | undefined;

    if (dyn.kind === 'auth_token') {
      kind = 'auth_token';
      if (accessTokenMeta) {
        extractorType = mapTokenExtractionLocationToExtractorType(
          accessTokenMeta.extractionLocation,
        );
        expression = accessTokenMeta.extractionExpression;
        injectionLocation = accessTokenMeta.injectionLocation;
        targetName = accessTokenMeta.injectionTargetName;
        templatePattern = accessTokenMeta.injectionTemplate.replace(
          /\{\{[^}]+\}\}/g,
          `{{${varName}}}`,
        );
      } else {
        extractorType = 'jsonpath';
        expression = '$.access_token';
        if (sample?.body) {
          try {
            const obj = JSON.parse(sample.body) as Record<string, unknown>;
            if ('token' in obj && !('access_token' in obj)) {
              expression = '$.token';
            }
          } catch {
            extractorType = 'regex';
            expression = '"(?:access_token|token)"\\s*:\\s*"([^"]+)"';
          }
        }
        injectionLocation = 'header';
        targetName = 'Authorization';
        templatePattern = `Bearer {{${varName}}}`;
      }
      ruleLifecycleScope = authLifecycleScope;
      ruleRefreshable = authProfile ? authIsRefreshable : undefined;
    } else if (dyn.kind === 'session_cookie') {
      kind = 'session_cookie';
      if (sessionCookieMeta) {
        extractorType = mapTokenExtractionLocationToExtractorType(
          sessionCookieMeta.extractionLocation,
        );
        expression = sessionCookieMeta.extractionExpression;
        injectionLocation = sessionCookieMeta.injectionLocation;
        targetName = sessionCookieMeta.injectionTargetName;
        templatePattern = sessionCookieMeta.injectionTemplate.replace(
          /\{\{[^}]+\}\}/g,
          `{{${varName}}}`,
        );
      } else {
        extractorType = 'cookie';
        expression = 'sid';
        if (sample?.headers) {
          const sc = sample.headers['set-cookie'] ?? sample.headers['Set-Cookie'];
          const cName = sc?.split('=')[0]?.trim();
          if (cName) {
            expression = cName;
          }
        }
        injectionLocation = 'cookie';
        targetName = expression;
        templatePattern = `${expression}={{${varName}}}`;
      }
      ruleLifecycleScope = authLifecycleScope;
      ruleRefreshable = authProfile ? authIsRefreshable : undefined;
    } else if (dyn.kind === 'csrf_token') {
      kind = 'csrf_token';
      if (csrfTokenMeta) {
        extractorType = mapTokenExtractionLocationToExtractorType(csrfTokenMeta.extractionLocation);
        expression = csrfTokenMeta.extractionExpression;
        injectionLocation = csrfTokenMeta.injectionLocation;
        targetName = csrfTokenMeta.injectionTargetName;
        templatePattern = csrfTokenMeta.injectionTemplate.replace(
          /\{\{[^}]+\}\}/g,
          `{{${varName}}}`,
        );
      } else {
        extractorType = 'jsonpath';
        expression = '$.csrfToken';
        if (sample?.headers && (sample.headers['x-csrf-token'] || sample.headers['X-CSRF-Token'])) {
          extractorType = 'header';
          expression = 'X-CSRF-Token';
        }
        injectionLocation = 'header';
        targetName = dyn.name.toLowerCase().includes('csrf') ? dyn.name : 'X-CSRF-Token';
        templatePattern = `{{${varName}}}`;
      }
      ruleLifecycleScope = authLifecycleScope;
    } else if (dyn.kind === 'entity_id' || dyn.kind === 'uuid') {
      kind = dyn.kind;
      extractorType = 'jsonpath';
      expression = '$.items[0].id';
      if (sample?.body) {
        try {
          const parsed = JSON.parse(sample.body) as unknown;
          if (evaluateJsonPath(parsed, '$.items[0].id') !== undefined) {
            expression = '$.items[0].id';
          } else if (evaluateJsonPath(parsed, '$.id') !== undefined) {
            expression = '$.id';
          } else if (evaluateJsonPath(parsed, '$.data[0].id') !== undefined) {
            expression = '$.data[0].id';
          }
        } catch {
          extractorType = 'regex';
          expression = '"id"\\s*:\\s*"?([A-Za-z0-9_-]+)"?';
        }
      }
      injectionLocation = 'path';
      targetName = dyn.name;
      templatePattern = `{{${varName}}}`;
    }

    const rule = CorrelationRuleSchema.parse({
      id: `crule-${varName}`,
      variableName: varName,
      kind,
      mandatory: dyn.mandatory,
      producerStepId: dyn.producedByStepId,
      extractorType,
      expression,
      matchGroup: 1,
      injections: consumers.map((cId) => ({
        stepId: cId,
        location: injectionLocation,
        targetName,
        templatePattern,
      })),
      reviewStatus: 'proposed',
      confidence: dyn.confidence,
      evidenceIds: [evidenceId],
      rationale: dyn.rationale || `Extracted from ${dyn.producedByStepId} via ${extractorType}`,
      ...(ruleLifecycleScope ? { lifecycleScope: ruleLifecycleScope } : {}),
      ...(ruleRefreshable !== undefined ? { refreshable: ruleRefreshable } : {}),
    });

    rules.push(rule);
  }

  // Emit authProfile-derived rules (access_token, session_cookie, refresh_token, csrf_token) when not already emitted
  if (authProfile && authProfile.primaryMechanism !== 'none') {
    const authProducerStep =
      journey.steps.find(
        (s) =>
          (authProfile.authEndpoints.login &&
            s.normalizedPath === authProfile.authEndpoints.login) ||
          (authProfile.authEndpoints.token &&
            s.normalizedPath === authProfile.authEndpoints.token) ||
          /\/(?:login|signin|sign-in|auth\/token|oauth2?\/token)\b/i.test(s.normalizedPath),
      ) ?? undefined;

    const protectedConsumerSteps = authProducerStep
      ? journey.steps.filter((s) => s.order > authProducerStep.order && s.requiresAuth)
      : [];

    if (authProducerStep && protectedConsumerSteps.length > 0) {
      if (
        accessTokenMeta &&
        !rules.some((r) => r.kind === 'auth_token' && r.variableName !== 'refresh_token')
      ) {
        rules.push(
          CorrelationRuleSchema.parse({
            id: 'crule-auth-access-token',
            variableName: 'access_token',
            kind: 'auth_token',
            mandatory: true,
            producerStepId: authProducerStep.id,
            extractorType: mapTokenExtractionLocationToExtractorType(
              accessTokenMeta.extractionLocation,
            ),
            expression: accessTokenMeta.extractionExpression,
            matchGroup: 1,
            injections: protectedConsumerSteps.map((c) => ({
              stepId: c.id,
              location: accessTokenMeta.injectionLocation,
              targetName: accessTokenMeta.injectionTargetName,
              templatePattern: accessTokenMeta.injectionTemplate.replace(
                /\{\{[^}]+\}\}/g,
                '{{access_token}}',
              ),
            })),
            reviewStatus: 'proposed',
            confidence: authProfile.confidence,
            evidenceIds: [evidenceId],
            rationale: `Derived from AuthenticationProfile (${authProfile.id}) access_token extractor "${accessTokenMeta.extractionExpression}"`,
            ...(authLifecycleScope ? { lifecycleScope: authLifecycleScope } : {}),
            refreshable: authIsRefreshable,
          }),
        );
      }

      if (sessionCookieMeta && !rules.some((r) => r.kind === 'session_cookie')) {
        const cookieVar = sanitizeVarName(sessionCookieMeta.extractionExpression);
        rules.push(
          CorrelationRuleSchema.parse({
            id: `crule-${cookieVar}`,
            variableName: cookieVar,
            kind: 'session_cookie',
            mandatory: true,
            producerStepId: authProducerStep.id,
            extractorType: mapTokenExtractionLocationToExtractorType(
              sessionCookieMeta.extractionLocation,
            ),
            expression: sessionCookieMeta.extractionExpression,
            matchGroup: 1,
            injections: protectedConsumerSteps.map((c) => ({
              stepId: c.id,
              location: sessionCookieMeta.injectionLocation,
              targetName: sessionCookieMeta.injectionTargetName,
              templatePattern: sessionCookieMeta.injectionTemplate.replace(
                /\{\{[^}]+\}\}/g,
                `{{${cookieVar}}}`,
              ),
            })),
            reviewStatus: 'proposed',
            confidence: authProfile.confidence,
            evidenceIds: [evidenceId],
            rationale: `Derived from AuthenticationProfile (${authProfile.id}) session cookie "${sessionCookieMeta.extractionExpression}"`,
            ...(authLifecycleScope ? { lifecycleScope: authLifecycleScope } : {}),
            refreshable: authIsRefreshable,
          }),
        );
      }

      if (refreshTokenMeta && !rules.some((r) => r.variableName === 'refresh_token')) {
        const refreshConsumer =
          journey.steps.find(
            (s) =>
              s.order > authProducerStep.order &&
              ((authProfile.authEndpoints.refresh &&
                s.normalizedPath === authProfile.authEndpoints.refresh) ||
                /\/refresh\b/i.test(s.normalizedPath)),
          ) ?? protectedConsumerSteps[0];
        if (refreshConsumer) {
          rules.push(
            CorrelationRuleSchema.parse({
              id: 'crule-refresh-token',
              variableName: 'refresh_token',
              kind: 'auth_token',
              mandatory: false,
              producerStepId: authProducerStep.id,
              extractorType: mapTokenExtractionLocationToExtractorType(
                refreshTokenMeta.extractionLocation,
              ),
              expression: refreshTokenMeta.extractionExpression,
              matchGroup: 1,
              injections: [
                {
                  stepId: refreshConsumer.id,
                  location: refreshTokenMeta.injectionLocation,
                  targetName: refreshTokenMeta.injectionTargetName,
                  templatePattern: refreshTokenMeta.injectionTemplate.replace(
                    /\{\{[^}]+\}\}/g,
                    '{{refresh_token}}',
                  ),
                },
              ],
              reviewStatus: 'proposed',
              confidence: authProfile.confidence,
              evidenceIds: [evidenceId],
              rationale: `Derived from AuthenticationProfile (${authProfile.id}) refresh_token extractor "${refreshTokenMeta.extractionExpression}"`,
              ...(authLifecycleScope ? { lifecycleScope: authLifecycleScope } : {}),
              refreshable: true,
            }),
          );
        }
      }
    }

    if (csrfTokenMeta && !rules.some((r) => r.kind === 'csrf_token')) {
      const csrfProducer =
        journey.steps.find(
          (s) =>
            (authProfile.authEndpoints.csrf &&
              s.normalizedPath === authProfile.authEndpoints.csrf) ||
            (authProfile.csrfProtection?.sourceEndpoint &&
              s.normalizedPath === authProfile.csrfProtection.sourceEndpoint),
        ) ?? authProducerStep;
      const csrfConsumers = csrfProducer
        ? journey.steps.filter((s) => s.order > csrfProducer.order && s.isStateChanging)
        : [];
      if (csrfProducer && csrfConsumers.length > 0) {
        rules.push(
          CorrelationRuleSchema.parse({
            id: 'crule-csrf-token',
            variableName: 'csrf_token',
            kind: 'csrf_token',
            mandatory: true,
            producerStepId: csrfProducer.id,
            extractorType: mapTokenExtractionLocationToExtractorType(
              csrfTokenMeta.extractionLocation,
            ),
            expression: csrfTokenMeta.extractionExpression,
            matchGroup: 1,
            injections: csrfConsumers.map((c) => ({
              stepId: c.id,
              location: csrfTokenMeta.injectionLocation,
              targetName: csrfTokenMeta.injectionTargetName,
              templatePattern: csrfTokenMeta.injectionTemplate.replace(
                /\{\{[^}]+\}\}/g,
                '{{csrf_token}}',
              ),
            })),
            reviewStatus: 'proposed',
            confidence: authProfile.confidence,
            evidenceIds: [evidenceId],
            rationale: `Derived from AuthenticationProfile (${authProfile.id}) csrf_token extractor "${csrfTokenMeta.extractionExpression}"`,
            ...(authLifecycleScope ? { lifecycleScope: authLifecycleScope } : {}),
          }),
        );
      }
    }
  }

  // Check for authenticated steps when no auth correlation rule exists
  const hasAuthStep = journey.steps.some((s) => s.requiresAuth);
  const hasAuthRule = rules.some((r) => r.kind === 'auth_token' || r.kind === 'session_cookie');
  const hasValidAuthProfileLifecycle = Boolean(
    authProfile &&
    authProfile.primaryMechanism !== 'none' &&
    authProfile.requiredSecretRefs.length > 0 &&
    (authProfile.authEndpoints.login ||
      authProfile.authEndpoints.token ||
      authProfile.primaryMechanism === 'bearer_jwt' ||
      authProfile.primaryMechanism === 'cookie_session' ||
      authProfile.primaryMechanism === 'api_key' ||
      authProfile.primaryMechanism === 'basic' ||
      authProfile.detectedMechanisms.includes('bearer_jwt')),
  );
  if (
    hasAuthStep &&
    !hasAuthRule &&
    !hasValidAuthProfileLifecycle &&
    !unresolvedMandatoryValues.includes('auth_credentials')
  ) {
    unresolvedMandatoryValues.push('auth_credentials');
  }
  if (
    authProfile &&
    authProfile.primaryMechanism !== 'none' &&
    authProfile.failurePolicy.failClosed &&
    hasAuthStep &&
    authProfile.requiredSecretRefs.length === 0 &&
    !unresolvedMandatoryValues.includes('auth_secret_references')
  ) {
    unresolvedMandatoryValues.push('auth_secret_references');
  }

  for (const r of rules) {
    for (const inj of r.injections) {
      edges.push({
        fromStepId: r.producerStepId,
        toStepId: inj.stepId,
        variableName: r.variableName,
        extractorType: r.extractorType,
        injectionLocation: inj.location,
        mandatory: r.mandatory,
      });
    }
  }

  // Parameterization rules & Test Data Strategy
  const parameterRules: ParameterizationRule[] = [];
  const seenParams = new Set<string>();

  for (const step of journey.steps) {
    // Login credentials -> secret_ref (never hardcoded credentials)
    if (
      step.method === 'POST' &&
      /login|signin|sign-in|auth\/token/i.test(step.normalizedPath) &&
      !seenParams.has('test_user_credentials')
    ) {
      seenParams.add('test_user_credentials');
      parameterRules.push(
        ParameterizationRuleSchema.parse({
          id: 'param-auth-creds',
          parameterName: 'test_user_credentials',
          sourceType: 'secret_ref',
          columnOrField: 'username,password',
          sharingMode: 'per_vu_unique',
          usedInStepIds: [step.id],
          secretRefName: 'load-test-credentials',
          rationale:
            'Authentication credentials must be supplied via local secret references or dedicated test-user pool, never hardcoded.',
        }),
      );
    }

    // Query parameters -> CSV dataset parameterization
    for (const qp of Object.keys(step.queryParams)) {
      const pName = sanitizeVarName(`query_${qp}`);
      if (seenParams.has(pName)) {
        continue;
      }
      seenParams.add(pName);
      parameterRules.push(
        ParameterizationRuleSchema.parse({
          id: `param-${pName}`,
          parameterName: pName,
          sourceType: 'csv_dataset',
          datasetPath: `artifacts/${journey.applicationId}/testdata/${pName}.csv`,
          columnOrField: qp,
          sharingMode: 'per_iteration_sequential',
          usedInStepIds: [step.id],
          rationale: `Parameterize query parameter "${qp}" for realistic cache-busting and data diversity.`,
        }),
      );
    }
  }

  const hasMutations = journey.steps.some((s) => s.isStateChanging);
  const testDataStrategy: TestDataStrategy = TestDataStrategySchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: journey.applicationId,
    journeyId: journey.id,
    isolationModel: hasAuthStep
      ? 'dedicated_test_accounts'
      : hasMutations
        ? 'synthetic_per_vu'
        : 'read_only_shared_catalog',
    minimumDatasetRows: hasMutations ? 500 : 100,
    recyclable: !hasMutations,
    cleanupRequired: hasMutations,
    parameterRules,
    notes: [
      'Never embed production credentials or PII in generated datasets or scripts.',
      hasMutations
        ? 'Journey contains state-changing operations; use isolated synthetic data and post-test cleanup.'
        : 'Read-only journey can safely share parameterized lookup datasets across VUs.',
    ],
    generatedAt: now,
  });

  const plan = CorrelationPlanSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: planId,
    applicationId: journey.applicationId,
    journeyId: journey.id,
    ...(authProfile ? { authProfileId: authProfile.id } : {}),
    rules,
    unresolvedMandatoryValues,
    filteredFalsePositives,
    dependencyGraph: DataDependencyGraphSchema.parse({
      journeyId: journey.id,
      nodes: journey.steps.map((s) => s.id),
      edges,
    }),
    testDataStrategy,
    evidence: [
      EvidenceReferenceSchema.parse({
        id: evidenceId,
        type: 'analysis_note',
        source: 'correlation-engine',
        summary: `Derived ${rules.length} correlation rule(s), ${parameterRules.length} parameterization rule(s), ${unresolvedMandatoryValues.length} unresolved mandatory value(s), and filtered ${filteredFalsePositives.length} false positive(s)`,
        capturedAt: now,
      }),
    ],
    validated: false,
    validationErrors: [],
    generatedAt: now,
  });

  return validateCorrelationPlan(plan, journey, options.sampleResponsesByStepId);
}

/**
 * Validates every correlation rule's extractor syntax, causal step ordering,
 * sample extraction behavior (when samples provided), and completeness.
 */
export function validateCorrelationPlan(
  plan: CorrelationPlan,
  journey: JourneyIR,
  sampleResponsesByStepId?: Readonly<
    Record<string, { body?: string; headers?: Record<string, string> }>
  >,
): CorrelationPlan {
  const errors: string[] = [];
  const stepOrder = new Map(journey.steps.map((s) => [s.id, s.order]));

  for (const rule of plan.rules) {
    const prodOrder = stepOrder.get(rule.producerStepId);
    if (prodOrder === undefined) {
      errors.push(`Rule "${rule.id}": unknown producerStepId "${rule.producerStepId}"`);
      continue;
    }

    for (const inj of rule.injections) {
      const consOrder = stepOrder.get(inj.stepId);
      if (consOrder === undefined) {
        errors.push(`Rule "${rule.id}": unknown consumer stepId "${inj.stepId}"`);
      } else if (consOrder <= prodOrder) {
        errors.push(
          `Rule "${rule.id}": consumer step "${inj.stepId}" (order ${consOrder}) must execute after producer "${rule.producerStepId}" (order ${prodOrder})`,
        );
      }
    }

    if (rule.extractorType === 'jsonpath' && !rule.expression.startsWith('$.')) {
      errors.push(
        `Rule "${rule.id}": invalid JSONPath "${rule.expression}" (must start with "$." )`,
      );
    } else if (rule.extractorType === 'regex') {
      try {
        new RegExp(rule.expression);
      } catch {
        errors.push(`Rule "${rule.id}": invalid regular expression "${rule.expression}"`);
      }
    }

    // Verify extractor against provided sample response if available
    const sample = sampleResponsesByStepId?.[rule.producerStepId];
    if (sample) {
      if (rule.extractorType === 'jsonpath' && sample.body) {
        try {
          const parsed = JSON.parse(sample.body) as unknown;
          const extracted = evaluateJsonPath(parsed, rule.expression);
          if (extracted === undefined) {
            errors.push(
              `Rule "${rule.id}": JSONPath "${rule.expression}" matched nothing in sample response for "${rule.producerStepId}"`,
            );
          }
        } catch {
          errors.push(
            `Rule "${rule.id}": sample response for "${rule.producerStepId}" is not valid JSON for JSONPath extraction`,
          );
        }
      } else if (rule.extractorType === 'regex' && sample.body) {
        const extracted = evaluateRegexExtractor(sample.body, rule.expression, rule.matchGroup);
        if (extracted === undefined) {
          errors.push(
            `Rule "${rule.id}": regex "${rule.expression}" matched nothing in sample response for "${rule.producerStepId}"`,
          );
        }
      }
    }
  }

  for (const unresolved of plan.unresolvedMandatoryValues) {
    errors.push(`Mandatory dynamic dependency "${unresolved}" is unresolved`);
  }

  return CorrelationPlanSchema.parse({
    ...plan,
    validated: errors.length === 0,
    validationErrors: errors,
  });
}

export class CorrelationPlanStore {
  private readonly workspaceRoot: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
  }

  public getDir(applicationId: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'correlations');
  }

  public async savePlan(plan: CorrelationPlan): Promise<string> {
    const dir = this.getDir(plan.applicationId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${plan.journeyId}.correlation.json`);
    await atomicWriteJson(file, plan);
    return file;
  }

  public async loadPlan(applicationId: string, journeyId: string): Promise<CorrelationPlan | null> {
    const raw = await safeReadText(
      join(this.getDir(applicationId), `${journeyId}.correlation.json`),
    );
    if (raw === null) {
      return null;
    }
    return CorrelationPlanSchema.parse(JSON.parse(raw));
  }
}
