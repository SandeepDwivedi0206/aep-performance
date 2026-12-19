import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiVerificationEngine,
  ApplicationRegistry,
  ConsolidatedReportBuilder,
  EgoLiteBrowserAdapter,
  ExecutionOrchestrator,
  LiveHttpExplorer,
  TamperEvidentAuditLogger,
  WorkloadAndScriptStore,
  compileJMeterScript,
  compileK6Script,
  createWorkspaceBackup,
  readBoundedResponseText,
  restoreWorkspaceBackup,
  validateGeneratedScriptContent,
} from '@ape/integrations';
import {
  LocalSecretProvider,
  PolicyEngine,
  checkSecretsGitignored,
  validateTargetUrlWithDns,
} from '@ape/policy';
import {
  ApiEndpointSchema,
  AuthenticationProfileSchema,
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  ExecutionRunRecordSchema,
  GeneratedScriptArtifactSchema,
  JourneyIRSchema,
  PolicyViolationError,
  WorkloadModelSchema,
  canonicalJsonStringify,
  type AuthenticationProfile,
  type CorrelationPlan,
  type JourneyIR,
  type WorkloadModel,
} from '@ape/shared';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM') && attempt < 4) {
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

function makeSampleJourney(baseUrl = 'http://127.0.0.1:8080'): JourneyIR {
  return JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'jrn-p12-checkout',
    applicationId: 'p12-app',
    environment: 'local',
    name: 'P12 Authenticated Checkout Journey',
    description: 'Login and hit protected endpoint',
    clusterKey: 'auth-checkout',
    signatureFingerprint: 'fp-p12-checkout-1',
    baseUrl,
    entryPoint: '/api/auth/login',
    source: 'hybrid',
    confidence: 0.95,
    businessCriticality: 'high',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    steps: [
      {
        id: 'step-login',
        order: 1,
        name: 'Login',
        method: 'POST',
        path: '/api/auth/login',
        urlTemplate: `${baseUrl}/api/auth/login`,
        normalizedPath: '/api/auth/login',
        expectedStatusCodes: [200],
        requiresAuth: false,
        isStateChanging: true,
        thinkTimeMs: 100,
        requestHeaders: { 'Content-Type': 'application/json' },
        queryParams: {},
        pathParams: [],
        sampleRequestBody: '{"username":"alice","password":"pw"}',
      },
      {
        id: 'step-protected',
        order: 2,
        name: 'Fetch Protected Profile',
        method: 'GET',
        path: '/api/protected/profile',
        urlTemplate: `${baseUrl}/api/protected/profile`,
        normalizedPath: '/api/protected/profile',
        expectedStatusCodes: [200],
        requiresAuth: true,
        isStateChanging: false,
        thinkTimeMs: 150,
        requestHeaders: {},
        queryParams: {},
        pathParams: [],
      },
    ],
    dynamicValues: [],
    assertions: [],
    evidence: [
      {
        id: 'ev-jrn-1',
        type: 'analysis_note',
        source: 'p12-test',
        summary: 'Sample journey',
        capturedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
  });
}

function makeSampleCorrelationPlan(journeyId: string): CorrelationPlan {
  return CorrelationPlanSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'corr-p12-1',
    applicationId: 'p12-app',
    journeyId,
    rules: [
      {
        id: 'crule-access-token',
        variableName: 'access_token',
        kind: 'auth_token',
        mandatory: true,
        producerStepId: 'step-login',
        extractorType: 'jsonpath',
        expression: '$.access_token',
        matchGroup: 1,
        injections: [
          {
            stepId: 'step-protected',
            location: 'header',
            targetName: 'Authorization',
            templatePattern: 'Bearer {{access_token}}',
          },
        ],
        reviewStatus: 'verified',
        confidence: 0.95,
        evidenceIds: ['ev-corr-1'],
        rationale: 'Access token from login',
        lifecycleScope: 'per_vu',
        refreshable: true,
      },
    ],
    unresolvedMandatoryValues: [],
    filteredFalsePositives: [],
    dependencyGraph: {
      journeyId,
      nodes: ['step-login', 'step-protected'],
      edges: [
        {
          fromStepId: 'step-login',
          toStepId: 'step-protected',
          variableName: 'access_token',
          extractorType: 'jsonpath',
          injectionLocation: 'header',
          mandatory: true,
        },
      ],
    },
    testDataStrategy: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      applicationId: 'p12-app',
      journeyId,
      isolationModel: 'synthetic_per_vu',
      parameterRules: [],
      datasetRequirements: [],
      generatedAt: '2026-12-18T10:00:00.000Z',
    },
    evidence: [
      {
        id: 'ev-corr-1',
        type: 'analysis_note',
        source: 'p12-test',
        summary: 'Sample correlation',
        capturedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    validated: true,
    validationErrors: [],
    generatedAt: '2026-12-18T10:00:00.000Z',
  });
}

function makeAuthProfile(overrides: Partial<AuthenticationProfile> = {}): AuthenticationProfile {
  return AuthenticationProfileSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'authprof-p12',
    applicationId: 'p12-app',
    environment: 'local',
    primaryMechanism: 'json_login_api',
    detectedMechanisms: ['json_login_api', 'bearer_jwt'],
    allowedOrigins: ['http://127.0.0.1:8080'],
    idpOrigins: [],
    authEndpoints: {
      login: '/api/auth/login',
      refresh: '/api/auth/refresh',
    },
    tokens: [
      {
        tokenKind: 'access_token',
        extractionLocation: 'json_body',
        extractionExpression: '$.access_token',
        injectionLocation: 'header',
        injectionTargetName: 'Authorization',
        injectionTemplate: 'Bearer {{access_token}}',
        estimatedTtlSeconds: 300,
        refreshBeforeExpirySeconds: 30,
      },
    ],
    endpointDependencies: [],
    sessionIsolation: 'per_vu_isolated',
    refreshStrategy: {
      proactiveRefreshBeforeExpirySeconds: 30,
      reactiveOn401: true,
      maxRefreshRetries: 1,
      singleFlightCoalescing: true,
    },
    failurePolicy: {
      failClosed: true,
      abortOnAuthFailure: true,
    },
    requiredSecretRefs: [
      {
        name: 'auth-username',
        source: 'env',
        key: 'APE_AUTH_USERNAME',
        required: true,
        description: 'Username',
      },
      {
        name: 'auth-password',
        source: 'env',
        key: 'APE_AUTH_PASSWORD',
        required: true,
        description: 'Password',
      },
    ],
    confidence: 0.94,
    evidence: [
      {
        id: 'ev-auth-1',
        type: 'analysis_note',
        source: 'p12-test',
        summary: 'Auth profile',
        capturedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    generatedAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...overrides,
  });
}

function makeMultiStageWorkload(overrides: Partial<WorkloadModel> = {}): WorkloadModel {
  return WorkloadModelSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'wl-p12-stress',
    applicationId: 'p12-app',
    environment: 'local',
    testType: 'stress',
    name: 'P12 Multi-Stage Stress',
    modelType: 'arrival_rate',
    virtualUsers: 20,
    targetRps: 24,
    maxVirtualUsers: 20,
    rampUpSeconds: 20,
    steadyStateSeconds: 40,
    rampDownSeconds: 30,
    stages: [
      { name: 'warm-up', durationSeconds: 20, targetVus: 5, targetRps: 10 },
      { name: 'peak-stress', durationSeconds: 40, targetVus: 20, targetRps: 24 },
      { name: 'cool-down', durationSeconds: 30, targetVus: 5, targetRps: 8 },
    ],
    journeyDistribution: [{ journeyId: 'jrn-p12-checkout', weightPct: 100 }],
    slaThresholds: {
      maxErrorRatePct: 2,
      maxP95Ms: 800,
      maxP99Ms: 1500,
    },
    stopConditions: [
      { metric: 'error_rate_pct', operator: '>', threshold: 5, abortTest: true },
      { metric: 'p95_ms', operator: '>', threshold: 2500, abortTest: true },
    ],
    safetyBounds: {
      maxConcurrentUsers: 50,
      maxRequestRateRps: 100,
      maxDurationSeconds: 120,
      stopOnErrorRatePercent: 5,
    },
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...overrides,
  });
}

describe('P12 Unit Regressions — Security, Vault, Compilers, API Safety, Audit & Provenance', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p12-unit-'));
  });

  afterEach(async () => {
    await removeDirWithRetry(tempDir);
  });

  // ---------------------------------------------------------------------------
  // P11-F01: SSRF, Allowlist Bypass, DNS Rebinding & Redirect Revalidation
  // ---------------------------------------------------------------------------
  describe('P11-F01: SSRF & Allowlist Enforcement', () => {
    it('blocks non-allowlisted external domains, private RFC1918 IPs, link-local, metadata, and unauthorized ports at registration & discovery', async () => {
      const policy = new PolicyEngine({
        allowedDomains: ['localhost', '127.0.0.1'],
        allowedPorts: [80, 443, 8080],
      });
      const registry = new ApplicationRegistry(tempDir);

      // Registration must NOT self-authorize baseUrl hostname
      await expect(
        registry.registerApplication(
          {
            id: 'evil-ext',
            name: 'External App',
            baseUrl: 'https://evil.example.com',
            environment: 'local',
          },
          policy,
        ),
      ).rejects.toThrow(/not in allowed|allowlist|SSRF|denied/i);

      await expect(
        registry.registerApplication(
          {
            id: 'evil-rfc1918',
            name: 'Internal App',
            baseUrl: 'http://10.0.0.15:8080',
            environment: 'local',
          },
          policy,
        ),
      ).rejects.toThrow(/SSRF|private|allowlist|not in allowed/i);

      await expect(
        registry.registerApplication(
          {
            id: 'evil-meta',
            name: 'Cloud Metadata',
            baseUrl: 'http://169.254.169.254/latest/meta-data/',
            environment: 'local',
          },
          policy,
        ),
      ).rejects.toThrow(/SSRF|metadata|link-local|allowlist/i);

      await expect(
        registry.registerApplication(
          {
            id: 'evil-port',
            name: 'Disallowed Port',
            baseUrl: 'http://127.0.0.1:9999',
            environment: 'local',
          },
          policy,
        ),
      ).rejects.toThrow(/port/i);

      // Explicitly authorized local target on allowed port succeeds
      const registered = await registry.registerApplication(
        {
          id: 'good-local',
          name: 'Local Synthetic',
          baseUrl: 'http://127.0.0.1:8080',
          environment: 'local',
        },
        policy,
      );
      expect(registered.id).toBe('good-local');
    });

    it('rejects DNS rebinding / hostnames resolving to unauthorized private, loopback, or link-local IPs', async () => {
      const allowedDomains = ['app.trusted.test'];

      // Resolves to RFC1918 10.0.0.5 -> blocked
      const privateResult = await validateTargetUrlWithDns(
        'https://app.trusted.test/api',
        allowedDomains,
        {
          dnsResolver: async () => [{ address: '10.0.0.5', family: 4 }],
        },
      );
      expect(privateResult.allowed).toBe(false);
      expect(privateResult.blockedBySsrf).toBe(true);

      // Resolves to AWS IMDS 169.254.169.254 -> always blocked
      const metadataResult = await validateTargetUrlWithDns(
        'https://app.trusted.test/api',
        allowedDomains,
        {
          dnsResolver: async () => [{ address: '169.254.169.254', family: 4 }],
        },
      );
      expect(metadataResult.allowed).toBe(false);
      expect(metadataResult.blockedBySsrf).toBe(true);

      // Resolves to IPv6 link-local fe80::1 -> always blocked
      const linkLocalV6 = await validateTargetUrlWithDns(
        'https://app.trusted.test/api',
        allowedDomains,
        {
          dnsResolver: async () => [{ address: 'fe80::1', family: 6 }],
        },
      );
      expect(linkLocalV6.allowed).toBe(false);
      expect(linkLocalV6.blockedBySsrf).toBe(true);

      // DNS failure fails closed
      const dnsFailure = await validateTargetUrlWithDns(
        'https://app.trusted.test/api',
        allowedDomains,
        {
          dnsResolver: async () => {
            throw new Error('ENOTFOUND');
          },
        },
      );
      expect(dnsFailure.allowed).toBe(false);

      // Public IP passes when domain is explicitly allowlisted
      const publicOk = await validateTargetUrlWithDns(
        'https://app.trusted.test/api',
        allowedDomains,
        {
          dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      );
      expect(publicOk.allowed).toBe(true);
    });

    it('revalidates redirect destinations and blocks cross-domain / SSRF redirects in LiveHttpExplorer and BrowserExplorationService', async () => {
      let server: Server | undefined;
      try {
        server = createServer((req: IncomingMessage, res: ServerResponse) => {
          if (req.url === '/redirect-evil') {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body><a href="/redirect-evil">evil</a></body></html>');
        });
        const activeServer = server;
        await new Promise<void>((resolve) => activeServer.listen(0, '127.0.0.1', resolve));
        const addr = activeServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const baseUrl = `http://127.0.0.1:${port}`;

        const policy = new PolicyEngine({ allowedDomains: ['localhost', '127.0.0.1'] });
        const explorer = new LiveHttpExplorer(policy);

        // Unauthorized non-allowlisted domain rejected immediately (no self-authorization)
        await expect(
          explorer.explore({
            applicationId: 'unauth',
            environment: 'local',
            baseUrl: 'https://not-allowed.example.org',
          }),
        ).rejects.toThrow(/allowlist|not in allowed|SSRF/i);

        // Redirect from authorized 127.0.0.1 to 169.254.169.254 is blocked (never followed)
        const result = await explorer.explore({
          applicationId: 'redir-test',
          environment: 'local',
          baseUrl,
        });
        expect(result.endpoints.some((e) => e.normalizedPath.includes('meta-data'))).toBe(false);

        // EgoLiteBrowserAdapter also enforces PolicyEngine (no self-authorization)
        const browserAdapter = new EgoLiteBrowserAdapter(policy);
        await expect(
          browserAdapter.explore({
            applicationId: 'browser-unauth',
            environment: 'local',
            startUrl: 'https://not-allowed.example.org',
            allowedDomains: [],
            maxPages: 2,
            maxInteractions: 2,
            allowStateChanges: false,
          }),
        ).rejects.toThrow(/allowlist|not in allowed|SSRF/i);
      } finally {
        const closingServer = server;
        if (closingServer) {
          await new Promise<void>((resolve) => closingServer.close(() => resolve()));
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // P11-F02: Secure Local Credential Vault
  // ---------------------------------------------------------------------------
  describe('P11-F02: Encrypted Local Credential Vault & .gitignore Protection', () => {
    it('verifies repository .gitignore protects .ape/.secrets* files', async () => {
      const isIgnored = await checkSecretsGitignored(REPO_ROOT);
      expect(isIgnored).toBe(true);
    });

    it('encrypts secrets with AES-256-GCM envelope (zero plaintext on disk), supports rotation & deletion, and fails closed without key/OS backend', async () => {
      const secretVal = 'SuperSensitiveVaultSecret_98765!';
      const rotatedVal = 'RotatedVaultSecret_112233!';
      const vault = new LocalSecretProvider(
        tempDir,
        {},
        {
          backend: 'aes-256-gcm',
          encryptionKey: 'p12-unit-test-master-passphrase-32bytes!',
        },
      );

      await vault.setSecret('api.token', secretVal);
      const rawFile = await readFile(join(tempDir, '.ape', '.secrets.local.json'), 'utf8');
      expect(rawFile).not.toContain(secretVal);
      const envelope = JSON.parse(rawFile) as Record<string, unknown>;
      expect(envelope['encrypted']).toBe(true);
      expect(envelope['backend']).toBe('aes-256-gcm');
      expect(envelope['algorithm']).toBe('aes-256-gcm');

      // Re-open fresh instance with same key -> decrypts cleanly
      const vault2 = new LocalSecretProvider(
        tempDir,
        {},
        {
          backend: 'aes-256-gcm',
          encryptionKey: 'p12-unit-test-master-passphrase-32bytes!',
        },
      );
      const resolved = await vault2.resolveRef({
        name: 'token',
        source: 'local_vault_ref',
        key: 'api.token',
        required: true,
        description: 'API token',
      });
      expect(resolved.revealForTransportOnly()).toBe(secretVal);

      // Rotate and delete
      await vault2.rotateSecret('api.token', rotatedVal);
      const afterRotate = await vault2.resolveRef({
        name: 'token',
        source: 'local_vault_ref',
        key: 'api.token',
        required: true,
        description: 'API token',
      });
      expect(afterRotate.revealForTransportOnly()).toBe(rotatedVal);
      expect(await vault2.deleteSecret('api.token')).toBe(true);
      expect(await vault2.deleteSecret('api.token')).toBe(false);

      // Fail closed when aes-256-gcm requested without any key (never downgrades to plaintext!)
      const failClosedVault = new LocalSecretProvider(
        join(tempDir, 'no-key-ws'),
        {},
        {
          backend: 'aes-256-gcm',
        },
      );
      await expect(failClosedVault.setSecret('k', 'v')).rejects.toThrow(PolicyViolationError);
    });

    it('detects legacy plaintext vault without silently overwriting and supports explicit operator-approved migration', async () => {
      const apeDir = join(tempDir, '.ape');
      await mkdir(apeDir, { recursive: true });
      const legacyPath = join(apeDir, '.secrets.local.json');
      await writeFile(legacyPath, JSON.stringify({ 'legacy.key': 'legacy-val-123' }), 'utf8');

      const vault = new LocalSecretProvider(
        tempDir,
        {},
        {
          backend: 'aes-256-gcm',
          encryptionKey: 'migration-passphrase-0123456789!',
        },
      );

      const statusBefore = await vault.inspectVaultSecurity();
      expect(statusBefore.legacyPlaintextDetected).toBe(true);
      expect(statusBefore.encrypted).toBe(false);

      // Mutation must refuse to silently overwrite legacy plaintext vault
      await expect(vault.setSecret('new.key', 'new-val')).rejects.toThrow(/legacy plaintext/i);

      // Legacy file remains untouched on disk until operator explicitly migrates
      const untouchedRaw = await readFile(legacyPath, 'utf8');
      expect(untouchedRaw).toContain('legacy-val-123');

      // Explicit operator-approved migration encrypts cleanly and preserves existing keys
      const migration = await vault.migrateLegacyPlaintextVault({ approvedBy: 'sec-admin' });
      expect(migration.migrated).toBe(true);
      expect(migration.keyCount).toBe(1);

      const migratedRaw = await readFile(legacyPath, 'utf8');
      expect(migratedRaw).not.toContain('legacy-val-123');
      expect(JSON.parse(migratedRaw).encrypted).toBe(true);

      const resolved = await vault.resolveRef({
        name: 'legacy',
        source: 'local_vault_ref',
        key: 'legacy.key',
        required: true,
        description: 'Migrated key',
      });
      expect(resolved.revealForTransportOnly()).toBe('legacy-val-123');
    });

    it('excludes all .secrets* files including .secrets.local.json and .secrets.key.dpapi from workspace backups and refuses restoring them', async () => {
      const apeDir = join(tempDir, '.ape');
      await mkdir(apeDir, { recursive: true });
      await writeFile(join(apeDir, 'marker.json'), JSON.stringify({ ok: true }), 'utf8');
      await writeFile(join(apeDir, '.secrets.local.json'), '{"encrypted":true}', 'utf8');
      await writeFile(join(apeDir, '.secrets.key.dpapi'), 'WRAPPED_DPAPI_KEY_BLOB', 'utf8');
      await writeFile(join(apeDir, '.secrets.backup.json'), '{"extra":true}', 'utf8');

      const backupDir = await mkdtemp(join(tmpdir(), 'ape-p12-backup-'));
      try {
        const { manifest } = await createWorkspaceBackup(tempDir, backupDir);
        const backedUpPaths = manifest.entries.map((e) => e.relativePath);
        expect(backedUpPaths).toContain('.ape/marker.json');
        expect(backedUpPaths.some((p) => p.includes('.secrets'))).toBe(false);

        // Tamper a synthetic backup manifest to attempt restoring .ape/.secrets.key.dpapi
        const maliciousDir = await mkdtemp(join(tmpdir(), 'ape-p12-bad-backup-'));
        const restoreTarget = await mkdtemp(join(tmpdir(), 'ape-p12-restore-target-'));
        try {
          const dpapiContent = 'WRAPPED_KEY';
          const dpapiHash = createHash('sha256').update(dpapiContent).digest('hex');
          await mkdir(join(maliciousDir, 'files', '.ape'), { recursive: true });
          await writeFile(
            join(maliciousDir, 'files', '.ape', '.secrets.key.dpapi'),
            dpapiContent,
            'utf8',
          );
          const dpapiBytes = Buffer.byteLength(dpapiContent);
          const entries = [
            {
              relativePath: '.ape/.secrets.key.dpapi',
              sizeBytes: dpapiBytes,
              sha256: dpapiHash,
            },
          ];
          const basePayload = {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            backupId: 'bkp-bad-dpapi',
            createdAt: new Date().toISOString(),
            fileCount: entries.length,
            totalBytes: dpapiBytes,
            entries,
          };
          const manifestHash = createHash('sha256')
            .update(canonicalJsonStringify(basePayload))
            .digest('hex');
          await writeFile(
            join(maliciousDir, 'backup-manifest.json'),
            JSON.stringify({
              ...basePayload,
              manifestSha256: manifestHash,
            }),
            'utf8',
          );

          await expect(restoreWorkspaceBackup(maliciousDir, restoreTarget)).rejects.toThrow(
            PolicyViolationError,
          );
        } finally {
          await removeDirWithRetry(maliciousDir);
          await removeDirWithRetry(restoreTarget);
        }
      } finally {
        await removeDirWithRetry(backupDir);
      }
    });

    if (process.platform === 'win32') {
      it('protects vault data key using real Windows DPAPI on win32 with zero plaintext secrets on disk', async () => {
        const dpapiSecret = 'WinDpapiProtectedSecret_424242!';
        const vault = new LocalSecretProvider(tempDir);
        await vault.setSecret('dpapi.tok', dpapiSecret);

        const rawFile = await readFile(join(tempDir, '.ape', '.secrets.local.json'), 'utf8');
        expect(rawFile).not.toContain(dpapiSecret);
        const parsed = JSON.parse(rawFile) as Record<string, unknown>;
        expect(parsed['encrypted']).toBe(true);
        expect(parsed['backend']).toBe('windows-dpapi');

        const freshVault = new LocalSecretProvider(tempDir);
        const handle = await freshVault.resolveRef({
          name: 'tok',
          source: 'local_vault_ref',
          key: 'dpapi.tok',
          required: true,
          description: 'DPAPI token',
        });
        expect(handle.revealForTransportOnly()).toBe(dpapiSecret);
      });
    }
  });

  // ---------------------------------------------------------------------------
  // P11-F06: Latest-Run Selection
  // ---------------------------------------------------------------------------
  describe('P11-F06: ExecutionOrchestrator.listRuns() newest-first ordering', () => {
    it('sorts runs newest-first by createdAt so latest-run consumers never pick stale older runs', async () => {
      const execStateDir = join(tempDir, '.ape', 'state', 'executions');
      await mkdir(execStateDir, { recursive: true });
      const makeRun = (runId: string, createdAt: string) =>
        ExecutionRunRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          runId,
          applicationId: 'demo-app',
          environment: 'local',
          engine: 'k6',
          executionMode: 'deterministic_local_k6',
          testType: 'load',
          status: 'completed',
          isDeterministicTestAdapter: true,
          scriptPath: join(tempDir, 'script.js'),
          scriptSha256: 'a'.repeat(64),
          workloadId: 'wl-1',
          targetBaseUrl: 'http://127.0.0.1:8080',
          approvedBy: 'tester',
          maxVus: 5,
          durationSeconds: 10,
          timeoutMs: 30000,
          createdAt,
          updatedAt: createdAt,
          completedAt: createdAt,
          artifactManifest: [],
          slaBreaches: [],
          stopConditionBreaches: [],
          evidence: [],
        });

      const r1 = makeRun('run-aaa-oldest', '2026-12-18T08:00:00.000Z');
      const r2 = makeRun('run-zzz-middle', '2026-12-18T09:00:00.000Z');
      const r3 = makeRun('run-bbb-newest', '2026-12-18T10:00:00.000Z');

      for (const r of [r1, r2, r3]) {
        await writeFile(join(execStateDir, `${r.runId}.json`), JSON.stringify(r, null, 2), 'utf8');
      }

      const orchestrator = new ExecutionOrchestrator({
        workspaceRoot: tempDir,
        policyEngine: new PolicyEngine(),
      });
      const listed = await orchestrator.listRuns('demo-app');
      expect(listed.map((r) => r.runId)).toEqual([
        'run-bbb-newest',
        'run-zzz-middle',
        'run-aaa-oldest',
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // P11-F07 & P11-F08: k6 & JMeter Script Compilers
  // ---------------------------------------------------------------------------
  describe('P11-F07 & P11-F08: k6 and JMeter Compiler Fidelity', () => {
    it('compiles k6 Basic auth with k6/encoding b64encode and APE_BASE_URL fallback with zero hardcoded secrets', async () => {
      const journey = makeSampleJourney();
      const corr = makeSampleCorrelationPlan(journey.id);
      const workload = makeMultiStageWorkload();
      const basicAuth = makeAuthProfile({
        primaryMechanism: 'basic',
        detectedMechanisms: ['basic'],
        authEndpoints: {},
      });

      const store = new WorkloadAndScriptStore(tempDir);
      const generated = await store.generateAndPersistScript({
        journey,
        correlationPlan: corr,
        workload,
        engine: 'k6',
        version: 'v1',
        authProfile: basicAuth,
      });
      const content = await readFile(join(tempDir, generated.artifact.filePath), 'utf8');

      expect(content).toContain("import encoding from 'k6/encoding';");
      expect(content).toContain('encoding.b64encode(authState.basicCreds)');
      expect(content).toContain('__ENV.APE_BASE_URL || __ENV.BASE_URL');
      expect(generated.validation.valid).toBe(true);
      expect(generated.validation.secretScanPassed).toBe(true);
    });

    it('compiles JMeter multi-stage ThreadGroups, ConstantThroughputTimer, stop-condition JSR223Assertion, cross-thread shared_setup_token, and static api_key/basic headers', async () => {
      const journey = makeSampleJourney();
      const corr = makeSampleCorrelationPlan(journey.id);
      const workload = makeMultiStageWorkload();
      const store = new WorkloadAndScriptStore(tempDir);

      // 1. Multi-stage + arrival_rate + stopConditions + shared_setup_token + 401 refresh replay
      const sharedAuth = makeAuthProfile({
        sessionIsolation: 'shared_setup_token',
      });
      const sharedGen = await store.generateAndPersistScript({
        journey,
        correlationPlan: corr,
        workload,
        engine: 'jmeter',
        version: 'v1-shared',
        authProfile: sharedAuth,
      });
      const sharedContent = await readFile(join(tempDir, sharedGen.artifact.filePath), 'utf8');

      // 3 distinct stage ThreadGroups with cumulative delays (0, 20, 60)
      const threadGroupMatches = sharedContent.match(/<ThreadGroup\b/g) ?? [];
      expect(threadGroupMatches.length).toBe(3);
      expect(sharedContent).toContain('P12 Multi-Stage Stress - Stage 1');
      expect(sharedContent).toContain('P12 Multi-Stage Stress - Stage 2');
      expect(sharedContent).toContain('P12 Multi-Stage Stress - Stage 3');
      expect(sharedContent).toContain('<stringProp name="ThreadGroup.delay">20</stringProp>');
      expect(sharedContent).toContain('<stringProp name="ThreadGroup.delay">60</stringProp>');
      // Arrival-rate pacing via ConstantThroughputTimer
      expect(sharedContent).toContain('<ConstantThroughputTimer');
      // Stop-condition enforcement via JSR223Assertion
      expect(sharedContent).toContain('Stop Conditions Enforcer');
      // Cross-thread shared_setup_token via JMeter props
      expect(sharedContent).toContain('<SetupThreadGroup');
      expect(sharedContent).toContain("props.put('ape_shared_token'");
      expect(sharedContent).toContain('${__P(ape_shared_token,)}');
      // 401 refresh + bounded retry
      expect(sharedContent).toContain('Replay After Auth Refresh step-protected');
      expect(sharedContent).toContain('Replay step-protected GET /api/protected/profile');
      expect(sharedGen.validation.valid).toBe(true);

      // 2. api_key -> HeaderManager env injection, NO bogus POST login sampler
      const apiKeyAuth = makeAuthProfile({
        primaryMechanism: 'api_key',
        detectedMechanisms: ['api_key'],
        authEndpoints: {},
        tokens: [
          {
            tokenKind: 'api_key',
            extractionLocation: 'header',
            extractionExpression: 'X-API-Key',
            injectionLocation: 'header',
            injectionTargetName: 'X-API-Key',
            injectionTemplate: '{{api_key}}',
            refreshBeforeExpirySeconds: 0,
            rotatesOnRefresh: false,
            jwtClaimKeys: [],
          },
        ],
        requiredSecretRefs: [
          {
            name: 'api-key',
            source: 'env',
            key: 'APE_AUTH_API_KEY',
            required: true,
            description: 'API key',
          },
        ],
      });
      const apiKeyGen = await store.generateAndPersistScript({
        journey,
        correlationPlan: corr,
        workload,
        engine: 'jmeter',
        version: 'v1-apikey',
        authProfile: apiKeyAuth,
      });
      const apiKeyContent = await readFile(join(tempDir, apiKeyGen.artifact.filePath), 'utf8');
      expect(apiKeyContent).toContain('<stringProp name="Header.name">X-API-Key</stringProp>');
      expect(apiKeyContent).toContain('System.getenv(&apos;APE_AUTH_API_KEY&apos;)');
      expect(apiKeyContent).not.toContain('<SetupThreadGroup');
      expect(apiKeyContent).not.toContain('Per-VU Auth Login');
      expect(apiKeyGen.validation.valid).toBe(true);

      // 3. basic -> HeaderManager Base64 env injection, NO bogus POST login sampler
      const basicAuth = makeAuthProfile({
        primaryMechanism: 'basic',
        detectedMechanisms: ['basic'],
        authEndpoints: {},
      });
      const basicGen = await store.generateAndPersistScript({
        journey,
        correlationPlan: corr,
        workload,
        engine: 'jmeter',
        version: 'v1-basic',
        authProfile: basicAuth,
      });
      const basicContent = await readFile(join(tempDir, basicGen.artifact.filePath), 'utf8');
      expect(basicContent).toContain('<stringProp name="Header.name">Authorization</stringProp>');
      expect(basicContent).toContain('Basic ${__groovy(java.util.Base64.encoder.encodeToString');
      expect(basicContent).not.toContain('<SetupThreadGroup');
      expect(basicContent).not.toContain('Per-VU Auth Login');
      expect(basicGen.validation.valid).toBe(true);

      // Also directly verify compileK6Script + compileJMeterScript + validateGeneratedScriptContent exports
      const directK6 = compileK6Script({
        journey,
        correlationPlan: corr,
        workload,
        authProfile: basicAuth,
      });
      const directJmx = compileJMeterScript({
        journey,
        correlationPlan: corr,
        workload,
        authProfile: basicAuth,
      });
      expect(directK6).toContain('APE_BASE_URL');
      expect(directJmx).toContain('<jmeterTestPlan');
      expect(
        validateGeneratedScriptContent({
          artifact: basicGen.artifact,
          content: basicContent,
          correlationPlan: corr,
          authProfile: basicAuth,
        }).valid,
      ).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // P11-F11: Bounded Response Reader, Production API Denial & Category 5 Fix
  // ---------------------------------------------------------------------------
  describe('P11-F11: HTTP Safety, Production Verification Denial & Category 5 Validation', () => {
    it('enforces streaming byte cap in readBoundedResponseText without buffering beyond limit', async () => {
      const small = new Response('hello world', { status: 200 });
      const smallRes = await readBoundedResponseText(small, 64);
      expect(smallRes.text).toBe('hello world');
      expect(smallRes.truncated).toBe(false);
      expect(smallRes.bytesRead).toBe(11);

      const largePayload = 'A'.repeat(2048);
      const large = new Response(largePayload, { status: 200 });
      const bounded = await readBoundedResponseText(large, 256);
      expect(bounded.truncated).toBe(true);
      expect(bounded.bytesRead).toBeLessThanOrEqual(256);
      expect(bounded.text.length).toBeLessThanOrEqual(256);
    });

    it('denies mutating or unapproved production API verification in PolicyEngine', () => {
      const policy = new PolicyEngine({ allowedDomains: ['api.prod.example'] });

      // Mutating verification in production is ALWAYS denied unless explicitly permitted by policy
      expect(() =>
        policy.assertApiVerificationAllowed({
          url: 'https://api.prod.example/orders',
          method: 'POST',
          riskClass: 'mutating_state_change',
          environment: 'production',
          approvedBy: 'operator',
        }),
      ).toThrow(PolicyViolationError);

      // Even read-only production verification requires explicit policy opt-in
      expect(() =>
        policy.assertApiVerificationAllowed({
          url: 'https://api.prod.example/orders',
          method: 'GET',
          riskClass: 'safe_read_only',
          environment: 'production',
        }),
      ).toThrow(PolicyViolationError);

      // Explicitly enabled read-only policy allows safe_read_only GET in production, still denies POST mutation
      const readOnlyProdPolicy = new PolicyEngine({
        allowedDomains: ['api.prod.example'],
        loadSafetyPolicy: {
          allowProductionApiVerification: true,
        },
      });
      expect(() =>
        readOnlyProdPolicy.assertApiVerificationAllowed({
          url: 'https://api.prod.example/orders',
          method: 'GET',
          riskClass: 'safe_read_only',
          environment: 'production',
        }),
      ).not.toThrow();
      expect(() =>
        readOnlyProdPolicy.assertApiVerificationAllowed({
          url: 'https://api.prod.example/orders',
          method: 'POST',
          riskClass: 'mutating_state_change',
          environment: 'production',
          approvedBy: 'operator',
        }),
      ).toThrow(PolicyViolationError);
    });

    it('fails Category 5 (required_parameters) when an endpoint erroneously returns 200 with missing required parameters', async () => {
      let server: Server | undefined;
      try {
        server = createServer((req: IncomingMessage, res: ServerResponse) => {
          // Intentionally buggy API: returns 200 even when required query param "filter" is omitted
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, url: req.url }));
        });
        const activeServer = server;
        await new Promise<void>((resolve) => activeServer.listen(0, '127.0.0.1', resolve));
        const addr = activeServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const baseUrl = `http://127.0.0.1:${port}`;

        const policy = new PolicyEngine({ allowedDomains: ['localhost', '127.0.0.1'] });
        const engine = new ApiVerificationEngine(policy);
        const endpoint = ApiEndpointSchema.parse({
          id: 'ep-search',
          method: 'GET',
          path: '/api/search',
          normalizedPath: '/api/search',
          parameters: [{ name: 'filter', in: 'query', required: true, schemaType: 'string' }],
          requiresAuth: false,
          sources: ['openapi'],
          confidence: 0.9,
          evidenceIds: ['ev-ep-1'],
        });

        const verification = await engine.verifyEndpoints({
          applicationId: 'cat5-app',
          environment: 'local',
          targetBaseUrl: baseUrl,
          endpoints: [endpoint],
        });

        const cat5 = verification.report.results[0]?.checks.find(
          (c) => c.category === 'required_parameters',
        );
        expect(cat5).toBeDefined();
        expect(cat5?.status).toBe('failed');
        expect(cat5?.detail.toLowerCase()).toContain('200');
      } finally {
        const closingServer = server;
        if (closingServer) {
          await new Promise<void>((resolve) => closingServer.close(() => resolve()));
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // P11-F13: Tamper-Evident Audit Logger Concurrency
  // ---------------------------------------------------------------------------
  describe('P11-F13: TamperEvidentAuditLogger concurrent hash-chain integrity', () => {
    it('maintains an unbroken SHA-256 hash chain across 20 concurrent record() calls', async () => {
      const logger = new TamperEvidentAuditLogger(tempDir);
      await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          logger.record({
            actor: `operator-${idx}`,
            action: 'load_execution_started',
            resource: `app-${idx % 3}`,
            outcome: 'allowed',
            details: { index: idx },
          }),
        ),
      );

      const verification = await logger.verifyChain();
      expect(verification.valid).toBe(true);
      expect(verification.entriesChecked).toBe(20);
      expect(verification.tamperedSequence).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // P11-F16: Report Provenance & Validation Truthfulness
  // ---------------------------------------------------------------------------
  describe('P11-F16: Consolidated Report Provenance, Checksums & Validation Truthfulness', () => {
    it('captures engineVersion, hostEnvironment, recomputable SHA-256 artifactChecksums, and never fabricates scriptValidationPassed=true', async () => {
      const artifactFile = join(tempDir, 'sample-results.jtl');
      const artifactBody =
        'timeStamp,elapsed,label,responseCode,success\n1700000000000,42,GET /,200,true\n';
      await writeFile(artifactFile, artifactBody, 'utf8');
      const expectedSha = createHash('sha256').update(artifactBody).digest('hex');

      const run = ExecutionRunRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        runId: 'run-prov-1',
        applicationId: 'prov-app',
        environment: 'local',
        engine: 'jmeter',
        engineVersion: 'Apache JMeter 5.6.3',
        executionMode: 'local_jmeter',
        testType: 'load',
        status: 'completed',
        isDeterministicTestAdapter: false,
        scriptPath: join(tempDir, 'plan.jmx'),
        scriptSha256: 'b'.repeat(64),
        workloadId: 'wl-1',
        targetBaseUrl: 'http://127.0.0.1:8080',
        approvedBy: 'qa-lead',
        maxVus: 5,
        durationSeconds: 10,
        timeoutMs: 60000,
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:10.000Z',
        completedAt: '2026-12-18T10:00:10.000Z',
        artifactsDir: tempDir,
        artifactManifest: [
          {
            name: 'sample-results.jtl',
            kind: 'raw_results',
            filePath: artifactFile,
            sha256: expectedSha,
            bytes: Buffer.byteLength(artifactBody),
          },
        ],
        slaBreaches: [],
        stopConditionBreaches: [],
        evidence: [],
      });

      const builder = new ConsolidatedReportBuilder(tempDir);
      const { report, markdown } = await builder.buildAndSave({
        applicationId: 'prov-app',
        executionRun: run,
        generatedScript: GeneratedScriptArtifactSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'scr-prov-1',
          applicationId: 'prov-app',
          journeyId: 'jrn-1',
          correlationPlanId: 'corr-1',
          workloadId: 'wl-1',
          engine: 'jmeter',
          version: 'v1',
          fileName: 'plan.jmx',
          filePath: join(tempDir, 'plan.jmx'),
          sha256: 'b'.repeat(64),
          deterministicSeed: 'seed-p12-prov',
          correlationVariablesUsed: [],
          generatedAt: '2026-12-18T10:00:00.000Z',
          evidence: [],
        }),
        scriptValidationPassed: false,
      });

      expect(report.executionSummary['engineVersion']).toBe('Apache JMeter 5.6.3');
      expect(report.executionSummary['isDeterministicTestAdapter']).toBe(false);
      expect(report.hostEnvironment?.platform).toBe(process.platform);
      expect(report.hostEnvironment?.nodeVersion).toBe(process.version);
      expect((report.artifactChecksums ?? []).length).toBeGreaterThanOrEqual(1);

      const jtlChecksum = report.artifactChecksums?.find((c) => c.filePath === artifactFile);
      expect(jtlChecksum).toBeDefined();
      const diskContent = await readFile(artifactFile);
      const recomputed = createHash('sha256').update(diskContent).digest('hex');
      expect(jtlChecksum?.sha256).toBe(recomputed);

      expect(report.generatedScriptDetails['validationPassed']).toBe(false);
      expect(markdown).toContain('Apache JMeter 5.6.3');
      expect(markdown).toContain('real_local_engine');
    });
  });
});
