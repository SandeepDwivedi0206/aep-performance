import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
  registerP1CollaborationAgents,
} from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import {
  DeterministicPlannerAdapter,
  MasterSupervisor,
  OrchestrationEventStore,
  TaskStateManager,
} from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import { AgentResultSchema, ValidationError, type AgentContext, type AgentTask } from '@ape/shared';

function makeTimestamps(durationMs = 5) {
  const now = new Date().toISOString();
  return { startedAt: now, completedAt: now, durationMs };
}

function createTestHarness(
  workspaceRoot: string,
  policyOverrides: ConstructorParameters<typeof PolicyEngine>[0] = {},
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
  const planner = new DeterministicPlannerAdapter();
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

describe('P1 Integration: Dynamic Master Orchestrator, Collaboration, Conflict Resolution, Governance & Recovery', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p1-orch-'));
  });

  afterEach(async () => {
    await removeDirWithRetry(tempDir);
  });

  it('decomposes objectives into parallel waves and executes independent tasks concurrently', async () => {
    const { registry, supervisor } = createTestHarness(tempDir, {
      delegationLimits: {
        maxDelegationDepth: 3,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 3,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 300000,
      },
    });

    const executionWindows: Record<string, { start: number; end: number }> = {};
    let activeConcurrent = 0;
    let maxObservedConcurrent = 0;
    let arrivedAtBarrier = 0;
    let releaseBarrier!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    for (const capId of ['surface-scan-a', 'surface-scan-b']) {
      registry.register(
        {
          id: `agent-${capId}`,
          name: `Parallel Agent ${capId}`,
          version: '0.1.0',
          description: 'Parallel discovery agent',
          capabilities: [
            {
              id: capId,
              name: capId,
              category: 'discovery',
              description: 'Concurrent discovery capability',
              readOnly: true,
              requiresApproval: false,
            },
          ],
          readOnlyByDefault: true,
          requiresApproval: false,
          maxConcurrency: 2,
          defaultTimeoutMs: 10000,
          tags: ['discovery'],
          deterministicTestAgent: true,
        },
        async (task) => {
          const start = performance.now();
          const startedAt = new Date().toISOString();
          activeConcurrent += 1;
          maxObservedConcurrent = Math.max(maxObservedConcurrent, activeConcurrent);
          arrivedAtBarrier += 1;
          if (arrivedAtBarrier === 2) {
            releaseBarrier();
          }

          // Deterministic rendezvous barrier: releases immediately when both parallel tasks
          // are concurrently active; bounded safety timeout ensures a broken sequential
          // scheduler fails the overlap & maxObservedConcurrent assertions cleanly.
          let safetyTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            bothArrived,
            new Promise<void>((resolve) => {
              safetyTimer = setTimeout(resolve, 4000);
            }),
          ]);
          if (safetyTimer !== undefined) {
            clearTimeout(safetyTimer);
          }
          // Yield a single event-loop turn so monotonic end timestamps strictly exceed both starts
          await new Promise<void>((resolve) => setImmediate(resolve));

          const end = performance.now();
          activeConcurrent -= 1;
          executionWindows[task.requiredCapability] = { start, end };
          return AgentResultSchema.parse({
            taskId: task.id,
            agentId: `agent-${capId}`,
            status: 'completed',
            findings: [],
            evidence: [],
            output: { discoveredFacts: { [capId]: 'ready' } },
            recommendedNextActions: [],
            blockers: [],
            confidence: 0.95,
            timestamps: {
              startedAt,
              completedAt: new Date().toISOString(),
              durationMs: Math.max(0, Math.round(end - start)),
            },
          });
        },
      );
    }

    registry.register(
      {
        id: 'agent-correlator',
        name: 'Downstream Correlator',
        version: '0.1.0',
        description: 'Consumes parallel discovery waves',
        capabilities: [
          {
            id: 'wave-correlation',
            name: 'Wave Correlation',
            category: 'correlation',
            description: 'Correlates discovery waves',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['correlation'],
        deterministicTestAgent: true,
      },
      async (task, context) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'agent-correlator',
          status: 'completed',
          findings: [],
          evidence: [],
          output: {
            sawBothFacts:
              Boolean(context.sharedContext?.facts['surface-scan-a']) &&
              Boolean(context.sharedContext?.facts['surface-scan-b']),
          },
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.95,
          timestamps: makeTimestamps(),
        }),
    );

    const report = await supervisor.runObjective({
      objective: 'Run parallel discovery wave followed by correlation',
      applicationId: 'billing-app',
      parallelCapabilities: [['surface-scan-a', 'surface-scan-b'], ['wave-correlation']],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks).toHaveLength(3);
    expect(maxObservedConcurrent).toBe(2);

    const winA = executionWindows['surface-scan-a'];
    const winB = executionWindows['surface-scan-b'];
    expect(winA).toBeDefined();
    expect(winB).toBeDefined();
    if (winA && winB) {
      expect(winA.start).toBeLessThan(winB.end);
      expect(winB.start).toBeLessThan(winA.end);
    }

    const correlatorResult = Object.values(report.resultsByTaskId).find(
      (r) => r.agentId === 'agent-correlator',
    );
    expect(correlatorResult?.output['sawBothFacts']).toBe(true);
  });

  it('guarantees downstream correlator observes all upstream facts across 4 concurrently completing producers', async () => {
    const { registry, supervisor } = createTestHarness(tempDir, {
      delegationLimits: {
        maxDelegationDepth: 3,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 5,
        maxOrchestrationDurationMs: 300000,
      },
    });

    const producers = ['prod-1', 'prod-2', 'prod-3', 'prod-4'] as const;
    for (const capId of producers) {
      registry.register(
        {
          id: `agent-${capId}`,
          name: `Producer ${capId}`,
          version: '0.1.0',
          description: 'Concurrent fact producer',
          capabilities: [
            {
              id: capId,
              name: capId,
              category: 'discovery',
              description: 'Produces a shared context fact',
              readOnly: true,
              requiresApproval: false,
            },
          ],
          readOnlyByDefault: true,
          requiresApproval: false,
          maxConcurrency: 1,
          defaultTimeoutMs: 10000,
          tags: ['discovery'],
          deterministicTestAgent: true,
        },
        async (task) =>
          AgentResultSchema.parse({
            taskId: task.id,
            agentId: `agent-${capId}`,
            status: 'completed',
            findings: [],
            evidence: [],
            output: { discoveredFacts: { [capId]: `value-${capId}` } },
            recommendedNextActions: [],
            blockers: [],
            confidence: 0.95,
            timestamps: makeTimestamps(2),
          }),
      );
    }

    registry.register(
      {
        id: 'agent-fan-in-correlator',
        name: 'Fan-In Correlator',
        version: '0.1.0',
        description: 'Reads all 4 upstream facts',
        capabilities: [
          {
            id: 'fan-in-correlation',
            name: 'Fan-In Correlation',
            category: 'correlation',
            description: 'Verifies all upstream facts are visible',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['correlation'],
        deterministicTestAgent: true,
      },
      async (task, context) => {
        const seen = producers.filter(
          (p) => context.sharedContext?.facts[p]?.value === `value-${p}`,
        );
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'agent-fan-in-correlator',
          status: 'completed',
          findings: [],
          evidence: [],
          output: { seenCount: seen.length, sawAllFacts: seen.length === producers.length },
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.99,
          timestamps: makeTimestamps(2),
        });
      },
    );

    const report = await supervisor.runObjective({
      objective: 'Fan-out 4 parallel producers and verify fan-in fact visibility',
      applicationId: 'billing-app',
      parallelCapabilities: [[...producers], ['fan-in-correlation']],
    });

    expect(report.orchestration.status).toBe('completed');
    const fanIn = Object.values(report.resultsByTaskId).find(
      (r) => r.agentId === 'agent-fan-in-correlator',
    );
    expect(fanIn?.output['sawAllFacts']).toBe(true);
    expect(fanIn?.output['seenCount']).toBe(4);
  });

  it('collaboratively resolves missing accountId blocker by spawning exploration agent, enriching context, and re-dispatching blocked task', async () => {
    const { registry, supervisor } = createTestHarness(tempDir);
    registerP1CollaborationAgents(registry);

    let apiAgentInvocations = 0;

    registry.register(
      {
        id: 'api-intelligence-test-agent',
        name: 'API Intelligence Test Agent',
        version: '0.1.0',
        description: 'Requires accountId from shared context or requests workflow-exploration',
        capabilities: [
          {
            id: 'api-discovery',
            name: 'API Discovery',
            category: 'discovery',
            description: 'Discovers account-scoped endpoints',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async (task: AgentTask, context: AgentContext) => {
        apiAgentInvocations += 1;
        const knownAccountId = context.sharedContext?.facts['accountId']?.value;

        if (!knownAccountId) {
          return AgentResultSchema.parse({
            taskId: task.id,
            agentId: 'api-intelligence-test-agent',
            status: 'blocked',
            findings: [],
            evidence: [],
            missingInformation: [
              {
                key: 'accountId',
                description: 'Active tenant accountId from authenticated session state',
                suggestedCapability: 'workflow-exploration',
              },
            ],
            blockers: [
              {
                code: 'MISSING_ACCOUNT_ID',
                reason: 'Cannot inspect account ledger without resolved accountId',
                recoverable: true,
                requiredCapability: 'workflow-exploration',
                missingKeys: ['accountId'],
                investigationInput: { missingKeys: ['accountId'] },
              },
            ],
            recommendedNextActions: [],
            confidence: 0.6,
            output: {},
            timestamps: makeTimestamps(6),
          });
        }

        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'api-intelligence-test-agent',
          status: 'completed',
          findings: [
            {
              id: 'ledger-endpoint-mapped',
              category: 'endpoint',
              severity: 'info',
              summary: `Mapped /v1/accounts/{accountId}/ledger with accountId=${String(knownAccountId)}`,
              subject: '/v1/accounts/{accountId}/ledger',
              attribute: 'parameterResolved',
              value: knownAccountId,
            },
          ],
          evidence: [],
          output: { usedAccountId: knownAccountId },
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.96,
          timestamps: makeTimestamps(8),
        });
      },
    );

    const report = await supervisor.runObjective({
      objective: 'Inspect account ledger APIs',
      applicationId: 'billing-portal',
      requestedCapabilities: ['api-discovery'],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(apiAgentInvocations).toBe(2);
    expect(report.tasks).toHaveLength(2);
    expect(report.tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(report.sharedContext?.facts['accountId']?.value).toBe('resolved-accountId-value');

    const eventTypes = report.events.map((e) => e.type);
    expect(eventTypes).toContain('blocker_detected');
    expect(eventTypes).toContain('plan_revised');
    expect(eventTypes).toContain('task_unblocked');
    expect(eventTypes).toContain('objective_completed');
  });

  it('detects contradictory endpoint auth findings, dynamically dispatches verification agent, preserves both claims, and records resolution', async () => {
    const { registry, supervisor } = createTestHarness(tempDir);
    registerP1CollaborationAgents(registry);
    const now = new Date().toISOString();

    registry.register(
      {
        id: 'spec-scanner-agent',
        name: 'Spec Scanner Agent',
        version: '0.1.0',
        description: 'Reports endpoint requires authentication',
        capabilities: [
          {
            id: 'spec-auth-check',
            name: 'Spec Auth Check',
            category: 'discovery',
            description: 'Static spec auth check',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async (task) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'spec-scanner-agent',
          status: 'completed',
          findings: [
            {
              id: 'finding-spec-auth-true',
              category: 'security',
              severity: 'medium',
              summary: 'Security scheme bearerAuth declared on route /api/status',
              subject: 'GET /api/status',
              attribute: 'requiresAuth',
              value: true,
              environment: 'staging',
            },
          ],
          evidence: [
            {
              id: 'ev-spec',
              type: 'analysis_note',
              source: 'spec-scanner-agent',
              summary: 'Route metadata note',
              capturedAt: now,
            },
          ],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.79,
          output: {},
          timestamps: makeTimestamps(5),
        }),
    );

    registry.register(
      {
        id: 'probe-scanner-agent',
        name: 'Probe Scanner Agent',
        version: '0.1.0',
        description: 'Reports endpoint is publicly accessible',
        capabilities: [
          {
            id: 'probe-auth-check',
            name: 'Probe Auth Check',
            category: 'discovery',
            description: 'Anonymous endpoint check',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async (task) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'probe-scanner-agent',
          status: 'completed',
          findings: [
            {
              id: 'finding-probe-auth-false',
              category: 'security',
              severity: 'high',
              summary: '/api/status unauthenticated check returned 200',
              subject: 'GET /api/status',
              attribute: 'requiresAuth',
              value: false,
              environment: 'staging',
            },
          ],
          evidence: [
            {
              id: 'ev-probe',
              type: 'analysis_note',
              source: 'probe-scanner-agent',
              summary: 'Cached observation',
              capturedAt: now,
            },
          ],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.8,
          output: {},
          timestamps: makeTimestamps(5),
        }),
    );

    const report = await supervisor.runObjective({
      objective: 'Audit /api/status authentication posture',
      applicationId: 'billing-portal',
      environment: 'staging',
      parallelCapabilities: [['spec-auth-check', 'probe-auth-check']],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks).toHaveLength(3);
    expect(report.tasks.some((t) => t.requiredCapability === 'finding-verification')).toBe(true);

    expect(report.conflicts).toHaveLength(1);
    const conflict = report.conflicts[0];
    expect(conflict).toBeDefined();
    expect(conflict?.status).toBe('resolved');
    expect(conflict?.resolution?.method).toBe('verification_task');
    expect(conflict?.competingCandidates.length).toBeGreaterThanOrEqual(3);
    expect(
      conflict?.competingCandidates.some((c) => c.finding.id === 'finding-spec-auth-true'),
    ).toBe(true);
    expect(
      conflict?.competingCandidates.some((c) => c.finding.id === 'finding-probe-auth-false'),
    ).toBe(true);

    const eventTypes = report.events.map((e) => e.type);
    expect(eventTypes).toContain('conflict_detected');
    expect(eventTypes).toContain('conflict_resolved');
  });

  it('retries transient failures by reassigning to another capable agent and does NOT retry permanently invalid tasks', async () => {
    const { registry, supervisor } = createTestHarness(tempDir, {
      maxTaskAttempts: 3,
    });

    let flakyCalls = 0;
    let backupCalls = 0;

    registry.register(
      {
        id: 'primary-flaky-agent',
        name: 'Primary Flaky Agent',
        version: '0.1.0',
        description: 'Higher weight agent that fails transiently',
        capabilities: [
          {
            id: 'resilient-cap',
            name: 'Resilient Capability',
            category: 'discovery',
            description: 'Discovery',
            readOnly: true,
            requiresApproval: false,
            specializationWeight: 9,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async () => {
        flakyCalls += 1;
        throw new Error('Transient upstream socket reset');
      },
    );

    registry.register(
      {
        id: 'secondary-reliable-agent',
        name: 'Secondary Reliable Agent',
        version: '0.1.0',
        description: 'Backup capable agent',
        capabilities: [
          {
            id: 'resilient-cap',
            name: 'Resilient Capability',
            category: 'discovery',
            description: 'Discovery',
            readOnly: true,
            requiresApproval: false,
            specializationWeight: 5,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async (task) => {
        backupCalls += 1;
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'secondary-reliable-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.93,
          output: {},
          timestamps: makeTimestamps(6),
        });
      },
    );

    const retryReport = await supervisor.runObjective({
      objective: 'Test retry and reassignment',
      requestedCapabilities: ['resilient-cap'],
    });

    expect(retryReport.orchestration.status).toBe('completed');
    expect(flakyCalls).toBe(1);
    expect(backupCalls).toBe(1);
    expect(retryReport.tasks[0]?.assignedAgentId).toBe('secondary-reliable-agent');
    expect(retryReport.tasks[0]?.failedAgentIds).toContain('primary-flaky-agent');
    expect(retryReport.events.some((e) => e.type === 'retry_initiated')).toBe(true);

    // Permanently invalid task (ValidationError) must NOT be retried even when maxTaskAttempts=3
    let invalidCalls = 0;
    registry.register(
      {
        id: 'invalid-payload-agent',
        name: 'Invalid Payload Agent',
        version: '0.1.0',
        description: 'Throws permanent ValidationError',
        capabilities: [
          {
            id: 'invalid-cap',
            name: 'Invalid Capability',
            category: 'diagnostics',
            description: 'Invalid',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['diagnostics'],
        deterministicTestAgent: true,
      },
      async () => {
        invalidCalls += 1;
        throw new ValidationError('Permanent schema contract mismatch');
      },
    );

    const invalidReport = await supervisor.runObjective({
      objective: 'Test non-retry of permanently invalid task',
      requestedCapabilities: ['invalid-cap'],
    });

    expect(invalidReport.orchestration.status).toBe('failed');
    expect(invalidCalls).toBe(1);
    expect(invalidReport.tasks[0]?.attempts).toBe(1);
  });

  it('enforces maxDelegationDepth, maxReplanIterations, maxOrchestrationDurationMs, and prevents infinite A <-> B delegation loops', async () => {
    const { registry, supervisor } = createTestHarness(tempDir, {
      maxReplanIterations: 2,
      delegationLimits: {
        maxDelegationDepth: 2,
        maxTasksPerPlan: 25,
        maxConcurrentTasks: 4,
        maxReplanIterations: 2,
        maxOrchestrationDurationMs: 300000,
      },
    });

    registry.register(
      {
        id: 'ping-agent',
        name: 'Ping Agent',
        version: '0.1.0',
        description: 'Recommends pong-cap',
        capabilities: [
          {
            id: 'ping-cap',
            name: 'Ping Cap',
            category: 'discovery',
            description: 'Ping',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['ping'],
        deterministicTestAgent: true,
      },
      async (task) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'ping-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [
            {
              actionId: 'bounce-to-pong',
              title: 'Run Pong Step',
              rationale: 'Try to bounce to pong',
              requiredCapability: 'pong-cap',
              priority: 6,
            },
          ],
          blockers: [],
          confidence: 0.9,
          output: {},
          timestamps: makeTimestamps(4),
        }),
    );

    registry.register(
      {
        id: 'pong-agent',
        name: 'Pong Agent',
        version: '0.1.0',
        description: 'Recommends ping-cap back (cycle attempt) and deep-cap',
        capabilities: [
          {
            id: 'pong-cap',
            name: 'Pong Cap',
            category: 'analysis',
            description: 'Pong',
            readOnly: true,
            requiresApproval: false,
          },
          {
            id: 'deep-cap',
            name: 'Deep Cap',
            category: 'diagnostics',
            description: 'Deep step',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['pong'],
        deterministicTestAgent: true,
      },
      async (task) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'pong-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [
            {
              actionId: 'cycle-to-ping',
              title: 'Run Ping Step',
              rationale: 'Cycle attempt back to ancestor capability/title',
              requiredCapability: 'ping-cap',
              priority: 6,
            },
            {
              actionId: 'go-deeper',
              title: `Deep Followup from ${task.id}`,
              rationale: 'Attempt deeper chain beyond maxDelegationDepth',
              requiredCapability: 'deep-cap',
              priority: 6,
            },
          ],
          blockers: [],
          confidence: 0.9,
          output: {},
          timestamps: makeTimestamps(4),
        }),
    );

    const report = await supervisor.runObjective({
      objective: 'Run Ping Step',
      requestedCapabilities: ['ping-cap'],
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.plan.replanCount).toBeLessThanOrEqual(2);
    expect(Math.max(...report.tasks.map((t) => t.delegationDepth))).toBeLessThanOrEqual(2);
    expect(
      report.tasks.filter((t) => t.requiredCapability === 'ping-cap').length,
    ).toBeLessThanOrEqual(2);

    // Verify maxOrchestrationDurationMs halts slow orchestrations cleanly
    const { registry: slowReg, supervisor: slowSup } = createTestHarness(tempDir, {
      maxOrchestrationDurationMs: 40,
    });
    slowReg.register(
      {
        id: 'slow-step-agent',
        name: 'Slow Step Agent',
        version: '0.1.0',
        description: 'Takes 65ms per step',
        capabilities: [
          {
            id: 'slow-step',
            name: 'Slow Step',
            category: 'discovery',
            description: 'Slow',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 5000,
        tags: ['slow'],
        deterministicTestAgent: true,
      },
      async (task) => {
        await new Promise((r) => setTimeout(r, 65));
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'slow-step-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.9,
          output: {},
          timestamps: makeTimestamps(65),
        });
      },
    );

    const timedOutReport = await slowSup.runObjective({
      objective: 'Exceed max orchestration duration',
      taskBlueprints: [
        { key: 's1', title: 'Step 1', description: 'Slow 1', requiredCapability: 'slow-step' },
        {
          key: 's2',
          title: 'Step 2',
          description: 'Slow 2',
          requiredCapability: 'slow-step',
          dependsOnKeys: ['s1'],
        },
      ],
    });
    expect(timedOutReport.orchestration.status).toBe('failed');
    expect(timedOutReport.orchestration.completionSummary).toContain('duration');
  });

  it('pauses safely on approval-required actions and resumes to completion once approved', async () => {
    const { registry, supervisor } = createTestHarness(tempDir, {
      readOnlyByDefault: false,
      approvalRequiredActions: ['mutate_data'],
    });

    registry.register(
      {
        id: 'controlled-mutation-agent',
        name: 'Controlled Mutation Agent',
        version: '0.1.0',
        description: 'Requires explicit human approval before executing',
        capabilities: [
          {
            id: 'seed-test-fixture',
            name: 'Seed Test Fixture',
            category: 'execution',
            description: 'Seeds fixture data after approval',
            readOnly: false,
            requiresApproval: true,
          },
        ],
        readOnlyByDefault: false,
        requiresApproval: true,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['execution'],
        deterministicTestAgent: true,
      },
      async (task) =>
        AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'controlled-mutation-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.95,
          output: { approvedBy: task.approvedBy },
          timestamps: makeTimestamps(5),
        }),
    );

    const pausedReport = await supervisor.runObjective({
      objective: 'Seed isolated staging fixture',
      taskBlueprints: [
        {
          key: 'seed',
          title: 'Seed staging fixture',
          description: 'Controlled write requiring approval',
          requiredCapability: 'seed-test-fixture',
          actionType: 'mutate_data',
          readOnly: false,
          requiresApproval: true,
        },
      ],
    });

    expect(pausedReport.orchestration.status).toBe('paused_for_approval');
    expect(pausedReport.orchestration.pendingApprovalTaskIds).toHaveLength(1);
    expect(pausedReport.tasks[0]?.status).toBe('needs_approval');
    expect(pausedReport.events.some((e) => e.type === 'approval_requested')).toBe(true);
    expect(pausedReport.events.some((e) => e.type === 'objective_paused')).toBe(true);

    const resumedReport = await supervisor.resumeOrchestration(pausedReport.orchestration.id, {
      approveTaskIds: pausedReport.orchestration.pendingApprovalTaskIds,
      approvedBy: 'principal-architect',
    });

    expect(resumedReport.orchestration.status).toBe('completed');
    expect(resumedReport.tasks[0]?.status).toBe('completed');
    expect(resumedReport.tasks[0]?.approvedBy).toBe('principal-architect');
    expect(resumedReport.events.some((e) => e.type === 'approval_received')).toBe(true);
    expect(resumedReport.events.some((e) => e.type === 'objective_completed')).toBe(true);
  });

  it('recovers interrupted orchestration from checkpoint, propagates dependency failures, and propagates cancellation', async () => {
    const { registry, taskState } = createTestHarness(tempDir);
    registerDeterministicBootstrapAgents(registry);

    const { supervisor: crashSimSupervisor, registry: crashRegistry } = createTestHarness(tempDir);
    let simulatedCrashTriggered = false;

    crashRegistry.register(
      {
        id: 'checkpointing-agent',
        name: 'Checkpointing Agent',
        version: '0.1.0',
        description: 'Saves checkpoint before simulated process interruption',
        capabilities: [
          {
            id: 'recoverable-step',
            name: 'Recoverable Step',
            category: 'discovery',
            description: 'Saves checkpoint',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        deterministicTestAgent: true,
      },
      async (task, context) => {
        if (!simulatedCrashTriggered) {
          simulatedCrashTriggered = true;
          await context.checkpoints.save('halfway-scan', { scannedRoutes: 12 }, 50);
          return AgentResultSchema.parse({
            taskId: task.id,
            agentId: 'checkpointing-agent',
            status: 'needs_approval',
            findings: [],
            evidence: [],
            recommendedNextActions: [],
            blockers: [],
            confidence: 0.7,
            output: {},
            timestamps: makeTimestamps(5),
          });
        }

        expect(context.resumeCheckpoint?.stepName).toBe('halfway-scan');
        return AgentResultSchema.parse({
          taskId: task.id,
          agentId: 'checkpointing-agent',
          status: 'completed',
          findings: [],
          evidence: [],
          recommendedNextActions: [],
          blockers: [],
          confidence: 0.96,
          output: {},
          timestamps: makeTimestamps(5),
        });
      },
    );

    const midRun = await crashSimSupervisor.runObjective({
      orchestrationId: 'orch-resume-cp',
      objective: 'Checkpoint recovery test',
      requestedCapabilities: ['recoverable-step'],
    });
    const strandedTask = midRun.tasks[0];
    expect(strandedTask).toBeDefined();
    const strandedTaskId = strandedTask?.id ?? '';
    await taskState.approveTask(strandedTaskId, 'recovery-operator');
    await taskState.transitionTask(strandedTaskId, 'running', {
      assignedAgentId: 'checkpointing-agent',
    });

    const recovered = await crashSimSupervisor.resumeOrchestration('orch-resume-cp');
    expect(recovered.orchestration.status).toBe('completed');
    expect(recovered.tasks[0]?.status).toBe('completed');

    // Dependency failure propagation
    crashRegistry.register(
      {
        id: 'hard-fail-agent',
        name: 'Hard Fail Agent',
        version: '0.1.0',
        description: 'Fails permanently',
        capabilities: [
          {
            id: 'upstream-fail-cap',
            name: 'Upstream Fail Cap',
            category: 'discovery',
            description: 'Fails',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['fail'],
        deterministicTestAgent: true,
      },
      async () => {
        throw new ValidationError('Upstream permanent failure');
      },
    );

    const depFailReport = await crashSimSupervisor.runObjective({
      objective: 'Verify dependency failure propagation',
      taskBlueprints: [
        {
          key: 'upstream',
          title: 'Failing Upstream',
          description: 'Will fail',
          requiredCapability: 'upstream-fail-cap',
        },
        {
          key: 'downstream',
          title: 'Dependent Downstream',
          description: 'Depends on upstream',
          requiredCapability: 'recoverable-step',
          dependsOnKeys: ['upstream'],
        },
      ],
    });

    expect(depFailReport.orchestration.status).toBe('failed');
    expect(depFailReport.tasks.find((t) => t.title === 'Failing Upstream')?.status).toBe('failed');
    expect(depFailReport.tasks.find((t) => t.title === 'Dependent Downstream')?.status).toBe(
      'blocked',
    );

    // Cancellation propagation on paused orchestration
    const cancelTarget = await crashSimSupervisor.runObjective({
      orchestrationId: 'orch-to-cancel',
      objective: 'Cancel pending chain',
      taskBlueprints: [
        {
          key: 'approval-gate',
          title: 'Gate Task',
          description: 'Requires approval',
          requiredCapability: 'recoverable-step',
          requiresApproval: true,
        },
        {
          key: 'after-gate',
          title: 'Downstream After Gate',
          description: 'Should be cancelled too',
          requiredCapability: 'recoverable-step',
          dependsOnKeys: ['approval-gate'],
        },
      ],
    });
    expect(cancelTarget.orchestration.status).toBe('paused_for_approval');

    const cancelledRecord = await crashSimSupervisor.cancelOrchestration(
      'orch-to-cancel',
      'Operator aborted run',
    );
    expect(cancelledRecord.status).toBe('cancelled');
    const cancelledTasks = await taskState.listTasks({ orchestrationId: 'orch-to-cancel' });
    expect(cancelledTasks.every((t) => t.status === 'cancelled')).toBe(true);

    const events = await new OrchestrationEventStore(tempDir).list('orch-to-cancel');
    expect(events.some((e) => e.type === 'objective_cancelled')).toBe(true);
  });

  it('propagates upstream failure across a multi-hop diamond DAG without oscillating until timeout (P12.7-F01)', async () => {
    const startedMs = Date.now();
    const { supervisor: diamondSupervisor, registry: diamondRegistry } = createTestHarness(
      tempDir,
      {
        maxOrchestrationDurationMs: 15000,
      },
    );
    diamondRegistry.register(
      {
        id: 'diamond-ok-agent',
        name: 'Diamond OK Agent',
        version: '1.0.0',
        description: 'Succeeds quickly',
        capabilities: [
          {
            id: 'diamond-ok',
            name: 'Diamond OK',
            category: 'discovery',
            description: 'Succeeds',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 2,
        defaultTimeoutMs: 5000,
        tags: ['diamond'],
        deterministicTestAgent: true,
      },
      async (task) => ({
        schemaVersion: '1.0.0',
        taskId: task.id,
        agentId: 'diamond-ok-agent',
        status: 'completed',
        summary: `Completed ${task.title}`,
        output: { ok: true },
        findings: [],
        evidence: [],
        blockers: [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions: [],
        memoryRecordIds: [],
        confidence: 1,
        timestamps: {
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 1,
        },
      }),
    );

    diamondRegistry.register(
      {
        id: 'diamond-fail-agent',
        name: 'Diamond Fail Agent',
        version: '1.0.0',
        description: 'Fails deterministically',
        capabilities: [
          {
            id: 'diamond-fail',
            name: 'Diamond Fail',
            category: 'discovery',
            description: 'Fails',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 5000,
        tags: ['diamond'],
        deterministicTestAgent: true,
      },
      async () => {
        throw new ValidationError('Branch A1 deterministic failure');
      },
    );

    // Multi-hop diamond DAG:
    //   root -> a1 (fails) -> a2 (blocked) -> merge (depends on a2 AND b2)
    //   root -> b1 (ok)    -> b2 (ok)      -> merge
    // With maxConcurrentTasks=1, while b1/b2 are still pending and a2 is blocked,
    // merge must NOT oscillate between blocked and pending.
    const report = await diamondSupervisor.runObjective({
      orchestrationId: 'orch-diamond-f01',
      objective: 'Verify diamond DAG failure propagation settles immediately without oscillation',
      taskBlueprints: [
        {
          key: 'root',
          title: 'Root Task',
          description: 'Starts the diamond',
          requiredCapability: 'diamond-ok',
        },
        {
          key: 'a1',
          title: 'Branch A1 Fail',
          description: 'Fails permanently',
          requiredCapability: 'diamond-fail',
          dependsOnKeys: ['root'],
        },
        {
          key: 'a2',
          title: 'Branch A2 Blocked',
          description: 'Blocked by A1 failure',
          requiredCapability: 'diamond-ok',
          dependsOnKeys: ['a1'],
        },
        {
          key: 'b1',
          title: 'Branch B1 OK',
          description: 'Sibling branch step 1',
          requiredCapability: 'diamond-ok',
          dependsOnKeys: ['root'],
        },
        {
          key: 'b2',
          title: 'Branch B2 OK',
          description: 'Sibling branch step 2',
          requiredCapability: 'diamond-ok',
          dependsOnKeys: ['b1'],
        },
        {
          key: 'merge',
          title: 'Diamond Merge',
          description: 'Depends on blocked A2 and healthy B2',
          requiredCapability: 'diamond-ok',
          dependsOnKeys: ['a2', 'b2'],
        },
      ],
    });

    const elapsedMs = Date.now() - startedMs;
    expect(elapsedMs).toBeLessThan(12000);
    expect(report.orchestration.status).toBe('failed');
    expect(report.tasks.find((t) => t.title === 'Branch A1 Fail')?.status).toBe('failed');
    expect(report.tasks.find((t) => t.title === 'Branch A2 Blocked')?.status).toBe('blocked');
    expect(report.tasks.find((t) => t.title === 'Branch B2 OK')?.status).toBe('completed');
    expect(report.tasks.find((t) => t.title === 'Diamond Merge')?.status).toBe('blocked');
    const diamondEvents = await new OrchestrationEventStore(tempDir).list('orch-diamond-f01');
    expect(diamondEvents.length).toBeLessThan(40);
  });
});
