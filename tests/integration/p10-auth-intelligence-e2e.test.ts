import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthProfileStore,
  AuthorizedAuthTrafficObserver,
  TokenLifecycleManager,
  WorkloadAndScriptStore,
  analyzeAuthenticationProfile,
  buildCorrelationPlan,
  buildWorkloadProfile,
  compileJMeterScript,
  compileK6Script,
  extractAuthObservationsFromHar,
  ingestHarDocument,
  inspectJwtStructureInMemory,
  redactHarDocument,
  validateGeneratedScriptContent,
} from '@ape/integrations';
import { LocalMemoryManager, saveSanitizedAuthProfile } from '@ape/memory';
import {
  LocalSecretProvider,
  PolicyEngine,
  REDACTED_PLACEHOLDER,
  detectUnredactedSecrets,
} from '@ape/policy';
import { createApeRuntime } from '@ape/runtime';
import {
  AuthFlowModelSchema,
  CURRENT_SCHEMA_VERSION,
  JourneyIRSchema,
  PolicyViolationError,
  type AuthFlowModel,
  type AuthenticationProfile,
  type JourneyIR,
  type RuntimeEvent,
} from '@ape/shared';
import {
  createSyntheticJwt,
  startSyntheticTargetApp,
  type SyntheticTargetAppHandle,
} from '../helpers/synthetic-target-app.js';

function makeLocalPolicy(extraAllowedDomains: string[] = []): PolicyEngine {
  return new PolicyEngine({
    allowedDomains: ['127.0.0.1', 'localhost', ...extraAllowedDomains],
    readOnlyByDefault: true,
  });
}

function makeLoginFlowHint(loginEndpoint: string): AuthFlowModel {
  return AuthFlowModelSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: 'synthetic-store',
    strategies: [],
    primaryStrategy: 'none',
    loginEndpoints: [loginEndpoint],
    refreshEndpoints: [],
    logoutEndpoints: [],
    csrfProtection: { detected: false },
    sessionCookies: [],
    authHeaders: [],
    secretReferences: [],
    evidence: [],
    confidence: 0.9,
    generatedAt: new Date().toISOString(),
  });
}

function makeAuthJourney(baseUrl: string, loginPath: string): JourneyIR {
  const now = new Date().toISOString();
  return JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'jrn-auth-profile-flow',
    applicationId: 'synthetic-store',
    environment: 'local',
    name: 'Authenticated Profile & Orders Flow',
    baseUrl,
    clusterKey: 'auth-profile',
    entryPoint: loginPath,
    signatureFingerprint: 'fp-auth-profile-e2e',
    steps: [
      {
        id: 'step-login',
        order: 1,
        name: 'Authenticate',
        method: 'POST',
        path: loginPath,
        normalizedPath: loginPath,
        expectedStatuses: [200],
        requiresAuth: false,
        isStateChanging: true,
        headers: {},
        queryParams: {},
        thinkTimeMs: 200,
      },
      {
        id: 'step-profile',
        order: 2,
        name: 'Get Profile',
        method: 'GET',
        path: '/api/profile',
        normalizedPath: '/api/profile',
        expectedStatuses: [200],
        requiresAuth: true,
        isStateChanging: false,
        headers: {},
        queryParams: {},
        thinkTimeMs: 200,
      },
    ],
    dynamicValues: [
      {
        id: 'dyn-access-token',
        name: 'access_token',
        kind: 'auth_token',
        location: 'response_body',
        mandatory: true,
        producedByStepId: 'step-login',
        consumedByStepIds: ['step-profile'],
        confidence: 0.96,
        rationale: 'Login endpoint returns synthetic access token consumed by /api/profile',
      },
    ],
    confidence: 0.95,
    createdAt: now,
    updatedAt: now,
  });
}

describe('P10 Authentication Intelligence End-to-End Verification (17 Scenarios + /auth-agent & /ape)', () => {
  let targetApp: SyntheticTargetAppHandle;
  let tempWorkspace: string;

  beforeAll(async () => {
    targetApp = await startSyntheticTargetApp();
  });

  afterAll(async () => {
    await targetApp.close();
  });

  beforeEach(async () => {
    targetApp.resetRecordedRequests();
    targetApp.setForceRefreshFailure(false);
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p10-auth-e2e-'));
  });

  afterEach(async () => {
    await rm(tempWorkspace, { recursive: true, force: true });
  });

  it('1. JSON access token response: discovers /api/auth/login, acquires synthetic Bearer token, and calls /api/profile', async () => {
    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    // Probe login exchange and observe sanitized structure
    const probeRes = await fetch(`${targetApp.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-alice', password: 'syn-password-01' }),
    });
    const probeBody = await probeRes.text();
    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/login`,
      status: probeRes.status,
      responseBody: probeBody,
    });

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: observer.getObservations(),
    });
    expect(profile.authEndpoints.login).toBe('/api/auth/login');
    expect(profile.tokens.some((t) => t.extractionExpression === '$.access_token')).toBe(true);

    const secretProvider = new LocalSecretProvider(tempWorkspace, {
      APE_AUTH_USERNAME: 'syn-alice',
      APE_AUTH_PASSWORD: 'syn-password-01',
    });
    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider,
    });

    try {
      const res = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-json-1',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { user: string; sessionId: string; authKind: string };
      expect(body.user).toBe('syn-alice');
      expect(body.authKind).toBe('bearer');
      expect(body.sessionId).toBeTruthy();
    } finally {
      mgr.dispose();
    }
  });

  it('2. Alternative token field names: discovers and extracts nested $.data.auth.sessionJwt from /api/auth/alt-login', async () => {
    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    const probeRes = await fetch(`${targetApp.baseUrl}/api/auth/alt-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-bob', password: 'syn-password-02' }),
    });
    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/alt-login`,
      status: probeRes.status,
      responseBody: await probeRes.text(),
    });

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: observer.getObservations(),
      authFlowModel: makeLoginFlowHint('/api/auth/alt-login'),
    });
    expect(profile.tokens.some((t) => t.extractionExpression === '$.data.auth.sessionJwt')).toBe(
      true,
    );

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-bob',
        APE_AUTH_PASSWORD: 'syn-password-02',
      }),
    });

    try {
      const res = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-alt-1',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { user: string; authKind: string };
      expect(body.user).toBe('syn-bob');
      expect(body.authKind).toBe('bearer');
    } finally {
      mgr.dispose();
    }
  });

  it('3. JWT expiry: inspects structural exp TTL in memory without persisting raw JWT', async () => {
    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    const jwtRes = await fetch(`${targetApp.baseUrl}/api/auth/jwt-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'syn-jwt-user',
        password: 'syn-password-03',
        expiresInSeconds: 180,
      }),
    });
    const jwtText = await jwtRes.text();
    const parsedJwtResp = JSON.parse(jwtText) as { access_token: string };
    const jwtMeta = inspectJwtStructureInMemory(parsedJwtResp.access_token);
    expect(jwtMeta?.alg).toBe('HS256');
    expect(jwtMeta?.claimKeys).toContain('sub');
    expect(jwtMeta?.claimKeys).toContain('exp');
    expect(jwtMeta?.estimatedTtlSeconds).toBe(180);

    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/jwt-login`,
      status: jwtRes.status,
      responseBody: jwtText,
    });

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: observer.getObservations(),
      authFlowModel: makeLoginFlowHint('/api/auth/jwt-login'),
    });
    expect(profile.primaryMechanism).toBe('bearer_jwt');
    expect(JSON.stringify(profile)).not.toContain(parsedJwtResp.access_token);

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-jwt-user',
        APE_AUTH_PASSWORD: 'syn-password-03',
      }),
    });

    try {
      const profileRes = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-jwt-1',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(profileRes.status).toBe(200);
      const data = (await profileRes.json()) as { user: string; authKind: string };
      expect(data.user).toBe('syn-jwt-user');
      expect(data.authKind).toBe('jwt');

      const diag = mgr.getRedactedDiagnostics();
      expect(diag.sessions[0]?.expiresAtIso).toBeTruthy();
      expect(JSON.stringify(diag)).not.toContain(parsedJwtResp.access_token);
    } finally {
      mgr.dispose();
    }
  });

  it('4. Refresh token workflow: proactively refreshes and rotates tokens via /api/auth/refresh before expiry', async () => {
    const policy = makeLocalPolicy();
    let virtualClockMs = Date.now();

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            {
              path: '$.access_token',
              fieldName: 'access_token',
              looksLikeJwt: false,
              estimatedTtlSeconds: 120,
            },
            { path: '$.refresh_token', fieldName: 'refresh_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/refresh`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/refresh',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-refresh-user',
        APE_AUTH_PASSWORD: 'syn-password-04',
      }),
      nowMs: () => virtualClockMs,
    });

    try {
      const headers1 = await mgr.getAuthHeadersForRequest({
        vuId: 'vu-ref-1',
        targetUrl: `${targetApp.baseUrl}/api/profile`,
      });
      expect(headers1['Authorization']).toMatch(/^Bearer syn_acc_/);

      // Advance clock past proactive refresh window (120s TTL - 30s lead = 90s)
      virtualClockMs += 100_000;
      const headers2 = await mgr.getAuthHeadersForRequest({
        vuId: 'vu-ref-1',
        targetUrl: `${targetApp.baseUrl}/api/profile`,
      });
      expect(headers2['Authorization']).toMatch(/^Bearer syn_rot_acc_/);
      expect(headers2['Authorization']).not.toBe(headers1['Authorization']);

      const res = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-ref-1',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(res.status).toBe(200);
      expect(mgr.getRedactedDiagnostics().sessions[0]?.refreshCount).toBe(1);
    } finally {
      mgr.dispose();
    }
  });

  it('5. Session cookie: discovers ape_session cookie from /api/auth/cookie-login and propagates to /api/profile', async () => {
    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    const probeRes = await fetch(`${targetApp.baseUrl}/api/auth/cookie-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-cookie-user', password: 'syn-password-05' }),
    });
    const setCookieHeader = probeRes.headers.get('set-cookie') ?? '';
    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/cookie-login`,
      status: probeRes.status,
      responseHeaders: { 'set-cookie': setCookieHeader },
      responseBody: await probeRes.text(),
    });

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: observer.getObservations(),
      authFlowModel: makeLoginFlowHint('/api/auth/cookie-login'),
    });
    expect(profile.primaryMechanism).toBe('cookie_session');
    expect(profile.tokens.some((t) => t.extractionExpression === 'ape_session')).toBe(true);

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-cookie-user',
        APE_AUTH_PASSWORD: 'syn-password-05',
      }),
    });

    try {
      const res = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-cookie-1',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { user: string; authKind: string };
      expect(data.user).toBe('syn-cookie-user');
      expect(data.authKind).toBe('cookie');
    } finally {
      mgr.dispose();
    }
  });

  it('6. HttpOnly cookie: captures ape_bff_sid metadata without exposing value and authenticates /api/bff/me', async () => {
    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    const probeRes = await fetch(`${targetApp.baseUrl}/api/auth/httponly-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-bff-user', password: 'syn-password-06' }),
    });
    const rawSetCookie = probeRes.headers.get('set-cookie') ?? '';
    const cookieValMatch = /ape_bff_sid=([^;]+)/.exec(rawSetCookie);
    const rawCookieVal = cookieValMatch?.[1] ?? 'missing';
    expect(rawCookieVal).toMatch(/^syn_bff_/);

    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/httponly-login`,
      status: probeRes.status,
      responseHeaders: { 'set-cookie': rawSetCookie },
      responseBody: await probeRes.text(),
    });

    const obs = observer.getObservations();
    expect(obs[0]?.setCookieMetadata).toEqual([
      expect.objectContaining({
        name: 'ape_bff_sid',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      }),
    ]);
    expect(JSON.stringify(obs)).not.toContain(rawCookieVal);

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: obs,
      authFlowModel: makeLoginFlowHint('/api/auth/httponly-login'),
    });
    expect(JSON.stringify(profile)).not.toContain(rawCookieVal);

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-bff-user',
        APE_AUTH_PASSWORD: 'syn-password-06',
      }),
    });

    try {
      const bffRes = await mgr.executeAuthenticatedFetch({
        vuId: 'vu-bff-1',
        url: `${targetApp.baseUrl}/api/bff/me`,
      });
      expect(bffRes.status).toBe(200);
      const data = (await bffRes.json()) as { user: string; authKind: string };
      expect(data.user).toBe('syn-bff-user');
      expect(data.authKind).toBe('httponly_cookie');
    } finally {
      mgr.dispose();
    }
  });

  it('7. OAuth 2.0 token endpoint: supports client_credentials and password grants against /oauth/token', async () => {
    const policy = makeLocalPolicy();

    // 7a. client_credentials grant
    const ccProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/oauth/token`,
          origin: targetApp.baseUrl,
          normalizedPath: '/oauth/token',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
            { path: '$.refresh_token', fieldName: 'refresh_token', looksLikeJwt: false },
          ],
          oauthSignals: {
            grantType: 'client_credentials',
            scopes: ['read:catalog', 'write:orders'],
          },
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });
    expect(ccProfile.primaryMechanism).toBe('oauth2_client_credentials');

    const ccMgr = new TokenLifecycleManager({
      profile: ccProfile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_CLIENT_ID: 'syn-client-id',
        APE_AUTH_CLIENT_SECRET: 'syn-client-secret',
      }),
    });
    try {
      const ccRes = await ccMgr.executeAuthenticatedFetch({
        vuId: 'vu-oauth-cc',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(ccRes.status).toBe(200);
      const ccData = (await ccRes.json()) as { user: string; authKind: string };
      expect(ccData.user).toBe('syn-client-id');
      expect(ccData.authKind).toBe('oauth2');
    } finally {
      ccMgr.dispose();
    }

    // 7b. password grant
    const pwdProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/oauth/token`,
          origin: targetApp.baseUrl,
          normalizedPath: '/oauth/token',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
          ],
          oauthSignals: { grantType: 'password' },
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });
    expect(pwdProfile.primaryMechanism).toBe('oauth2_password');

    const pwdMgr = new TokenLifecycleManager({
      profile: pwdProfile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-oauth-user',
        APE_AUTH_PASSWORD: 'syn-oauth-password',
      }),
    });
    try {
      const pwdRes = await pwdMgr.executeAuthenticatedFetch({
        vuId: 'vu-oauth-pwd',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(pwdRes.status).toBe(200);
      const pwdData = (await pwdRes.json()) as { user: string; authKind: string };
      expect(pwdData.user).toBe('syn-oauth-user');
      expect(pwdData.authKind).toBe('oauth2');
    } finally {
      pwdMgr.dispose();
    }
  });

  it('8. Missing token: fails closed on unavailable credentials and protected endpoint returns 401', async () => {
    const unauthRes = await fetch(`${targetApp.baseUrl}/api/profile`);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

    const policy = makeLocalPolicy();
    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {}),
    });

    try {
      await expect(
        mgr.executeAuthenticatedFetch({
          vuId: 'vu-missing',
          url: `${targetApp.baseUrl}/api/profile`,
        }),
      ).rejects.toMatchObject({ code: 'AUTH_FAIL_CLOSED' });
    } finally {
      mgr.dispose();
    }
  });

  it('9. Invalid token: /api/profile rejects invalid Bearer token with 401 and TokenLifecycleManager fails closed', async () => {
    const directRes = await fetch(`${targetApp.baseUrl}/api/profile`, {
      headers: { Authorization: 'Bearer syn_completely_invalid_token_xyz' },
    });
    expect(directRes.status).toBe(401);

    const policy = makeLocalPolicy();
    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    // Inject an invalid token on login response while still forwarding /api/profile to the real server
    const poisonedLoginFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({ access_token: 'syn_invalid_token_not_in_server', expires_in: 120 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return fetch(input, init);
    };

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-invalid-user',
        APE_AUTH_PASSWORD: 'syn-password-09',
      }),
      fetchImpl: poisonedLoginFetch,
    });

    try {
      await expect(
        mgr.executeAuthenticatedFetch({
          vuId: 'vu-invalid',
          url: `${targetApp.baseUrl}/api/profile`,
        }),
      ).rejects.toMatchObject({ code: 'AUTH_FAIL_CLOSED' });
    } finally {
      mgr.dispose();
    }
  });

  it('10. Expired token: expired JWT from /api/auth/jwt-login triggers refresh recovery or fails closed when unrecoverable', async () => {
    const policy = makeLocalPolicy();

    // Direct call with already-expired JWT (-10s) returns 401
    const expiredLogin = await fetch(`${targetApp.baseUrl}/api/auth/jwt-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'syn-exp-user',
        password: 'syn-password-10',
        expiresInSeconds: -10,
      }),
    });
    const expiredData = (await expiredLogin.json()) as { access_token: string };
    const rejectedRes = await fetch(`${targetApp.baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${expiredData.access_token}` },
    });
    expect(rejectedRes.status).toBe(401);

    // 10a. With refresh endpoint available, TokenLifecycleManager recovers from expired JWT via /api/auth/refresh
    const recoverableProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      authFlowModel: makeLoginFlowHint('/api/auth/jwt-login'),
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/jwt-login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/jwt-login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: true },
            { path: '$.refresh_token', fieldName: 'refresh_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/refresh`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/refresh',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const expiredFirstFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/jwt-login') && typeof init?.body === 'string') {
        const bodyObj = JSON.parse(init.body) as Record<string, unknown>;
        return fetch(input, {
          ...init,
          body: JSON.stringify({ ...bodyObj, expiresInSeconds: -10 }),
        });
      }
      return fetch(input, init);
    };

    const recoverableMgr = new TokenLifecycleManager({
      profile: recoverableProfile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-exp-user',
        APE_AUTH_PASSWORD: 'syn-password-10',
      }),
      fetchImpl: expiredFirstFetch,
    });

    try {
      const recoveredRes = await recoverableMgr.executeAuthenticatedFetch({
        vuId: 'vu-exp-recover',
        url: `${targetApp.baseUrl}/api/profile`,
      });
      expect(recoveredRes.status).toBe(200);
      expect(recoverableMgr.getRedactedDiagnostics().sessions[0]?.refreshCount).toBe(1);
    } finally {
      recoverableMgr.dispose();
    }

    // 10b. When refresh is forced to fail, expired JWT fails closed
    targetApp.setForceRefreshFailure(true);
    const unrecoverableMgr = new TokenLifecycleManager({
      profile: recoverableProfile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-exp-user',
        APE_AUTH_PASSWORD: 'syn-password-10',
      }),
      fetchImpl: expiredFirstFetch,
    });
    try {
      await expect(
        unrecoverableMgr.executeAuthenticatedFetch({
          vuId: 'vu-exp-fail',
          url: `${targetApp.baseUrl}/api/profile`,
        }),
      ).rejects.toMatchObject({ code: 'AUTH_FAIL_CLOSED' });
    } finally {
      unrecoverableMgr.dispose();
    }
  });

  it('11. Token refresh failure: forced failure or revoked refresh token fails closed with AUTH_FAIL_CLOSED', async () => {
    const policy = makeLocalPolicy();
    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
            { path: '$.refresh_token', fieldName: 'refresh_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/refresh`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/refresh',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-revoke-user',
        APE_AUTH_PASSWORD: 'syn-password-11',
      }),
    });

    try {
      await mgr.authenticateSession('vu-rev-1');

      // Forced refresh failure -> AUTH_FAIL_CLOSED
      targetApp.setForceRefreshFailure(true);
      await expect(mgr.refreshSession('vu-rev-1')).rejects.toMatchObject({
        code: 'AUTH_FAIL_CLOSED',
      });

      // Revoked refresh token -> AUTH_FAIL_CLOSED
      targetApp.setForceRefreshFailure(false);
      targetApp.revokeRefreshTokens();
      await expect(mgr.refreshSession('vu-rev-1')).rejects.toMatchObject({
        code: 'AUTH_FAIL_CLOSED',
      });
    } finally {
      mgr.dispose();
    }
  });

  it('12. Concurrent virtual-user sessions: 5 concurrent VUs authenticate as user-1..user-5 with zero cross-VU leakage', async () => {
    const policy = makeLocalPolicy();
    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const vuIds = [1, 2, 3, 4, 5];
    const managers = vuIds.map(
      (n) =>
        new TokenLifecycleManager({
          profile,
          baseUrl: targetApp.baseUrl,
          policyEngine: policy,
          secretProvider: new LocalSecretProvider(tempWorkspace, {
            APE_AUTH_USERNAME: `user-${n}`,
            APE_AUTH_PASSWORD: `syn-pass-${n}`,
          }),
        }),
    );

    try {
      const results = await Promise.all(
        managers.map(async (mgr, idx) => {
          const n = idx + 1;
          const res = await mgr.executeAuthenticatedFetch({
            vuId: `vu-${n}`,
            url: `${targetApp.baseUrl}/api/profile`,
          });
          expect(res.status).toBe(200);
          const payload = (await res.json()) as { user: string; sessionId: string };
          return { expectedUser: `user-${n}`, ...payload };
        }),
      );

      const sessionIds = new Set<string>();
      for (const item of results) {
        expect(item.user).toBe(item.expectedUser);
        sessionIds.add(item.sessionId);
      }
      // Every single VU received a distinct isolated sessionId
      expect(sessionIds.size).toBe(5);
    } finally {
      for (const mgr of managers) {
        mgr.dispose();
      }
    }
  }, 30_000);

  it('13. Secret redaction: diagnostics, toJSON, AuthenticationProfile, AuthProfileStore, memory records, and runtime events contain ZERO raw secrets', async () => {
    const policy = makeLocalPolicy();
    const rawPassword = 'SynAuthSecretPassword_778899!';
    const loginRes = await fetch(`${targetApp.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-redact-user', password: rawPassword }),
    });
    const loginText = await loginRes.text();
    const parsedLogin = JSON.parse(loginText) as { access_token: string; refresh_token: string };
    const cookieRes = await fetch(`${targetApp.baseUrl}/api/auth/httponly-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'syn-redact-user', password: rawPassword }),
    });
    const rawSetCookie = cookieRes.headers.get('set-cookie') ?? '';
    const rawCookieVal = /ape_bff_sid=([^;]+)/.exec(rawSetCookie)?.[1] ?? '';

    const knownSecrets = [
      rawPassword,
      parsedLogin.access_token,
      parsedLogin.refresh_token,
      rawCookieVal,
    ];

    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });
    observer.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/login`,
      status: 200,
      responseBody: loginText,
    });

    const cookieObserver = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });
    cookieObserver.observeHttpExchange({
      method: 'POST',
      url: `${targetApp.baseUrl}/api/auth/httponly-login`,
      status: 200,
      responseHeaders: { 'set-cookie': rawSetCookie },
      responseBody: await cookieRes.text(),
    });

    const profile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: observer.getObservations(),
    });
    const cookieProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store-bff',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: cookieObserver.getObservations(),
      authFlowModel: makeLoginFlowHint('/api/auth/httponly-login'),
    });

    // 1. AuthProfileStore persistence
    const store = new AuthProfileStore(tempWorkspace);
    const savedPath = await store.saveProfile(profile);
    const savedDiskJson = await readFile(savedPath, 'utf8');
    const savedCookiePath = await store.saveProfile(cookieProfile);
    const savedCookieDiskJson = await readFile(savedCookiePath, 'utf8');

    // 2. LocalMemoryManager persistence
    const memory = new LocalMemoryManager(tempWorkspace);
    await memory.initialize();
    const memRecord = await saveSanitizedAuthProfile(memory, profile);

    // 3. TokenLifecycleManager diagnostics & toJSON & toString
    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {
        APE_AUTH_USERNAME: 'syn-redact-user',
        APE_AUTH_PASSWORD: rawPassword,
      }),
    });
    await mgr.authenticateSession('vu-redact');
    const diagStr = JSON.stringify(mgr.getRedactedDiagnostics());
    const toJsonStr = JSON.stringify(mgr);
    const toStr = mgr.toString();
    expect(toStr).toContain(REDACTED_PLACEHOLDER);
    mgr.dispose();

    // Assert zero raw secrets across all artifacts
    for (const serialized of [
      JSON.stringify(profile),
      JSON.stringify(cookieProfile),
      savedDiskJson,
      savedCookieDiskJson,
      JSON.stringify(memRecord),
      diagStr,
      toJsonStr,
      toStr,
    ]) {
      for (const secret of knownSecrets) {
        expect(serialized).not.toContain(secret);
      }
      expect(detectUnredactedSecrets(serialized, knownSecrets)).toEqual([]);
    }
  });

  it('14. HAR redaction: scrubs Authorization, Cookie, Set-Cookie, password, client_secret, access_token, refresh_token while preserving structural metadata', () => {
    const synJwt = createSyntheticJwt({
      sub: 'har-user',
      sessionId: 'har-sess-1',
      expiresInSeconds: 300,
    });
    const rawRefresh = 'syn_har_refresh_secret_123456';
    const rawCookie = 'syn_har_cookie_secret_789012';
    const rawPassword = 'SynHarPassword!9988';
    const rawClientSecret = 'syn_har_client_secret_554433';

    const harDoc = {
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: new Date().toISOString(),
            time: 24,
            request: {
              method: 'POST',
              url: `${targetApp.baseUrl}/oauth/token?client_secret=${rawClientSecret}`,
              headers: [
                { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
                { name: 'Authorization', value: 'Basic c3luOnBhc3N3b3Jk' },
              ],
              queryString: [{ name: 'client_secret', value: rawClientSecret }],
              postData: {
                mimeType: 'application/x-www-form-urlencoded',
                text: `grant_type=password&username=har-user&password=${rawPassword}&client_secret=${rawClientSecret}`,
              },
            },
            response: {
              status: 200,
              headers: [
                { name: 'Content-Type', value: 'application/json' },
                {
                  name: 'Set-Cookie',
                  value: `ape_bff_sid=${rawCookie}; HttpOnly; Secure; SameSite=Strict; Path=/`,
                },
              ],
              cookies: [{ name: 'ape_bff_sid', value: rawCookie, httpOnly: true, secure: true }],
              content: {
                mimeType: 'application/json',
                text: JSON.stringify({
                  access_token: synJwt,
                  refresh_token: rawRefresh,
                  expires_in: 300,
                }),
              },
            },
          },
          {
            startedDateTime: new Date().toISOString(),
            time: 10,
            request: {
              method: 'GET',
              url: `${targetApp.baseUrl}/api/profile`,
              headers: [
                { name: 'Authorization', value: `Bearer ${synJwt}` },
                { name: 'Cookie', value: `ape_bff_sid=${rawCookie}` },
              ],
            },
            response: {
              status: 200,
              headers: [{ name: 'Content-Type', value: 'application/json' }],
              content: { mimeType: 'application/json', text: '{"user":"har-user"}' },
            },
          },
        ],
      },
    };

    const knownSecrets = [synJwt, rawRefresh, rawCookie, rawPassword, rawClientSecret];
    const policy = makeLocalPolicy();

    const redacted = redactHarDocument(harDoc);
    const redactedStr = JSON.stringify(redacted);
    for (const secret of knownSecrets) {
      expect(redactedStr).not.toContain(secret);
    }
    expect(redactedStr).toContain(REDACTED_PLACEHOLDER);

    const observations = extractAuthObservationsFromHar(harDoc, policy);
    expect(observations).toHaveLength(2);
    expect(observations[0]?.tokenFieldPaths.map((t) => t.path)).toContain('$.access_token');
    expect(observations[0]?.tokenFieldPaths.map((t) => t.path)).toContain('$.refresh_token');
    expect(observations[0]?.setCookieMetadata).toEqual([
      expect.objectContaining({ name: 'ape_bff_sid', httpOnly: true, secure: true }),
    ]);
    expect(observations[0]?.oauthSignals?.grantType).toBe('password');

    const obsStr = JSON.stringify(observations);
    for (const secret of knownSecrets) {
      expect(obsStr).not.toContain(secret);
    }

    const ingested = ingestHarDocument(harDoc as Record<string, unknown>, {
      allowedDomains: ['127.0.0.1'],
      knownSecrets,
    });
    expect(ingested.transactions).toHaveLength(2);
    expect(detectUnredactedSecrets(JSON.stringify(ingested), knownSecrets)).toEqual([]);
  });

  it('15 & 16. k6 and JMeter generation: compiles auth-aware scripts with dynamic nested extraction, 401 retry, per-VU isolation, and zero hardcoded tokens', async () => {
    const authProfile: AuthenticationProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/alt-login`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/alt-login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type', 'Set-Cookie'],
          setCookieMetadata: [{ name: 'ape_session', httpOnly: false, secure: false, path: '/' }],
          tokenFieldPaths: [
            { path: '$.data.auth.sessionJwt', fieldName: 'sessionJwt', looksLikeJwt: true },
            { path: '$.data.auth.refresh_token', fieldName: 'refresh_token', looksLikeJwt: false },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
        {
          method: 'POST',
          redactedUrl: `${targetApp.baseUrl}/api/auth/refresh`,
          origin: targetApp.baseUrl,
          normalizedPath: '/api/auth/refresh',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    const journey = makeAuthJourney(targetApp.baseUrl, '/api/auth/alt-login');
    const correlationPlan = buildCorrelationPlan({ journey, authProfile });
    const workload = buildWorkloadProfile({
      applicationId: 'synthetic-store',
      testType: 'load',
      virtualUsers: 10,
      journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
    });
    const store = new WorkloadAndScriptStore(tempWorkspace);

    // 15. k6 generation
    const k6Result = await store.generateAndPersistScript({
      journey,
      correlationPlan,
      workload,
      engine: 'k6',
      authProfile,
    });
    expect(k6Result.validation.valid).toBe(true);
    expect(k6Result.validation.secretScanPassed).toBe(true);

    const k6Code = compileK6Script({ journey, correlationPlan, workload, authProfile });
    expect(k6Code).toContain('let vuAuth = null;');
    expect(k6Code).not.toContain('export function setup()');
    expect(k6Code).toContain('authenticateVu()');
    expect(k6Code).toContain('executeWithAuthRetry');
    expect(k6Code).toContain("body?.['data']?.['auth']?.['sessionJwt']");
    expect(k6Code).toContain('Authorization');

    const k6Validation = validateGeneratedScriptContent({
      artifact: k6Result.artifact,
      content: k6Code,
      correlationPlan,
      authProfile,
    });
    expect(k6Validation.valid).toBe(true);
    expect(k6Validation.secretScanPassed).toBe(true);

    // 16. JMeter generation
    const jmxResult = await store.generateAndPersistScript({
      journey,
      correlationPlan,
      workload,
      engine: 'jmeter',
      authProfile,
    });
    expect(jmxResult.validation.valid).toBe(true);
    expect(jmxResult.validation.secretScanPassed).toBe(true);

    const jmxCode = compileJMeterScript({ journey, correlationPlan, workload, authProfile });
    expect(jmxCode).toContain('<CookieManager');
    expect(jmxCode).toContain('<boolProp name="CookieManager.clearEachIteration">false</boolProp>');
    expect(jmxCode).toContain('<OnceOnlyController');
    expect(jmxCode).toContain('<JSONPostProcessor');
    expect(jmxCode).toContain('$.data.auth.sessionJwt');
    expect(jmxCode).toContain('<HeaderManager');
    expect(jmxCode).toContain('Authorization');
    expect(jmxCode).toContain('<IfController');

    const jmxValidation = validateGeneratedScriptContent({
      artifact: jmxResult.artifact,
      content: jmxCode,
      correlationPlan,
      authProfile,
    });
    expect(jmxValidation.valid).toBe(true);
    expect(jmxValidation.secretScanPassed).toBe(true);
  });

  it('17. Unauthorized origin rejection (redirect, non-allowlisted domain, https->http downgrade) + /auth-agent + /ape automatic auth delegation', async () => {
    // 17a. Cross-origin redirect target from live /api/redirect-external is rejected fail-closed
    const redirectRes = await fetch(`${targetApp.baseUrl}/api/redirect-external`, {
      redirect: 'manual',
    });
    expect(redirectRes.status).toBe(302);
    const externalRedirectLocation = redirectRes.headers.get('location') ?? '';
    expect(externalRedirectLocation).toBe('https://evil.example.net/steal');

    const policy = makeLocalPolicy();
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: targetApp.baseUrl,
    });

    expect(() =>
      observer.observeHttpExchange({
        method: 'GET',
        url: externalRedirectLocation,
        status: 200,
      }),
    ).toThrow(PolicyViolationError);

    expect(() =>
      policy.assertAuthOriginAllowed({
        url: externalRedirectLocation,
        appBaseUrl: targetApp.baseUrl,
        isTokenBearingRequest: true,
      }),
    ).toThrow(PolicyViolationError);

    // Non-allowlisted domain rejected
    expect(() =>
      policy.assertAuthOriginAllowed({
        url: 'https://untrusted.example.org/api/profile',
        appBaseUrl: targetApp.baseUrl,
        isTokenBearingRequest: true,
      }),
    ).toThrow(PolicyViolationError);

    // https -> http scheme downgrade rejected fail-closed
    const httpsPolicy = new PolicyEngine({
      allowedDomains: ['secure.example.com'],
      readOnlyByDefault: true,
      authPolicy: {
        allowedAuthOrigins: ['https://secure.example.com'],
        allowCrossOriginTokenPropagation: false,
        requireApprovalForCredentialExchange: false,
        requireApprovalForInteractiveAuth: false,
      },
    });
    expect(() =>
      httpsPolicy.assertAuthOriginAllowed({
        url: 'http://secure.example.com/api/profile',
        appBaseUrl: 'https://secure.example.com',
        isTokenBearingRequest: true,
      }),
    ).toThrow(PolicyViolationError);

    // TokenLifecycleManager also rejects external redirect origin fail-closed
    const basicProfile = analyzeAuthenticationProfile({
      applicationId: 'synthetic-store',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      observations: [],
    });
    const mgr = new TokenLifecycleManager({
      profile: basicProfile,
      baseUrl: targetApp.baseUrl,
      policyEngine: policy,
      secretProvider: new LocalSecretProvider(tempWorkspace, {}),
    });
    try {
      await expect(
        mgr.getAuthHeadersForRequest({
          vuId: 'vu-evil',
          targetUrl: externalRedirectLocation,
        }),
      ).rejects.toThrow(PolicyViolationError);
    } finally {
      mgr.dispose();
    }

    // 17b. /auth-agent command + /ape automatic authentication-intelligence delegation
    const events: RuntimeEvent[] = [];
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-auth-e2e-17',
      defaultExecutionMode: 'deterministic',
    });
    const unsub = runtime.eventStream.subscribe((evt) => events.push(evt));

    try {
      const openApiRes = await fetch(`${targetApp.baseUrl}/openapi.json`);
      await writeFile(
        join(tempWorkspace, 'openapi.json'),
        JSON.stringify(await openApiRes.json(), null, 2),
        'utf8',
      );

      await runtime.executeInput(
        `/app add synthetic-store --url ${targetApp.baseUrl} --env local --openapi openapi.json`,
      );

      // /auth-agent command
      const authCmdRes = await runtime.executeInput('/auth-agent');
      expect(authCmdRes.status).toBe('completed');
      const authStore = new AuthProfileStore(tempWorkspace);
      const persistedProfile = await authStore.loadProfile('synthetic-store');
      expect(persistedProfile).not.toBeNull();
      expect(persistedProfile?.applicationId).toBe('synthetic-store');

      // /ape automatically delegates authentication-intelligence before correlation & script generation
      const apeRes = await runtime.executeInput(
        '/ape Authenticated performance engineering --approve --approved-by auth-lead',
      );
      expect(apeRes.status).toBe('completed');
      const apeOrchId = apeRes.orchestrationId;
      expect(apeOrchId).toBeTruthy();
      if (apeOrchId) {
        const state = await runtime.supervisor.getOrchestrationState(apeOrchId);
        const taskCaps = (state?.tasks ?? []).map((t) => t.requiredCapability);
        expect(taskCaps).toContain('authentication-intelligence');
        expect(taskCaps.indexOf('authentication-intelligence')).toBeLessThan(
          taskCaps.indexOf('correlation-analysis'),
        );
        expect(taskCaps.indexOf('correlation-analysis')).toBeLessThan(
          taskCaps.indexOf('script-generation'),
        );
      }

      expect(events.some((e) => e.agentId === 'live-auth-intelligence-agent')).toBe(true);
    } finally {
      unsub();
      await runtime.dispose();
    }
  }, 30_000);
});
