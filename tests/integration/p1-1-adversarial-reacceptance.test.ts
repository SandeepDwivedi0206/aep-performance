import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, RegistryAgentExecutor, registerP1CollaborationAgents } from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import {
  DeterministicPlannerAdapter,
  MasterSupervisor,
  OrchestrationEventStore,
  TaskStateManager,
  type PlannerAdapter,
} from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import {
  AgentResultSchema,
  OrchestrationPlanSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
} from '@ape/shared';

function makeTimestamps(durationMs = 5) {
  const now = new Date().toISOString();
  return { startedAt: now, completedAt: now, durationMs };
}

function createHarness(
  workspaceRoot: string,
  policyOverrides: ConstructorParameters<typeof PolicyEngine>[0] = {},
  customPlanner?: PlannerAdapter,
) {
  const registry = new AgentRegistry();
  const policy = new PolicyEngine({
    allowedDomains: ['staging.billing.internal'],
    readOnlyByDefault: true,
    ...policyOverrides,
  });
  const memory = new LocalMemoryManager(workspaceRoot);
  const taskState = new TaskStateManager(workspaceRoot);
  const executor = new RegistryAgentExecutor(registry, policy);
  const planner = customPlanner ?? new DeterministicPlannerAdapter();
  const supervisor = new MasterSupervisor({
    workspaceRoot,
    planner,
    agentRegistry: registry,
    agentExecutor: executor,
    taskStateManager: taskState,
    memoryManager: memory,
    policyEngine: policy,
  });
  return { registry, policy, memory, taskState, executor, planner, supervisor };
}

function makeSimpleAgent(
  id: string,
  capId: string,
  overrides: Partial<AgentDefinition> = {},
): AgentDefinition {
  return {
    id,
    name: `Agent ${id}`,
    version: '0.1.0',
    description: `Adversarial test agent ${id}`,
    capabilities: [
      {
        id: capId,
        name: capId,
        category: 'discovery',
        description: capId,
        readOnly: true,
        requiresApproval: false,
        specializationWeight: 6,
      },
    ],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 1,
    defaultTimeoutMs: 10000,
    tags: ['test'],
    deterministicTestAgent: true,
    ...overrides,
  };
}

describe('APE P1.1 Adversarial End-to-End Reacceptance Suite (Scenarios A–J + Terminal/Collision Guards)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p11-adv-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Scenario A: enforces strict evidence isolation across parallel tasks and quarantines colliding evidence IDs end-to-end', async () => {
    const { registry, supervisor } = createHarness(tempDir, {
      delegationLimits: {
        maxDelegationDepth: 3,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 60000,
      },
    });
    const now = new Date().toISOString();
    let observedDownstreamEvidenceIds: string[] = [];

    registry.register(makeSimpleAgent('ag-a', 'cap-a'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-a',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-a-only',
            type: 'http_observation',
            source: 'ag-a',
            summary: 'Authorized upstream A evidence',
            capturedAt: now,
          },
          {
            id: 'ev-shared-collision',
            type: 'http_observation',
            source: 'ag-a',
            summary: 'Original payload from branch A',
            capturedAt: now,
            sha256: 'hash-a',
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: { branch: 'A' },
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('ag-b', 'cap-b'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-b',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-b-unrelated',
            type: 'http_observation',
            source: 'ag-b',
            summary: 'Unrelated branch B evidence that must never leak to downA',
            capturedAt: now,
          },
          {
            id: 'ev-shared-collision',
            type: 'analysis_note',
            source: 'ag-b',
            summary: 'Colliding payload from branch B',
            capturedAt: now,
            sha256: 'hash-b',
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.85,
        output: { branch: 'B' },
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('ag-down', 'cap-down'), async (task, ctx) => {
      observedDownstreamEvidenceIds = (ctx.sharedContext?.evidence ?? []).map((e) => e.id).sort();
      return AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-down',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      });
    });

    const report = await supervisor.runObjective({
      objective: 'Verify strict parallel evidence isolation and collision quarantine',
      taskBlueprints: [
        { key: 'a', title: 'Branch A', requiredCapability: 'cap-a' },
        { key: 'b', title: 'Branch B', requiredCapability: 'cap-b' },
        {
          key: 'downA',
          title: 'Downstream of A only',
          requiredCapability: 'cap-down',
          dependsOnKeys: ['a'],
          // Attempt unauthorized reference to Branch B's evidence!
          input: { authorizedEvidenceIds: ['ev-b-unrelated'] },
        },
      ],
    });

    expect(report.orchestration.status).toBe('completed');
    // Downstream of A MUST NOT see ev-b-unrelated!
    expect(observedDownstreamEvidenceIds).not.toContain('ev-b-unrelated');
    expect(observedDownstreamEvidenceIds).toContain('ev-a-only');

    // Duplicate evidence ID collision MUST be quarantined and recorded in event log!
    expect(report.sharedContext?.quarantinedEvidence).toHaveLength(1);
    expect(report.sharedContext?.quarantinedEvidence[0]?.existingEvidenceId).toBe(
      'ev-shared-collision',
    );
    expect(report.events.some((e) => e.type === 'evidence_collision')).toBe(true);
  });

  it('Scenario B: executes two independent same-capability tasks concurrently across two agents using deterministic barrier and gates downstream dependent task', async () => {
    const { registry, supervisor } = createHarness(tempDir, {
      delegationLimits: {
        maxDelegationDepth: 3,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 60000,
      },
    });

    // Deterministic barrier: neither agent finishes until BOTH have entered execution concurrently!
    let arrivedCount = 0;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const timestamps: Record<string, { start: number; end: number; agentId: string }> = {};

    const makeBarrierHandler = (agentId: string) => async (task: AgentTask) => {
      const start = Date.now();
      arrivedCount += 1;
      if (arrivedCount === 2) {
        releaseBarrier();
      }
      await barrierPromise;
      const end = Date.now();
      timestamps[task.id] = { start, end, agentId };
      return AgentResultSchema.parse({
        taskId: task.id,
        agentId,
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: { executedBy: agentId },
        timestamps: makeTimestamps(Math.max(1, end - start)),
      });
    };

    registry.register(
      makeSimpleAgent('same-cap-1', 'shared-cap', { maxConcurrency: 1 }),
      makeBarrierHandler('same-cap-1'),
    );
    registry.register(
      makeSimpleAgent('same-cap-2', 'shared-cap', { maxConcurrency: 1 }),
      makeBarrierHandler('same-cap-2'),
    );
    registry.register(makeSimpleAgent('dep-agent', 'dep-cap'), async (task) => {
      const start = Date.now();
      const end = Date.now();
      timestamps['dep'] = { start, end, agentId: 'dep-agent' };
      return AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'dep-agent',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.95,
        output: {},
        timestamps: makeTimestamps(),
      });
    });

    const report = await supervisor.runObjective({
      objective: 'Run two same-capability tasks concurrently across two agents',
      taskBlueprints: [
        { key: 'p1', title: 'Parallel 1', requiredCapability: 'shared-cap' },
        { key: 'p2', title: 'Parallel 2', requiredCapability: 'shared-cap' },
        {
          key: 'after',
          title: 'Dependent consumer',
          requiredCapability: 'dep-cap',
          dependsOnKeys: ['p1', 'p2'],
        },
      ],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(arrivedCount).toBe(2);

    const pTasks = report.tasks.filter((t) => t.requiredCapability === 'shared-cap');
    expect(pTasks).toHaveLength(2);
    const assignedAgents = new Set(pTasks.map((t) => t.assignedAgentId));
    expect(assignedAgents).toEqual(new Set(['same-cap-1', 'same-cap-2']));

    // Dependent task started strictly after BOTH parallel tasks finished
    const pTask0 = pTasks[0];
    const pTask1 = pTasks[1];
    const w1 = pTask0 ? timestamps[pTask0.id] : undefined;
    const w2 = pTask1 ? timestamps[pTask1.id] : undefined;
    const wDep = timestamps['dep'];
    expect(w1).toBeDefined();
    expect(w2).toBeDefined();
    expect(wDep).toBeDefined();
    if (w1 && w2 && wDep) {
      expect(wDep.start).toBeGreaterThanOrEqual(Math.max(w1.end, w2.end));
    }

    // All reservations cleanly released
    expect(registry.getAgent('same-cap-1')?.activeTasks).toBe(0);
    expect(registry.getAgent('same-cap-2')?.activeTasks).toBe(0);
  });

  it('Scenario C: queues same-capability contention cleanly when only one maxConcurrency=1 agent is registered (no ValidationError crash)', async () => {
    const { registry, supervisor } = createHarness(tempDir, {
      delegationLimits: {
        maxDelegationDepth: 3,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 60000,
      },
    });

    let activeCount = 0;
    let peakActive = 0;
    let completions = 0;

    registry.register(
      makeSimpleAgent('solo-agent', 'solo-cap', { maxConcurrency: 1 }),
      async (task) => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeCount -= 1;
        completions += 1;
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'solo-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.9,
          output: { seq: completions },
          timestamps: makeTimestamps(25),
        });
      },
    );

    const report = await supervisor.runObjective({
      objective: 'Run two same-capability tasks on a single maxConcurrency=1 agent',
      taskBlueprints: [
        { key: 't1', title: 'Task 1', requiredCapability: 'solo-cap' },
        { key: 't2', title: 'Task 2', requiredCapability: 'solo-cap' },
      ],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(completions).toBe(2);
    expect(peakActive).toBe(1);
    expect(registry.getAgent('solo-agent')?.activeTasks).toBe(0);
    expect(registry.getAgent('solo-agent')?.failedTasksCount).toBe(0);
  });

  it('Scenario D: blocks ping-cap -> pong-cap -> ping-cap ancestor lineage loop even with generous limits, while allowing genuinely distinct input', async () => {
    const { registry, supervisor } = createHarness(tempDir, {
      maxReplanIterations: 5,
      delegationLimits: {
        maxDelegationDepth: 5,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 60000,
      },
    });

    registry.register(makeSimpleAgent('ping-ag', 'ping-cap'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ping-ag',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions:
          task.delegationDepth === 0
            ? [
                {
                  actionId: 'to-pong',
                  title: 'Bounce to pong',
                  requiredCapability: 'pong-cap',
                  rationale: 'Next step',
                  input: {},
                },
              ]
            : [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('pong-ag', 'pong-cap'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'pong-ag',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [
          {
            actionId: 'bounce-back-equivalent',
            title: 'Equivalent bounce back to ping',
            requiredCapability: 'ping-cap',
            rationale: 'Must be rejected by normalized ancestor lineage',
            input: { recommendedByTaskId: task.id },
          },
        ],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    const report = await supervisor.runObjective({
      objective: 'Verify strict ping -> pong -> ping rejection',
      requestedCapabilities: ['ping-cap'],
    });

    expect(report.orchestration.status).toBe('completed');
    const pingTasks = report.tasks.filter((t) => t.requiredCapability === 'ping-cap');
    // Strict non-permissive assertion: ping-cap MUST execute ONCE (never twice!)
    expect(pingTasks).toHaveLength(1);
    expect(report.tasks.map((t) => t.requiredCapability)).toEqual(['ping-cap', 'pong-cap']);
  });

  it('Scenario E: rejects semantically duplicate plans with different generated IDs and rejects cyclic replans via MasterSupervisor', async () => {
    const basePlanner = new DeterministicPlannerAdapter();
    let replanCall = 0;

    const adversarialPlanner: PlannerAdapter = {
      id: 'adversarial-test-planner',
      isDeterministicTestAdapter: true,
      createPlan: (req) => basePlanner.createPlan(req),
      evaluateCompletion: (req) => basePlanner.evaluateCompletion(req),
      async replan(req) {
        replanCall += 1;
        const now = new Date().toISOString();
        if (replanCall === 1) {
          // Return semantically identical plan with DIFFERENT generated task IDs!
          const renamedTasks = req.currentTasks.map((t, idx) => ({
            ...t,
            id: `renamed-dup-task-${idx + 1}`,
          }));
          return OrchestrationPlanSchema.parse({
            ...req.currentPlan,
            replanCount: req.currentPlan.replanCount + 1,
            tasks: renamedTasks,
            updatedAt: now,
          });
        }
        // Return cyclic plan
        const t0 = req.currentTasks[0];
        if (!t0) {
          return req.currentPlan;
        }
        const cycleNode: AgentTask = {
          ...t0,
          id: `${req.currentPlan.id}-cyc-node`,
          status: 'pending',
          delegationDepth: 1,
          dependencies: [{ taskId: t0.id, type: 'must_complete' }],
        };
        return OrchestrationPlanSchema.parse({
          ...req.currentPlan,
          replanCount: req.currentPlan.replanCount + 1,
          tasks: [
            { ...t0, dependencies: [{ taskId: cycleNode.id, type: 'must_complete' }] },
            cycleNode,
          ],
          updatedAt: now,
        });
      },
    };

    const { registry, supervisor } = createHarness(tempDir, {}, adversarialPlanner);

    registry.register(makeSimpleAgent('ag-dup', 'cap-dup'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-dup',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [
          {
            actionId: 'trigger-replan',
            title: 'Trigger replan',
            requiredCapability: 'cap-dup',
            rationale: 'Test duplicate & cyclic guards',
            input: {},
          },
        ],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    // 1. Renamed duplicate plan rejected + plan_revised (accepted: false) emitted
    const dupReport = await supervisor.runObjective({
      objective: 'Test renamed duplicate rejection',
      requestedCapabilities: ['cap-dup'],
    });
    expect(dupReport.plan.replanCount).toBe(0);
    expect(dupReport.plan.notes.some((n) => n.includes('Prevented duplicate/cyclic'))).toBe(true);
    expect(
      dupReport.events.some((e) => e.type === 'plan_revised' && e.details['accepted'] === false),
    ).toBe(true);

    // 2. Cyclic plan rejected + plan_revised (accepted: false) emitted
    const cycReport = await supervisor.runObjective({
      objective: 'Test cyclic replan rejection',
      requestedCapabilities: ['cap-dup'],
    });
    expect(cycReport.plan.replanCount).toBe(0);
    expect(cycReport.plan.notes.some((n) => n.includes('Circular task dependency detected'))).toBe(
      true,
    );
    expect(
      cycReport.events.some((e) => e.type === 'plan_revised' && e.details['accepted'] === false),
    ).toBe(true);
  });

  it('Scenario F: refuses to arbitrarily resolve exact-tie ambiguous conflict when no verification agent is registered', async () => {
    const { registry, supervisor } = createHarness(tempDir);
    const now = new Date().toISOString();

    registry.register(makeSimpleAgent('tie-ag-a', 'tie-cap-a'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'tie-ag-a',
        status: 'completed',
        findings: [
          {
            id: 'f-tie-a',
            category: 'security',
            summary: 'Auth required',
            subject: 'GET /api/admin',
            attribute: 'requiresAuth',
            value: true,
            environment: 'staging',
            evidenceIds: ['ev-tie-a'],
          },
        ],
        evidence: [
          {
            id: 'ev-tie-a',
            type: 'analysis_note',
            source: 'tie-ag-a',
            summary: 'Note A',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('tie-ag-b', 'tie-cap-b'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'tie-ag-b',
        status: 'completed',
        findings: [
          {
            id: 'f-tie-b',
            category: 'security',
            summary: 'Public endpoint',
            subject: 'GET /api/admin',
            attribute: 'requiresAuth',
            value: false,
            environment: 'staging',
            evidenceIds: ['ev-tie-b'],
          },
        ],
        evidence: [
          {
            id: 'ev-tie-b',
            type: 'analysis_note',
            source: 'tie-ag-b',
            summary: 'Note B',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    // Deliberately NO verification agent registered!
    const report = await supervisor.runObjective({
      objective: 'Audit /api/admin without verification agent',
      environment: 'staging',
      parallelCapabilities: [['tie-cap-a', 'tie-cap-b']],
    });

    // Must NOT silently complete or manufacture a winning fact!
    expect(report.orchestration.status).toBe('blocked');
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.status).toBe('verification_required');
    expect(report.conflicts[0]?.resolution).toBeUndefined();
    expect(report.conflicts[0]?.competingCandidates).toHaveLength(2);

    const disputedFact = report.sharedContext?.facts['GET /api/admin::requiresAuth'];
    expect(disputedFact?.status).toBe('disputed');
    expect(disputedFact?.competingClaims).toHaveLength(2);
  });

  it('Scenario G: preserves conflicting fact as disputed during verification_pending and only promotes to authoritative upon conflict resolution', async () => {
    const { registry, supervisor } = createHarness(tempDir);
    const now = new Date().toISOString();

    let factStatusSeenByVerifier: string | undefined;
    let factValueSeenByVerifier: unknown;
    let competingCountSeenByVerifier = 0;

    registry.register(makeSimpleAgent('ag-claim-1', 'claim-cap-1'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-claim-1',
        status: 'completed',
        findings: [
          {
            id: 'f-cl-1',
            category: 'security',
            summary: 'Auth is true',
            subject: 'GET /api/ledger',
            attribute: 'requiresAuth',
            value: true,
            environment: 'staging',
            evidenceIds: ['ev-cl-1'],
          },
        ],
        evidence: [
          {
            id: 'ev-cl-1',
            type: 'analysis_note',
            source: 'ag-claim-1',
            summary: 'Static annotation',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('ag-claim-2', 'claim-cap-2'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-claim-2',
        status: 'completed',
        findings: [
          {
            id: 'f-cl-2',
            category: 'security',
            summary: 'Auth is false',
            subject: 'GET /api/ledger',
            attribute: 'requiresAuth',
            value: false,
            environment: 'staging',
            evidenceIds: ['ev-cl-2'],
          },
        ],
        evidence: [
          {
            id: 'ev-cl-2',
            type: 'analysis_note',
            source: 'ag-claim-2',
            summary: 'Cached note',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    registry.register(makeSimpleAgent('ag-verif', 'finding-verification'), async (task, ctx) => {
      const disputed = ctx.sharedContext?.disputedFacts['GET /api/ledger::requiresAuth'];
      factStatusSeenByVerifier = disputed?.status;
      factValueSeenByVerifier = disputed?.value;
      competingCountSeenByVerifier = disputed?.competingClaims.length ?? 0;

      return AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-verif',
        status: 'completed',
        findings: [
          {
            id: 'f-verified-true',
            category: 'diagnostics',
            summary: 'Live probe confirmed 401 Unauthorized',
            subject: 'GET /api/ledger',
            attribute: 'requiresAuth',
            value: true,
            environment: 'staging',
            evidenceIds: ['ev-live-401'],
          },
        ],
        evidence: [
          {
            id: 'ev-live-401',
            type: 'http_observation',
            source: 'ag-verif',
            summary: 'Direct HTTP 401 response',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.99,
        output: {},
        timestamps: makeTimestamps(),
      });
    });

    const report = await supervisor.runObjective({
      objective: 'Verify disputed fact preservation prior to resolution',
      environment: 'staging',
      // Run sequentially so ag-claim-1 establishes original value true before ag-claim-2 challenges with false
      parallelCapabilities: [['claim-cap-1'], ['claim-cap-2']],
    });

    expect(report.orchestration.status).toBe('completed');
    // While verification was pending, original value (true) was preserved as 'disputed' (NOT overwritten by false!)
    expect(factStatusSeenByVerifier).toBe('disputed');
    expect(factValueSeenByVerifier).toBe(true);
    expect(competingCountSeenByVerifier).toBe(2);

    // After verification completed, conflict resolution promoted fact to 'authoritative' with full history
    const finalFact = report.sharedContext?.facts['GET /api/ledger::requiresAuth'];
    expect(finalFact?.status).toBe('authoritative');
    expect(finalFact?.value).toBe(true);
    expect(finalFact?.competingClaims.length).toBeGreaterThanOrEqual(2);
    expect(finalFact?.history.length).toBeGreaterThanOrEqual(2);
  });

  it('Scenario H & J: proves genuine dynamic delegation via investigationRequests, evidence-aware completion, and non-penalizing telemetry for blocked & approval results', async () => {
    const { registry, supervisor } = createHarness(tempDir, {
      readOnlyByDefault: false,
      approvalRequiredActions: ['mutate_data'],
    });
    const now = new Date().toISOString();

    let initCalls = 0;

    registry.register(makeSimpleAgent('init-delegator', 'api-audit'), async (task, ctx) => {
      initCalls += 1;
      const sessionToken = ctx.sharedContext?.facts['sessionToken']?.value;
      if (!sessionToken) {
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'init-delegator',
          status: 'blocked',
          findings: [],
          evidence: [],
          investigationRequests: [
            {
              requestId: 'inv-session-token',
              title: 'Discover session token',
              question: 'Capture active session token for audit',
              requiredCapability: 'session-disc',
              priority: 9,
              blocksCurrentTask: true,
              input: { target: 'checkout' },
            },
          ],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.7,
          output: {},
          timestamps: makeTimestamps(),
        });
      }

      return AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'init-delegator',
        status: 'completed',
        findings: [
          {
            id: 'f-audit-ok',
            category: 'security',
            summary: `Audited checkout with token ${String(sessionToken)}`,
            subject: 'POST /api/checkout',
            attribute: 'csrfProtected',
            value: true,
            evidenceIds: ['ev-audit-proof'],
          },
        ],
        evidence: [
          {
            id: 'ev-audit-proof',
            type: 'http_observation',
            source: 'init-delegator',
            summary: 'Live CSRF verification proof',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.96,
        output: { usedToken: sessionToken },
        timestamps: makeTimestamps(),
      });
    });

    registry.register(makeSimpleAgent('session-specialist', 'session-disc'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'session-specialist',
        status: 'completed',
        findings: [],
        evidence: [
          {
            id: 'ev-session-cookie',
            type: 'http_observation',
            source: 'session-specialist',
            summary: 'Observed session token cookie',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.92,
        output: { discoveredFacts: { sessionToken: 'tok-live-999' } },
        timestamps: makeTimestamps(),
      }),
    );

    // 1. Genuine dynamic delegation via investigationRequests + evidence-aware completion requirements
    const delegatedReport = await supervisor.runObjective({
      objective: 'Audit checkout CSRF protection with evidence',
      requestedCapabilities: ['api-audit'],
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 2,
        requiredFindingCategories: ['security'],
        optionalFindingCategories: ['optional-perf-notes'],
        requiredFactSubjects: [
          { subject: 'POST /api/checkout', attribute: 'csrfProtected', requireEvidence: true },
        ],
      },
    });

    expect(delegatedReport.orchestration.status).toBe('completed');
    expect(initCalls).toBe(2);
    expect(delegatedReport.tasks).toHaveLength(2);
    expect(
      delegatedReport.tasks.some(
        (t) => t.requiredCapability === 'session-disc' && t.delegationDepth === 1,
      ),
    ).toBe(true);

    // Scenario J (blocked telemetry): init-delegator returned 'blocked' on attempt 1 -> MUST NOT count as failure!
    const initMeta = registry.getAgent('init-delegator');
    expect(initMeta?.completedTasksCount).toBe(1);
    expect(initMeta?.blockedTasksCount).toBe(1);
    expect(initMeta?.failedTasksCount).toBe(0);
    expect(initMeta?.capabilityFailureCounts).toEqual({});

    // 2. Evidence-aware completion blocks when all tasks complete WITHOUT required evidence
    registry.register(makeSimpleAgent('no-ev-ag', 'no-ev-cap'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'no-ev-ag',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    const missingEvReport = await supervisor.runObjective({
      objective: 'Require evidence that agent omits',
      requestedCapabilities: ['no-ev-cap'],
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
      },
    });
    expect(missingEvReport.tasks[0]?.status).toBe('completed');
    expect(missingEvReport.orchestration.status).toBe('blocked');

    // 3. Scenario J (needs_approval telemetry): agent returning needs_approval MUST NOT count as failure!
    registry.register(makeSimpleAgent('approval-ag', 'approval-cap'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'approval-ag',
        status: 'needs_approval',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [
          {
            code: 'NEED_APPROVAL',
            reason: 'Operator sign-off',
            recoverable: true,
            requiresApproval: true,
          },
        ],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    const approvalReport = await supervisor.runObjective({
      objective: 'Test approval-required telemetry',
      requestedCapabilities: ['approval-cap'],
    });
    expect(approvalReport.orchestration.status).toBe('paused_for_approval');
    const approvalMeta = registry.getAgent('approval-ag');
    expect(approvalMeta?.approvalRequiredTasksCount).toBe(1);
    expect(approvalMeta?.failedTasksCount).toBe(0);
    expect(approvalMeta?.capabilityFailureCounts).toEqual({});
  });

  it('Scenario I: recovers multi-task orchestration across a fresh MasterSupervisor instance without repeating completed tasks, restoring environment and emitting task_recovered events', async () => {
    const calls = { t1: 0, t2: 0, t3: 0 };
    let t2EnvBeforeCrash: string | undefined;
    let t2EnvAfterRecovery: string | undefined;
    let t2ResumeCheckpointStep: string | undefined;
    let t3ObservedFacts: Record<string, unknown> = {};
    let t2CompletedAt = 0;
    let t3StartedAt = 0;

    const registerRecoveryAgents = (reg: AgentRegistry, phase: 'before' | 'after') => {
      reg.register(makeSimpleAgent('rec-ag-1', 'rec-cap-1'), async (task) => {
        calls.t1 += 1;
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'rec-ag-1',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.95,
          output: { discoveredFacts: { fromT1: 'val-1' } },
          timestamps: makeTimestamps(),
        });
      });

      reg.register(makeSimpleAgent('rec-ag-2', 'rec-cap-2'), async (task, ctx: AgentContext) => {
        calls.t2 += 1;
        if (phase === 'before') {
          t2EnvBeforeCrash = ctx.environment;
          await ctx.checkpoints.save('cp-halfway', { step: 50 }, 50);
          return AgentResultSchema.parse({
            taskId: task.id,
            agentId: 'rec-ag-2',
            status: 'needs_approval',
            findings: [],
            evidence: [],
            recommendedNextActions: [],
            blockers: [],
            confidence: 0.7,
            output: {},
            timestamps: makeTimestamps(),
          });
        }

        t2EnvAfterRecovery = ctx.environment;
        t2ResumeCheckpointStep = ctx.resumeCheckpoint?.stepName;
        t2CompletedAt = Date.now();
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'rec-ag-2',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.95,
          output: { discoveredFacts: { fromT2: 'val-2' } },
          timestamps: makeTimestamps(),
        });
      });

      reg.register(makeSimpleAgent('rec-ag-3', 'rec-cap-3'), async (task, ctx) => {
        t3StartedAt = Date.now();
        calls.t3 += 1;
        t3ObservedFacts = {
          fromT1: ctx.sharedContext?.facts['fromT1']?.value,
          fromT2: ctx.sharedContext?.facts['fromT2']?.value,
        };
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'rec-ag-3',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.95,
          output: {},
          timestamps: makeTimestamps(),
        });
      });
    };

    // Phase 1: T1 completes, T2 saves checkpoint and pauses, we simulate crash leaving T2 'running'
    const before = createHarness(tempDir);
    registerRecoveryAgents(before.registry, 'before');

    const paused = await before.supervisor.runObjective({
      orchestrationId: 'orch-crash-multi',
      objective: 'Multi-task recovery with environment preservation',
      applicationId: 'billing-portal',
      environment: 'staging',
      taskBlueprints: [
        { key: 't1', title: 'Step 1', requiredCapability: 'rec-cap-1' },
        { key: 't2', title: 'Step 2', requiredCapability: 'rec-cap-2', dependsOnKeys: ['t1'] },
        { key: 't3', title: 'Step 3', requiredCapability: 'rec-cap-3', dependsOnKeys: ['t2'] },
      ],
    });
    expect(paused.orchestration.environment).toBe('staging');
    const t2 = paused.tasks.find((t) => t.requiredCapability === 'rec-cap-2');
    expect(t2).toBeDefined();
    if (!t2) {
      return;
    }
    // Simulate unexpected crash while T2 was running
    await before.taskState.approveTask(t2.id, 'sim-crash');
    await before.taskState.transitionTask(t2.id, 'running', { assignedAgentId: 'rec-ag-2' });

    // Phase 2: Brand-new MasterSupervisor instance after restart
    const after = createHarness(tempDir);
    registerRecoveryAgents(after.registry, 'after');

    const resumed = await after.supervisor.resumeOrchestration('orch-crash-multi');
    expect(resumed.orchestration.status).toBe('completed');
    expect(resumed.orchestration.environment).toBe('staging');

    // Completed T1 NOT repeated; interrupted T2 recovered; T3 ran strictly after T2
    expect(calls).toEqual({ t1: 1, t2: 2, t3: 1 });
    expect(t2EnvBeforeCrash).toBe('staging');
    expect(t2EnvAfterRecovery).toBe('staging');
    expect(t2ResumeCheckpointStep).toBe('cp-halfway');
    expect(t3StartedAt).toBeGreaterThanOrEqual(t2CompletedAt);
    expect(t3ObservedFacts).toEqual({ fromT1: 'val-1', fromT2: 'val-2' });

    // Durable task_recovered event persisted with checkpoint & environment metadata
    const events = await new OrchestrationEventStore(tempDir).list('orch-crash-multi');
    const recoveryEvt = events.find((e) => e.type === 'task_recovered' && e.taskId === t2.id);
    expect(recoveryEvt).toBeDefined();
    expect(recoveryEvt?.details['outcome']).toBe('requeued');
    expect(recoveryEvt?.details['checkpointStepName']).toBe('cp-halfway');
    expect(recoveryEvt?.details['restoredEnvironment']).toBe('staging');
  });

  it('Extra A End-to-End: rejects blocking investigationRequests emitted by completed or failed terminal tasks without mutating them', async () => {
    const { registry, supervisor } = createHarness(tempDir);
    registerP1CollaborationAgents(registry);

    registry.register(makeSimpleAgent('ag-done-blocking', 'cap-done-blocking'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-done-blocking',
        status: 'completed',
        findings: [],
        evidence: [],
        investigationRequests: [
          {
            requestId: 'inv-illegal-on-completed',
            title: 'Illegal blocking request on completed task',
            question: 'Should be rejected',
            requiredCapability: 'workflow-exploration',
            priority: 8,
            blocksCurrentTask: true,
            input: {},
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    const report = await supervisor.runObjective({
      objective: 'Guard terminal completed task from blocking investigation mutation',
      requestedCapabilities: ['cap-done-blocking'],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks).toHaveLength(1);
    expect(report.tasks[0]?.status).toBe('completed');
    expect(report.tasks[0]?.dependencies).toEqual([]);
    expect(report.tasks[0]?.blockedReasonType).toBeUndefined();
    expect(
      report.events.some((e) => e.type === 'plan_revised' && e.details['accepted'] === false),
    ).toBe(true);

    // Failed terminal task returning a blocking investigation request is also rejected cleanly without mutation
    registry.register(makeSimpleAgent('ag-fail-blocking', 'cap-fail-blocking'), async (task) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'ag-fail-blocking',
        status: 'failed',
        findings: [],
        evidence: [],
        investigationRequests: [
          {
            requestId: 'inv-illegal-on-failed',
            title: 'Illegal blocking request on failed task',
            question: 'Should be rejected',
            requiredCapability: 'workflow-exploration',
            priority: 8,
            blocksCurrentTask: true,
            input: {},
          },
        ],
        recommendedNextActions: [],
        blockers: [{ code: 'FATAL', reason: 'Permanent failure', recoverable: false }],
        confidence: 0.2,
        output: {},
        timestamps: makeTimestamps(),
      }),
    );

    const failReport = await supervisor.runObjective({
      objective: 'Guard terminal failed task from blocking investigation mutation',
      requestedCapabilities: ['cap-fail-blocking'],
    });

    expect(failReport.orchestration.status).toBe('failed');
    expect(failReport.tasks).toHaveLength(1);
    expect(failReport.tasks[0]?.status).toBe('failed');
    expect(failReport.tasks[0]?.dependencies).toEqual([]);
    expect(
      failReport.events.some((e) => e.type === 'plan_revised' && e.details['accepted'] === false),
    ).toBe(true);
  });
});
