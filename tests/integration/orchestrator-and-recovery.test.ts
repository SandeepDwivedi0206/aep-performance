import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
} from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import { CURRENT_SCHEMA_VERSION, type OrchestrationPlan } from '@ape/shared';

describe('MasterSupervisor Integration & Interrupted Recovery', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-orchestrator-int-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('executes a multi-agent plan end-to-end and persists memory, checkpoints, and execution summary', async () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);

    const policy = new PolicyEngine({
      allowedDomains: ['staging.example-commerce.internal'],
      readOnlyByDefault: true,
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

    const report = await supervisor.runObjective({
      objective: 'Explore storefront surface, map correlations, and model checkout journey',
      applicationId: 'sample-storefront',
      targetUrl: 'https://staging.example-commerce.internal/api',
    });

    expect(report.execution.status).toBe('completed');
    expect(report.tasks).toHaveLength(3);
    expect(report.tasks.every((t) => t.status === 'completed')).toBe(true);

    // Verify application-isolated records across JSON and Markdown
    const storedRecords = await memory.search({ applicationId: 'sample-storefront' });
    expect(storedRecords).toHaveLength(3);
    expect(storedRecords.some((r) => r.format === 'markdown' && r.category === 'journeys')).toBe(
      true,
    );
  });

  it('dynamically replans when a specialist agent emits recommendedNextActions', async () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);

    registry.register(
      {
        id: 'initial-triage-agent',
        name: 'Initial Triage Agent',
        version: '0.1.0',
        description: 'Emits dynamic follow-up recommendation',
        capabilities: [
          {
            id: 'initial-triage',
            name: 'Initial Triage',
            category: 'diagnostics',
            description: 'Runs initial check and recommends correlation mapping',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: ['test'],
        deterministicTestAgent: true,
      },
      async (task) => {
        const now = new Date().toISOString();
        return {
          taskId: task.id,
          agentId: 'initial-triage-agent',
          status: 'completed',
          findings: [
            {
              id: 'f-1',
              category: 'diagnostics',
              summary: 'Detected stateful session flow requiring correlation analysis',
              severity: 'info',
              details: {},
            },
          ],
          evidence: [],
          confidence: 0.9,
          blockers: [],
          recommendedNextActions: [
            {
              actionId: 'follow-up-corr',
              title: 'Follow-up Correlation Analysis',
              requiredCapability: 'api-correlation-analysis',
              rationale: 'Session cookie observed during triage',
              priority: 7,
              input: { trigger: 'triage' },
            },
          ],
          output: {},
          timestamps: { startedAt: now, completedAt: now, durationMs: 1 },
        };
      },
    );

    const policy = new PolicyEngine();
    const memory = new LocalMemoryManager(tempDir);
    const taskState = new TaskStateManager(tempDir);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: taskState,
      memoryManager: memory,
      policyEngine: policy,
    });

    const report = await supervisor.runObjective({
      objective: 'Triage and follow recommendations',
      applicationId: 'replan-app',
      requestedCapabilities: ['initial-triage'],
    });

    expect(report.plan.replanCount).toBe(1);
    expect(report.tasks).toHaveLength(2);
    expect(report.tasks.every((t) => t.status === 'completed')).toBe(true);
    const replannedTask = report.tasks.find((t) => t.delegationDepth === 1);
    expect(replannedTask).toBeDefined();
    expect(replannedTask?.requiredCapability).toBe('api-correlation-analysis');
  });

  it('recovers and resumes an interrupted plan from its latest checkpoint after crash', async () => {
    const registry = new AgentRegistry();
    const observedResumeStepsByTask: Record<string, string | undefined> = {};

    registry.register(
      {
        id: 'resumable-worker',
        name: 'Resumable Worker',
        version: '0.1.0',
        description: 'Verifies resumeCheckpoint delivery',
        capabilities: [
          {
            id: 'resumable-work',
            name: 'Resumable Work',
            category: 'discovery',
            description: 'Resumes from checkpoint',
            readOnly: true,
            requiresApproval: false,
          },
        ],
        readOnlyByDefault: true,
        requiresApproval: false,
        maxConcurrency: 1,
        defaultTimeoutMs: 10000,
        tags: [],
        deterministicTestAgent: true,
      },
      async (task, context) => {
        observedResumeStepsByTask[task.id] = context.resumeCheckpoint?.stepName;
        const now = new Date().toISOString();
        return {
          taskId: task.id,
          agentId: 'resumable-worker',
          status: 'completed',
          findings: [],
          evidence: [],
          confidence: 1,
          blockers: [],
          recommendedNextActions: [],
          output: { resumedFrom: context.resumeCheckpoint?.stepName ?? null },
          timestamps: { startedAt: now, completedAt: now, durationMs: 1 },
        };
      },
    );

    const taskStateBeforeCrash = new TaskStateManager(tempDir);
    await taskStateBeforeCrash.initialize();

    const t1 = await taskStateBeforeCrash.createTask({
      id: 'crash-task-1',
      planId: 'plan-crash-test',
      applicationId: 'crash-app',
      title: 'Interrupted Step 1',
      description: 'Simulated crash while running',
      requiredCapability: 'resumable-work',
      maxAttempts: 3,
    });
    const t2 = await taskStateBeforeCrash.createTask({
      id: 'crash-task-2',
      planId: 'plan-crash-test',
      applicationId: 'crash-app',
      title: 'Dependent Step 2',
      description: 'Waits for crash-task-1',
      requiredCapability: 'resumable-work',
      dependencies: [{ taskId: 'crash-task-1', type: 'must_complete' }],
      maxAttempts: 3,
    });

    // Simulate task 1 entering running, saving a checkpoint, then process dying
    await taskStateBeforeCrash.transitionTask(t1.id, 'running', {
      assignedAgentId: 'resumable-worker',
    });
    await taskStateBeforeCrash.recordCheckpoint({
      id: 'chk-midway',
      taskId: t1.id,
      agentId: 'resumable-worker',
      attempt: 1,
      stepName: 'halfway-discovered',
      progressPercent: 50,
      state: { cursor: 42 },
    });

    const now = new Date().toISOString();
    const persistedPlan: OrchestrationPlan = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'plan-crash-test',
      objective: 'Resume interrupted orchestration',
      applicationId: 'crash-app',
      status: 'executing',
      plannerId: 'deterministic-dev-planner',
      replanCount: 0,
      tasks: [t1, t2],
      notes: [],
      createdAt: now,
      updatedAt: now,
    };

    // Fresh supervisor after simulated restart
    const policy = new PolicyEngine();
    const freshTaskState = new TaskStateManager(tempDir);
    const freshMemory = new LocalMemoryManager(tempDir);
    const supervisorAfterRestart = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: freshTaskState,
      memoryManager: freshMemory,
      policyEngine: policy,
    });

    const resumedReport = await supervisorAfterRestart.resumePlan(persistedPlan);
    expect(resumedReport.execution.status).toBe('completed');
    expect(resumedReport.tasks.map((t) => t.status)).toEqual(['completed', 'completed']);
    expect(resumedReport.tasks.find((t) => t.id === 'crash-task-1')?.attempts).toBe(2);
    expect(observedResumeStepsByTask['crash-task-1']).toBe('halfway-discovered');
    expect(observedResumeStepsByTask['crash-task-2']).toBeUndefined();
  });

  it('blocks downstream tasks when upstream task is rejected by PolicyEngine', async () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);
    const policy = new PolicyEngine({
      allowedDomains: ['localhost'],
      readOnlyByDefault: true,
    });

    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    const report = await supervisor.runObjective({
      objective: 'Attempt forbidden external domain exploration',
      targetUrl: 'https://forbidden.external-domain.org/api',
    });

    expect(report.execution.status).toBe('failed');
    expect(report.tasks[0]?.status).toBe('failed');
    expect(report.tasks[1]?.status).toBe('blocked');
    expect(report.tasks[2]?.status).toBe('blocked');
  });
});
