import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, RegistryAgentExecutor } from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import {
  ConflictResolutionService,
  DeterministicPlannerAdapter,
  SharedContextService,
  TaskGraph,
  TaskStateManager,
  computeCanonicalTaskIntentSignature,
  computePlanFingerprint,
  normalizeTaskInputForSignature,
} from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import {
  AgentResultSchema,
  AgentTaskSchema,
  ApeError,
  CURRENT_SCHEMA_VERSION,
  InvalidStateTransitionError,
  OrchestrationPlanSchema,
  ValidationError,
  createSilentLogger,
  ensureApeWorkspace,
  type AgentCapability,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
} from '@ape/shared';

function makeTimestamps(durationMs = 5) {
  const now = new Date().toISOString();
  return { startedAt: now, completedAt: now, durationMs };
}

function makeTask(
  overrides: Partial<AgentTask> & { id: string; requiredCapability: string },
): AgentTask {
  const now = new Date().toISOString();
  return AgentTaskSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: overrides.id,
    planId: overrides.planId ?? 'plan-p11-unit',
    orchestrationId: overrides.orchestrationId ?? 'orch-p11-unit',
    applicationId: overrides.applicationId ?? 'billing-portal',
    title: overrides.title ?? `Task ${overrides.id}`,
    description: overrides.description ?? 'P1.1 unit test task',
    requiredCapability: overrides.requiredCapability,
    assignedAgentId: overrides.assignedAgentId,
    preferredSpecialization: overrides.preferredSpecialization,
    status: overrides.status ?? 'pending',
    actionType: overrides.actionType ?? 'read_only_discovery',
    readOnly: overrides.readOnly ?? true,
    requiresApproval: overrides.requiresApproval ?? false,
    delegationDepth: overrides.delegationDepth ?? 0,
    parentTaskId: overrides.parentTaskId,
    blockedReasonType: overrides.blockedReasonType,
    failedAgentIds: overrides.failedAgentIds ?? [],
    priority: overrides.priority ?? 5,
    dependencies: overrides.dependencies ?? [],
    input: overrides.input ?? {},
    attempts: overrides.attempts ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    timeoutMs: overrides.timeoutMs ?? 15000,
    timestamps: {
      createdAt: now,
      updatedAt: now,
    },
  });
}

function makeAgentDef(
  id: string,
  capabilityId: string,
  overrides: Partial<AgentDefinition> = {},
): AgentDefinition {
  return {
    id,
    name: `Agent ${id}`,
    version: '0.1.0',
    description: `Test agent ${id}`,
    capabilities: [
      {
        id: capabilityId,
        name: capabilityId,
        category: 'discovery',
        description: `Capability ${capabilityId}`,
        readOnly: true,
        requiresApproval: false,
        specializationWeight: 5,
      },
    ],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 1,
    defaultTimeoutMs: 5000,
    tags: ['test'],
    deterministicTestAgent: true,
    ...overrides,
  };
}

function makeUnitContext(abortSignal: AbortSignal = new AbortController().signal): AgentContext {
  return {
    correlationId: 'unit-corr-1',
    readOnly: true,
    delegationDepth: 0,
    attempt: 1,
    memory: {
      search: async () => [],
      get: async () => null,
      putJson: async () => {
        throw new Error('not implemented');
      },
      putMarkdown: async () => {
        throw new Error('not implemented');
      },
    },
    checkpoints: {
      save: async (stepName, state, progressPercent = 0) => ({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'chk-unit',
        taskId: 'task-unit',
        attempt: 1,
        stepName,
        progressPercent,
        state,
        createdAt: new Date().toISOString(),
      }),
    },
    logger: createSilentLogger(),
    abortSignal,
  };
}

describe('APE P1.1 Unit Regressions: Context Isolation, Evidence Integrity, Reservations, Fingerprinting, Conflicts & Telemetry', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p11-unit-'));
    await ensureApeWorkspace(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Remediation A: enforces strict evidence scoping across parallel, downstream, explicit, transitive, investigation, and unauthorized references', async () => {
    const memory = new LocalMemoryManager(tempDir);
    await memory.initialize();
    const ctxService = new SharedContextService(tempDir, memory);
    const now = new Date().toISOString();

    await ctxService.createContext({
      orchestrationId: 'orch-ev-scope',
      parentObjective: 'Strict evidence scoping verification',
      applicationId: 'billing-portal',
      initialEvidence: [
        {
          id: 'ev-objective-seed',
          type: 'config_reference',
          source: 'orchestrator',
          summary: 'Objective-seeded config evidence',
          capturedAt: now,
        },
      ],
    });

    const taskRoot = makeTask({ id: 'task-root', requiredCapability: 'cap-root' });
    const taskBranchA = makeTask({
      id: 'task-branch-a',
      requiredCapability: 'cap-a',
      dependencies: [{ taskId: 'task-root', type: 'must_complete' }],
    });
    const taskBranchB = makeTask({ id: 'task-branch-b', requiredCapability: 'cap-b' });
    const taskDownA = makeTask({
      id: 'task-down-a',
      requiredCapability: 'cap-down',
      dependencies: [{ taskId: 'task-branch-a', type: 'must_complete' }],
      // Explicit reference to BOTH authorized objective seed AND unauthorized branch-b evidence!
      input: {
        authorizedEvidenceIds: ['ev-objective-seed', 'ev-branch-b'],
      },
    });
    const taskInvChild = makeTask({
      id: 'task-inv-child',
      requiredCapability: 'cap-inv',
      parentTaskId: 'task-down-a',
      status: 'completed',
    });

    const enrich = async (task: AgentTask, agentId: string, evId: string) => {
      await ctxService.enrichFromTaskResult({
        orchestrationId: 'orch-ev-scope',
        task,
        result: AgentResultSchema.parse({
          taskId: task.id,
          agentId,
          status: 'completed',
          findings: [],
          evidence: [
            {
              id: evId,
              type: 'http_observation',
              source: agentId,
              summary: `Evidence from ${task.id}`,
              capturedAt: now,
            },
          ],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.9,
          output: { from: task.id },
          timestamps: makeTimestamps(),
        }),
      });
    };

    await enrich(taskRoot, 'agent-root', 'ev-root');
    await enrich(taskBranchA, 'agent-a', 'ev-branch-a');
    await enrich(taskBranchB, 'agent-b', 'ev-branch-b');

    const allTasksBeforeInv = [taskRoot, taskBranchA, taskBranchB, taskDownA];

    // 1. Two independent parallel tasks (taskBranchA and taskBranchB) cannot see each other's evidence
    const viewA = await ctxService.buildControlledViewForTask(
      'orch-ev-scope',
      taskBranchA,
      allTasksBeforeInv,
    );
    const viewB = await ctxService.buildControlledViewForTask(
      'orch-ev-scope',
      taskBranchB,
      allTasksBeforeInv,
    );
    expect(viewA?.evidence.map((e) => e.id).sort()).toEqual(['ev-root']);
    expect(viewB?.evidence.map((e) => e.id).sort()).toEqual([]);

    // 2, 3, 4, 6. Downstream task depending on Branch A (which depends on Root):
    // - includes transitive ev-root and direct ev-branch-a
    // - includes explicitly referenced objective-seed evidence
    // - strictly EXCLUDES ev-branch-b despite upstreamSet.size > 0 AND despite unauthorized explicit ref!
    const viewDown = await ctxService.buildControlledViewForTask(
      'orch-ev-scope',
      taskDownA,
      allTasksBeforeInv,
    );
    expect(viewDown?.evidence.map((e) => e.id).sort()).toEqual([
      'ev-branch-a',
      'ev-objective-seed',
      'ev-root',
    ]);
    expect(viewDown?.evidence.every((e) => e.id !== 'ev-branch-b')).toBe(true);
    expect(viewDown?.evidence.find((e) => e.id === 'ev-branch-a')?.sourceTaskId).toBe(
      'task-branch-a',
    );

    // 5. Dynamically inserted completed child investigation task's evidence IS included for parent task
    await enrich(taskInvChild, 'agent-inv', 'ev-inv-child');
    const viewDownAfterInv = await ctxService.buildControlledViewForTask(
      'orch-ev-scope',
      taskDownA,
      [...allTasksBeforeInv, taskInvChild],
    );
    expect(viewDownAfterInv?.evidence.map((e) => e.id).sort()).toEqual([
      'ev-branch-a',
      'ev-inv-child',
      'ev-objective-seed',
      'ev-root',
    ]);
    expect(viewDownAfterInv?.evidence.every((e) => e.id !== 'ev-branch-b')).toBe(true);
  });

  it('Extra B: prevents silent evidence overwrite on duplicate ID collision and deterministically quarantines colliding records', async () => {
    const ctxService = new SharedContextService(tempDir);
    const now = new Date().toISOString();
    await ctxService.createContext({
      orchestrationId: 'orch-ev-collision',
      parentObjective: 'Test duplicate evidence ID protection',
    });

    const task1 = makeTask({ id: 'task-1', requiredCapability: 'cap-1' });
    const task2 = makeTask({ id: 'task-2', requiredCapability: 'cap-2' });

    await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-ev-collision',
      task: task1,
      result: AgentResultSchema.parse({
        taskId: 'task-1',
        agentId: 'agent-1',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-dup-001',
            type: 'http_observation',
            source: 'agent-1',
            summary: 'Original authoritative HTTP 401 observation',
            capturedAt: now,
            sha256: 'aaa111',
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });

    const afterCollision = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-ev-collision',
      task: task2,
      result: AgentResultSchema.parse({
        taskId: 'task-2',
        agentId: 'agent-2',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-dup-001',
            type: 'analysis_note',
            source: 'agent-2',
            summary: 'Conflicting payload reusing ev-dup-001',
            capturedAt: now,
            sha256: 'bbb222',
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.7,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });

    // Original evidence MUST remain intact in primary evidence store
    expect(afterCollision.evidence).toHaveLength(1);
    expect(afterCollision.evidence[0]?.summary).toBe('Original authoritative HTTP 401 observation');
    expect(afterCollision.evidence[0]?.sourceTaskId).toBe('task-1');
    expect(afterCollision.evidence[0]?.sourceAgentId).toBe('agent-1');
    expect(afterCollision.evidence[0]?.sha256).toBe('aaa111');

    // Conflicting duplicate MUST be quarantined with full provenance
    expect(afterCollision.quarantinedEvidence).toHaveLength(1);
    expect(afterCollision.quarantinedEvidence[0]?.existingEvidenceId).toBe('ev-dup-001');
    expect(afterCollision.quarantinedEvidence[0]?.incomingTaskId).toBe('task-2');
    expect(afterCollision.quarantinedEvidence[0]?.incomingAgentId).toBe('agent-2');
    expect(afterCollision.quarantinedEvidence[0]?.incomingEvidence.sha256).toBe('bbb222');

    // Deterministic re-submission does not duplicate quarantine entry
    const afterRepeat = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-ev-collision',
      task: task2,
      result: AgentResultSchema.parse({
        taskId: 'task-2',
        agentId: 'agent-2',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-dup-001',
            type: 'analysis_note',
            source: 'agent-2',
            summary: 'Conflicting payload reusing ev-dup-001',
            capturedAt: now,
            sha256: 'bbb222',
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.7,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });
    expect(afterRepeat.quarantinedEvidence).toHaveLength(1);
  });

  it('Remediation B: evaluates objective completion against explicit evidence, provenance, freshness, findings, and fact integrity', async () => {
    const planner = new DeterministicPlannerAdapter();
    const ctxService = new SharedContextService(tempDir);
    const now = new Date().toISOString();

    const taskRelevant = makeTask({
      id: 'task-rel',
      requiredCapability: 'api-audit',
      status: 'completed',
    });
    const taskUnrelated = makeTask({
      id: 'task-unrel',
      requiredCapability: 'ui-theme',
      status: 'completed',
    });

    const basePlan = OrchestrationPlanSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'plan-ev-eval',
      objective: 'Verify API auth with evidence',
      status: 'executing',
      plannerId: planner.id,
      replanCount: 0,
      tasks: [taskRelevant, taskUnrelated],
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
        allowedEvidenceSourceTaskIds: ['task-rel'],
        requiredFindingCategories: ['security'],
        optionalFindingCategories: ['performance-hint'],
        requiredFactSubjects: [
          { subject: 'GET /api/orders', attribute: 'requiresAuth', requireEvidence: true },
        ],
        maxEvidenceAgeMs: 60_000,
        rejectDisputedFacts: true,
      },
      createdAt: now,
      updatedAt: now,
    });

    // 1. All tasks completed, but required evidence is absent -> incomplete/blocked
    const emptyCtx = await ctxService.createContext({
      orchestrationId: 'orch-eval-1',
      parentObjective: basePlan.objective,
    });
    const evalMissingEv = await planner.evaluateCompletion({
      plan: basePlan,
      tasks: [taskRelevant, taskUnrelated],
      conflicts: [],
      sharedContext: emptyCtx,
    });
    expect(evalMissingEv.isObjectiveSatisfied).toBe(false);
    expect(evalMissingEv.status).toBe('blocked');

    // 2. Evidence exists, but comes ONLY from unrelated task (task-unrel) -> incomplete/blocked
    const ctxOnlyUnrelated = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-eval-1',
      task: taskUnrelated,
      result: AgentResultSchema.parse({
        taskId: 'task-unrel',
        agentId: 'ui-agent',
        status: 'completed',
        findings: [
          {
            id: 'f-unrel',
            category: 'security',
            summary: 'Unrelated task claim',
            subject: 'GET /api/orders',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-unrel'],
          },
        ],
        evidence: [
          {
            id: 'ev-unrel',
            type: 'http_observation',
            source: 'ui-agent',
            summary: 'From unrelated task',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });
    const evalUnrelatedEv = await planner.evaluateCompletion({
      plan: basePlan,
      tasks: [taskRelevant, taskUnrelated],
      conflicts: [],
      sharedContext: ctxOnlyUnrelated,
    });
    expect(evalUnrelatedEv.isObjectiveSatisfied).toBe(false);
    expect(evalUnrelatedEv.status).toBe('blocked');

    // 3. Required facts are contradictory (disputed) -> incomplete/blocked
    const ctxDisputed = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-eval-1',
      task: taskRelevant,
      result: AgentResultSchema.parse({
        taskId: 'task-rel',
        agentId: 'api-agent',
        status: 'completed',
        findings: [
          {
            id: 'f-rel-contra',
            category: 'security',
            summary: 'Contradicts prior claim',
            subject: 'GET /api/orders',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-rel'],
          },
        ],
        evidence: [
          {
            id: 'ev-rel',
            type: 'http_observation',
            source: 'api-agent',
            summary: 'Relevant HTTP observation',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });
    expect(ctxDisputed.facts['GET /api/orders::requiresAuth']?.status).toBe('disputed');
    const evalContradictory = await planner.evaluateCompletion({
      plan: basePlan,
      tasks: [taskRelevant, taskUnrelated],
      conflicts: [],
      sharedContext: ctxDisputed,
    });
    expect(evalContradictory.isObjectiveSatisfied).toBe(false);
    expect(evalContradictory.status).toBe('blocked');

    // 4 & 5. Valid evidence, valid required finding & fact, missing optional finding -> COMPLETED!
    await ctxService.createContext({
      orchestrationId: 'orch-eval-valid',
      parentObjective: basePlan.objective,
    });
    const ctxValid = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-eval-valid',
      task: taskRelevant,
      result: AgentResultSchema.parse({
        taskId: 'task-rel',
        agentId: 'api-agent',
        status: 'completed',
        findings: [
          {
            id: 'f-valid',
            category: 'security',
            summary: 'Verified requiresAuth=true',
            subject: 'GET /api/orders',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-valid'],
          },
        ],
        evidence: [
          {
            id: 'ev-valid',
            type: 'http_observation',
            source: 'api-agent',
            summary: 'Fresh HTTP 401 observation',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.95,
        output: {},
        timestamps: makeTimestamps(),
      }),
    });
    const evalValid = await planner.evaluateCompletion({
      plan: basePlan,
      tasks: [taskRelevant, taskUnrelated],
      conflicts: [],
      sharedContext: ctxValid,
    });
    expect(evalValid.isObjectiveSatisfied).toBe(true);
    expect(evalValid.status).toBe('completed');
  });

  it('Remediation C & H: atomically reserves agents under contention and records accurate telemetry across every outcome status', async () => {
    const registry = new AgentRegistry();
    const policy = new PolicyEngine({ defaultTaskTimeoutMs: 5000, maxTaskTimeoutMs: 5000 });
    const executor = new RegistryAgentExecutor(registry, policy);

    let mode: 'completed' | 'blocked' | 'needs_approval' | 'failed' | 'throw' | 'timeout' | 'hang' =
      'completed';

    const handler = async (task: AgentTask, ctx: AgentContext) => {
      if (mode === 'throw') {
        throw new Error('Simulated crash');
      }
      if (mode === 'timeout' || mode === 'hang') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 2000);
          ctx.abortSignal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('Aborted'));
            },
            { once: true },
          );
        });
      }
      return AgentResultSchema.parse({
        taskId: task.id,
        agentId: task.assignedAgentId ?? 'agent-1',
        status:
          mode === 'completed' ||
          mode === 'blocked' ||
          mode === 'needs_approval' ||
          mode === 'failed'
            ? mode
            : 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.85,
        output: {},
        timestamps: makeTimestamps(),
      });
    };

    registry.register(makeAgentDef('agent-1', 'shared-cap', { maxConcurrency: 1 }), handler);
    registry.register(makeAgentDef('agent-2', 'shared-cap', { maxConcurrency: 1 }), handler);

    // Atomic selection under contention: two tasks get distinct agents; third sees all_busy
    const t1 = makeTask({ id: 't1', requiredCapability: 'shared-cap' });
    const t2 = makeTask({ id: 't2', requiredCapability: 'shared-cap' });
    const t3 = makeTask({ id: 't3', requiredCapability: 'shared-cap' });

    const r1 = registry.selectAndReserveBestAgent(t1);
    const r2 = registry.selectAndReserveBestAgent(t2);
    const r3 = registry.selectAndReserveBestAgent(t3);

    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(r1?.agentId).not.toBe(r2?.agentId);
    expect(r3).toBeUndefined();
    expect(registry.getCapabilityAvailabilityStatus(t3)).toBe('all_busy');
    expect(registry.getAgent('agent-1')?.activeTasks).toBe(1);
    expect(registry.getAgent('agent-2')?.activeTasks).toBe(1);

    r1?.release();
    r2?.release();
    expect(registry.getAgent('agent-1')?.activeTasks).toBe(0);
    expect(registry.getAgent('agent-2')?.activeTasks).toBe(0);

    // Process-level recovery cleanup releases any held reservations
    const held = registry.selectAndReserveBestAgent(t1);
    expect(held).toBeDefined();
    if (held) {
      expect(registry.getAgent(held.agentId)?.activeTasks).toBe(1);
      registry.releaseAllReservations();
      expect(registry.getAgent(held.agentId)?.activeTasks).toBe(0);
    }

    // Telemetry checks on agent-1 for EVERY status + reservation release verification
    const runWith = async (
      nextMode: typeof mode,
      opts: { timeoutMs?: number; abortAfterMs?: number; preAborted?: boolean } = {},
    ) => {
      mode = nextMode;
      const task = makeTask({
        id: `t-${nextMode}-${Math.random().toString(36).slice(2, 6)}`,
        requiredCapability: 'shared-cap',
        assignedAgentId: 'agent-1',
        status: 'running',
        timeoutMs: opts.timeoutMs ?? 5000,
      });
      const res = registry.selectAndReserveBestAgent(task);
      expect(res?.agentId).toBe('agent-1');
      const ctrl = new AbortController();
      if (opts.preAborted) {
        ctrl.abort(new Error('Pre-cancelled'));
      } else if (opts.abortAfterMs !== undefined) {
        setTimeout(() => ctrl.abort(new Error('Mid-flight cancel')), opts.abortAfterMs);
      }
      try {
        return await executor.execute('agent-1', task, makeUnitContext(ctrl.signal), {
          reservation: res,
        });
      } finally {
        expect(registry.getAgent('agent-1')?.activeTasks).toBe(0);
      }
    };

    // 1. Completed
    await runWith('completed');
    expect(registry.getAgent('agent-1')).toMatchObject({
      completedTasksCount: 1,
      blockedTasksCount: 0,
      approvalRequiredTasksCount: 0,
      failedTasksCount: 0,
      timedOutTasksCount: 0,
      cancelledTasksCount: 0,
      capabilityFailureCounts: {},
    });

    // 2. Blocked (MUST NOT penalize reliability!)
    await runWith('blocked');
    expect(registry.getAgent('agent-1')).toMatchObject({
      completedTasksCount: 1,
      blockedTasksCount: 1,
      failedTasksCount: 0,
      capabilityFailureCounts: {},
    });

    // 3. Needs approval (MUST NOT penalize reliability!)
    await runWith('needs_approval');
    expect(registry.getAgent('agent-1')).toMatchObject({
      approvalRequiredTasksCount: 1,
      failedTasksCount: 0,
      capabilityFailureCounts: {},
    });

    // 4. Cancellation (MUST NOT penalize reliability, MUST release slot!)
    await expect(runWith('hang', { abortAfterMs: 15 })).rejects.toSatisfy(
      (err: unknown) => err instanceof ApeError && err.code === 'APE_EXECUTION_CANCELLED',
    );
    expect(registry.getAgent('agent-1')).toMatchObject({
      cancelledTasksCount: 1,
      failedTasksCount: 0,
      capabilityFailureCounts: {},
    });

    // 5. Execution failure (status='failed' and thrown error DO increment failure telemetry)
    await runWith('failed');
    await expect(runWith('throw')).rejects.toThrow('Simulated crash');
    expect(registry.getAgent('agent-1')).toMatchObject({
      failedTasksCount: 2,
      capabilityFailureCounts: { 'shared-cap': 2 },
    });

    // 6. Timeout (increments timedOutTasksCount & failedTasksCount, releases slot)
    await expect(runWith('timeout', { timeoutMs: 30 })).rejects.toSatisfy(
      (err: unknown) => err instanceof ApeError && err.code === 'APE_EXECUTION_TIMEOUT',
    );
    expect(registry.getAgent('agent-1')).toMatchObject({
      timedOutTasksCount: 1,
      failedTasksCount: 3,
      capabilityFailureCounts: { 'shared-cap': 3 },
    });
  });

  it('Remediation D & E: normalizes ancestor lineage signatures and computes ID-independent, order-independent semantic plan fingerprints', async () => {
    const planner = new DeterministicPlannerAdapter();
    const caps: AgentCapability[] = [
      {
        id: 'ping-cap',
        name: 'Ping',
        category: 'discovery',
        description: 'Ping',
        readOnly: true,
        requiresApproval: false,
      },
      {
        id: 'pong-cap',
        name: 'Pong',
        category: 'analysis',
        description: 'Pong',
        readOnly: true,
        requiresApproval: false,
      },
    ];

    // Normalization strips transient/objective metadata while preserving meaningful intent
    expect(
      normalizeTaskInputForSignature({
        objective: 'Audit API',
        priorMemoryCount: 3,
        recommendedByTaskId: 't-1',
        timestamp: '2026-12-18T00:00:00Z',
        endpoint: '/api/v1/orders',
      }),
    ).toEqual({ endpoint: '/api/v1/orders' });

    const sigRoot = computeCanonicalTaskIntentSignature({
      requiredCapability: 'ping-cap',
      input: { objective: 'Lineage test', priorMemoryCount: 0 },
    });
    const sigBounce = computeCanonicalTaskIntentSignature({
      requiredCapability: 'ping-cap',
      input: { recommendedByTaskId: 'pong-1' },
    });
    const sigDistinct = computeCanonicalTaskIntentSignature({
      requiredCapability: 'ping-cap',
      input: { targetEndpoint: '/api/v2/checkout' },
    });
    expect(sigRoot).toBe(sigBounce);
    expect(sigRoot).not.toBe(sigDistinct);

    // Ancestor lineage test: ping-cap (root with objective metadata) -> pong-cap -> ping-cap
    const rootPing = makeTask({
      id: 't-ping-0',
      requiredCapability: 'ping-cap',
      status: 'completed',
      delegationDepth: 0,
      input: { objective: 'Lineage test', priorMemoryCount: 0 },
    });
    const childPong = makeTask({
      id: 't-pong-1',
      requiredCapability: 'pong-cap',
      parentTaskId: 't-ping-0',
      status: 'completed',
      delegationDepth: 1,
      dependencies: [{ taskId: 't-ping-0', type: 'must_complete' }],
      input: {},
    });
    const now = new Date().toISOString();
    const currentPlan = OrchestrationPlanSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'plan-lineage',
      objective: 'Lineage test',
      status: 'executing',
      plannerId: planner.id,
      replanCount: 1,
      tasks: [rootPing, childPong],
      createdAt: now,
      updatedAt: now,
    });

    // Semantically equivalent bounce back to ping-cap MUST be rejected
    const bouncedPlan = await planner.replan({
      currentPlan,
      currentTasks: [rootPing, childPong],
      triggeringTask: childPong,
      triggeringResult: AgentResultSchema.parse({
        taskId: 't-pong-1',
        agentId: 'pong-agent',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [
          {
            actionId: 'bounce-ping',
            title: 'Bounce to ping',
            requiredCapability: 'ping-cap',
            rationale: 'Cycle attempt',
            input: {},
          },
        ],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
      availableCapabilities: caps,
    });
    expect(bouncedPlan).toBe(currentPlan);

    // Materially DIFFERENT ping-cap input MUST be accepted!
    const distinctPlan = await planner.replan({
      currentPlan,
      currentTasks: [rootPing, childPong],
      triggeringTask: childPong,
      triggeringResult: AgentResultSchema.parse({
        taskId: 't-pong-1',
        agentId: 'pong-agent',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [
          {
            actionId: 'distinct-ping',
            title: 'Inspect specific checkout endpoint',
            requiredCapability: 'ping-cap',
            rationale: 'Materially different scope',
            input: { targetEndpoint: '/api/v2/checkout' },
          },
        ],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
      availableCapabilities: caps,
    });
    expect(distinctPlan.tasks).toHaveLength(3);
    expect(distinctPlan.tasks[2]?.input).toEqual({ targetEndpoint: '/api/v2/checkout' });

    // Semantic plan fingerprinting tests
    const a1 = makeTask({ id: 'id-a1', requiredCapability: 'ping-cap', input: { scope: 's1' } });
    const b1 = makeTask({
      id: 'id-b1',
      requiredCapability: 'pong-cap',
      dependencies: [{ taskId: 'id-a1', type: 'must_complete' }],
      input: { scope: 's2' },
    });

    const a2 = makeTask({
      id: 'renamed-x',
      requiredCapability: 'ping-cap',
      input: { scope: 's1' },
    });
    const b2 = makeTask({
      id: 'renamed-y',
      requiredCapability: 'pong-cap',
      dependencies: [{ taskId: 'renamed-x', type: 'must_complete' }],
      input: { scope: 's2' },
    });

    const bDiffDep = makeTask({
      id: 'renamed-y',
      requiredCapability: 'pong-cap',
      dependencies: [{ taskId: 'renamed-x', type: 'optional' }],
      input: { scope: 's2' },
    });
    const bDiffInput = makeTask({
      id: 'renamed-y',
      requiredCapability: 'pong-cap',
      dependencies: [{ taskId: 'renamed-x', type: 'must_complete' }],
      input: { scope: 'different-scope' },
    });

    const fp1 = computePlanFingerprint([a1, b1], 'Obj');
    const fpRenamed = computePlanFingerprint([a2, b2], 'Obj');
    const fpReordered = computePlanFingerprint([b2, a2], 'Obj');
    const fpDiffDep = computePlanFingerprint([a2, bDiffDep], 'Obj');
    const fpDiffInput = computePlanFingerprint([a2, bDiffInput], 'Obj');

    expect(fp1).toBe(fpRenamed);
    expect(fp1).toBe(fpReordered);
    expect(fp1).not.toBe(fpDiffDep);
    expect(fp1).not.toBe(fpDiffInput);

    // Cyclic plans remain rejected by TaskGraph.validateDag
    const cyc1 = makeTask({
      id: 'cyc-1',
      requiredCapability: 'ping-cap',
      dependencies: [{ taskId: 'cyc-2', type: 'must_complete' }],
    });
    const cyc2 = makeTask({
      id: 'cyc-2',
      requiredCapability: 'pong-cap',
      dependencies: [{ taskId: 'cyc-1', type: 'must_complete' }],
    });
    expect(() => TaskGraph.validateDag([cyc1, cyc2])).toThrow(ValidationError);
  });

  it('Remediation F, G & Extra C: governs conflicts without resolving ties/near-ties without verifier, and protects authoritative & disputed facts', async () => {
    const conflictService = new ConflictResolutionService(tempDir);
    const ctxService = new SharedContextService(tempDir);
    const now = new Date().toISOString();
    const task1 = makeTask({ id: 't-c1', requiredCapability: 'cap-a' });
    const task2 = makeTask({ id: 't-c2', requiredCapability: 'cap-b' });

    // 1. Exact 0.59 vs 0.59 tie with NO verification capability -> MUST stay verification_required!
    const makeClaimResult = (
      taskId: string,
      agentId: string,
      findingId: string,
      value: boolean,
      confidence: number,
      evType: 'analysis_note' | 'http_observation',
      evId: string,
      env = 'staging',
    ) =>
      AgentResultSchema.parse({
        taskId,
        agentId,
        status: 'completed',
        findings: [
          {
            id: findingId,
            category: 'security',
            summary: `Claim requiresAuth=${String(value)}`,
            subject: 'GET /api/payments',
            attribute: 'requiresAuth',
            value,
            environment: env,
            evidenceIds: [evId],
          },
        ],
        evidence: [
          {
            id: evId,
            type: evType,
            source: agentId,
            summary: `Evidence ${evId}`,
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence,
        output: {},
        timestamps: makeTimestamps(),
      });

    await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-tie',
      task: task1,
      targetEnvironment: 'staging',
      result: makeClaimResult('t-c1', 'ag-1', 'f-1', true, 0.8, 'analysis_note', 'ev-1'),
    });
    const exactTie = await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-tie',
      task: task2,
      targetEnvironment: 'staging',
      verificationCapability: undefined,
      result: makeClaimResult('t-c2', 'ag-2', 'f-2', false, 0.8, 'analysis_note', 'ev-2'),
    });
    expect(exactTie.resolvedConflicts).toHaveLength(0);
    expect(exactTie.unresolvedConflicts).toHaveLength(1);
    expect(exactTie.unresolvedConflicts[0]?.status).toBe('verification_required');
    expect(exactTie.unresolvedConflicts[0]?.resolution).toBeUndefined();
    expect(exactTie.unresolvedConflicts[0]?.competingCandidates).toHaveLength(2);
    expect(exactTie.unresolvedConflicts[0]?.competingCandidates[0]?.computedScore).toBe(
      exactTie.unresolvedConflicts[0]?.competingCandidates[1]?.computedScore,
    );

    // 2. Near tie (margin < 0.22) with NO verification capability -> MUST stay verification_required!
    await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-near-tie',
      task: task1,
      targetEnvironment: 'staging',
      result: makeClaimResult('t-c1', 'ag-1', 'f-nt1', true, 0.85, 'analysis_note', 'ev-nt1'),
    });
    const nearTie = await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-near-tie',
      task: task2,
      targetEnvironment: 'staging',
      verificationCapability: undefined,
      result: makeClaimResult('t-c2', 'ag-2', 'f-nt2', false, 0.75, 'analysis_note', 'ev-nt2'),
    });
    expect(nearTie.resolvedConflicts).toHaveLength(0);
    expect(nearTie.unresolvedConflicts[0]?.status).toBe('verification_required');
    expect(nearTie.unresolvedConflicts[0]?.resolution).toBeUndefined();

    // 3. Clear evidence-backed winner (http_observation @ 0.95 vs analysis_note @ 0.40 -> margin > 0.22)
    await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-clear',
      task: task1,
      targetEnvironment: 'staging',
      result: makeClaimResult('t-c1', 'ag-1', 'f-weak', false, 0.4, 'analysis_note', 'ev-weak'),
    });
    const clearWinner = await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-clear',
      task: task2,
      targetEnvironment: 'staging',
      result: makeClaimResult(
        't-c2',
        'ag-2',
        'f-strong',
        true,
        0.95,
        'http_observation',
        'ev-strong',
      ),
    });
    expect(clearWinner.resolvedConflicts).toHaveLength(1);
    expect(clearWinner.resolvedConflicts[0]?.status).toBe('resolved');
    expect(clearWinner.resolvedConflicts[0]?.resolution?.winningFindingId).toBe('f-strong');
    expect(clearWinner.resolvedConflicts[0]?.resolution?.resolvedValue).toBe(true);

    // 4. Fact governance: conflicting claims transition fact to disputed WITHOUT overwriting original value,
    //    and ONLY applyConflictResolution promotes to authoritative; subsequent claims cannot overwrite authoritative!
    await ctxService.createContext({
      orchestrationId: 'orch-fact-gov',
      parentObjective: 'Authoritative fact governance',
    });

    const resA = makeClaimResult('t-c1', 'ag-1', 'f-gov-1', true, 0.8, 'analysis_note', 'ev-gov-1');
    const resB = makeClaimResult(
      't-c2',
      'ag-2',
      'f-gov-2',
      false,
      0.8,
      'analysis_note',
      'ev-gov-2',
    );

    await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-fact-gov',
      task: task1,
      result: resA,
    });
    const afterDispute = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-fact-gov',
      task: task2,
      result: resB,
      unresolvedConflicts: exactTie.unresolvedConflicts,
    });

    const disputedFact = afterDispute.facts['GET /api/payments::requiresAuth'];
    expect(disputedFact?.status).toBe('disputed');
    expect(disputedFact?.value).toBe(true); // Original value preserved, NOT silently overwritten!
    expect(disputedFact?.competingClaims).toHaveLength(2);
    expect(disputedFact?.history.length).toBeGreaterThanOrEqual(1);

    // Controlled context view distinguishes authoritativeFacts vs disputedFacts
    const consumerTask = makeTask({
      id: 't-consumer',
      requiredCapability: 'cap-c',
      dependencies: [
        { taskId: 't-c1', type: 'must_complete' },
        { taskId: 't-c2', type: 'must_complete' },
      ],
    });
    const viewWhileDisputed = await ctxService.buildControlledViewForTask(
      'orch-fact-gov',
      consumerTask,
      [task1, task2, consumerTask],
    );
    expect(viewWhileDisputed?.disputedFacts['GET /api/payments::requiresAuth']?.status).toBe(
      'disputed',
    );
    expect(
      viewWhileDisputed?.authoritativeFacts['GET /api/payments::requiresAuth'],
    ).toBeUndefined();

    // Only conflict resolution promotes to authoritative
    const winningConflict = clearWinner.resolvedConflicts[0];
    expect(winningConflict).toBeDefined();
    const promotedDoc = winningConflict
      ? await ctxService.applyConflictResolution('orch-fact-gov', winningConflict)
      : null;
    const authFact = promotedDoc?.facts['GET /api/payments::requiresAuth'];
    expect(authFact?.status).toBe('authoritative');
    expect(authFact?.value).toBe(true);
    expect(authFact?.history.length).toBeGreaterThanOrEqual(2);

    // Subsequent conflicting task_result CANNOT overwrite an authoritative fact!
    const task3 = makeTask({ id: 't-c3', requiredCapability: 'cap-d' });
    const afterAttemptedOverwrite = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-fact-gov',
      task: task3,
      result: makeClaimResult(
        't-c3',
        'ag-3',
        'f-gov-3',
        false,
        0.99,
        'http_observation',
        'ev-gov-3',
      ),
    });
    expect(afterAttemptedOverwrite.facts['GET /api/payments::requiresAuth']?.status).toBe(
      'authoritative',
    );
    expect(afterAttemptedOverwrite.facts['GET /api/payments::requiresAuth']?.value).toBe(true);

    // Corroboration by a second task agreeing on the same value transitions observed -> verified
    await ctxService.createContext({
      orchestrationId: 'orch-fact-verified',
      parentObjective: 'Corroborated observed -> verified transition',
    });
    const obsDoc = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-fact-verified',
      task: task1,
      result: makeClaimResult('t-c1', 'ag-1', 'f-v1', true, 0.8, 'http_observation', 'ev-v1'),
    });
    expect(obsDoc.facts['GET /api/payments::requiresAuth']?.status).toBe('observed');
    const verifiedDoc = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-fact-verified',
      task: task2,
      result: makeClaimResult('t-c2', 'ag-2', 'f-v2', true, 0.9, 'http_observation', 'ev-v2'),
    });
    expect(verifiedDoc.facts['GET /api/payments::requiresAuth']?.status).toBe('verified');
  });

  it('Extra A: rejects blocking investigation requests on terminal (completed/failed) tasks while allowing them on blocked/running tasks', async () => {
    const planner = new DeterministicPlannerAdapter();
    const taskState = new TaskStateManager(tempDir);
    await taskState.initialize();
    const now = new Date().toISOString();

    const caps: AgentCapability[] = [
      {
        id: 'cap-main',
        name: 'Main',
        category: 'discovery',
        description: 'Main',
        readOnly: true,
        requiresApproval: false,
      },
      {
        id: 'cap-inv',
        name: 'Investigation',
        category: 'diagnostics',
        description: 'Investigation',
        readOnly: true,
        requiresApproval: false,
      },
    ];

    const blockingInvRequest = {
      requestId: 'inv-req-1',
      title: 'Inspect auth cookie',
      question: 'Fetch auth cookie',
      requiredCapability: 'cap-inv',
      priority: 8,
      blocksCurrentTask: true,
      input: { scope: 'cookie' },
    };

    const makeReplanInput = (
      taskStatus: AgentTask['status'],
      resultStatus: AgentTask['status'],
    ) => {
      const t = makeTask({
        id: `t-${taskStatus}`,
        requiredCapability: 'cap-main',
        status: taskStatus,
      });
      const plan = OrchestrationPlanSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: `plan-${taskStatus}`,
        objective: 'Terminal guard test',
        status: 'executing',
        plannerId: planner.id,
        replanCount: 0,
        tasks: [t],
        createdAt: now,
        updatedAt: now,
      });
      const result = AgentResultSchema.parse({
        taskId: t.id,
        agentId: 'agent-main',
        status: resultStatus,
        findings: [],
        evidence: [],
        investigationRequests: [blockingInvRequest],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      });
      return {
        currentPlan: plan,
        currentTasks: [t],
        triggeringTask: t,
        triggeringResult: result,
        availableCapabilities: caps,
      };
    };

    // Completed task -> REJECTED
    await expect(planner.replan(makeReplanInput('completed', 'completed'))).rejects.toThrow(
      ValidationError,
    );

    // Failed task -> REJECTED
    await expect(planner.replan(makeReplanInput('failed', 'failed'))).rejects.toThrow(
      ValidationError,
    );

    // Blocked task -> ACCEPTED and wired
    const blockedReplan = await planner.replan(makeReplanInput('blocked', 'blocked'));
    expect(blockedReplan.tasks).toHaveLength(2);
    expect(blockedReplan.tasks.find((t) => t.id === 't-blocked')?.blockedReasonType).toBe(
      'awaiting_investigation',
    );
    expect(blockedReplan.tasks.find((t) => t.id === 't-blocked')?.dependencies).toHaveLength(1);

    // Running task -> ACCEPTED and wired
    const runningReplan = await planner.replan(makeReplanInput('running', 'blocked'));
    expect(runningReplan.tasks).toHaveLength(2);
    expect(runningReplan.tasks.find((t) => t.id === 't-running')?.dependencies).toHaveLength(1);

    // TaskStateManager.addDependencies also guards terminal tasks at persistence layer
    const tDone = await taskState.createTask({
      id: 'tm-done',
      title: 'Done task',
      description: 'Completed',
      requiredCapability: 'cap-main',
    });
    await taskState.transitionTask(tDone.id, 'running');
    await taskState.transitionTask(tDone.id, 'completed');
    await expect(
      taskState.addDependencies(tDone.id, [{ taskId: 'tm-other', type: 'must_complete' }]),
    ).rejects.toThrow(InvalidStateTransitionError);

    const tFailed = await taskState.createTask({
      id: 'tm-failed',
      title: 'Failed task',
      description: 'Failed',
      requiredCapability: 'cap-main',
    });
    await taskState.transitionTask(tFailed.id, 'running');
    await taskState.transitionTask(tFailed.id, 'failed');
    await expect(
      taskState.addDependencies(tFailed.id, [{ taskId: 'tm-other', type: 'must_complete' }]),
    ).rejects.toThrow(InvalidStateTransitionError);
  });
});
