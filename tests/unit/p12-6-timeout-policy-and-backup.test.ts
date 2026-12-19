import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, RegistryAgentExecutor } from '@ape/agents';
import {
  ExecutionOrchestrator,
  TamperEvidentAuditLogger,
  buildWorkloadProfile,
  compileJMeterScript,
  compileK6Script,
  computeWorkloadPeakMetrics,
  createWorkspaceBackup,
  restoreWorkspaceBackup,
  type LoadExecutionAdapter,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import {
  HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS,
  HARD_MAX_STANDARD_TASK_TIMEOUT_MS,
  PolicyEngine,
  calculateWorkloadExecutionBudget,
  parseDurationToSeconds,
  resolveEffectiveTaskTimeout,
  resolveWorkloadScheduleDurations,
} from '@ape/policy';
import {
  AgentResultSchema,
  ApeError,
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  JourneyIRSchema,
  PolicyViolationError,
  ValidationError,
  canonicalJsonStringify,
} from '@ape/shared';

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

async function listAllFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listAllFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('P12.6 Timeout Policy Correctness (F04) & Backup Security Regression Suite', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p12-6-'));
  });

  afterEach(async () => {
    await removeDirWithRetry(tempDir);
  });

  describe('P12.6.1: Unified Execution Timeout Policy (Requirements 1-10)', () => {
    it('enforces explicit timeout precedence (workload_budget > explicit_task > agent_default > policy_default) and preserves agent-specific timeouts', () => {
      const policy = new PolicyEngine({
        defaultTaskTimeoutMs: 30_000,
        maxTaskTimeoutMs: 120_000,
      });

      // 1. Policy default when neither agent nor explicit timeout is provided
      const fromPolicy = policy.resolveTaskTimeout({
        requiredCapability: 'application-discovery',
      });
      expect(fromPolicy.source).toBe('policy_default');
      expect(fromPolicy.plannedTimeoutMs).toBe(30_000);
      expect(fromPolicy.effectiveTimeoutMs).toBe(30_000);
      expect(fromPolicy.clampedByPolicy).toBe(false);

      // 2. Agent-specific fast timeout (10s) is preserved (NOT blindly raised to 30s or 180s)
      const fastAgent = policy.resolveTaskTimeout({
        requiredCapability: 'performance-analysis',
        agentDefaultTimeoutMs: 10_000,
      });
      expect(fastAgent.source).toBe('agent_default');
      expect(fastAgent.effectiveTimeoutMs).toBe(10_000);

      // 3. Agent-specific discovery timeout (90s) is preserved (NOT shortened to 30s)
      const discoveryAgent = policy.resolveTaskTimeout({
        requiredCapability: 'api-verification',
        agentDefaultTimeoutMs: 90_000,
      });
      expect(discoveryAgent.source).toBe('agent_default');
      expect(discoveryAgent.effectiveTimeoutMs).toBe(90_000);

      // 4. Explicit task timeout overrides agent_default
      const explicitTask = policy.resolveTaskTimeout({
        requiredCapability: 'api-verification',
        agentDefaultTimeoutMs: 90_000,
        explicitTaskTimeoutMs: 45_000,
      });
      expect(explicitTask.source).toBe('explicit_task');
      expect(explicitTask.effectiveTimeoutMs).toBe(45_000);

      // 5. Load execution workload budget beats undersized explicit timeout and is NOT accidentally
      //    shortened by standard maxTaskTimeoutMs (120s)!
      const jmeterBudget = calculateWorkloadExecutionBudget({
        engine: 'jmeter',
        rampUpSeconds: 15,
        steadyStateSeconds: 120,
        rampDownSeconds: 15,
      });
      expect(jmeterBudget.workloadDurationMs).toBe(150_000);
      expect(jmeterBudget.startupOverheadMs).toBe(20_000);
      expect(jmeterBudget.resultCollectionOverheadMs).toBe(15_000);
      expect(jmeterBudget.safetyBufferMs).toBe(15_000);
      expect(jmeterBudget.totalBudgetMs).toBe(200_000);

      const loadResolved = policy.resolveTaskTimeout({
        requiredCapability: 'load-execution',
        actionType: 'execute_load_test',
        workloadBudget: jmeterBudget,
        explicitTaskTimeoutMs: 30_000, // too short — elevated cleanly with warning
        agentDefaultTimeoutMs: 180_000,
      });
      expect(loadResolved.source).toBe('workload_budget');
      expect(loadResolved.plannedTimeoutMs).toBe(200_000);
      expect(loadResolved.effectiveTimeoutMs).toBe(200_000);
      expect(loadResolved.clampedByPolicy).toBe(false);
      expect(loadResolved.warnings.length).toBeGreaterThan(0);
    });

    it('prevents infinite execution with finite hard upper bounds and respects explicit workspace policy ceilings', () => {
      const strictPolicy = new PolicyEngine({
        defaultTaskTimeoutMs: 15_000,
        maxTaskTimeoutMs: 60_000,
        maxLoadExecutionTimeoutMs: 240_000,
      });

      // Standard task capped at 60s
      const stdClamped = strictPolicy.resolveTaskTimeout({
        requiredCapability: 'application-discovery',
        explicitTaskTimeoutMs: 90_000,
      });
      expect(stdClamped.clampedByPolicy).toBe(true);
      expect(stdClamped.effectiveTimeoutMs).toBe(60_000);
      expect(stdClamped.policyCeilingMs).toBe(60_000);

      // Load task respects explicit workspace maxLoadExecutionTimeoutMs (240s)
      const hugeBudget = calculateWorkloadExecutionBudget({
        engine: 'jmeter',
        rampUpSeconds: 30,
        steadyStateSeconds: 300,
        rampDownSeconds: 30,
      });
      const loadClamped = strictPolicy.resolveTaskTimeout({
        requiredCapability: 'load-execution',
        actionType: 'execute_load_test',
        workloadBudget: hugeBudget,
      });
      expect(loadClamped.clampedByPolicy).toBe(true);
      expect(loadClamped.effectiveTimeoutMs).toBe(240_000);
      expect(loadClamped.policyCeilingMs).toBe(240_000);

      // Hard finite upper bounds prevent infinite execution even with enormous policy configs
      const hugePolicy = new PolicyEngine({
        maxTaskTimeoutMs: 99_999_999,
        maxLoadExecutionTimeoutMs: 99_999_999,
      });
      expect(
        hugePolicy.getEffectiveMaxTaskTimeoutMs({ requiredCapability: 'application-discovery' }),
      ).toBe(HARD_MAX_STANDARD_TASK_TIMEOUT_MS);
      expect(hugePolicy.getEffectiveMaxLoadExecutionTimeoutMs()).toBe(
        HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS,
      );

      // Rejects NaN / Infinity / non-positive timeouts
      expect(() =>
        resolveEffectiveTaskTimeout({
          policyConfig: strictPolicy.getConfig(),
          explicitTaskTimeoutMs: Number.POSITIVE_INFINITY,
        }),
      ).toThrow(ValidationError);
      expect(() =>
        resolveEffectiveTaskTimeout({
          policyConfig: strictPolicy.getConfig(),
          explicitTaskTimeoutMs: Number.NaN,
        }),
      ).toThrow(ValidationError);
    });

    it('keeps duration parameters consistent across CLI parser, workload profile, JMeter compiler, and k6 compiler', () => {
      const cliShortSec = parseDurationToSeconds('3s');
      expect(cliShortSec).toBe(3);
      const shortSchedule = resolveWorkloadScheduleDurations({
        testType: 'load',
        durationSeconds: cliShortSec,
      });
      expect(shortSchedule).toEqual({
        rampUpSeconds: 1,
        steadyStateSeconds: 3,
        rampDownSeconds: 1,
        totalWorkloadSeconds: 5,
      });

      const journey = JourneyIRSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'jrn-dur',
        applicationId: 'dur-app',
        environment: 'local',
        name: 'Duration Consistency Journey',
        description: 'Checks duration alignment',
        clusterKey: 'dur-key',
        signatureFingerprint: 'fp-dur-0001',
        baseUrl: 'http://127.0.0.1:8080',
        entryPoint: '/api/ping',
        source: 'live_http',
        confidence: 0.95,
        businessCriticality: 'medium',
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
        steps: [
          {
            id: 'step-ping',
            order: 1,
            name: 'Ping',
            method: 'GET',
            path: '/api/ping',
            urlTemplate: 'http://127.0.0.1:8080/api/ping',
            normalizedPath: '/api/ping',
            expectedStatusCodes: [200],
            requiresAuth: false,
            isStateChanging: false,
            thinkTimeMs: 50,
            requestHeaders: {},
            queryParams: {},
            pathParams: [],
          },
        ],
        dynamicValues: [],
        assertions: [],
        evidence: [
          {
            id: 'ev-dur',
            type: 'analysis_note',
            source: 'p12-6-test',
            summary: 'Duration test',
            capturedAt: '2026-12-18T10:00:00.000Z',
          },
        ],
      });
      const corr = CorrelationPlanSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'corr-dur',
        applicationId: 'dur-app',
        journeyId: journey.id,
        rules: [],
        unresolvedMandatoryValues: [],
        filteredFalsePositives: [],
        dependencyGraph: { journeyId: journey.id, nodes: ['step-ping'], edges: [] },
        testDataStrategy: {
          schemaVersion: CURRENT_SCHEMA_VERSION,
          applicationId: 'dur-app',
          journeyId: journey.id,
          isolationModel: 'read_only_shared_catalog',
          parameterRules: [],
          datasetRequirements: [],
          generatedAt: '2026-12-18T10:00:00.000Z',
        },
        evidence: [
          {
            id: 'ev-corr-dur',
            type: 'analysis_note',
            source: 'p12-6-test',
            summary: 'Empty correlation',
            capturedAt: '2026-12-18T10:00:00.000Z',
          },
        ],
        validated: true,
        validationErrors: [],
        generatedAt: '2026-12-18T10:00:00.000Z',
      });

      const workload = buildWorkloadProfile({
        applicationId: 'dur-app',
        testType: 'load',
        virtualUsers: 2,
        steadyStateSeconds: cliShortSec,
        journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
      });
      const metrics = computeWorkloadPeakMetrics(workload);
      expect(metrics.durationSeconds).toBe(shortSchedule.totalWorkloadSeconds);

      // JMeter ThreadGroup durations sum to exact schedule total (1 + 3 + 1 = 5s)
      const jmx = compileJMeterScript({ journey, correlationPlan: corr, workload });
      const jmxDurations = [
        ...jmx.matchAll(/<stringProp name="ThreadGroup\.duration">(\d+)<\/stringProp>/g),
      ].map((m) => Number.parseInt(m[1] ?? '0', 10));
      expect(jmxDurations.reduce((a, b) => a + b, 0)).toBe(5);

      // k6 stages match exact schedule durations (1s, 3s, 1s)
      const k6 = compileK6Script({ journey, correlationPlan: corr, workload });
      expect(k6).toContain('"duration": "1s"');
      expect(k6).toContain('"duration": "3s"');
    });

    it('records planned, effective, and actual execution durations in task state, events, run records, and audit log while preserving bounded retries and abortSignal cancellation', async () => {
      const registry = new AgentRegistry();
      const policy = new PolicyEngine({
        allowedDomains: ['localhost', '127.0.0.1'],
        defaultTaskTimeoutMs: 30_000,
        maxTaskTimeoutMs: 120_000,
        maxTaskAttempts: 2,
      });
      const memory = new LocalMemoryManager(tempDir);
      const taskState = new TaskStateManager(tempDir);
      const executor = new RegistryAgentExecutor(registry, policy);
      const planner = new DeterministicPlannerAdapter();
      const supervisor = new MasterSupervisor({
        workspaceRoot: tempDir,
        planner,
        agentRegistry: registry,
        agentExecutor: executor,
        taskStateManager: taskState,
        memoryManager: memory,
        policyEngine: policy,
      });

      // Fast agent (12s default) + load agent (180s default)
      registry.register(
        {
          id: 'fast-analysis-agent',
          name: 'Fast Analysis Agent',
          version: '0.1.0',
          description: 'Fast analysis',
          capabilities: [
            {
              id: 'fast-analysis',
              name: 'Fast Analysis',
              category: 'analysis',
              description: 'Fast analysis',
              readOnly: true,
              requiresApproval: false,
            },
          ],
          readOnlyByDefault: true,
          requiresApproval: false,
          maxConcurrency: 1,
          defaultTimeoutMs: 12_000,
          tags: ['analysis'],
          deterministicTestAgent: true,
        },
        async (task) =>
          AgentResultSchema.parse({
            taskId: task.id,
            agentId: 'fast-analysis-agent',
            status: 'completed',
            findings: [],
            evidence: [],
            recommendedNextActions: [],
            blockers: [],
            confidence: 0.95,
            output: { ok: true },
            timestamps: {
              startedAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
              durationMs: 7,
            },
          }),
      );

      let timeoutAttempts = 0;
      registry.register(
        {
          id: 'slow-timeout-agent',
          name: 'Slow Timeout Agent',
          version: '0.1.0',
          description: 'Always exceeds short timeout to verify bounded retries',
          capabilities: [
            {
              id: 'bounded-retry-cap',
              name: 'Bounded Retry Cap',
              category: 'discovery',
              description: 'Times out',
              readOnly: true,
              requiresApproval: false,
            },
          ],
          readOnlyByDefault: true,
          requiresApproval: false,
          maxConcurrency: 1,
          defaultTimeoutMs: 25,
          tags: ['discovery'],
          deterministicTestAgent: true,
        },
        async (_task, ctx) => {
          timeoutAttempts += 1;
          await new Promise<void>((_, reject) => {
            const t = setTimeout(() => reject(new Error('never')), 2000);
            ctx.abortSignal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new Error('aborted on timeout'));
              },
              { once: true },
            );
          });
          throw new Error('unreachable');
        },
      );

      // Verify fast agent preserves its 12s agent_default timeout and records planned/effective/actual durations
      const okReport = await supervisor.runObjective({
        objective: 'Check fast agent timeout audit',
        requestedCapabilities: ['fast-analysis'],
      });
      expect(okReport.orchestration.status).toBe('completed');
      const fastTask = okReport.tasks[0];
      expect(fastTask?.timeoutMs).toBe(12_000);
      expect(fastTask?.timeoutAudit?.plannedTimeoutMs).toBe(12_000);
      expect(fastTask?.timeoutAudit?.effectiveTimeoutMs).toBe(12_000);
      expect(fastTask?.timeoutAudit?.source).toBe('agent_default');
      expect(fastTask?.timeoutAudit?.actualDurationMs).toBeGreaterThanOrEqual(0);
      const createdEvt = okReport.events.find((e) => e.type === 'task_created');
      expect(createdEvt?.details['plannedTimeoutMs']).toBe(12_000);
      expect(createdEvt?.details['effectiveTimeoutMs']).toBe(12_000);
      const resultEvt = okReport.events.find((e) => e.type === 'agent_result_received');
      expect(typeof resultEvt?.details['actualDurationMs']).toBe('number');

      // Verify bounded retries (maxTaskAttempts = 2) on timeout
      const retryFailReport = await supervisor.runObjective({
        objective: 'Check bounded retries on timeout',
        requestedCapabilities: ['bounded-retry-cap'],
      });
      expect(retryFailReport.orchestration.status).toBe('failed');
      expect(timeoutAttempts).toBe(2);
      expect(retryFailReport.tasks[0]?.attempts).toBe(2);

      // Verify ExecutionOrchestrator records planned/effective/actual durations in run record & audit log
      // AND immediately cancels when parent abortSignal aborts!
      const scriptPath = join(tempDir, 'cancel-script.jmx');
      await writeFile(scriptPath, '<jmeterTestPlan/>', 'utf8');
      const execOrch = new ExecutionOrchestrator({
        workspaceRoot: tempDir,
        policyEngine: policy,
      });

      const parentAbort = new AbortController();
      const cancellableAdapter: LoadExecutionAdapter = {
        mode: 'local_jmeter',
        engine: 'jmeter',
        isDeterministicTestAdapter: false,
        execute: async (ctx) =>
          new Promise((_, reject) => {
            const onAbort = () =>
              reject(
                new ApeError({
                  code: 'EXECUTION_CANCELLED',
                  message: 'Cancelled via linked abortSignal',
                }),
              );
            if (ctx.signal.aborted) {
              onAbort();
              return;
            }
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => parentAbort.abort(new Error('operator cancelled')), 20);
          }),
      };

      const cancelledRun = await execOrch.submitRun({
        applicationId: 'cancel-app',
        environment: 'local',
        scriptPath,
        adapter: cancellableAdapter,
        approvedBy: 'p12-6-verifier',
        durationSeconds: 150, // budget = 150s + 20s + 15s + 15s = 200s (> standard 120s maxTaskTimeoutMs!)
        abortSignal: parentAbort.signal,
      });

      expect(cancelledRun.status).toBe('cancelled');
      expect(cancelledRun.plannedTimeoutMs).toBe(200_000);
      expect(cancelledRun.effectiveTimeoutMs).toBe(200_000);
      expect(cancelledRun.timeoutMs).toBe(200_000);
      expect(cancelledRun.timeoutSource).toBe('workload_budget');
      expect(cancelledRun.durationMs).toBeGreaterThanOrEqual(1);

      const auditLogger = new TamperEvidentAuditLogger(tempDir);
      const chain = await auditLogger.verifyChain();
      expect(chain.valid).toBe(true);
      expect(chain.entriesChecked).toBeGreaterThanOrEqual(2);
      const rawAudit = await readFile(auditLogger.getLogPath(), 'utf8');
      expect(rawAudit).toContain('"plannedTimeoutMs":200000');
      expect(rawAudit).toContain('"effectiveTimeoutMs":200000');
      expect(rawAudit).toContain('"actualDurationMs":');
    });
  });

  describe('P12.6.4: Backup Security — Complete .secrets* Exclusion (Root, Nested & Future Variants)', () => {
    it('excludes .secrets.local.json, .secrets.key.dpapi, nested .secrets* files, secret directories, and future variants from backups', async () => {
      const apeDir = join(tempDir, '.ape');
      const nestedStateDir = join(apeDir, 'state', 'nested');
      const secretSubDir = join(apeDir, '.secrets-archive');
      const artifactsAppDir = join(tempDir, 'artifacts', 'demo-app');
      await mkdir(nestedStateDir, { recursive: true });
      await mkdir(secretSubDir, { recursive: true });
      await mkdir(artifactsAppDir, { recursive: true });

      const secretPayloads = [
        'ENCRYPTED_VAULT_CIPHERTEXT_SENTINEL_111',
        'WRAPPED_DPAPI_KEY_MATERIAL_SENTINEL_222',
        'FUTURE_V3_SECRET_VAULT_SENTINEL_333',
        'NESTED_SECRET_FILE_SENTINEL_444',
        'SECRET_DIR_CONTENT_SENTINEL_555',
        'ARTIFACTS_SECRET_SENTINEL_666',
      ];

      // Safe files that MUST be backed up
      await writeFile(join(apeDir, 'config.json'), JSON.stringify({ ok: true }), 'utf8');
      await writeFile(join(artifactsAppDir, 'report.json'), JSON.stringify({ rps: 42 }), 'utf8');

      // Secret files that MUST NEVER enter backups
      await writeFile(
        join(apeDir, '.secrets.local.json'),
        JSON.stringify({ ciphertext: secretPayloads[0] }),
        'utf8',
      );
      await writeFile(join(apeDir, '.secrets.key.dpapi'), secretPayloads[1] ?? '', 'utf8');
      await writeFile(join(apeDir, '.secrets.v3.enc'), secretPayloads[2] ?? '', 'utf8');
      await writeFile(
        join(nestedStateDir, '.secrets.rotation.json'),
        secretPayloads[3] ?? '',
        'utf8',
      );
      await writeFile(join(secretSubDir, 'vault-copy.json'), secretPayloads[4] ?? '', 'utf8');
      await writeFile(join(artifactsAppDir, '.secrets.key.dpapi'), secretPayloads[5] ?? '', 'utf8');

      const backupDir = await mkdtemp(join(tmpdir(), 'ape-p12-6-bkp-'));
      try {
        const { manifest } = await createWorkspaceBackup(tempDir, backupDir);
        const relPaths = manifest.entries.map((e) => e.relativePath);
        expect(relPaths).toContain('.ape/config.json');
        expect(relPaths).toContain('artifacts/demo-app/report.json');
        expect(relPaths.some((p) => p.toLowerCase().includes('.secrets'))).toBe(false);

        // Scan EVERY byte of EVERY file in the entire backup directory
        const allBackupFiles = await listAllFilesRecursive(backupDir);
        for (const f of allBackupFiles) {
          expect(f.toLowerCase()).not.toContain('.secrets');
          const content = await readFile(f, 'utf8');
          for (const sentinel of secretPayloads) {
            expect(content).not.toContain(sentinel);
          }
        }
      } finally {
        await removeDirWithRetry(backupDir);
      }
    });

    it('refuses to restore crafted backups containing root, nested, or future .secrets* entries', async () => {
      const forbiddenRelPaths = [
        '.ape/.secrets.local.json',
        '.ape/.secrets.key.dpapi',
        '.ape/state/sub/.secrets.future.enc',
        '.ape/.secrets-dir/wrapped.key',
      ];

      for (const relPath of forbiddenRelPaths) {
        const craftedBackup = await mkdtemp(join(tmpdir(), 'ape-p12-6-crafted-'));
        const restoreTarget = await mkdtemp(join(tmpdir(), 'ape-p12-6-restore-'));
        try {
          const payload = `FORBIDDEN_SECRET_MATERIAL_${relPath}`;
          const targetFile = join(craftedBackup, 'files', ...relPath.split('/'));
          await mkdir(join(targetFile, '..'), { recursive: true });
          await writeFile(targetFile, payload, 'utf8');
          const sha256 = createHash('sha256').update(payload).digest('hex');
          const sizeBytes = Buffer.byteLength(payload);
          const basePayload = {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            backupId: 'bkp-crafted-sec',
            createdAt: new Date().toISOString(),
            fileCount: 1,
            totalBytes: sizeBytes,
            entries: [{ relativePath: relPath, sizeBytes, sha256 }],
          };
          const manifestSha256 = createHash('sha256')
            .update(canonicalJsonStringify(basePayload))
            .digest('hex');
          await writeFile(
            join(craftedBackup, 'backup-manifest.json'),
            JSON.stringify({ ...basePayload, manifestSha256 }),
            'utf8',
          );

          await expect(restoreWorkspaceBackup(craftedBackup, restoreTarget)).rejects.toThrow(
            PolicyViolationError,
          );
        } finally {
          await removeDirWithRetry(craftedBackup);
          await removeDirWithRetry(restoreTarget);
        }
      }
    });
  });
});
