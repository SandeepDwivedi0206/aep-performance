import { createHash } from 'node:crypto';
import {
  detectUnredactedSecrets,
  redactHeaders,
  redactSensitiveText,
  redactUrl,
  validateTargetUrlSafety,
  type DnsResolverFn,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApiEndpointSchema,
  BrowserExplorationTraceSchema,
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  ExplorationBoundarySchema,
  HttpMethodSchema,
  PolicyViolationError,
  SanitizedAuthObservationSchema,
  ValidationError,
  type ApiEndpoint,
  type ApiParameter,
  type BrowserComponent,
  type BrowserExplorationTrace,
  type BrowserInteraction,
  type BrowserNetworkCall,
  type BrowserPage,
  type ExplorationBoundary,
  type HttpMethod,
  type SanitizedAuthObservation,
  type SecretReference,
  type SetCookieObservationMetadata,
  type TokenFieldPathObservation,
} from '@ape/shared';
import { classifyEndpointRisk } from './api-verification.js';
import { readBoundedResponseText } from './http-safety.js';
import {
  discoverFromOpenApiDocument,
  makeEndpointId,
  normalizeEndpointPath,
} from './openapi-discovery.js';

export interface LiveHttpExplorationRequest {
  readonly applicationId: string;
  readonly environment: string;
  readonly baseUrl: string;
  readonly allowedDomains?: readonly string[];
  readonly boundary?: Partial<ExplorationBoundary>;
  readonly approvedBy?: string;
  /** Optional authorized headers for authenticated read-only exploration (never persisted) */
  readonly authHeaders?: Readonly<Record<string, string>>;
  /** Optional async callback resolving auth headers via LocalSecretProvider */
  readonly resolveAuthHeaders?: () => Promise<Record<string, string>>;
  /** Optional bounded refresh callback invoked when an authenticated request returns 401 */
  readonly onAuthUnauthorized?: () => Promise<Record<string, string> | undefined>;
  readonly secretRefs?: readonly SecretReference[];
  readonly knownSecrets?: readonly string[];
  /** Optional explicit seed paths (e.g. /openapi.json, /api/health) */
  readonly seedPaths?: readonly string[];
  /** Optional override for bounded response size cap (clamped to PolicyEngine maxResponseBytes) */
  readonly maxResponseBytes?: number;
  /** Optional injectable DNS resolver for deterministic SSRF/DNS-rebinding verification */
  readonly dnsResolver?: DnsResolverFn;
}

export interface LiveExplorationCoverageSummary {
  readonly pagesVisited: number;
  readonly maxDepthReached: number;
  readonly requestsSent: number;
  readonly linksDiscovered: number;
  readonly formsDiscovered: number;
  readonly apisDiscovered: number;
  readonly blockedCount: number;
  readonly truncatedByBoundary: boolean;
  readonly readOnlyEnforced: boolean;
  readonly boundary: ExplorationBoundary;
}

export interface LiveHttpExplorationResult {
  readonly trace: BrowserExplorationTrace;
  readonly endpoints: ApiEndpoint[];
  readonly authObservations: SanitizedAuthObservation[];
  readonly inferredSchemas: Record<string, Record<string, string>>;
  readonly coverage: LiveExplorationCoverageSummary;
  readonly redactedCount: number;
}

interface ParsedFormInfo {
  readonly id?: string;
  readonly action: string;
  readonly method: HttpMethod;
  readonly fields: Array<{ name: string; type: string; required: boolean }>;
}

const CORRELATION_KEY_PATTERN =
  /^(?:id|uuid|_id|.*Id|.*_id|csrf.*|xsrf.*|.*token|cursor|nextCursor|pageToken|sessionId|orderId|itemId)$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function isPathAllowedByBoundary(pathname: string, boundary: ExplorationBoundary): boolean {
  if (boundary.includePathPrefixes.length > 0) {
    const matchedInclude = boundary.includePathPrefixes.some((prefix) =>
      pathname.startsWith(prefix),
    );
    if (!matchedInclude) {
      return false;
    }
  }
  if (boundary.excludePathPrefixes.length > 0) {
    const matchedExclude = boundary.excludePathPrefixes.some((prefix) =>
      pathname.startsWith(prefix),
    );
    if (matchedExclude) {
      return false;
    }
  }
  return true;
}

function extractTitleFromHtml(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match?.[1] ? match[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

function extractLinksFromHtml(html: string): Array<{ href: string; label: string }> {
  const links: Array<{ href: string; label: string }> = [];
  const regex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const href = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    const label = (match[4] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (
      href &&
      !href.startsWith('#') &&
      !href.startsWith('javascript:') &&
      !href.startsWith('mailto:')
    ) {
      links.push({ href, label: label || href });
    }
  }
  return links;
}

function extractAttribute(tag: string, attrName: string): string | undefined {
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = regex.exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

function extractFormsFromHtml(html: string, currentPath: string): ParsedFormInfo[] {
  const forms: ParsedFormInfo[] = [];
  const formRegex = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formRegex.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const id = extractAttribute(attrs, 'id');
    const action = (extractAttribute(attrs, 'action') ?? currentPath).trim() || currentPath;
    const rawMethod = (extractAttribute(attrs, 'method') ?? 'GET').trim().toUpperCase();
    const parsedMethod = HttpMethodSchema.safeParse(rawMethod);
    const method: HttpMethod = parsedMethod.success ? parsedMethod.data : 'POST';

    const fields: Array<{ name: string; type: string; required: boolean }> = [];
    const fieldRegex = /<(?:input|select|textarea)\b([^>]*)>/gi;
    let fMatch: RegExpExecArray | null;
    while ((fMatch = fieldRegex.exec(inner)) !== null) {
      const fAttrs = fMatch[1] ?? '';
      const name = extractAttribute(fAttrs, 'name');
      if (name) {
        const type = (extractAttribute(fAttrs, 'type') ?? 'text').toLowerCase();
        const required = /\brequired\b/i.test(fAttrs);
        fields.push({ name, type, required });
      }
    }

    forms.push({
      ...(id ? { id } : {}),
      action,
      method,
      fields,
    });
  }
  return forms;
}

function extractApiReferencesFromText(
  content: string,
): Array<{ method: HttpMethod; path: string }> {
  const refs = new Map<string, { method: HttpMethod; path: string }>();

  // 1. fetch('/api/...') or fetch("/api/...", { method: 'POST' })
  const fetchRegex = /\bfetch\s*\(\s*['"`]([^'"`\s]+)['"`](?:\s*,\s*\{([\s\S]{0,200}?)\})?/gi;
  let match: RegExpExecArray | null;
  while ((match = fetchRegex.exec(content)) !== null) {
    const rawPath = match[1];
    const opts = match[2] ?? '';
    if (!rawPath || rawPath.startsWith('data:')) {
      continue;
    }
    const methodMatch = /\bmethod\s*:\s*['"`]([A-Za-z]+)['"`]/i.exec(opts);
    const parsedMethod = HttpMethodSchema.safeParse((methodMatch?.[1] ?? 'GET').toUpperCase());
    const method: HttpMethod = parsedMethod.success ? parsedMethod.data : 'GET';
    refs.set(`${method}:${rawPath}`, { method, path: rawPath });
  }

  // 2. axios.get('/api/...'), axios.post('/api/...'), etc.
  const axiosRegex =
    /\baxios\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`\s]+)['"`]/gi;
  while ((match = axiosRegex.exec(content)) !== null) {
    const rawMethod = (match[1] ?? 'GET').toUpperCase();
    const rawPath = match[2];
    const parsedMethod = HttpMethodSchema.safeParse(rawMethod);
    if (rawPath && parsedMethod.success) {
      refs.set(`${parsedMethod.data}:${rawPath}`, { method: parsedMethod.data, path: rawPath });
    }
  }

  // 3. Explicit /api/... or OpenAPI/Swagger paths inside scripts or HTML attributes
  const apiPathRegex =
    /['"`](\/(?:api\/[A-Za-z0-9._~:/{}-]+|openapi\.json|swagger\.json|v\d+\/api-docs))['"`]/gi;
  while ((match = apiPathRegex.exec(content)) !== null) {
    const rawPath = match[1];
    if (rawPath) {
      const key = `GET:${rawPath}`;
      if (!refs.has(key)) {
        refs.set(key, { method: 'GET', path: rawPath });
      }
    }
  }

  return Array.from(refs.values());
}

function parseSetCookieMetadata(rawValues: readonly string[]): SetCookieObservationMetadata[] {
  const out: SetCookieObservationMetadata[] = [];
  for (const raw of rawValues) {
    const parts = raw.split(';').map((p) => p.trim());
    const first = parts[0] ?? '';
    const eqIdx = first.indexOf('=');
    const name = (eqIdx >= 0 ? first.slice(0, eqIdx) : first).trim();
    if (!name) {
      continue;
    }
    let httpOnly = false;
    let secure = false;
    let sameSite: string | undefined;
    let path: string | undefined;
    let domain: string | undefined;

    for (const attr of parts.slice(1)) {
      const lower = attr.toLowerCase();
      if (lower === 'httponly') {
        httpOnly = true;
      } else if (lower === 'secure') {
        secure = true;
      } else if (lower.startsWith('samesite=')) {
        sameSite = attr.slice('samesite='.length).trim();
      } else if (lower.startsWith('path=')) {
        path = attr.slice('path='.length).trim();
      } else if (lower.startsWith('domain=')) {
        domain = attr.slice('domain='.length).trim();
      }
    }

    out.push({
      name,
      httpOnly,
      secure,
      ...(sameSite ? { sameSite } : {}),
      ...(path ? { path } : {}),
      ...(domain ? { domain } : {}),
    });
  }
  return out;
}

function inferJsonSchemaShape(
  value: unknown,
  prefix = '',
  depth = 0,
  out: Record<string, string> = {},
): Record<string, string> {
  if (depth > 3 || Object.keys(out).length >= 40) {
    return out;
  }
  if (Array.isArray(value)) {
    const key = prefix || '$';
    out[key] = 'array';
    if (value.length > 0) {
      inferJsonSchemaShape(value[0], `${prefix}[]`, depth + 1, out);
    }
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const fieldPath = prefix ? `${prefix}.${k}` : k;
      if (v === null) {
        out[fieldPath] = 'null';
      } else if (Array.isArray(v)) {
        out[fieldPath] = 'array';
        if (v.length > 0) {
          inferJsonSchemaShape(v[0], `${fieldPath}[]`, depth + 1, out);
        }
      } else if (typeof v === 'object') {
        out[fieldPath] = 'object';
        inferJsonSchemaShape(v, fieldPath, depth + 1, out);
      } else {
        out[fieldPath] = typeof v;
      }
    }
    return out;
  }
  out[prefix || '$'] = value === null ? 'null' : typeof value;
  return out;
}

function extractCorrelationAndTokenFields(
  value: unknown,
  prefix = '',
  depth = 0,
): {
  correlationDeps: string[];
  tokenFieldPaths: TokenFieldPathObservation[];
} {
  const correlationDeps = new Set<string>();
  const tokenFieldPaths: TokenFieldPathObservation[] = [];

  const walk = (node: unknown, path: string, level: number): void => {
    if (level > 3 || node === null || node === undefined) {
      return;
    }
    if (Array.isArray(node)) {
      if (node.length > 0) {
        walk(node[0], `${path}[]`, level + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = path ? `${path}.${k}` : k;
        if (CORRELATION_KEY_PATTERN.test(k)) {
          correlationDeps.add(k);
        }
        if (
          /(?:access_?token|refresh_?token|id_?token|csrf_?token|xsrf_?token|session_?token|jwt)/i.test(
            k,
          )
        ) {
          const looksLikeJwt =
            typeof v === 'string' &&
            /^eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}$/.test(v);
          tokenFieldPaths.push({
            path: nextPath,
            fieldName: k,
            looksLikeJwt,
          });
        }
        if (typeof v === 'object' && v !== null) {
          walk(v, nextPath, level + 1);
        }
      }
    }
  };

  walk(value, prefix, depth);
  return {
    correlationDeps: Array.from(correlationDeps),
    tokenFieldPaths,
  };
}

function getSetCookieHeaders(headers: Headers): string[] {
  const candidate = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof candidate.getSetCookie === 'function') {
    return candidate.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

/**
 * Bounded, policy-guarded, read-only-by-default autonomous HTTP application explorer.
 * Uses Node's native `fetch` so APE can autonomously explore live local or staging
 * HTTP web applications & APIs even when neither `ego-browser` nor `playwright` is installed.
 */
export class LiveHttpExplorer {
  private readonly policyEngine: PolicyEngine;
  private readonly secretProvider?: LocalSecretProvider;

  public constructor(policyEngine: PolicyEngine, secretProvider?: LocalSecretProvider) {
    this.policyEngine = policyEngine;
    if (secretProvider) {
      this.secretProvider = secretProvider;
    }
  }

  public async explore(request: LiveHttpExplorationRequest): Promise<LiveHttpExplorationResult> {
    const boundary = ExplorationBoundarySchema.parse(request.boundary ?? {});
    const readOnlyEnforced = boundary.readOnly;

    if (!readOnlyEnforced && !request.approvedBy) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        message:
          'Non-read-only HTTP exploration requires explicit approval (--approved-by). Read-only exploration is enforced by default.',
        requiresApproval: true,
      });
    }

    const baseUrlObj = new URL(request.baseUrl);
    const baseOrigin = baseUrlObj.origin;
    const policyConfig = this.policyEngine.getConfig();
    const policyAllowedDomains = [...policyConfig.allowedDomains];
    const maxResponseBytes = Math.min(
      request.maxResponseBytes ?? policyConfig.maxResponseBytes,
      policyConfig.maxResponseBytes,
    );

    // Enforce PolicyEngine + live DNS validation on entry URL immediately — NEVER self-authorize baseUrl!
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: request.baseUrl,
      method: 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
    });

    const knownSecrets: string[] = [...(request.knownSecrets ?? [])];
    if (this.secretProvider && request.secretRefs && request.secretRefs.length > 0) {
      const resolved = await this.secretProvider.collectActiveSecretValues(request.secretRefs);
      knownSecrets.push(...resolved);
    }

    let authHeaders: Record<string, string> = {
      ...(request.authHeaders ?? {}),
      ...(request.resolveAuthHeaders ? await request.resolveAuthHeaders() : {}),
    };
    const recordAuthSecrets = (hdrs: Record<string, string>): void => {
      for (const val of Object.values(hdrs)) {
        if (val.length >= 6) {
          knownSecrets.push(val);
          const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
          if (bearerMatch?.[1]) {
            knownSecrets.push(bearerMatch[1]);
          }
        }
      }
    };
    recordAuthSecrets(authHeaders);
    let hasAuthHeaders = Object.keys(authHeaders).length > 0;

    if (hasAuthHeaders) {
      this.policyEngine.assertAuthOriginAllowed({
        url: request.baseUrl,
        appBaseUrl: baseOrigin,
        isTokenBearingRequest: true,
      });
    }

    const startedAt = new Date().toISOString();
    const traceId = `htrace-${createHash('sha256')
      .update(`${request.applicationId}:${request.baseUrl}:${startedAt}`)
      .digest('hex')
      .slice(0, 10)}`;
    const evidenceId = `ev-${traceId}`;

    const pages: BrowserPage[] = [];
    const interactions: BrowserInteraction[] = [];
    const networkCalls: BrowserNetworkCall[] = [];
    const blockedUrls: { url: string; reason: string }[] = [];
    const authObservations: SanitizedAuthObservation[] = [];
    const discoveredEndpointMap = new Map<string, ApiEndpoint>();
    const inferredSchemas: Record<string, Record<string, string>> = {};

    const pageQueue: Array<{ url: string; depth: number }> = [{ url: request.baseUrl, depth: 0 }];
    const visitedPages = new Set<string>();
    const apiProbeQueue: Array<{ url: string; initiatorPageUrl: string }> = [];
    const probedApis = new Set<string>();

    for (const seed of request.seedPaths ?? []) {
      try {
        const seedUrl = new URL(seed, baseOrigin).toString();
        apiProbeQueue.push({ url: seedUrl, initiatorPageUrl: request.baseUrl });
      } catch {
        // ignore invalid seed path
      }
    }

    let requestsSent = 0;
    let maxDepthReached = 0;
    let linksDiscovered = 0;
    let formsDiscovered = 0;
    let totalRedacted = 0;
    let truncatedByBoundary = false;
    let callSeq = 0;
    let interSeq = 0;
    let lastRequestTimestampMs = 0;
    const minIntervalMs =
      boundary.requestRateLimitRps > 0 ? Math.ceil(1000 / boundary.requestRateLimitRps) : 0;

    const recordDiscoveredEndpoint = (params: {
      method: HttpMethod;
      rawPath: string;
      status?: number;
      contentType?: string;
      parameters?: ApiParameter[];
      requiresAuth?: boolean;
      correlationDependencies?: string[];
      summary: string;
    }): void => {
      const normalizedPath = normalizeEndpointPath(params.rawPath);
      const key = `${params.method}:${normalizedPath}`;
      const existing = discoveredEndpointMap.get(key);
      const riskClass = classifyEndpointRisk({
        method: params.method,
        normalizedPath,
        path: params.rawPath,
      });

      const mergedStatuses = new Set<number>(existing?.responseStatuses ?? []);
      if (params.status !== undefined && params.status >= 100 && params.status <= 599) {
        mergedStatuses.add(params.status);
      }

      const mergedContentTypes = new Set<string>(existing?.responseContentTypes ?? []);
      if (params.contentType) {
        mergedContentTypes.add(params.contentType);
      }

      const mergedCorrDeps = new Set<string>([
        ...(existing?.correlationDependencies ?? []),
        ...(params.correlationDependencies ?? []),
      ]);

      const paramMap = new Map<string, ApiParameter>(
        (existing?.parameters ?? []).map((p) => [`${p.in}:${p.name}`, p]),
      );
      for (const p of params.parameters ?? []) {
        const pk = `${p.in}:${p.name}`;
        if (!paramMap.has(pk)) {
          paramMap.set(pk, p);
        }
      }

      discoveredEndpointMap.set(
        key,
        ApiEndpointSchema.parse({
          id: makeEndpointId(params.method, normalizedPath),
          method: params.method,
          path: existing?.path ?? params.rawPath,
          normalizedPath,
          summary: existing?.summary || params.summary,
          parameters: Array.from(paramMap.values()),
          responseStatuses: Array.from(mergedStatuses).sort((a, b) => a - b),
          responseContentTypes: Array.from(mergedContentTypes),
          ...(params.contentType || existing?.contentType
            ? { contentType: params.contentType ?? existing?.contentType }
            : {}),
          requiresAuth: Boolean(existing?.requiresAuth || params.requiresAuth),
          isStateChanging:
            params.method === 'POST' ||
            params.method === 'PUT' ||
            params.method === 'PATCH' ||
            params.method === 'DELETE',
          sources: ['browser'],
          evidenceIds: [evidenceId],
          confidence: 0.85,
          verificationStatus: 'discovered',
          riskClass,
          ...(mergedCorrDeps.size > 0
            ? { correlationDependencies: Array.from(mergedCorrDeps) }
            : {}),
        }),
      );
    };

    const performSafeGet = async (
      rawUrl: string,
      initiatorPageUrl: string,
    ): Promise<{
      call?: BrowserNetworkCall;
      status?: number;
      contentType?: string;
      bodyText?: string;
      parsedJson?: unknown;
      redirectLocation?: string;
    } | null> => {
      if (requestsSent >= boundary.maxRequests) {
        truncatedByBoundary = true;
        return null;
      }

      const safety = validateTargetUrlSafety(
        rawUrl,
        policyAllowedDomains,
        policyConfig.allowedPorts,
      );
      if (!safety.allowed) {
        blockedUrls.push({
          url: redactUrl(rawUrl).value,
          reason: safety.reason ?? 'Blocked by PolicyEngine SSRF/domain policy',
        });
        return null;
      }

      const parsedUrl = new URL(rawUrl);
      if (!isPathAllowedByBoundary(parsedUrl.pathname, boundary)) {
        blockedUrls.push({
          url: redactUrl(rawUrl).value,
          reason: `Path "${parsedUrl.pathname}" excluded by ExplorationBoundary`,
        });
        return null;
      }

      try {
        await this.policyEngine.assertNetworkRequestAllowedAsync({
          url: rawUrl,
          method: 'GET',
          ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
          ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
        });
      } catch (err) {
        blockedUrls.push({
          url: redactUrl(rawUrl).value,
          reason: err instanceof Error ? err.message : 'Policy denied',
        });
        return null;
      }

      if (minIntervalMs > 0 && lastRequestTimestampMs > 0) {
        const elapsed = Date.now() - lastRequestTimestampMs;
        if (elapsed < minIntervalMs) {
          await sleep(minIntervalMs - elapsed);
        }
      }

      const reqHeaders: Record<string, string> = {
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'user-agent': 'APE-LiveHttpExplorer/1.0 (read-only)',
      };
      if (hasAuthHeaders) {
        try {
          this.policyEngine.assertAuthOriginAllowed({
            url: rawUrl,
            appBaseUrl: baseOrigin,
            isTokenBearingRequest: true,
          });
          Object.assign(reqHeaders, authHeaders);
        } catch {
          // Do not propagate auth headers cross-origin
        }
      }

      requestsSent += 1;
      lastRequestTimestampMs = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), boundary.timeoutMs);
      const startMs = Date.now();

      try {
        let response = await fetch(rawUrl, {
          method: 'GET',
          headers: reqHeaders,
          signal: controller.signal,
          redirect: 'manual',
        });

        // Bounded single 401 refresh retry when auth refresh callback is configured
        if (response.status === 401 && request.onAuthUnauthorized) {
          const refreshed = await request.onAuthUnauthorized();
          if (refreshed && Object.keys(refreshed).length > 0) {
            authHeaders = { ...authHeaders, ...refreshed };
            hasAuthHeaders = true;
            recordAuthSecrets(authHeaders);
            try {
              this.policyEngine.assertAuthOriginAllowed({
                url: rawUrl,
                appBaseUrl: baseOrigin,
                isTokenBearingRequest: true,
              });
              Object.assign(reqHeaders, authHeaders);
              response = await fetch(rawUrl, {
                method: 'GET',
                headers: reqHeaders,
                signal: controller.signal,
                redirect: 'manual',
              });
            } catch {
              // Keep initial 401 response if origin check fails
            }
          }
        }

        const durationMs = Math.max(0, Date.now() - startMs);
        const status = response.status;

        const rawResHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          rawResHeaders[key.toLowerCase()] = value;
        });
        const setCookies = getSetCookieHeaders(response.headers);
        const setCookieMetadata = parseSetCookieMetadata(setCookies);
        const wwwAuthRaw = response.headers.get('www-authenticate') ?? undefined;
        const redirectLocation = response.headers.get('location') ?? undefined;
        const contentType = response.headers.get('content-type') ?? undefined;

        let bodyText = '';
        try {
          const bounded = await readBoundedResponseText(response, maxResponseBytes);
          bodyText = bounded.text;
        } catch {
          bodyText = '';
        }

        let parsedJson: unknown;
        const isJson =
          (contentType ?? '').toLowerCase().includes('json') ||
          bodyText.trim().startsWith('{') ||
          bodyText.trim().startsWith('[');
        if (isJson && bodyText.trim().length > 0) {
          try {
            parsedJson = JSON.parse(bodyText) as unknown;
          } catch {
            parsedJson = undefined;
          }
        }

        const rUrl = redactUrl(rawUrl);
        const rReqH = redactHeaders(reqHeaders);
        const rResH = redactHeaders(rawResHeaders);
        const rBody = bodyText
          ? redactSensitiveText(bodyText.slice(0, 600), knownSecrets)
          : undefined;
        const redactedFields = [
          ...rUrl.redactedFields,
          ...rReqH.redactedFields,
          ...rResH.redactedFields,
          ...(rBody?.redactedFields ?? []),
        ];
        totalRedacted +=
          rUrl.redactedCount +
          rReqH.redactedCount +
          rResH.redactedCount +
          (rBody?.redactedCount ?? 0);

        callSeq += 1;
        const callId = `hnet-${callSeq}`;
        const normalizedPath = normalizeEndpointPath(parsedUrl.pathname);

        const call: BrowserNetworkCall = {
          id: callId,
          method: 'GET',
          url: rUrl.value,
          normalizedPath,
          status,
          durationMs,
          requestHeaders: rReqH.value,
          responseHeaders: rResH.value,
          ...(rBody ? { responseBodyPreview: rBody.value.slice(0, 400) } : {}),
          ...(contentType ? { contentType } : {}),
          initiatorPageUrl: redactUrl(initiatorPageUrl).value,
          redactedFields,
          timestamp: new Date().toISOString(),
        };
        networkCalls.push(call);

        // Record sanitized auth observation when auth signals are present
        const tokenExtraction =
          parsedJson !== undefined
            ? extractCorrelationAndTokenFields(parsedJson)
            : { correlationDeps: [], tokenFieldPaths: [] };

        let redirectTargetOrigin: string | undefined;
        if (redirectLocation && status >= 300 && status < 400) {
          try {
            redirectTargetOrigin = new URL(redirectLocation, rawUrl).origin;
          } catch {
            redirectTargetOrigin = undefined;
          }
        }

        if (
          status === 401 ||
          status === 403 ||
          wwwAuthRaw ||
          setCookieMetadata.length > 0 ||
          tokenExtraction.tokenFieldPaths.length > 0 ||
          redirectTargetOrigin
        ) {
          authObservations.push(
            SanitizedAuthObservationSchema.parse({
              method: 'GET',
              redactedUrl: rUrl.value,
              origin: parsedUrl.origin,
              normalizedPath,
              status,
              ...(wwwAuthRaw
                ? {
                    wwwAuthenticate: redactSensitiveText(
                      wwwAuthRaw.trim().split(/\s+/)[0] ?? 'Unknown',
                      knownSecrets,
                    ).value,
                  }
                : {}),
              requestHeaderNames: Object.keys(reqHeaders).map((k) => k.toLowerCase()),
              responseHeaderNames: Object.keys(rawResHeaders),
              setCookieMetadata,
              tokenFieldPaths: tokenExtraction.tokenFieldPaths,
              ...(redirectTargetOrigin ? { redirectTargetOrigin } : {}),
              timestamp: call.timestamp,
              source: 'http_probe',
            }),
          );
        }

        return {
          call,
          status,
          ...(contentType ? { contentType } : {}),
          bodyText,
          ...(parsedJson !== undefined ? { parsedJson } : {}),
          ...(redirectLocation ? { redirectLocation } : {}),
        };
      } catch (err) {
        blockedUrls.push({
          url: redactUrl(rawUrl).value,
          reason: `HTTP request failed: ${redactSensitiveText(err instanceof Error ? err.message : String(err), knownSecrets).value}`,
        });
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    // 1. Breadth-first HTML page exploration within ExplorationBoundary
    while (pageQueue.length > 0) {
      if (pages.length >= boundary.maxPages || requestsSent >= boundary.maxRequests) {
        truncatedByBoundary = true;
        break;
      }
      const next = pageQueue.shift();
      if (!next || visitedPages.has(next.url)) {
        continue;
      }
      if (next.depth > boundary.maxDepth) {
        truncatedByBoundary = true;
        continue;
      }

      visitedPages.add(next.url);
      maxDepthReached = Math.max(maxDepthReached, next.depth);

      const outcome = await performSafeGet(next.url, next.url);
      if (!outcome || !outcome.call) {
        continue;
      }

      const pageUrlObj = new URL(next.url);
      const pageCallIds: string[] = [outcome.call.id];
      const components: BrowserComponent[] = [];
      const outboundLinks: string[] = [];
      const ct = (outcome.contentType ?? '').toLowerCase();
      const bodyText = outcome.bodyText ?? '';

      // Follow safe authorized redirects within depth bounds, revalidating URL, port, and DNS IP
      if (
        outcome.redirectLocation &&
        outcome.status !== undefined &&
        outcome.status >= 300 &&
        outcome.status < 400
      ) {
        try {
          const redirected = new URL(outcome.redirectLocation, next.url).toString();
          await this.policyEngine.assertNetworkRequestAllowedAsync({
            url: redirected,
            method: 'GET',
            ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
            ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
          });
          if (!visitedPages.has(redirected) && next.depth + 1 <= boundary.maxDepth) {
            pageQueue.push({ url: redirected, depth: next.depth + 1 });
          }
        } catch (err) {
          blockedUrls.push({
            url: redactUrl(outcome.redirectLocation).value,
            reason: `Redirect blocked by policy: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      // If entry or crawled page returns JSON directly, record it as a discovered API endpoint
      if (outcome.parsedJson !== undefined) {
        const schema = inferJsonSchemaShape(outcome.parsedJson);
        const corr = extractCorrelationAndTokenFields(outcome.parsedJson);
        inferredSchemas[`GET ${outcome.call.normalizedPath}`] = schema;
        recordDiscoveredEndpoint({
          method: 'GET',
          rawPath: pageUrlObj.pathname,
          ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          ...(outcome.contentType ? { contentType: outcome.contentType } : {}),
          requiresAuth: outcome.status === 401 || outcome.status === 403,
          correlationDependencies: corr.correlationDeps,
          summary: 'Discovered JSON endpoint via LiveHttpExplorer',
        });
      }

      if (ct.includes('html') || /<html|<body|<a\b|<form\b/i.test(bodyText)) {
        const title = extractTitleFromHtml(bodyText);
        const links = extractLinksFromHtml(bodyText);
        const forms = extractFormsFromHtml(bodyText, pageUrlObj.pathname);
        const apiRefs = extractApiReferencesFromText(bodyText);

        let compSeq = 0;
        for (const link of links) {
          linksDiscovered += 1;
          try {
            const resolved = new URL(link.href, next.url);
            if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
              continue;
            }
            const resolvedStr = resolved.toString();
            const safeCheck = validateTargetUrlSafety(resolvedStr, policyAllowedDomains);
            if (!safeCheck.allowed) {
              blockedUrls.push({
                url: redactUrl(resolvedStr).value,
                reason: safeCheck.reason ?? 'Outbound link outside allowedDomains',
              });
              continue;
            }
            outboundLinks.push(resolved.pathname);
            if (components.length < 30) {
              compSeq += 1;
              components.push({
                id: `hcmp-${pages.length + 1}-${compSeq}`,
                kind: 'link',
                label: link.label.slice(0, 80),
                selector: `a[href="${link.href.replace(/"/g, '')}"]`,
                targetHref: link.href,
                triggersMutation: false,
              });
            }
            if (
              !visitedPages.has(resolvedStr) &&
              next.depth + 1 <= boundary.maxDepth &&
              isPathAllowedByBoundary(resolved.pathname, boundary)
            ) {
              pageQueue.push({ url: resolvedStr, depth: next.depth + 1 });
            }
          } catch {
            // ignore invalid href
          }
        }

        // Record discovered forms & inputs — NEVER auto-submit mutating forms in read-only mode
        for (const form of forms) {
          formsDiscovered += 1;
          compSeq += 1;
          const isMutating = form.method !== 'GET' && form.method !== 'HEAD';
          const selector = form.id
            ? `form#${form.id}`
            : `form[action="${form.action.replace(/"/g, '')}"]`;
          components.push({
            id: `hcmp-${pages.length + 1}-${compSeq}`,
            kind: 'form',
            label: (form.id ?? `${form.method} ${form.action}`).slice(0, 80),
            selector,
            targetHref: form.action,
            triggersMutation: isMutating,
          });

          const formParams: ApiParameter[] = [];
          const formCorrDeps: string[] = [];
          for (const field of form.fields) {
            if (components.length < 50) {
              compSeq += 1;
              components.push({
                id: `hcmp-${pages.length + 1}-${compSeq}`,
                kind: 'input',
                label: `${field.name} (${field.type})`.slice(0, 80),
                selector: `[name="${field.name.replace(/"/g, '')}"]`,
                triggersMutation: false,
              });
            }
            formParams.push({
              name: field.name,
              in: isMutating ? 'body' : 'query',
              required: field.required,
              schemaType: field.type === 'number' ? 'number' : 'string',
            });
            if (CORRELATION_KEY_PATTERN.test(field.name)) {
              formCorrDeps.push(field.name);
            }
          }

          if (isMutating && readOnlyEnforced) {
            interSeq += 1;
            interactions.push({
              id: `hint-${interSeq}`,
              pageUrl: redactUrl(next.url).value,
              action: 'submit_skipped_readonly',
              targetSelector: selector,
              triggeredRequestIds: [],
              blockedByPolicy: true,
              timestamp: new Date().toISOString(),
            });
          }

          // Register the form's target endpoint as discovered (NEVER executed!)
          try {
            const actionUrl = new URL(form.action, next.url);
            if (validateTargetUrlSafety(actionUrl.toString(), policyAllowedDomains).allowed) {
              recordDiscoveredEndpoint({
                method: form.method,
                rawPath: actionUrl.pathname,
                parameters: formParams,
                correlationDependencies: formCorrDeps,
                summary: `Form action discovered on ${pageUrlObj.pathname} (not submitted in read-only mode)`,
              });
            }
          } catch {
            // ignore invalid form action
          }
        }

        // Record script / API references discovered inside HTML/inline scripts
        for (const ref of apiRefs) {
          try {
            const resolvedApi = new URL(ref.path, next.url);
            if (!validateTargetUrlSafety(resolvedApi.toString(), policyAllowedDomains).allowed) {
              continue;
            }
            recordDiscoveredEndpoint({
              method: ref.method,
              rawPath: resolvedApi.pathname,
              summary: `API reference discovered in ${pageUrlObj.pathname}`,
            });
            if (
              ref.method === 'GET' &&
              !probedApis.has(resolvedApi.toString()) &&
              isPathAllowedByBoundary(resolvedApi.pathname, boundary)
            ) {
              apiProbeQueue.push({
                url: resolvedApi.toString(),
                initiatorPageUrl: next.url,
              });
            }
          } catch {
            // ignore invalid API ref
          }
        }

        pages.push({
          id: `hpage-${pages.length + 1}`,
          url: redactUrl(next.url).value,
          path: pageUrlObj.pathname,
          title,
          components,
          outboundLinks: Array.from(new Set(outboundLinks)),
          networkCallIds: pageCallIds,
          visitedAt: new Date().toISOString(),
        });
      } else {
        pages.push({
          id: `hpage-${pages.length + 1}`,
          url: redactUrl(next.url).value,
          path: pageUrlObj.pathname,
          title: '',
          components,
          outboundLinks: [],
          networkCallIds: pageCallIds,
          visitedAt: new Date().toISOString(),
        });
      }
    }

    // 2. Safely probe discovered read-only GET API references within maxRequests
    while (apiProbeQueue.length > 0) {
      if (requestsSent >= boundary.maxRequests) {
        truncatedByBoundary = true;
        break;
      }
      const nextApi = apiProbeQueue.shift();
      if (!nextApi || probedApis.has(nextApi.url)) {
        continue;
      }
      probedApis.add(nextApi.url);

      const outcome = await performSafeGet(nextApi.url, nextApi.initiatorPageUrl);
      if (!outcome || !outcome.call) {
        continue;
      }

      const apiUrlObj = new URL(nextApi.url);
      // If it looks like an OpenAPI/Swagger document, ingest its endpoints as discovered!
      if (
        outcome.parsedJson &&
        typeof outcome.parsedJson === 'object' &&
        !Array.isArray(outcome.parsedJson) &&
        ('openapi' in (outcome.parsedJson as Record<string, unknown>) ||
          'swagger' in (outcome.parsedJson as Record<string, unknown>))
      ) {
        const oa = discoverFromOpenApiDocument(
          outcome.parsedJson as Record<string, unknown>,
          apiUrlObj.pathname,
        );
        for (const ep of oa.endpoints) {
          recordDiscoveredEndpoint({
            method: ep.method,
            rawPath: ep.path,
            parameters: ep.parameters,
            requiresAuth: ep.requiresAuth,
            summary: ep.summary || `Discovered from ${apiUrlObj.pathname}`,
          });
        }
        continue;
      }

      let correlationDeps: string[] = [];
      if (outcome.parsedJson !== undefined) {
        inferredSchemas[`GET ${outcome.call.normalizedPath}`] = inferJsonSchemaShape(
          outcome.parsedJson,
        );
        correlationDeps = extractCorrelationAndTokenFields(outcome.parsedJson).correlationDeps;
      }

      recordDiscoveredEndpoint({
        method: 'GET',
        rawPath: apiUrlObj.pathname,
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
        ...(outcome.contentType ? { contentType: outcome.contentType } : {}),
        requiresAuth: outcome.status === 401 || outcome.status === 403,
        correlationDependencies: correlationDeps,
        summary: 'Discovered API endpoint via LiveHttpExplorer safe GET probe',
      });
    }

    const completedAt = new Date().toISOString();
    const endpoints = Array.from(discoveredEndpointMap.values()).sort((a, b) =>
      `${a.normalizedPath}:${a.method}`.localeCompare(`${b.normalizedPath}:${b.method}`),
    );

    const trace = BrowserExplorationTraceSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      traceId,
      applicationId: request.applicationId,
      environment: request.environment,
      engine: 'deterministic-local',
      isDeterministicTestAdapter: false,
      readOnlyEnforced,
      startUrl: redactUrl(request.baseUrl).value,
      pages,
      interactions,
      networkCalls,
      blockedUrls,
      redactedCount: totalRedacted,
      evidence: [
        EvidenceReferenceSchema.parse({
          id: evidenceId,
          type: 'http_observation',
          source: 'live-http-explorer',
          summary: `LiveHttpExplorer visited ${pages.length} pages, sent ${requestsSent} safe GET requests, discovered ${formsDiscovered} forms and ${endpoints.length} endpoints (${blockedUrls.length} blocked, ${totalRedacted} redacted)`,
          capturedAt: completedAt,
        }),
      ],
      startedAt,
      completedAt,
    });

    const serializedTrace = JSON.stringify({ trace, endpoints, authObservations });
    const leaked = detectUnredactedSecrets(serializedTrace, knownSecrets);
    if (leaked.length > 0) {
      throw new ValidationError(
        `LiveHttpExplorer refused to return trace containing unredacted secrets (${leaked.join(', ')})`,
        { leaked },
      );
    }

    return {
      trace,
      endpoints,
      authObservations,
      inferredSchemas,
      coverage: {
        pagesVisited: pages.length,
        maxDepthReached,
        requestsSent,
        linksDiscovered,
        formsDiscovered,
        apisDiscovered: endpoints.length,
        blockedCount: blockedUrls.length,
        truncatedByBoundary,
        readOnlyEnforced,
        boundary,
      },
      redactedCount: totalRedacted,
    };
  }
}
