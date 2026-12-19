import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly timestamp: string;
}

export interface SyntheticTargetAppHandle {
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
  getRecordedRequests(): RecordedRequest[];
  resetRecordedRequests(): void;
  revokeRefreshTokens(): void;
  setForceRefreshFailure(force: boolean): void;
}

interface CatalogItem {
  readonly id: string;
  readonly name: string;
  readonly price: number;
}

interface SessionRecord {
  readonly user: string;
  readonly sessionId: string;
  readonly authKind: 'bearer' | 'jwt' | 'oauth2' | 'cookie' | 'httponly_cookie' | 'form_cookie';
  readonly expiresAtMs?: number;
}

interface RefreshRecord {
  readonly user: string;
  readonly sessionId: string;
  readonly authKind: 'bearer' | 'jwt' | 'oauth2';
}

const CATALOG_ITEMS: readonly CatalogItem[] = [
  { id: 'item-1', name: 'Widget A', price: 19.99 },
  { id: 'item-2', name: 'Widget B', price: 49.99 },
];

const EXPECTED_CSRF_TOKEN = 'synthetic-csrf-token-001';

function createSyntheticToken(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

export function createSyntheticJwt(params: {
  sub: string;
  sessionId: string;
  expiresInSeconds?: number;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + (params.expiresInSeconds ?? 60);
  const payload = Buffer.from(
    JSON.stringify({
      sub: params.sub,
      sid: params.sessionId,
      scope: 'read:catalog write:orders',
      iat,
      exp,
    }),
  ).toString('base64url');
  const signature = Buffer.from(`synthetic-sig-${randomBytes(8).toString('hex')}`).toString(
    'base64url',
  );
  return `${header}.${payload}.${signature}`;
}

function parseJwtPayload(token: string): { sub?: string; sid?: string; exp?: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record['sub'] === 'string' ? { sub: record['sub'] } : {}),
      ...(typeof record['sid'] === 'string' ? { sid: record['sid'] } : {}),
      ...(typeof record['exp'] === 'number' ? { exp: record['exp'] } : {}),
    };
  } catch {
    return null;
  }
}

function parseCookieHeader(rawHeader: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawHeader) {
    return map;
  }
  for (const part of rawHeader.split(';')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const name = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (name.length > 0) {
        map.set(name, val);
      }
    }
  }
  return map;
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      rejectBody(err);
    });
  });
}

function parseJsonOrFormBody(
  rawBody: string,
  contentType: string | undefined,
): Record<string, unknown> {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return {};
  }
  const normalizedCt = (contentType ?? '').toLowerCase();
  if (
    normalizedCt.includes('application/x-www-form-urlencoded') ||
    (!trimmed.startsWith('{') && trimmed.includes('='))
  ) {
    const params = new URLSearchParams(trimmed);
    const result: Record<string, unknown> = {};
    for (const [key, value] of params.entries()) {
      result[key] = value;
    }
    return result;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON and fall back to empty record
  }
  return {};
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    ...extraHeaders,
  });
  res.end(html);
}

function buildOpenApiSpec(): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Synthetic Storefront API',
      version: '1.0.0',
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'ape_session',
        },
        oauth2: {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: '/oauth/token',
              scopes: {
                'read:catalog': 'Read catalog items',
                'write:orders': 'Create orders',
              },
            },
            password: {
              tokenUrl: '/oauth/token',
              scopes: {
                'read:catalog': 'Read catalog items',
                'write:orders': 'Create orders',
              },
            },
          },
        },
      },
    },
    paths: {
      '/api/auth/login': {
        post: {
          summary: 'JSON login returning access and refresh tokens',
          responses: {
            '200': { description: 'Authenticated' },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/api/auth/refresh': {
        post: {
          summary: 'Rotate access and refresh tokens',
          responses: { '200': { description: 'Rotated' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/oauth/token': {
        post: {
          summary: 'OAuth 2.0 token endpoint',
          responses: {
            '200': { description: 'Token issued' },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/api/catalog': {
        get: {
          summary: 'List catalog items',
          responses: {
            '200': { description: 'Catalog list', content: { 'application/json': {} } },
          },
        },
      },
      '/api/catalog/{id}': {
        get: {
          summary: 'Get catalog item by ID',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Item detail' }, '404': { description: 'Not found' } },
        },
      },
      '/api/search': {
        get: {
          summary: 'Search catalog items by required query param q',
          parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Search results' },
            '400': { description: 'Missing q' },
          },
        },
      },
      '/api/profile': {
        get: {
          summary: 'Authenticated user profile',
          security: [{ bearerAuth: [] }, { cookieAuth: [] }],
          responses: { '200': { description: 'Profile' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/api/bff/me': {
        get: {
          summary: 'BFF profile protected by HttpOnly cookie',
          security: [{ cookieAuth: [] }],
          responses: {
            '200': { description: 'BFF profile' },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/api/cart': {
        get: {
          summary: 'Current user shopping cart',
          security: [{ bearerAuth: [] }, { cookieAuth: [] }],
          responses: { '200': { description: 'Cart' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/api/orders': {
        get: {
          summary: 'List user orders',
          security: [{ bearerAuth: [] }, { cookieAuth: [] }],
          responses: { '200': { description: 'Orders' }, '401': { description: 'Unauthorized' } },
        },
        post: {
          summary: 'Create a new order',
          security: [{ bearerAuth: [] }, { oauth2: ['write:orders'] }],
          responses: {
            '201': { description: 'Order created' },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/api/orders/{id}': {
        delete: {
          summary: 'Delete an order',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Deleted' }, '401': { description: 'Unauthorized' } },
        },
      },
    },
  };
}

/**
 * Starts a self-contained synthetic HTTP target application bound to `127.0.0.1` port `0`.
 * Uses exclusively Node's built-in `node:http` and synthetic local tokens/sessions.
 */
export async function startSyntheticTargetApp(): Promise<SyntheticTargetAppHandle> {
  const recordedRequests: RecordedRequest[] = [];
  const accessTokens = new Map<string, SessionRecord>();
  const refreshTokens = new Map<string, RefreshRecord>();
  const sessionCookies = new Map<string, SessionRecord>();
  const httpOnlyCookies = new Map<string, SessionRecord>();
  const orders = new Map<string, { id: string; itemId: string; status: string }>([
    ['ord-100', { id: 'ord-100', itemId: 'item-1', status: 'confirmed' }],
  ]);

  let forceRefreshFailure = false;
  let sessionCounter = 0;

  const nextSessionId = (prefix: string): string => {
    sessionCounter += 1;
    return `${prefix}-${sessionCounter}-${randomBytes(4).toString('hex')}`;
  };

  const resolveRequestSession = (req: IncomingMessage): SessionRecord | null => {
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const record = accessTokens.get(token);
      if (record) {
        if (record.expiresAtMs !== undefined && Date.now() >= record.expiresAtMs) {
          return null;
        }
        if (record.authKind === 'jwt') {
          const payload = parseJwtPayload(token);
          if (payload?.exp !== undefined && Math.floor(Date.now() / 1000) >= payload.exp) {
            return null;
          }
        }
        return record;
      }
      return null;
    }

    const cookies = parseCookieHeader(req.headers['cookie']);
    const bffSid = cookies.get('ape_bff_sid');
    if (bffSid) {
      const rec = httpOnlyCookies.get(bffSid);
      if (rec) {
        return rec;
      }
    }
    const stdSid = cookies.get('ape_session');
    if (stdSid) {
      const rec = sessionCookies.get(stdSid);
      if (rec) {
        return rec;
      }
    }
    return null;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      normalizedHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    recordedRequests.push({
      method,
      path: pathname,
      query: urlObj.search,
      headers: normalizedHeaders,
      timestamp: new Date().toISOString(),
    });

    // --- HTML Pages & Forms ---
    if (method === 'GET' && pathname === '/') {
      sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="en">
  <head><title>Synthetic Storefront</title></head>
  <body>
    <nav>
      <a href="/catalog">Catalog</a>
      <a href="/login">Login</a>
      <a href="/checkout">Checkout</a>
    </nav>
    <script>
      fetch('/api/catalog');
      fetch('/openapi.json');
      fetch('/api/profile');
    </script>
  </body>
</html>`,
      );
      return;
    }

    if (method === 'GET' && pathname === '/catalog') {
      sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="en">
  <head><title>Catalog</title></head>
  <body>
    <h1>Catalog</h1>
    <a href="/catalog/item-1">Widget A</a>
    <a href="/api/catalog">Catalog API</a>
  </body>
</html>`,
      );
      return;
    }

    if (method === 'GET' && pathname === '/catalog/item-1') {
      sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="en">
  <head><title>Widget A</title></head>
  <body>
    <h1>Widget A</h1>
    <a href="/catalog">Back to Catalog</a>
    <script>fetch('/api/catalog/item-1');</script>
  </body>
</html>`,
      );
      return;
    }

    if (method === 'GET' && pathname === '/login') {
      sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="en">
  <head><title>Sign In</title></head>
  <body>
    <form id="login-form" action="/api/auth/form-login" method="POST">
      <input type="text" name="username" required />
      <input type="password" name="password" required />
      <input type="hidden" name="_csrf" value="${EXPECTED_CSRF_TOKEN}" />
      <button type="submit">Sign In</button>
    </form>
  </body>
</html>`,
      );
      return;
    }

    if (method === 'GET' && pathname === '/checkout') {
      sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="en">
  <head><title>Checkout</title></head>
  <body>
    <form id="checkout-form" action="/api/orders" method="POST">
      <input type="text" name="itemId" value="item-1" required />
      <button type="submit">Place Order</button>
    </form>
  </body>
</html>`,
      );
      return;
    }

    // --- OpenAPI Spec ---
    if (method === 'GET' && pathname === '/openapi.json') {
      sendJson(res, 200, buildOpenApiSpec());
      return;
    }

    // --- Authentication Endpoints ---
    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const sessionId = nextSessionId('sess-bearer');
      const accessToken = createSyntheticToken('syn_acc');
      const refreshToken = createSyntheticToken('syn_ref');
      accessTokens.set(accessToken, {
        user: username,
        sessionId,
        authKind: 'bearer',
        expiresAtMs: Date.now() + 120_000,
      });
      refreshTokens.set(refreshToken, { user: username, sessionId, authKind: 'bearer' });
      sendJson(res, 200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: 120,
        user: username,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/alt-login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const sessionId = nextSessionId('sess-alt');
      const sessionJwt = createSyntheticJwt({ sub: username, sessionId, expiresInSeconds: 60 });
      accessTokens.set(sessionJwt, {
        user: username,
        sessionId,
        authKind: 'bearer',
        expiresAtMs: Date.now() + 60_000,
      });
      sendJson(res, 200, {
        data: {
          auth: {
            sessionJwt,
            ttlSeconds: 60,
          },
        },
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/jwt-login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const rawExp = body['expiresInSeconds'];
      const expiresInSeconds =
        typeof rawExp === 'number' && Number.isFinite(rawExp)
          ? rawExp
          : typeof rawExp === 'string' && Number.isFinite(Number(rawExp))
            ? Number(rawExp)
            : 60;
      const sessionId = nextSessionId('sess-jwt');
      const jwt = createSyntheticJwt({ sub: username, sessionId, expiresInSeconds });
      const refreshToken = createSyntheticToken('syn_jwt_ref');
      accessTokens.set(jwt, {
        user: username,
        sessionId,
        authKind: 'jwt',
      });
      refreshTokens.set(refreshToken, { user: username, sessionId, authKind: 'jwt' });
      sendJson(res, 200, {
        access_token: jwt,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        user: username,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/refresh') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const refreshToken =
        typeof body['refresh_token'] === 'string' ? body['refresh_token'].trim() : '';
      if (forceRefreshFailure || !refreshToken) {
        sendJson(res, 401, { error: 'REFRESH_REJECTED' });
        return;
      }
      const existing = refreshTokens.get(refreshToken);
      if (!existing) {
        sendJson(res, 401, { error: 'REFRESH_TOKEN_REVOKED' });
        return;
      }
      refreshTokens.delete(refreshToken);
      const newAccess =
        existing.authKind === 'jwt'
          ? createSyntheticJwt({
              sub: existing.user,
              sessionId: existing.sessionId,
              expiresInSeconds: 120,
            })
          : createSyntheticToken('syn_rot_acc');
      const newRefresh = createSyntheticToken('syn_rot_ref');
      accessTokens.set(newAccess, {
        user: existing.user,
        sessionId: existing.sessionId,
        authKind: existing.authKind,
        expiresAtMs: Date.now() + 120_000,
      });
      refreshTokens.set(newRefresh, existing);
      sendJson(res, 200, {
        access_token: newAccess,
        refresh_token: newRefresh,
        token_type: 'Bearer',
        expires_in: 120,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/cookie-login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const sessionId = nextSessionId('sess-cookie');
      const sid = createSyntheticToken('syn_sid');
      sessionCookies.set(sid, { user: username, sessionId, authKind: 'cookie' });
      sendJson(
        res,
        200,
        { authenticated: true, user: username },
        { 'set-cookie': `ape_session=${sid}; Path=/; SameSite=Lax` },
      );
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/httponly-login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const sessionId = nextSessionId('sess-bff');
      const sid = createSyntheticToken('syn_bff');
      httpOnlyCookies.set(sid, { user: username, sessionId, authKind: 'httponly_cookie' });
      sendJson(
        res,
        200,
        { authenticated: true, user: username },
        { 'set-cookie': `ape_bff_sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Strict` },
      );
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/form-login') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const csrf = typeof body['_csrf'] === 'string' ? body['_csrf'].trim() : '';
      const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
      const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
      if (csrf !== EXPECTED_CSRF_TOKEN) {
        sendJson(res, 403, { error: 'INVALID_CSRF_TOKEN' });
        return;
      }
      if (!username || !password) {
        sendJson(res, 401, { error: 'INVALID_CREDENTIALS' });
        return;
      }
      const sessionId = nextSessionId('sess-form');
      const sid = createSyntheticToken('syn_form_sid');
      sessionCookies.set(sid, { user: username, sessionId, authKind: 'form_cookie' });
      sendJson(
        res,
        200,
        { authenticated: true, user: username },
        { 'set-cookie': `ape_session=${sid}; Path=/; SameSite=Lax` },
      );
      return;
    }

    if (method === 'POST' && pathname === '/oauth/token') {
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const grantType = typeof body['grant_type'] === 'string' ? body['grant_type'].trim() : '';

      if (grantType === 'client_credentials') {
        const clientId = typeof body['client_id'] === 'string' ? body['client_id'].trim() : '';
        const clientSecret =
          typeof body['client_secret'] === 'string' ? body['client_secret'].trim() : '';
        if (!clientId || !clientSecret) {
          sendJson(res, 401, { error: 'invalid_client' });
          return;
        }
        const sessionId = nextSessionId('sess-oauth-cc');
        const accessToken = createSyntheticToken('syn_oauth_cc');
        const refreshToken = createSyntheticToken('syn_oauth_ref');
        accessTokens.set(accessToken, {
          user: clientId,
          sessionId,
          authKind: 'oauth2',
          expiresAtMs: Date.now() + 90_000,
        });
        refreshTokens.set(refreshToken, { user: clientId, sessionId, authKind: 'oauth2' });
        sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 90,
          scope: 'read:catalog write:orders',
          refresh_token: refreshToken,
        });
        return;
      }

      if (grantType === 'password') {
        const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
        const password = typeof body['password'] === 'string' ? body['password'].trim() : '';
        if (!username || !password) {
          sendJson(res, 401, { error: 'invalid_grant' });
          return;
        }
        const sessionId = nextSessionId('sess-oauth-pwd');
        const accessToken = createSyntheticToken('syn_oauth_pwd');
        const refreshToken = createSyntheticToken('syn_oauth_ref');
        accessTokens.set(accessToken, {
          user: username,
          sessionId,
          authKind: 'oauth2',
          expiresAtMs: Date.now() + 90_000,
        });
        refreshTokens.set(refreshToken, { user: username, sessionId, authKind: 'oauth2' });
        sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 90,
          scope: 'read:catalog write:orders',
          refresh_token: refreshToken,
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const rt = typeof body['refresh_token'] === 'string' ? body['refresh_token'].trim() : '';
        const existing = !forceRefreshFailure && rt ? refreshTokens.get(rt) : undefined;
        if (!existing) {
          sendJson(res, 401, { error: 'invalid_grant' });
          return;
        }
        refreshTokens.delete(rt);
        const newAccess = createSyntheticToken('syn_oauth_rot');
        const newRefresh = createSyntheticToken('syn_oauth_ref_rot');
        accessTokens.set(newAccess, {
          user: existing.user,
          sessionId: existing.sessionId,
          authKind: 'oauth2',
          expiresAtMs: Date.now() + 90_000,
        });
        refreshTokens.set(newRefresh, existing);
        sendJson(res, 200, {
          access_token: newAccess,
          token_type: 'Bearer',
          expires_in: 90,
          scope: 'read:catalog write:orders',
          refresh_token: newRefresh,
        });
        return;
      }

      sendJson(res, 400, { error: 'unsupported_grant_type' });
      return;
    }

    // --- Protected & Business Journey API Endpoints ---
    if (method === 'GET' && pathname === '/api/catalog') {
      sendJson(res, 200, { items: CATALOG_ITEMS });
      return;
    }

    if (method === 'GET' && pathname.startsWith('/api/catalog/')) {
      const id = decodeURIComponent(pathname.slice('/api/catalog/'.length));
      const item = CATALOG_ITEMS.find((entry) => entry.id === id);
      if (!item) {
        sendJson(res, 404, { error: 'NOT_FOUND', id });
        return;
      }
      sendJson(res, 200, item);
      return;
    }

    if (method === 'GET' && pathname === '/api/search') {
      const q = (urlObj.searchParams.get('q') ?? '').trim();
      if (!q) {
        sendJson(res, 400, { error: 'MISSING_QUERY_PARAM' });
        return;
      }
      const lower = q.toLowerCase();
      const matches = CATALOG_ITEMS.filter(
        (item) => item.name.toLowerCase().includes(lower) || item.id.toLowerCase().includes(lower),
      );
      sendJson(res, 200, { query: q, items: matches });
      return;
    }

    if (method === 'GET' && pathname === '/api/profile') {
      const session = resolveRequestSession(req);
      if (!session) {
        sendJson(
          res,
          401,
          { error: 'UNAUTHORIZED' },
          { 'www-authenticate': 'Bearer realm="synthetic-app"' },
        );
        return;
      }
      sendJson(res, 200, {
        user: session.user,
        sessionId: session.sessionId,
        authKind: session.authKind,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/bff/me') {
      const cookies = parseCookieHeader(req.headers['cookie']);
      const bffSid = cookies.get('ape_bff_sid');
      const session = bffSid ? httpOnlyCookies.get(bffSid) : undefined;
      if (!session) {
        sendJson(res, 401, { error: 'BFF_COOKIE_REQUIRED' });
        return;
      }
      sendJson(res, 200, {
        user: session.user,
        sessionId: session.sessionId,
        authKind: session.authKind,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/cart') {
      const session = resolveRequestSession(req);
      if (!session) {
        sendJson(
          res,
          401,
          { error: 'UNAUTHORIZED' },
          { 'www-authenticate': 'Bearer realm="synthetic-app"' },
        );
        return;
      }
      sendJson(res, 200, { user: session.user, items: [{ itemId: 'item-1', quantity: 1 }] });
      return;
    }

    if (method === 'GET' && pathname === '/api/orders') {
      const session = resolveRequestSession(req);
      if (!session) {
        sendJson(
          res,
          401,
          { error: 'UNAUTHORIZED' },
          { 'www-authenticate': 'Bearer realm="synthetic-app"' },
        );
        return;
      }
      sendJson(res, 200, { orders: Array.from(orders.values()) });
      return;
    }

    if (method === 'POST' && pathname === '/api/orders') {
      const session = resolveRequestSession(req);
      if (!session) {
        sendJson(
          res,
          401,
          { error: 'UNAUTHORIZED' },
          { 'www-authenticate': 'Bearer realm="synthetic-app"' },
        );
        return;
      }
      const body = parseJsonOrFormBody(await readRequestBody(req), req.headers['content-type']);
      const itemId = typeof body['itemId'] === 'string' ? body['itemId'].trim() : '';
      if (!itemId) {
        sendJson(res, 400, { error: 'MISSING_ITEM_ID' });
        return;
      }
      const orderId = `ord-${Date.now()}-${randomBytes(2).toString('hex')}`;
      const order = { id: orderId, itemId, status: 'created' };
      orders.set(orderId, order);
      sendJson(res, 201, order);
      return;
    }

    if (method === 'DELETE' && pathname.startsWith('/api/orders/')) {
      const session = resolveRequestSession(req);
      if (!session) {
        sendJson(
          res,
          401,
          { error: 'UNAUTHORIZED' },
          { 'www-authenticate': 'Bearer realm="synthetic-app"' },
        );
        return;
      }
      const id = decodeURIComponent(pathname.slice('/api/orders/'.length));
      orders.delete(id);
      sendJson(res, 200, { deleted: id });
      return;
    }

    if (method === 'GET' && pathname === '/api/redirect-external') {
      res.writeHead(302, {
        location: 'https://evil.example.net/steal',
        'content-type': 'text/plain; charset=utf-8',
      });
      res.end('Redirecting to external origin');
      return;
    }

    sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'INTERNAL_SYNTHETIC_SERVER_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    throw new Error('Synthetic target app failed to bind to 127.0.0.1');
  }

  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
    getRecordedRequests: () => [...recordedRequests],
    resetRecordedRequests: () => {
      recordedRequests.length = 0;
    },
    revokeRefreshTokens: () => {
      refreshTokens.clear();
    },
    setForceRefreshFailure: (force: boolean) => {
      forceRefreshFailure = force;
    },
  };
}
