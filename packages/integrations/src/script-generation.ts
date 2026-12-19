import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { detectUnredactedSecrets } from '@ape/policy';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  GeneratedScriptArtifactSchema,
  ScriptValidationReportSchema,
  ValidationError,
  WorkloadModelSchema,
  WorkloadValidationReportSchema,
  atomicWriteJson,
  atomicWriteFile,
  safeReadText,
  type AuthenticationProfile,
  type CorrelationPlan,
  type CorrelationRule,
  type GeneratedScriptArtifact,
  type JourneyIR,
  type LoadEngine,
  type ScriptValidationIssue,
  type ScriptValidationReport,
  type WorkloadModel,
  type WorkloadValidationReport,
} from '@ape/shared';

export function validateWorkloadModel(
  model: WorkloadModel,
  knownJourneyIds?: ReadonlySet<string>,
): WorkloadValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  const parsed = WorkloadModelSchema.safeParse(model);
  if (!parsed.success) {
    errors.push(`Schema validation error: ${parsed.error.message}`);
  }

  const weightSumPct = Number(
    model.journeyDistribution.reduce((sum, item) => sum + item.weightPct, 0).toFixed(4),
  );
  if (Math.abs(weightSumPct - 100) > 0.01) {
    errors.push(`Journey distribution weights must sum to 100% (got ${weightSumPct}%)`);
  }

  if (model.slaThresholds.p99Ms < model.slaThresholds.p95Ms) {
    errors.push(
      `SLA p99Ms (${model.slaThresholds.p99Ms}) cannot be smaller than p95Ms (${model.slaThresholds.p95Ms})`,
    );
  }

  if (knownJourneyIds) {
    for (const jw of model.journeyDistribution) {
      if (!knownJourneyIds.has(jw.journeyId)) {
        errors.push(`Unknown journeyId "${jw.journeyId}" in workload distribution`);
      }
    }
  }

  const totalDurationSeconds =
    model.rampUpSeconds + model.steadyStateSeconds + model.rampDownSeconds;
  if (totalDurationSeconds <= 0) {
    errors.push('Total workload duration must be greater than 0 seconds');
  }

  if (model.environment === 'production' && model.virtualUsers > 50) {
    warnings.push(
      `High virtualUsers (${model.virtualUsers}) targeting production requires explicit policy approval prior to execution.`,
    );
  }

  if (
    model.modelType === 'arrival_rate' &&
    model.maxVirtualUsers !== undefined &&
    model.maxVirtualUsers < model.virtualUsers
  ) {
    errors.push(
      `maxVirtualUsers (${model.maxVirtualUsers}) cannot be less than pre-allocated virtualUsers (${model.virtualUsers})`,
    );
  }

  return WorkloadValidationReportSchema.parse({
    workloadId: model.id,
    applicationId: model.applicationId,
    valid: errors.length === 0,
    totalDurationSeconds,
    weightSumPct,
    errors,
    warnings,
    validatedAt: new Date().toISOString(),
  });
}

/**
 * HARD GATE: Never silently produce a script when mandatory correlation or
 * authentication dependencies are unresolved.
 */
export function assertCorrelationCompleteForGeneration(
  journey: JourneyIR,
  correlationPlan: CorrelationPlan,
  authProfile?: AuthenticationProfile,
): void {
  const issues: string[] = [];

  if (correlationPlan.journeyId !== journey.id) {
    issues.push(
      `CorrelationPlan journeyId "${correlationPlan.journeyId}" does not match JourneyIR "${journey.id}"`,
    );
  }

  if (correlationPlan.unresolvedMandatoryValues.length > 0) {
    issues.push(
      `Unresolved mandatory correlation values: ${correlationPlan.unresolvedMandatoryValues.join(', ')}`,
    );
  }

  if (!correlationPlan.validated) {
    issues.push(
      `CorrelationPlan "${correlationPlan.id}" has not passed validation: ${correlationPlan.validationErrors.join('; ')}`,
    );
  }

  // Verify authenticated steps have an auth correlation rule or a valid authProfile lifecycle
  const hasAuthStep = journey.steps.some((s) => s.requiresAuth);
  const hasAuthRule = correlationPlan.rules.some(
    (r) =>
      (r.kind === 'auth_token' || r.kind === 'session_cookie') && r.reviewStatus !== 'rejected',
  );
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
  if (hasAuthStep && !hasAuthRule && !hasValidAuthProfileLifecycle) {
    issues.push(
      `Journey "${journey.id}" contains authenticated steps but CorrelationPlan has no active auth_token or session_cookie rule`,
    );
  }

  if (
    authProfile &&
    authProfile.primaryMechanism !== 'none' &&
    authProfile.failurePolicy.failClosed &&
    hasAuthStep &&
    authProfile.requiredSecretRefs.length === 0
  ) {
    issues.push(
      `AuthenticationProfile "${authProfile.id}" has failClosed=true but defines no requiredSecretRefs`,
    );
  }

  if (issues.length > 0) {
    throw new ValidationError(
      `Script generation aborted by correlation completeness gate: ${issues.join(' | ')}`,
      { journeyId: journey.id, correlationPlanId: correlationPlan.id, issues },
    );
  }
}

function jsonPathToJsAccessor(jsonPath: string): string {
  const path = jsonPath.replace(/^\$\./, '');
  const parts = path.split('.').map((seg) => {
    const arrMatch = /^([^[]+)\[(\d+)\]$/.exec(seg);
    if (arrMatch) {
      return `?.['${arrMatch[1]}']?.[${arrMatch[2]}]`;
    }
    return `?.['${seg}']`;
  });
  return `body${parts.join('')}`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isAuthLikeStep(step: JourneyIR['steps'][number]): boolean {
  const haystack = `${step.normalizedPath} ${step.name} ${step.id}`.toLowerCase();
  return /(?:\/auth\b|\/login\b|\/signin\b|\/token\b|\/session\b|\blogin\b|\bsignin\b)/.test(
    haystack,
  );
}

function hasContentTypeHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
}

function applyK6Substitutions(
  input: string,
  rules: readonly CorrelationRule[],
  stepId: string,
  location: 'path' | 'header' | 'query' | 'body',
): string {
  let out = input;
  for (const r of rules) {
    for (const inj of r.injections) {
      if (inj.stepId === stepId && inj.location === location) {
        out = out.replace(new RegExp(`\\{${inj.targetName}\\}`, 'g'), `\${vars.${r.variableName}}`);
        out = out.replace(
          new RegExp(`\\{\\{${r.variableName}\\}\\}`, 'g'),
          `\${vars.${r.variableName}}`,
        );
      }
    }
  }
  return out;
}

function applyJMeterSubstitutions(
  input: string,
  rules: readonly CorrelationRule[],
  stepId: string,
  location: 'path' | 'header' | 'query' | 'body',
): string {
  let out = input;
  for (const r of rules) {
    for (const inj of r.injections) {
      if (inj.stepId === stepId && inj.location === location) {
        out = out.replace(new RegExp(`\\{${inj.targetName}\\}`, 'g'), `\${${r.variableName}}`);
        out = out.replace(
          new RegExp(`\\{\\{${r.variableName}\\}\\}`, 'g'),
          `\${${r.variableName}}`,
        );
      }
    }
  }
  return out;
}

function buildK6QueryString(
  step: JourneyIR['steps'][number],
  rules: readonly CorrelationRule[],
): string {
  const entries = new Map<string, string>();
  for (const [k, v] of Object.entries(step.queryParams)) {
    entries.set(k, applyK6Substitutions(v, rules, step.id, 'query'));
  }
  for (const rule of rules) {
    for (const inj of rule.injections) {
      if (inj.stepId === step.id && inj.location === 'query') {
        const valExpr = inj.templatePattern.replace(
          new RegExp(`\\{\\{${rule.variableName}\\}\\}`, 'g'),
          `\${vars.${rule.variableName}}`,
        );
        entries.set(inj.targetName, valExpr);
      }
    }
  }
  if (entries.size === 0) {
    return '';
  }
  return (
    '?' +
    Array.from(entries.entries())
      .map(([k, v]) => `${encodeURIComponent(k)}=${v}`)
      .join('&')
  );
}

function buildK6CookieEntries(
  stepId: string,
  rules: readonly CorrelationRule[],
): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const rule of rules) {
    for (const inj of rule.injections) {
      if (inj.stepId === stepId && inj.location === 'cookie') {
        cookies[inj.targetName] = `\${vars.${rule.variableName}}`;
      }
    }
  }
  return cookies;
}

function findEnvKeyForSecret(
  authProfile: AuthenticationProfile,
  pattern: RegExp,
  fallback: string,
): string {
  const found = authProfile.requiredSecretRefs.find(
    (r) => pattern.test(r.name) || pattern.test(r.key),
  );
  if (!found) {
    return fallback;
  }
  if (found.source === 'env' && /^[A-Z_][A-Z0-9_]*$/i.test(found.key)) {
    return found.key;
  }
  return fallback;
}

function emitK6AuthRuntimeHelpers(authProfile: AuthenticationProfile): string[] {
  const userEnv = findEnvKeyForSecret(authProfile, /user|email|login/i, 'APE_AUTH_USERNAME');
  const passEnv = findEnvKeyForSecret(authProfile, /pass|pwd/i, 'APE_AUTH_PASSWORD');
  const clientIdEnv = findEnvKeyForSecret(authProfile, /client[_-]?id/i, 'APE_AUTH_CLIENT_ID');
  const clientSecretEnv = findEnvKeyForSecret(
    authProfile,
    /client[_-]?secret/i,
    'APE_AUTH_CLIENT_SECRET',
  );
  const apiKeyEnv = findEnvKeyForSecret(authProfile, /api[_-]?key/i, 'APE_AUTH_API_KEY');

  const accessMeta = authProfile.tokens.find((t) => t.tokenKind === 'access_token');
  const refreshMeta = authProfile.tokens.find((t) => t.tokenKind === 'refresh_token');
  const csrfMeta = authProfile.tokens.find((t) => t.tokenKind === 'csrf_token');
  const accessAccessor =
    accessMeta?.extractionLocation === 'json_body'
      ? jsonPathToJsAccessor(accessMeta.extractionExpression)
      : `body?.['access_token']`;
  const refreshAccessor =
    refreshMeta?.extractionLocation === 'json_body'
      ? jsonPathToJsAccessor(refreshMeta.extractionExpression)
      : `body?.['refresh_token']`;
  const csrfAccessor =
    csrfMeta?.extractionLocation === 'json_body'
      ? jsonPathToJsAccessor(csrfMeta.extractionExpression)
      : `body?.['csrfToken']`;

  const accessHeaderName = accessMeta?.injectionTargetName ?? 'Authorization';
  const accessTemplatePrefix = (accessMeta?.injectionTemplate ?? 'Bearer {{access_token}}').split(
    '{{',
  )[0];
  const refreshEndpoint =
    authProfile.authEndpoints.refresh ?? authProfile.authEndpoints.token ?? '';
  const loginEndpoint =
    authProfile.authEndpoints.login ?? authProfile.authEndpoints.token ?? '/login';
  const csrfEndpoint = authProfile.authEndpoints.csrf ?? '';
  const csrfHeaderName = authProfile.csrfProtection?.headerName ?? 'X-CSRF-Token';
  const csrfFieldName = authProfile.csrfProtection?.fieldName ?? 'csrfToken';
  const refreshFieldName = refreshMeta?.injectionTargetName ?? 'refresh_token';
  const defaultTtlSec = accessMeta?.estimatedTtlSeconds ?? 300;
  const refreshLeadSec = accessMeta?.refreshBeforeExpirySeconds ?? 30;
  const maxReauthRetries = authProfile.failurePolicy.maxReauthRetriesPerIteration;
  const reauthStatuses = JSON.stringify(authProfile.failurePolicy.reauthOnStatuses);
  const failClosed = authProfile.failurePolicy.failClosed;

  const lines: string[] = [
    `// Auth-aware runtime helpers (mechanism: ${authProfile.primaryMechanism}, isolation: ${authProfile.sessionIsolation})`,
    `// Secret values are read strictly from __ENV (never hardcoded or logged).`,
    `const AUTH_CONFIG = {`,
    `  mechanism: '${authProfile.primaryMechanism}',`,
    `  sessionIsolation: '${authProfile.sessionIsolation}',`,
    `  loginPath: '${loginEndpoint}',`,
    `  refreshPath: '${refreshEndpoint}',`,
    `  csrfPath: '${csrfEndpoint}',`,
    `  accessHeaderName: '${accessHeaderName}',`,
    `  accessTemplatePrefix: '${accessTemplatePrefix ?? 'Bearer '}',`,
    `  csrfHeaderName: '${csrfHeaderName}',`,
    `  refreshLeadMs: ${refreshLeadSec * 1000},`,
    `  defaultTtlMs: ${defaultTtlSec * 1000},`,
    `  maxReauthRetries: ${maxReauthRetries},`,
    `  reauthStatuses: ${reauthStatuses},`,
    `  failClosed: ${failClosed},`,
    `};`,
    ``,
    `let vuAuth = null;`,
    ``,
    `function buildVuAuthHeaders(authState) {`,
    `  const hdrs = {};`,
    `  if (authState && authState.basicCreds) {`,
    `    hdrs['Authorization'] = \`Basic \${encoding.b64encode(authState.basicCreds)}\`;`,
    `  } else if (authState && authState.tokenVal) {`,
    `    hdrs[AUTH_CONFIG.accessHeaderName] = \`\${AUTH_CONFIG.accessTemplatePrefix}\${authState.tokenVal}\`;`,
    `  }`,
    `  if (authState && authState.csrfVal) {`,
    `    hdrs[AUTH_CONFIG.csrfHeaderName] = authState.csrfVal;`,
    `  }`,
    `  return hdrs;`,
    `}`,
    ``,
    `function isTokenExpiringSoon(authState) {`,
    `  if (!authState || !authState.expiresAtMs) return false;`,
    `  return Date.now() >= authState.expiresAtMs - AUTH_CONFIG.refreshLeadMs;`,
    `}`,
    ``,
    `function authenticateVu() {`,
    `  const jar = http.cookieJar();`,
    `  let csrfVal = '';`,
  ];

  if (authProfile.primaryMechanism === 'api_key') {
    lines.push(
      `  const keyVal = __ENV.${apiKeyEnv} || '';`,
      `  if (!keyVal && AUTH_CONFIG.failClosed) fail('AUTH_FAIL_CLOSED: missing __ENV.${apiKeyEnv}');`,
      `  return { tokenVal: keyVal, refreshVal: '', csrfVal: '', expiresAtMs: Date.now() + AUTH_CONFIG.defaultTtlMs, jar };`,
      `}`,
    );
  } else if (authProfile.primaryMechanism === 'basic') {
    lines.push(
      `  const u = __ENV.${userEnv} || '';`,
      `  const p = __ENV.${passEnv} || '';`,
      `  if ((!u || !p) && AUTH_CONFIG.failClosed) fail('AUTH_FAIL_CLOSED: missing basic auth env credentials');`,
      `  return { tokenVal: '', refreshVal: '', csrfVal: '', basicCreds: \`\${u}:\${p}\`, expiresAtMs: Date.now() + AUTH_CONFIG.defaultTtlMs, jar };`,
      `}`,
    );
  } else {
    if (csrfEndpoint) {
      lines.push(
        `  const csrfRes = http.get(\`\${BASE_URL}\${AUTH_CONFIG.csrfPath}\`, { jar });`,
        `  if (csrfRes.status >= 200 && csrfRes.status < 300) {`,
        `    try {`,
        `      const body = csrfRes.json();`,
        `      csrfVal = ${csrfAccessor} || '';`,
        `    } catch { csrfVal = ''; }`,
        `  }`,
      );
    }

    if (authProfile.primaryMechanism === 'oauth2_client_credentials') {
      lines.push(
        `  const authPayload = { grant_type: 'client_credentials', client_id: __ENV.${clientIdEnv} || '', client_secret: __ENV.${clientSecretEnv} || '' };`,
        `  const authRes = http.post(\`\${BASE_URL}\${AUTH_CONFIG.loginPath}\`, authPayload, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, jar });`,
      );
    } else if (authProfile.primaryMechanism === 'oauth2_password') {
      lines.push(
        `  const authPayload = { grant_type: 'password', username: __ENV.${userEnv} || '', password: __ENV.${passEnv} || '', client_id: __ENV.${clientIdEnv} || '', client_secret: __ENV.${clientSecretEnv} || '' };`,
        `  const authRes = http.post(\`\${BASE_URL}\${AUTH_CONFIG.loginPath}\`, authPayload, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, jar });`,
      );
    } else if (authProfile.primaryMechanism === 'form_login') {
      lines.push(
        `  const authPayload = { username: __ENV.${userEnv} || '', password: __ENV.${passEnv} || '' };`,
        `  if (csrfVal) authPayload['${csrfFieldName}'] = csrfVal;`,
        `  const authRes = http.post(\`\${BASE_URL}\${AUTH_CONFIG.loginPath}\`, authPayload, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, jar });`,
      );
    } else {
      lines.push(
        `  const loginHeaders = { 'Content-Type': 'application/json' };`,
        `  if (csrfVal) loginHeaders[AUTH_CONFIG.csrfHeaderName] = csrfVal;`,
        `  const authPayload = JSON.stringify({ username: __ENV.${userEnv} || '', password: __ENV.${passEnv} || '' });`,
        `  const authRes = http.post(\`\${BASE_URL}\${AUTH_CONFIG.loginPath}\`, authPayload, { headers: loginHeaders, jar });`,
      );
    }

    lines.push(
      `  if (authRes.status < 200 || authRes.status >= 400) {`,
      `    if (AUTH_CONFIG.failClosed) fail(\`AUTH_FAIL_CLOSED: authentication returned HTTP \${authRes.status}\`);`,
      `  }`,
      `  let tokenVal = '';`,
      `  let refreshVal = '';`,
      `  let expiresInSec = 0;`,
      `  try {`,
      `    const body = authRes.json();`,
      `    tokenVal = ${accessAccessor} || '';`,
      `    refreshVal = ${refreshAccessor} || '';`,
      `    expiresInSec = Number(body?.['expires_in'] || body?.['expiresIn'] || 0);`,
      `  } catch { /* cookie-only or redirect login */ }`,
      `  const ttlMs = expiresInSec > 0 ? expiresInSec * 1000 : AUTH_CONFIG.defaultTtlMs;`,
      `  const hasCookie = Object.keys(authRes.cookies || {}).length > 0;`,
      `  if (!tokenVal && !hasCookie && AUTH_CONFIG.failClosed) {`,
      `    fail('AUTH_FAIL_CLOSED: authentication response yielded neither token nor session cookie');`,
      `  }`,
      `  return { tokenVal, refreshVal, csrfVal, expiresAtMs: Date.now() + ttlMs, jar };`,
      `}`,
    );
  }

  lines.push(
    ``,
    `function refreshVuToken(authState) {`,
    `  if (!AUTH_CONFIG.refreshPath || !authState || !authState.refreshVal) {`,
    `    return authenticateVu();`,
    `  }`,
    `  const res = http.post(\`\${BASE_URL}\${AUTH_CONFIG.refreshPath}\`, JSON.stringify({ '${refreshFieldName}': authState.refreshVal }), { headers: { 'Content-Type': 'application/json' }, jar: authState.jar });`,
    `  if (res.status < 200 || res.status >= 400) {`,
    `    if (AUTH_CONFIG.failClosed) fail(\`AUTH_FAIL_CLOSED: token refresh returned HTTP \${res.status}\`);`,
    `    return authenticateVu();`,
    `  }`,
    `  try {`,
    `    const body = res.json();`,
    `    const nextTok = ${accessAccessor} || '';`,
    `    const nextRef = ${refreshAccessor} || authState.refreshVal;`,
    `    const expiresInSec = Number(body?.['expires_in'] || body?.['expiresIn'] || 0);`,
    `    if (!nextTok && AUTH_CONFIG.failClosed) fail('AUTH_FAIL_CLOSED: refresh response missing access token');`,
    `    return { ...authState, tokenVal: nextTok, refreshVal: nextRef, expiresAtMs: Date.now() + (expiresInSec > 0 ? expiresInSec * 1000 : AUTH_CONFIG.defaultTtlMs) };`,
    `  } catch {`,
    `    if (AUTH_CONFIG.failClosed) fail('AUTH_FAIL_CLOSED: invalid JSON from token refresh endpoint');`,
    `    return authenticateVu();`,
    `  }`,
    `}`,
    ``,
    `function executeWithAuthRetry(sendFn) {`,
    `  if (!vuAuth) vuAuth = authenticateVu();`,
    `  if (isTokenExpiringSoon(vuAuth)) vuAuth = refreshVuToken(vuAuth);`,
    `  let res = sendFn(vuAuth);`,
    `  for (let retry = 0; retry < AUTH_CONFIG.maxReauthRetries && AUTH_CONFIG.reauthStatuses.includes(res.status); retry++) {`,
    `    vuAuth = refreshVuToken(vuAuth);`,
    `    res = sendFn(vuAuth);`,
    `  }`,
    `  if (AUTH_CONFIG.reauthStatuses.includes(res.status) && AUTH_CONFIG.failClosed) {`,
    `    fail(\`AUTH_FAIL_CLOSED: protected request remained HTTP \${res.status} after auth retry\`);`,
    `  }`,
    `  return res;`,
    `}`,
    ``,
  );

  if (authProfile.sessionIsolation === 'shared_setup_token') {
    lines.push(`export function setup() {`, `  return authenticateVu();`, `}`, ``);
  }

  return lines;
}

/**
 * Deterministic k6 script compiler from Canonical Journey IR + CorrelationPlan + WorkloadModel
 * with optional AuthenticationProfile support for Load, Stress, Spike, and Endurance tests.
 */
export function compileK6Script(params: {
  journey: JourneyIR;
  correlationPlan: CorrelationPlan;
  workload: WorkloadModel;
  authProfile?: AuthenticationProfile;
}): string {
  const { journey, correlationPlan, workload, authProfile } = params;
  assertCorrelationCompleteForGeneration(journey, correlationPlan, authProfile);
  const wlReport = validateWorkloadModel(workload);
  if (!wlReport.valid) {
    throw new ValidationError(
      `Invalid workload model "${workload.id}": ${wlReport.errors.join('; ')}`,
    );
  }

  const activeRules = correlationPlan.rules.filter((r) => r.reviewStatus !== 'rejected');
  const hasAuthProfile = Boolean(authProfile && authProfile.primaryMechanism !== 'none');

  const computedStages =
    workload.stages && workload.stages.length > 0
      ? workload.stages.map((s) => ({
          duration: `${s.durationSeconds}s`,
          target:
            workload.modelType === 'arrival_rate'
              ? (s.targetRps ?? workload.targetRps)
              : (s.targetVus ?? 0),
        }))
      : workload.modelType === 'arrival_rate'
        ? [
            { target: workload.targetRps, duration: `${workload.rampUpSeconds}s` },
            { target: workload.targetRps, duration: `${workload.steadyStateSeconds}s` },
            { target: 0, duration: `${workload.rampDownSeconds}s` },
          ]
        : [
            { duration: `${workload.rampUpSeconds}s`, target: workload.virtualUsers },
            { duration: `${workload.steadyStateSeconds}s`, target: workload.virtualUsers },
            { duration: `${workload.rampDownSeconds}s`, target: 0 },
          ];

  const scenarioConfig =
    workload.modelType === 'arrival_rate'
      ? {
          executor: 'ramping-arrival-rate',
          startRate: Math.max(1, Math.round(workload.targetRps * 0.2)),
          timeUnit: '1s',
          preAllocatedVUs: workload.virtualUsers,
          maxVUs: workload.maxVirtualUsers ?? workload.virtualUsers * 2,
          stages: computedStages,
        }
      : {
          executor: 'ramping-vus',
          startVUs: 0,
          stages: computedStages,
        };

  const durationThresholds: (
    string | { threshold: string; abortOnFail: boolean; delayAbortEval: string }
  )[] = [`p(95)<${workload.slaThresholds.p95Ms}`, `p(99)<${workload.slaThresholds.p99Ms}`];
  const failedThresholds: (
    string | { threshold: string; abortOnFail: boolean; delayAbortEval: string }
  )[] = [`rate<${Number((workload.slaThresholds.maxErrorRatePct / 100).toFixed(4))}`];

  for (const sc of workload.stopConditions ?? []) {
    if (!sc.abortTest) continue;
    if (sc.metric === 'http_req_failed') {
      failedThresholds.push({
        threshold: `rate<${Number((sc.threshold / 100).toFixed(4))}`,
        abortOnFail: true,
        delayAbortEval: '10s',
      });
    } else if (sc.metric === 'http_req_duration_p95') {
      durationThresholds.push({
        threshold: `p(95)<${sc.threshold}`,
        abortOnFail: true,
        delayAbortEval: '10s',
      });
    }
  }

  const lines: string[] = [
    `// Generated deterministically by APE P5/P10 k6 Compiler`,
    `// Application: ${journey.applicationId} | Journey: ${journey.id} | Workload: ${workload.id}${workload.testType ? ` (${workload.testType})` : ''}`,
    `// CorrelationPlan: ${correlationPlan.id} | IR: ${journey.irVersion}${hasAuthProfile && authProfile ? ` | AuthProfile: ${authProfile.id}` : ''}`,
    `import http from 'k6/http';`,
    ...(hasAuthProfile && authProfile?.primaryMechanism === 'basic'
      ? [`import encoding from 'k6/encoding';`]
      : []),
    hasAuthProfile
      ? `import { check, fail, group, sleep } from 'k6';`
      : `import { check, group, sleep } from 'k6';`,
    ``,
    `const BASE_URL = __ENV.APE_BASE_URL || __ENV.BASE_URL || __ENV.APE_TARGET_URL || '${journey.baseUrl.replace(/\/$/, '')}';`,
    ``,
    `export const options = ${JSON.stringify(
      {
        scenarios: {
          [workload.id]: scenarioConfig,
        },
        thresholds: {
          http_req_duration: durationThresholds,
          http_req_failed: failedThresholds,
        },
      },
      null,
      2,
    )};`,
    ``,
  ];

  if (hasAuthProfile && authProfile) {
    lines.push(...emitK6AuthRuntimeHelpers(authProfile));
  }

  const defaultFnSig =
    hasAuthProfile && authProfile?.sessionIsolation === 'shared_setup_token'
      ? `export default function (sharedAuth) {`
      : `export default function () {`;
  lines.push(defaultFnSig);
  lines.push(`  const iterStartMs = Date.now();`);
  lines.push(`  const vars = {};`);
  if (hasAuthProfile && authProfile) {
    if (authProfile.sessionIsolation === 'shared_setup_token') {
      lines.push(`  if (!vuAuth) vuAuth = sharedAuth;`);
    } else if (authProfile.sessionIsolation === 'per_iteration_fresh') {
      lines.push(`  vuAuth = authenticateVu();`);
    } else {
      lines.push(`  if (!vuAuth) vuAuth = authenticateVu();`);
    }
  }
  lines.push(``);

  for (const step of journey.steps) {
    const txName = step.transactionId ?? 'tx-default';
    const pathExpr = applyK6Substitutions(step.normalizedPath, activeRules, step.id, 'path');
    const queryExpr = buildK6QueryString(step, activeRules);
    const stepHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(step.headers)) {
      if (v !== '[REDACTED]') {
        stepHeaders[k] = v;
      }
    }
    for (const rule of activeRules) {
      for (const inj of rule.injections) {
        if (inj.stepId === step.id && inj.location === 'header') {
          const valExpr = inj.templatePattern.replace(
            new RegExp(`\\{\\{${rule.variableName}\\}\\}`, 'g'),
            `\${vars.${rule.variableName}}`,
          );
          stepHeaders[inj.targetName] = valExpr;
        }
      }
    }

    const cookieEntries = buildK6CookieEntries(step.id, activeRules);
    const isBodyMethod = step.method === 'POST' || step.method === 'PUT' || step.method === 'PATCH';
    if (isBodyMethod && !hasContentTypeHeader(stepHeaders)) {
      stepHeaders['Content-Type'] = 'application/json';
    }

    const headerEntries = Object.entries(stepHeaders)
      .map(([k, v]) => `      '${k}': \`${v}\`,`)
      .join('\n');
    const cookieLines = Object.entries(cookieEntries)
      .map(([k, v]) => `      '${k}': \`${v}\`,`)
      .join('\n');

    const useAuthRetry = hasAuthProfile && step.requiresAuth;

    const safeGroupName = `${txName} / ${step.id}`.replace(/::/g, '/');
    lines.push(`  group('${safeGroupName}', () => {`);
    lines.push(`    const url = \`\${BASE_URL}${pathExpr}${queryExpr}\`;`);

    const methodLower = step.method.toLowerCase();
    const bodyPayloadExpr = isBodyMethod
      ? step.requestBodyTemplate
        ? JSON.stringify(
            applyK6Substitutions(step.requestBodyTemplate, activeRules, step.id, 'body'),
          )
        : isAuthLikeStep(step)
          ? `JSON.stringify({ user: __ENV.APE_TEST_USER || 'synthetic-vu', password: __ENV.APE_TEST_PASSWORD || '' })`
          : `JSON.stringify({ requestId: \`\${__VU}-\${__ITER}\` })`
      : null;

    if (useAuthRetry) {
      lines.push(`    const res = executeWithAuthRetry((authState) => {`);
      lines.push(`      const params = {`);
      lines.push(`        headers: {`);
      lines.push(`          ...buildVuAuthHeaders(authState),`);
      if (headerEntries) {
        lines.push(headerEntries.replace(/^ {6}/gm, '          '));
      }
      lines.push(`        },`);
      if (cookieLines) {
        lines.push(`        cookies: {`);
        lines.push(cookieLines.replace(/^ {6}/gm, '          '));
        lines.push(`        },`);
      }
      lines.push(`        jar: authState.jar,`);
      lines.push(`        tags: { stepId: '${step.id}', transaction: '${txName}' },`);
      lines.push(`      };`);
      if (isBodyMethod && bodyPayloadExpr) {
        lines.push(`      return http.${methodLower}(url, ${bodyPayloadExpr}, params);`);
      } else if (step.method === 'DELETE') {
        lines.push(`      return http.del(url, null, params);`);
      } else {
        lines.push(`      return http.${methodLower}(url, params);`);
      }
      lines.push(`    });`);
    } else {
      lines.push(`    const params = {`);
      lines.push(`      headers: {`);
      if (headerEntries) {
        lines.push(headerEntries);
      }
      lines.push(`      },`);
      if (cookieLines) {
        lines.push(`      cookies: {`);
        lines.push(cookieLines);
        lines.push(`      },`);
      }
      lines.push(`      tags: { stepId: '${step.id}', transaction: '${txName}' },`);
      lines.push(`    };`);
      if (isBodyMethod && bodyPayloadExpr) {
        lines.push(`    const res = http.${methodLower}(url, ${bodyPayloadExpr}, params);`);
      } else if (step.method === 'DELETE') {
        lines.push(`    const res = http.del(url, null, params);`);
      } else {
        lines.push(`    const res = http.${methodLower}(url, params);`);
      }
    }

    const expectedStatuses = JSON.stringify(step.expectedStatuses);
    lines.push(
      `    check(res, { '${step.id} status ok': (r) => ${expectedStatuses}.includes(r.status) });`,
    );

    // Emit correlation extractors produced by this step
    const producedRules = activeRules.filter((r) => r.producerStepId === step.id);
    for (const rule of producedRules) {
      if (rule.extractorType === 'jsonpath') {
        const accessor = jsonPathToJsAccessor(rule.expression);
        lines.push(`    try {`);
        lines.push(`      const body = res.json();`);
        lines.push(`      vars.${rule.variableName} = ${accessor};`);
        lines.push(`    } catch {`);
        lines.push(`      vars.${rule.variableName} = '';`);
        lines.push(`    }`);
      } else if (rule.extractorType === 'regex') {
        lines.push(
          `    const m_${rule.variableName} = new RegExp(${JSON.stringify(rule.expression)}).exec(res.body || '');`,
        );
        lines.push(
          `    vars.${rule.variableName} = m_${rule.variableName} ? m_${rule.variableName}[${rule.matchGroup}] : '';`,
        );
      } else if (rule.extractorType === 'header') {
        lines.push(
          `    vars.${rule.variableName} = res.headers['${rule.expression}'] || res.headers['${rule.expression.toLowerCase()}'] || '';`,
        );
      } else if (rule.extractorType === 'cookie') {
        lines.push(
          `    vars.${rule.variableName} = res.cookies['${rule.expression}']?.[0]?.value || '';`,
        );
      }
      if (rule.mandatory) {
        lines.push(
          `    check(vars.${rule.variableName}, { 'extracted ${rule.variableName}': (v) => Boolean(v) });`,
        );
      }
    }

    const sleepSec = Number(((step.thinkTimeMs || workload.thinkTimeMs) / 1000).toFixed(3));
    if (sleepSec > 0) {
      lines.push(`    sleep(${sleepSec});`);
    }
    lines.push(`  });`);
    lines.push(``);
  }

  if (workload.pacingMs > 0) {
    lines.push(
      `  const remainingPacingSec = (${workload.pacingMs} - (Date.now() - iterStartMs)) / 1000;`,
      `  if (remainingPacingSec > 0) sleep(remainingPacingSec);`,
    );
  }

  lines.push(`}`);
  lines.push(``);
  return lines.join('\n');
}

function buildJMeterQueryEntries(
  step: JourneyIR['steps'][number],
  rules: readonly CorrelationRule[],
): Array<[string, string]> {
  const entries = new Map<string, string>();
  for (const [k, v] of Object.entries(step.queryParams)) {
    entries.set(k, applyJMeterSubstitutions(v, rules, step.id, 'query'));
  }
  for (const rule of rules) {
    for (const inj of rule.injections) {
      if (inj.stepId === step.id && inj.location === 'query') {
        const valExpr = inj.templatePattern.replace(
          new RegExp(`\\{\\{${rule.variableName}\\}\\}`, 'g'),
          `\${${rule.variableName}}`,
        );
        entries.set(inj.targetName, valExpr);
      }
    }
  }
  return Array.from(entries.entries());
}

function emitJMeterAuthSamplerXml(params: {
  authProfile: AuthenticationProfile;
  domain: string;
  port: string;
  protocol: string;
  testname: string;
  endpointPath: string;
  isRefresh?: boolean;
  publishSharedProps?: boolean;
}): string {
  const {
    authProfile,
    domain,
    port,
    protocol,
    testname,
    endpointPath,
    isRefresh,
    publishSharedProps,
  } = params;
  const userEnv = findEnvKeyForSecret(authProfile, /user|email|login/i, 'APE_AUTH_USERNAME');
  const passEnv = findEnvKeyForSecret(authProfile, /pass|pwd/i, 'APE_AUTH_PASSWORD');
  const clientIdEnv = findEnvKeyForSecret(authProfile, /client[_-]?id/i, 'APE_AUTH_CLIENT_ID');
  const clientSecretEnv = findEnvKeyForSecret(
    authProfile,
    /client[_-]?secret/i,
    'APE_AUTH_CLIENT_SECRET',
  );

  const accessMeta = authProfile.tokens.find((t) => t.tokenKind === 'access_token');
  const refreshMeta = authProfile.tokens.find((t) => t.tokenKind === 'refresh_token');
  const csrfMeta = authProfile.tokens.find((t) => t.tokenKind === 'csrf_token');
  const refreshField = refreshMeta?.injectionTargetName ?? 'refresh_token';

  const isForm =
    !isRefresh &&
    (authProfile.primaryMechanism === 'oauth2_client_credentials' ||
      authProfile.primaryMechanism === 'oauth2_password' ||
      authProfile.primaryMechanism === 'form_login');

  let bodyStr: string;
  if (isRefresh) {
    bodyStr = `{"${refreshField}":"\${refresh_token}"}`;
  } else if (authProfile.primaryMechanism === 'oauth2_client_credentials') {
    bodyStr = `grant_type=client_credentials&client_id=\${__groovy(System.getenv('${clientIdEnv}') ?: '')}&client_secret=\${__groovy(System.getenv('${clientSecretEnv}') ?: '')}`;
  } else if (authProfile.primaryMechanism === 'oauth2_password') {
    bodyStr = `grant_type=password&username=\${__groovy(System.getenv('${userEnv}') ?: '')}&password=\${__groovy(System.getenv('${passEnv}') ?: '')}&client_id=\${__groovy(System.getenv('${clientIdEnv}') ?: '')}&client_secret=\${__groovy(System.getenv('${clientSecretEnv}') ?: '')}`;
  } else if (authProfile.primaryMechanism === 'form_login') {
    bodyStr = `username=\${__groovy(System.getenv('${userEnv}') ?: '')}&password=\${__groovy(System.getenv('${passEnv}') ?: '')}`;
  } else {
    bodyStr = `{"username":"\${__groovy(System.getenv('${userEnv}') ?: '')}","password":"\${__groovy(System.getenv('${passEnv}') ?: '')}"}`;
  }

  const contentType = isForm ? 'application/x-www-form-urlencoded' : 'application/json';
  const extractors: string[] = [];

  if (accessMeta && accessMeta.extractionLocation === 'json_body') {
    extractors.push(`          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="Extract access_token" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">access_token</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(accessMeta.extractionExpression)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">NOT_FOUND</stringProp>
          </JSONPostProcessor>
          <hashTree/>`);
  }
  if (refreshMeta && refreshMeta.extractionLocation === 'json_body') {
    extractors.push(`          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="Extract refresh_token" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">refresh_token</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(refreshMeta.extractionExpression)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">NOT_FOUND</stringProp>
          </JSONPostProcessor>
          <hashTree/>`);
  }
  if (csrfMeta && csrfMeta.extractionLocation === 'json_body') {
    extractors.push(`          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="Extract csrf_token" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">csrf_token</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(csrfMeta.extractionExpression)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">NOT_FOUND</stringProp>
          </JSONPostProcessor>
          <hashTree/>`);
  }

  if (publishSharedProps) {
    extractors.push(`          <JSR223PostProcessor guiclass="TestBeanGUI" testclass="JSR223PostProcessor" testname="Publish Shared Auth Props" enabled="true">
            <stringProp name="scriptLanguage">groovy</stringProp>
            <stringProp name="script">def tok = vars.get('access_token')
if (tok &amp;&amp; tok != 'NOT_FOUND') { props.put('ape_shared_token', tok) }
def csrf = vars.get('csrf_token')
if (csrf &amp;&amp; csrf != 'NOT_FOUND') { props.put('ape_shared_csrf', csrf) }</stringProp>
          </JSR223PostProcessor>
          <hashTree/>`);
  }

  return `        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${escapeXml(testname)}" enabled="true">
          <stringProp name="HTTPSampler.domain">\${__P(APE_HOST,${escapeXml(domain)})}</stringProp>
          <stringProp name="HTTPSampler.port">\${__P(APE_PORT,${escapeXml(port)})}</stringProp>
          <stringProp name="HTTPSampler.protocol">\${__P(APE_PROTOCOL,${escapeXml(protocol)})}</stringProp>
          <stringProp name="HTTPSampler.path">${escapeXml(endpointPath)}</stringProp>
          <stringProp name="HTTPSampler.method">POST</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
            <collectionProp name="Arguments.arguments">
              <elementProp name="" elementType="HTTPArgument">
                <boolProp name="HTTPArgument.always_encode">false</boolProp>
                <stringProp name="Argument.value">${escapeXml(bodyStr)}</stringProp>
                <stringProp name="Argument.metadata">=</stringProp>
              </elementProp>
            </collectionProp>
          </elementProp>
        </HTTPSamplerProxy>
        <hashTree>
          <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="Auth Headers" enabled="true">
            <collectionProp name="HeaderManager.headers">
              <elementProp name="Content-Type" elementType="Header">
                <stringProp name="Header.name">Content-Type</stringProp>
                <stringProp name="Header.value">${contentType}</stringProp>
              </elementProp>
            </collectionProp>
          </HeaderManager>
          <hashTree/>
${extractors.join('\n')}
        </hashTree>`;
}

/**
 * Deterministic Apache JMeter `.jmx` XML compiler from Canonical Journey IR + CorrelationPlan + WorkloadModel
 * with optional AuthenticationProfile support for Load, Stress, Spike, and Endurance tests.
 */
export function compileJMeterScript(params: {
  journey: JourneyIR;
  correlationPlan: CorrelationPlan;
  workload: WorkloadModel;
  authProfile?: AuthenticationProfile;
}): string {
  const { journey, correlationPlan, workload, authProfile } = params;
  assertCorrelationCompleteForGeneration(journey, correlationPlan, authProfile);
  const wlReport = validateWorkloadModel(workload);
  if (!wlReport.valid) {
    throw new ValidationError(
      `Invalid workload model "${workload.id}": ${wlReport.errors.join('; ')}`,
    );
  }

  const activeRules = correlationPlan.rules.filter((r) => r.reviewStatus !== 'rejected');
  const hasAuthProfile = Boolean(authProfile && authProfile.primaryMechanism !== 'none');
  const isStaticHeaderAuth = Boolean(
    hasAuthProfile &&
    (authProfile?.primaryMechanism === 'api_key' || authProfile?.primaryMechanism === 'basic'),
  );
  const isSharedSetupToken = Boolean(
    hasAuthProfile && !isStaticHeaderAuth && authProfile?.sessionIsolation === 'shared_setup_token',
  );
  const parsedBase = new URL(journey.baseUrl);
  const protocol = parsedBase.protocol.replace(':', '');
  const domain = parsedBase.hostname;
  const port = parsedBase.port || (protocol === 'https' ? '443' : '80');

  const stageVus = (workload.stages ?? []).map((s) => s.targetVus ?? 0);
  const peakThreads = Math.max(workload.virtualUsers, ...stageVus);
  const totalDuration =
    workload.stages && workload.stages.length > 0
      ? workload.stages.reduce((sum, s) => sum + s.durationSeconds, 0)
      : workload.rampUpSeconds + workload.steadyStateSeconds + workload.rampDownSeconds;

  const stagesSummaryComment =
    workload.stages && workload.stages.length > 0
      ? `Stages (${workload.testType ?? 'load'}): ${workload.stages.map((s) => `${s.label ?? 'stage'}=${s.targetVus ?? s.targetRps ?? 0}/${s.durationSeconds}s`).join(' -> ')}`
      : `Schedule (${workload.testType ?? 'load'}): rampUp=${workload.rampUpSeconds}s steady=${workload.steadyStateSeconds}s rampDown=${workload.rampDownSeconds}s`;

  const accessMeta = authProfile?.tokens.find((t) => t.tokenKind === 'access_token');
  const apiKeyMeta = authProfile?.tokens.find((t) => t.tokenKind === 'api_key');
  const apiKeyEnv = authProfile
    ? findEnvKeyForSecret(authProfile, /api[_-]?key/i, 'APE_AUTH_API_KEY')
    : 'APE_AUTH_API_KEY';
  const userEnv = authProfile
    ? findEnvKeyForSecret(authProfile, /user|email|login/i, 'APE_AUTH_USERNAME')
    : 'APE_AUTH_USERNAME';
  const passEnv = authProfile
    ? findEnvKeyForSecret(authProfile, /pass|pwd/i, 'APE_AUTH_PASSWORD')
    : 'APE_AUTH_PASSWORD';

  const authHeaderName =
    authProfile?.primaryMechanism === 'api_key'
      ? (apiKeyMeta?.injectionTargetName ?? 'X-API-Key')
      : authProfile?.primaryMechanism === 'basic'
        ? 'Authorization'
        : (accessMeta?.injectionTargetName ?? 'Authorization');

  const tokenExpr = isSharedSetupToken ? '${__P(ape_shared_token,)}' : '${access_token}';
  const csrfExpr = isSharedSetupToken ? '${__P(ape_shared_csrf,)}' : '${csrf_token}';
  const authHeaderValue =
    authProfile?.primaryMechanism === 'api_key'
      ? `\${__groovy(System.getenv('${apiKeyEnv}') ?: '')}`
      : authProfile?.primaryMechanism === 'basic'
        ? `Basic \${__groovy(java.util.Base64.encoder.encodeToString(((System.getenv('${userEnv}') ?: '') + ':' + (System.getenv('${passEnv}') ?: '')).getBytes('UTF-8')))}`
        : (accessMeta?.injectionTemplate ?? 'Bearer {{access_token}}').replace(
            /\{\{[^}]+\}\}/g,
            tokenExpr,
          );

  const samplerXml: string[] = [];

  for (const step of journey.steps) {
    let pathSubst = applyJMeterSubstitutions(step.normalizedPath, activeRules, step.id, 'path');
    const queryEntries = buildJMeterQueryEntries(step, activeRules);

    const stepHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(step.headers)) {
      if (v !== '[REDACTED]') {
        stepHeaders[k] = v;
      }
    }
    if (hasAuthProfile && step.requiresAuth && (isStaticHeaderAuth || accessMeta)) {
      stepHeaders[authHeaderName] = authHeaderValue;
    }
    if (hasAuthProfile && step.requiresAuth && authProfile?.csrfProtection?.headerName) {
      stepHeaders[authProfile.csrfProtection.headerName] = csrfExpr;
    }

    const cookieParts: string[] = [];
    for (const rule of activeRules) {
      for (const inj of rule.injections) {
        if (inj.stepId === step.id && inj.location === 'header') {
          if (
            hasAuthProfile &&
            step.requiresAuth &&
            (isSharedSetupToken || isStaticHeaderAuth) &&
            inj.targetName.toLowerCase() === authHeaderName.toLowerCase()
          ) {
            continue;
          }
          const resolvedVar =
            isSharedSetupToken && rule.variableName === 'access_token'
              ? tokenExpr
              : isSharedSetupToken && rule.variableName === 'csrf_token'
                ? csrfExpr
                : `\${${rule.variableName}}`;
          const valExpr = inj.templatePattern.replace(
            new RegExp(`\\{\\{${rule.variableName}\\}\\}`, 'g'),
            resolvedVar,
          );
          stepHeaders[inj.targetName] = valExpr;
        } else if (inj.stepId === step.id && inj.location === 'cookie') {
          cookieParts.push(`${inj.targetName}=\${${rule.variableName}}`);
        }
      }
    }
    if (cookieParts.length > 0 && !stepHeaders['Cookie']) {
      stepHeaders['Cookie'] = cookieParts.join('; ');
    }

    const isBodyMethod = step.method === 'POST' || step.method === 'PUT' || step.method === 'PATCH';
    if (isBodyMethod && !hasContentTypeHeader(stepHeaders)) {
      stepHeaders['Content-Type'] = 'application/json';
    }

    const headerElements = Object.entries(stepHeaders)
      .map(
        ([k, v]) => `              <elementProp name="${escapeXml(k)}" elementType="Header">
                <stringProp name="Header.name">${escapeXml(k)}</stringProp>
                <stringProp name="Header.value">${escapeXml(v)}</stringProp>
              </elementProp>`,
      )
      .join('\n');

    const bodyPayload = isBodyMethod
      ? step.requestBodyTemplate
        ? applyJMeterSubstitutions(step.requestBodyTemplate, activeRules, step.id, 'body')
        : isAuthLikeStep(step)
          ? `{"user":"\${__P(APE_TEST_USER,synthetic-vu)}","password":"\${__P(APE_TEST_PASSWORD,)}"}`
          : `{"requestId":"\${__threadNum}-\${__UUID}"}`
      : undefined;

    if (bodyPayload !== undefined && queryEntries.length > 0) {
      const qs = queryEntries.map(([k, v]) => `${encodeURIComponent(k)}=${v}`).join('&');
      pathSubst = `${pathSubst}${pathSubst.includes('?') ? '&' : '?'}${qs}`;
    }

    const argumentsXml =
      bodyPayload !== undefined
        ? `
          <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
            <collectionProp name="Arguments.arguments">
              <elementProp name="" elementType="HTTPArgument">
                <boolProp name="HTTPArgument.always_encode">false</boolProp>
                <stringProp name="Argument.value">${escapeXml(bodyPayload)}</stringProp>
                <stringProp name="Argument.metadata">=</stringProp>
              </elementProp>
            </collectionProp>
          </elementProp>`
        : queryEntries.length > 0
          ? `
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
            <collectionProp name="Arguments.arguments">
${queryEntries
  .map(
    ([k, v]) => `              <elementProp name="${escapeXml(k)}" elementType="HTTPArgument">
                <boolProp name="HTTPArgument.always_encode">true</boolProp>
                <stringProp name="Argument.name">${escapeXml(k)}</stringProp>
                <stringProp name="Argument.value">${escapeXml(v)}</stringProp>
                <stringProp name="Argument.metadata">=</stringProp>
                <boolProp name="HTTPArgument.use_equals">true</boolProp>
              </elementProp>`,
  )
  .join('\n')}
            </collectionProp>
          </elementProp>`
          : '';

    const producedRules = activeRules.filter((r) => r.producerStepId === step.id);
    const extractorBlocks = producedRules
      .map((rule) => {
        if (rule.extractorType === 'jsonpath') {
          return `          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="Extract ${escapeXml(rule.variableName)}" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">${escapeXml(rule.variableName)}</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(rule.expression)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">NOT_FOUND</stringProp>
          </JSONPostProcessor>
          <hashTree/>`;
        }
        const field =
          rule.extractorType === 'header' || rule.extractorType === 'cookie'
            ? 'RegexExtractor.useHeaders'
            : 'RegexExtractor.body';
        const rx =
          rule.extractorType === 'header'
            ? `${rule.expression}:\\s*([^\\r\\n]+)`
            : rule.extractorType === 'cookie'
              ? `Set-Cookie:\\s*${rule.expression}=([^;\\r\\n]+)`
              : rule.expression;
        return `          <RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="Extract ${escapeXml(rule.variableName)}" enabled="true">
            <stringProp name="RegexExtractor.useHeaders">${field === 'RegexExtractor.useHeaders' ? 'true' : 'false'}</stringProp>
            <stringProp name="RegexExtractor.refname">${escapeXml(rule.variableName)}</stringProp>
            <stringProp name="RegexExtractor.regex">${escapeXml(rx)}</stringProp>
            <stringProp name="RegexExtractor.template">$${rule.matchGroup}$</stringProp>
            <stringProp name="RegexExtractor.default">NOT_FOUND</stringProp>
            <stringProp name="RegexExtractor.match_number">1</stringProp>
          </RegexExtractor>
          <hashTree/>`;
      })
      .join('\n');

    const thinkTime = step.thinkTimeMs || workload.thinkTimeMs;

    const buildStepSamplerBlock = (
      samplerName: string,
      includeThinkTime: boolean,
    ): string => `        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${escapeXml(samplerName)}" enabled="true">
          <stringProp name="HTTPSampler.domain">\${__P(APE_HOST,${escapeXml(domain)})}</stringProp>
          <stringProp name="HTTPSampler.port">\${__P(APE_PORT,${escapeXml(port)})}</stringProp>
          <stringProp name="HTTPSampler.protocol">\${__P(APE_PROTOCOL,${escapeXml(protocol)})}</stringProp>
          <stringProp name="HTTPSampler.path">${escapeXml(pathSubst)}</stringProp>
          <stringProp name="HTTPSampler.method">${escapeXml(step.method)}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>${argumentsXml}
        </HTTPSamplerProxy>
        <hashTree>
          <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="Headers ${escapeXml(step.id)}" enabled="true">
            <collectionProp name="HeaderManager.headers">
${headerElements}
            </collectionProp>
          </HeaderManager>
          <hashTree/>
          <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="Status Assertion ${escapeXml(step.id)}" enabled="true">
            <collectionProp name="Asserion.test_strings">
              <stringProp name="status">${escapeXml(step.expectedStatuses.join('|'))}</stringProp>
            </collectionProp>
            <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
            <intProp name="Assertion.test_type">2</intProp>
          </ResponseAssertion>
          <hashTree/>
${extractorBlocks}${
      includeThinkTime
        ? `
          <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="Think Time ${escapeXml(step.id)}" enabled="true">
            <stringProp name="ConstantTimer.delay">${Math.round(thinkTime)}</stringProp>
          </ConstantTimer>
          <hashTree/>`
        : ''
    }
        </hashTree>`;

    samplerXml.push(
      buildStepSamplerBlock(`${step.id} ${step.method} ${step.normalizedPath}`, true),
    );

    // 401 refresh/reauth retry controller + bounded sampler replay + fail-closed TestAction for token/session protected steps
    if (hasAuthProfile && authProfile && !isStaticHeaderAuth && step.requiresAuth) {
      const retryEndpoint =
        authProfile.authEndpoints.refresh ??
        authProfile.authEndpoints.login ??
        authProfile.authEndpoints.token ??
        '/login';
      const isRefreshEndpoint = Boolean(authProfile.authEndpoints.refresh);
      const retrySampler = emitJMeterAuthSamplerXml({
        authProfile,
        domain,
        port,
        protocol,
        testname: `Auth 401 Retry (${step.id})`,
        endpointPath: retryEndpoint,
        isRefresh: isRefreshEndpoint,
        publishSharedProps: isSharedSetupToken,
      });
      const replaySampler = buildStepSamplerBlock(
        `Replay ${step.id} ${step.method} ${step.normalizedPath}`,
        false,
      );
      samplerXml.push(`        <IfController guiclass="IfControllerPanel" testclass="IfController" testname="Handle 401 Auth Retry ${escapeXml(step.id)}" enabled="true">
          <stringProp name="IfController.condition">\${__jexl3("\${JMeterThread.last_sample_ok}" == "false")}</stringProp>
          <boolProp name="IfController.evaluateAll">false</boolProp>
          <boolProp name="IfController.useExpression">true</boolProp>
        </IfController>
        <hashTree>
${retrySampler}
          <IfController guiclass="IfControllerPanel" testclass="IfController" testname="Replay After Auth Refresh ${escapeXml(step.id)}" enabled="true">
            <stringProp name="IfController.condition">\${__jexl3("\${JMeterThread.last_sample_ok}" == "true")}</stringProp>
            <boolProp name="IfController.evaluateAll">false</boolProp>
            <boolProp name="IfController.useExpression">true</boolProp>
          </IfController>
          <hashTree>
${replaySampler}
          </hashTree>
          <IfController guiclass="IfControllerPanel" testclass="IfController" testname="Fail-Closed Auth Check ${escapeXml(step.id)}" enabled="true">
            <stringProp name="IfController.condition">\${__jexl3("\${JMeterThread.last_sample_ok}" == "false")}</stringProp>
            <boolProp name="IfController.evaluateAll">false</boolProp>
            <boolProp name="IfController.useExpression">true</boolProp>
          </IfController>
          <hashTree>
            <TestAction guiclass="TestActionGui" testclass="TestAction" testname="Stop Thread on Auth Failure" enabled="true">
              <intProp name="ActionProcessor.action">0</intProp>
              <intProp name="ActionProcessor.target">0</intProp>
              <stringProp name="ActionProcessor.duration">0</stringProp>
            </TestAction>
            <hashTree/>
          </hashTree>
        </hashTree>`);
    }
  }

  const clearCookiesEachIter =
    hasAuthProfile && authProfile
      ? authProfile.sessionIsolation === 'per_iteration_fresh'
        ? 'true'
        : 'false'
      : 'true';

  const authLoginEndpoint =
    authProfile?.authEndpoints.login ?? authProfile?.authEndpoints.token ?? '/login';

  const setupThreadGroupXml =
    isSharedSetupToken && authProfile
      ? `      <SetupThreadGroup guiclass="SetupThreadGroupGui" testclass="SetupThreadGroup" testname="Auth Setup Thread Group" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">stoptest</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <stringProp name="LoopController.loops">1</stringProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">1</stringProp>
        <stringProp name="ThreadGroup.ramp_time">1</stringProp>
      </SetupThreadGroup>
      <hashTree>
${emitJMeterAuthSamplerXml({
  authProfile,
  domain,
  port,
  protocol,
  testname: 'Shared Auth Setup Login',
  endpointPath: authLoginEndpoint,
  publishSharedProps: true,
})}
      </hashTree>\n`
      : '';

  const onceOnlyAuthXml =
    hasAuthProfile && authProfile && !isStaticHeaderAuth && !isSharedSetupToken
      ? `        <OnceOnlyController guiclass="OnceOnlyControllerGui" testclass="OnceOnlyController" testname="Per-VU Auth Login" enabled="true"/>
        <hashTree>
${emitJMeterAuthSamplerXml({
  authProfile,
  domain,
  port,
  protocol,
  testname: 'VU Authenticate',
  endpointPath: authLoginEndpoint,
})}
        </hashTree>\n`
      : '';

  // Optional stop-condition enforcement assertion
  const stopConditionXml =
    workload.stopConditions && workload.stopConditions.length > 0
      ? (() => {
          const checks: string[] = [];
          for (const sc of workload.stopConditions) {
            if (sc.metric === 'error_rate_pct') {
              checks.push(
                `def total = (props.get('ape_sc_total') as Integer ?: 0) + 1; def fails = (props.get('ape_sc_fails') as Integer ?: 0) + (prev.isSuccessful() ? 0 : 1); props.put('ape_sc_total', total); props.put('ape_sc_fails', fails); if (total >= 10 && ((fails * 100.0) / total) > ${sc.threshold}) { SampleResult.setStopTest(true); }`,
              );
            } else if (sc.metric === 'p95_ms' || sc.metric === 'p99_ms') {
              checks.push(
                `if (prev.getTime() > ${Math.round(sc.threshold * 2)}) { def breach = (props.get('ape_sc_lat_breach') as Integer ?: 0) + 1; props.put('ape_sc_lat_breach', breach); if (breach >= 5) { SampleResult.setStopTest(true); } }`,
              );
            }
          }
          if (checks.length === 0) {
            return '';
          }
          return `        <JSR223Assertion guiclass="TestBeanGUI" testclass="JSR223Assertion" testname="Stop Conditions Enforcer" enabled="true">
          <stringProp name="scriptLanguage">groovy</stringProp>
          <stringProp name="script">${escapeXml(checks.join('\n'))}</stringProp>
        </JSR223Assertion>
        <hashTree/>\n`;
        })()
      : '';

  const buildThroughputTimerXml = (targetRps: number | undefined): string => {
    if (workload.modelType !== 'arrival_rate' || !targetRps || targetRps <= 0) {
      return '';
    }
    const samplesPerMin = Number((targetRps * 60).toFixed(2));
    return `        <ConstantThroughputTimer guiclass="TestBeanGUI" testclass="ConstantThroughputTimer" testname="Arrival Rate Throughput Timer" enabled="true">
          <doubleProp>
            <name>throughput</name>
            <value>${samplesPerMin}</value>
            <savedValue>0.0</savedValue>
          </doubleProp>
          <intProp name="calcMode">2</intProp>
        </ConstantThroughputTimer>
        <hashTree/>\n`;
  };

  // Multi-stage ThreadGroup generation preserving Stress/Spike/Endurance schedules
  const threadGroupsXml: string[] = [];
  if (workload.stages && workload.stages.length > 0) {
    let cumulativeDelay = 0;
    for (let idx = 0; idx < workload.stages.length; idx++) {
      const stage = workload.stages[idx];
      if (!stage) continue;
      const stageThreads = Math.max(1, stage.targetVus ?? workload.virtualUsers);
      const stageDuration = Math.max(1, stage.durationSeconds);
      const stageRamp = Math.min(stageDuration, Math.max(1, Math.round(stageDuration * 0.25)));
      const stageName = `${workload.name} - Stage ${idx + 1}${stage.label ? ` (${stage.label})` : ''}`;
      const timerXml = buildThroughputTimerXml(stage.targetRps ?? workload.targetRps);
      threadGroupsXml.push(`      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="${escapeXml(stageName)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <intProp name="LoopController.loops">-1</intProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${stageThreads}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${stageRamp}</stringProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">${stageDuration}</stringProp>
        <stringProp name="ThreadGroup.delay">${cumulativeDelay}</stringProp>
      </ThreadGroup>
      <hashTree>
${timerXml}${stopConditionXml}${onceOnlyAuthXml}${samplerXml.join('\n')}
      </hashTree>`);
      cumulativeDelay += stageDuration;
    }
  } else {
    const timerXml = buildThroughputTimerXml(workload.targetRps);
    threadGroupsXml.push(`      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="${escapeXml(workload.name)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <intProp name="LoopController.loops">-1</intProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${peakThreads}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${workload.rampUpSeconds}</stringProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">${totalDuration}</stringProp>
        <stringProp name="ThreadGroup.delay">0</stringProp>
      </ThreadGroup>
      <hashTree>
${timerXml}${stopConditionXml}${onceOnlyAuthXml}${samplerXml.join('\n')}
      </hashTree>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Generated deterministically by APE P5/P10 JMeter Compiler | App: ${escapeXml(journey.applicationId)} | Journey: ${escapeXml(journey.id)} | Workload: ${escapeXml(workload.id)} | ${escapeXml(stagesSummaryComment)} -->
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="${escapeXml(`${journey.name} (${workload.name})`)}" enabled="true">
      <stringProp name="TestPlan.comments">SLA p95&lt;${workload.slaThresholds.p95Ms}ms p99&lt;${workload.slaThresholds.p99Ms}ms err&lt;${workload.slaThresholds.maxErrorRatePct}% | ${escapeXml(stagesSummaryComment)}</stringProp>
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
    </TestPlan>
    <hashTree>
      <CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="HTTP Cookie Manager" enabled="true">
        <boolProp name="CookieManager.clearEachIteration">${clearCookiesEachIter}</boolProp>
      </CookieManager>
      <hashTree/>
${setupThreadGroupXml}${threadGroupsXml.join('\n')}
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
}

/**
 * Static analysis, linting, SHA-256 verification, secret scan, auth lifecycle verification,
 * and correlation completeness check for generated k6 and Apache JMeter scripts.
 */
export function validateGeneratedScriptContent(params: {
  artifact: GeneratedScriptArtifact;
  content: string;
  correlationPlan?: CorrelationPlan;
  authProfile?: AuthenticationProfile;
}): ScriptValidationReport {
  const { artifact, content, correlationPlan, authProfile } = params;
  const errors: ScriptValidationIssue[] = [];
  const warnings: ScriptValidationIssue[] = [];

  const actualSha = createHash('sha256').update(content).digest('hex');
  const sha256Verified = actualSha === artifact.sha256;
  if (!sha256Verified) {
    errors.push({
      severity: 'error',
      code: 'SHA256_MISMATCH',
      message: `Script SHA-256 mismatch (expected ${artifact.sha256}, got ${actualSha})`,
    });
  }

  // Secret scan
  const leaked = detectUnredactedSecrets(content);
  const secretScanPassed = leaked.length === 0;
  if (!secretScanPassed) {
    errors.push({
      severity: 'error',
      code: 'UNREDACTED_SECRET_IN_SCRIPT',
      message: `Detected potential hardcoded secrets in generated script: ${leaked.join(', ')}`,
    });
  }

  // Static analysis & linting
  let staticAnalysisPassed = true;
  const hasAuthProfile = Boolean(authProfile && authProfile.primaryMechanism !== 'none');

  if (artifact.engine === 'k6') {
    if (!content.includes("from 'k6/http'")) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'K6_MISSING_HTTP_IMPORT',
        message: 'Missing k6/http import',
      });
    }
    if (!content.includes('export const options')) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'K6_MISSING_OPTIONS',
        message: 'Missing k6 options export',
      });
    }
    if (!content.includes('export default function')) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'K6_MISSING_DEFAULT_FN',
        message: 'Missing default VU function export',
      });
    }
    const openBraces = (content.match(/\{/g) ?? []).length;
    const closeBraces = (content.match(/\}/g) ?? []).length;
    if (openBraces !== closeBraces) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'K6_UNBALANCED_BRACES',
        message: `Unbalanced braces in k6 script (${openBraces} open vs ${closeBraces} close)`,
      });
    }
    if (!content.includes('thresholds')) {
      warnings.push({
        severity: 'warning',
        code: 'K6_NO_THRESHOLDS',
        message: 'No SLA thresholds configured',
      });
    }
    if (hasAuthProfile && authProfile) {
      if (!content.includes('authenticateVu')) {
        staticAnalysisPassed = false;
        errors.push({
          severity: 'error',
          code: 'K6_MISSING_AUTH_SETUP',
          message: 'Auth-enabled k6 script is missing authenticateVu() runtime helper',
        });
      }
      if (!content.includes('executeWithAuthRetry')) {
        staticAnalysisPassed = false;
        errors.push({
          severity: 'error',
          code: 'K6_MISSING_AUTH_RETRY',
          message: 'Auth-enabled k6 script is missing executeWithAuthRetry() lifecycle guard',
        });
      }
      if (authProfile.failurePolicy.failClosed && !content.includes('fail(')) {
        staticAnalysisPassed = false;
        errors.push({
          severity: 'error',
          code: 'K6_MISSING_AUTH_FAIL_CLOSED',
          message: 'Auth-enabled k6 script with failClosed=true is missing fail() guard',
        });
      }
      if (!content.includes('__ENV.')) {
        staticAnalysisPassed = false;
        errors.push({
          severity: 'error',
          code: 'K6_MISSING_ENV_SECRET_BINDING',
          message: 'Auth-enabled k6 script must bind credentials via __ENV.*',
        });
      }
    }
  } else {
    if (!content.includes('<jmeterTestPlan') || !content.includes('</jmeterTestPlan>')) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'JMX_MISSING_ROOT',
        message: 'Missing <jmeterTestPlan> root element',
      });
    }
    if (!content.includes('<ThreadGroup')) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'JMX_MISSING_THREAD_GROUP',
        message: 'Missing <ThreadGroup>',
      });
    }
    if (!content.includes('<HTTPSamplerProxy')) {
      staticAnalysisPassed = false;
      errors.push({
        severity: 'error',
        code: 'JMX_MISSING_SAMPLER',
        message: 'Missing <HTTPSamplerProxy>',
      });
    }
    if (hasAuthProfile && authProfile) {
      const isStaticHeaderAuth =
        authProfile.primaryMechanism === 'api_key' || authProfile.primaryMechanism === 'basic';
      if (isStaticHeaderAuth) {
        if (!content.includes('<HeaderManager') || !content.includes('System.getenv')) {
          staticAnalysisPassed = false;
          errors.push({
            severity: 'error',
            code: 'JMX_MISSING_STATIC_AUTH_HEADER',
            message:
              'Static-header auth JMeter script (api_key/basic) must inject env-bound headers via <HeaderManager>',
          });
        }
      } else {
        if (!content.includes('<OnceOnlyController') && !content.includes('<SetupThreadGroup')) {
          staticAnalysisPassed = false;
          errors.push({
            severity: 'error',
            code: 'JMX_MISSING_AUTH_SETUP',
            message:
              'Auth-enabled JMeter script must include <OnceOnlyController> or <SetupThreadGroup>',
          });
        }
        if (!content.includes('<IfController')) {
          staticAnalysisPassed = false;
          errors.push({
            severity: 'error',
            code: 'JMX_MISSING_AUTH_RETRY',
            message: 'Auth-enabled JMeter script is missing <IfController> 401 retry block',
          });
        }
        if (authProfile.failurePolicy.failClosed && !content.includes('<TestAction')) {
          staticAnalysisPassed = false;
          errors.push({
            severity: 'error',
            code: 'JMX_MISSING_AUTH_FAIL_CLOSED',
            message:
              'Auth-enabled JMeter script with failClosed=true is missing <TestAction> stop guard',
          });
        }
      }
    }
  }

  // Correlation completeness check inside generated script
  let correlationCompletenessPassed = true;
  const requiredVars = correlationPlan
    ? correlationPlan.rules
        .filter((r) => r.mandatory && r.reviewStatus !== 'rejected')
        .map((r) => r.variableName)
    : artifact.correlationVariablesUsed;

  for (const v of requiredVars) {
    if (!content.includes(v)) {
      correlationCompletenessPassed = false;
      errors.push({
        severity: 'error',
        code: 'MISSING_CORRELATION_VARIABLE',
        message: `Mandatory correlation variable "${v}" is missing from generated ${artifact.engine} script`,
      });
    }
  }

  return ScriptValidationReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    scriptId: artifact.id,
    engine: artifact.engine,
    filePath: artifact.filePath,
    valid: errors.length === 0,
    sha256Verified,
    correlationCompletenessPassed,
    staticAnalysisPassed,
    secretScanPassed,
    errors,
    warnings,
    validatedAt: new Date().toISOString(),
  });
}

/**
 * Local-first Workload & Versioned Script Artifact Store under `artifacts/<appId>/`.
 */
export class WorkloadAndScriptStore {
  private readonly workspaceRoot: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
  }

  public getWorkloadsDir(applicationId: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'workloads');
  }

  public getScriptsDir(applicationId: string, engine: LoadEngine, version: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'scripts', engine, version);
  }

  public async saveWorkload(model: WorkloadModel): Promise<string> {
    const dir = this.getWorkloadsDir(model.applicationId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${model.id}.workload.json`);
    await atomicWriteJson(file, model);
    return file;
  }

  public async loadWorkload(
    applicationId: string,
    workloadId: string,
  ): Promise<WorkloadModel | null> {
    const raw = await safeReadText(
      join(this.getWorkloadsDir(applicationId), `${workloadId}.workload.json`),
    );
    if (raw === null) {
      return null;
    }
    return WorkloadModelSchema.parse(JSON.parse(raw));
  }

  public async generateAndPersistScript(params: {
    journey: JourneyIR;
    correlationPlan: CorrelationPlan;
    workload: WorkloadModel;
    engine: LoadEngine;
    version?: string;
    authProfile?: AuthenticationProfile;
  }): Promise<{ artifact: GeneratedScriptArtifact; validation: ScriptValidationReport }> {
    const version = params.version ?? 'v1';
    const content = params.engine === 'k6' ? compileK6Script(params) : compileJMeterScript(params);

    const dir = this.getScriptsDir(params.journey.applicationId, params.engine, version);
    await mkdir(dir, { recursive: true });
    const ext = params.engine === 'k6' ? 'js' : 'jmx';
    const fileName = `${params.journey.id}.${params.workload.id}.${ext}`;
    const filePath = join(dir, fileName);
    await atomicWriteFile(filePath, content);

    const sha256 = createHash('sha256').update(content).digest('hex');
    const seed = createHash('sha256')
      .update(
        `${params.journey.signatureFingerprint}:${params.correlationPlan.id}:${params.workload.id}:${params.engine}`,
      )
      .digest('hex')
      .slice(0, 12);
    const now = new Date().toISOString();

    const resolvedFilePath = resolve(filePath);
    const portableFilePath = resolvedFilePath.startsWith(`${this.workspaceRoot}${sep}`)
      ? relative(this.workspaceRoot, resolvedFilePath).replace(/\\/g, '/')
      : resolvedFilePath;

    const artifact = GeneratedScriptArtifactSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: `scr-${params.engine}-${seed}`,
      applicationId: params.journey.applicationId,
      journeyId: params.journey.id,
      workloadId: params.workload.id,
      correlationPlanId: params.correlationPlan.id,
      engine: params.engine,
      version,
      fileName,
      filePath: portableFilePath,
      sha256,
      correlationVariablesUsed: params.correlationPlan.rules
        .filter((r) => r.reviewStatus !== 'rejected')
        .map((r) => r.variableName),
      deterministicSeed: seed,
      generatedAt: now,
      evidence: [
        EvidenceReferenceSchema.parse({
          id: `ev-scr-${seed}`,
          type: 'artifact_file',
          source: `p5-${params.engine}-compiler`,
          summary: `Compiled deterministic ${params.engine} script "${fileName}" (${sha256.slice(0, 12)})`,
          path: portableFilePath,
          sha256,
          capturedAt: now,
        }),
      ],
    });

    await atomicWriteJson(join(dir, `${fileName}.manifest.json`), artifact);
    const validation = validateGeneratedScriptContent({
      artifact,
      content,
      correlationPlan: params.correlationPlan,
      ...(params.authProfile ? { authProfile: params.authProfile } : {}),
    });
    await atomicWriteJson(join(dir, `${fileName}.validation.json`), validation);

    return { artifact, validation };
  }
}
