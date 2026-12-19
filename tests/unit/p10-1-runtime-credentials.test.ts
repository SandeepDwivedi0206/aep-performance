import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplicationRegistry } from '@ape/integrations';
import {
  LocalMemoryManager,
  loadSanitizedAuthProfile,
  saveSanitizedAuthProfile,
} from '@ape/memory';
import { LocalSecretProvider, PolicyEngine, validateOriginSafety } from '@ape/policy';
import { ApplicationContextResolver, SessionManager } from '@ape/runtime';
import {
  AuthenticationProfileSchema,
  CURRENT_SCHEMA_VERSION,
  PolicyViolationError,
  ValidationError,
  detectRawSecretsInText,
  ensureApeWorkspace,
  type AuthenticationProfile,
} from '@ape/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('P10 Wave 1: Secret Guard, Policy Controls, Memory Guard, and Runtime Foundation', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p10-wave1-'));
    await ensureApeWorkspace(tempDir, 'p10-wave1-test');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('LocalSecretProvider vault operations', () => {
    it('supports setSecret, rotateSecret, listSecretKeys, deleteSecret, and checkAvailability without exposing raw values', async () => {
      const provider = new LocalSecretProvider(tempDir, {
        ENV_API_KEY: 'env-key-value-1234',
      });

      const initialSecret = 'SuperSecretPassword!99';
      const setRes = await provider.setSecret('APP_PASSWORD', initialSecret);
      expect(setRes.key).toBe('APP_PASSWORD');
      expect(setRes.maskedPreview).not.toContain(initialSecret);
      expect(setRes.maskedPreview).toContain('PRESENT');

      const keys = await provider.listSecretKeys();
      expect(keys).toHaveLength(1);
      expect(keys[0]?.key).toBe('APP_PASSWORD');
      expect(JSON.stringify(keys)).not.toContain(initialSecret);

      const availability = await provider.checkAvailability(
        {
          password: {
            name: 'password',
            source: 'local_vault_ref',
            key: 'APP_PASSWORD',
            required: true,
            description: 'App login password',
          },
          apiKey: {
            name: 'apiKey',
            source: 'env',
            key: 'ENV_API_KEY',
            required: true,
            description: 'Env API key',
          },
          missingSecret: {
            name: 'missingSecret',
            source: 'local_vault_ref',
            key: 'DOES_NOT_EXIST',
            required: true,
            description: 'Missing secret',
          },
        },
        'demo-profile',
      );

      expect(availability.profileName).toBe('demo-profile');
      expect(availability.available).toBe(false);
      expect(availability.missingKeys).toEqual(['missingSecret']);
      expect(JSON.stringify(availability)).not.toContain(initialSecret);
      expect(JSON.stringify(availability)).not.toContain('env-key-value-1234');

      const rotatedSecret = 'RotatedSecretPassword!2026';
      const rotRes = await provider.rotateSecret('APP_PASSWORD', rotatedSecret);
      expect(rotRes.maskedPreview).not.toContain(rotatedSecret);

      const resolved = await provider.resolveRef({
        name: 'password',
        source: 'local_vault_ref',
        key: 'APP_PASSWORD',
        required: true,
        description: '',
      });
      expect(resolved.present).toBe(true);
      expect(resolved.revealForTransportOnly()).toBe(rotatedSecret);

      const deleted = await provider.deleteSecret('APP_PASSWORD');
      expect(deleted).toBe(true);
      const deletedAgain = await provider.deleteSecret('APP_PASSWORD');
      expect(deletedAgain).toBe(false);
    });
  });

  describe('LocalMemoryManager write-time secret guard & AuthProfile persistence', () => {
    it('blocks persisting raw Bearer tokens, JWTs, Basic auth, and plaintext passwords in putJson and putMarkdown', async () => {
      const memory = new LocalMemoryManager(tempDir);
      await memory.initialize();

      const fakeJwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345';

      await expect(
        memory.putJson({
          id: 'bad-jwt-record',
          applicationId: 'shop-app',
          category: 'applications',
          title: 'Leaked JWT',
          content: { header: `Bearer ${fakeJwt}` },
        }),
      ).rejects.toThrow(ValidationError);

      await expect(
        memory.putJson({
          id: 'bad-pass-record',
          applicationId: 'shop-app',
          category: 'applications',
          title: 'Leaked Password',
          content: { password: 'my-plaintext-password-999' },
        }),
      ).rejects.toThrow(/UNREDACTED_SECRET_PERSISTENCE_BLOCKED/);

      await expect(
        memory.putMarkdown({
          id: 'bad-md-record',
          applicationId: 'shop-app',
          category: 'engineering',
          title: 'Leaked Basic Auth',
          markdownBody: 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
        }),
      ).rejects.toThrow(/UNREDACTED_SECRET_PERSISTENCE_BLOCKED/);

      // Safe runtime placeholders and redaction markers must be allowed
      const safeRecord = await memory.putJson({
        id: 'safe-template-record',
        applicationId: 'shop-app',
        category: 'applications',
        title: 'Safe Runtime Template',
        content: {
          password: '__ENV.APP_PASSWORD',
          access_token: 'vuAuth.accessToken',
          refresh_token: '***REDACTED***',
          api_key: '${API_KEY}',
        },
      });
      expect(safeRecord.id).toBe('safe-template-record');
      expect(detectRawSecretsInText(JSON.stringify(safeRecord.content))).toEqual([]);
    });

    it('saves and loads sanitized AuthenticationProfile under category applications', async () => {
      const memory = new LocalMemoryManager(tempDir);
      await memory.initialize();

      const now = new Date().toISOString();
      const profile: AuthenticationProfile = AuthenticationProfileSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'auth-profile-demo-app',
        applicationId: 'demo-app',
        environment: 'staging',
        primaryMechanism: 'bearer_jwt',
        detectedMechanisms: ['json_login_api', 'bearer_jwt'],
        allowedOrigins: ['https://staging.example.com'],
        idpOrigins: ['https://auth.example.com'],
        authEndpoints: {
          login: '/api/v1/login',
          refresh: '/api/v1/refresh',
        },
        tokens: [
          {
            tokenKind: 'access_token',
            extractionLocation: 'json_body',
            extractionExpression: '$.access_token',
            injectionLocation: 'header',
            injectionTargetName: 'Authorization',
            injectionTemplate: 'Bearer ${access_token}',
            estimatedTtlSeconds: 900,
            refreshBeforeExpirySeconds: 60,
            rotatesOnRefresh: false,
            jwtClaimKeys: ['sub', 'exp', 'scope'],
          },
        ],
        endpointDependencies: [
          {
            endpointId: 'ep-orders',
            method: 'GET',
            normalizedPath: '/api/v1/orders',
            requiresAuth: true,
            authScheme: 'Bearer',
            requiredTokenKinds: ['access_token'],
            requiredScopes: ['orders:read'],
            authHeaderOrCookieNames: ['Authorization'],
            cookieSessionDependency: false,
            refreshBehavior: 'refresh_token',
            observedChallengeStatuses: [401],
            wwwAuthenticateSchemes: ['Bearer'],
            requiresCsrf: false,
            canTriggerReauth: true,
            verificationStatus: 'verified',
            confidence: 0.92,
          },
        ],
        sessionIsolation: 'per_vu_isolated',
        failurePolicy: {
          failClosed: true,
          reauthOnStatuses: [401],
          maxReauthRetriesPerIteration: 1,
          abortVuOnAuthFailure: true,
        },
        requiredSecretRefs: [
          {
            name: 'login_password',
            source: 'local_vault_ref',
            key: 'DEMO_APP_PASSWORD',
            required: true,
            description: 'Demo user password',
          },
        ],
        approvalRequiredForLiveAuth: true,
        confidence: 0.9,
        evidence: [],
        generatedAt: now,
        updatedAt: now,
      });

      const saved = await saveSanitizedAuthProfile(memory, profile);
      expect(saved.category).toBe('applications');
      expect(saved.id).toBe('auth-profile-demo-app');

      const loaded = await loadSanitizedAuthProfile(memory, 'demo-app');
      expect(loaded).not.toBeNull();
      expect(loaded?.primaryMechanism).toBe('bearer_jwt');
      expect(loaded?.tokens[0]?.jwtClaimKeys).toEqual(['sub', 'exp', 'scope']);
    });
  });

  describe('PolicyEngine auth origin, load safety bounds, and API verification controls', () => {
    it('enforces origin safety, blocks scheme downgrade and cross-origin token leak', () => {
      const downgrade = validateOriginSafety(
        'http://app.example.com/api/me',
        ['https://app.example.com'],
        ['app.example.com'],
      );
      expect(downgrade.safe).toBe(false);
      expect(downgrade.reason).toMatch(/downgrade/i);

      const metadataCheck = validateOriginSafety(
        'http://169.254.169.254/latest/meta-data/',
        ['http://169.254.169.254'],
        ['169.254.169.254'],
      );
      expect(metadataCheck.safe).toBe(false);

      const policy = new PolicyEngine({
        allowedDomains: ['app.example.com', 'other.example.com'],
        authPolicy: {
          allowedAuthOrigins: ['https://idp.example.com'],
          allowCrossOriginTokenPropagation: false,
        },
      });

      const sameOrigin = policy.assertAuthOriginAllowed({
        url: 'https://app.example.com/api/orders',
        appBaseUrl: 'https://app.example.com',
        isTokenBearingRequest: true,
      });
      expect(sameOrigin.allowed).toBe(true);

      expect(() =>
        policy.assertAuthOriginAllowed({
          url: 'https://other.example.com/api/leak',
          appBaseUrl: 'https://app.example.com',
          isTokenBearingRequest: true,
        }),
      ).toThrow(PolicyViolationError);

      try {
        policy.assertAuthOriginAllowed({
          url: 'https://other.example.com/api/leak',
          appBaseUrl: 'https://app.example.com',
          isTokenBearingRequest: true,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(PolicyViolationError);
        expect((err as PolicyViolationError).rule).toBe('cross_origin_token_leak');
      }
    });

    it('enforces load safety bounds, production target restriction, and stress escalation cap', () => {
      const policy = new PolicyEngine({
        allowedDomains: ['staging.example.com', 'prod.example.com'],
        loadSafetyPolicy: {
          maxConcurrentUsers: 50,
          maxRequestRateRps: 100,
          maxTestDurationSeconds: 600,
          blockProductionTargetsByDefault: true,
          requireApprovalForStressTest: true,
        },
      });

      // Normal staging load test within bounds passes
      const allowed = policy.assertLoadTestWithinSafetyBounds({
        targetUrl: 'https://staging.example.com/api',
        environment: 'staging',
        testType: 'load',
        peakVus: 25,
        peakRps: 50,
        durationSeconds: 120,
      });
      expect(allowed.allowed).toBe(true);

      // Production without approval is blocked
      expect(() =>
        policy.assertLoadTestWithinSafetyBounds({
          targetUrl: 'https://prod.example.com/api',
          environment: 'production',
          testType: 'load',
          peakVus: 10,
          durationSeconds: 60,
        }),
      ).toThrow(PolicyViolationError);

      // Stress test without approval is blocked
      expect(() =>
        policy.assertLoadTestWithinSafetyBounds({
          targetUrl: 'https://staging.example.com/api',
          environment: 'staging',
          testType: 'stress',
          peakVus: 30,
          durationSeconds: 120,
        }),
      ).toThrow(PolicyViolationError);

      // Stress test exceeding approvedMaxVus is strictly blocked (no auto-escalation)
      expect(() =>
        policy.assertLoadTestWithinSafetyBounds({
          targetUrl: 'https://staging.example.com/api',
          environment: 'staging',
          testType: 'stress',
          peakVus: 45,
          durationSeconds: 120,
          approvedBy: 'perf-lead',
          approvedMaxVus: 30,
        }),
      ).toThrow(PolicyViolationError);

      // Exceeding policy maxConcurrentUsers is blocked
      expect(() =>
        policy.assertLoadTestWithinSafetyBounds({
          targetUrl: 'https://staging.example.com/api',
          environment: 'staging',
          testType: 'load',
          peakVus: 80,
          durationSeconds: 120,
          approvedBy: 'perf-lead',
        }),
      ).toThrow(PolicyViolationError);
    });

    it('auto-allows safe_read_only API verification and requires approval for mutating endpoints', () => {
      const policy = new PolicyEngine({
        allowedDomains: ['localhost'],
      });

      const readOnly = policy.assertApiVerificationAllowed({
        url: 'http://localhost:3000/api/items',
        method: 'GET',
        riskClass: 'safe_read_only',
      });
      expect(readOnly.allowed).toBe(true);

      expect(() =>
        policy.assertApiVerificationAllowed({
          url: 'http://localhost:3000/api/items',
          method: 'POST',
          riskClass: 'mutating_state_change',
        }),
      ).toThrow(PolicyViolationError);

      const approvedMutation = policy.assertApiVerificationAllowed({
        url: 'http://localhost:3000/api/items',
        method: 'POST',
        riskClass: 'mutating_state_change',
        approvedBy: 'qa-lead',
      });
      expect(approvedMutation.allowed).toBe(true);
    });
  });

  describe('SessionManager and ApplicationContextResolver', () => {
    it('persists session state and resolves application + credential profile without leaking raw secrets', async () => {
      const sessionManager = new SessionManager(tempDir);
      const session = await sessionManager.createSession({
        sessionId: 'sess-wave1',
        activeApplicationId: 'orders-app',
        activeCredentialProfile: 'orders-staging-creds',
        environment: 'staging',
      });
      expect(session.sessionId).toBe('sess-wave1');

      const withHistory = await sessionManager.appendHistory('sess-wave1', {
        timestamp: new Date().toISOString(),
        input: '/explore orders-app',
        resolvedCommand: '/explore',
        status: 'completed',
        orchestrationId: 'orch-001',
        summary: 'Discovered 12 endpoints',
      });
      expect(withHistory.history).toHaveLength(1);
      expect(withHistory.activeOrchestrationId).toBe('orch-001');

      const reloadedSession = await sessionManager.getSession('sess-wave1');
      expect(reloadedSession?.activeApplicationId).toBe('orders-app');
      expect(reloadedSession?.history).toHaveLength(1);

      const appRegistry = new ApplicationRegistry(tempDir);
      await appRegistry.registerApplication({
        id: 'orders-app',
        name: 'Orders API',
        baseUrl: 'http://localhost:4000',
        environment: 'staging',
      });

      const resolver = new ApplicationContextResolver(tempDir, {
        applicationRegistry: appRegistry,
      });

      const rawPassword = 'OrdersStagingPassword#2026';
      const setSecretResult = await resolver.setProfileSecret({
        profileName: 'orders-staging-creds',
        refName: 'password',
        secretKey: 'ORDERS_STAGING_PASSWORD',
        value: rawPassword,
        applicationId: 'orders-app',
        authMethod: 'json_login',
      });
      expect(setSecretResult.maskedPreview).not.toContain(rawPassword);

      // Verify credential profile file on disk contains ZERO raw secret
      const profileFileRaw = await readFile(
        resolver.getCredentialProfileFilePath('orders-staging-creds'),
        'utf8',
      );
      expect(profileFileRaw).not.toContain(rawPassword);
      expect(profileFileRaw).toContain('ORDERS_STAGING_PASSWORD');

      const context = await resolver.resolveApplicationContext({
        session: reloadedSession ?? undefined,
      });
      expect(context.application?.id).toBe('orders-app');
      expect(context.credentialProfile?.profileName).toBe('orders-staging-creds');
      expect(context.credentialAvailability?.available).toBe(true);
      expect(context.credentialAvailability?.missingKeys).toEqual([]);

      const rotated = await resolver.rotateProfileSecret({
        profileName: 'orders-staging-creds',
        refName: 'password',
        newValue: 'OrdersStagingRotated#2027',
      });
      expect(rotated.profile.rotatedAt).toBeDefined();
      expect(rotated.maskedPreview).not.toContain('OrdersStagingRotated#2027');
    });
  });
});
