import { createHash } from 'node:crypto';
import {
  REDACTED_PLACEHOLDER,
  isSensitiveKey,
  redactHeaders,
  redactSensitiveText,
  redactUnknownValue,
  redactUrl,
  validateTargetUrlSafety,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApiEndpointSchema,
  EvidenceReferenceSchema,
  HttpMethodSchema,
  SanitizedAuthObservationSchema,
  type ApiEndpoint,
  type AuthStrategy,
  type EvidenceReference,
  type HttpMethod,
  type OAuthObservationSignals,
  type RequestResponseRelationship,
  type SanitizedAuthObservation,
  type SetCookieObservationMetadata,
  type TokenFieldPathObservation,
} from '@ape/shared';
import { makeEndpointId, normalizeEndpointPath } from './openapi-discovery.js';

export interface JwtStructuralMetadata {
  readonly alg?: string;
  readonly claimKeys: string[];
  readonly estimatedTtlSeconds?: number;
}

export interface RedactedHarTransaction {
  readonly id: string;
  readonly method: HttpMethod;
  readonly url: string;
  readonly path: string;
  readonly normalizedPath: string;
  readonly status: number;
  readonly durationMs: number;
  readonly requestHeaders: Record<string, string>;
  readonly responseHeaders: Record<string, string>;
  readonly requestBodyPreview?: string;
  readonly responseBodyPreview?: string;
  readonly queryParamNames: string[];
  readonly hadAuthHeader: boolean;
  readonly hadCookieHeader: boolean;
  readonly hadCsrfHeader: string | undefined;
  readonly setCookieNames: string[];
  readonly setCookieMetadata?: SetCookieObservationMetadata[];
  readonly responseJsonKeys: string[];
  readonly tokenFieldPaths?: TokenFieldPathObservation[];
  readonly wwwAuthenticateSchemes?: string[];
  readonly oauthSignals?: OAuthObservationSignals;
  readonly startedDateTime: string;
}

export interface HarIngestionResult {
  readonly transactions: RedactedHarTransaction[];
  readonly endpoints: ApiEndpoint[];
  readonly blockedUrls: { url: string; reason: string }[];
  readonly detectedAuthStrategies: AuthStrategy[];
  readonly csrfHeaderName?: string;
  readonly relationships: RequestResponseRelationship[];
  readonly redactedCount: number;
  readonly evidence: EvidenceReference[];
}

export interface HarIngestionOptions {
  readonly allowedDomains: readonly string[];
  readonly policyEngine?: PolicyEngine;
  readonly sourceRef?: string;
  readonly knownSecrets?: readonly string[];
}

const STATE_CHANGING_METHODS = new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);

function headerArrayToRecord(entries: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(entries)) {
    return out;
  }
  for (const item of entries) {
    if (item && typeof item === 'object') {
      const name = (item as Record<string, unknown>)['name'];
      const value = (item as Record<string, unknown>)['value'];
      if (typeof name === 'string' && typeof value === 'string') {
        out[name] = value;
      }
    }
  }
  return out;
}

/**
 * Parses a single raw `Set-Cookie` header value into structured metadata.
 * NEVER stores or returns the raw cookie value.
 */
export function parseSetCookieHeaderMetadata(
  rawHeaderValue: string,
): SetCookieObservationMetadata | null {
  const parts = rawHeaderValue
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const first = parts[0];
  if (!first) {
    return null;
  }
  const eqIdx = first.indexOf('=');
  const name = (eqIdx >= 0 ? first.slice(0, eqIdx) : first).trim();
  if (!name) {
    return null;
  }

  let httpOnly = false;
  let secure = false;
  let sameSite: string | undefined;
  let path: string | undefined;
  let domain: string | undefined;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    if (!attr) {
      continue;
    }
    const attrEq = attr.indexOf('=');
    const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';

    if (attrKey === 'httponly') {
      httpOnly = true;
    } else if (attrKey === 'secure') {
      secure = true;
    } else if (attrKey === 'samesite' && attrVal) {
      sameSite = attrVal;
    } else if (attrKey === 'path' && attrVal) {
      path = attrVal;
    } else if (attrKey === 'domain' && attrVal) {
      domain = attrVal;
    }
  }

  return {
    name,
    httpOnly,
    secure,
    ...(sameSite !== undefined ? { sameSite } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(domain !== undefined ? { domain } : {}),
  };
}

function extractSetCookieMetadataFromHeaders(entries: unknown): SetCookieObservationMetadata[] {
  const out: SetCookieObservationMetadata[] = [];
  const seen = new Map<string, SetCookieObservationMetadata>();
  if (!Array.isArray(entries)) {
    return out;
  }
  for (const item of entries) {
    if (item && typeof item === 'object') {
      const name = (item as Record<string, unknown>)['name'];
      const value = (item as Record<string, unknown>)['value'];
      if (
        typeof name === 'string' &&
        (name.toLowerCase() === 'set-cookie' || name.toLowerCase() === 'set-cookie2') &&
        typeof value === 'string'
      ) {
        const meta = parseSetCookieHeaderMetadata(value);
        if (meta) {
          seen.set(meta.name, meta);
        }
      }
    }
  }
  return Array.from(seen.values());
}

/**
 * Decodes JWT structural metadata strictly in-memory (header `alg`, payload claim key names,
 * and `exp - iat` TTL seconds). Immediately discards the raw token string and claim values.
 */
export function inspectJwtStructureInMemory(rawCandidate: string): JwtStructuralMetadata | null {
  const trimmed = rawCandidate.trim().replace(/^Bearer\s+/i, '');
  const segments = trimmed.split('.');
  if (segments.length !== 3) {
    return null;
  }
  const [headerSeg, payloadSeg, sigSeg] = segments;
  if (!headerSeg || !payloadSeg || !sigSeg || !headerSeg.startsWith('eyJ')) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(headerSeg) || !/^[A-Za-z0-9_-]+$/.test(payloadSeg)) {
    return null;
  }
  try {
    const headerJson = JSON.parse(Buffer.from(headerSeg, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const payloadJson = JSON.parse(Buffer.from(payloadSeg, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      !headerJson ||
      typeof headerJson !== 'object' ||
      !payloadJson ||
      typeof payloadJson !== 'object'
    ) {
      return null;
    }
    const alg = typeof headerJson['alg'] === 'string' ? headerJson['alg'] : undefined;
    const claimKeys = Object.keys(payloadJson).filter((k) => k.length > 0);
    const exp = typeof payloadJson['exp'] === 'number' ? payloadJson['exp'] : undefined;
    const iat = typeof payloadJson['iat'] === 'number' ? payloadJson['iat'] : undefined;
    let estimatedTtlSeconds: number | undefined;
    if (exp !== undefined && iat !== undefined && exp > iat) {
      estimatedTtlSeconds = Math.max(1, Math.round(exp - iat));
    } else if (exp !== undefined) {
      const remaining = Math.round(exp - Date.now() / 1000);
      if (remaining > 0) {
        estimatedTtlSeconds = remaining;
      }
    }
    return {
      ...(alg !== undefined ? { alg } : {}),
      claimKeys,
      ...(estimatedTtlSeconds !== undefined ? { estimatedTtlSeconds } : {}),
    };
  } catch {
    return null;
  }
}

const TOKEN_FIELD_NAME_REGEX =
  /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|bearer[_-]?token|csrf[_-]?token|xsrf[_-]?token|(?:session|auth|access|id)[_-]?jwt|token|jwt|api[_-]?key|expires[_-]?in)$/i;

const EXPIRY_FIELD_NAME_REGEX = /^(?:expires[_-]?in|ttl|ttl[_-]?seconds|token[_-]?ttl)$/i;

function findSiblingTtlSeconds(obj: Record<string, unknown>): number | undefined {
  for (const [k, v] of Object.entries(obj)) {
    if (EXPIRY_FIELD_NAME_REGEX.test(k)) {
      const num = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
      if (Number.isFinite(num) && num > 0) {
        return Math.round(num);
      }
    }
  }
  return undefined;
}

/**
 * Extracts nested JSON token field paths up to depth 5 without ever storing raw token values.
 */
export function extractNestedTokenFieldPaths(
  bodyText: string | undefined,
  maxDepth = 5,
): TokenFieldPathObservation[] {
  if (!bodyText) {
    return [];
  }
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return [];
  }

  const results: TokenFieldPathObservation[] = [];
  const seenPaths = new Set<string>();

  const walk = (node: unknown, currentPath: string, depth: number): void => {
    if (depth > maxDepth || node === null || node === undefined) {
      return;
    }
    if (Array.isArray(node)) {
      if (node.length > 0) {
        walk(node[0], `${currentPath}[0]`, depth + 1);
      }
      return;
    }
    if (typeof node !== 'object') {
      return;
    }
    const record = node as Record<string, unknown>;
    const siblingTtl = findSiblingTtlSeconds(record);

    for (const [key, value] of Object.entries(record)) {
      const fieldPath = `${currentPath}.${key}`;
      if (typeof value === 'string' && value.length > 0) {
        const jwtMeta = inspectJwtStructureInMemory(value);
        const matchesName = TOKEN_FIELD_NAME_REGEX.test(key);
        if ((matchesName || jwtMeta !== null) && !seenPaths.has(fieldPath)) {
          seenPaths.add(fieldPath);
          const ttl = jwtMeta?.estimatedTtlSeconds ?? siblingTtl;
          results.push({
            path: fieldPath,
            fieldName: key,
            looksLikeJwt: jwtMeta !== null,
            ...(ttl !== undefined ? { estimatedTtlSeconds: ttl } : {}),
          });
        }
      } else if (typeof value === 'number' && EXPIRY_FIELD_NAME_REGEX.test(key) && value > 0) {
        if (!seenPaths.has(fieldPath)) {
          seenPaths.add(fieldPath);
          results.push({
            path: fieldPath,
            fieldName: key,
            looksLikeJwt: false,
            estimatedTtlSeconds: Math.round(value),
          });
        }
      } else if (value !== null && typeof value === 'object') {
        walk(value, fieldPath, depth + 1);
      }
    }
  };

  walk(parsed, '$', 0);
  return results;
}

export function extractWwwAuthenticateSchemes(rawHeaders: Record<string, string>): string[] {
  const schemes: string[] = [];
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === 'www-authenticate' && v.trim().length > 0) {
      const parts = v.split(',');
      for (const part of parts) {
        const match = /^\s*([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(part);
        if (match?.[1] && !part.trim().includes('=')) {
          schemes.push(match[1]);
        } else if (
          match?.[1] &&
          /^\s*(?:Bearer|Basic|Digest|Negotiate|OAuth|HOBA|Mutual|AWS4-HMAC-SHA256)\b/i.test(part)
        ) {
          schemes.push(match[1]);
        }
      }
    }
  }
  return Array.from(new Set(schemes));
}

function parseFormOrQueryParams(rawText: string | undefined): URLSearchParams {
  const params = new URLSearchParams();
  if (!rawText) {
    return params;
  }
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          params.set(k, String(v));
        }
      }
      return params;
    } catch {
      // Fall through
    }
  }
  if (trimmed.includes('=')) {
    try {
      return new URLSearchParams(trimmed);
    } catch {
      return params;
    }
  }
  return params;
}

function extractOAuthSignalsFromExchange(params: {
  urlObj: URL;
  normalizedPath: string;
  rawReqBody?: string;
  tokenFieldPaths: readonly TokenFieldPathObservation[];
}): OAuthObservationSignals | undefined {
  const bodyParams = parseFormOrQueryParams(params.rawReqBody);
  const grantType =
    bodyParams.get('grant_type') ?? params.urlObj.searchParams.get('grant_type') ?? undefined;
  const hasPkce =
    params.urlObj.searchParams.has('code_challenge') ||
    bodyParams.has('code_challenge') ||
    bodyParams.has('code_verifier');
  const rawScope = bodyParams.get('scope') ?? params.urlObj.searchParams.get('scope') ?? undefined;
  const scopes = rawScope
    ? rawScope
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined;
  const hasRefreshToken =
    grantType === 'refresh_token' ||
    bodyParams.has('refresh_token') ||
    params.tokenFieldPaths.some((t) => /refresh[_-]?token/i.test(t.fieldName)) ||
    /\/refresh\b/i.test(params.normalizedPath);
  const hasIdToken =
    params.tokenFieldPaths.some((t) => /id[_-]?token/i.test(t.fieldName)) ||
    Boolean(scopes?.includes('openid'));

  const isOAuthPath = /\/(?:oauth|oauth2|authorize|token|refresh|oidc|well-known)\b/i.test(
    params.normalizedPath,
  );

  if (
    !grantType &&
    !hasPkce &&
    !hasRefreshToken &&
    !hasIdToken &&
    (!scopes || scopes.length === 0) &&
    !isOAuthPath
  ) {
    return undefined;
  }

  return {
    ...(grantType ? { grantType } : {}),
    ...(hasPkce ? { hasPkce: true } : {}),
    ...(hasRefreshToken ? { hasRefreshToken: true } : {}),
    ...(hasIdToken ? { hasIdToken: true } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
  };
}

function extractTopLevelJsonKeys(bodyText: string | undefined): string[] {
  if (!bodyText) {
    return [];
  }
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith('{')) {
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed as Record<string, unknown>);
    }
  } catch {
    // Non-JSON body
  }
  return [];
}

/**
 * Ingests a HAR 1.2 log with strict target-domain/SSRF filtering and automatic
 * redaction of all sensitive headers, cookies, query params, and payload bodies.
 */
export function ingestHarDocument(
  harDoc: Record<string, unknown>,
  options: HarIngestionOptions,
): HarIngestionResult {
  const now = new Date().toISOString();
  const sourceRef = options.sourceRef ?? 'har-capture';
  const knownSecrets = options.knownSecrets ?? [];
  const log = (harDoc['log'] ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(log['entries'])
    ? (log['entries'] as Record<string, unknown>[])
    : [];

  const transactions: RedactedHarTransaction[] = [];
  const blockedUrls: { url: string; reason: string }[] = [];
  const detectedAuthStrategies = new Set<AuthStrategy>();
  let csrfHeaderName: string | undefined;
  let totalRedacted = 0;

  const effectiveAllowed = [
    ...options.allowedDomains,
    ...(options.policyEngine?.getConfig().allowedDomains ?? []),
  ];

  const evidenceId = `ev-har-${createHash('sha256').update(sourceRef).digest('hex').slice(0, 8)}`;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) {
      continue;
    }
    const req = (entry['request'] ?? {}) as Record<string, unknown>;
    const res = (entry['response'] ?? {}) as Record<string, unknown>;
    const rawUrl = typeof req['url'] === 'string' ? req['url'] : '';
    const rawMethod = typeof req['method'] === 'string' ? req['method'].toUpperCase() : 'GET';

    const parsedMethod = HttpMethodSchema.safeParse(rawMethod);
    if (!rawUrl || !parsedMethod.success) {
      continue;
    }

    const safety = validateTargetUrlSafety(rawUrl, effectiveAllowed);
    if (!safety.allowed) {
      blockedUrls.push({
        url: redactUrl(rawUrl).value,
        reason: safety.reason ?? 'Disallowed target URL in HAR',
      });
      continue;
    }

    const urlObj = new URL(rawUrl);
    const queryParamNames = Array.from(urlObj.searchParams.keys());
    const redactedUrl = redactUrl(rawUrl);
    totalRedacted += redactedUrl.redactedCount;

    const rawReqHeaders = headerArrayToRecord(req['headers']);
    const rawResHeaders = headerArrayToRecord(res['headers']);

    let hadAuthHeader = false;
    let hadCookieHeader = false;
    let foundCsrfHeader: string | undefined;

    for (const [k, v] of Object.entries(rawReqHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'authorization') {
        hadAuthHeader = true;
        if (/^bearer\s+/i.test(v)) {
          detectedAuthStrategies.add('bearer_jwt');
        } else if (/^basic\s+/i.test(v)) {
          detectedAuthStrategies.add('basic');
        }
      } else if (lower === 'cookie') {
        hadCookieHeader = true;
        detectedAuthStrategies.add('cookie_session');
      } else if (lower === 'x-api-key' || lower === 'api-key') {
        hadAuthHeader = true;
        detectedAuthStrategies.add('api_key');
      } else if (lower === 'x-csrf-token' || lower === 'x-xsrf-token' || lower === 'csrf-token') {
        foundCsrfHeader = k;
        csrfHeaderName = csrfHeaderName ?? k;
        detectedAuthStrategies.add('csrf_form');
      }
    }

    const setCookieMetadata = extractSetCookieMetadataFromHeaders(res['headers']);
    const setCookieNames = setCookieMetadata.map((c) => c.name);
    if (setCookieNames.length > 0) {
      detectedAuthStrategies.add('cookie_session');
    }

    const wwwAuthenticateSchemes = extractWwwAuthenticateSchemes(rawResHeaders);
    for (const scheme of wwwAuthenticateSchemes) {
      if (/^bearer$/i.test(scheme)) {
        detectedAuthStrategies.add('bearer_jwt');
      } else if (/^basic$/i.test(scheme)) {
        detectedAuthStrategies.add('basic');
      }
    }

    const redReqHeaders = redactHeaders(rawReqHeaders);
    const redResHeaders = redactHeaders(rawResHeaders);
    totalRedacted += redReqHeaders.redactedCount + redResHeaders.redactedCount;

    const postData = req['postData'] as Record<string, unknown> | undefined;
    const rawReqBody = typeof postData?.['text'] === 'string' ? postData['text'] : undefined;
    const reqMimeType =
      typeof postData?.['mimeType'] === 'string'
        ? postData['mimeType']
        : (rawReqHeaders['content-type'] ?? rawReqHeaders['Content-Type']);
    const contentObj = res['content'] as Record<string, unknown> | undefined;
    const rawResBody = typeof contentObj?.['text'] === 'string' ? contentObj['text'] : undefined;
    const resMimeType =
      typeof contentObj?.['mimeType'] === 'string'
        ? contentObj['mimeType']
        : (rawResHeaders['content-type'] ?? rawResHeaders['Content-Type']);

    const responseJsonKeys = extractTopLevelJsonKeys(rawResBody);
    const tokenFieldPaths = extractNestedTokenFieldPaths(rawResBody, 5);
    const normalizedPath = normalizeEndpointPath(urlObj.pathname);
    const oauthSignals = extractOAuthSignalsFromExchange({
      urlObj,
      normalizedPath,
      ...(rawReqBody !== undefined ? { rawReqBody } : {}),
      tokenFieldPaths,
    });
    if (oauthSignals) {
      detectedAuthStrategies.add('oauth2');
    }

    let requestBodyPreview: string | undefined;
    if (rawReqBody) {
      const redReqBody = redactHarBodyTextWithCount(rawReqBody, reqMimeType, knownSecrets);
      totalRedacted += redReqBody.redactedCount;
      requestBodyPreview = redReqBody.value.slice(0, 500);
    }

    let responseBodyPreview: string | undefined;
    if (rawResBody) {
      const redResBody = redactHarBodyTextWithCount(rawResBody, resMimeType, knownSecrets);
      totalRedacted += redResBody.redactedCount;
      responseBodyPreview = redResBody.value.slice(0, 500);
    }

    const status = typeof res['status'] === 'number' ? res['status'] : 200;
    const durationMs = typeof entry['time'] === 'number' && entry['time'] >= 0 ? entry['time'] : 0;
    const startedDateTime =
      typeof entry['startedDateTime'] === 'string' ? entry['startedDateTime'] : now;

    transactions.push({
      id: `har-tx-${i + 1}`,
      method: parsedMethod.data,
      url: redactedUrl.value,
      path: urlObj.pathname,
      normalizedPath,
      status,
      durationMs,
      requestHeaders: redReqHeaders.value,
      responseHeaders: redResHeaders.value,
      ...(requestBodyPreview !== undefined ? { requestBodyPreview } : {}),
      ...(responseBodyPreview !== undefined ? { responseBodyPreview } : {}),
      queryParamNames,
      hadAuthHeader,
      hadCookieHeader,
      hadCsrfHeader: foundCsrfHeader,
      setCookieNames,
      ...(setCookieMetadata.length > 0 ? { setCookieMetadata } : {}),
      responseJsonKeys,
      ...(tokenFieldPaths.length > 0 ? { tokenFieldPaths } : {}),
      ...(wwwAuthenticateSchemes.length > 0 ? { wwwAuthenticateSchemes } : {}),
      ...(oauthSignals ? { oauthSignals } : {}),
      startedDateTime,
    });
  }

  // Group into ApiEndpoints
  const endpointMap = new Map<
    string,
    {
      method: HttpMethod;
      path: string;
      normalizedPath: string;
      statuses: Set<number>;
      queryParams: Set<string>;
      requiresAuth: boolean;
      authSchemes: Set<string>;
      reqContentTypes: Set<string>;
      resContentTypes: Set<string>;
    }
  >();

  for (const tx of transactions) {
    const key = `${tx.method}:${tx.normalizedPath}`;
    let agg = endpointMap.get(key);
    if (!agg) {
      agg = {
        method: tx.method,
        path: tx.path,
        normalizedPath: tx.normalizedPath,
        statuses: new Set(),
        queryParams: new Set(),
        requiresAuth: false,
        authSchemes: new Set(),
        reqContentTypes: new Set(),
        resContentTypes: new Set(),
      };
      endpointMap.set(key, agg);
    }
    if (tx.status >= 100 && tx.status <= 599) {
      agg.statuses.add(tx.status);
    }
    for (const qp of tx.queryParamNames) {
      agg.queryParams.add(qp);
    }
    if (tx.hadAuthHeader) {
      agg.requiresAuth = true;
      agg.authSchemes.add('header_auth');
    }
    if (tx.hadCookieHeader) {
      agg.requiresAuth = true;
      agg.authSchemes.add('cookie_session');
    }
    const reqCt = tx.requestHeaders['content-type'] ?? tx.requestHeaders['Content-Type'];
    if (reqCt) {
      agg.reqContentTypes.add(reqCt.split(';')[0]?.trim() ?? reqCt);
    }
    const resCt = tx.responseHeaders['content-type'] ?? tx.responseHeaders['Content-Type'];
    if (resCt) {
      agg.resContentTypes.add(resCt.split(';')[0]?.trim() ?? resCt);
    }
  }

  const endpoints: ApiEndpoint[] = Array.from(endpointMap.values()).map((agg) =>
    ApiEndpointSchema.parse({
      id: makeEndpointId(agg.method, agg.normalizedPath),
      method: agg.method,
      path: agg.path,
      normalizedPath: agg.normalizedPath,
      summary: `Observed via HAR traffic (${agg.method} ${agg.normalizedPath})`,
      parameters: Array.from(agg.queryParams).map((name) => ({
        name,
        in: 'query' as const,
        required: false,
        schemaType: 'string',
      })),
      requestContentTypes: Array.from(agg.reqContentTypes),
      responseStatuses: Array.from(agg.statuses).sort((a, b) => a - b),
      responseContentTypes: Array.from(agg.resContentTypes),
      requiresAuth: agg.requiresAuth,
      authSchemes: Array.from(agg.authSchemes),
      isStateChanging: STATE_CHANGING_METHODS.has(agg.method),
      sources: ['har'],
      evidenceIds: [evidenceId],
      confidence: 0.9,
    }),
  );

  // Infer request/response relationships across sequential transactions
  const relationships: RequestResponseRelationship[] = [];
  const seenRel = new Set<string>();
  let lastAuthIssuer: RedactedHarTransaction | undefined;
  let lastCsrfIssuer: RedactedHarTransaction | undefined;

  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i];
    if (!tx) {
      continue;
    }
    const issuesToken =
      tx.setCookieNames.length > 0 ||
      tx.responseJsonKeys.some((k) => /token|jwt|session|access_token/i.test(k));
    const issuesCsrf =
      tx.setCookieNames.some((c) => /csrf|xsrf/i.test(c)) ||
      tx.responseJsonKeys.some((k) => /csrf|xsrf/i.test(k));

    if (
      issuesToken &&
      (tx.method === 'POST' || /auth|login|token|session/i.test(tx.normalizedPath))
    ) {
      lastAuthIssuer = tx;
    }
    if (issuesCsrf) {
      lastCsrfIssuer = tx;
    }

    if (lastAuthIssuer && lastAuthIssuer.id !== tx.id && (tx.hadAuthHeader || tx.hadCookieHeader)) {
      const relKey = `auth:${lastAuthIssuer.normalizedPath}->${tx.normalizedPath}`;
      if (!seenRel.has(relKey)) {
        seenRel.add(relKey);
        relationships.push({
          id: `rel-${createHash('sha256').update(relKey).digest('hex').slice(0, 10)}`,
          sourceEndpoint: `${lastAuthIssuer.method} ${lastAuthIssuer.normalizedPath}`,
          targetEndpoint: `${tx.method} ${tx.normalizedPath}`,
          relationshipType: 'auth_token_propagation',
          fieldOrHeader: tx.hadAuthHeader ? 'Authorization' : 'Cookie',
          confidence: 0.85,
          evidenceIds: [evidenceId],
        });
      }
    }

    if (lastCsrfIssuer && lastCsrfIssuer.id !== tx.id && tx.hadCsrfHeader) {
      const relKey = `csrf:${lastCsrfIssuer.normalizedPath}->${tx.normalizedPath}`;
      if (!seenRel.has(relKey)) {
        seenRel.add(relKey);
        relationships.push({
          id: `rel-${createHash('sha256').update(relKey).digest('hex').slice(0, 10)}`,
          sourceEndpoint: `${lastCsrfIssuer.method} ${lastCsrfIssuer.normalizedPath}`,
          targetEndpoint: `${tx.method} ${tx.normalizedPath}`,
          relationshipType: 'csrf_token_propagation',
          fieldOrHeader: tx.hadCsrfHeader,
          confidence: 0.85,
          evidenceIds: [evidenceId],
        });
      }
    }

    // Entity ID flow: previous GET/POST returning {id} or items -> subsequent path with {id}/{uuid}
    if (i > 0 && (tx.normalizedPath.includes('{id}') || tx.normalizedPath.includes('{uuid}'))) {
      const prev = transactions[i - 1];
      if (prev && prev.normalizedPath !== tx.normalizedPath) {
        const relKey = `entity:${prev.normalizedPath}->${tx.normalizedPath}`;
        if (!seenRel.has(relKey)) {
          seenRel.add(relKey);
          relationships.push({
            id: `rel-${createHash('sha256').update(relKey).digest('hex').slice(0, 10)}`,
            sourceEndpoint: `${prev.method} ${prev.normalizedPath}`,
            targetEndpoint: `${tx.method} ${tx.normalizedPath}`,
            relationshipType: 'entity_id_flow',
            fieldOrHeader: tx.normalizedPath.includes('{uuid}') ? 'uuid' : 'id',
            confidence: 0.72,
            evidenceIds: [evidenceId],
          });
        }
      }
    }
  }

  const evidence: EvidenceReference[] = [
    EvidenceReferenceSchema.parse({
      id: evidenceId,
      type: 'http_observation',
      source: sourceRef,
      summary: `Ingested ${transactions.length} HAR transactions (${blockedUrls.length} blocked, ${totalRedacted} sensitive items redacted)`,
      capturedAt: now,
    }),
  ];

  return {
    transactions,
    endpoints,
    blockedUrls,
    detectedAuthStrategies: Array.from(detectedAuthStrategies),
    ...(csrfHeaderName ? { csrfHeaderName } : {}),
    relationships,
    redactedCount: totalRedacted,
    evidence,
  };
}

function redactNameValueArray(entries: unknown, alwaysRedactValue = false): unknown {
  if (!Array.isArray(entries)) {
    return entries;
  }
  return entries.map((item) => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    const rec = { ...(item as Record<string, unknown>) };
    const name = typeof rec['name'] === 'string' ? rec['name'] : '';
    const value = rec['value'];
    if (typeof value === 'string') {
      if (alwaysRedactValue || isSensitiveKey(name)) {
        rec['value'] = REDACTED_PLACEHOLDER;
      } else {
        rec['value'] = redactSensitiveText(value).value;
      }
    }
    return rec;
  });
}

function redactHarBodyTextWithCount(
  rawText: string,
  mimeType?: string,
  knownSecrets?: readonly string[],
): { value: string; redactedCount: number } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { value: rawText, redactedCount: 0 };
  }
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const redJson = redactUnknownValue(parsed, knownSecrets);
      return { value: JSON.stringify(redJson.value), redactedCount: redJson.redactedCount };
    } catch {
      // Fall through
    }
  }
  const isForm =
    (mimeType && /application\/x-www-form-urlencoded/i.test(mimeType)) ||
    (!trimmed.includes('\n') && trimmed.includes('=') && /^[A-Za-z0-9_%-]+=/.test(trimmed));
  if (isForm) {
    try {
      const params = new URLSearchParams(trimmed);
      const pairs: string[] = [];
      let redactedCount = 0;
      for (const [k, v] of params.entries()) {
        if (isSensitiveKey(k)) {
          pairs.push(`${encodeURIComponent(k)}=${REDACTED_PLACEHOLDER}`);
          redactedCount += 1;
        } else {
          const redVal = redactSensitiveText(v, knownSecrets);
          pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(redVal.value)}`);
          redactedCount += redVal.redactedCount;
        }
      }
      return { value: pairs.join('&'), redactedCount };
    } catch {
      // Fall through
    }
  }
  const redText = redactSensitiveText(rawText, knownSecrets);
  return { value: redText.value, redactedCount: redText.redactedCount };
}

function redactHarBodyText(rawText: string, mimeType?: string): string {
  return redactHarBodyTextWithCount(rawText, mimeType).value;
}

/**
 * Pure helper that returns a completely sanitized HAR 1.2 document with all
 * Authorization, Cookie, Set-Cookie, sensitive query params, and sensitive JSON/form
 * body fields replaced with `[REDACTED]`.
 */
export function redactHarDocument(harJson: unknown): unknown {
  if (!harJson || typeof harJson !== 'object' || Array.isArray(harJson)) {
    return redactUnknownValue(harJson).value;
  }
  const doc = { ...(harJson as Record<string, unknown>) };
  const rawLog = doc['log'];
  if (!rawLog || typeof rawLog !== 'object' || Array.isArray(rawLog)) {
    return redactUnknownValue(harJson).value;
  }
  const log = { ...(rawLog as Record<string, unknown>) };
  const rawEntries = log['entries'];

  if (Array.isArray(rawEntries)) {
    log['entries'] = rawEntries.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return entry;
      }
      const entryCopy = { ...(entry as Record<string, unknown>) };

      if (entryCopy['request'] && typeof entryCopy['request'] === 'object') {
        const req = { ...(entryCopy['request'] as Record<string, unknown>) };
        if (typeof req['url'] === 'string') {
          req['url'] = redactUrl(req['url']).value;
        }
        if (Array.isArray(req['headers'])) {
          req['headers'] = redactNameValueArray(req['headers'], false);
        }
        if (Array.isArray(req['cookies'])) {
          req['cookies'] = redactNameValueArray(req['cookies'], true);
        }
        if (Array.isArray(req['queryString'])) {
          req['queryString'] = redactNameValueArray(req['queryString'], false);
        }
        if (req['postData'] && typeof req['postData'] === 'object') {
          const postData = { ...(req['postData'] as Record<string, unknown>) };
          const mimeType =
            typeof postData['mimeType'] === 'string' ? postData['mimeType'] : undefined;
          if (typeof postData['text'] === 'string') {
            postData['text'] = redactHarBodyText(postData['text'], mimeType);
          }
          if (Array.isArray(postData['params'])) {
            postData['params'] = redactNameValueArray(postData['params'], false);
          }
          req['postData'] = postData;
        }
        entryCopy['request'] = req;
      }

      if (entryCopy['response'] && typeof entryCopy['response'] === 'object') {
        const res = { ...(entryCopy['response'] as Record<string, unknown>) };
        if (typeof res['redirectURL'] === 'string' && res['redirectURL'].length > 0) {
          res['redirectURL'] = redactUrl(res['redirectURL']).value;
        }
        if (Array.isArray(res['headers'])) {
          res['headers'] = redactNameValueArray(res['headers'], false);
        }
        if (Array.isArray(res['cookies'])) {
          res['cookies'] = redactNameValueArray(res['cookies'], true);
        }
        if (res['content'] && typeof res['content'] === 'object') {
          const content = { ...(res['content'] as Record<string, unknown>) };
          const mimeType =
            typeof content['mimeType'] === 'string' ? content['mimeType'] : undefined;
          if (typeof content['text'] === 'string') {
            content['text'] = redactHarBodyText(content['text'], mimeType);
          }
          res['content'] = content;
        }
        entryCopy['response'] = res;
      }

      return entryCopy;
    });
  }

  doc['log'] = log;
  return doc;
}

/**
 * Extracts policy-validated, strictly sanitized authentication observations from a HAR 1.2 document.
 * Enforces `PolicyEngine.assertAuthOriginAllowed` on every observed request and redirect URL.
 */
export function extractAuthObservationsFromHar(
  harJson: unknown,
  policy: PolicyEngine,
  extraAllowedDomains?: string[],
): SanitizedAuthObservation[] {
  if (!harJson || typeof harJson !== 'object' || Array.isArray(harJson)) {
    return [];
  }
  const log = ((harJson as Record<string, unknown>)['log'] ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(log['entries'])
    ? (log['entries'] as Record<string, unknown>[])
    : [];

  const observations: SanitizedAuthObservation[] = [];
  const fallbackNow = new Date().toISOString();

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const req = (entry['request'] ?? {}) as Record<string, unknown>;
    const res = (entry['response'] ?? {}) as Record<string, unknown>;
    const rawUrl = typeof req['url'] === 'string' ? req['url'] : '';
    const rawMethod = typeof req['method'] === 'string' ? req['method'].toUpperCase() : 'GET';
    const parsedMethod = HttpMethodSchema.safeParse(rawMethod);
    if (!rawUrl || !parsedMethod.success) {
      continue;
    }

    // Fail-closed origin enforcement via PolicyEngine
    policy.assertAuthOriginAllowed({
      url: rawUrl,
      ...(extraAllowedDomains ? { extraAllowedDomains } : {}),
    });

    const urlObj = new URL(rawUrl);
    const normalizedPath = normalizeEndpointPath(urlObj.pathname);
    const rawReqHeaders = headerArrayToRecord(req['headers']);
    const rawResHeaders = headerArrayToRecord(res['headers']);
    const setCookieMetadata = extractSetCookieMetadataFromHeaders(res['headers']);
    const postData = req['postData'] as Record<string, unknown> | undefined;
    const rawReqBody = typeof postData?.['text'] === 'string' ? postData['text'] : undefined;
    const contentObj = res['content'] as Record<string, unknown> | undefined;
    const rawResBody = typeof contentObj?.['text'] === 'string' ? contentObj['text'] : undefined;

    const tokenFieldPaths = extractNestedTokenFieldPaths(rawResBody, 5);
    const wwwAuthSchemes = extractWwwAuthenticateSchemes(rawResHeaders);
    const oauthSignals = extractOAuthSignalsFromExchange({
      urlObj,
      normalizedPath,
      ...(rawReqBody !== undefined ? { rawReqBody } : {}),
      tokenFieldPaths,
    });

    // Inspect redirect target origin if present (Location header or HAR redirectURL)
    let redirectTargetOrigin: string | undefined;
    const rawLocation =
      (typeof res['redirectURL'] === 'string' && res['redirectURL']) ||
      rawResHeaders['location'] ||
      rawResHeaders['Location'];
    if (rawLocation) {
      try {
        const resolvedRedirect = new URL(rawLocation, urlObj.origin);
        policy.assertAuthOriginAllowed({
          url: resolvedRedirect.toString(),
          ...(extraAllowedDomains ? { extraAllowedDomains } : {}),
        });
        redirectTargetOrigin = resolvedRedirect.origin.toLowerCase();
      } catch (err) {
        if (err instanceof Error && err.name === 'PolicyViolationError') {
          throw err;
        }
      }
    }

    const status = typeof res['status'] === 'number' ? res['status'] : 200;
    const timestamp =
      typeof entry['startedDateTime'] === 'string' &&
      !Number.isNaN(Date.parse(entry['startedDateTime']))
        ? new Date(entry['startedDateTime']).toISOString()
        : fallbackNow;

    observations.push(
      SanitizedAuthObservationSchema.parse({
        method: parsedMethod.data,
        redactedUrl: redactUrl(rawUrl).value,
        origin: urlObj.origin.toLowerCase(),
        normalizedPath,
        status,
        ...(wwwAuthSchemes.length > 0 ? { wwwAuthenticate: wwwAuthSchemes.join(', ') } : {}),
        requestHeaderNames: Object.keys(rawReqHeaders),
        responseHeaderNames: Object.keys(rawResHeaders),
        setCookieMetadata,
        tokenFieldPaths,
        ...(oauthSignals ? { oauthSignals } : {}),
        ...(redirectTargetOrigin ? { redirectTargetOrigin } : {}),
        timestamp,
        source: 'har',
      }),
    );
  }

  return observations;
}
