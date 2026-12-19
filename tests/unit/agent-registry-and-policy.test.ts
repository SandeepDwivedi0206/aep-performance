import { describe, expect, it } from 'vitest';
import {
  APP_SURFACE_INSPECTOR_DEFINITION,
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
} from '@ape/agents';
import { PolicyEngine } from '@ape/policy';
import {
  ApeError,
  CURRENT_SCHEMA_VERSION,
  PolicyViolationError,
  ValidationError,
  createSilentLogger,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
} from '@ape/shared';

function makeDummyContext(): AgentContext {
  return {
    correlationId: 'test-corr-1',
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
        id: 'chk-1',
        taskId: 'task-1',
        attempt: 1,
        stepName,
        progressPercent,
        state,
        createdAt: new Date().toISOString(),
      }),
    },
    logger: createSilentLogger(),
    abortSignal: new AbortController().signal,
  };
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  const now = new Date().toISOString();
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: 'task-1',
    title: 'Sample Task',
    description: 'Sample Task Description',
    requiredCapability: 'app-surface-discovery',
    status: 'running',
    actionType: 'read_only_discovery',
    readOnly: true,
    requiresApproval: false,
    delegationDepth: 0,
    priority: 5,
    dependencies: [],
    input: {},
    attempts: 0,
    maxAttempts: 3,
    timeoutMs: 5000,
    timestamps: {
      createdAt: now,
      updatedAt: now,
    },
    ...overrides,
  };
}

describe('AgentRegistry & PolicyEngine', () => {
  it('registers agents, validates contracts, tracks availability, and resolves capabilities', () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);

    expect(registry.listAgents()).toHaveLength(3);

    const surfaceAgents = registry.findByCapability('app-surface-discovery');
    expect(surfaceAgents).toHaveLength(1);
    expect(surfaceAgents[0]?.definition.id).toBe('app-surface-inspector');

    // Duplicate registration without replace=true fails
    expect(() => registry.register(APP_SURFACE_INSPECTOR_DEFINITION)).toThrow(ValidationError);

    // Availability filtering
    registry.setAvailability('app-surface-inspector', 'unavailable');
    expect(registry.isAvailable('app-surface-inspector')).toBe(false);
    expect(
      registry.findByCapability('app-surface-discovery', { onlyAvailable: true }),
    ).toHaveLength(0);
    expect(
      registry.findByCapability('app-surface-discovery', { onlyAvailable: false }),
    ).toHaveLength(1);

    // Invalid semver rejected
    const badDef = {
      ...APP_SURFACE_INSPECTOR_DEFINITION,
      id: 'bad-semver-agent',
      version: 'not-a-semver',
    } as AgentDefinition;
    expect(() => registry.register(badDef)).toThrow(ValidationError);
  });

  it('enforces all six security policy controls centrally', async () => {
    const policy = new PolicyEngine({
      allowedDomains: ['localhost', '*.staging.internal'],
      readOnlyByDefault: true,
      approvalRequiredActions: ['execute_load_test', 'mutate_data'],
      maxTaskAttempts: 2,
      defaultTaskTimeoutMs: 1000,
      maxTaskTimeoutMs: 5000,
      delegationLimits: {
        maxDelegationDepth: 2,
        maxTasksPerPlan: 4,
        maxConcurrentTasks: 2,
      },
    });

    // 1. Allowed target domains (including wildcard subdomain)
    expect(policy.isDomainAllowed('https://api.staging.internal/v1/orders')).toBe(true);
    expect(policy.isDomainAllowed('https://evil.example.com/v1')).toBe(false);
    expect(policy.isDomainAllowed('https://user:pass@localhost:3000/api')).toBe(false);

    const unauthorizedDomainDecision = policy.evaluateTask(
      makeTask({ targetUrl: 'https://unauthorized.external.io/api' }),
    );
    expect(unauthorizedDomainDecision.allowed).toBe(false);
    expect(unauthorizedDomainDecision.rule).toBe('allowed_domains');

    // 2. Read-only exploration by default
    const mutatingDecision = policy.evaluateTask(
      makeTask({ readOnly: false, actionType: 'read_only_discovery' }),
    );
    expect(mutatingDecision.allowed).toBe(false);
    expect(mutatingDecision.rule).toBe('read_only_by_default');

    expect(() =>
      policy.assertNetworkRequestAllowed({
        url: 'https://api.staging.internal/v1/cart',
        method: 'POST',
      }),
    ).toThrow(PolicyViolationError);

    // 3. Approval-required actions
    const approvalDecision = policy.evaluateTask(
      makeTask({ actionType: 'execute_load_test', readOnly: false }),
    );
    expect(approvalDecision.allowed).toBe(false);
    expect(approvalDecision.status).toBe('needs_approval');
    expect(approvalDecision.rule).toBe('approval_required');

    const approvedDecision = policy.evaluateTask(
      makeTask({
        actionType: 'execute_load_test',
        readOnly: false,
        approvedBy: 'lead-perf-engineer',
      }),
    );
    expect(approvedDecision.allowed).toBe(true);

    // 4. Maximum task attempts
    const exhaustedDecision = policy.evaluateTask(makeTask({ attempts: 2 }));
    expect(exhaustedDecision.allowed).toBe(false);
    expect(exhaustedDecision.rule).toBe('max_task_attempts');

    // 5. Execution timeouts (both config cap and runtime enforcement)
    const excessiveTimeout = policy.evaluateTask(makeTask({ timeoutMs: 10000 }));
    expect(excessiveTimeout.allowed).toBe(false);
    expect(excessiveTimeout.rule).toBe('execution_timeout');

    // 6. Delegation limits
    const deepDelegation = policy.evaluateTask(makeTask({ delegationDepth: 3 }));
    expect(deepDelegation.allowed).toBe(false);
    expect(deepDelegation.rule).toBe('delegation_limits');

    // Runtime timeout abort enforcement via RegistryAgentExecutor
    const registry = new AgentRegistry();
    registry.register(
      {
        ...APP_SURFACE_INSPECTOR_DEFINITION,
        id: 'slow-agent',
      },
      async (_task, ctx) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          ctx.abortSignal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          });
        });
        throw new Error('Should have timed out');
      },
    );

    const executor = new RegistryAgentExecutor(registry, policy);
    await expect(
      executor.execute('slow-agent', makeTask({ timeoutMs: 40 }), makeDummyContext()),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ApeError && err.code === 'APE_EXECUTION_TIMEOUT',
    );
  });
});
