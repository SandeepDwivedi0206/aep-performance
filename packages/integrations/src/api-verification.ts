import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  detectUnredactedSecrets,
  redactSensitiveText,
  redactUrl,
  type DnsResolverFn,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApiEndpointVerificationResultSchema,
  ApiVerificationReportSchema,
  CURRENT_SCHEMA_VERSION,
  PolicyViolationError,
  ValidationError,
  atomicWriteJson,
  ensureSafeSubpath,
  type ApiEndpoint,
  type ApiEndpointRisk,
  type ApiEndpointVerificationResult,
  type ApiVerificationCheckResult,
  type ApiVerificationReport,
  type ApiVerificationStatus,
  type SecretReference,
} from '@ape/shared';
import { readBoundedResponseText } from './http-safety.js';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const SENSITIVE_AUTH_PATH_PATTERN =
  /(?:^|\/)(?:auth|oauth|oauth2|oidc|login|signin|sign-in|logout|signout|sign-out|token|tokens|refresh|credential|credentials|password|reset-password|mfa|totp|sso|saml|session|sessions)(?:\/|$)/i;

const DESTRUCTIVE_PATH_PATTERN =
  /(?:^|\/)(?:delete|remove|charge|charges|payment|payments|pay|claim|claims|transfer|transfers|cancel|destroy|purge|refund|refunds|void)(?:\/|$)/i;

/**
 * Classifies an API endpoint's execution risk for policy-guarded verification.
 * Never defaults mutating or sensitive endpoints to `safe_read_only`.
 */
export function classifyEndpointRisk(
  endpoint: Pick<ApiEndpoint, 'method' | 'normalizedPath' | 'path'>,
): ApiEndpointRisk {
  const method = endpoint.method.toUpperCase();
  const targetPath = endpoint.normalizedPath || endpoint.path;

  if (SENSITIVE_AUTH_PATH_PATTERN.test(targetPath)) {
    return 'sensitive_auth';
  }

  if (method === 'DELETE' || DESTRUCTIVE_PATH_PATTERN.test(targetPath)) {
    return 'destructive';
  }

  if (method === 'PUT') {
    return 'idempotent_write';
  }

  if (method === 'POST' || method === 'PATCH') {
    return 'mutating_state_change';
  }

  if (READ_ONLY_METHODS.has(method)) {
    return 'safe_read_only';
  }

  return 'mutating_state_change';
}

export interface ControlledMutatingTestData {
  readonly pathParams?: Record<string, string>;
  readonly queryParams?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly body?: Record<string, unknown> | string;
  readonly expectedStatuses?: readonly number[];
}

export interface ApiVerificationRequest {
  readonly applicationId: string;
  readonly targetBaseUrl: string;
  readonly environment?: string;
  readonly endpoints: readonly ApiEndpoint[];
  readonly allowedDomains?: readonly string[];
  readonly readOnlyMode?: boolean;
  readonly approvedBy?: string;
  readonly allowProductionMutatingVerification?: boolean;
  /** Controlled test payloads keyed by `"METHOD /normalizedPath"` or `endpoint.id` */
  readonly mutatingTestData?: Readonly<Record<string, ControlledMutatingTestData>>;
  /** Optional sample path/query parameter values keyed by param name */
  readonly sampleParameters?: Readonly<Record<string, string>>;
  /** Optional authorized headers for protected endpoint verification (never persisted) */
  readonly authHeaders?: Readonly<Record<string, string>>;
  /** Optional dynamic resolver for authorized headers via LocalSecretProvider */
  readonly resolveAuthHeaders?: () => Promise<Record<string, string>>;
  /** Optional bounded refresh callback invoked when an authenticated probe returns 401 */
  readonly onAuthUnauthorized?: () => Promise<Record<string, string> | undefined>;
  readonly secretRefs?: readonly SecretReference[];
  readonly knownSecrets?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dnsResolver?: DnsResolverFn;
  readonly workspaceRoot?: string;
  readonly persistReport?: boolean;
}

export interface ApiVerificationRunOutput {
  readonly report: ApiVerificationReport;
  readonly reportFilePath?: string;
}

interface HttpProbeOutcome {
  readonly ok: boolean;
  readonly status?: number;
  readonly latencyMs: number;
  readonly contentType?: string;
  readonly bodyText?: string;
  readonly parsedJson?: unknown;
  readonly wwwAuthenticate?: string;
  readonly networkError?: string;
}

function extractPathParamNames(normalizedPath: string): string[] {
  const names: string[] = [];
  const regex = /\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(normalizedPath)) !== null) {
    const name = match[1]?.trim();
    if (name) {
      names.push(name);
    }
  }
  return names;
}

function inferResourceNameForPath(normalizedPath: string): string | undefined {
  const segments = normalizedPath.split('/').filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg && !seg.startsWith('{') && !seg.startsWith(':')) {
      return seg.toLowerCase();
    }
  }
  return undefined;
}

function extractEntityIdsFromJson(
  payload: unknown,
  normalizedPath: string,
): Array<{ resource: string; id: string; sourcePath: string }> {
  const resource = inferResourceNameForPath(normalizedPath) ?? 'entity';
  const results: Array<{ resource: string; id: string; sourcePath: string }> = [];

  const inspectItem = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return;
    }
    const rec = item as Record<string, unknown>;
    for (const key of ['id', 'uuid', 'itemId', 'orderId', 'userId', 'productId', '_id']) {
      const val = rec[key];
      if ((typeof val === 'string' && val.trim().length > 0) || typeof val === 'number') {
        results.push({ resource, id: String(val).trim(), sourcePath: normalizedPath });
        return;
      }
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload.slice(0, 5)) {
      inspectItem(item);
    }
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const listKey of ['items', 'data', 'results', 'records', 'orders', 'products', 'users']) {
      const list = obj[listKey];
      if (Array.isArray(list)) {
        for (const item of list.slice(0, 5)) {
          inspectItem(item);
        }
      }
    }
    if (results.length === 0) {
      inspectItem(obj);
    }
  }

  return results;
}

function hasStackTraceLeak(bodyText: string | undefined): boolean {
  if (!bodyText) {
    return false;
  }
  return (
    /\bat\s+[A-Za-z0-9_$.]+\s+\([^)]+:\d+:\d+\)/.test(bodyText) ||
    /UnhandledPromiseRejection|SyntaxError:|TypeError:|ReferenceError:/i.test(bodyText)
  );
}

function findMutatingTestData(
  endpoint: ApiEndpoint,
  map: Readonly<Record<string, ControlledMutatingTestData>> | undefined,
): ControlledMutatingTestData | undefined {
  if (!map) {
    return undefined;
  }
  const byMethodNormalized = `${endpoint.method} ${endpoint.normalizedPath}`;
  const byMethodRaw = `${endpoint.method} ${endpoint.path}`;
  return map[byMethodNormalized] ?? map[byMethodRaw] ?? map[endpoint.id];
}

function substitutePathTemplate(
  normalizedPath: string,
  values: Readonly<Record<string, string>>,
): { resolvedPath: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const resolvedPath = normalizedPath.replace(/\{([^}]+)\}/g, (_full, rawName: string) => {
    const name = rawName.trim();
    const val = values[name] ?? values['id'];
    if (val !== undefined && val.length > 0) {
      return encodeURIComponent(val);
    }
    unresolved.push(name);
    return `{${name}}`;
  });
  return { resolvedPath, unresolved };
}

function buildUrlWithQuery(
  baseUrl: string,
  pathStr: string,
  queryParams: Readonly<Record<string, string>> = {},
): string {
  const url = new URL(pathStr, baseUrl);
  for (const [k, v] of Object.entries(queryParams)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

/**
 * Policy-guarded 8-category API Verification Engine.
 * Enforces `PolicyEngine.assertApiVerificationAllowed`, never blindly invokes
 * mutating/destructive/sensitive endpoints, and persists redacted Zod-validated reports.
 */
export class ApiVerificationEngine {
  private readonly policyEngine: PolicyEngine;
  private readonly secretProvider?: LocalSecretProvider;

  public constructor(policyEngine: PolicyEngine, secretProvider?: LocalSecretProvider) {
    this.policyEngine = policyEngine;
    if (secretProvider) {
      this.secretProvider = secretProvider;
    }
  }

  public async verifyEndpoints(request: ApiVerificationRequest): Promise<ApiVerificationRunOutput> {
    const targetOrigin = new URL(request.targetBaseUrl).origin;
    const policyConfig = this.policyEngine.getConfig();
    const allowedDomains = [...policyConfig.allowedDomains];
    const readOnlyMode = request.readOnlyMode ?? true;
    const timeoutMs = Math.min(request.timeoutMs ?? 10000, policyConfig.maxTaskTimeoutMs);
    const maxResponseBytes = Math.min(
      request.maxResponseBytes ?? policyConfig.maxResponseBytes,
      policyConfig.maxResponseBytes,
    );

    // Strictly validate targetBaseUrl against PolicyEngine + DNS — NEVER self-authorize targetBaseUrl!
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: request.targetBaseUrl,
      method: 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
    });

    const secretValues: string[] = [...(request.knownSecrets ?? [])];
    if (this.secretProvider && request.secretRefs && request.secretRefs.length > 0) {
      const resolvedSecrets = await this.secretProvider.collectActiveSecretValues(
        request.secretRefs,
      );
      secretValues.push(...resolvedSecrets);
    }

    const resolvedAuthHeaders: Record<string, string> = {
      ...(request.authHeaders ?? {}),
      ...(request.resolveAuthHeaders ? await request.resolveAuthHeaders() : {}),
    };
    for (const val of Object.values(resolvedAuthHeaders)) {
      if (val.length >= 6) {
        secretValues.push(val);
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
        if (bearerMatch?.[1]) {
          secretValues.push(bearerMatch[1]);
        }
      }
    }

    // Order endpoints so non-parameterized safe GET endpoints run first to populate dependency entity IDs
    const orderedEndpoints = [...request.endpoints].sort((a, b) => {
      const aRisk = a.riskClass ?? classifyEndpointRisk(a);
      const bRisk = b.riskClass ?? classifyEndpointRisk(b);
      const aSafe = aRisk === 'safe_read_only' ? 0 : 1;
      const bSafe = bRisk === 'safe_read_only' ? 0 : 1;
      if (aSafe !== bSafe) {
        return aSafe - bSafe;
      }
      const aParams = extractPathParamNames(a.normalizedPath).length;
      const bParams = extractPathParamNames(b.normalizedPath).length;
      if (aParams !== bParams) {
        return aParams - bParams;
      }
      return `${a.normalizedPath}:${a.method}`.localeCompare(`${b.normalizedPath}:${b.method}`);
    });

    // Entity ID pool discovered from verified list endpoints for dependency chaining
    const discoveredIdsByResource = new Map<string, { id: string; sourcePath: string }>();
    let fallbackEntityId: { id: string; sourcePath: string } | undefined;

    const results: ApiEndpointVerificationResult[] = [];

    for (const endpoint of orderedEndpoints) {
      const riskClass = endpoint.riskClass ?? classifyEndpointRisk(endpoint);
      const pathParamNames = extractPathParamNames(endpoint.normalizedPath);
      const controlledData = findMutatingTestData(endpoint, request.mutatingTestData);
      const isSafeReadOnly =
        riskClass === 'safe_read_only' && READ_ONLY_METHODS.has(endpoint.method.toUpperCase());

      // Resolve candidate URL for policy checking
      const candidatePathValues: Record<string, string> = {
        ...(request.sampleParameters ?? {}),
        ...(controlledData?.pathParams ?? {}),
      };
      const resourceName = inferResourceNameForPath(endpoint.normalizedPath);
      const chainedEntity =
        (resourceName ? discoveredIdsByResource.get(resourceName) : undefined) ?? fallbackEntityId;
      for (const paramName of pathParamNames) {
        if (!candidatePathValues[paramName] && chainedEntity) {
          candidatePathValues[paramName] = chainedEntity.id;
        }
      }
      const { resolvedPath } = substitutePathTemplate(endpoint.normalizedPath, candidatePathValues);
      const probePath = resolvedPath.includes('{')
        ? resolvedPath.replace(/\{[^}]+\}/g, 'sample-id')
        : resolvedPath;
      const rawTargetUrl = new URL(probePath, targetOrigin).toString();
      const safeTargetUrl = redactUrl(rawTargetUrl).value;

      // 1. Policy governance check via PolicyEngine.assertApiVerificationAllowed
      let policyDeniedReason: string | undefined;
      let policyRequiresApproval = false;
      try {
        this.policyEngine.assertApiVerificationAllowed({
          url: rawTargetUrl,
          method: endpoint.method,
          riskClass,
          ...(request.environment ? { environment: request.environment } : {}),
          ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
          ...(request.allowProductionMutatingVerification !== undefined
            ? {
                allowProductionMutatingVerification: request.allowProductionMutatingVerification,
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof PolicyViolationError) {
          policyDeniedReason = err.message;
          policyRequiresApproval = Boolean(err.requiresApproval);
        } else {
          policyDeniedReason = err instanceof Error ? err.message : String(err);
        }
      }

      if (policyDeniedReason) {
        results.push(
          this.buildBlockedResult({
            endpoint,
            safeTargetUrl,
            riskClass,
            verificationStatus: 'blocked',
            requiresApproval: policyRequiresApproval || !isSafeReadOnly,
            reason: redactSensitiveText(policyDeniedReason, secretValues).value,
          }),
        );
        continue;
      }

      // 2. Additional read-only / controlled test-data guard for non-safe endpoints
      if (!isSafeReadOnly) {
        if (readOnlyMode && !request.approvedBy) {
          results.push(
            this.buildBlockedResult({
              endpoint,
              safeTargetUrl,
              riskClass,
              verificationStatus: 'blocked',
              requiresApproval: true,
              reason: `Read-only mode blocked ${endpoint.method} ${endpoint.normalizedPath} (risk: ${riskClass}) without explicit approval.`,
            }),
          );
          continue;
        }
        if (!request.approvedBy) {
          results.push(
            this.buildBlockedResult({
              endpoint,
              safeTargetUrl,
              riskClass,
              verificationStatus: 'blocked',
              requiresApproval: true,
              reason: `Mutating/sensitive endpoint ${endpoint.method} ${endpoint.normalizedPath} requires explicit approvedBy authorization.`,
            }),
          );
          continue;
        }
        if (!controlledData) {
          results.push(
            this.buildBlockedResult({
              endpoint,
              safeTargetUrl,
              riskClass,
              verificationStatus: 'requires_review',
              requiresApproval: true,
              approvedBy: request.approvedBy,
              reason: `Mutating/sensitive endpoint ${endpoint.method} ${endpoint.normalizedPath} cannot be invoked blindly without controlled mutatingTestData.`,
            }),
          );
          continue;
        }
      }

      // 3. Execute all 8 verification categories
      const endpointResult = await this.verifySingleEndpoint({
        endpoint,
        riskClass,
        targetOrigin,
        allowedDomains,
        resolvedAuthHeaders,
        secretValues,
        timeoutMs,
        maxResponseBytes,
        ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
        ...(request.onAuthUnauthorized ? { onAuthUnauthorized: request.onAuthUnauthorized } : {}),
        pathParamNames,
        candidatePathValues,
        chainedEntity,
        controlledData,
        ...(request.sampleParameters ? { sampleParameters: request.sampleParameters } : {}),
        ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
        discoveredIdsByResource,
        onEntityDiscovered: (entry) => {
          if (!discoveredIdsByResource.has(entry.resource)) {
            discoveredIdsByResource.set(entry.resource, {
              id: entry.id,
              sourcePath: entry.sourcePath,
            });
          }
          if (!fallbackEntityId) {
            fallbackEntityId = { id: entry.id, sourcePath: entry.sourcePath };
          }
        },
      });

      results.push(endpointResult);
    }

    const summary = {
      totalEndpoints: results.length,
      discovered: results.filter((r) => r.verificationStatus === 'discovered').length,
      verified: results.filter((r) => r.verificationStatus === 'verified').length,
      failed: results.filter((r) => r.verificationStatus === 'failed').length,
      blocked: results.filter((r) => r.verificationStatus === 'blocked').length,
      requiresReview: results.filter((r) => r.verificationStatus === 'requires_review').length,
    };

    const generatedAt = new Date().toISOString();
    const reportId = `apiver-${createHash('sha256')
      .update(`${request.applicationId}:${request.targetBaseUrl}:${generatedAt}`)
      .digest('hex')
      .slice(0, 10)}`;

    const report = ApiVerificationReportSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: reportId,
      applicationId: request.applicationId,
      targetBaseUrl: redactUrl(request.targetBaseUrl).value,
      readOnlyMode,
      summary,
      results,
      generatedAt,
    });

    const serializedCheck = JSON.stringify(report);
    const leaked = detectUnredactedSecrets(serializedCheck, secretValues);
    if (leaked.length > 0) {
      throw new ValidationError(
        `Refused to emit API verification report containing unredacted secrets (${leaked.join(', ')})`,
        { leaked },
      );
    }

    let reportFilePath: string | undefined;
    if (request.workspaceRoot && request.persistReport !== false) {
      reportFilePath = await saveApiVerificationReport({
        workspaceRoot: request.workspaceRoot,
        report,
        knownSecrets: secretValues,
      });
    }

    return {
      report,
      ...(reportFilePath ? { reportFilePath } : {}),
    };
  }

  private buildBlockedResult(params: {
    endpoint: ApiEndpoint;
    safeTargetUrl: string;
    riskClass: ApiEndpointRisk;
    verificationStatus: 'blocked' | 'requires_review';
    requiresApproval: boolean;
    approvedBy?: string;
    reason: string;
  }): ApiEndpointVerificationResult {
    const now = new Date().toISOString();
    const checks: ApiVerificationCheckResult[] = [
      {
        category: 'authentication',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'reachability',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'http_status',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'response_schema',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'required_parameters',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'dependency',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'error_handling',
        status: 'blocked',
        detail: params.reason,
      },
      {
        category: 'read_only_functional',
        status: 'blocked',
        detail: params.reason,
      },
    ];

    return ApiEndpointVerificationResultSchema.parse({
      endpointId: params.endpoint.id,
      method: params.endpoint.method,
      normalizedPath: params.endpoint.normalizedPath,
      url: params.safeTargetUrl,
      riskClass: params.riskClass,
      verificationStatus: params.verificationStatus,
      requiresApproval: params.requiresApproval,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      checks,
      authRequired: params.endpoint.requiresAuth,
      confidence: 0.95,
      evidenceRefs: [...params.endpoint.evidenceIds],
      verifiedAt: now,
    });
  }

  private async verifySingleEndpoint(params: {
    endpoint: ApiEndpoint;
    riskClass: ApiEndpointRisk;
    targetOrigin: string;
    allowedDomains: readonly string[];
    resolvedAuthHeaders: Readonly<Record<string, string>>;
    secretValues: readonly string[];
    timeoutMs: number;
    maxResponseBytes: number;
    dnsResolver?: DnsResolverFn;
    onAuthUnauthorized?: () => Promise<Record<string, string> | undefined>;
    pathParamNames: readonly string[];
    candidatePathValues: Readonly<Record<string, string>>;
    chainedEntity?: { id: string; sourcePath: string } | undefined;
    controlledData?: ControlledMutatingTestData | undefined;
    sampleParameters?: Readonly<Record<string, string>>;
    approvedBy?: string;
    discoveredIdsByResource: ReadonlyMap<string, { id: string; sourcePath: string }>;
    onEntityDiscovered: (entry: { resource: string; id: string; sourcePath: string }) => void;
  }): Promise<ApiEndpointVerificationResult> {
    const { endpoint, riskClass, targetOrigin, resolvedAuthHeaders, secretValues } = params;
    const isSafeReadOnly =
      riskClass === 'safe_read_only' && READ_ONLY_METHODS.has(endpoint.method.toUpperCase());
    const hasAuthHeaders = Object.keys(resolvedAuthHeaders).length > 0;

    // Build required query parameters from endpoint spec + sample/controlled data
    const requiredQueryParams = endpoint.parameters.filter((p) => p.in === 'query' && p.required);
    const validQueryParams: Record<string, string> = {
      ...(params.controlledData?.queryParams ?? {}),
    };
    for (const qp of requiredQueryParams) {
      if (!(qp.name in validQueryParams)) {
        const sample = params.sampleParameters?.[qp.name] ?? '1';
        validQueryParams[qp.name] = sample;
      }
    }

    const { resolvedPath, unresolved } = substitutePathTemplate(
      endpoint.normalizedPath,
      params.candidatePathValues,
    );
    const finalPath =
      unresolved.length > 0 ? resolvedPath.replace(/\{[^}]+\}/g, '1') : resolvedPath;
    const targetUrl = buildUrlWithQuery(targetOrigin, finalPath, validQueryParams);
    const safeTargetUrl = redactUrl(targetUrl).value;

    const checks: ApiVerificationCheckResult[] = [];
    const evidenceRefs = new Set<string>(endpoint.evidenceIds);
    const primaryEvidenceRef = `verify:${endpoint.id}`;
    evidenceRefs.add(primaryEvidenceRef);

    // Prepare headers for authenticated request
    const baseHeaders: Record<string, string> = {
      accept: 'application/json, text/plain, */*',
      ...(params.controlledData?.headers ?? {}),
    };
    const authRequestHeaders: Record<string, string> = {
      ...baseHeaders,
      ...resolvedAuthHeaders,
    };
    let serializedBody: string | undefined;
    if (params.controlledData?.body !== undefined) {
      if (typeof params.controlledData.body === 'string') {
        serializedBody = params.controlledData.body;
      } else {
        serializedBody = JSON.stringify(params.controlledData.body);
        if (!authRequestHeaders['content-type']) {
          authRequestHeaders['content-type'] = 'application/json';
        }
      }
    }

    // Validate auth origin before sending any token-bearing request
    if (hasAuthHeaders) {
      this.policyEngine.assertAuthOriginAllowed({
        url: targetUrl,
        appBaseUrl: targetOrigin,
        isTokenBearingRequest: true,
      });
    }

    // Primary probe (with auth headers if available)
    let primaryOutcome = await this.executeHttpProbe({
      url: targetUrl,
      method: endpoint.method,
      headers: authRequestHeaders,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      timeoutMs: params.timeoutMs,
      maxResponseBytes: params.maxResponseBytes,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
      secretValues,
    });

    // Bounded single 401 token refresh retry when callback is provided
    if (primaryOutcome.status === 401 && params.onAuthUnauthorized) {
      const refreshed = await params.onAuthUnauthorized();
      if (refreshed && Object.keys(refreshed).length > 0) {
        Object.assign(authRequestHeaders, refreshed);
        primaryOutcome = await this.executeHttpProbe({
          url: targetUrl,
          method: endpoint.method,
          headers: authRequestHeaders,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          timeoutMs: params.timeoutMs,
          maxResponseBytes: params.maxResponseBytes,
          ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
          ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
          secretValues,
        });
      }
    }

    // Extract entity IDs from successful safe GET responses to feed downstream detail endpoints
    if (
      isSafeReadOnly &&
      primaryOutcome.ok &&
      primaryOutcome.status !== undefined &&
      primaryOutcome.status >= 200 &&
      primaryOutcome.status < 300 &&
      primaryOutcome.parsedJson !== undefined
    ) {
      const extracted = extractEntityIdsFromJson(
        primaryOutcome.parsedJson,
        endpoint.normalizedPath,
      );
      for (const item of extracted) {
        params.onEntityDiscovered(item);
      }
    }

    // --- Category 1: authentication ---
    let authRequired = endpoint.requiresAuth;
    if (isSafeReadOnly) {
      if (hasAuthHeaders) {
        const unauthOutcome = await this.executeHttpProbe({
          url: targetUrl,
          method: endpoint.method,
          headers: baseHeaders,
          timeoutMs: params.timeoutMs,
          maxResponseBytes: params.maxResponseBytes,
          ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
          ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
          secretValues,
        });
        if (unauthOutcome.status === 401 || unauthOutcome.status === 403) {
          authRequired = true;
          if (
            primaryOutcome.status !== undefined &&
            primaryOutcome.status >= 200 &&
            primaryOutcome.status < 400
          ) {
            checks.push({
              category: 'authentication',
              status: 'passed',
              httpStatus: primaryOutcome.status,
              latencyMs: primaryOutcome.latencyMs,
              detail: `Protected endpoint rejected unauthenticated call with HTTP ${unauthOutcome.status} and succeeded with HTTP ${primaryOutcome.status} using authorized context.`,
              evidenceRef: primaryEvidenceRef,
            });
          } else {
            checks.push({
              category: 'authentication',
              status: 'failed',
              ...(primaryOutcome.status !== undefined ? { httpStatus: primaryOutcome.status } : {}),
              latencyMs: primaryOutcome.latencyMs,
              detail: `Protected endpoint rejected unauthenticated call (${unauthOutcome.status}) and also failed with authorized context (${primaryOutcome.status ?? primaryOutcome.networkError ?? 'error'}).`,
              evidenceRef: primaryEvidenceRef,
            });
          }
        } else if (
          primaryOutcome.status !== undefined &&
          primaryOutcome.status >= 200 &&
          primaryOutcome.status < 400
        ) {
          checks.push({
            category: 'authentication',
            status: 'passed',
            httpStatus: primaryOutcome.status,
            latencyMs: primaryOutcome.latencyMs,
            detail: `Endpoint accessible without auth challenge (HTTP ${unauthOutcome.status ?? 'n/a'}) and with auth context (HTTP ${primaryOutcome.status}).`,
            evidenceRef: primaryEvidenceRef,
          });
        } else {
          checks.push({
            category: 'authentication',
            status: 'failed',
            ...(primaryOutcome.status !== undefined ? { httpStatus: primaryOutcome.status } : {}),
            latencyMs: primaryOutcome.latencyMs,
            detail: `Authentication check failed with status ${primaryOutcome.status ?? 'network_error'}.`,
            evidenceRef: primaryEvidenceRef,
          });
        }
      } else if (primaryOutcome.status === 401 || primaryOutcome.status === 403) {
        authRequired = true;
        checks.push({
          category: 'authentication',
          status: 'failed',
          httpStatus: primaryOutcome.status,
          latencyMs: primaryOutcome.latencyMs,
          detail: `Endpoint requires authentication (HTTP ${primaryOutcome.status}${primaryOutcome.wwwAuthenticate ? `, WWW-Authenticate: ${primaryOutcome.wwwAuthenticate}` : ''}), but no auth context was supplied.`,
          evidenceRef: primaryEvidenceRef,
        });
      } else if (primaryOutcome.ok) {
        checks.push({
          category: 'authentication',
          status: 'passed',
          ...(primaryOutcome.status !== undefined ? { httpStatus: primaryOutcome.status } : {}),
          latencyMs: primaryOutcome.latencyMs,
          detail: `Public read-only endpoint responded without authentication challenge (HTTP ${primaryOutcome.status ?? 'n/a'}).`,
          evidenceRef: primaryEvidenceRef,
        });
      } else {
        checks.push({
          category: 'authentication',
          status: 'failed',
          latencyMs: primaryOutcome.latencyMs,
          detail: `Authentication check could not complete due to network error: ${primaryOutcome.networkError ?? 'unknown'}.`,
          evidenceRef: primaryEvidenceRef,
        });
      }
    } else {
      // Approved mutating / sensitive endpoint with controlled test data
      const statusOk =
        primaryOutcome.status !== undefined &&
        primaryOutcome.status !== 401 &&
        primaryOutcome.status !== 403;
      checks.push({
        category: 'authentication',
        status: statusOk ? 'passed' : 'failed',
        ...(primaryOutcome.status !== undefined ? { httpStatus: primaryOutcome.status } : {}),
        latencyMs: primaryOutcome.latencyMs,
        detail: statusOk
          ? `Approved ${endpoint.method} request accepted by auth boundary (HTTP ${primaryOutcome.status}).`
          : `Approved ${endpoint.method} request rejected by auth boundary (HTTP ${primaryOutcome.status ?? 'error'}).`,
        evidenceRef: primaryEvidenceRef,
      });
    }

    // --- Category 2: reachability ---
    checks.push({
      category: 'reachability',
      status: primaryOutcome.ok ? 'passed' : 'failed',
      ...(primaryOutcome.status !== undefined ? { httpStatus: primaryOutcome.status } : {}),
      latencyMs: primaryOutcome.latencyMs,
      detail: primaryOutcome.ok
        ? `Target reachable at ${safeTargetUrl} in ${primaryOutcome.latencyMs}ms.`
        : `Target unreachable at ${safeTargetUrl}: ${primaryOutcome.networkError ?? 'unknown error'}.`,
      evidenceRef: primaryEvidenceRef,
    });

    // --- Category 3: http_status ---
    const expectedStatuses = params.controlledData?.expectedStatuses ?? endpoint.responseStatuses;
    const status = primaryOutcome.status;
    const httpStatusPassed =
      status !== undefined &&
      ((status >= 200 && status < 400) ||
        (expectedStatuses.length > 0 && expectedStatuses.includes(status) && status < 500));
    checks.push({
      category: 'http_status',
      status: httpStatusPassed ? 'passed' : 'failed',
      ...(status !== undefined ? { httpStatus: status } : {}),
      latencyMs: primaryOutcome.latencyMs,
      detail: httpStatusPassed
        ? `Observed HTTP ${status} matches expected success status class.`
        : `Unexpected HTTP status ${status ?? 'none'} (expected 2xx/3xx${expectedStatuses.length > 0 ? ` or [${expectedStatuses.join(', ')}]` : ''}).`,
      evidenceRef: primaryEvidenceRef,
    });

    // --- Category 4: response_schema ---
    const ct = (primaryOutcome.contentType ?? '').toLowerCase();
    const expectsJson =
      ct.includes('application/json') ||
      ct.includes('+json') ||
      endpoint.responseContentTypes.some((c) => c.toLowerCase().includes('json'));
    if (!primaryOutcome.ok || status === undefined) {
      checks.push({
        category: 'response_schema',
        status: 'failed',
        detail: 'No response body received to validate schema.',
        evidenceRef: primaryEvidenceRef,
      });
    } else if (status === 204 || endpoint.method === 'HEAD' || endpoint.method === 'OPTIONS') {
      checks.push({
        category: 'response_schema',
        status: 'passed',
        httpStatus: status,
        detail: `HTTP ${status} (${endpoint.method}) legitimately returned no response body.`,
        evidenceRef: primaryEvidenceRef,
      });
    } else if (expectsJson) {
      const jsonValid = primaryOutcome.parsedJson !== undefined;
      checks.push({
        category: 'response_schema',
        status: jsonValid ? 'passed' : 'failed',
        httpStatus: status,
        detail: jsonValid
          ? `Valid JSON response structure (${Array.isArray(primaryOutcome.parsedJson) ? 'array' : typeof primaryOutcome.parsedJson}) with content-type "${ct || 'application/json'}".`
          : `Response declared JSON content-type ("${ct}") but failed JSON parsing.`,
        evidenceRef: primaryEvidenceRef,
      });
    } else {
      checks.push({
        category: 'response_schema',
        status: 'passed',
        httpStatus: status,
        detail: `Response returned content-type "${ct || 'unknown'}" (${(primaryOutcome.bodyText ?? '').length} bytes).`,
        evidenceRef: primaryEvidenceRef,
      });
    }

    // --- Category 5: required_parameters ---
    if (requiredQueryParams.length > 0 && isSafeReadOnly) {
      const missingParamUrl = new URL(finalPath, targetOrigin).toString();
      const missingOutcome = await this.executeHttpProbe({
        url: missingParamUrl,
        method: endpoint.method,
        headers: authRequestHeaders,
        timeoutMs: params.timeoutMs,
        maxResponseBytes: params.maxResponseBytes,
        ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
        ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
        secretValues,
      });
      const rejectedMissing =
        missingOutcome.status === 400 ||
        missingOutcome.status === 422 ||
        missingOutcome.status === 404;
      checks.push({
        category: 'required_parameters',
        status: httpStatusPassed && rejectedMissing ? 'passed' : 'failed',
        ...(missingOutcome.status !== undefined ? { httpStatus: missingOutcome.status } : {}),
        latencyMs: missingOutcome.latencyMs,
        detail: rejectedMissing
          ? `Missing required query parameter(s) [${requiredQueryParams.map((p) => p.name).join(', ')}] properly returned HTTP ${missingOutcome.status}; valid sample succeeded with HTTP ${status ?? 'n/a'}.`
          : `Required parameter enforcement failed: omitting required query param(s) [${requiredQueryParams.map((p) => p.name).join(', ')}] returned HTTP ${missingOutcome.status ?? 'n/a'} instead of 400/422/404.`,
        evidenceRef: primaryEvidenceRef,
      });
    } else if (params.pathParamNames.length > 0) {
      const allResolved = unresolved.length === 0;
      checks.push({
        category: 'required_parameters',
        status: allResolved && httpStatusPassed ? 'passed' : 'failed',
        ...(status !== undefined ? { httpStatus: status } : {}),
        detail: allResolved
          ? `Resolved path parameter(s) [${params.pathParamNames.join(', ')}] and verified HTTP ${status ?? 'n/a'}.`
          : `Unresolved path parameter(s) [${unresolved.join(', ')}] prevented exact parameter verification.`,
        evidenceRef: primaryEvidenceRef,
      });
    } else {
      checks.push({
        category: 'required_parameters',
        status: httpStatusPassed ? 'passed' : 'skipped',
        ...(status !== undefined ? { httpStatus: status } : {}),
        detail: 'Endpoint declares no required path or query parameters.',
        evidenceRef: primaryEvidenceRef,
      });
    }

    // --- Category 6: dependency ---
    if (params.pathParamNames.length > 0) {
      if (params.chainedEntity && httpStatusPassed) {
        checks.push({
          category: 'dependency',
          status: 'passed',
          ...(status !== undefined ? { httpStatus: status } : {}),
          detail: `Resolved path dependency from "${params.chainedEntity.sourcePath}" (entity id "${redactSensitiveText(params.chainedEntity.id, secretValues).value}") and verified ${endpoint.method} ${safeTargetUrl}.`,
          evidenceRef: primaryEvidenceRef,
        });
      } else if (params.controlledData?.pathParams && httpStatusPassed) {
        checks.push({
          category: 'dependency',
          status: 'passed',
          ...(status !== undefined ? { httpStatus: status } : {}),
          detail: `Resolved path dependency from controlled test data and verified ${endpoint.method} ${safeTargetUrl}.`,
          evidenceRef: primaryEvidenceRef,
        });
      } else {
        checks.push({
          category: 'dependency',
          status: 'failed',
          ...(status !== undefined ? { httpStatus: status } : {}),
          detail: `Could not verify chained data dependency for parameterized endpoint ${endpoint.normalizedPath}.`,
          evidenceRef: primaryEvidenceRef,
        });
      }
    } else {
      checks.push({
        category: 'dependency',
        status: 'passed',
        ...(status !== undefined ? { httpStatus: status } : {}),
        detail: 'Endpoint has no upstream path/entity dependency prerequisites.',
        evidenceRef: primaryEvidenceRef,
      });
    }

    // --- Category 7: error_handling ---
    if (params.pathParamNames.length > 0 && isSafeReadOnly) {
      const bogusValues: Record<string, string> = {};
      for (const pName of params.pathParamNames) {
        bogusValues[pName] = 'ape-nonexistent-id-999999';
      }
      const { resolvedPath: bogusPath } = substitutePathTemplate(
        endpoint.normalizedPath,
        bogusValues,
      );
      const bogusUrl = new URL(bogusPath, targetOrigin).toString();
      const errOutcome = await this.executeHttpProbe({
        url: bogusUrl,
        method: endpoint.method,
        headers: authRequestHeaders,
        timeoutMs: params.timeoutMs,
        maxResponseBytes: params.maxResponseBytes,
        ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
        ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
        secretValues,
      });
      const graceful4xx =
        errOutcome.status !== undefined &&
        errOutcome.status >= 400 &&
        errOutcome.status < 500 &&
        !hasStackTraceLeak(errOutcome.bodyText);
      checks.push({
        category: 'error_handling',
        status: graceful4xx ? 'passed' : 'failed',
        ...(errOutcome.status !== undefined ? { httpStatus: errOutcome.status } : {}),
        latencyMs: errOutcome.latencyMs,
        detail: graceful4xx
          ? `Nonexistent entity probe returned graceful HTTP ${errOutcome.status} without stack trace leak.`
          : `Nonexistent entity probe returned HTTP ${errOutcome.status ?? 'error'} (expected graceful 4xx without stack trace).`,
        evidenceRef: primaryEvidenceRef,
      });
    } else {
      const noServerCrash =
        status !== undefined && status < 500 && !hasStackTraceLeak(primaryOutcome.bodyText);
      checks.push({
        category: 'error_handling',
        status: noServerCrash ? 'passed' : 'failed',
        ...(status !== undefined ? { httpStatus: status } : {}),
        detail: noServerCrash
          ? `No 5xx server error or stack trace leakage observed (HTTP ${status}).`
          : `Observed server error or stack trace leakage (HTTP ${status ?? 'none'}).`,
        evidenceRef: primaryEvidenceRef,
      });
    }

    // --- Category 8: read_only_functional ---
    if (isSafeReadOnly) {
      const secondOutcome = await this.executeHttpProbe({
        url: targetUrl,
        method: endpoint.method,
        headers: authRequestHeaders,
        timeoutMs: params.timeoutMs,
        maxResponseBytes: params.maxResponseBytes,
        ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
        ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
        secretValues,
      });
      const sameStatus =
        primaryOutcome.status !== undefined && secondOutcome.status === primaryOutcome.status;
      const nonEmptyIf200 =
        primaryOutcome.status !== 200 ||
        endpoint.method === 'HEAD' ||
        endpoint.method === 'OPTIONS' ||
        (primaryOutcome.bodyText !== undefined && primaryOutcome.bodyText.trim().length > 0);
      const functionalPass = httpStatusPassed && sameStatus && nonEmptyIf200;
      checks.push({
        category: 'read_only_functional',
        status: functionalPass ? 'passed' : 'failed',
        ...(secondOutcome.status !== undefined ? { httpStatus: secondOutcome.status } : {}),
        latencyMs: secondOutcome.latencyMs,
        detail: functionalPass
          ? `Read-only functional consistency verified across repeated GET probes (HTTP ${secondOutcome.status}, non-empty payload).`
          : `Read-only functional check failed (first HTTP ${primaryOutcome.status ?? 'n/a'}, second HTTP ${secondOutcome.status ?? 'n/a'}).`,
        evidenceRef: primaryEvidenceRef,
      });
    } else {
      checks.push({
        category: 'read_only_functional',
        status: 'skipped',
        ...(status !== undefined ? { httpStatus: status } : {}),
        detail: `Skipped repeated read-only consistency probe for approved mutating endpoint (${endpoint.method}).`,
        evidenceRef: primaryEvidenceRef,
      });
    }

    const failedChecks = checks.filter((c) => c.status === 'failed');
    const verificationStatus: ApiVerificationStatus =
      failedChecks.length === 0 ? 'verified' : 'failed';
    const passedCount = checks.filter((c) => c.status === 'passed').length;
    const confidence = Number(
      Math.min(0.99, Math.max(0.25, passedCount / checks.length)).toFixed(2),
    );

    return ApiEndpointVerificationResultSchema.parse({
      endpointId: endpoint.id,
      method: endpoint.method,
      normalizedPath: endpoint.normalizedPath,
      url: safeTargetUrl,
      riskClass,
      verificationStatus,
      requiresApproval: !isSafeReadOnly,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      checks,
      authRequired,
      confidence,
      evidenceRefs: Array.from(evidenceRefs),
      verifiedAt: new Date().toISOString(),
    });
  }

  private async executeHttpProbe(params: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxResponseBytes: number;
    approvedBy?: string;
    dnsResolver?: DnsResolverFn;
    secretValues: readonly string[];
  }): Promise<HttpProbeOutcome> {
    // Revalidate URL, scheme, port, allowlist, and DNS resolution before every outbound probe
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: params.url,
      method: params.method,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    const startMs = Date.now();
    try {
      const response = await fetch(params.url, {
        method: params.method,
        headers: params.headers,
        ...(params.body !== undefined ? { body: params.body } : {}),
        signal: controller.signal,
        redirect: 'manual',
      });
      const latencyMs = Math.max(0, Date.now() - startMs);
      const contentType = response.headers.get('content-type') ?? undefined;
      const wwwAuthRaw = response.headers.get('www-authenticate') ?? undefined;
      const wwwAuthenticate = wwwAuthRaw
        ? redactSensitiveText(wwwAuthRaw.trim().split(/\s+/)[0] ?? 'Unknown', params.secretValues)
            .value
        : undefined;

      let bodyText: string | undefined;
      let parsedJson: unknown;
      if (params.method !== 'HEAD') {
        try {
          const bounded = await readBoundedResponseText(response, params.maxResponseBytes);
          bodyText = bounded.text;
          if (
            bodyText &&
            !bounded.truncated &&
            ((contentType ?? '').toLowerCase().includes('json') ||
              bodyText.trim().startsWith('{') ||
              bodyText.trim().startsWith('['))
          ) {
            parsedJson = JSON.parse(bodyText) as unknown;
          }
        } catch {
          parsedJson = undefined;
        }
      }

      return {
        ok: true,
        status: response.status,
        latencyMs,
        ...(contentType ? { contentType } : {}),
        ...(bodyText !== undefined ? { bodyText } : {}),
        ...(parsedJson !== undefined ? { parsedJson } : {}),
        ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        networkError: redactSensitiveText(msg, params.secretValues).value,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function saveApiVerificationReport(params: {
  workspaceRoot: string;
  report: ApiVerificationReport;
  knownSecrets?: readonly string[];
}): Promise<string> {
  const validated = ApiVerificationReportSchema.parse(params.report);
  const serialized = JSON.stringify(validated);
  const leaked = detectUnredactedSecrets(serialized, params.knownSecrets ?? []);
  if (leaked.length > 0) {
    throw new ValidationError(
      `Refused to persist API verification report containing unredacted secrets (${leaked.join(', ')})`,
      { leaked },
    );
  }

  const root = resolve(params.workspaceRoot);
  const verificationDir = ensureSafeSubpath(
    root,
    'artifacts',
    validated.applicationId,
    'verification',
  );
  await mkdir(verificationDir, { recursive: true });
  const filePath = ensureSafeSubpath(verificationDir, 'api-verification-report.json');
  await atomicWriteJson(filePath, validated);
  return filePath;
}
