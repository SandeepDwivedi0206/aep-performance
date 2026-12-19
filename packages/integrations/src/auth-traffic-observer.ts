import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { detectUnredactedSecrets, redactHeaders, redactUrl, type PolicyEngine } from '@ape/policy';
import {
  AuthEndpointDependencySchema,
  AuthenticationProfileSchema,
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  HttpMethodSchema,
  SanitizedAuthObservationSchema,
  TokenLifecycleMetadataSchema,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteJson,
  safeReadText,
  type AuthEndpointDependency,
  type AuthFlowModel,
  type AuthMechanismType,
  type AuthenticationProfile,
  type AuthenticationProfileEndpoints,
  type BrowserExplorationTrace,
  type CsrfProtectionMetadata,
  type EndpointInventory,
  type HttpMethod,
  type OAuthObservationSignals,
  type SanitizedAuthObservation,
  type SecretReference,
  type SessionIsolationMode,
  type SetCookieObservationMetadata,
  type TokenFieldPathObservation,
  type TokenKind,
  type TokenLifecycleMetadata,
} from '@ape/shared';
import {
  extractNestedTokenFieldPaths,
  extractWwwAuthenticateSchemes,
  parseSetCookieHeaderMetadata,
} from './har-discovery.js';
import { makeEndpointId, normalizeEndpointPath } from './openapi-discovery.js';

export interface AuthorizedAuthTrafficObserverOptions {
  readonly policyEngine: PolicyEngine;
  readonly appBaseUrl?: string;
  readonly allowedAuthOrigins?: string[];
  readonly extraAllowedDomains?: string[];
}

export interface HttpExchangeObservationInput {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly requestHeaders?: Record<string, string>;
  readonly responseHeaders?: Record<string, string>;
  readonly setCookieHeaders?: readonly string[];
  readonly requestBody?: string;
  readonly responseBody?: string;
  readonly redirectUrl?: string;
  readonly timestamp?: string;
  readonly source?: SanitizedAuthObservation['source'];
}

function normalizeOrigin(urlStr: string): string {
  return new URL(urlStr).origin.toLowerCase();
}

function extractSetCookiesFromRecord(
  responseHeaders: Record<string, string>,
  explicitSetCookies?: readonly string[],
): SetCookieObservationMetadata[] {
  const byName = new Map<string, SetCookieObservationMetadata>();
  const rawList: string[] = [...(explicitSetCookies ?? [])];
  for (const [k, v] of Object.entries(responseHeaders)) {
    if (k.toLowerCase() === 'set-cookie' || k.toLowerCase() === 'set-cookie2') {
      rawList.push(v);
    }
  }
  for (const raw of rawList) {
    const meta = parseSetCookieHeaderMetadata(raw);
    if (meta) {
      byName.set(meta.name, meta);
    }
  }
  return Array.from(byName.values());
}

function extractOAuthSignals(params: {
  urlObj: URL;
  normalizedPath: string;
  requestBody?: string;
  tokenFieldPaths: readonly TokenFieldPathObservation[];
}): OAuthObservationSignals | undefined {
  const bodyParams = new URLSearchParams();
  if (params.requestBody) {
    const trimmed = params.requestBody.trim();
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            bodyParams.set(k, String(v));
          }
        }
      } catch {
        // Ignore non-JSON body
      }
    } else if (trimmed.includes('=')) {
      try {
        for (const [k, v] of new URLSearchParams(trimmed).entries()) {
          bodyParams.set(k, v);
        }
      } catch {
        // Ignore malformed form body
      }
    }
  }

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

/**
 * Policy-governed authentication traffic observer.
 * Enforces `PolicyEngine.assertAuthOriginAllowed` on every observed request, response,
 * and redirect URL (fail-closed rejection on unauthorized origins) and produces strictly
 * sanitized `SanitizedAuthObservation` records with zero raw secret retention.
 */
export class AuthorizedAuthTrafficObserver {
  private readonly policyEngine: PolicyEngine;
  private readonly appBaseUrl?: string;
  private readonly allowedAuthOrigins: string[];
  private readonly extraAllowedDomains: string[];
  private readonly observations: SanitizedAuthObservation[] = [];

  public constructor(options: AuthorizedAuthTrafficObserverOptions) {
    this.policyEngine = options.policyEngine;
    if (options.appBaseUrl) {
      this.appBaseUrl = options.appBaseUrl;
    }
    this.allowedAuthOrigins = [...(options.allowedAuthOrigins ?? [])];
    this.extraAllowedDomains = [...(options.extraAllowedDomains ?? [])];
  }

  public getObservations(): readonly SanitizedAuthObservation[] {
    return this.observations;
  }

  public clear(): void {
    this.observations.length = 0;
  }

  private assertOrigin(url: string): void {
    this.policyEngine.assertAuthOriginAllowed({
      url,
      ...(this.appBaseUrl ? { appBaseUrl: this.appBaseUrl } : {}),
      ...(this.allowedAuthOrigins.length > 0
        ? { allowedAuthOrigins: this.allowedAuthOrigins }
        : {}),
      ...(this.extraAllowedDomains.length > 0
        ? { extraAllowedDomains: this.extraAllowedDomains }
        : {}),
    });
  }

  /**
   * Observes a single HTTP exchange (probe or live redacted observation),
   * enforcing origin policy and redacting all sensitive fields.
   */
  public observeHttpExchange(input: HttpExchangeObservationInput): SanitizedAuthObservation {
    this.assertOrigin(input.url);
    const parsedMethod = HttpMethodSchema.parse(input.method.toUpperCase());
    const urlObj = new URL(input.url);
    const normalizedPath = normalizeEndpointPath(urlObj.pathname);

    const rawReqHeaders = input.requestHeaders ?? {};
    const rawResHeaders = input.responseHeaders ?? {};

    // Ensure headers are redacted even if inspected only for names
    redactHeaders(rawReqHeaders);
    redactHeaders(rawResHeaders);

    const setCookieMetadata = extractSetCookiesFromRecord(rawResHeaders, input.setCookieHeaders);
    const tokenFieldPaths = extractNestedTokenFieldPaths(input.responseBody, 5);
    const wwwAuthSchemes = extractWwwAuthenticateSchemes(rawResHeaders);
    const oauthSignals = extractOAuthSignals({
      urlObj,
      normalizedPath,
      ...(input.requestBody !== undefined ? { requestBody: input.requestBody } : {}),
      tokenFieldPaths,
    });

    let redirectTargetOrigin: string | undefined;
    const rawRedirect = input.redirectUrl ?? rawResHeaders['location'] ?? rawResHeaders['Location'];
    if (rawRedirect) {
      const resolvedRedirect = new URL(rawRedirect, urlObj.origin);
      this.assertOrigin(resolvedRedirect.toString());
      redirectTargetOrigin = resolvedRedirect.origin.toLowerCase();
    }

    const timestamp =
      input.timestamp && !Number.isNaN(Date.parse(input.timestamp))
        ? new Date(input.timestamp).toISOString()
        : new Date().toISOString();

    const obs = SanitizedAuthObservationSchema.parse({
      method: parsedMethod,
      redactedUrl: redactUrl(input.url).value,
      origin: urlObj.origin.toLowerCase(),
      normalizedPath,
      status: input.status,
      ...(wwwAuthSchemes.length > 0 ? { wwwAuthenticate: wwwAuthSchemes.join(', ') } : {}),
      requestHeaderNames: Object.keys(rawReqHeaders),
      responseHeaderNames: Object.keys(rawResHeaders),
      setCookieMetadata,
      tokenFieldPaths,
      ...(oauthSignals ? { oauthSignals } : {}),
      ...(redirectTargetOrigin ? { redirectTargetOrigin } : {}),
      timestamp,
      source: input.source ?? 'http_probe',
    });

    this.observations.push(obs);
    return obs;
  }

  /**
   * Observes a HAR 1.2 document with fail-closed origin validation on every entry.
   */
  public observeHar(harJson: unknown): SanitizedAuthObservation[] {
    if (!harJson || typeof harJson !== 'object' || Array.isArray(harJson)) {
      return [];
    }
    const log = ((harJson as Record<string, unknown>)['log'] ?? {}) as Record<string, unknown>;
    const entries = Array.isArray(log['entries'])
      ? (log['entries'] as Record<string, unknown>[])
      : [];

    const collected: SanitizedAuthObservation[] = [];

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

      const reqHeaders: Record<string, string> = {};
      if (Array.isArray(req['headers'])) {
        for (const h of req['headers']) {
          if (h && typeof h === 'object') {
            const name = (h as Record<string, unknown>)['name'];
            const value = (h as Record<string, unknown>)['value'];
            if (typeof name === 'string' && typeof value === 'string') {
              reqHeaders[name] = value;
            }
          }
        }
      }

      const resHeaders: Record<string, string> = {};
      const setCookies: string[] = [];
      if (Array.isArray(res['headers'])) {
        for (const h of res['headers']) {
          if (h && typeof h === 'object') {
            const name = (h as Record<string, unknown>)['name'];
            const value = (h as Record<string, unknown>)['value'];
            if (typeof name === 'string' && typeof value === 'string') {
              if (name.toLowerCase() === 'set-cookie' || name.toLowerCase() === 'set-cookie2') {
                setCookies.push(value);
              }
              resHeaders[name] = value;
            }
          }
        }
      }

      const postData = req['postData'] as Record<string, unknown> | undefined;
      const rawReqBody = typeof postData?.['text'] === 'string' ? postData['text'] : undefined;
      const contentObj = res['content'] as Record<string, unknown> | undefined;
      const rawResBody = typeof contentObj?.['text'] === 'string' ? contentObj['text'] : undefined;
      const redirectUrl =
        typeof res['redirectURL'] === 'string' && res['redirectURL'].length > 0
          ? res['redirectURL']
          : undefined;

      const obs = this.observeHttpExchange({
        method: parsedMethod.data,
        url: rawUrl,
        status: typeof res['status'] === 'number' ? res['status'] : 200,
        requestHeaders: reqHeaders,
        responseHeaders: resHeaders,
        setCookieHeaders: setCookies,
        ...(rawReqBody !== undefined ? { requestBody: rawReqBody } : {}),
        ...(rawResBody !== undefined ? { responseBody: rawResBody } : {}),
        ...(redirectUrl !== undefined ? { redirectUrl } : {}),
        ...(typeof entry['startedDateTime'] === 'string'
          ? { timestamp: entry['startedDateTime'] }
          : {}),
        source: 'har',
      });
      collected.push(obs);
    }

    return collected;
  }

  /**
   * Observes redacted network calls from a BrowserExplorationTrace.
   * Strictly respects HttpOnly and browser security boundaries (never reads JS cookies).
   */
  public observeBrowserTrace(trace: BrowserExplorationTrace): SanitizedAuthObservation[] {
    const collected: SanitizedAuthObservation[] = [];
    for (const call of trace.networkCalls) {
      const obs = this.observeHttpExchange({
        method: call.method,
        url: call.url,
        status: call.status,
        requestHeaders: call.requestHeaders,
        responseHeaders: call.responseHeaders,
        ...(call.requestBodyPreview !== undefined ? { requestBody: call.requestBodyPreview } : {}),
        ...(call.responseBodyPreview !== undefined
          ? { responseBody: call.responseBodyPreview }
          : {}),
        timestamp: call.timestamp,
        source: 'browser',
      });
      collected.push(obs);
    }
    return collected;
  }

  /**
   * Observes OpenAPI 3.x / Swagger 2.x securitySchemes and per-operation security metadata.
   */
  public observeOpenApi(
    openApiDoc: Record<string, unknown>,
    baseUrl: string,
  ): SanitizedAuthObservation[] {
    this.assertOrigin(baseUrl);
    const baseOrigin = normalizeOrigin(baseUrl);
    const now = new Date().toISOString();
    const collected: SanitizedAuthObservation[] = [];

    const components = (openApiDoc['components'] ?? {}) as Record<string, unknown>;
    const securitySchemes = (components['securitySchemes'] ??
      openApiDoc['securityDefinitions'] ??
      {}) as Record<string, Record<string, unknown>>;

    const schemeHeaderNames = new Set<string>();
    const schemeCookies: SetCookieObservationMetadata[] = [];
    const wwwAuthParts = new Set<string>();
    let oauthSignals: OAuthObservationSignals | undefined;

    for (const scheme of Object.values(securitySchemes)) {
      if (!scheme || typeof scheme !== 'object') {
        continue;
      }
      const type = String(scheme['type'] ?? '').toLowerCase();
      const httpScheme = String(scheme['scheme'] ?? '').toLowerCase();
      if (type === 'http') {
        schemeHeaderNames.add('Authorization');
        if (httpScheme === 'bearer') {
          wwwAuthParts.add('Bearer');
        } else if (httpScheme === 'basic') {
          wwwAuthParts.add('Basic');
        }
      } else if (type === 'apikey') {
        const loc = String(scheme['in'] ?? 'header').toLowerCase();
        const name = typeof scheme['name'] === 'string' ? scheme['name'] : 'X-API-Key';
        if (loc === 'cookie') {
          schemeHeaderNames.add('Cookie');
          schemeCookies.push({ name, httpOnly: true, secure: baseUrl.startsWith('https://') });
        } else {
          schemeHeaderNames.add(name);
        }
      } else if (type === 'oauth2' || type === 'openidconnect') {
        schemeHeaderNames.add('Authorization');
        wwwAuthParts.add('Bearer');
        const flows = (scheme['flows'] ?? {}) as Record<string, Record<string, unknown>>;
        const grantType =
          'authorizationCode' in flows
            ? 'authorization_code'
            : 'clientCredentials' in flows
              ? 'client_credentials'
              : 'password' in flows
                ? 'password'
                : undefined;
        const scopes = new Set<string>();
        for (const flow of Object.values(flows)) {
          if (flow && typeof flow['scopes'] === 'object' && flow['scopes'] !== null) {
            for (const s of Object.keys(flow['scopes'] as Record<string, unknown>)) {
              scopes.add(s);
            }
          }
          const tokenUrl = typeof flow?.['tokenUrl'] === 'string' ? flow['tokenUrl'] : undefined;
          if (tokenUrl) {
            try {
              const resolved = new URL(tokenUrl, baseUrl);
              this.assertOrigin(resolved.toString());
              const tokenObs = SanitizedAuthObservationSchema.parse({
                method: 'POST',
                redactedUrl: redactUrl(resolved.toString()).value,
                origin: resolved.origin.toLowerCase(),
                normalizedPath: normalizeEndpointPath(resolved.pathname),
                status: 200,
                requestHeaderNames: ['Content-Type'],
                responseHeaderNames: ['Content-Type'],
                setCookieMetadata: [],
                tokenFieldPaths: [
                  { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
                ],
                oauthSignals: {
                  ...(grantType ? { grantType } : {}),
                  ...(type === 'openidconnect' ? { hasIdToken: true } : {}),
                  ...(scopes.size > 0 ? { scopes: Array.from(scopes) } : {}),
                },
                timestamp: now,
                source: 'openapi',
              });
              this.observations.push(tokenObs);
              collected.push(tokenObs);
            } catch (err) {
              if (err instanceof Error && err.name === 'PolicyViolationError') {
                throw err;
              }
            }
          }
        }
        oauthSignals = {
          ...(grantType ? { grantType } : {}),
          ...(type === 'openidconnect' ? { hasIdToken: true } : {}),
          ...(scopes.size > 0 ? { scopes: Array.from(scopes) } : {}),
        };
      }
    }

    const paths = (openApiDoc['paths'] ?? {}) as Record<string, Record<string, unknown>>;
    const globalSecurity = Array.isArray(openApiDoc['security']) ? openApiDoc['security'] : [];

    for (const [pathStr, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== 'object') {
        continue;
      }
      for (const [methodRaw, opRaw] of Object.entries(pathItem)) {
        const parsedMethod = HttpMethodSchema.safeParse(methodRaw.toUpperCase());
        if (!parsedMethod.success || !opRaw || typeof opRaw !== 'object') {
          continue;
        }
        const op = opRaw as Record<string, unknown>;
        const opSecurity = Array.isArray(op['security']) ? op['security'] : globalSecurity;
        const requiresAuth = opSecurity.length > 0;
        const normalizedPath = normalizeEndpointPath(pathStr);
        const fullUrl = new URL(pathStr.replace(/\{[^}]+\}/g, 'sample'), baseUrl).toString();

        const obs = SanitizedAuthObservationSchema.parse({
          method: parsedMethod.data,
          redactedUrl: redactUrl(fullUrl).value,
          origin: baseOrigin,
          normalizedPath,
          status: requiresAuth ? 401 : 200,
          ...(requiresAuth && wwwAuthParts.size > 0
            ? { wwwAuthenticate: Array.from(wwwAuthParts).join(', ') }
            : {}),
          requestHeaderNames: requiresAuth ? Array.from(schemeHeaderNames) : [],
          responseHeaderNames: [],
          setCookieMetadata: /\/(?:login|signin|auth|session)\b/i.test(normalizedPath)
            ? schemeCookies
            : [],
          tokenFieldPaths: [],
          ...(oauthSignals ? { oauthSignals } : {}),
          timestamp: now,
          source: 'openapi',
        });
        this.observations.push(obs);
        collected.push(obs);
      }
    }

    return collected;
  }
}

export interface AnalyzeAuthenticationProfileInput {
  readonly applicationId: string;
  readonly baseUrl: string;
  readonly environment?: string;
  readonly observations: readonly SanitizedAuthObservation[];
  readonly endpointInventory?: EndpointInventory;
  readonly authFlowModel?: AuthFlowModel;
  readonly allowedOrigins?: readonly string[];
  readonly requiredSecretRefs?: readonly SecretReference[];
  readonly sessionIsolation?: SessionIsolationMode;
}

function classifyTokenKind(fieldName: string): TokenKind {
  const lower = fieldName.toLowerCase();
  if (/refresh/.test(lower)) {
    return 'refresh_token';
  }
  if (/id[_-]?token/.test(lower)) {
    return 'id_token';
  }
  if (/csrf|xsrf/.test(lower)) {
    return 'csrf_token';
  }
  if (/api[_-]?key/.test(lower)) {
    return 'api_key';
  }
  return 'access_token';
}

const LOGIN_ENDPOINT_PATH_REGEX = /\/(?:[a-z0-9_-]*[-_])?(?:login|signin|sign-in|authenticate)\b/i;

function isExpiryOnlyField(fieldName: string): boolean {
  return /^(?:expires[_-]?in|ttl|ttl[_-]?seconds|token[_-]?ttl)$/i.test(fieldName);
}

function pickPrimaryMechanism(mechanisms: readonly AuthMechanismType[]): AuthMechanismType {
  const priority: readonly AuthMechanismType[] = [
    'oidc',
    'oauth2_authorization_code_pkce',
    'oauth2_client_credentials',
    'oauth2_password',
    'bff_session',
    'httponly_cookie',
    'bearer_jwt',
    'json_login_api',
    'form_login',
    'cookie_session',
    'api_key',
    'basic',
    'csrf_form',
    'hmac_signature',
    'custom',
  ];
  for (const candidate of priority) {
    if (mechanisms.includes(candidate)) {
      return candidate;
    }
  }
  return 'none';
}

/**
 * Analyzes sanitized authentication observations (plus optional EndpointInventory and AuthFlowModel)
 * into a Zod-validated, secret-free `AuthenticationProfile`.
 */
export function analyzeAuthenticationProfile(
  input: AnalyzeAuthenticationProfileInput,
): AuthenticationProfile {
  const now = new Date().toISOString();
  const environment = input.environment ?? 'local';
  const appOrigin = normalizeOrigin(input.baseUrl);

  const detectedMechanisms = new Set<AuthMechanismType>();
  const allowedOrigins = new Set<string>([
    appOrigin,
    ...(input.allowedOrigins ?? []).map((o) => {
      try {
        return normalizeOrigin(o);
      } catch {
        return o.trim().toLowerCase();
      }
    }),
  ]);
  const idpOrigins = new Set<string>();
  const authEndpoints: AuthenticationProfileEndpoints = {};
  const tokensByKey = new Map<string, TokenLifecycleMetadata>();
  let csrfProtection: CsrfProtectionMetadata | undefined;

  let sawAuthHeader = false;
  let sawCookieHeader = false;
  let sawHttpOnlyCookie = false;
  let sawApiKeyHeaderName: string | undefined;
  let sawBasicAuth = false;
  let sawBearerAuth = false;
  let sawBffSession = false;

  // Inspect observations
  for (const obs of input.observations) {
    if (obs.origin && obs.origin !== appOrigin) {
      idpOrigins.add(obs.origin);
    }
    if (obs.redirectTargetOrigin && obs.redirectTargetOrigin !== appOrigin) {
      idpOrigins.add(obs.redirectTargetOrigin);
    }

    const reqHeadersLower = obs.requestHeaderNames.map((h) => h.toLowerCase());
    const hasAuthHdr = reqHeadersLower.includes('authorization');
    const hasCookieHdr = reqHeadersLower.includes('cookie');
    const csrfHdr = obs.requestHeaderNames.find((h) =>
      /^(?:x-csrf-token|x-xsrf-token|csrf-token)$/i.test(h),
    );
    const apiKeyHdr = obs.requestHeaderNames.find((h) => /^(?:x-api-key|api-key|apikey)$/i.test(h));

    if (hasAuthHdr) {
      sawAuthHeader = true;
    }
    if (hasCookieHdr) {
      sawCookieHeader = true;
    }
    if (apiKeyHdr) {
      sawApiKeyHeaderName = sawApiKeyHeaderName ?? apiKeyHdr;
      detectedMechanisms.add('api_key');
    }
    if (csrfHdr) {
      detectedMechanisms.add('csrf_form');
      csrfProtection = {
        enabled: true,
        headerName: csrfHdr,
        ...(csrfProtection?.cookieName ? { cookieName: csrfProtection.cookieName } : {}),
        ...(csrfProtection?.sourceEndpoint
          ? { sourceEndpoint: csrfProtection.sourceEndpoint }
          : {}),
      };
    }

    if (obs.wwwAuthenticate) {
      if (/\bbearer\b/i.test(obs.wwwAuthenticate)) {
        sawBearerAuth = true;
        detectedMechanisms.add('bearer_jwt');
      }
      if (/\bbasic\b/i.test(obs.wwwAuthenticate)) {
        sawBasicAuth = true;
        detectedMechanisms.add('basic');
      }
    }

    // Auth endpoint classification
    const p = obs.normalizedPath;
    if (LOGIN_ENDPOINT_PATH_REGEX.test(p) && obs.method === 'POST') {
      authEndpoints.login = authEndpoints.login ?? p;
    }
    if (/\/authorize\b/i.test(p)) {
      authEndpoints.authorize = authEndpoints.authorize ?? p;
    }
    if (/\/(?:oauth2?\/)?token\b/i.test(p) && obs.method === 'POST') {
      authEndpoints.token = authEndpoints.token ?? p;
    }
    if (/\/(?:auth\/|oauth2?\/)?refresh\b/i.test(p) && obs.method === 'POST') {
      authEndpoints.refresh = authEndpoints.refresh ?? p;
    }
    if (/\/(?:logout|signout|sign-out)\b/i.test(p)) {
      authEndpoints.logout = authEndpoints.logout ?? p;
    }
    if (/\/csrf\b/i.test(p)) {
      authEndpoints.csrf = authEndpoints.csrf ?? p;
      csrfProtection = {
        enabled: true,
        ...(csrfProtection?.headerName ? { headerName: csrfProtection.headerName } : {}),
        ...(csrfProtection?.cookieName ? { cookieName: csrfProtection.cookieName } : {}),
        sourceEndpoint: p,
      };
    }
    if (/\/(?:\.well-known\/jwks\.json|jwks)\b/i.test(p)) {
      authEndpoints.jwks = authEndpoints.jwks ?? p;
    }

    // BFF session detection: /bff/* or /api/auth/session or cookie + backend callback
    if (
      /\/(?:bff|api\/auth\/(?:session|callback|login))\b/i.test(p) &&
      (obs.setCookieMetadata.length > 0 || hasCookieHdr)
    ) {
      sawBffSession = true;
      detectedMechanisms.add('bff_session');
    }

    // OAuth 2.0 / OIDC signals
    if (obs.oauthSignals) {
      if (obs.oauthSignals.hasIdToken || obs.oauthSignals.scopes?.includes('openid')) {
        detectedMechanisms.add('oidc');
      }
      if (obs.oauthSignals.hasPkce || obs.oauthSignals.grantType === 'authorization_code') {
        detectedMechanisms.add('oauth2_authorization_code_pkce');
      } else if (obs.oauthSignals.grantType === 'client_credentials') {
        detectedMechanisms.add('oauth2_client_credentials');
      } else if (obs.oauthSignals.grantType === 'password') {
        detectedMechanisms.add('oauth2_password');
      }
    }

    // Set-Cookie metadata
    for (const cookie of obs.setCookieMetadata) {
      if (/csrf|xsrf/i.test(cookie.name)) {
        detectedMechanisms.add('csrf_form');
        csrfProtection = {
          enabled: true,
          cookieName: cookie.name,
          ...(csrfProtection?.headerName ? { headerName: csrfProtection.headerName } : {}),
          sourceEndpoint: csrfProtection?.sourceEndpoint ?? p,
        };
        const csrfKey = `cookie:${cookie.name}`;
        if (!tokensByKey.has(csrfKey)) {
          tokensByKey.set(
            csrfKey,
            TokenLifecycleMetadataSchema.parse({
              tokenKind: 'csrf_token',
              extractionLocation: 'cookie',
              extractionExpression: cookie.name,
              injectionLocation: 'header',
              injectionTargetName: csrfProtection.headerName ?? 'X-CSRF-Token',
              injectionTemplate: `{{${cookie.name}}}`,
              cookieAttributes: {
                httpOnly: cookie.httpOnly,
                secure: cookie.secure,
                ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
                ...(cookie.path ? { path: cookie.path } : {}),
                ...(cookie.domain ? { domain: cookie.domain } : {}),
              },
            }),
          );
        }
        continue;
      }

      detectedMechanisms.add('cookie_session');
      if (cookie.httpOnly) {
        sawHttpOnlyCookie = true;
        detectedMechanisms.add('httponly_cookie');
      }
      const key = `cookie:${cookie.name}`;
      if (!tokensByKey.has(key)) {
        tokensByKey.set(
          key,
          TokenLifecycleMetadataSchema.parse({
            tokenKind: 'session_cookie',
            extractionLocation: 'cookie',
            extractionExpression: cookie.name,
            injectionLocation: 'cookie',
            injectionTargetName: cookie.name,
            injectionTemplate: `${cookie.name}={{${cookie.name}}}`,
            cookieAttributes: {
              httpOnly: cookie.httpOnly,
              secure: cookie.secure,
              ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
              ...(cookie.path ? { path: cookie.path } : {}),
              ...(cookie.domain ? { domain: cookie.domain } : {}),
            },
          }),
        );
      }
    }

    // Dynamic token field paths from JSON responses
    const expiryObs = obs.tokenFieldPaths.find((t) => isExpiryOnlyField(t.fieldName));
    for (const tfp of obs.tokenFieldPaths) {
      if (isExpiryOnlyField(tfp.fieldName)) {
        continue;
      }
      const tokenKind = classifyTokenKind(tfp.fieldName);
      if (tokenKind === 'access_token') {
        if (tfp.looksLikeJwt) {
          sawBearerAuth = true;
          detectedMechanisms.add('bearer_jwt');
        }
        if (LOGIN_ENDPOINT_PATH_REGEX.test(p)) {
          detectedMechanisms.add('json_login_api');
          authEndpoints.login = authEndpoints.login ?? p;
        }
      } else if (tokenKind === 'id_token') {
        detectedMechanisms.add('oidc');
      } else if (tokenKind === 'csrf_token') {
        detectedMechanisms.add('csrf_form');
        csrfProtection = {
          enabled: true,
          fieldName: tfp.fieldName,
          ...(csrfProtection?.headerName ? { headerName: csrfProtection.headerName } : {}),
          ...(csrfProtection?.cookieName ? { cookieName: csrfProtection.cookieName } : {}),
          sourceEndpoint: csrfProtection?.sourceEndpoint ?? p,
        };
      }

      const key = `json:${tokenKind}:${tfp.path}`;
      if (!tokensByKey.has(key)) {
        const estimatedTtl = tfp.estimatedTtlSeconds ?? expiryObs?.estimatedTtlSeconds;
        const injectionTargetName =
          tokenKind === 'csrf_token'
            ? (csrfProtection?.headerName ?? 'X-CSRF-Token')
            : tokenKind === 'api_key'
              ? (sawApiKeyHeaderName ?? 'X-API-Key')
              : 'Authorization';
        const injectionTemplate =
          tokenKind === 'access_token' ? `Bearer {{${tfp.fieldName}}}` : `{{${tfp.fieldName}}}`;

        tokensByKey.set(
          key,
          TokenLifecycleMetadataSchema.parse({
            tokenKind,
            extractionLocation: 'json_body',
            extractionExpression: tfp.path,
            injectionLocation: tokenKind === 'refresh_token' ? 'body' : 'header',
            injectionTargetName:
              tokenKind === 'refresh_token' ? tfp.fieldName : injectionTargetName,
            injectionTemplate,
            ...(estimatedTtl !== undefined ? { estimatedTtlSeconds: estimatedTtl } : {}),
            refreshBeforeExpirySeconds:
              estimatedTtl !== undefined
                ? Math.min(30, Math.max(5, Math.floor(estimatedTtl * 0.2)))
                : 30,
            rotatesOnRefresh: tokenKind === 'refresh_token',
          }),
        );
      }
    }

    // Form login detection: redirect-based, explicit form-login, or CSRF-protected cookie login without JSON token body
    if (
      obs.method === 'POST' &&
      LOGIN_ENDPOINT_PATH_REGEX.test(p) &&
      obs.tokenFieldPaths.length === 0 &&
      (obs.status === 302 ||
        obs.status === 303 ||
        /form[-_]?login/i.test(p) ||
        (obs.setCookieMetadata.length > 0 && Boolean(csrfProtection?.enabled)))
    ) {
      detectedMechanisms.add('form_login');
    }
  }

  // Merge signals from legacy AuthFlowModel if provided
  if (input.authFlowModel) {
    const fm = input.authFlowModel;
    if (fm.loginEndpoints[0] && !authEndpoints.login) {
      authEndpoints.login = fm.loginEndpoints[0];
    }
    if (fm.refreshEndpoints[0] && !authEndpoints.refresh) {
      authEndpoints.refresh = fm.refreshEndpoints[0];
    }
    if (fm.logoutEndpoints[0] && !authEndpoints.logout) {
      authEndpoints.logout = fm.logoutEndpoints[0];
    }
    for (const s of fm.strategies) {
      if (s === 'bearer_jwt') detectedMechanisms.add('bearer_jwt');
      else if (s === 'cookie_session') detectedMechanisms.add('cookie_session');
      else if (s === 'api_key') detectedMechanisms.add('api_key');
      else if (s === 'basic') detectedMechanisms.add('basic');
      else if (s === 'csrf_form') detectedMechanisms.add('csrf_form');
      else if (s === 'oauth2') detectedMechanisms.add('oauth2_client_credentials');
    }
    if (fm.csrfProtection.detected) {
      csrfProtection = {
        enabled: true,
        ...(fm.csrfProtection.headerName ? { headerName: fm.csrfProtection.headerName } : {}),
        ...(fm.csrfProtection.cookieName ? { cookieName: fm.csrfProtection.cookieName } : {}),
        ...(fm.csrfProtection.bodyField ? { fieldName: fm.csrfProtection.bodyField } : {}),
        ...(csrfProtection?.sourceEndpoint
          ? { sourceEndpoint: csrfProtection.sourceEndpoint }
          : {}),
      };
    }
  }

  if (sawAuthHeader && !sawBasicAuth && detectedMechanisms.size === 0) {
    detectedMechanisms.add('bearer_jwt');
  }
  if (sawCookieHeader && detectedMechanisms.size === 0) {
    detectedMechanisms.add('cookie_session');
  }
  if (
    sawApiKeyHeaderName &&
    !Array.from(tokensByKey.values()).some((t) => t.tokenKind === 'api_key')
  ) {
    tokensByKey.set(
      `apikey:${sawApiKeyHeaderName}`,
      TokenLifecycleMetadataSchema.parse({
        tokenKind: 'api_key',
        extractionLocation: 'header',
        extractionExpression: sawApiKeyHeaderName,
        injectionLocation: 'header',
        injectionTargetName: sawApiKeyHeaderName,
        injectionTemplate: '{{api_key}}',
      }),
    );
  }

  const mechanismsList =
    detectedMechanisms.size > 0
      ? Array.from(detectedMechanisms)
      : (['none'] as AuthMechanismType[]);
  const primaryMechanism = pickPrimaryMechanism(mechanismsList);
  if (
    (primaryMechanism === 'bearer_jwt' || detectedMechanisms.has('bearer_jwt')) &&
    !Array.from(tokensByKey.values()).some((t) => t.tokenKind === 'access_token')
  ) {
    tokensByKey.set(
      'bearer:access_token',
      TokenLifecycleMetadataSchema.parse({
        tokenKind: 'access_token',
        extractionLocation: 'header',
        extractionExpression: 'Authorization',
        injectionLocation: 'header',
        injectionTargetName: 'Authorization',
        injectionTemplate: 'Bearer {{access_token}}',
      }),
    );
  }
  const tokens = Array.from(tokensByKey.values());
  const hasRefreshToken =
    Boolean(authEndpoints.refresh) || tokens.some((t) => t.tokenKind === 'refresh_token');

  // Build per-endpoint AuthEndpointDependency map
  const depMap = new Map<
    string,
    {
      method: HttpMethod;
      normalizedPath: string;
      requiresAuth: boolean;
      authHeaderOrCookieNames: Set<string>;
      cookieSessionDependency: boolean;
      observedChallengeStatuses: Set<number>;
      wwwAuthenticateSchemes: Set<string>;
      requiredScopes: Set<string>;
      requiresCsrf: boolean;
    }
  >();

  const ensureDep = (method: HttpMethod, normalizedPath: string) => {
    const key = `${method}:${normalizedPath}`;
    let rec = depMap.get(key);
    if (!rec) {
      rec = {
        method,
        normalizedPath,
        requiresAuth: false,
        authHeaderOrCookieNames: new Set(),
        cookieSessionDependency: false,
        observedChallengeStatuses: new Set(),
        wwwAuthenticateSchemes: new Set(),
        requiredScopes: new Set(),
        requiresCsrf: false,
      };
      depMap.set(key, rec);
    }
    return rec;
  };

  for (const obs of input.observations) {
    const rec = ensureDep(obs.method, obs.normalizedPath);
    for (const h of obs.requestHeaderNames) {
      const lower = h.toLowerCase();
      if (lower === 'authorization' || lower === 'x-api-key' || lower === 'api-key') {
        rec.requiresAuth = true;
        rec.authHeaderOrCookieNames.add(h);
      } else if (lower === 'cookie') {
        rec.requiresAuth = true;
        rec.cookieSessionDependency = true;
        rec.authHeaderOrCookieNames.add('Cookie');
      } else if (/^(?:x-csrf-token|x-xsrf-token|csrf-token)$/i.test(lower)) {
        rec.requiresCsrf = true;
        rec.authHeaderOrCookieNames.add(h);
      }
    }
    if (obs.status === 401 || obs.status === 403) {
      rec.requiresAuth = true;
      rec.observedChallengeStatuses.add(obs.status);
    }
    if (obs.wwwAuthenticate) {
      for (const s of obs.wwwAuthenticate
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)) {
        rec.wwwAuthenticateSchemes.add(s);
      }
    }
    if (obs.oauthSignals?.scopes) {
      for (const scope of obs.oauthSignals.scopes) {
        rec.requiredScopes.add(scope);
      }
    }
  }

  if (input.endpointInventory) {
    for (const ep of input.endpointInventory.endpoints) {
      const rec = ensureDep(ep.method, ep.normalizedPath);
      if (ep.requiresAuth) {
        rec.requiresAuth = true;
      }
      for (const s of ep.authSchemes) {
        if (/cookie/i.test(s)) {
          rec.cookieSessionDependency = true;
        }
      }
    }
  }

  const endpointDependencies: AuthEndpointDependency[] = Array.from(depMap.values()).map((rec) => {
    const isAuthEndpoint =
      rec.normalizedPath === authEndpoints.login ||
      rec.normalizedPath === authEndpoints.token ||
      rec.normalizedPath === authEndpoints.refresh ||
      rec.normalizedPath === authEndpoints.authorize ||
      rec.normalizedPath === authEndpoints.csrf;

    const requiredTokenKinds: TokenKind[] = [];
    if (rec.requiresAuth && !isAuthEndpoint) {
      if (rec.cookieSessionDependency || sawHttpOnlyCookie || sawBffSession) {
        requiredTokenKinds.push('session_cookie');
      }
      if (sawBearerAuth || sawAuthHeader || tokens.some((t) => t.tokenKind === 'access_token')) {
        if (!rec.cookieSessionDependency || sawBearerAuth) {
          requiredTokenKinds.push('access_token');
        }
      }
      if (sawApiKeyHeaderName && !requiredTokenKinds.length) {
        requiredTokenKinds.push('api_key');
      }
      if (rec.requiresCsrf) {
        requiredTokenKinds.push('csrf_token');
      }
    }

    const refreshBehavior: AuthEndpointDependency['refreshBehavior'] =
      !rec.requiresAuth || isAuthEndpoint
        ? 'none'
        : sawBffSession
          ? 'bff_session'
          : hasRefreshToken
            ? 'refresh_token'
            : authEndpoints.login || authEndpoints.token
              ? 'reauthenticate'
              : 'none';

    const authScheme =
      Array.from(rec.wwwAuthenticateSchemes)[0] ??
      (rec.cookieSessionDependency
        ? 'Cookie'
        : sawBasicAuth
          ? 'Basic'
          : sawApiKeyHeaderName
            ? 'ApiKey'
            : rec.requiresAuth
              ? 'Bearer'
              : undefined);

    const tokenSource =
      authEndpoints.token ?? authEndpoints.login ?? authEndpoints.authorize ?? undefined;

    return AuthEndpointDependencySchema.parse({
      endpointId: makeEndpointId(rec.method, rec.normalizedPath),
      method: rec.method,
      normalizedPath: rec.normalizedPath,
      requiresAuth: rec.requiresAuth && !isAuthEndpoint,
      ...(authScheme ? { authScheme } : {}),
      ...(tokenSource && rec.requiresAuth && !isAuthEndpoint ? { tokenSource } : {}),
      requiredTokenKinds: Array.from(new Set(requiredTokenKinds)),
      requiredScopes: Array.from(rec.requiredScopes),
      authHeaderOrCookieNames: Array.from(rec.authHeaderOrCookieNames),
      cookieSessionDependency: rec.cookieSessionDependency,
      refreshBehavior,
      observedChallengeStatuses: Array.from(rec.observedChallengeStatuses).sort((a, b) => a - b),
      wwwAuthenticateSchemes: Array.from(rec.wwwAuthenticateSchemes),
      requiresCsrf: rec.requiresCsrf,
      canTriggerReauth: rec.requiresAuth && !isAuthEndpoint && refreshBehavior !== 'none',
      verificationStatus: 'discovered',
      confidence: rec.observedChallengeStatuses.size > 0 ? 0.92 : 0.8,
    });
  });

  // Synthesize default requiredSecretRefs when auth is detected and none were supplied
  const secretRefs: SecretReference[] = [
    ...(input.requiredSecretRefs ?? []),
    ...(input.authFlowModel?.requiredSecretRefs ?? []),
  ];
  const seenSecretNames = new Set(secretRefs.map((s) => s.name));
  const addDefaultSecretRef = (name: string, key: string, description: string): void => {
    if (!seenSecretNames.has(name)) {
      seenSecretNames.add(name);
      secretRefs.push({ name, source: 'env', key, required: true, description });
    }
  };

  if (primaryMechanism !== 'none' && secretRefs.length === 0) {
    if (
      primaryMechanism === 'oauth2_client_credentials' ||
      primaryMechanism === 'oauth2_authorization_code_pkce' ||
      primaryMechanism === 'oidc'
    ) {
      addDefaultSecretRef('oauth-client-id', 'APE_AUTH_CLIENT_ID', 'OAuth 2.0 / OIDC client_id');
      addDefaultSecretRef(
        'oauth-client-secret',
        'APE_AUTH_CLIENT_SECRET',
        'OAuth 2.0 / OIDC client_secret',
      );
    } else if (primaryMechanism === 'api_key') {
      addDefaultSecretRef('api-key', 'APE_AUTH_API_KEY', 'API key secret reference');
    } else {
      addDefaultSecretRef('auth-username', 'APE_AUTH_USERNAME', 'Test account username');
      addDefaultSecretRef('auth-password', 'APE_AUTH_PASSWORD', 'Test account password');
    }
  }

  const profileId = `authprof-${input.applicationId}-${createHash('sha256')
    .update(`${input.applicationId}:${environment}:${primaryMechanism}:${tokens.length}`)
    .digest('hex')
    .slice(0, 8)}`;

  const profile = AuthenticationProfileSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: profileId,
    applicationId: input.applicationId,
    environment,
    primaryMechanism,
    detectedMechanisms: mechanismsList,
    allowedOrigins: Array.from(allowedOrigins),
    idpOrigins: Array.from(idpOrigins),
    authEndpoints,
    tokens,
    ...(csrfProtection ? { csrfProtection } : {}),
    endpointDependencies,
    sessionIsolation: input.sessionIsolation ?? 'per_vu_isolated',
    failurePolicy: {
      failClosed: true,
      reauthOnStatuses: [401],
      maxReauthRetriesPerIteration: 1,
      abortVuOnAuthFailure: true,
    },
    requiredSecretRefs: secretRefs,
    approvalRequiredForLiveAuth: true,
    confidence: input.observations.length > 0 ? 0.9 : 0.65,
    evidence: [
      EvidenceReferenceSchema.parse({
        id: `ev-${profileId}`,
        type: 'analysis_note',
        source: 'auth-traffic-observer',
        summary: `Analyzed ${input.observations.length} sanitized auth observation(s): primary=${primaryMechanism}, tokens=${tokens.length}, protectedEndpoints=${endpointDependencies.filter((d) => d.requiresAuth).length}`,
        capturedAt: now,
      }),
    ],
    generatedAt: now,
    updatedAt: now,
  });

  // Final defense-in-depth secret guard
  const serialized = JSON.stringify(profile);
  const leaked = detectUnredactedSecrets(serialized);
  if (leaked.length > 0) {
    throw new ValidationError(
      `Refused to emit AuthenticationProfile containing potential raw secrets: ${leaked.join(', ')}`,
      { matchedPatterns: leaked },
    );
  }
  assertNoRawSecretsInSerializedData(profile, `AuthenticationProfile(${profile.id})`);

  return profile;
}

/**
 * Local-first store for sanitized AuthenticationProfile artifacts under
 * `artifacts/<appId>/auth/auth-profile.json`.
 */
export class AuthProfileStore {
  private readonly workspaceRoot: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
  }

  public getProfilePath(applicationId: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'auth', 'auth-profile.json');
  }

  public async saveProfile(profile: AuthenticationProfile): Promise<string> {
    const validated = AuthenticationProfileSchema.parse(profile);
    const serialized = JSON.stringify(validated);
    const leaked = detectUnredactedSecrets(serialized);
    if (leaked.length > 0) {
      throw new ValidationError(
        `Refused to persist AuthenticationProfile with unredacted secret patterns: ${leaked.join(', ')}`,
        { matchedPatterns: leaked, profileId: validated.id },
      );
    }
    assertNoRawSecretsInSerializedData(validated, `AuthProfileStore(${validated.id})`);

    const filePath = this.getProfilePath(validated.applicationId);
    await mkdir(join(this.workspaceRoot, 'artifacts', validated.applicationId, 'auth'), {
      recursive: true,
    });
    await atomicWriteJson(filePath, validated);
    return filePath;
  }

  public async loadProfile(applicationId: string): Promise<AuthenticationProfile | null> {
    const raw = await safeReadText(this.getProfilePath(applicationId));
    if (raw === null) {
      return null;
    }
    return AuthenticationProfileSchema.parse(JSON.parse(raw));
  }
}
