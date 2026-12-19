import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentRegistry,
  P10_AUTH_INTELLIGENCE_AGENT_DEFINITION,
  registerP10AuthIntelligenceAgent,
  registerP2DiscoveryAgents,
} from '@ape/agents';
import { DeterministicPlannerAdapter } from '@ape/orchestrator';
import {
  LocalSecretProvider,
  PolicyEngine,
  REDACTED_PLACEHOLDER,
  detectUnredactedSecrets,
} from '@ape/policy';
import {
  ApeError,
  CURRENT_SCHEMA_VERSION,
  JourneyIRSchema,
  PolicyViolationError,
  type AgentContext,
  type AgentTask,
  type AuthenticationProfile,
  type JourneyIR,
  type AgentMemoryRecord,
} from '@ape/shared';
import {
  AuthProfileStore,
  AuthorizedAuthTrafficObserver,
  analyzeAuthenticationProfile,
} from '../../packages/integrations/src/auth-traffic-observer.js';
import { buildCorrelationPlan } from '../../packages/integrations/src/correlation-engine.js';
import {
  extractAuthObservationsFromHar,
  extractNestedTokenFieldPaths,
  ingestHarDocument,
  inspectJwtStructureInMemory,
  redactHarDocument,
} from '../../packages/integrations/src/har-discovery.js';
import {
  WorkloadAndScriptStore,
  compileJMeterScript,
  compileK6Script,
  validateGeneratedScriptContent,
} from '../../packages/integrations/src/script-generation.js';
import { TokenLifecycleManager } from '../../packages/integrations/src/token-lifecycle-manager.js';
import {
  buildWorkloadProfile,
  enforceWorkloadSafetyPolicy,
} from '../../packages/integrations/src/workload-profiles.js';

function makeFakeJwt(expOffsetSec = 300): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + expOffsetSec;
  const payload = Buffer.from(
    JSON.stringify({ sub: 'user-123', scope: 'read:orders', iat, exp }),
  ).toString('base64url');
  return `${header}.${payload}.signatureSegment123456`;
}

function makePolicy(allowedDomains: string[] = ['localhost', '127.0.0.1']): PolicyEngine {
  return new PolicyEngine({
    allowedDomains,
    readOnlyByDefault: true,
  });
}

function makeSampleJourney(): JourneyIR {
  const now = new Date().toISOString();
  return JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'jrn-checkout-auth',
    applicationId: 'shop-app',
    environment: 'staging',
    name: 'Authenticated Order Search',
    baseUrl: 'http://localhost:4000',
    clusterKey: 'auth-orders',
    entryPoint: '/api/v1/auth/login',
    signatureFingerprint: 'fp-auth-checkout-001',
    steps: [
      {
        id: 'step-login',
        order: 1,
        name: 'Login',
        method: 'POST',
        path: '/api/v1/auth/login',
        normalizedPath: '/api/v1/auth/login',
        expectedStatuses: [200],
        requiresAuth: false,
        isStateChanging: true,
        headers: {},
        queryParams: {},
        thinkTimeMs: 250,
      },
      {
        id: 'step-orders',
        order: 2,
        name: 'List Orders',
        method: 'GET',
        path: '/api/v1/orders',
        normalizedPath: '/api/v1/orders',
        expectedStatuses: [200],
        requiresAuth: true,
        isStateChanging: false,
        headers: {},
        queryParams: { status: 'open', tenant: '{{tenant_id}}' },
        thinkTimeMs: 250,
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
        consumedByStepIds: ['step-orders'],
        confidence: 0.95,
        rationale: 'Login issues access token',
      },
    ],
    confidence: 0.95,
    createdAt: now,
    updatedAt: now,
  });
}

describe('Wave 2A: HAR Auth Observation & Redaction', () => {
  it('extracts nested token paths, Set-Cookie HttpOnly metadata, OAuth2 signals, and redacts HAR completely', () => {
    const fakeJwt = makeFakeJwt(600);
    const rawRefresh = 'rt_live_super_secret_refresh_99999';
    const rawCookie = 'sess_live_secret_cookie_88888';
    const rawPassword = 'UltraSecretPassword!123';

    const harDoc = {
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: '2026-12-18T10:00:00.000Z',
            time: 42,
            request: {
              method: 'POST',
              url: 'http://localhost:4000/oauth2/token?client_secret=cs_query_secret_123',
              headers: [
                { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
                { name: 'Authorization', value: 'Basic dXNlcjpwYXNzMTIzNDU2' },
              ],
              queryString: [{ name: 'client_secret', value: 'cs_query_secret_123' }],
              postData: {
                mimeType: 'application/x-www-form-urlencoded',
                text: `grant_type=authorization_code&code_challenge=abc123&scope=openid+profile&password=${rawPassword}`,
              },
            },
            response: {
              status: 200,
              headers: [
                { name: 'Content-Type', value: 'application/json' },
                {
                  name: 'Set-Cookie',
                  value: `bff_sid=${rawCookie}; HttpOnly; Secure; SameSite=Lax; Path=/`,
                },
              ],
              cookies: [{ name: 'bff_sid', value: rawCookie, httpOnly: true, secure: true }],
              content: {
                mimeType: 'application/json',
                text: JSON.stringify({
                  data: {
                    auth: {
                      accessToken: fakeJwt,
                      refresh_token: rawRefresh,
                      id_token: fakeJwt,
                      expires_in: 600,
                    },
                  },
                }),
              },
            },
          },
          {
            startedDateTime: '2026-12-18T10:00:01.000Z',
            time: 18,
            request: {
              method: 'GET',
              url: 'http://localhost:4000/api/v1/orders',
              headers: [
                { name: 'Authorization', value: `Bearer ${fakeJwt}` },
                { name: 'Cookie', value: `bff_sid=${rawCookie}` },
              ],
            },
            response: {
              status: 401,
              headers: [{ name: 'WWW-Authenticate', value: 'Bearer realm="api"' }],
              content: { mimeType: 'application/json', text: '{"error":"expired"}' },
            },
          },
        ],
      },
    };

    const policy = makePolicy(['localhost']);

    // 1. HAR redaction leaves zero raw secrets
    const redactedHar = redactHarDocument(harDoc);
    const serializedHar = JSON.stringify(redactedHar);
    expect(serializedHar).not.toContain(fakeJwt);
    expect(serializedHar).not.toContain(rawRefresh);
    expect(serializedHar).not.toContain(rawCookie);
    expect(serializedHar).not.toContain(rawPassword);
    expect(serializedHar).not.toContain('cs_query_secret_123');
    expect(serializedHar).toContain(REDACTED_PLACEHOLDER);

    // 2. JWT structural inspection discards raw token and extracts metadata
    const jwtMeta = inspectJwtStructureInMemory(fakeJwt);
    expect(jwtMeta?.alg).toBe('HS256');
    expect(jwtMeta?.claimKeys).toContain('sub');
    expect(jwtMeta?.estimatedTtlSeconds).toBe(600);

    // 3. extractAuthObservationsFromHar extracts nested paths, cookies, OAuth2 signals with zero raw secrets
    const observations = extractAuthObservationsFromHar(harDoc, policy);
    expect(observations).toHaveLength(2);
    const tokenObs = observations[0];
    expect(tokenObs?.tokenFieldPaths.map((t) => t.path)).toContain('$.data.auth.accessToken');
    expect(tokenObs?.tokenFieldPaths.map((t) => t.path)).toContain('$.data.auth.refresh_token');
    expect(tokenObs?.setCookieMetadata).toEqual([
      expect.objectContaining({ name: 'bff_sid', httpOnly: true, secure: true, sameSite: 'Lax' }),
    ]);
    expect(tokenObs?.oauthSignals?.grantType).toBe('authorization_code');
    expect(tokenObs?.oauthSignals?.hasPkce).toBe(true);
    expect(tokenObs?.oauthSignals?.hasIdToken).toBe(true);
    expect(tokenObs?.oauthSignals?.scopes).toEqual(['openid', 'profile']);

    const obsSerialized = JSON.stringify(observations);
    expect(obsSerialized).not.toContain(fakeJwt);
    expect(obsSerialized).not.toContain(rawRefresh);
    expect(obsSerialized).not.toContain(rawCookie);
    expect(detectUnredactedSecrets(obsSerialized)).toEqual([]);

    // 4. Backward-compatible ingestHarDocument still works and enriches transactions
    const ingested = ingestHarDocument(harDoc as Record<string, unknown>, {
      allowedDomains: ['localhost'],
    });
    expect(ingested.transactions).toHaveLength(2);
    expect(ingested.transactions[0]?.tokenFieldPaths?.length).toBeGreaterThan(0);

    // 5. AuthorizedAuthTrafficObserver rejects unauthorized origins fail-closed
    const observer = new AuthorizedAuthTrafficObserver({
      policyEngine: policy,
      appBaseUrl: 'http://localhost:4000',
    });
    expect(() =>
      observer.observeHttpExchange({
        method: 'GET',
        url: 'https://evil.example.com/steal',
        status: 200,
      }),
    ).toThrow(PolicyViolationError);
  });

  it('analyzes and persists AuthenticationProfile via AuthProfileStore with zero raw secrets', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'ape-p10-2a-authstore-'));
    try {
      const policy = makePolicy(['localhost']);
      const observer = new AuthorizedAuthTrafficObserver({
        policyEngine: policy,
        appBaseUrl: 'http://localhost:4000',
      });
      observer.observeHttpExchange({
        method: 'POST',
        url: 'http://localhost:4000/api/v1/auth/login',
        status: 200,
        responseBody: JSON.stringify({
          data: { auth: { sessionJwt: makeFakeJwt(180), refresh_token: 'rt_abc123456789' } },
        }),
      });
      observer.observeHttpExchange({
        method: 'GET',
        url: 'http://localhost:4000/api/v1/orders',
        status: 200,
        requestHeaders: { Authorization: `Bearer ${makeFakeJwt(180)}` },
      });

      const profile = analyzeAuthenticationProfile({
        applicationId: 'shop-app',
        baseUrl: 'http://localhost:4000',
        environment: 'staging',
        observations: observer.getObservations(),
      });

      expect(profile.primaryMechanism).toBe('bearer_jwt');
      expect(profile.authEndpoints.login).toBe('/api/v1/auth/login');
      expect(profile.tokens.some((t) => t.extractionExpression === '$.data.auth.sessionJwt')).toBe(
        true,
      );
      expect(
        profile.endpointDependencies.some(
          (d) => d.normalizedPath === '/api/v1/orders' && d.requiresAuth,
        ),
      ).toBe(true);

      const store = new AuthProfileStore(tmpDir);
      await store.saveProfile(profile);
      const loaded = await store.loadProfile('shop-app');
      expect(loaded?.id).toBe(profile.id);
      expect(detectUnredactedSecrets(JSON.stringify(loaded))).toEqual([]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A: TokenLifecycleManager', () => {
  it('supports alternative nested token field, JWT expiry proactive refresh, single-flight coalescing, per-VU isolation, and zero secret leaks', async () => {
    let clockMs = Date.now();
    let loginCalls = 0;
    let refreshCalls = 0;

    const fakeFetch: typeof fetch = vi.fn(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/v1/auth/login')) {
          loginCalls += 1;
          const tok = `tok_vu_${loginCalls}_${'x'.repeat(16)}`;
          return new Response(
            JSON.stringify({
              data: { auth: { sessionJwt: tok, refresh_token: `rt_${loginCalls}_secret` } },
              expires_in: 60,
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Set-Cookie': `sid=cookie_${loginCalls}_val; HttpOnly; Path=/`,
              },
            },
          );
        }
        if (url.endsWith('/api/v1/auth/refresh')) {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return new Response(
            JSON.stringify({
              data: { auth: { sessionJwt: `tok_refreshed_${refreshCalls}_${'y'.repeat(16)}` } },
              expires_in: 120,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const authHeader = new Headers(init?.headers).get('Authorization') ?? '';
        const cookieHeader = new Headers(init?.headers).get('Cookie') ?? '';
        return new Response(JSON.stringify({ authHeader, cookieHeader }), { status: 200 });
      },
    );

    const profile: AuthenticationProfile = analyzeAuthenticationProfile({
      applicationId: 'shop-app',
      baseUrl: 'http://localhost:4000',
      environment: 'local',
      observations: [
        {
          method: 'POST',
          redactedUrl: 'http://localhost:4000/api/v1/auth/login',
          origin: 'http://localhost:4000',
          normalizedPath: '/api/v1/auth/login',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type', 'Set-Cookie'],
          setCookieMetadata: [{ name: 'sid', httpOnly: true, secure: false, path: '/' }],
          tokenFieldPaths: [
            {
              path: '$.data.auth.sessionJwt',
              fieldName: 'sessionJwt',
              looksLikeJwt: false,
              estimatedTtlSeconds: 60,
            },
            {
              path: '$.data.auth.refresh_token',
              fieldName: 'refresh_token',
              looksLikeJwt: false,
            },
          ],
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
        {
          method: 'POST',
          redactedUrl: 'http://localhost:4000/api/v1/auth/refresh',
          origin: 'http://localhost:4000',
          normalizedPath: '/api/v1/auth/refresh',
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

    const secretProvider = new LocalSecretProvider(process.cwd(), {
      APE_AUTH_USERNAME: 'test-user',
      APE_AUTH_PASSWORD: 'test-password-123',
    });

    const mgr = new TokenLifecycleManager({
      profile,
      baseUrl: 'http://localhost:4000',
      policyEngine: makePolicy(['localhost']),
      secretProvider,
      fetchImpl: fakeFetch,
      nowMs: () => clockMs,
    });

    // Per-VU session isolation: vu-1 and vu-2 get distinct tokens & HttpOnly cookies
    const h1 = await mgr.getAuthHeadersForRequest({
      vuId: 'vu-1',
      targetUrl: 'http://localhost:4000/api/v1/orders',
    });
    const h2 = await mgr.getAuthHeadersForRequest({
      vuId: 'vu-2',
      targetUrl: 'http://localhost:4000/api/v1/orders',
    });
    expect(h1['Authorization']).toContain('tok_vu_1_');
    expect(h2['Authorization']).toContain('tok_vu_2_');
    expect(h1['Authorization']).not.toBe(h2['Authorization']);
    expect(h1['Cookie']).toContain('sid=cookie_1_val');
    expect(h2['Cookie']).toContain('sid=cookie_2_val');

    // Proactive refresh with single-flight coalescing on vu-1
    clockMs += 55_000;
    const [r1, r2] = await Promise.all([
      mgr.getAuthHeadersForRequest({
        vuId: 'vu-1',
        targetUrl: 'http://localhost:4000/api/v1/orders',
      }),
      mgr.getAuthHeadersForRequest({
        vuId: 'vu-1',
        targetUrl: 'http://localhost:4000/api/v1/orders',
      }),
    ]);
    expect(refreshCalls).toBe(1);
    expect(r1['Authorization']).toContain('tok_refreshed_1_');
    expect(r2['Authorization']).toContain('tok_refreshed_1_');

    // Unauthorized origin is rejected fail-closed
    await expect(
      mgr.getAuthHeadersForRequest({
        vuId: 'vu-1',
        targetUrl: 'https://evil.example.com/steal',
      }),
    ).rejects.toThrow(PolicyViolationError);

    // Diagnostics, toJSON(), and toString() contain ZERO raw tokens
    const diagJson = JSON.stringify(mgr.getRedactedDiagnostics());
    const toJsonStr = JSON.stringify(mgr);
    const toStr = mgr.toString();
    expect(diagJson).not.toContain('tok_vu_');
    expect(diagJson).not.toContain('tok_refreshed_');
    expect(diagJson).not.toContain('cookie_1_val');
    expect(toJsonStr).not.toContain('tok_refreshed_');
    expect(toStr).toContain(REDACTED_PLACEHOLDER);

    mgr.dispose();
    await expect(
      mgr.getAuthHeadersForRequest({
        vuId: 'vu-1',
        targetUrl: 'http://localhost:4000/api/v1/orders',
      }),
    ).rejects.toThrow(ApeError);
  });

  it('fails closed on missing credentials, 401 after bounded retry, and refresh failure; supports OAuth client_credentials', async () => {
    const oauthProfile = analyzeAuthenticationProfile({
      applicationId: 'oauth-app',
      baseUrl: 'http://localhost:4000',
      observations: [
        {
          method: 'POST',
          redactedUrl: 'http://localhost:4000/oauth2/token',
          origin: 'http://localhost:4000',
          normalizedPath: '/oauth2/token',
          status: 200,
          requestHeaderNames: ['Content-Type'],
          responseHeaderNames: ['Content-Type'],
          setCookieMetadata: [],
          tokenFieldPaths: [
            { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: false },
          ],
          oauthSignals: { grantType: 'client_credentials' },
          timestamp: new Date().toISOString(),
          source: 'http_probe',
        },
      ],
    });

    // Missing credentials -> AUTH_FAIL_CLOSED
    const missingMgr = new TokenLifecycleManager({
      profile: oauthProfile,
      baseUrl: 'http://localhost:4000',
      policyEngine: makePolicy(['localhost']),
      secretProvider: new LocalSecretProvider(process.cwd(), {}),
      fetchImpl: vi.fn(),
    });
    await expect(missingMgr.authenticateSession('vu-1')).rejects.toMatchObject({
      code: 'AUTH_FAIL_CLOSED',
    });

    // OAuth token endpoint succeeds, but protected endpoint always returns 401 -> fails closed after retry
    const always401Fetch: typeof fetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth2/token')) {
        return new Response(
          JSON.stringify({ access_token: 'oauth_tok_1234567890', expires_in: 60 }),
          {
            status: 200,
          },
        );
      }
      return new Response('Unauthorized', { status: 401 });
    });

    const okMgr = new TokenLifecycleManager({
      profile: oauthProfile,
      baseUrl: 'http://localhost:4000',
      policyEngine: makePolicy(['localhost']),
      secretProvider: new LocalSecretProvider(process.cwd(), {
        APE_AUTH_CLIENT_ID: 'client-1',
        APE_AUTH_CLIENT_SECRET: 'secret-1',
      }),
      fetchImpl: always401Fetch,
    });
    await expect(
      okMgr.executeAuthenticatedFetch({
        vuId: 'vu-1',
        url: 'http://localhost:4000/api/protected',
      }),
    ).rejects.toMatchObject({ code: 'AUTH_FAIL_CLOSED' });
  });
});

describe('Wave 2A: Workload Profiles (Load, Stress, Spike, Endurance) & Safety Policy', () => {
  const dist = [{ journeyId: 'jrn-checkout-auth', weightPct: 100 }];

  it('builds Load, Stress (strictly capped at approvedMaxVus), Spike, and Endurance profiles and enforces safety policy', () => {
    const loadWl = buildWorkloadProfile({
      applicationId: 'shop-app',
      testType: 'load',
      virtualUsers: 20,
      journeyDistribution: dist,
    });
    expect(loadWl.stages).toHaveLength(3);
    expect(loadWl.testType).toBe('load');

    // Stress escalation is strictly capped at approvedMaxVus (never auto-escalates to 200)
    const stressWl = buildWorkloadProfile({
      applicationId: 'shop-app',
      testType: 'stress',
      baselineVus: 10,
      peakVus: 200,
      approvedMaxVus: 40,
      journeyDistribution: dist,
    });
    expect(stressWl.virtualUsers).toBe(40);
    expect(Math.max(...(stressWl.stages ?? []).map((s) => s.targetVus ?? 0))).toBe(40);

    const spikeWl = buildWorkloadProfile({
      applicationId: 'shop-app',
      testType: 'spike',
      baselineVus: 5,
      peakVus: 30,
      journeyDistribution: dist,
    });
    expect(spikeWl.stages?.some((s) => s.label === 'spike-surge' && s.targetVus === 30)).toBe(true);
    expect(spikeWl.stages?.some((s) => s.label === 'spike-recovery' && s.targetVus === 5)).toBe(
      true,
    );

    const enduranceWl = buildWorkloadProfile({
      applicationId: 'shop-app',
      testType: 'endurance',
      virtualUsers: 15,
      steadyStateSeconds: 300,
      journeyDistribution: dist,
    });
    expect(
      enduranceWl.stopConditions?.some(
        (c) => c.metric === 'latency_degradation_pct' && c.abortTest,
      ),
    ).toBe(true);

    const policy = makePolicy(['localhost', 'staging.example.com']);
    // Stress requires explicit approval
    expect(() =>
      enforceWorkloadSafetyPolicy(stressWl, policy, {
        targetUrl: 'http://localhost:4000',
      }),
    ).toThrow(PolicyViolationError);

    // Approved stress within bounds passes
    const decision = enforceWorkloadSafetyPolicy(stressWl, policy, {
      targetUrl: 'http://localhost:4000',
      approvedBy: 'lead-perf-eng',
      approvedMaxVus: 40,
    });
    expect(decision.allowed).toBe(true);

    // Production target blocked without approval
    expect(() =>
      enforceWorkloadSafetyPolicy(loadWl, policy, {
        targetUrl: 'https://staging.example.com',
        environment: 'production',
      }),
    ).toThrow(PolicyViolationError);
  });
});

describe('Wave 2A: Auth-Aware k6 & JMeter Script Compilation and Validation', () => {
  it('compiles auth-aware k6 and JMeter scripts with query/cookie substitutions, per-VU isolation, and zero hardcoded secrets', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'ape-p10-2a-scripts-'));
    try {
      const journey = makeSampleJourney();
      const authProfile = analyzeAuthenticationProfile({
        applicationId: 'shop-app',
        baseUrl: 'http://localhost:4000',
        environment: 'staging',
        observations: [
          {
            method: 'POST',
            redactedUrl: 'http://localhost:4000/api/v1/auth/login',
            origin: 'http://localhost:4000',
            normalizedPath: '/api/v1/auth/login',
            status: 200,
            requestHeaderNames: ['Content-Type'],
            responseHeaderNames: ['Content-Type', 'Set-Cookie'],
            setCookieMetadata: [{ name: 'sid', httpOnly: true, secure: true }],
            tokenFieldPaths: [
              { path: '$.data.auth.sessionJwt', fieldName: 'sessionJwt', looksLikeJwt: true },
              {
                path: '$.data.auth.refresh_token',
                fieldName: 'refresh_token',
                looksLikeJwt: false,
              },
            ],
            timestamp: new Date().toISOString(),
            source: 'har',
          },
          {
            method: 'POST',
            redactedUrl: 'http://localhost:4000/api/v1/auth/refresh',
            origin: 'http://localhost:4000',
            normalizedPath: '/api/v1/auth/refresh',
            status: 200,
            requestHeaderNames: ['Content-Type'],
            responseHeaderNames: ['Content-Type'],
            setCookieMetadata: [],
            tokenFieldPaths: [],
            timestamp: new Date().toISOString(),
            source: 'har',
          },
        ],
      });

      const correlationPlan = buildCorrelationPlan({
        journey,
        authProfile,
        customRules: [
          {
            id: 'crule-tenant-q',
            variableName: 'tenant_id',
            kind: 'custom',
            mandatory: true,
            producerStepId: 'step-login',
            extractorType: 'jsonpath',
            expression: '$.tenantId',
            matchGroup: 1,
            injections: [
              {
                stepId: 'step-orders',
                location: 'query',
                targetName: 'tenant',
                templatePattern: '{{tenant_id}}',
              },
            ],
            reviewStatus: 'verified',
            confidence: 0.9,
            evidenceIds: [],
            rationale: 'Tenant query correlation',
          },
        ],
      });

      expect(correlationPlan.authProfileId).toBe(authProfile.id);
      const accessRule = correlationPlan.rules.find((r) => r.variableName === 'access_token');
      expect(accessRule?.expression).toBe('$.data.auth.sessionJwt');
      expect(accessRule?.lifecycleScope).toBe('per_vu');
      expect(accessRule?.refreshable).toBe(true);

      const workload = buildWorkloadProfile({
        applicationId: 'shop-app',
        testType: 'spike',
        virtualUsers: 10,
        peakVus: 25,
        pacingMs: 500,
        journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
      });

      const store = new WorkloadAndScriptStore(tmpDir);
      const k6Res = await store.generateAndPersistScript({
        journey,
        correlationPlan,
        workload,
        engine: 'k6',
        authProfile,
      });
      expect(k6Res.validation.valid).toBe(true);
      expect(k6Res.validation.secretScanPassed).toBe(true);

      const k6Content = compileK6Script({ journey, correlationPlan, workload, authProfile });
      expect(k6Content).toContain('let vuAuth = null;');
      expect(k6Content).not.toContain('export function setup()');
      expect(k6Content).toContain('authenticateVu()');
      expect(k6Content).toContain('executeWithAuthRetry');
      expect(k6Content).toContain("body?.['data']?.['auth']?.['sessionJwt']");
      expect(k6Content).toContain('status=open&tenant=${vars.tenant_id}');
      expect(k6Content).toContain('abortOnFail');

      const jmxRes = await store.generateAndPersistScript({
        journey,
        correlationPlan,
        workload,
        engine: 'jmeter',
        authProfile,
      });
      expect(jmxRes.validation.valid).toBe(true);
      expect(jmxRes.validation.secretScanPassed).toBe(true);

      const jmxContent = compileJMeterScript({ journey, correlationPlan, workload, authProfile });
      expect(jmxContent).toContain('<OnceOnlyController');
      expect(jmxContent).toContain(
        '<boolProp name="CookieManager.clearEachIteration">false</boolProp>',
      );
      expect(jmxContent).toContain('<IfController');
      expect(jmxContent).toContain('<TestAction');
      expect(jmxContent).toContain('$.data.auth.sessionJwt');
      expect(jmxContent).toContain('<stringProp name="Argument.name">tenant</stringProp>');
      expect(jmxContent).toContain('${tenant_id}');

      // Hardcoded access token is rejected by validateGeneratedScriptContent
      const poisoned = `${k6Content}\nconst bad = 'Bearer ${makeFakeJwt(300)}';\n`;
      const badReport = validateGeneratedScriptContent({
        artifact: k6Res.artifact,
        content: poisoned,
        correlationPlan,
        authProfile,
      });
      expect(badReport.valid).toBe(false);
      expect(badReport.secretScanPassed).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A: P10 Auth Intelligence Agent & Planner Wiring', () => {
  it('registers P10_AUTH_INTELLIGENCE_AGENT_DEFINITION, persists profile via memory facade, and plans auth before correlation', async () => {
    const registry = new AgentRegistry();
    registerP2DiscoveryAgents(registry);
    registerP10AuthIntelligenceAgent(registry);

    const registered = registry.getAgent(P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id);
    expect(registered?.definition.capabilities.map((c) => c.id)).toContain(
      'authentication-intelligence',
    );

    const storedRecords: AgentMemoryRecord[] = [];
    const mockContext = {
      memory: {
        putJson: vi.fn(
          async (input: {
            id: string;
            applicationId: string;
            category: string;
            title: string;
            content: Record<string, unknown>;
          }) => {
            const rec = {
              schemaVersion: CURRENT_SCHEMA_VERSION,
              id: input.id,
              applicationId: input.applicationId,
              category: input.category,
              title: input.title,
              format: 'json',
              tags: [],
              content: input.content,
              confidence: 0.9,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            } as unknown as AgentMemoryRecord;
            storedRecords.push(rec);
            return rec;
          },
        ),
      },
    } as unknown as AgentContext;

    const now = new Date().toISOString();
    const task: AgentTask = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'task-auth-1',
      planId: 'plan-1',
      orchestrationId: 'orch-1',
      applicationId: 'shop-app',
      title: 'Auth Intelligence',
      description: 'Analyze auth',
      requiredCapability: 'authentication-intelligence',
      status: 'running',
      actionType: 'read_only_discovery',
      targetUrl: 'http://localhost:4000',
      readOnly: true,
      requiresApproval: false,
      delegationDepth: 0,
      failedAgentIds: [],
      priority: 10,
      dependencies: [],
      input: {
        applicationId: 'shop-app',
        baseUrl: 'http://localhost:4000',
        allowedDomains: ['localhost'],
        authObservations: [
          {
            method: 'POST',
            redactedUrl: 'http://localhost:4000/api/login',
            origin: 'http://localhost:4000',
            normalizedPath: '/api/login',
            status: 200,
            requestHeaderNames: ['Content-Type'],
            responseHeaderNames: ['Content-Type'],
            setCookieMetadata: [],
            tokenFieldPaths: [
              { path: '$.access_token', fieldName: 'access_token', looksLikeJwt: true },
            ],
            timestamp: now,
            source: 'har',
          },
        ],
      },
      attempts: 1,
      maxAttempts: 3,
      timeoutMs: 30000,
      timestamps: { createdAt: now, updatedAt: now },
    };

    const handler = registry.getHandler(P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id);
    expect(handler).toBeDefined();
    if (!handler) {
      throw new Error('Expected p10-auth-intelligence-agent handler to be registered');
    }
    const result = await handler(task, mockContext);
    expect(result.status).toBe('completed');
    expect(storedRecords.some((r) => r.id === 'auth-profile-shop-app')).toBe(true);
    expect(
      result.recommendedNextActions.some((a) => a.requiredCapability === 'correlation-analysis'),
    ).toBe(true);

    // Planner schedules authentication-intelligence BEFORE correlation-analysis and prioritizes on /auth-agent
    const planner = new DeterministicPlannerAdapter();
    const plan = await planner.createPlan({
      orchestrationId: 'orch-auth',
      objective: '/auth-agent discover jwt login and prepare performance scripts',
      applicationId: 'shop-app',
      environment: 'local',
      targetUrl: 'http://localhost:4000',
      existingMemory: [],
      availableCapabilities: [
        ...P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.capabilities,
        {
          id: 'correlation-analysis',
          name: 'Correlation Analysis',
          category: 'correlation',
          description: 'Correlate dynamic values',
          readOnly: true,
          requiresApproval: false,
        },
        {
          id: 'script-generation',
          name: 'Script Generation',
          category: 'script_generation',
          description: 'Generate scripts',
          readOnly: true,
          requiresApproval: false,
        },
      ],
    });

    const authIdx = plan.tasks.findIndex(
      (t) => t.requiredCapability === 'authentication-intelligence',
    );
    const corrIdx = plan.tasks.findIndex((t) => t.requiredCapability === 'correlation-analysis');
    const scriptIdx = plan.tasks.findIndex((t) => t.requiredCapability === 'script-generation');
    expect(authIdx).toBeGreaterThanOrEqual(0);
    expect(authIdx).toBeLessThan(corrIdx);
    expect(corrIdx).toBeLessThan(scriptIdx);
    expect(plan.tasks[authIdx]?.priority).toBe(10);
  });

  it('discovers prefixed login paths, alternative sessionJwt token fields, scrubs form-urlencoded HAR bodies without knownSecrets, and avoids bearer_token false positives on English prose', () => {
    const now = new Date().toISOString();

    // 1. Prefixed login endpoint paths (/api/auth/jwt-login, /api/auth/form-login, /api/auth/alt-login)
    const prefixedPaths = [
      '/api/auth/jwt-login',
      '/api/auth/cookie-login',
      '/api/auth/httponly-login',
      '/api/auth/alt-login',
      '/api/auth/form-login',
    ];
    for (const loginPath of prefixedPaths) {
      const profile = analyzeAuthenticationProfile({
        applicationId: 'prefixed-login-app',
        baseUrl: 'http://localhost:4000',
        environment: 'local',
        observations: [
          {
            method: 'POST',
            redactedUrl: `http://localhost:4000${loginPath}`,
            origin: 'http://localhost:4000',
            normalizedPath: loginPath,
            status: 200,
            requestHeaderNames: ['Content-Type'],
            responseHeaderNames: ['Content-Type', 'Set-Cookie'],
            setCookieMetadata:
              loginPath.includes('cookie') || loginPath.includes('form')
                ? [{ name: 'sid', httpOnly: loginPath.includes('httponly'), secure: false }]
                : [],
            tokenFieldPaths: loginPath.includes('form')
              ? []
              : [{ path: '$.data.sessionJwt', fieldName: 'sessionJwt', looksLikeJwt: false }],
            timestamp: now,
            source: 'har',
          },
        ],
      });
      expect(profile.authEndpoints.login).toBe(loginPath);
      if (loginPath.includes('form')) {
        expect(profile.detectedMechanisms).toContain('form_login');
      } else {
        expect(profile.detectedMechanisms).toContain('json_login_api');
      }
    }

    // 2. Opaque alternative camelCase token field names (sessionJwt, authJwt, accessJwt, idJwt)
    const nestedFields = extractNestedTokenFieldPaths(
      JSON.stringify({
        data: {
          sessionJwt: 'opaque_non_jwt_session_value_12345',
          auth_jwt: 'opaque_auth_value_67890',
        },
      }),
    );
    expect(nestedFields.map((f) => f.path)).toContain('$.data.sessionJwt');
    expect(nestedFields.map((f) => f.path)).toContain('$.data.auth_jwt');

    // 3. ingestHarDocument scrubs application/x-www-form-urlencoded sensitive pairs even when knownSecrets is omitted
    const formHar = {
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: now,
            time: 12,
            request: {
              method: 'POST',
              url: 'http://localhost:4000/api/auth/form-login',
              headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
              postData: {
                mimeType: 'application/x-www-form-urlencoded',
                text: 'username=alice&password=PlainFormPass!99&client_secret=cs_raw_888&refresh_token=rt_raw_777&code_verifier=cv_raw_666',
              },
            },
            response: {
              status: 200,
              headers: [{ name: 'Content-Type', value: 'application/json' }],
              content: { mimeType: 'application/json', text: '{"ok":true}' },
            },
          },
        ],
      },
    };
    const ingestedWithoutKnownSecrets = ingestHarDocument(formHar, {
      allowedDomains: ['localhost'],
    });
    const preview = ingestedWithoutKnownSecrets.transactions[0]?.requestBodyPreview ?? '';
    expect(preview).toContain('username=alice');
    expect(preview).not.toContain('PlainFormPass!99');
    expect(preview).not.toContain('cs_raw_888');
    expect(preview).not.toContain('rt_raw_777');
    expect(preview).not.toContain('cv_raw_666');

    // 4. bearer_token pattern catches real/synthetic tokens without false-positiving on English prose
    expect(
      detectUnredactedSecrets('OpenAPI endpoint returning bearer access and Bearer token docs'),
    ).toEqual([]);
    expect(detectUnredactedSecrets('WWW-Authenticate: Bearer realm="synthetic-app"')).toEqual([]);
    expect(detectUnredactedSecrets('Authorization: Bearer token')).toEqual([]);
    expect(detectUnredactedSecrets(`Authorization: Bearer ${makeFakeJwt(300)}`)).toContain(
      'bearer_token',
    );
    expect(detectUnredactedSecrets('Header value Bearer syn_opaque_tok_987654')).toContain(
      'bearer_token',
    );
    expect(detectUnredactedSecrets('Authorization: Bearer opaquelettersonly')).toContain(
      'bearer_token',
    );
  });
});
