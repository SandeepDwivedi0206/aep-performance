import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, RegistryAgentExecutor, registerP5WorkloadScriptAgents } from '@ape/agents';
import {
  BlazeMeterCloudAdapter,
  createWorkspaceBackup,
  DatadogMonitoringAdapter,
  DeterministicLoadExecutionAdapter,
  EgoLiteBrowserAdapter,
  ExecutionOrchestrator,
  LocalJMeterExecutionAdapter,
  parseJMeterJtl,
  PlaywrightBrowserAdapter,
  restoreWorkspaceBackup,
  WorkloadAndScriptStore,
  compileJMeterScript,
  compileK6Script,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import {
  detectUnredactedSecrets,
  isCloudMetadataHost,
  LocalSecretProvider,
  PolicyEngine,
  redactUrl,
  validateTargetUrlSafety,
} from '@ape/policy';
import {
  CheckpointManager,
  DeterministicPlannerAdapter,
  IdempotencyLedger,
  MasterSupervisor,
  TaskStateManager,
  validateWorkspaceCheckpoints,
  type PlannerAdapter,
} from '@ape/orchestrator';
import {
  ApeError,
  CorrelationPlanSchema,
  CURRENT_SCHEMA_VERSION,
  ExecutionRunRecordSchema,
  JourneyIRSchema,
  PolicyViolationError,
  ScriptValidationReportSchema,
  ValidationError,
  WorkloadModelSchema,
  canonicalJsonStringify,
  type OrchestrationPlan,
} from '@ape/shared';

function buildAuthAndOrderFixture() {
  const now = new Date().toISOString();
  const journey = JourneyIRSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'jrn-rqs1-orders',
    applicationId: 'commerce-app',
    name: 'Login and Create Order',
    clusterKey: 'orders-flow',
    entryPoint: 'GET /api/v1/health',
    confidence: 0.95,
    baseUrl: 'http://127.0.0.1:4100',
    source: 'openapi',
    signatureFingerprint: 'sig-rqs1-orders-1',
    steps: [
      {
        id: 'step-health',
        order: 1,
        name: 'GET /api/v1/health',
        method: 'GET',
        path: '/api/v1/health',
        normalizedPath: '/api/v1/health',
        requiresAuth: false,
        expectedStatuses: [200],
      },
      {
        id: 'step-login',
        order: 2,
        name: 'POST /api/v1/auth/login',
        method: 'POST',
        path: '/api/v1/auth/login',
        normalizedPath: '/api/v1/auth/login',
        requiresAuth: false,
        expectedStatuses: [200],
      },
      {
        id: 'step-order',
        order: 3,
        name: 'POST /api/v1/orders',
        method: 'POST',
        path: '/api/v1/orders',
        normalizedPath: '/api/v1/orders',
        requiresAuth: true,
        expectedStatuses: [201],
      },
    ],
    transactions: [],
    dynamicValues: [],
    createdAt: now,
    updatedAt: now,
  });

  const correlationPlan = CorrelationPlanSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'corr-rqs1-orders',
    applicationId: 'commerce-app',
    journeyId: journey.id,
    validated: true,
    validationErrors: [],
    unresolvedMandatoryValues: [],
    rules: [
      {
        id: 'rule-auth',
        variableName: 'access_token',
        kind: 'auth_token',
        producerStepId: 'step-login',
        extractorType: 'jsonpath',
        expression: '$.access_token',
        matchGroup: 1,
        mandatory: true,
        confidence: 0.99,
        reviewStatus: 'verified',
        injections: [
          {
            stepId: 'step-order',
            location: 'header',
            targetName: 'Authorization',
            templatePattern: 'Bearer {{access_token}}',
          },
        ],
      },
    ],
    dependencyGraph: {
      journeyId: journey.id,
      nodes: ['step-health', 'step-login', 'step-order'],
      edges: [
        {
          fromStepId: 'step-login',
          toStepId: 'step-order',
          variableName: 'access_token',
          extractorType: 'jsonpath',
          injectionLocation: 'header',
          mandatory: true,
        },
      ],
    },
    testDataStrategy: {
      applicationId: 'commerce-app',
      journeyId: journey.id,
      isolationModel: 'synthetic_per_vu',
      generatedAt: now,
    },
    generatedAt: now,
  });

  const workload = WorkloadModelSchema.parse({
    id: 'wl-rqs1-orders',
    applicationId: 'commerce-app',
    environment: 'local',
    name: 'Orders Smoke',
    modelType: 'concurrency',
    virtualUsers: 2,
    targetRps: 4,
    rampUpSeconds: 1,
    steadyStateSeconds: 3,
    rampDownSeconds: 1,
    thinkTimeMs: 100,
    journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
    slaThresholds: { p95Ms: 500, p99Ms: 1000, maxErrorRatePct: 1, minThroughputRps: 1 },
    createdAt: now,
    updatedAt: now,
  });

  return { journey, correlationPlan, workload };
}

describe('RQS-1 Defect Remediation Regression Suite', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-rqs1-reg-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('RQS1-ENG-002/003/004 & DEFECT-A6-001/005: compiles valid JMeter (LoopController + POST bodies) & k6 scripts passing secret scan without weakening true secret detection', async () => {
    const { journey, correlationPlan, workload } = buildAuthAndOrderFixture();

    // JMeter compilation includes ThreadGroup.main_controller and POST body raw payloads
    const jmx = compileJMeterScript({ journey, correlationPlan, workload });
    expect(jmx).toContain('name="ThreadGroup.main_controller"');
    expect(jmx).toContain('elementType="LoopController"');
    expect(jmx).toContain('name="HTTPSampler.postBodyRaw">true</boolProp>');
    expect(jmx).toContain('name="HTTPsampler.Arguments"');
    expect(jmx).toContain('Content-Type');
    expect(jmx).toContain('application/json');
    expect(jmx).toContain('APE_TEST_PASSWORD');
    expect(jmx).toContain('requestId');

    // k6 compilation only uses credential template on auth step, uses safe JSON on non-auth POST
    const k6 = compileK6Script({ journey, correlationPlan, workload });
    expect(k6).toContain('__ENV.APE_TEST_PASSWORD');
    expect(k6).toContain('requestId');
    expect(k6).toContain("'Content-Type': `application/json`");

    // Both generated scripts pass full validation including secret scan
    const store = new WorkloadAndScriptStore(tempDir);
    const k6Gen = await store.generateAndPersistScript({
      journey,
      correlationPlan,
      workload,
      engine: 'k6',
    });
    expect(k6Gen.validation.valid).toBe(true);
    expect(k6Gen.validation.secretScanPassed).toBe(true);

    const jmxGen = await store.generateAndPersistScript({
      journey,
      correlationPlan,
      workload,
      engine: 'jmeter',
    });
    expect(jmxGen.validation.valid).toBe(true);
    expect(jmxGen.validation.secretScanPassed).toBe(true);

    // True hardcoded secrets MUST still be detected
    expect(detectUnredactedSecrets('const p = { password: "mySecret123" };')).toContain(
      'inline_password',
    );
    expect(detectUnredactedSecrets('{"api_key":"sk-live-999999"}')).toContain('inline_password');
    expect(detectUnredactedSecrets('\\"password\\":\\"hunter2\\"')).toContain('inline_password');

    // Safe runtime lookups & redacted markers MUST NOT false-positive
    expect(detectUnredactedSecrets('password: __ENV.APE_TEST_PASSWORD || ""')).toEqual([]);
    expect(detectUnredactedSecrets('\\"password\\":\\"[REDACTED]\\"')).toEqual([]);
    expect(detectUnredactedSecrets("vars.access_token = body?.['access_token'];")).toEqual([]);
    expect(
      detectUnredactedSecrets(
        "check(vars.access_token, { 'extracted access_token': (v) => Boolean(v) });",
      ),
    ).toEqual([]);
  });

  it('RQS1-ENG-005 & RQS1-ENG-006: parses RFC-4180 quoted-comma JTL rows and fails closed when local engine exits 0 with 0 requests', async () => {
    const jtl = [
      'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success',
      '1700000000000,42,"GET /search,v2",200,"OK, cached",VU-1,text,true',
      '1700000000200,88,"POST /orders, ""priority""",500,"Error, upstream",VU-1,text,false',
    ].join('\n');

    const summary = parseJMeterJtl(jtl);
    expect(summary.totalRequests).toBe(2);
    expect(summary.failedRequests).toBe(1);
    expect(summary.errorRatePct).toBe(50);
    expect(summary.perEndpoint.map((e) => e.label)).toEqual([
      'GET /search,v2',
      'POST /orders, "priority"',
    ]);

    // 0-request exit-0 fails closed instead of silent completion
    const noopScript = join(tempDir, 'noop.jmx');
    await writeFile(noopScript, '<jmeterTestPlan/>', 'utf8');
    const adapter = new LocalJMeterExecutionAdapter(process.execPath);
    // Pointing at node with invalid flags or a 0-output script — let's use a tiny .cmd/.sh or node -e wrapper
    const fakeBin = join(
      tempDir,
      process.platform === 'win32' ? 'fake-jmeter.cmd' : 'fake-jmeter.sh',
    );
    if (process.platform === 'win32') {
      await writeFile(
        fakeBin,
        '@echo off\r\necho JMeter simulated 0-sample exit\r\nexit /b 0\r\n',
        'utf8',
      );
    } else {
      await writeFile(fakeBin, '#!/bin/sh\necho "JMeter simulated 0-sample exit"\nexit 0\n', {
        mode: 0o755,
      });
    }
    const zeroAdapter = new LocalJMeterExecutionAdapter(fakeBin);
    const outDir = join(tempDir, 'run-zero');
    await mkdir(outDir, { recursive: true });
    await expect(
      zeroAdapter.execute({
        runId: 'run-zero',
        applicationId: 'commerce-app',
        engine: 'jmeter',
        scriptPath: noopScript,
        runArtifactsDir: outDir,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(ApeError);
    expect(adapter.engine).toBe('jmeter');
  });

  it('DEFECT-A6-002: p5-script-validation-agent handles invalid ScriptValidationReport cleanly with severity="high"', async () => {
    const registry = new AgentRegistry();
    registerP5WorkloadScriptAgents(registry);
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    const invalidReport = ScriptValidationReportSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      scriptId: 'scr-k6-bad',
      engine: 'k6',
      filePath: 'artifacts/app/scripts/k6/v1/bad.js',
      valid: false,
      sha256Verified: false,
      correlationCompletenessPassed: true,
      staticAnalysisPassed: false,
      secretScanPassed: true,
      errors: [{ severity: 'error', code: 'SHA256_MISMATCH', message: 'Tampered script' }],
      warnings: [],
      validatedAt: new Date().toISOString(),
    });

    const run = await supervisor.runObjective({
      objective: 'Validate intentionally broken script',
      applicationId: 'commerce-app',
      taskBlueprints: [
        {
          key: 'val-bad',
          title: 'Validate bad script',
          description: 'Run p5-script-validation-agent on invalid report',
          requiredCapability: 'script-validation',
          actionType: 'read_only_discovery',
          readOnly: true,
          requiresApproval: false,
          input: { applicationId: 'commerce-app', validationReport: invalidReport },
        },
      ],
    });

    expect(run.orchestration.status).toBe('completed');
    const results = Object.values(run.resultsByTaskId);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('completed');
    expect(results[0]?.findings[0]?.severity).toBe('high');
  });

  it('DEF-A5-001 & DEF-A5-008: detects corrupted nested checkpoints and prevents concurrent IdempotencyLedger double-execution', async () => {
    const cpMgr = new CheckpointManager(tempDir);
    await cpMgr.saveCheckpoint({
      taskId: 'task-nested-1',
      agentId: 'agent-a',
      attempt: 1,
      stepName: 'step-1',
      progressPercent: 50,
      state: { ok: true },
    });

    const cleanReport = await validateWorkspaceCheckpoints(tempDir);
    expect(cleanReport.checkedOrchestrationCheckpoints).toBe(1);
    expect(cleanReport.resumeSafe).toBe(true);

    // Corrupt a nested checkpoint under .ape/state/checkpoints/<taskId>/
    const corruptPath = join(
      tempDir,
      '.ape',
      'state',
      'checkpoints',
      'task-nested-1',
      'chk-corrupt.json',
    );
    await writeFile(corruptPath, '{not valid json', 'utf8');

    const badReport = await validateWorkspaceCheckpoints(tempDir);
    expect(badReport.checkedOrchestrationCheckpoints).toBe(2);
    expect(badReport.resumeSafe).toBe(false);
    expect(badReport.issues.some((i) => i.code === 'CORRUPTED_CHECKPOINT')).toBe(true);

    // Concurrent IdempotencyLedger protection
    const ledger = new IdempotencyLedger(tempDir);
    let execCount = 0;
    const p1 = ledger.executeIdempotent({
      idempotencyKey: 'idem-concurrent-key',
      actionType: 'replan',
      action: async () => {
        execCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        return { result: { ok: true }, summary: 'done' };
      },
    });
    const p2 = ledger.executeIdempotent({
      idempotencyKey: 'idem-concurrent-key',
      actionType: 'replan',
      action: async () => {
        execCount += 1;
        return { result: { ok: true }, summary: 'done-2' };
      },
    });

    const settled = await Promise.allSettled([p1, p2]);
    expect(execCount).toBe(1);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((s) => s.status === 'rejected');
    expect(rejected).toBeDefined();
    if (rejected && rejected.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(ApeError);
      expect((rejected.reason as ApeError).code).toBe('IDEMPOTENCY_IN_PROGRESS');
    }
  });

  it('RQS1-A3-002: MasterSupervisor rejects malformed planner output with typed ValidationError before fingerprinting', async () => {
    const registry = new AgentRegistry();
    const malformedPlanner: PlannerAdapter = {
      id: 'bad-planner',
      isDeterministicTestAdapter: true,
      async createPlan() {
        return { id: 'bad-plan' } as unknown as OrchestrationPlan;
      },
      async replan() {
        return { id: 'bad-plan' } as unknown as OrchestrationPlan;
      },
    };
    const policy = new PolicyEngine();
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: malformedPlanner,
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    await expect(supervisor.runObjective({ objective: 'Trigger malformed plan' })).rejects.toThrow(
      ValidationError,
    );
  });

  it('DEF-A5-002/005/006: blocks trailing-dot metadata SSRF, obfuscated bare IPv4, and redacts URL fragments, non-sensitive query secrets, and error details', () => {
    const allowAllMetadata = [
      'metadata.google.internal',
      'metadata.google.internal.',
      'metadata.goog',
      'metadata.goog.',
      'instance-data',
      'instance-data.',
      '*.google.internal',
      '127.0.0.1',
    ];

    expect(isCloudMetadataHost('metadata.google.internal.')).toBe(true);
    expect(isCloudMetadataHost('metadata.goog.')).toBe(true);
    expect(isCloudMetadataHost('instance-data.')).toBe(true);
    expect(isCloudMetadataHost('sub.google.internal.')).toBe(true);

    for (const url of [
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://metadata.goog./computeMetadata/v1/',
      'http://instance-data./latest/meta-data/',
      'http://foo.google.internal./secret',
    ]) {
      const res = validateTargetUrlSafety(url, allowAllMetadata);
      expect(res.allowed).toBe(false);
      expect(res.blockedBySsrf).toBe(true);
    }

    const policy = new PolicyEngine({ allowedDomains: ['127.0.0.1', 'localhost'] });
    expect(policy.isDomainAllowed('0x7f000001')).toBe(false);
    expect(policy.isDomainAllowed('2130706433')).toBe(false);
    expect(policy.isDomainAllowed('0177.0.0.1')).toBe(false);
    expect(policy.isDomainAllowed('127.0.0.1')).toBe(true);

    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.signature123';
    const red = redactUrl(
      `https://app.example.com/cb?state=${jwt}&api_key=rawkey#access_token=tok123&id_token=idt456`,
    );
    expect(red.value).not.toContain(jwt);
    expect(red.value).not.toContain('rawkey');
    expect(red.value).not.toContain('tok123');
    expect(red.value).not.toContain('idt456');

    try {
      policy.assertNetworkRequestAllowed({
        url: 'http://admin:supersecretpass@127.0.0.1:8080/api',
      });
      expect.unreachable('Expected PolicyViolationError');
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyViolationError);
      expect(JSON.stringify(err)).not.toContain('supersecretpass');
    }
  });

  it('DEF-A5-003/004/007: enforces backup restore scope & secret guard, portable artifact manifests across workspaces, and queued run recovery', async () => {
    const wsA = join(tempDir, 'wsA');
    const wsB = join(tempDir, 'wsB');
    const bkpDir = join(tempDir, 'backup');
    await mkdir(join(wsA, '.ape', 'state'), { recursive: true });
    await mkdir(join(wsA, 'artifacts', 'commerce-app', 'scripts'), { recursive: true });

    const scriptPath = join(wsA, 'artifacts', 'commerce-app', 'scripts', 'smoke.js');
    await writeFile(scriptPath, '// smoke k6 script\n', 'utf8');

    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const orchA = new ExecutionOrchestrator({ workspaceRoot: wsA, policyEngine: policy });
    const run = await orchA.submitRun({
      applicationId: 'commerce-app',
      scriptPath,
      adapter: new DeterministicLoadExecutionAdapter({ engine: 'k6', simulatedDelayMs: 5 }),
      approvedBy: 'qa-lead',
    });
    expect(run.status).toBe('completed');
    // Manifest paths must be workspace-relative POSIX paths
    for (const entry of run.artifactManifest) {
      expect(entry.filePath.startsWith('artifacts/')).toBe(true);
    }

    // Backup wsA -> restore wsB -> delete wsA -> verify integrity in wsB
    await createWorkspaceBackup(wsA, bkpDir);
    await restoreWorkspaceBackup(bkpDir, wsB);
    await rm(wsA, { recursive: true, force: true });

    const orchB = new ExecutionOrchestrator({ workspaceRoot: wsB, policyEngine: policy });
    const integrity = await orchB.verifyRunArtifactIntegrity(run.runId);
    expect(integrity.valid).toBe(true);
    expect(integrity.checked).toBe(3);
    expect(integrity.mismatches).toEqual([]);

    // DEF-A5-007: Recover orphaned queued run
    const now = new Date().toISOString();
    const queuedRun = ExecutionRunRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId: 'run-queued-orphan',
      applicationId: 'commerce-app',
      environment: 'local',
      engine: 'k6',
      executionMode: 'deterministic_local_k6',
      isDeterministicTestAdapter: true,
      scriptPath: 'artifacts/commerce-app/scripts/smoke.js',
      scriptSha256: '0'.repeat(64),
      status: 'queued',
      approvedBy: 'qa-lead',
      timeoutMs: 30_000,
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(orchB.getRunRecordPath(queuedRun.runId), JSON.stringify(queuedRun), 'utf8');
    const recovered = await orchB.recoverInterruptedRuns();
    expect(
      recovered.some((r) => r.runId === 'run-queued-orphan' && r.status === 'interrupted'),
    ).toBe(true);

    // DEF-A5-003: Crafted backup with outside-scope file or .secrets.local.json must fail closed
    const craftBackup = async (relPath: string, content: string, destName: string) => {
      const dir = join(tempDir, destName);
      const fileFull = join(dir, 'files', ...relPath.split('/'));
      await mkdir(join(fileFull, '..'), { recursive: true });
      await writeFile(fileFull, content, 'utf8');
      const buf = await readFile(fileFull);
      const base = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        backupId: 'bkp-craft',
        createdAt: now,
        fileCount: 1,
        totalBytes: buf.length,
        entries: [
          {
            relativePath: relPath,
            sizeBytes: buf.length,
            sha256: createHash('sha256').update(buf).digest('hex'),
          },
        ],
      };
      const manifestSha256 = createHash('sha256')
        .update(canonicalJsonStringify(base))
        .digest('hex');
      await writeFile(
        join(dir, 'backup-manifest.json'),
        JSON.stringify({ ...base, manifestSha256 }),
        'utf8',
      );
      return dir;
    };

    const outsideBkp = await craftBackup('package.json', '{"hacked":true}', 'bkp-outside');
    const targetClean = join(tempDir, 'restore-clean');
    await expect(restoreWorkspaceBackup(outsideBkp, targetClean)).rejects.toThrow(
      PolicyViolationError,
    );

    const secretBkp = await craftBackup(
      '.ape/.secrets.local.json',
      '{"API_KEY":"injected"}',
      'bkp-secret',
    );
    await expect(restoreWorkspaceBackup(secretBkp, targetClean)).rejects.toThrow(
      PolicyViolationError,
    );
  });

  it('CLOUD-02/04/05 & DEF-A5-009: validates BlazeMeter config/polling, Datadog date/non-retry on schema errors, and browser error hints', async () => {
    const secrets = new LocalSecretProvider(tempDir, {
      BM_KEY: 'k',
      BM_SECRET: 's',
      DD_API: 'a',
      DD_APP: 'b',
    });

    // CLOUD-05: BlazeMeter constructor validates config schema
    expect(
      () =>
        new BlazeMeterCloudAdapter({
          config: {
            baseUrl: 'not-a-url',
            workspaceId: '',
            projectId: 'p1',
            apiKeyIdRef: {
              name: 'k',
              description: 'BM key id',
              source: 'env',
              key: 'BM_KEY',
              required: true,
            },
            apiKeySecretRef: {
              name: 's',
              description: 'BM key secret',
              source: 'env',
              key: 'BM_SECRET',
              required: true,
            },
            pollIntervalMs: 100,
            maxRetries: 1,
          },
          engine: 'k6',
          secretProvider: secrets,
        }),
    ).toThrow();

    // CLOUD-02: BlazeMeter honors pollIntervalMs > 50ms (no 50ms clamp)
    let polls = 0;
    const bm = new BlazeMeterCloudAdapter({
      config: {
        baseUrl: 'https://a.blazemeter.com/api/v4',
        workspaceId: 'ws-1',
        projectId: 'pr-1',
        apiKeyIdRef: {
          name: 'k',
          description: 'BM key id',
          source: 'env',
          key: 'BM_KEY',
          required: true,
        },
        apiKeySecretRef: {
          name: 's',
          description: 'BM key secret',
          source: 'env',
          key: 'BM_SECRET',
          required: true,
        },
        pollIntervalMs: 80,
        maxRetries: 0,
      },
      engine: 'k6',
      secretProvider: secrets,
      transport: {
        uploadScript: async () => ({ testId: 't1' }),
        startTest: async () => ({ masterId: 'm1' }),
        getStatus: async () => {
          polls += 1;
          return { status: polls >= 2 ? 'ENDED' : 'RUNNING', progressPct: polls * 50 };
        },
        fetchJtlOrResults: async () => ({
          format: 'k6_ndjson',
          content: JSON.stringify({
            type: 'Point',
            metric: 'http_req_duration',
            data: { time: new Date().toISOString(), value: 25, tags: { status: '200' } },
          }),
        }),
      },
    });
    const bmScript = join(tempDir, 'bm.js');
    await writeFile(bmScript, '// bm', 'utf8');
    const bmDir = join(tempDir, 'bm-out');
    await mkdir(bmDir, { recursive: true });
    const t0 = Date.now();
    await bm.execute({
      runId: 'run-bm',
      applicationId: 'commerce-app',
      engine: 'k6',
      scriptPath: bmScript,
      runArtifactsDir: bmDir,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(65);

    // CLOUD-04/05: Datadog rejects invalid ISO dates and does NOT retry schema parse failures
    let ddCalls = 0;
    const dd = new DatadogMonitoringAdapter({
      config: {
        site: 'datadoghq.com',
        serviceName: 'orders',
        environment: 'staging',
        apiKeyRef: {
          name: 'dd-api',
          description: 'DD API key',
          source: 'env',
          key: 'DD_API',
          required: true,
        },
        appKeyRef: {
          name: 'dd-app',
          description: 'DD App key',
          source: 'env',
          key: 'DD_APP',
          required: true,
        },
        maxRetries: 3,
      },
      secretProvider: secrets,
      transport: {
        queryTimeSeries: async () => {
          ddCalls += 1;
          return [{ invalid: 'sample' }] as unknown as [];
        },
      },
    });

    await expect(
      dd.queryMetrics({
        applicationId: 'commerce-app',
        serviceName: 'orders',
        startedAt: 'not-a-date',
        completedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      dd.queryMetrics({
        applicationId: 'commerce-app',
        serviceName: 'orders',
        startedAt: new Date(Date.now() - 5000).toISOString(),
        completedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow();
    expect(ddCalls).toBe(1);

    // DEF-A5-009: Browser error hints reference --engine deterministic-local
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const ego = new EgoLiteBrowserAdapter(policy, 'nonexistent-ego-bin-rqs1');
    await expect(
      ego.explore({
        applicationId: 'commerce-app',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
      }),
    ).rejects.toThrow(/--engine deterministic-local/);

    const pw = new PlaywrightBrowserAdapter(policy);
    await expect(
      pw.explore({
        applicationId: 'commerce-app',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
      }),
    ).rejects.toThrow(/--engine deterministic-local/);
  });
});
