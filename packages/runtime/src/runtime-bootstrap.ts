import { join, resolve } from 'node:path';
import {
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
  registerP1CollaborationAgents,
  registerP2DiscoveryAgents,
  registerP3JourneyAgents,
  registerP4CorrelationAgents,
  registerP5WorkloadScriptAgents,
  registerP6ExecutionAgents,
  registerP7PerformanceAgents,
  registerP8RecoveryAgents,
  registerP9SecurityAgents,
  registerP10AuthIntelligenceAgent,
  registerP13RecordPlayAgents,
} from '@ape/agents';
import {
  ApplicationRegistry,
  ExecutionOrchestrator,
  PerformanceAssetExecutor,
  PerformanceAssetImporter,
  PerformanceAssetRegistry,
  TamperEvidentAuditLogger,
  type CustomAssetEngineRunner,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { LocalSecretProvider, PolicyEngine } from '@ape/policy';
import { ensureApeWorkspace, type StructuredLogger } from '@ape/shared';
import { ApplicationContextResolver } from './app-context-resolver.js';
import {
  ApprovalInteractionHandler,
  type ApprovalInteractionMode,
  type InteractiveApprovalPromptCallback,
  type NonInteractiveApprovalPolicy,
} from './approval-handler.js';
import { AgentCommandRegistry } from './command-registry.js';
import { CommandRouter, type CommandExecutionResult } from './command-router.js';
import { RuntimeEventStream } from './event-stream.js';
import { NaturalLanguageIntentParser } from './intent-parser.js';
import { registerLiveRuntimeAgents } from './live-agent-bindings.js';
import { MasterOrchestratorFacade, type ExecuteInputOptions } from './orchestrator-facade.js';
import { OutputRenderer, type OutputRenderMode } from './output-renderer.js';
import { P13RecordPlayService } from './p13-record-play-service.js';
import { ExecutionPlanPresenter } from './plan-presenter.js';
import { SessionManager } from './session-manager.js';

export type RuntimeExecutionMode = 'deterministic' | 'local' | 'local_k6' | 'local_jmeter';

export interface CreateApeRuntimeOptions {
  readonly workspaceRoot: string;
  readonly mode?: ApprovalInteractionMode;
  readonly sessionId?: string;
  readonly defaultOutputMode?: OutputRenderMode;
  readonly defaultExecutionMode?: RuntimeExecutionMode;
  readonly defaultEngine?: 'k6' | 'jmeter';
  readonly includeDeterministicTestAgents?: boolean;
  readonly promptCallback?: InteractiveApprovalPromptCallback;
  readonly nonInteractiveApproval?: NonInteractiveApprovalPolicy;
  readonly policyEngine?: PolicyEngine;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: StructuredLogger;
  readonly knownSecrets?: readonly string[];
  readonly customAssetEngineRunner?: CustomAssetEngineRunner;
}

export interface ApeRuntime {
  readonly workspaceRoot: string;
  readonly policy: PolicyEngine;
  readonly memory: LocalMemoryManager;
  readonly secretProvider: LocalSecretProvider;
  readonly registry: AgentRegistry;
  readonly supervisor: MasterSupervisor;
  readonly executionOrchestrator: ExecutionOrchestrator;
  readonly assetRegistry: PerformanceAssetRegistry;
  readonly assetImporter: PerformanceAssetImporter;
  readonly assetExecutor: PerformanceAssetExecutor;
  readonly sessionManager: SessionManager;
  readonly appContextResolver: ApplicationContextResolver;
  readonly commandRegistry: AgentCommandRegistry;
  readonly intentParser: NaturalLanguageIntentParser;
  readonly commandRouter: CommandRouter;
  readonly eventStream: RuntimeEventStream;
  readonly planPresenter: ExecutionPlanPresenter;
  readonly approvalHandler: ApprovalInteractionHandler;
  readonly outputRenderer: OutputRenderer;
  readonly p13: P13RecordPlayService;
  readonly facade: MasterOrchestratorFacade;
  executeInput(rawInput: string, opts?: ExecuteInputOptions): Promise<CommandExecutionResult>;
  dispose(): Promise<void>;
}

/**
 * Single unified entry point for interactive CLI (`ape interactive`),
 * non-interactive CLI (`ape exec` / subcommands), and Cursor operational workflows.
 */
export async function createApeRuntime(options: CreateApeRuntimeOptions): Promise<ApeRuntime> {
  const workspaceRoot = resolve(options.workspaceRoot);
  const workspace = await ensureApeWorkspace(workspaceRoot);

  const policy =
    options.policyEngine ??
    (await PolicyEngine.fromFile(join(workspaceRoot, workspace.config.defaultPolicyPath)));

  const memory = new LocalMemoryManager(workspaceRoot);
  await memory.initialize();

  const auditLogger = new TamperEvidentAuditLogger(workspaceRoot);
  const secretProvider = new LocalSecretProvider(workspaceRoot, options.env, {
    onAuditEvent: async (evt) => {
      await auditLogger
        .record({
          actor: 'local-secret-provider',
          action: evt.action,
          resource: `secret:${evt.key}`,
          outcome: evt.outcome,
          details: {
            ...(evt.backend ? { backend: evt.backend } : {}),
            ...(evt.details ?? {}),
          },
        })
        .catch(() => undefined);
    },
  });
  const applicationRegistry = new ApplicationRegistry(
    workspaceRoot,
    workspace.config.applicationsDir,
  );
  const appContextResolver = new ApplicationContextResolver(workspaceRoot, {
    applicationRegistry,
    secretProvider,
    env: options.env,
  });

  const sessionManager = new SessionManager(workspaceRoot);
  const eventStream = new RuntimeEventStream({
    knownSecrets: options.knownSecrets,
  });
  const planPresenter = new ExecutionPlanPresenter(options.knownSecrets);
  const outputRenderer = new OutputRenderer({
    defaultMode: options.defaultOutputMode ?? 'text',
    knownSecrets: options.knownSecrets,
  });

  const approvalHandler = new ApprovalInteractionHandler({
    mode: options.mode ?? 'non_interactive',
    promptCallback: options.promptCallback,
    nonInteractiveApproval: options.nonInteractiveApproval,
    eventStream,
    sessionId: options.sessionId,
    workspaceRoot,
  });

  const executionOrchestrator = new ExecutionOrchestrator({
    workspaceRoot,
    policyEngine: policy,
  });

  const assetRegistry = new PerformanceAssetRegistry(workspaceRoot);
  const assetImporter = new PerformanceAssetImporter({
    workspaceRoot,
    registry: assetRegistry,
    policyEngine: policy,
  });
  const facadeHolder: { current?: MasterOrchestratorFacade } = {};
  const assetExecutor = new PerformanceAssetExecutor({
    workspaceRoot,
    policyEngine: policy,
    secretProvider,
    assetRegistry,
    auditLogger,
    ...(options.customAssetEngineRunner
      ? { customEngineRunner: options.customAssetEngineRunner }
      : {}),
    onEvent: (evt) => {
      const orchestrationId = facadeHolder.current?.getActiveOrchestrationId();
      const runId =
        typeof evt.data?.['runId'] === 'string' && evt.data['runId'].trim().length > 0
          ? evt.data['runId']
          : undefined;
      eventStream.emit({
        type: evt.type,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(orchestrationId ? { orchestrationId } : {}),
        ...(runId ? { taskId: runId } : {}),
        agentId: 'live-performance-asset-execution-agent',
        message: evt.summary,
        ...(evt.data ? { data: evt.data } : {}),
      });
    },
  });

  const registry = new AgentRegistry();
  // Deterministic test agents are ONLY registered when explicitly requested for test mode
  if (options.includeDeterministicTestAgents === true) {
    registerDeterministicBootstrapAgents(registry);
    registerP1CollaborationAgents(registry);
    registerP2DiscoveryAgents(registry);
    registerP3JourneyAgents(registry);
    registerP4CorrelationAgents(registry);
    registerP5WorkloadScriptAgents(registry);
    registerP6ExecutionAgents(registry);
    registerP7PerformanceAgents(registry);
    registerP8RecoveryAgents(registry);
    registerP9SecurityAgents(registry);
    registerP10AuthIntelligenceAgent(registry);
  } else {
    // Register real, engine-backed specialist agents (specializationWeight=10)
    registerLiveRuntimeAgents(registry, {
      workspaceRoot,
      policyEngine: policy,
      memoryManager: memory,
      secretProvider,
      appContextResolver,
      executionOrchestrator,
      eventStream,
      approvalHandler,
      assetRegistry,
      assetImporter,
      assetExecutor,
      defaultExecutionMode: options.defaultExecutionMode ?? 'local',
      ...(options.defaultEngine ? { defaultEngine: options.defaultEngine } : {}),
    });
    registerP13RecordPlayAgents(registry);
  }

  const executor = new RegistryAgentExecutor(registry, policy);
  const taskStateManager = new TaskStateManager(workspaceRoot);
  const planner = new DeterministicPlannerAdapter();

  const supervisor = new MasterSupervisor({
    workspaceRoot,
    planner,
    agentRegistry: registry,
    agentExecutor: executor,
    taskStateManager,
    memoryManager: memory,
    policyEngine: policy,
    ...(options.logger ? { logger: options.logger } : {}),
  });

  const p13 = new P13RecordPlayService({
    workspaceRoot,
    policyEngine: policy,
    memoryManager: memory,
    supervisor,
    applicationRegistry,
  });

  const commandRegistry = new AgentCommandRegistry();
  const intentParser = new NaturalLanguageIntentParser(commandRegistry);
  const commandRouter = new CommandRouter({
    registry: commandRegistry,
    parser: intentParser,
  });

  const facade = new MasterOrchestratorFacade({
    workspaceRoot,
    policyEngine: policy,
    memoryManager: memory,
    secretProvider,
    agentRegistry: registry,
    supervisor,
    executionOrchestrator,
    sessionManager,
    appContextResolver,
    commandRouter,
    eventStream,
    planPresenter,
    approvalHandler,
    outputRenderer,
    p13Service: p13,
    assetRegistry,
    assetImporter,
    assetExecutor,
  });
  facadeHolder.current = facade;

  if (options.sessionId) {
    const session = await sessionManager.getOrCreateSession(options.sessionId);
    eventStream.emit({
      type: 'session_started',
      sessionId: session.sessionId,
      message: `Initialized APE runtime session "${session.sessionId}"`,
      data: {
        workspaceRoot,
        activeApplicationId: session.activeApplicationId ?? null,
      },
    });
  }

  return {
    workspaceRoot,
    policy,
    memory,
    secretProvider,
    registry,
    supervisor,
    executionOrchestrator,
    assetRegistry,
    assetImporter,
    assetExecutor,
    sessionManager,
    appContextResolver,
    commandRegistry,
    intentParser,
    commandRouter,
    eventStream,
    planPresenter,
    approvalHandler,
    outputRenderer,
    p13,
    facade,
    executeInput: (rawInput, opts = {}) =>
      facade.executeInput(rawInput, {
        sessionId: opts.sessionId ?? options.sessionId,
        mode: opts.mode ?? (options.mode === 'interactive' ? 'interactive' : 'non_interactive'),
        ...opts,
      }),
    dispose: async () => {
      const activeId = facade.getActiveOrchestrationId();
      if (activeId) {
        await facade
          .cancelOrchestration(activeId, 'Runtime disposed', options.sessionId)
          .catch(() => undefined);
      }
      eventStream.clear();
    },
  };
}
