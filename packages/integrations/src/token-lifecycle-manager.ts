import {
  REDACTED_PLACEHOLDER,
  redactSensitiveText,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApeError,
  type AuthenticationProfile,
  type SecretReference,
  type TokenLifecycleMetadata,
} from '@ape/shared';
import { evaluateJsonPath } from './correlation-engine.js';
import { inspectJwtStructureInMemory } from './har-discovery.js';

export interface TokenLifecycleManagerOptions {
  readonly profile: AuthenticationProfile;
  readonly baseUrl: string;
  readonly policyEngine: PolicyEngine;
  readonly secretProvider: LocalSecretProvider;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly defaultTokenTtlSeconds?: number;
  readonly requestTimeoutMs?: number;
  readonly extraAllowedDomains?: string[];
}

export interface RedactedSessionSnapshot {
  readonly sessionKey: string;
  readonly authenticated: boolean;
  readonly hasAccessToken: boolean;
  readonly hasRefreshToken: boolean;
  readonly hasCsrfToken: boolean;
  readonly cookieNames: string[];
  readonly expiresAtIso?: string;
  readonly refreshCount: number;
  readonly reauthCount: number;
  readonly lastAuthenticatedAtIso?: string;
}

export interface TokenLifecycleDiagnostics {
  readonly applicationId: string;
  readonly environment: string;
  readonly primaryMechanism: AuthenticationProfile['primaryMechanism'];
  readonly sessionIsolation: AuthenticationProfile['sessionIsolation'];
  readonly activeSessionCount: number;
  readonly disposed: boolean;
  readonly sessions: RedactedSessionSnapshot[];
}

interface InternalCookieEntry {
  readonly name: string;
  readonly value: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly path?: string;
}

interface InternalSessionBucket {
  readonly sessionKey: string;
  accessToken?: string;
  refreshToken?: string;
  csrfToken?: string;
  apiKey?: string;
  basicHeader?: string;
  readonly cookies: Map<string, InternalCookieEntry>;
  expiresAtMs?: number;
  refreshBeforeExpirySeconds: number;
  refreshCount: number;
  reauthCount: number;
  lastAuthenticatedAtMs?: number;
}

function extractSetCookieHeadersFromResponse(res: Response): string[] {
  const headersObj = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headersObj.getSetCookie === 'function') {
    const list = headersObj.getSetCookie();
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function parseSetCookiePair(rawHeader: string): InternalCookieEntry | null {
  const parts = rawHeader
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const first = parts[0];
  if (!first) {
    return null;
  }
  const eqIdx = first.indexOf('=');
  if (eqIdx <= 0) {
    return null;
  }
  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) {
    return null;
  }
  let httpOnly = false;
  let secure = false;
  let path: string | undefined;
  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    if (!attr) continue;
    const attrEq = attr.indexOf('=');
    const k = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
    const v = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';
    if (k === 'httponly') httpOnly = true;
    else if (k === 'secure') secure = true;
    else if (k === 'path' && v) path = v;
  }
  return {
    name,
    value,
    httpOnly,
    secure,
    ...(path ? { path } : {}),
  };
}

function extractNumericExpiresIn(parsedBody: unknown): number | undefined {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return undefined;
  }
  const queue: Record<string, unknown>[] = [parsedBody as Record<string, unknown>];
  let depth = 0;
  while (queue.length > 0 && depth < 4) {
    const nextQueue: Record<string, unknown>[] = [];
    for (const obj of queue) {
      for (const [k, v] of Object.entries(obj)) {
        if (/^(?:expires[_-]?in|ttl|ttl[_-]?seconds)$/i.test(k)) {
          const num = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
          if (Number.isFinite(num) && num > 0) {
            return Math.round(num);
          }
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          nextQueue.push(v as Record<string, unknown>);
        }
      }
    }
    queue.length = 0;
    queue.push(...nextQueue);
    depth += 1;
  }
  return undefined;
}

/**
 * Strictly in-memory token and session lifecycle manager.
 *
 * Security invariants:
 * - Raw tokens and cookies live ONLY in private in-memory Maps; never written to disk.
 * - `toJSON()`, `toString()`, `getRedactedDiagnostics()`, and thrown errors NEVER contain raw tokens.
 * - Every outbound request is gated by `PolicyEngine.assertAuthOriginAllowed`.
 * - Enforces per-VU session isolation by default (`${appId}:${env}:${vuId}`).
 * - Single-flight refresh coalescing per `sessionKey` prevents refresh stampedes.
 * - Fails closed with `ApeError('AUTH_FAIL_CLOSED')` when auth/refresh fails.
 */
export class TokenLifecycleManager {
  private readonly profile: AuthenticationProfile;
  private readonly baseUrl: string;
  private readonly policyEngine: PolicyEngine;
  private readonly secretProvider: LocalSecretProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly defaultTokenTtlSeconds: number;
  private readonly requestTimeoutMs: number;
  private readonly extraAllowedDomains: string[];

  private readonly sessions = new Map<string, InternalSessionBucket>();
  private readonly inFlightRefresh = new Map<string, Promise<RedactedSessionSnapshot>>();
  private disposed = false;

  public constructor(options: TokenLifecycleManagerOptions) {
    this.profile = options.profile;
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.policyEngine = options.policyEngine;
    this.secretProvider = options.secretProvider;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.defaultTokenTtlSeconds = options.defaultTokenTtlSeconds ?? 300;
    this.requestTimeoutMs = Math.min(
      options.requestTimeoutMs ?? 15000,
      options.policyEngine.getConfig().maxTaskTimeoutMs,
    );
    this.extraAllowedDomains = [...(options.extraAllowedDomains ?? [])];
  }

  private async fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    const parentSignal = init.signal;
    const onParentAbort = (): void => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        controller.abort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    try {
      return await this.fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  public resolveSessionKey(vuId: string): string {
    if (this.profile.sessionIsolation === 'shared_setup_token') {
      return `${this.profile.applicationId}:${this.profile.environment}:shared`;
    }
    return `${this.profile.applicationId}:${this.profile.environment}:${vuId}`;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: 'TokenLifecycleManager has been disposed; refusing to issue or attach tokens.',
      });
    }
  }

  private assertOutboundOrigin(url: string, isTokenBearingRequest: boolean): void {
    this.policyEngine.assertAuthOriginAllowed({
      url,
      appBaseUrl: this.baseUrl,
      allowedAuthOrigins: [...this.profile.allowedOrigins, ...this.profile.idpOrigins],
      ...(this.extraAllowedDomains.length > 0
        ? { extraAllowedDomains: this.extraAllowedDomains }
        : {}),
      isTokenBearingRequest,
    });
  }

  private getOrCreateBucket(sessionKey: string): InternalSessionBucket {
    let bucket = this.sessions.get(sessionKey);
    if (!bucket) {
      const accessMeta = this.findTokenMeta('access_token');
      bucket = {
        sessionKey,
        cookies: new Map<string, InternalCookieEntry>(),
        refreshBeforeExpirySeconds: accessMeta?.refreshBeforeExpirySeconds ?? 30,
        refreshCount: 0,
        reauthCount: 0,
      };
      this.sessions.set(sessionKey, bucket);
    }
    return bucket;
  }

  private findTokenMeta(
    kind: TokenLifecycleMetadata['tokenKind'],
  ): TokenLifecycleMetadata | undefined {
    return this.profile.tokens.find((t) => t.tokenKind === kind);
  }

  private toRedactedSnapshot(bucket: InternalSessionBucket): RedactedSessionSnapshot {
    return {
      sessionKey: bucket.sessionKey,
      authenticated: Boolean(
        bucket.accessToken || bucket.apiKey || bucket.basicHeader || bucket.cookies.size > 0,
      ),
      hasAccessToken: Boolean(bucket.accessToken),
      hasRefreshToken: Boolean(bucket.refreshToken),
      hasCsrfToken: Boolean(bucket.csrfToken),
      cookieNames: Array.from(bucket.cookies.keys()).sort(),
      ...(bucket.expiresAtMs !== undefined
        ? { expiresAtIso: new Date(bucket.expiresAtMs).toISOString() }
        : {}),
      refreshCount: bucket.refreshCount,
      reauthCount: bucket.reauthCount,
      ...(bucket.lastAuthenticatedAtMs !== undefined
        ? { lastAuthenticatedAtIso: new Date(bucket.lastAuthenticatedAtMs).toISOString() }
        : {}),
    };
  }

  private async resolveSecretByPattern(pattern: RegExp): Promise<string | undefined> {
    const ref = this.profile.requiredSecretRefs.find(
      (r) => pattern.test(r.name) || pattern.test(r.key),
    );
    if (!ref) {
      return undefined;
    }
    const handle = await this.secretProvider.resolveRef(ref);
    return handle.revealForTransportOnly();
  }

  private async resolveAllSecrets(): Promise<{
    username?: string;
    password?: string;
    clientId?: string;
    clientSecret?: string;
    apiKey?: string;
    staticToken?: string;
    missingRequired: string[];
  }> {
    const missingRequired: string[] = [];
    const checkRequired = async (ref: SecretReference): Promise<string | undefined> => {
      const h = await this.secretProvider.resolveRef(ref);
      const val = h.revealForTransportOnly();
      if (!val && ref.required) {
        missingRequired.push(ref.name);
      }
      return val;
    };

    for (const ref of this.profile.requiredSecretRefs) {
      await checkRequired(ref);
    }

    const username = await this.resolveSecretByPattern(/user|email|login/i);
    const password = await this.resolveSecretByPattern(/pass|pwd/i);
    const clientId = await this.resolveSecretByPattern(/client[_-]?id/i);
    const clientSecret = await this.resolveSecretByPattern(/client[_-]?secret/i);
    const apiKey = await this.resolveSecretByPattern(/api[_-]?key/i);
    const staticToken = await this.resolveSecretByPattern(
      /(?:^|[._-])(?:token|access[_-]?token|bearer[_-]?token)$/i,
    );

    return {
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(staticToken !== undefined ? { staticToken } : {}),
      missingRequired,
    };
  }

  private ingestResponseIntoBucket(
    bucket: InternalSessionBucket,
    res: Response,
    rawBodyText: string,
  ): void {
    // 1. Capture Set-Cookie headers (including HttpOnly server-managed cookies)
    for (const sc of extractSetCookieHeadersFromResponse(res)) {
      const parsedCookie = parseSetCookiePair(sc);
      if (parsedCookie) {
        bucket.cookies.set(parsedCookie.name, parsedCookie);
        if (
          this.profile.csrfProtection?.cookieName &&
          parsedCookie.name === this.profile.csrfProtection.cookieName
        ) {
          bucket.csrfToken = parsedCookie.value;
        }
      }
    }

    // 2. Parse JSON body if applicable
    let parsedJson: unknown;
    const trimmed = rawBodyText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsedJson = JSON.parse(trimmed) as unknown;
      } catch {
        parsedJson = undefined;
      }
    }

    let discoveredTtlSeconds: number | undefined;

    // 3. Apply discovered TokenLifecycleMetadata extractors
    for (const tokenMeta of this.profile.tokens) {
      let extracted: string | undefined;
      if (tokenMeta.extractionLocation === 'json_body' && parsedJson !== undefined) {
        extracted = evaluateJsonPath(parsedJson, tokenMeta.extractionExpression);
      } else if (tokenMeta.extractionLocation === 'header') {
        extracted = res.headers.get(tokenMeta.extractionExpression) ?? undefined;
      } else if (tokenMeta.extractionLocation === 'cookie') {
        extracted = bucket.cookies.get(tokenMeta.extractionExpression)?.value;
      } else if (tokenMeta.extractionLocation === 'regex_body') {
        try {
          const m = new RegExp(tokenMeta.extractionExpression).exec(rawBodyText);
          extracted = m?.[1];
        } catch {
          extracted = undefined;
        }
      }

      if (!extracted) {
        continue;
      }

      if (tokenMeta.tokenKind === 'access_token') {
        bucket.accessToken = extracted;
        const jwtMeta = inspectJwtStructureInMemory(extracted);
        discoveredTtlSeconds =
          discoveredTtlSeconds ?? jwtMeta?.estimatedTtlSeconds ?? tokenMeta.estimatedTtlSeconds;
        bucket.refreshBeforeExpirySeconds = tokenMeta.refreshBeforeExpirySeconds;
      } else if (tokenMeta.tokenKind === 'refresh_token') {
        bucket.refreshToken = extracted;
      } else if (tokenMeta.tokenKind === 'csrf_token') {
        bucket.csrfToken = extracted;
      } else if (tokenMeta.tokenKind === 'api_key') {
        bucket.apiKey = extracted;
      }
    }

    // 3b. Standard JSON token fallback when auth profile came from passive discovery without live login body samples
    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const obj = parsedJson as Record<string, unknown>;
      if (!bucket.accessToken) {
        for (const key of ['access_token', 'accessToken', 'token', 'id_token', 'jwt']) {
          const val = obj[key];
          if (typeof val === 'string' && val.length > 0) {
            bucket.accessToken = val;
            const jwtMeta = inspectJwtStructureInMemory(val);
            discoveredTtlSeconds = discoveredTtlSeconds ?? jwtMeta?.estimatedTtlSeconds;
            break;
          }
        }
      }
      if (!bucket.refreshToken) {
        for (const key of ['refresh_token', 'refreshToken']) {
          const val = obj[key];
          if (typeof val === 'string' && val.length > 0) {
            bucket.refreshToken = val;
            break;
          }
        }
      }
      if (!bucket.csrfToken) {
        for (const key of ['csrfToken', 'csrf_token', '_csrf']) {
          const val = obj[key];
          if (typeof val === 'string' && val.length > 0) {
            bucket.csrfToken = val;
            break;
          }
        }
      }
    }

    // 4. Fallback TTL from response body `expires_in` or default bounded lifetime
    const bodyTtl = extractNumericExpiresIn(parsedJson);
    const effectiveTtl = bodyTtl ?? discoveredTtlSeconds ?? this.defaultTokenTtlSeconds;
    const now = this.nowMs();
    bucket.expiresAtMs = now + effectiveTtl * 1000;
    bucket.lastAuthenticatedAtMs = now;
  }

  private resolveEndpointUrl(pathOrUrl: string): string {
    if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) {
      return pathOrUrl;
    }
    return `${this.baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  }

  /**
   * Authenticates a VU session from scratch using the discovered AuthenticationProfile
   * and LocalSecretProvider. Fails closed with `ApeError('AUTH_FAIL_CLOSED')` on error.
   */
  public async authenticateSession(vuId: string): Promise<RedactedSessionSnapshot> {
    this.assertNotDisposed();
    const sessionKey = this.resolveSessionKey(vuId);
    const bucket = this.getOrCreateBucket(sessionKey);

    if (this.profile.primaryMechanism === 'none') {
      return this.toRedactedSnapshot(bucket);
    }

    const secrets = await this.resolveAllSecrets();
    if (secrets.missingRequired.length > 0) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: `Authentication failed closed: missing required secret reference(s): ${secrets.missingRequired.join(', ')}`,
        details: { sessionKey, missingRequired: secrets.missingRequired },
      });
    }

    // Static header-based mechanisms (API key / Basic)
    if (this.profile.primaryMechanism === 'api_key') {
      if (!secrets.apiKey) {
        throw new ApeError({
          code: 'AUTH_FAIL_CLOSED',
          message: 'Authentication failed closed: API key secret is unavailable.',
          details: { sessionKey },
        });
      }
      bucket.apiKey = secrets.apiKey;
      bucket.lastAuthenticatedAtMs = this.nowMs();
      bucket.expiresAtMs = this.nowMs() + this.defaultTokenTtlSeconds * 1000;
      return this.toRedactedSnapshot(bucket);
    }

    if (this.profile.primaryMechanism === 'basic') {
      if (!secrets.username || !secrets.password) {
        throw new ApeError({
          code: 'AUTH_FAIL_CLOSED',
          message: 'Authentication failed closed: Basic auth username/password unavailable.',
          details: { sessionKey },
        });
      }
      bucket.basicHeader = `Basic ${Buffer.from(`${secrets.username}:${secrets.password}`).toString('base64')}`;
      bucket.lastAuthenticatedAtMs = this.nowMs();
      bucket.expiresAtMs = this.nowMs() + this.defaultTokenTtlSeconds * 1000;
      return this.toRedactedSnapshot(bucket);
    }

    // Static pre-provisioned bearer/JWT token (e.g. configured via /credentials configure --token)
    if (
      this.profile.primaryMechanism === 'bearer_jwt' &&
      secrets.staticToken &&
      !this.profile.authEndpoints.login &&
      !this.profile.authEndpoints.token
    ) {
      bucket.accessToken = secrets.staticToken;
      const jwtMeta = inspectJwtStructureInMemory(secrets.staticToken);
      const ttlSec = jwtMeta?.estimatedTtlSeconds ?? this.defaultTokenTtlSeconds;
      bucket.lastAuthenticatedAtMs = this.nowMs();
      bucket.expiresAtMs = this.nowMs() + ttlSec * 1000;
      return this.toRedactedSnapshot(bucket);
    }

    // Optional CSRF pre-fetch
    if (this.profile.csrfProtection?.enabled && this.profile.authEndpoints.csrf) {
      const csrfUrl = this.resolveEndpointUrl(this.profile.authEndpoints.csrf);
      this.assertOutboundOrigin(csrfUrl, false);
      const csrfRes = await this.fetchWithTimeout(csrfUrl, { method: 'GET' });
      const csrfBody = await csrfRes.text();
      if (csrfRes.ok) {
        this.ingestResponseIntoBucket(bucket, csrfRes, csrfBody);
      }
    }

    const authEndpointPath =
      this.profile.primaryMechanism === 'oauth2_client_credentials' ||
      this.profile.primaryMechanism === 'oauth2_password' ||
      this.profile.primaryMechanism === 'oauth2_authorization_code_pkce' ||
      this.profile.primaryMechanism === 'oidc'
        ? (this.profile.authEndpoints.token ?? this.profile.authEndpoints.login)
        : (this.profile.authEndpoints.login ?? this.profile.authEndpoints.token);

    if (!authEndpointPath) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: `Authentication failed closed: no login or token endpoint discovered for mechanism "${this.profile.primaryMechanism}".`,
        details: { sessionKey, mechanism: this.profile.primaryMechanism },
      });
    }

    const authUrl = this.resolveEndpointUrl(authEndpointPath);
    this.assertOutboundOrigin(authUrl, false);

    const headers: Record<string, string> = {};
    if (bucket.cookies.size > 0) {
      headers['Cookie'] = Array.from(bucket.cookies.values())
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
    }
    if (bucket.csrfToken && this.profile.csrfProtection?.headerName) {
      headers[this.profile.csrfProtection.headerName] = bucket.csrfToken;
    }

    let body: string;
    if (this.profile.primaryMechanism === 'oauth2_client_credentials') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const form = new URLSearchParams({ grant_type: 'client_credentials' });
      if (secrets.clientId) form.set('client_id', secrets.clientId);
      if (secrets.clientSecret) form.set('client_secret', secrets.clientSecret);
      body = form.toString();
    } else if (this.profile.primaryMechanism === 'oauth2_password') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const form = new URLSearchParams({ grant_type: 'password' });
      if (secrets.username) form.set('username', secrets.username);
      if (secrets.password) form.set('password', secrets.password);
      if (secrets.clientId) form.set('client_id', secrets.clientId);
      if (secrets.clientSecret) form.set('client_secret', secrets.clientSecret);
      body = form.toString();
    } else if (this.profile.primaryMechanism === 'form_login') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const form = new URLSearchParams();
      if (secrets.username) form.set('username', secrets.username);
      if (secrets.password) form.set('password', secrets.password);
      if (bucket.csrfToken && this.profile.csrfProtection?.fieldName) {
        form.set(this.profile.csrfProtection.fieldName, bucket.csrfToken);
      }
      body = form.toString();
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        username: secrets.username ?? '',
        password: secrets.password ?? '',
        ...(secrets.clientId ? { client_id: secrets.clientId } : {}),
        ...(secrets.clientSecret ? { client_secret: secrets.clientSecret } : {}),
      });
    }

    const res = await this.fetchWithTimeout(authUrl, {
      method: 'POST',
      headers,
      body,
    });
    const text = await res.text();

    if (res.status < 200 || res.status >= 400) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: `Authentication endpoint returned HTTP ${res.status} (${redactSensitiveText(text).value.slice(0, 120)})`,
        details: { sessionKey, status: res.status },
      });
    }

    this.ingestResponseIntoBucket(bucket, res, text);

    const expectsAccessToken = this.profile.tokens.some((t) => t.tokenKind === 'access_token');
    const expectsCookie = this.profile.tokens.some((t) => t.tokenKind === 'session_cookie');

    if (
      (expectsAccessToken && !bucket.accessToken) ||
      (expectsCookie && bucket.cookies.size === 0) ||
      (!bucket.accessToken && bucket.cookies.size === 0)
    ) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message:
          'Authentication failed closed: login/token response did not yield expected access token or session cookie.',
        details: { sessionKey, status: res.status },
      });
    }

    return this.toRedactedSnapshot(bucket);
  }

  /**
   * Executes the refresh token workflow with single-flight coalescing per `sessionKey`
   * so concurrent requests for the same session never cause a refresh stampede.
   */
  public async refreshSession(vuId: string): Promise<RedactedSessionSnapshot> {
    this.assertNotDisposed();
    const sessionKey = this.resolveSessionKey(vuId);
    const existingFlight = this.inFlightRefresh.get(sessionKey);
    if (existingFlight) {
      return existingFlight;
    }

    const flight = this.doRefreshSession(sessionKey).finally(() => {
      this.inFlightRefresh.delete(sessionKey);
    });
    this.inFlightRefresh.set(sessionKey, flight);
    return flight;
  }

  private async doRefreshSession(sessionKey: string): Promise<RedactedSessionSnapshot> {
    const bucket = this.sessions.get(sessionKey);
    const refreshEndpoint = this.profile.authEndpoints.refresh ?? this.profile.authEndpoints.token;

    if (!bucket || !refreshEndpoint || !bucket.refreshToken) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message:
          'Token refresh failed closed: no refresh endpoint or active refresh token available.',
        details: { sessionKey },
      });
    }

    const refreshUrl = this.resolveEndpointUrl(refreshEndpoint);
    this.assertOutboundOrigin(refreshUrl, true);

    const refreshMeta = this.findTokenMeta('refresh_token');
    const refreshFieldName = refreshMeta?.injectionTargetName ?? 'refresh_token';
    const isOAuthTokenEndpoint =
      refreshEndpoint === this.profile.authEndpoints.token &&
      refreshEndpoint !== this.profile.authEndpoints.refresh;

    const headers: Record<string, string> = {};
    if (bucket.cookies.size > 0) {
      headers['Cookie'] = Array.from(bucket.cookies.values())
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
    }

    let body: string;
    if (isOAuthTokenEndpoint) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        [refreshFieldName]: bucket.refreshToken,
      });
      const secrets = await this.resolveAllSecrets();
      if (secrets.clientId) form.set('client_id', secrets.clientId);
      if (secrets.clientSecret) form.set('client_secret', secrets.clientSecret);
      body = form.toString();
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ [refreshFieldName]: bucket.refreshToken });
    }

    const res = await this.fetchWithTimeout(refreshUrl, {
      method: 'POST',
      headers,
      body,
    });
    const text = await res.text();

    if (res.status < 200 || res.status >= 400) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: `Token refresh failed closed with HTTP ${res.status}`,
        details: { sessionKey, status: res.status },
      });
    }

    const prevToken = bucket.accessToken;
    bucket.accessToken = undefined;
    this.ingestResponseIntoBucket(bucket, res, text);

    if (!bucket.accessToken && bucket.cookies.size === 0) {
      bucket.accessToken = undefined;
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message:
          'Token refresh failed closed: refresh response did not return a valid token or cookie.',
        details: { sessionKey, hadPriorToken: Boolean(prevToken) },
      });
    }

    bucket.refreshCount += 1;
    return this.toRedactedSnapshot(bucket);
  }

  private isSessionExpiringSoon(bucket: InternalSessionBucket): boolean {
    if (bucket.expiresAtMs === undefined) {
      return false;
    }
    const leadMs = bucket.refreshBeforeExpirySeconds * 1000;
    return this.nowMs() >= bucket.expiresAtMs - leadMs;
  }

  private buildHeadersFromBucket(bucket: InternalSessionBucket): Record<string, string> {
    const headers: Record<string, string> = {};
    const accessMeta = this.findTokenMeta('access_token');
    const apiKeyMeta = this.findTokenMeta('api_key');

    if (bucket.accessToken) {
      const targetName = accessMeta?.injectionTargetName ?? 'Authorization';
      const template = accessMeta?.injectionTemplate ?? 'Bearer {{access_token}}';
      headers[targetName] = template.replace(/\{\{[^}]+\}\}/g, bucket.accessToken);
    } else if (bucket.basicHeader) {
      headers['Authorization'] = bucket.basicHeader;
    } else if (bucket.apiKey) {
      const targetName = apiKeyMeta?.injectionTargetName ?? 'X-API-Key';
      headers[targetName] = bucket.apiKey;
    }

    if (bucket.cookies.size > 0) {
      headers['Cookie'] = Array.from(bucket.cookies.values())
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
    }

    if (bucket.csrfToken && this.profile.csrfProtection?.headerName) {
      headers[this.profile.csrfProtection.headerName] = bucket.csrfToken;
    }

    return headers;
  }

  /**
   * Returns outbound authentication headers/cookies for a VU request after enforcing
   * origin safety and performing proactive refresh or initial authentication as needed.
   */
  public async getAuthHeadersForRequest(params: {
    vuId: string;
    targetUrl: string;
  }): Promise<Record<string, string>> {
    this.assertNotDisposed();
    this.assertOutboundOrigin(params.targetUrl, true);

    if (this.profile.primaryMechanism === 'none') {
      return {};
    }

    const sessionKey = this.resolveSessionKey(params.vuId);
    let bucket = this.sessions.get(sessionKey);

    if (
      !bucket ||
      (!bucket.accessToken && !bucket.apiKey && !bucket.basicHeader && bucket.cookies.size === 0)
    ) {
      await this.authenticateSession(params.vuId);
      bucket = this.sessions.get(sessionKey);
    } else if (this.isSessionExpiringSoon(bucket)) {
      const canRefresh = Boolean(
        bucket.refreshToken &&
        (this.profile.authEndpoints.refresh || this.profile.authEndpoints.token),
      );
      if (canRefresh) {
        await this.refreshSession(params.vuId);
      } else {
        await this.authenticateSession(params.vuId);
      }
      bucket = this.sessions.get(sessionKey);
    }

    if (!bucket) {
      throw new ApeError({
        code: 'AUTH_FAIL_CLOSED',
        message: 'Authentication failed closed: unable to establish VU session.',
        details: { sessionKey },
      });
    }

    return this.buildHeadersFromBucket(bucket);
  }

  /**
   * Executes an authenticated HTTP request with origin enforcement, cookie jar updates,
   * proactive expiry refresh, and bounded 401 refresh/reauthentication retry.
   */
  public async executeAuthenticatedFetch(params: {
    vuId: string;
    url: string;
    init?: RequestInit;
  }): Promise<Response> {
    this.assertNotDisposed();
    this.assertOutboundOrigin(params.url, true);

    const maxRetries = this.profile.failurePolicy.maxReauthRetriesPerIteration;
    const reauthStatuses = new Set(this.profile.failurePolicy.reauthOnStatuses);
    const sessionKey = this.resolveSessionKey(params.vuId);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const authHeaders = await this.getAuthHeadersForRequest({
        vuId: params.vuId,
        targetUrl: params.url,
      });

      const mergedHeaders = new Headers(params.init?.headers);
      for (const [k, v] of Object.entries(authHeaders)) {
        mergedHeaders.set(k, v);
      }

      const res = await this.fetchWithTimeout(params.url, {
        ...params.init,
        headers: mergedHeaders,
      });

      // Update server-managed cookies (including HttpOnly) from response
      const bucket = this.sessions.get(sessionKey);
      if (bucket) {
        for (const sc of extractSetCookieHeadersFromResponse(res)) {
          const parsedCookie = parseSetCookiePair(sc);
          if (parsedCookie) {
            bucket.cookies.set(parsedCookie.name, parsedCookie);
          }
        }
      }

      if (!reauthStatuses.has(res.status)) {
        return res;
      }

      if (attempt < maxRetries) {
        const currentBucket = this.sessions.get(sessionKey);
        const canRefresh = Boolean(
          currentBucket?.refreshToken &&
          (this.profile.authEndpoints.refresh || this.profile.authEndpoints.token),
        );
        if (canRefresh) {
          await this.refreshSession(params.vuId);
        } else {
          this.invalidateSession(sessionKey);
          await this.authenticateSession(params.vuId);
          const refreshedBucket = this.sessions.get(sessionKey);
          if (refreshedBucket) {
            refreshedBucket.reauthCount += 1;
          }
        }
        continue;
      }

      if (this.profile.failurePolicy.failClosed) {
        throw new ApeError({
          code: 'AUTH_FAIL_CLOSED',
          message: `Authenticated request failed closed with HTTP ${res.status} after ${maxRetries} refresh/reauthentication retry attempt(s).`,
          details: { sessionKey, status: res.status, maxRetries },
        });
      }
      return res;
    }

    throw new ApeError({
      code: 'AUTH_FAIL_CLOSED',
      message: 'Authenticated request failed closed unexpectedly.',
      details: { sessionKey },
    });
  }

  public invalidateSession(sessionKeyOrVuId: string): void {
    if (this.sessions.delete(sessionKeyOrVuId)) {
      return;
    }
    const resolved = this.resolveSessionKey(sessionKeyOrVuId);
    this.sessions.delete(resolved);
  }

  public clear(): void {
    for (const bucket of this.sessions.values()) {
      bucket.accessToken = undefined;
      bucket.refreshToken = undefined;
      bucket.csrfToken = undefined;
      bucket.apiKey = undefined;
      bucket.basicHeader = undefined;
      bucket.cookies.clear();
    }
    this.sessions.clear();
    this.inFlightRefresh.clear();
  }

  public dispose(): void {
    this.clear();
    this.disposed = true;
  }

  public getRedactedDiagnostics(): TokenLifecycleDiagnostics {
    return {
      applicationId: this.profile.applicationId,
      environment: this.profile.environment,
      primaryMechanism: this.profile.primaryMechanism,
      sessionIsolation: this.profile.sessionIsolation,
      activeSessionCount: this.sessions.size,
      disposed: this.disposed,
      sessions: Array.from(this.sessions.values()).map((b) => this.toRedactedSnapshot(b)),
    };
  }

  public toJSON(): TokenLifecycleDiagnostics {
    return this.getRedactedDiagnostics();
  }

  public toString(): string {
    return `TokenLifecycleManager(${this.profile.applicationId}:${this.profile.environment}, sessions=${this.sessions.size}, tokens=${REDACTED_PLACEHOLDER})`;
  }
}
