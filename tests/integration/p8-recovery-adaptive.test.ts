import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry, RegistryAgentExecutor, registerP8RecoveryAgents } from '@ape/agents';
import { analyzePerformanceRun, compareAgainstBaseline } from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import {
  DeterministicPlannerAdapter,
  IdempotencyLedger,
  MasterSupervisor,
  RegressionPatternMemoryStore,
  TaskStateManager,
  applyAdaptiveWorkloadRecommendation,
  computeRetryBackoffMs,
  proposeAdaptiveWorkloadAdjustment,
  runMemoryMaintenance,
  shouldRetryFailure,
  validateWorkspaceCheckpoints,
} from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import {
  BaselineRecordSchema,
  CURRENT_SCHEMA_VERSION,
  ExecutionResultSummarySchema,
  ExecutionRunRecordSchema,
  PolicyViolationError,
  WorkloadModelSchema,
  atomicWriteJson,
} from '@ape/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('P8 Recovery & Adaptive Intelligence: Checkpoint Validation, Idempotency, Safety Gate, Learning & Maintenance', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p8-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Validates checkpoints, detects orphaned runs & corrupted files, enforces retry policy and idempotent actions', async () => {
    // Retry policy governance
    expect(computeRetryBackoffMs(1, { initialDelayMs: 100, backoffMultiplier: 2 })).toBe(100);
    expect(computeRetryBackoffMs(3, { initialDelayMs: 100, backoffMultiplier: 2 })).toBe(400);
    expect(shouldRetryFailure('TRANSIENT_FAILURE', 1, { maxAttempts: 3 })).toBe(true);
    expect(shouldRetryFailure('TRANSIENT_FAILURE', 3, { maxAttempts: 3 })).toBe(false);
    expect(shouldRetryFailure('POLICY_VIOLATION', 1, { maxAttempts: 3 })).toBe(false);

    // Create an orphaned running execution record
    const execDir = join(tempDir, '.ape', 'state', 'executions');
    await mkdir(execDir, { recursive: true });
    const now = new Date().toISOString();
    await atomicWriteJson(
      join(execDir, 'run-orphan1.json'),
      ExecutionRunRecordSchema.parse({
        runId: 'run-orphan1',
        applicationId: 'app-p8',
        engine: 'k6',
        executionMode: 'deterministic_local_k6',
        scriptPath: join(tempDir, 's.js'),
        scriptSha256: 'a'.repeat(64),
        status: 'running',
        approvedBy: 'sre',
        timeoutMs: 30000,
        createdAt: now,
        updatedAt: now,
      }),
    );

    const cpReport1 = await validateWorkspaceCheckpoints(tempDir);
    expect(cpReport1.resumeSafe).toBe(true);
    expect(cpReport1.interruptedRunIds).toContain('run-orphan1');

    // Inject corrupted checkpoint file -> resumeSafe MUST become false
    const cpDir = join(tempDir, '.ape', 'state', 'checkpoints');
    await mkdir(cpDir, { recursive: true });
    await writeFile(join(cpDir, 'bad-cp.json'), '{not-valid-json', 'utf8');
    const cpReport2 = await validateWorkspaceCheckpoints(tempDir);
    expect(cpReport2.resumeSafe).toBe(false);
    expect(cpReport2.issues.some((i) => i.code === 'CORRUPTED_CHECKPOINT')).toBe(true);

    // Idempotent recovery actions execute at most once per idempotencyKey
    const ledger = new IdempotencyLedger(tempDir);
    let sideEffects = 0;
    const first = await ledger.executeIdempotent({
      idempotencyKey: 'recover-run-orphan1',
      actionType: 'execution_crash_recovery',
      applicationId: 'app-p8',
      action: async () => {
        sideEffects += 1;
        return { result: { recovered: true }, summary: 'Marked run-orphan1 interrupted' };
      },
    });
    const replay = await ledger.executeIdempotent({
      idempotencyKey: 'recover-run-orphan1',
      actionType: 'execution_crash_recovery',
      applicationId: 'app-p8',
      action: async () => {
        sideEffects += 1;
        return { result: { recovered: true }, summary: 'Should never run twice' };
      },
    });
    expect(first.executed).toBe(true);
    expect(replay.executed).toBe(false);
    expect(sideEffects).toBe(1);
  });

  it('Blocks autonomous load increases without explicit human authorization, learns versioned regression patterns, runs memory maintenance, and orchestrates P8 agent', async () => {
    const policy = new PolicyEngine();
    const nowIso = new Date().toISOString();
    const workload = WorkloadModelSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'wl-p8',
      applicationId: 'app-p8',
      name: 'Checkout Steady Load',
      environment: 'staging',
      modelType: 'concurrency',
      virtualUsers: 20,
      targetRps: 25,
      rampUpSeconds: 30,
      steadyStateSeconds: 300,
      rampDownSeconds: 30,
      thinkTimeMs: 300,
      pacingMs: 1000,
      slaThresholds: { p95Ms: 500, p99Ms: 1000, maxErrorRatePct: 1, minThroughputRps: 15 },
      journeyDistribution: [{ journeyId: 'j-1', weightPct: 100 }],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const lowLoadSummary = ExecutionResultSummarySchema.parse({
      totalRequests: 500,
      failedRequests: 0,
      errorRatePct: 0,
      throughputRps: 25,
      minMs: 15,
      avgMs: 45,
      p50Ms: 40,
      p90Ms: 80,
      p95Ms: 95,
      p99Ms: 120,
      maxMs: 150,
      durationSeconds: 20,
      perEndpoint: [],
    });

    const analysisWithHeadroom = analyzePerformanceRun({
      applicationId: 'app-p8',
      runId: 'run-headroom',
      resultSummary: lowLoadSummary,
      slaThresholds: workload.slaThresholds,
    });

    const stepUpRec = proposeAdaptiveWorkloadAdjustment({
      workload,
      analysis: analysisWithHeadroom,
    });
    expect(stepUpRec.increasesLoad).toBe(true);
    expect(stepUpRec.status).toBe('requires_explicit_approval');

    // ADVERSARIAL SAFETY CHECK: Autonomous attempt to apply load increase without human approvedBy MUST fail
    expect(() =>
      applyAdaptiveWorkloadRecommendation({
        workload,
        recommendation: stepUpRec,
        policyEngine: policy,
      }),
    ).toThrow(PolicyViolationError);

    // Explicit human authorization succeeds via PolicyEngine
    const applied = applyAdaptiveWorkloadRecommendation({
      workload,
      recommendation: stepUpRec,
      policyEngine: policy,
      approvedBy: 'perf-architect',
    });
    expect(applied.updatedWorkload.virtualUsers).toBe(stepUpRec.proposedMaxVus);
    expect(applied.updatedRecommendation.status).toBe('approved');

    // Regression pattern memory versioning & learning
    const patternStore = new RegressionPatternMemoryStore(tempDir);
    const baseline = BaselineRecordSchema.parse({
      baselineId: 'base-p8',
      applicationId: 'app-p8',
      name: 'v1',
      runId: 'run-base',
      resultSummary: lowLoadSummary,
      createdAt: new Date().toISOString(),
      sha256: 'b'.repeat(64),
    });
    const slowSummary = ExecutionResultSummarySchema.parse({
      ...lowLoadSummary,
      p95Ms: 420,
      p99Ms: 650,
      errorRatePct: 3.5,
      failedRequests: 18,
    });
    const cmp1 = compareAgainstBaseline({
      baseline,
      candidateRunId: 'run-reg-1',
      candidateSummary: slowSummary,
    });
    const patV1 = await patternStore.recordFromComparison({
      comparison: cmp1,
      bottleneckType: 'database_contention',
      mitigationNote: 'Add index on orders.user_id',
    });
    expect(patV1.length).toBeGreaterThanOrEqual(1);
    expect(patV1[0]?.knowledgeVersion).toBe(1);

    const patV2 = await patternStore.recordFromComparison({
      comparison: cmp1,
      bottleneckType: 'database_contention',
    });
    expect(patV2[0]?.knowledgeVersion).toBe(2);
    expect(patV2[0]?.occurrences).toBe(2);

    // Memory maintenance audit & duplicate detection
    const memory = new LocalMemoryManager(tempDir);
    await memory.putJson({
      id: 'mem-dup-1',
      applicationId: 'app-p8',
      category: 'performance',
      title: 'Duplicate A',
      content: { metric: 'p95', value: 120 },
    });
    await memory.putJson({
      id: 'mem-dup-2',
      applicationId: 'app-p8',
      category: 'performance',
      title: 'Duplicate B',
      content: { metric: 'p95', value: 120 },
    });
    const maint = await runMemoryMaintenance(memory, { applicationId: 'app-p8' });
    expect(maint.scannedRecords).toBe(2);
    expect(maint.validRecords).toBe(2);
    expect(maint.duplicateGroupsFound).toBe(1);

    // Orchestrate P8 Recovery & Adaptive Agent
    const registry = new AgentRegistry();
    registerP8RecoveryAgents(registry);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: memory,
      policyEngine: policy,
    });
    const cpReport = await validateWorkspaceCheckpoints(tempDir);
    const orch = await supervisor.runObjective({
      orchestrationId: 'orch-p8',
      objective: 'Audit workspace recovery readiness and adaptive workload recommendation',
      applicationId: 'app-p8',
      taskBlueprints: [
        {
          key: 'recover',
          title: 'Recovery & Adaptive Governance',
          description: 'Validate checkpoints and record adaptive recommendation',
          requiredCapability: 'recovery-and-adaptive-intelligence',
          input: {
            checkpointReport: cpReport,
            adaptiveRecommendation: stepUpRec,
          },
        },
      ],
    });
    expect(orch.orchestration.status).toBe('completed');
    expect(orch.tasks).toHaveLength(1);
  });
});
