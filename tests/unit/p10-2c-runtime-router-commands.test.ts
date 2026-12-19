import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentTaskSchema,
  ApiVerificationReportSchema,
  ParsedIntentSchema,
  RuntimeSessionStateSchema,
  SlashCommandDefinitionSchema,
  type AgentTask,
  type RuntimeEvent,
} from '@ape/shared';
import { ApprovalInteractionHandler } from '../../packages/runtime/src/approval-handler.js';
import {
  AgentCommandRegistry,
  REGISTRY_VERSION,
} from '../../packages/runtime/src/command-registry.js';
import { CommandRouter } from '../../packages/runtime/src/command-router.js';
import { RuntimeEventStream } from '../../packages/runtime/src/event-stream.js';
import { NaturalLanguageIntentParser } from '../../packages/runtime/src/intent-parser.js';
import { OutputRenderer } from '../../packages/runtime/src/output-renderer.js';
import { ExecutionPlanPresenter } from '../../packages/runtime/src/plan-presenter.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const EXPECTED_COMMANDS = [
  '/help',
  '/app',
  '/credentials',
  '/explore',
  '/auth-agent',
  '/api-agent',
  '/journey-agent',
  '/correlation-agent',
  '/workload-agent',
  '/load-agent',
  '/stress-agent',
  '/spike-agent',
  '/endurance-agent',
  '/performance-agent',
  '/rca-agent',
  '/report',
  '/status',
  '/cancel',
  '/ape',
] as const;

function makeTask(overrides: Partial<AgentTask> & { id: string; title: string }): AgentTask {
  const now = '2026-12-18T10:00:00.000Z';
  return AgentTaskSchema.parse({
    id: overrides.id,
    title: overrides.title,
    description: overrides.description ?? overrides.title,
    requiredCapability: overrides.requiredCapability ?? 'application-discovery',
    assignedAgentId: overrides.assignedAgentId,
    status: overrides.status ?? 'pending',
    readOnly: overrides.readOnly ?? true,
    requiresApproval: overrides.requiresApproval ?? false,
    approvedBy: overrides.approvedBy,
    blockedReasonType: overrides.blockedReasonType,
    dependencies: overrides.dependencies ?? [],
    timestamps: {
      createdAt: now,
      updatedAt: now,
    },
  });
}

describe('P10 Wave 2C: AgentCommandRegistry', () => {
  it('registers all 34 versioned slash commands conforming to SlashCommandDefinitionSchema', () => {
    const registry = new AgentCommandRegistry();
    expect(registry.getVersion()).toBe(REGISTRY_VERSION);

    const listed = registry.list();
    expect(listed).toHaveLength(34);

    const names = listed.map((c) => c.name);
    for (const expected of EXPECTED_COMMANDS) {
      expect(names).toContain(expected);
      expect(registry.has(expected)).toBe(true);
      const def = registry.get(expected);
      expect(def).toBeDefined();
      expect(() => SlashCommandDefinitionSchema.parse(def)).not.toThrow();
      expect(def?.supportedModes).toEqual(['interactive', 'non_interactive', 'cursor']);
    }

    // Alias lookup & search
    expect(registry.get('creds')?.name).toBe('/credentials');
    expect(registry.get('/stress')?.name).toBe('/stress-agent');
    expect(registry.search('bottleneck').some((c) => c.name === '/performance-agent')).toBe(true);
  });

  it('validates command arguments for valid and invalid inputs', () => {
    const registry = new AgentCommandRegistry();

    expect(
      registry.validate('/app', ['add', 'shop-staging'], { url: 'https://staging.example.com' })
        .valid,
    ).toBe(true);

    const badApp = registry.validate('/app', ['add', 'shop-staging'], { url: 'not-a-url' });
    expect(badApp.valid).toBe(false);
    if (!badApp.valid) {
      expect(badApp.issues.some((i) => i.field === 'flags.url')).toBe(true);
    }

    const badCreds = registry.validate('/credentials', ['rotate'], {});
    expect(badCreds.valid).toBe(false);

    expect(registry.validate('/credentials', ['list'], {}).valid).toBe(true);

    const badStress = registry.validate('/stress-agent', [], {
      'max-vus': 'not-a-number',
      approve: true,
    });
    expect(badStress.valid).toBe(false);
    if (!badStress.valid) {
      expect(badStress.issues.some((i) => i.field === 'flags.vus')).toBe(true);
      expect(badStress.issues.some((i) => i.field === 'flags.approved-by')).toBe(true);
    }

    expect(
      registry.validate('/stress-agent', [], {
        'max-vus': '50',
        step: '10',
        duration: '5m',
        approve: true,
        'approved-by': 'sandeep',
      }).valid,
    ).toBe(true);
  });

  it('allows registering extension commands without mutating built-in commands', () => {
    const registry = new AgentCommandRegistry();
    registry.register(
      SlashCommandDefinitionSchema.parse({
        version: '1.0.0',
        name: '/custom-probe',
        aliases: ['probe'],
        description: 'Custom read-only probe extension.',
        usage: '/custom-probe',
        argumentSchemaDescription: 'No arguments.',
        requiredContext: ['workspace'],
        capabilityMapping: ['application-discovery'],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput: 'Probe output.',
        timeoutMs: 10000,
        supportedModes: ['interactive', 'non_interactive', 'cursor'],
      }),
    );

    expect(registry.has('/custom-probe')).toBe(true);
    expect(registry.get('probe')?.name).toBe('/custom-probe');

    expect(() =>
      registry.register(
        SlashCommandDefinitionSchema.parse({
          version: '1.0.0',
          name: '/explore',
          aliases: [],
          description: 'Attempt overwrite',
          usage: '/explore',
          argumentSchemaDescription: 'None',
          requiredContext: ['workspace'],
          capabilityMapping: [],
          policyRequirements: [],
          approvalRequirements: 'none',
          expectedOutput: 'None',
          timeoutMs: 10000,
          supportedModes: ['interactive'],
        }),
      ),
    ).toThrow(/Cannot overwrite built-in/);
  });
});

describe('P10 Wave 2C: NaturalLanguageIntentParser', () => {
  const parser = new NaturalLanguageIntentParser();

  it('parses quoted slash commands and boolean/value flags', () => {
    const intent = parser.parse(
      '/ape "Run full checkout performance test" --app shop-staging --approve --approved-by="sandeep" --dry-run',
    );
    expect(() => ParsedIntentSchema.parse(intent)).not.toThrow();
    expect(intent.kind).toBe('slash_command');
    expect(intent.resolvedCommand).toBe('/ape');
    expect(intent.args).toEqual(['Run full checkout performance test']);
    expect(intent.flags).toEqual({
      app: 'shop-staging',
      approve: true,
      'approved-by': 'sandeep',
      'dry-run': true,
    });
    expect(intent.confidence).toBe(1);
  });

  it('maps natural-language operator prompts deterministically to canonical commands', () => {
    const explore = parser.parse('Explore https://staging.example.com and find all APIs');
    expect(explore.kind).toBe('natural_language');
    expect(explore.resolvedCommand).toBe('/explore');
    expect(explore.flags['url']).toBe('https://staging.example.com');
    expect(explore.inferredCapabilities).toContain('browser-exploration');
    expect(explore.inferredCapabilities).toContain('api-intelligence');

    const auth = parser.parse(
      'Discover authentication and token dependencies for app shop-staging',
    );
    expect(auth.resolvedCommand).toBe('/auth-agent');
    expect(auth.flags['app']).toBe('shop-staging');
    expect(auth.inferredCapabilities).toContain('auth-discovery');

    const api = parser.parse('Verify all REST APIs for application shop-staging');
    expect(api.resolvedCommand).toBe('/api-agent');
    expect(api.flags['app']).toBe('shop-staging');

    const stress = parser.parse('Run a stress test up to 50 VUs for 10 minutes');
    expect(stress.resolvedCommand).toBe('/stress-agent');
    expect(stress.flags['max-vus']).toBe('50');
    expect(stress.flags['duration']).toBe('10m');

    const report = parser.parse('Generate a performance report');
    expect(report.resolvedCommand).toBe('/report');

    const ape = parser.parse('Perform complete performance engineering on this app');
    expect(ape.resolvedCommand).toBe('/ape');
  });
});

describe('P10 Wave 2C: CommandRouter', () => {
  it('enforces validation, required context, not_implemented diagnostics, and handler dispatch', async () => {
    const router = new CommandRouter();
    const events: RuntimeEvent[] = [];
    const stream = new RuntimeEventStream();
    stream.subscribe((e) => events.push(e));

    // Unknown command -> validation_error
    const unknown = await router.route('/does-not-exist', { eventStream: stream });
    expect(unknown.status).toBe('validation_error');
    expect(unknown.diagnostics?.some((d) => d.includes('Unknown command'))).toBe(true);

    // Invalid arguments -> validation_error
    const invalidArgs = await router.route('/app add bad-app --url invalid-url', {
      workspaceRoot: '/tmp/ws',
    });
    expect(invalidArgs.status).toBe('validation_error');
    expect(invalidArgs.validationIssues?.length).toBeGreaterThan(0);

    // Missing application context -> blocked
    const missingApp = await router.route('/explore https://staging.example.com', {
      workspaceRoot: '/tmp/ws',
    });
    expect(missingApp.status).toBe('blocked');
    expect(missingApp.diagnostics?.some((d) => d.includes('active application'))).toBe(true);

    // Valid context but unbound handler -> explicit not_implemented (never fake success)
    const unbound = await router.route('/explore https://staging.example.com --app shop-staging', {
      workspaceRoot: '/tmp/ws',
    });
    expect(unbound.status).toBe('not_implemented');
    expect(unbound.diagnostics?.some((d) => d.includes('not bound'))).toBe(true);

    // Bound handler -> completed
    router.registerHandler('/explore', async (ctx) => ({
      status: 'completed',
      summary: `Explored ${ctx.applicationId} via ${ctx.definition.name}`,
      data: { url: ctx.intent.args[0] },
    }));

    const ok = await router.route('/explore https://staging.example.com --app shop-staging', {
      workspaceRoot: '/tmp/ws',
      eventStream: stream,
    });
    expect(ok.status).toBe('completed');
    expect(ok.command).toBe('/explore');
    expect(ok.data?.['url']).toBe('https://staging.example.com');
    expect(events.some((e) => e.type === 'command_parsed')).toBe(true);
  });
});

describe('P10 Wave 2C: RuntimeEventStream', () => {
  it('streams pub/sub events with bounded buffer and automatic secret redaction', () => {
    const stream = new RuntimeEventStream({
      maxBufferSize: 3,
      knownSecrets: ['super-secret-value-999'],
    });

    const received: RuntimeEvent[] = [];
    const unsubscribe = stream.subscribe((evt) => received.push(evt));

    const emitted = stream.emit({
      type: 'task_progress',
      message:
        'Sending Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig with super-secret-value-999',
      data: {
        password: 'my-raw-password',
        note: 'token=super-secret-value-999',
      },
    });

    expect(emitted.message).not.toContain('super-secret-value-999');
    expect(emitted.message).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(emitted.data?.['password']).toBe('[REDACTED]');
    expect(String(emitted.data?.['note'])).not.toContain('super-secret-value-999');
    expect(received).toHaveLength(1);

    // Ring buffer cap
    stream.emit({ type: 'task_started', message: 'evt-2' });
    stream.emit({ type: 'task_completed', message: 'evt-3' });
    stream.emit({ type: 'orchestration_completed', message: 'evt-4' });
    expect(stream.getRecentEvents()).toHaveLength(3);
    expect(stream.getRecentEvents(2)).toHaveLength(2);

    unsubscribe();
    stream.emit({ type: 'warning', message: 'after-unsub' });
    expect(received).toHaveLength(4);
  });
});

describe('P10 Wave 2C: ApprovalInteractionHandler', () => {
  const highRiskRequest = {
    requestId: 'apr-stress-001',
    orchestrationId: 'orch-001',
    taskId: 'task-stress-1',
    action: 'execute_stress_test',
    summary: 'Execute stepped stress test up to 50 VUs',
    riskLevel: 'high' as const,
    details: { maxVus: 50 },
    targetUrl: 'https://staging.example.com',
  };

  it('fails closed in non-interactive mode without explicit operator authorization', async () => {
    const handler = new ApprovalInteractionHandler({ mode: 'non_interactive' });
    const decision = await handler.requestApproval(highRiskRequest);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain('fail-closed');
    expect(handler.getDecisions()).toHaveLength(1);

    // Refuses unattributed --approve (missing approvedBy)
    const unattributed = new ApprovalInteractionHandler({
      mode: 'non_interactive',
      nonInteractiveApproval: { approved: true },
    });
    const denied = await unattributed.requestApproval(highRiskRequest);
    expect(denied.approved).toBe(false);
    expect(denied.reason).toContain('--approved-by');
  });

  it('approves in non-interactive mode when explicit operator and action are authorized', async () => {
    const stream = new RuntimeEventStream();
    const handler = new ApprovalInteractionHandler({
      mode: 'non_interactive',
      nonInteractiveApproval: {
        approved: true,
        approvedBy: 'sandeep',
        allowedActions: ['execute_stress_test'],
      },
      eventStream: stream,
    });

    const decision = await handler.requestApproval(highRiskRequest);
    expect(decision.approved).toBe(true);
    expect(decision.approvedBy).toBe('sandeep');
    expect(stream.getRecentEvents().map((e) => e.type)).toEqual([
      'approval_requested',
      'approval_resolved',
    ]);
  });

  it('supports interactive prompt callback and enforces operator identity on high-risk actions', async () => {
    const promptCallback = vi.fn().mockResolvedValue({
      approved: true,
      approvedBy: 'operator-alice',
      reason: 'Staging window confirmed',
    });

    const handler = new ApprovalInteractionHandler({
      mode: 'interactive',
      promptCallback,
    });

    const decision = await handler.requestApproval(highRiskRequest);
    expect(promptCallback).toHaveBeenCalledTimes(1);
    expect(decision.approved).toBe(true);
    expect(decision.approvedBy).toBe('operator-alice');
    expect(handler.getLedger()).toHaveLength(1);
  });
});

describe('P10 Wave 2C: ExecutionPlanPresenter & OutputRenderer', () => {
  it('renders task dependency waves, approval badges, and missing capabilities', () => {
    const tasks: AgentTask[] = [
      makeTask({
        id: 'task-explore',
        title: 'Explore application',
        requiredCapability: 'browser-exploration',
        assignedAgentId: 'p2-browser-exploration-agent',
      }),
      makeTask({
        id: 'task-api',
        title: 'Verify APIs',
        requiredCapability: 'api-intelligence',
        assignedAgentId: 'p2-api-intelligence-agent',
        dependencies: [{ taskId: 'task-explore', type: 'must_complete' }],
      }),
      makeTask({
        id: 'task-stress',
        title: 'Run stress test',
        requiredCapability: 'load-execution',
        readOnly: false,
        requiresApproval: true,
        dependencies: [{ taskId: 'task-api', type: 'must_complete' }],
      }),
    ];

    const presenter = new ExecutionPlanPresenter();
    const vm = presenter.buildViewModel({
      planId: 'plan-001',
      objective: 'Explore and stress test staging',
      tasks,
      missingCapabilities: ['custom-telemetry'],
    });

    expect(vm.waves).toHaveLength(3);
    expect(vm.approvalRequiredTaskIds).toEqual(['task-stress']);
    expect(vm.missingCapabilities).toEqual(['custom-telemetry']);

    const terminal = presenter.renderTerminal({
      planId: 'plan-001',
      objective: 'Explore and stress test staging',
      tasks,
      missingCapabilities: ['custom-telemetry'],
    });
    expect(terminal).toContain('Wave 1:');
    expect(terminal).toContain('Wave 2:');
    expect(terminal).toContain('depends on: [task-explore]');
    expect(terminal).toContain('APPROVAL REQUIRED');
    expect(terminal).toContain('Missing Capabilities: custom-telemetry');

    const md = presenter.renderMarkdown({
      planId: 'plan-001',
      objective: 'Explore and stress test staging',
      tasks,
    });
    expect(md).toContain('### Wave 1');
    expect(md).toContain('`task-stress`');
  });

  it('renders human-readable and strict JSON outputs while redacting secrets', () => {
    const renderer = new OutputRenderer({ knownSecrets: ['top-secret-api-key-123'] });
    const registry = new AgentCommandRegistry();

    const helpText = renderer.renderHelpTable(registry.list(), 'text');
    expect(helpText).toContain('/explore');
    expect(helpText).toContain('/stress-agent');

    const helpJson = JSON.parse(renderer.renderHelpTable(registry.list(), 'json')) as {
      count: number;
    };
    expect(helpJson.count).toBe(34);

    const renderedResult = renderer.renderCommandResult(
      {
        status: 'completed',
        command: '/auth-agent',
        summary: 'Discovered auth using key top-secret-api-key-123',
        data: {
          apiKey: 'raw-key-value',
          authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb',
        },
        durationMs: 42,
      },
      'json',
    );
    expect(renderedResult).not.toContain('top-secret-api-key-123');
    expect(renderedResult).not.toContain('raw-key-value');
    expect(renderedResult).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    const session = RuntimeSessionStateSchema.parse({
      sessionId: 'session-001',
      workspaceRoot: '/tmp/ws',
      activeApplicationId: 'shop-staging',
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
    });
    expect(renderer.renderSessionStatus({ session }, 'text')).toContain('shop-staging');

    const apiReport = ApiVerificationReportSchema.parse({
      id: 'api-rep-001',
      applicationId: 'shop-staging',
      targetBaseUrl: 'https://staging.example.com',
      summary: {
        totalEndpoints: 2,
        discovered: 2,
        verified: 2,
        failed: 0,
        blocked: 0,
        requiresReview: 0,
      },
      results: [],
      generatedAt: '2026-12-18T10:00:00.000Z',
    });
    expect(renderer.renderApiSummary(apiReport, 'text')).toContain('verified=2');
  });
});

describe('P10 Wave 2C: Cursor command, rule, and agent contracts', () => {
  const cursorCommandFiles: ReadonlyArray<{ file: string; expectedSlashRef: string }> = [
    { file: '.cursor/commands/ape.md', expectedSlashRef: '/ape' },
    { file: '.cursor/commands/ape-explore.md', expectedSlashRef: '/explore' },
    { file: '.cursor/commands/ape-api-agent.md', expectedSlashRef: '/api-agent' },
    { file: '.cursor/commands/ape-auth-agent.md', expectedSlashRef: '/auth-agent' },
    { file: '.cursor/commands/ape-perf-script.md', expectedSlashRef: '/workload-agent' },
    { file: '.cursor/commands/ape-test-exec.md', expectedSlashRef: '/stress-agent' },
    { file: '.cursor/commands/ape-perf-analysis.md', expectedSlashRef: '/report' },
    { file: '.cursor/commands/ape-security-review.md', expectedSlashRef: '/credentials' },
    { file: '.cursor/commands/ape-agent-dev.md', expectedSlashRef: 'AgentCommandRegistry' },
    { file: '.cursor/commands/ape-architecture.md', expectedSlashRef: '@ape/runtime' },
    { file: '.cursor/commands/ape-release-verify.md', expectedSlashRef: 'pnpm run test' },
  ];

  it('verifies all Cursor commands, runtime rule, and performance engineer agent exist and reference canonical APE contracts', async () => {
    for (const item of cursorCommandFiles) {
      const content = await readFile(resolve(REPO_ROOT, item.file), 'utf8');
      expect(content).toContain(item.expectedSlashRef);
      expect(content.toLowerCase()).toContain('cursor');
    }

    const runtimeRule = await readFile(resolve(REPO_ROOT, '.cursor/rules/ape-runtime.mdc'), 'utf8');
    expect(runtimeRule).toContain('AgentCommandRegistry');
    expect(runtimeRule).toContain('ApprovalInteractionHandler');
    expect(runtimeRule).toContain('redactSensitiveText');

    const agentDoc = await readFile(
      resolve(REPO_ROOT, '.cursor/agents/ape-performance-engineer.md'),
      'utf8',
    );
    expect(agentDoc).toContain('/explore');
    expect(agentDoc).toContain('/ape');
  });
});
