import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry } from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import {
  ConflictResolutionService,
  OrchestrationEventStore,
  SharedContextService,
} from '@ape/orchestrator';
import {
  AgentResultSchema,
  AgentTaskSchema,
  CURRENT_SCHEMA_VERSION,
  ensureApeWorkspace,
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
    planId: overrides.planId ?? 'plan-unit-1',
    orchestrationId: overrides.orchestrationId ?? 'orch-unit-1',
    applicationId: overrides.applicationId ?? 'billing-portal',
    title: overrides.title ?? `Task ${overrides.id}`,
    description: overrides.description ?? 'Unit test task',
    requiredCapability: overrides.requiredCapability,
    assignedAgentId: overrides.assignedAgentId,
    preferredSpecialization: overrides.preferredSpecialization,
    status: overrides.status ?? 'pending',
    actionType: overrides.actionType ?? 'read_only_discovery',
    readOnly: overrides.readOnly ?? true,
    requiresApproval: overrides.requiresApproval ?? false,
    delegationDepth: overrides.delegationDepth ?? 0,
    parentTaskId: overrides.parentTaskId,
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

describe('P1 Unit: Intelligent Agent Selection, Shared Context, Conflict Resolution & Event Durability', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p1-unit-'));
    await ensureApeWorkspace(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('selects best capable agent factoring specialization, workload, availability, concurrency, and prior failures', async () => {
    const registry = new AgentRegistry();

    const noopHandler = async (task: AgentTask) =>
      AgentResultSchema.parse({
        taskId: task.id,
        agentId: 'noop',
        status: 'completed',
        findings: [],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(),
      });

    registry.register(
      {
        id: 'generic-api-agent',
        name: 'Generic API Agent',
        version: '0.1.0',
        description: 'General API discovery agent',
        capabilities: [
          {
            id: 'api-discovery',
            name: 'API Discovery',
            category: 'discovery',
            description: 'General API discovery',
            readOnly: true,
            requiresApproval: false,
            specializationWeight: 4,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 2,
        defaultTimeoutMs: 10000,
        tags: ['discovery'],
        specializationTags: ['rest'],
        deterministicTestAgent: true,
      },
      noopHandler,
    );

    registry.register(
      {
        id: 'graphql-specialist-agent',
        name: 'GraphQL Specialist Agent',
        version: '0.1.0',
        description: 'Specialized GraphQL & schema API agent',
        capabilities: [
          {
            id: 'api-discovery',
            name: 'API Discovery',
            category: 'discovery',
            description: 'Specialized API discovery',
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
        specializationTags: ['graphql'],
        deterministicTestAgent: true,
      },
      noopHandler,
    );

    // 1. Specialization preference selects graphql-specialist-agent
    const graphqlTask = makeTask({
      id: 'task-gql',
      requiredCapability: 'api-discovery',
      preferredSpecialization: 'graphql',
      priority: 8,
    });
    const choice1 = registry.selectBestAgent(graphqlTask);
    expect(choice1?.agent.definition.id).toBe('graphql-specialist-agent');

    // 2. Concurrency limit saturated on graphql-specialist-agent -> falls back to generic-api-agent
    const releaseSlot = registry.acquireSlot('graphql-specialist-agent');
    const choiceWhileBusy = registry.selectBestAgent(graphqlTask);
    expect(choiceWhileBusy?.agent.definition.id).toBe('generic-api-agent');
    releaseSlot();

    // 3. Reassignment penalty when graphql-specialist-agent previously failed this task
    registry.recordExecutionOutcome('graphql-specialist-agent', 'api-discovery', false);
    const retryTask = makeTask({
      id: 'task-retry',
      requiredCapability: 'api-discovery',
      failedAgentIds: ['graphql-specialist-agent'],
    });
    const reassigned = registry.selectBestAgent(retryTask);
    expect(reassigned?.agent.definition.id).toBe('generic-api-agent');
    expect(reassigned?.reassignedFrom).toContain('graphql-specialist-agent');

    // 4. Availability check: unavailable agents are excluded
    registry.setAvailability('generic-api-agent', 'unavailable');
    registry.setAvailability('graphql-specialist-agent', 'unavailable');
    expect(registry.selectBestAgent(graphqlTask)).toBeUndefined();
  });

  it('creates, enriches, versions, validates, and scopes SharedContextService views by task dependencies without dumping unrelated memory', async () => {
    const memory = new LocalMemoryManager(tempDir);
    await memory.initialize();

    await memory.putJson({
      id: 'billing-auth-config',
      category: 'applications',
      title: 'Billing Auth Config',
      applicationId: 'billing-portal',
      tags: ['auth'],
      content: { authScheme: 'Bearer JWT' },
    });
    await memory.putJson({
      id: 'warehouse-secret',
      category: 'applications',
      title: 'Unrelated Warehouse Config',
      applicationId: 'warehouse-erp',
      tags: ['internal'],
      content: { internalFlag: 'should-never-appear' },
    });

    const contextService = new SharedContextService(tempDir, memory);
    const created = await contextService.createContext({
      orchestrationId: 'orch-ctx-1',
      planId: 'plan-ctx-1',
      parentObjective: 'Analyze billing endpoints',
      applicationId: 'billing-portal',
      environment: 'staging',
      initialFacts: { baseUrl: 'https://staging.billing.internal' },
    });

    expect(created.version).toBe(1);
    expect(created.relevantMemory).toHaveLength(1);
    expect(created.relevantMemory[0]?.applicationId).toBe('billing-portal');

    const taskA = makeTask({ id: 'task-a', requiredCapability: 'api-discovery' });
    const taskUnrelated = makeTask({
      id: 'task-unrelated',
      requiredCapability: 'workflow-exploration',
    });
    const taskDownstream = makeTask({
      id: 'task-downstream',
      requiredCapability: 'correlation-mapping',
      dependencies: [{ taskId: 'task-a', reason: 'Needs API surface', type: 'must_complete' }],
    });

    const now = new Date().toISOString();

    await contextService.enrichFromTaskResult({
      orchestrationId: 'orch-ctx-1',
      task: taskA,
      result: AgentResultSchema.parse({
        taskId: 'task-a',
        agentId: 'api-agent',
        status: 'completed',
        findings: [
          {
            id: 'finding-invoice',
            category: 'endpoint',
            severity: 'info',
            summary: 'GET /v1/invoices requires accountId',
            subject: 'GET /v1/invoices',
            attribute: 'requiredParam',
            value: 'accountId',
          },
        ],
        evidence: [
          {
            id: 'ev-invoice',
            type: 'http_observation',
            source: 'api-agent',
            summary: 'OpenAPI spec observation',
            capturedAt: now,
          },
        ],
        output: {
          discoveredAccountIdParam: true,
          discoveredFacts: { discoveredAccountIdParam: true },
        },
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.92,
        timestamps: makeTimestamps(12),
      }),
    });

    const v3 = await contextService.enrichFromTaskResult({
      orchestrationId: 'orch-ctx-1',
      task: taskUnrelated,
      result: AgentResultSchema.parse({
        taskId: 'task-unrelated',
        agentId: 'explorer-agent',
        status: 'completed',
        findings: [
          {
            id: 'finding-theme',
            category: 'ui',
            severity: 'info',
            summary: 'Dark mode CSS irrelevant to task-downstream',
          },
        ],
        evidence: [],
        output: { theme: 'dark' },
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        timestamps: makeTimestamps(8),
      }),
    });

    expect(v3.version).toBe(3);
    expect(v3.revisionHistory).toHaveLength(3);

    const scopedView = await contextService.buildControlledViewForTask(
      'orch-ctx-1',
      taskDownstream,
      [taskA, taskUnrelated, taskDownstream],
    );

    expect(scopedView?.contextVersion).toBe(3);
    expect(scopedView?.upstreamTaskIds).toEqual(['task-a']);
    expect(scopedView?.upstreamFindings.map((e) => e.finding.id)).toEqual(['finding-invoice']);
    expect(scopedView?.upstreamOutputs['task-a']).toMatchObject({ discoveredAccountIdParam: true });
    expect(scopedView?.upstreamOutputs['task-unrelated']).toBeUndefined();
    expect(scopedView?.facts['baseUrl']?.provenance.sourceAgentId).toBe('orchestrator');
    expect(scopedView?.facts['discoveredAccountIdParam']?.provenance.sourceTaskId).toBe('task-a');
  });

  it('detects contradictory findings, preserves both originals, resolves by environment or strong evidence, and requests verification when ambiguous', async () => {
    const conflictService = new ConflictResolutionService(tempDir);
    const task1 = makeTask({ id: 'task-1', requiredCapability: 'api-discovery' });
    const task2 = makeTask({ id: 'task-2', requiredCapability: 'workflow-exploration' });
    const now = new Date().toISOString();

    await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-conf-1',
      task: task1,
      targetEnvironment: 'staging',
      verificationCapability: 'finding-verification',
      result: AgentResultSchema.parse({
        taskId: 'task-1',
        agentId: 'agent-a',
        status: 'completed',
        findings: [
          {
            id: 'f-auth-required',
            category: 'security',
            severity: 'medium',
            summary: 'Endpoint requires auth per route annotation',
            subject: 'GET /api/v1/profile',
            attribute: 'requiresAuth',
            value: true,
            environment: 'staging',
          },
        ],
        evidence: [
          {
            id: 'ev-1',
            type: 'analysis_note',
            source: 'agent-a',
            summary: 'Static route annotation',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.78,
        output: {},
        timestamps: makeTimestamps(10),
      }),
    });

    const ambiguousOutcome = await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-conf-1',
      task: task2,
      targetEnvironment: 'staging',
      verificationCapability: 'finding-verification',
      result: AgentResultSchema.parse({
        taskId: 'task-2',
        agentId: 'agent-b',
        status: 'completed',
        findings: [
          {
            id: 'f-auth-public',
            category: 'security',
            severity: 'high',
            summary: 'Endpoint appears public from cached note',
            subject: 'GET /api/v1/profile',
            attribute: 'requiresAuth',
            value: false,
            environment: 'staging',
          },
        ],
        evidence: [
          {
            id: 'ev-2',
            type: 'analysis_note',
            source: 'agent-b',
            summary: 'Cached observation note',
            capturedAt: now,
          },
        ],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.8,
        output: {},
        timestamps: makeTimestamps(10),
      }),
    });

    expect(ambiguousOutcome.detectedConflicts).toHaveLength(1);
    expect(ambiguousOutcome.detectedConflicts[0]?.status).toBe('verification_pending');
    expect(ambiguousOutcome.detectedConflicts[0]?.competingCandidates).toHaveLength(2);
    expect(ambiguousOutcome.verificationRequests).toHaveLength(1);
    expect(ambiguousOutcome.verificationRequests[0]?.requiredCapability).toBe(
      'finding-verification',
    );

    // Environment-scoped difference (staging vs local-dev)
    await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-conf-env',
      task: task1,
      targetEnvironment: 'staging',
      result: AgentResultSchema.parse({
        taskId: 'task-1',
        agentId: 'agent-a',
        status: 'completed',
        findings: [
          {
            id: 'f-rl-staging',
            category: 'config',
            severity: 'info',
            summary: 'Rate limit enabled in staging',
            subject: 'POST /api/orders',
            attribute: 'rateLimited',
            value: true,
            environment: 'staging',
          },
        ],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(5),
      }),
    });

    const envOutcome = await conflictService.evaluateResultFindings({
      orchestrationId: 'orch-conf-env',
      task: task2,
      targetEnvironment: 'staging',
      result: AgentResultSchema.parse({
        taskId: 'task-2',
        agentId: 'agent-b',
        status: 'completed',
        findings: [
          {
            id: 'f-rl-dev',
            category: 'config',
            severity: 'info',
            summary: 'Rate limit disabled in local-dev',
            subject: 'POST /api/orders',
            attribute: 'rateLimited',
            value: false,
            environment: 'local-dev',
          },
        ],
        evidence: [],
        recommendedNextActions: [],
        blockers: [],
        confidence: 0.9,
        output: {},
        timestamps: makeTimestamps(5),
      }),
    });

    expect(envOutcome.resolvedConflicts).toHaveLength(1);
    expect(envOutcome.resolvedConflicts[0]?.status).toBe('environment_scoped');
    expect(envOutcome.resolvedConflicts[0]?.competingCandidates).toHaveLength(2);
  });

  it('persists orchestration events durably across OrchestrationEventStore instances', async () => {
    const store1 = new OrchestrationEventStore(tempDir);
    await store1.record({
      orchestrationId: 'orch-events-1',
      type: 'objective_received',
      details: { objective: 'Audit checkout API' },
    });
    await store1.record({
      orchestrationId: 'orch-events-1',
      taskId: 'task-1',
      type: 'task_delegated',
      details: { agentId: 'app-surface-inspector' },
    });

    const store2 = new OrchestrationEventStore(tempDir);
    const events = await store2.list('orch-events-1');
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe('objective_received');
    expect(events[1]?.taskId).toBe('task-1');
    expect(events[1]?.orchestrationId).toBe('orch-events-1');
  });
});
