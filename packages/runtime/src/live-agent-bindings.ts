import { readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION, type AgentRegistry } from '@ape/agents';
import {
  ApiVerificationEngine,
  ApplicationDiscoveryService,
  AuthProfileStore,
  AuthorizedAuthTrafficObserver,
  ConsolidatedReportBuilder,
  CorrelationPlanStore,
  DeterministicLoadExecutionAdapter,
  JourneyCatalogStore,
  LocalJMeterExecutionAdapter,
  LocalK6ExecutionAdapter,
  PerformanceAssetExecutor,
  PerformanceAssetImporter,
  PerformanceAssetRegistry,
  PerformanceIntelligenceStore,
  TokenLifecycleManager,
  WorkloadAndScriptStore,
  analyzeAuthenticationProfile,
  analyzeJourneys,
  analyzePerformanceRun,
  buildCorrelationPlan,
  buildWorkloadProfile,
  compareAgainstBaseline,
  computeWorkloadPeakMetrics,
  detectPerformanceScriptEngine,
  enforceWorkloadSafetyPolicy,
  validateCorrelationPlan,
  validateJourneyIR,
  type ExecutionOrchestrator,
  type LoadExecutionAdapter,
} from '@ape/integrations';
import {
  loadSanitizedAuthProfile,
  saveSanitizedAuthProfile,
  type LocalMemoryManager,
} from '@ape/memory';
import {
  calculateWorkloadExecutionBudget,
  parseDurationToSeconds,
  redactSensitiveText,
  redactUnknownValue,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  ApiVerificationReportSchema,
  ApeError,
  DiscoveryBundleSchema,
  GeneratedScriptArtifactSchema,
  PerformanceAnalysisReportSchema,
  RegressionComparisonReportSchema,
  SanitizedAuthObservationSchema,
  ScriptValidationReportSchema,
  WorkloadModelSchema,
  safeReadText,
  type AgentBlocker,
  type AgentContext,
  type AgentFinding,
  type AgentTask,
  type ApiVerificationReport,
  type AssetEngineType,
  type AssetEnvironmentTarget,
  type AuthenticationProfile,
  type CorrelationPlan,
  type DiscoveryBundle,
  type EvidenceReference,
  type GeneratedScriptArtifact,
  type JourneyIR,
  type LoadEngine,
  type PerformanceAnalysisReport,
  type PerformanceTestType,
  type RecommendedNextAction,
  type RegressionComparisonReport,
  type SanitizedAuthObservation,
  type ValidatedAgentResult,
  type WorkloadModel,
} from '@ape/shared';
import type { ApplicationContextResolver } from './app-context-resolver.js';
import type { ApprovalInteractionHandler } from './approval-handler.js';
import type { RuntimeEventStream } from './event-stream.js';

export interface LiveRuntimeAgentDependencies {
  readonly workspaceRoot: string;
  readonly policyEngine: PolicyEngine;
  readonly memoryManager: LocalMemoryManager;
  readonly secretProvider: LocalSecretProvider;
  readonly appContextResolver: ApplicationContextResolver;
  readonly executionOrchestrator: ExecutionOrchestrator;
  readonly eventStream?: RuntimeEventStream;
  readonly approvalHandler?: ApprovalInteractionHandler;
  readonly assetRegistry?: PerformanceAssetRegistry;
  readonly assetImporter?: PerformanceAssetImporter;
  readonly assetExecutor?: PerformanceAssetExecutor;
  readonly defaultExecutionMode?: 'deterministic' | 'local' | 'local_k6' | 'local_jmeter';
  readonly defaultEngine?: LoadEngine;
}

function nowIso(): string {
  return new Date().toISOString();
}

function throwIfAborted(signal: AbortSignal, stage: string): void {
  if (signal.aborted) {
    throw new ApeError({
      code: 'TASK_ABORTED',
      message: `Task aborted during ${stage}`,
      details: { stage },
    });
  }
}

function getStringInput(task: AgentTask, key: string): string | undefined {
  const val = task.input[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function getNumberInput(task: AgentTask, key: string): number | undefined {
  const val = task.input[key];
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function getBooleanInput(task: AgentTask, key: string): boolean | undefined {
  const val = task.input[key];
  if (typeof val === 'boolean') {
    return val;
  }
  if (val === 'true') return true;
  if (val === 'false') return false;
  return undefined;
}

export { parseDurationToSeconds };

function resolveAppId(task: AgentTask, context: AgentContext): string {
  const candidate =
    task.applicationId ??
    context.applicationId ??
    getStringInput(task, 'applicationId') ??
    getStringInput(task, 'app');
  if (!candidate) {
    throw new ApeError({
      code: 'MISSING_APPLICATION_CONTEXT',
      message: `Task "${task.id}" requires an applicationId in task or session context.`,
    });
  }
  return candidate;
}

function emitTaskEvent(
  deps: LiveRuntimeAgentDependencies,
  context: AgentContext,
  task: AgentTask,
  agentId: string,
  type: 'task_started' | 'task_progress' | 'task_completed' | 'task_failed',
  message: string,
  data?: Record<string, unknown>,
): void {
  deps.eventStream?.emit({
    type,
    orchestrationId: context.orchestrationId,
    taskId: task.id,
    agentId,
    message,
    ...(data ? { data } : {}),
  });
}

function buildResult(params: {
  task: AgentTask;
  agentId: string;
  status: ValidatedAgentResult['status'];
  startedAt: string;
  findings: AgentFinding[];
  evidence: EvidenceReference[];
  confidence: number;
  blockers?: AgentBlocker[];
  recommendedNextActions?: RecommendedNextAction[];
  memoryRecordIds?: string[];
  output: Record<string, unknown>;
  knownSecrets?: readonly string[];
}): ValidatedAgentResult {
  const completedAt = nowIso();
  const safeOutput = redactUnknownValue(params.output, params.knownSecrets ?? []).value;
  return AgentResultSchema.parse({
    taskId: params.task.id,
    agentId: params.agentId,
    status: params.status,
    findings: params.findings,
    evidence: params.evidence,
    confidence: params.confidence,
    blockers: params.blockers ?? [],
    missingInformation: [],
    investigationRequests: [],
    recommendedCapabilities: [],
    recommendedNextActions: params.recommendedNextActions ?? [],
    ...(params.memoryRecordIds ? { memoryRecordIds: params.memoryRecordIds } : {}),
    output:
      safeOutput && typeof safeOutput === 'object' && !Array.isArray(safeOutput)
        ? (safeOutput as Record<string, unknown>)
        : {},
    timestamps: {
      startedAt: params.startedAt,
      completedAt,
      durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(params.startedAt)),
    },
  });
}

async function loadDiscoveryBundle(
  workspaceRoot: string,
  appId: string,
): Promise<DiscoveryBundle | null> {
  const raw = await safeReadText(
    join(resolve(workspaceRoot), 'artifacts', appId, 'discovery', 'discovery-bundle.json'),
  );
  if (raw === null) {
    return null;
  }
  return DiscoveryBundleSchema.parse(JSON.parse(raw));
}

async function loadApiVerificationReport(
  workspaceRoot: string,
  appId: string,
): Promise<ApiVerificationReport | null> {
  const raw = await safeReadText(
    join(
      resolve(workspaceRoot),
      'artifacts',
      appId,
      'verification',
      'api-verification-report.json',
    ),
  );
  if (raw === null) {
    return null;
  }
  return ApiVerificationReportSchema.parse(JSON.parse(raw));
}

async function loadLatestWorkload(
  workspaceRoot: string,
  appId: string,
  preferredId?: string,
): Promise<WorkloadModel | null> {
  const store = new WorkloadAndScriptStore(workspaceRoot);
  if (preferredId) {
    const exact = await store.loadWorkload(appId, preferredId);
    if (exact) return exact;
  }
  const dir = store.getWorkloadsDir(appId);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return null;
  }
  const models: WorkloadModel[] = [];
  for (const file of files) {
    if (!file.endsWith('.workload.json')) continue;
    const raw = await safeReadText(join(dir, file));
    if (!raw) continue;
    const parsed = WorkloadModelSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      models.push(parsed.data);
    }
  }
  models.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return models[0] ?? null;
}

async function loadLatestGeneratedScript(
  workspaceRoot: string,
  appId: string,
  preferredEngine?: LoadEngine,
): Promise<GeneratedScriptArtifact | null> {
  const engines: LoadEngine[] = preferredEngine ? [preferredEngine] : ['k6', 'jmeter'];
  const artifacts: GeneratedScriptArtifact[] = [];
  for (const engine of engines) {
    const baseDir = join(resolve(workspaceRoot), 'artifacts', appId, 'scripts', engine);
    let versions: string[];
    try {
      versions = await readdir(baseDir);
    } catch {
      continue;
    }
    for (const ver of versions) {
      const verDir = join(baseDir, ver);
      let files: string[];
      try {
        files = await readdir(verDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.manifest.json')) continue;
        const raw = await safeReadText(join(verDir, file));
        if (!raw) continue;
        const parsed = GeneratedScriptArtifactSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          artifacts.push(parsed.data);
        }
      }
    }
  }
  artifacts.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  return artifacts[0] ?? null;
}

async function loadLatestPerformanceAnalysis(
  workspaceRoot: string,
  appId: string,
): Promise<PerformanceAnalysisReport | null> {
  const reportsDir = join(resolve(workspaceRoot), 'artifacts', appId, 'reports');
  let files: string[];
  try {
    files = await readdir(reportsDir);
  } catch {
    return null;
  }
  const reports: PerformanceAnalysisReport[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const raw = await safeReadText(join(reportsDir, file));
    if (!raw) continue;
    const parsed = PerformanceAnalysisReportSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      reports.push(parsed.data);
    }
  }
  reports.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  return reports[0] ?? null;
}

async function loadLatestRegressionComparison(
  workspaceRoot: string,
  appId: string,
  preferredRunId?: string,
): Promise<RegressionComparisonReport | null> {
  const reportsDir = join(resolve(workspaceRoot), 'artifacts', appId, 'reports');
  let files: string[];
  try {
    files = await readdir(reportsDir);
  } catch {
    return null;
  }
  const comparisons: RegressionComparisonReport[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const raw = await safeReadText(join(reportsDir, file));
    if (!raw) continue;
    try {
      const parsed = RegressionComparisonReportSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        comparisons.push(parsed.data);
      }
    } catch {
      // Ignore non-JSON or unrelated report files
    }
  }
  comparisons.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  if (preferredRunId) {
    const exact = comparisons.find((c) => c.candidateRunId === preferredRunId);
    if (exact) return exact;
  }
  return comparisons[0] ?? null;
}

async function readActualScriptValidationPassed(
  workspaceRoot: string,
  generatedScript: GeneratedScriptArtifact | null,
): Promise<boolean | undefined> {
  if (!generatedScript) {
    return undefined;
  }
  const absScriptPath = isAbsolute(generatedScript.filePath)
    ? generatedScript.filePath
    : resolve(workspaceRoot, generatedScript.filePath);
  const validationPath = `${absScriptPath}.validation.json`;
  const raw = await safeReadText(validationPath);
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed = ScriptValidationReportSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return parsed.data.valid;
    }
  } catch {
    // Malformed validation report cannot be trusted as valid
  }
  return false;
}

async function loadAuthProfile(
  workspaceRoot: string,
  memory: AgentContext['memory'],
  appId: string,
): Promise<AuthenticationProfile | null> {
  const store = new AuthProfileStore(workspaceRoot);
  const fromDisk = await store.loadProfile(appId);
  if (fromDisk) {
    return fromDisk;
  }
  return loadSanitizedAuthProfile(memory, appId);
}

const SYNTHETIC_DEFAULT_AUTH_ENV_KEYS = new Set<string>([
  'APE_AUTH_USERNAME',
  'APE_AUTH_PASSWORD',
  'APE_AUTH_CLIENT_ID',
  'APE_AUTH_CLIENT_SECRET',
  'APE_AUTH_API_KEY',
]);

async function buildLiveAuthCallbacks(params: {
  workspaceRoot: string;
  deps: LiveRuntimeAgentDependencies;
  memory: AgentContext['memory'];
  appId: string;
  baseUrl: string;
  credentialProfileName?: string;
  sessionKeyPrefix: string;
}): Promise<{
  authProfile: AuthenticationProfile | null;
  resolveAuthHeaders?: () => Promise<Record<string, string>>;
  onAuthUnauthorized?: () => Promise<Record<string, string>>;
}> {
  const authProfile = await loadAuthProfile(params.workspaceRoot, params.memory, params.appId);
  if (!authProfile || authProfile.primaryMechanism === 'none') {
    return { authProfile };
  }

  let resolvedCtx = await params.deps.appContextResolver.resolveApplicationContext({
    applicationId: params.appId,
    ...(params.credentialProfileName
      ? { credentialProfileName: params.credentialProfileName }
      : {}),
  });

  if (params.credentialProfileName && !resolvedCtx.credentialProfile) {
    throw new ApeError({
      code: 'AUTH_FAIL_CLOSED',
      message: `Credential profile "${params.credentialProfileName}" was requested for application "${params.appId}" but does not exist.`,
      details: {
        applicationId: params.appId,
        credentialProfileName: params.credentialProfileName,
      },
    });
  }

  // If no explicit profile was passed and app.credentialProfileName wasn't set,
  // check for a credential profile explicitly scoped to this applicationId.
  if (!resolvedCtx.credentialProfile && !params.credentialProfileName) {
    const allProfiles = await params.deps.appContextResolver.listCredentialProfiles();
    const appScoped = allProfiles.find((p) => p.applicationId === params.appId);
    if (appScoped) {
      resolvedCtx = await params.deps.appContextResolver.resolveApplicationContext({
        applicationId: params.appId,
        credentialProfileName: appScoped.profileName,
      });
    }
  }

  const credProfile = resolvedCtx.credentialProfile;
  const profileRefs = credProfile ? Object.values(credProfile.secretRefs) : [];

  let effectiveRefs: AuthenticationProfile['requiredSecretRefs'];
  if (profileRefs.length > 0) {
    // Authoritative configured credential profile refs take precedence over auto-synthesized env placeholders.
    effectiveRefs = profileRefs;
  } else {
    // Filter out auto-synthesized env placeholders unless actually configured in the environment.
    const configuredProfileRefs = authProfile.requiredSecretRefs.filter((ref) => {
      if (ref.source !== 'env') {
        return true;
      }
      if (!SYNTHETIC_DEFAULT_AUTH_ENV_KEYS.has(ref.key)) {
        return true;
      }
      const envVal = process.env[ref.key];
      return typeof envVal === 'string' && envVal.length > 0;
    });
    if (configuredProfileRefs.length === 0) {
      // No credentials have been configured for this app yet; stay unauthenticated for passive discovery/baseline verification.
      return { authProfile };
    }
    effectiveRefs = configuredProfileRefs;
  }

  // Align mechanism with explicitly configured credential method when using static bearer_token / api_key / basic
  let effectiveProfile: AuthenticationProfile = {
    ...authProfile,
    requiredSecretRefs: effectiveRefs,
  };
  if (credProfile) {
    const hasStaticTokenRef = Boolean(credProfile.secretRefs['token']);
    const hasApiKeyRef = Boolean(credProfile.secretRefs['api_key']);
    if (credProfile.authMethod === 'bearer_token' && hasStaticTokenRef) {
      effectiveProfile = {
        ...effectiveProfile,
        primaryMechanism: 'bearer_jwt',
        authEndpoints: {
          ...effectiveProfile.authEndpoints,
          login: undefined,
          token: undefined,
        },
      };
    } else if (
      hasApiKeyRef &&
      !credProfile.secretRefs['username'] &&
      !hasStaticTokenRef &&
      effectiveProfile.primaryMechanism === 'api_key'
    ) {
      effectiveProfile = {
        ...effectiveProfile,
        primaryMechanism: 'api_key',
      };
    }
  }

  // Register resolved secret values with eventStream for redaction without leaking them
  for (const ref of effectiveRefs) {
    const handle = await params.deps.secretProvider.resolveRef(ref);
    const val = handle.revealForTransportOnly();
    if (val) {
      params.deps.eventStream?.addKnownSecret(val);
    }
  }

  const tlm = new TokenLifecycleManager({
    profile: effectiveProfile,
    policyEngine: params.deps.policyEngine,
    secretProvider: params.deps.secretProvider,
    baseUrl: params.baseUrl,
  });

  // Strict per-app/per-task isolated session key (prevents any cross-application leakage)
  const sessionKey = `${params.sessionKeyPrefix}:${params.appId}`;
  await tlm.authenticateSession(sessionKey);

  return {
    authProfile: effectiveProfile,
    resolveAuthHeaders: async () =>
      tlm.getAuthHeadersForRequest({ vuId: sessionKey, targetUrl: params.baseUrl }),
    onAuthUnauthorized: async () => {
      try {
        await tlm.refreshSession(sessionKey);
      } catch {
        await tlm.authenticateSession(sessionKey);
      }
      return tlm.getAuthHeadersForRequest({ vuId: sessionKey, targetUrl: params.baseUrl });
    },
  };
}

/**
 * Registers real, engine-backed specialist agents in `AgentRegistry` for `@ape/runtime`,
 * reusing `MasterSupervisor`, `PolicyEngine`, `LocalMemoryManager`, and `CheckpointManager`
 * with zero duplicate orchestration engines.
 */
export function registerLiveRuntimeAgents(
  registry: AgentRegistry,
  deps: LiveRuntimeAgentDependencies,
): void {
  const workspaceRoot = resolve(deps.workspaceRoot);

  // 1. Live Application Discovery & HTTP Exploration Agent
  const discoveryAgentId = 'live-discovery-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: discoveryAgentId,
      name: 'Live Application Discovery & Exploration Agent',
      version: '1.0.0',
      description:
        'Runs policy-guarded LiveHttpExplorer, OpenAPI, HAR, source, and browser discovery to map application surfaces and API inventories.',
      capabilities: [
        {
          id: 'application-discovery',
          name: 'Live Application Discovery',
          category: 'discovery',
          description: 'Multi-source read-only application and API discovery.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'live-exploration',
          name: 'Live HTTP Exploration',
          category: 'workflow_exploration',
          description: 'Bounded read-only HTTP crawling and API endpoint extraction.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'browser-exploration',
          name: 'Policy-Guarded Browser Exploration',
          category: 'workflow_exploration',
          description: 'Bounded read-only browser/HTTP exploration.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'application-topology',
          name: 'Application Topology Builder',
          category: 'discovery',
          description: 'Constructs application topology and endpoint inventory.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'discovery', 'exploration'],
      tags: ['p10', 'live-runtime', 'discovery'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'discovery:start');
      emitTaskEvent(
        deps,
        context,
        task,
        discoveryAgentId,
        'task_started',
        `Starting discovery for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const appReg = deps.appContextResolver.getApplicationRegistry();
      const app = await appReg.requireApplication(appId);

      await context.checkpoints.save(
        'discovery-init',
        { applicationId: appId, baseUrl: app.baseUrl },
        15,
      );
      throwIfAborted(context.abortSignal, 'discovery:before-explore');

      const maxPages = getNumberInput(task, 'maxPages') ?? getNumberInput(task, 'max-pages');
      const maxDepth = getNumberInput(task, 'maxDepth') ?? getNumberInput(task, 'max-depth');
      const seedPaths = Array.isArray(task.input['seedPaths'])
        ? task.input['seedPaths'].filter((v): v is string => typeof v === 'string')
        : undefined;

      const discoveryService = new ApplicationDiscoveryService({
        workspaceRoot,
        policyEngine: deps.policyEngine,
        appRegistry: appReg,
        secretProvider: deps.secretProvider,
      });

      const liveAuth = await buildLiveAuthCallbacks({
        workspaceRoot,
        deps,
        memory: context.memory,
        appId: app.id,
        baseUrl: app.baseUrl,
        credentialProfileName: getStringInput(task, 'profile') ?? app.credentialProfileName,
        sessionKeyPrefix: `discovery-${task.id}`,
      });

      emitTaskEvent(
        deps,
        context,
        task,
        discoveryAgentId,
        'task_progress',
        `Exploring "${app.id}" at ${app.baseUrl} (read-only${liveAuth.resolveAuthHeaders ? ', authenticated' : ''})`,
      );

      const discoveryResult = await discoveryService.runDiscovery({
        applicationId: app.id,
        environment: getStringInput(task, 'environment') ?? app.environment,
        includeLiveHttpExploration: getBooleanInput(task, 'includeLiveHttpExploration') ?? true,
        includeBrowserExploration: getBooleanInput(task, 'includeBrowserExploration') ?? false,
        explorationBoundary: {
          ...(app.explorationBoundaries ?? {}),
          ...(maxPages !== undefined ? { maxPages } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          readOnly: true,
        },
        ...(liveAuth.resolveAuthHeaders ? { resolveAuthHeaders: liveAuth.resolveAuthHeaders } : {}),
        ...(liveAuth.onAuthUnauthorized ? { onAuthUnauthorized: liveAuth.onAuthUnauthorized } : {}),
        ...(seedPaths ? { seedPaths } : {}),
      });

      throwIfAborted(context.abortSignal, 'discovery:post-explore');
      await context.checkpoints.save(
        'discovery-complete',
        {
          applicationId: appId,
          endpointsCount: discoveryResult.bundle.endpointInventory.endpoints.length,
          pagesVisited: discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0,
        },
        85,
      );

      const endpointsCount = discoveryResult.bundle.endpointInventory.endpoints.length;
      const authObsCount = discoveryResult.authObservations?.length ?? 0;

      await context.memory.putJson({
        id: `live-discovery-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Live Discovery Summary (${appId})`,
        tags: ['p10', 'discovery', 'live-exploration'],
        content: {
          applicationId: appId,
          environment: discoveryResult.bundle.environment,
          baseUrl: discoveryResult.bundle.endpointInventory.baseUrl,
          endpointsCount,
          sources: discoveryResult.bundle.endpointInventory.discoveredFrom,
          primaryAuthStrategy: discoveryResult.bundle.authModel.primaryStrategy,
          pagesVisited: discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0,
          formsDiscovered: discoveryResult.liveExplorationCoverage?.formsDiscovered ?? 0,
          bundleFile: discoveryResult.artifactPaths.bundleFile,
        },
        confidence: 0.92,
      });

      if (authObsCount > 0 && discoveryResult.authObservations) {
        await context.memory.putJson({
          id: `live-auth-observations-${appId}`,
          applicationId: appId,
          category: 'applications',
          title: `Sanitized Auth Observations (${appId})`,
          tags: ['p10', 'auth-observations'],
          content: {
            applicationId: appId,
            observations: discoveryResult.authObservations,
          },
          confidence: 0.9,
        });
      }

      await context.checkpoints.save('discovery-persisted', { endpointsCount, authObsCount }, 100);

      const hasAuthSignals =
        authObsCount > 0 ||
        discoveryResult.bundle.authModel.primaryStrategy !== 'none' ||
        discoveryResult.bundle.endpointInventory.endpoints.some((e) => e.requiresAuth);

      const recommendedNextActions: RecommendedNextAction[] = [];
      if (hasAuthSignals && getBooleanInput(task, 'skipRecommendations') !== true) {
        recommendedNextActions.push({
          actionId: `act-auth-from-disc-${task.id}`,
          title: `Analyze authentication flows for ${appId}`,
          requiredCapability: 'authentication-intelligence',
          rationale: `Discovery observed authentication signals (${authObsCount} sanitized auth observation(s), strategy=${discoveryResult.bundle.authModel.primaryStrategy}).`,
          priority: 8,
          input: {
            applicationId: appId,
            environment: discoveryResult.bundle.environment,
          },
        });
      }

      emitTaskEvent(
        deps,
        context,
        task,
        discoveryAgentId,
        'task_completed',
        `Discovered ${endpointsCount} endpoint(s) across ${discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0} page(s) for "${appId}"`,
      );

      return buildResult({
        task,
        agentId: discoveryAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-disc-${task.id}`,
            category: 'application-discovery',
            summary: `Discovered ${endpointsCount} endpoint(s) and ${discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0} page(s) for "${appId}"`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'endpointCount',
            value: endpointsCount,
            details: {
              pagesVisited: discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0,
              formsDiscovered: discoveryResult.liveExplorationCoverage?.formsDiscovered ?? 0,
              authSignalsDetected: hasAuthSignals,
            },
          },
        ],
        evidence: discoveryResult.bundle.evidence,
        confidence: 0.92,
        recommendedNextActions,
        output: {
          applicationId: appId,
          endpointsCount,
          pagesVisited: discoveryResult.liveExplorationCoverage?.pagesVisited ?? 0,
          formsDiscovered: discoveryResult.liveExplorationCoverage?.formsDiscovered ?? 0,
          authSignalsDetected: hasAuthSignals,
          authObservationsCount: authObsCount,
          bundleFile: discoveryResult.artifactPaths.bundleFile,
          endpointsFile: discoveryResult.artifactPaths.endpointsFile,
        },
      });
    },
    { replace: true },
  );

  // 2. Live Authentication Intelligence Agent
  const authAgentId = 'live-auth-intelligence-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: authAgentId,
      name: 'Live Authentication Intelligence Agent',
      version: '1.0.0',
      description:
        'Observes sanitized auth traffic, OpenAPI security schemes, HAR traces, and credential availability to produce a secret-free AuthenticationProfile.',
      capabilities: [
        {
          id: 'authentication-intelligence',
          name: 'Live Authentication Intelligence',
          category: 'discovery',
          description:
            'Analyzes auth mechanisms, token lifecycles, and endpoint auth dependencies.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'auth-discovery',
          name: 'Live Authentication Discovery',
          category: 'discovery',
          description: 'Discovers auth flows and stores sanitized AuthenticationProfile.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'authentication', 'security'],
      tags: ['p10', 'live-runtime', 'auth'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'auth:start');
      emitTaskEvent(
        deps,
        context,
        task,
        authAgentId,
        'task_started',
        `Starting authentication intelligence for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const appReg = deps.appContextResolver.getApplicationRegistry();
      const app = await appReg.requireApplication(appId);
      const environment = getStringInput(task, 'environment') ?? app.environment;
      const profileName = getStringInput(task, 'profile') ?? app.credentialProfileName;

      await context.checkpoints.save('auth-init', { applicationId: appId, environment }, 15);

      const observer = new AuthorizedAuthTrafficObserver({
        policyEngine: deps.policyEngine,
        appBaseUrl: app.baseUrl,
        allowedAuthOrigins: app.authProfile?.allowedAuthOrigins,
      });

      const observations: SanitizedAuthObservation[] = [];

      // Collect sanitized observations from task input
      if (Array.isArray(task.input['authObservations'])) {
        for (const item of task.input['authObservations']) {
          const parsed = SanitizedAuthObservationSchema.safeParse(item);
          if (parsed.success) {
            observations.push(parsed.data);
          }
        }
      }

      // Collect sanitized observations persisted by LiveHttpExplorer
      const storedObsRec = await context.memory.get({
        category: 'applications',
        id: `live-auth-observations-${appId}`,
        applicationId: appId,
      });
      if (storedObsRec && Array.isArray(storedObsRec.content['observations'])) {
        for (const item of storedObsRec.content['observations']) {
          const parsed = SanitizedAuthObservationSchema.safeParse(item);
          if (parsed.success) {
            observations.push(parsed.data);
          }
        }
      }

      // Observe OpenAPI if configured or explicitly supplied
      const openApiPath =
        getStringInput(task, 'openApiPath') ?? app.openApiPath ?? app.openApiSpecPath;
      if (openApiPath) {
        const rawSpec = await safeReadText(resolve(workspaceRoot, openApiPath));
        if (rawSpec) {
          const parsedSpec = JSON.parse(rawSpec) as Record<string, unknown>;
          observations.push(...observer.observeOpenApi(parsedSpec, app.baseUrl));
        }
      }

      // Observe HAR files if configured or explicitly supplied
      const inputHar = getStringInput(task, 'harPath');
      const harPaths = inputHar ? [inputHar] : (app.harPaths ?? []);
      for (const hp of harPaths) {
        const rawHar = await safeReadText(resolve(workspaceRoot, hp));
        if (rawHar) {
          observations.push(...observer.observeHar(JSON.parse(rawHar)));
        }
      }

      // Observe discovery bundle browser trace if present
      const discoveryBundle = await loadDiscoveryBundle(workspaceRoot, appId);
      if (discoveryBundle?.browserTrace) {
        observations.push(...observer.observeBrowserTrace(discoveryBundle.browserTrace));
      }

      throwIfAborted(context.abortSignal, 'auth:before-analyze');
      await context.checkpoints.save(
        'auth-observed',
        { observationCount: observations.length },
        55,
      );

      // Check credential availability (strictly masked/redacted!)
      const resolvedCtx = await deps.appContextResolver.resolveApplicationContext({
        applicationId: appId,
        ...(profileName ? { credentialProfileName: profileName } : {}),
      });
      const requiredSecretRefs = resolvedCtx.credentialProfile
        ? Object.values(resolvedCtx.credentialProfile.secretRefs)
        : (app.secretRefs ?? []);

      const profile = analyzeAuthenticationProfile({
        applicationId: appId,
        baseUrl: app.baseUrl,
        environment,
        observations,
        ...(discoveryBundle?.endpointInventory
          ? { endpointInventory: discoveryBundle.endpointInventory }
          : {}),
        ...(discoveryBundle?.authModel ? { authFlowModel: discoveryBundle.authModel } : {}),
        allowedOrigins: [
          new URL(app.baseUrl).origin,
          ...(app.authProfile?.allowedAuthOrigins ?? []),
        ],
        ...(requiredSecretRefs.length > 0 ? { requiredSecretRefs } : {}),
      });

      const store = new AuthProfileStore(workspaceRoot);
      const profileFilePath = await store.saveProfile(profile);
      const memoryRecord = await saveSanitizedAuthProfile(context.memory, profile);

      await context.checkpoints.save(
        'auth-persisted',
        { profileId: profile.id, primaryMechanism: profile.primaryMechanism },
        100,
      );

      const protectedCount = profile.endpointDependencies.filter((d) => d.requiresAuth).length;
      const existingJourneyCatalog = await new JourneyCatalogStore(workspaceRoot).loadCatalog(
        appId,
      );
      const recommendedNextActions: RecommendedNextAction[] =
        existingJourneyCatalog && existingJourneyCatalog.journeys.length > 0
          ? [
              {
                actionId: `act-corr-from-auth-${task.id}`,
                title: `Run auth-aware correlation analysis for ${appId}`,
                requiredCapability: 'correlation-analysis',
                rationale: `AuthenticationProfile (${profile.primaryMechanism}) is persisted and ready for correlation planning.`,
                priority: 8,
                input: {
                  applicationId: appId,
                  environment,
                  authProfileId: profile.id,
                },
              },
            ]
          : [];

      emitTaskEvent(
        deps,
        context,
        task,
        authAgentId,
        'task_completed',
        `Analyzed authentication for "${appId}": mechanism=${profile.primaryMechanism}, tokens=${profile.tokens.length}, protectedEndpoints=${protectedCount}`,
      );

      return buildResult({
        task,
        agentId: authAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-auth-${task.id}`,
            category: 'authentication-intelligence',
            summary: `Primary auth mechanism "${profile.primaryMechanism}" (${profile.tokens.length} token(s), ${protectedCount} protected endpoint(s))`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'primaryAuthMechanism',
            value: profile.primaryMechanism,
            details: {
              profileId: profile.id,
              detectedMechanisms: profile.detectedMechanisms,
              credentialProfileAvailable: resolvedCtx.credentialAvailability?.available ?? null,
              missingCredentialKeys: resolvedCtx.credentialAvailability?.missingKeys ?? [],
            },
          },
        ],
        evidence: [
          ...profile.evidence,
          {
            id: `ev-auth-file-${task.id}`,
            type: 'artifact_file',
            source: authAgentId,
            path: profileFilePath,
            summary: `Persisted sanitized AuthenticationProfile to ${profileFilePath}`,
            capturedAt: nowIso(),
          },
        ],
        confidence:
          observations.length === 0 && !discoveryBundle
            ? Math.min(profile.confidence, 0.35)
            : profile.confidence,
        recommendedNextActions,
        output: {
          applicationId: appId,
          profileId: profile.id,
          primaryMechanism: profile.primaryMechanism,
          detectedMechanisms: profile.detectedMechanisms,
          tokenCount: profile.tokens.length,
          protectedEndpointCount: protectedCount,
          authEndpoints: profile.authEndpoints,
          credentialAvailability: resolvedCtx.credentialAvailability
            ? {
                profileName: resolvedCtx.credentialAvailability.profileName,
                available: resolvedCtx.credentialAvailability.available,
                missingKeys: resolvedCtx.credentialAvailability.missingKeys,
              }
            : null,
          profileFilePath,
          memoryRecordId: memoryRecord.id,
        },
      });
    },
    { replace: true },
  );

  // 3. Live API Verification & Intelligence Agent
  const apiAgentId = 'live-api-verification-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: apiAgentId,
      name: 'Live API Verification & Intelligence Agent',
      version: '1.0.0',
      description:
        'Executes policy-guarded 8-category risk-classified API verification (auto read-only vs approval-gated mutating) and persists ApiVerificationReport.',
      capabilities: [
        {
          id: 'api-verification',
          name: '8-Category API Verification',
          category: 'discovery',
          description:
            'Verifies discovered API endpoints across 8 categories with risk classification.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'api-intelligence',
          name: 'Live API Intelligence',
          category: 'discovery',
          description: 'Deduplicates API inventory and verifies safe endpoints.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'api', 'verification'],
      tags: ['p10', 'live-runtime', 'api'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 90000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'api-verify:start');
      emitTaskEvent(
        deps,
        context,
        task,
        apiAgentId,
        'task_started',
        `Starting API verification for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const app = await deps.appContextResolver.getApplicationRegistry().requireApplication(appId);

      let bundle = await loadDiscoveryBundle(workspaceRoot, appId);
      if (!bundle || bundle.endpointInventory.endpoints.length === 0) {
        // Auto-run lightweight live HTTP discovery if no discovery bundle exists yet
        const disc = new ApplicationDiscoveryService({
          workspaceRoot,
          policyEngine: deps.policyEngine,
          appRegistry: deps.appContextResolver.getApplicationRegistry(),
          secretProvider: deps.secretProvider,
        });
        const run = await disc.runDiscovery({
          applicationId: appId,
          environment: app.environment,
          includeLiveHttpExploration: true,
          includeBrowserExploration: false,
        });
        bundle = run.bundle;
      }

      throwIfAborted(context.abortSignal, 'api-verify:before-verify');
      await context.checkpoints.save(
        'api-verify-loaded',
        { endpointCount: bundle.endpointInventory.endpoints.length },
        30,
      );

      const allowMutations = getBooleanInput(task, 'allowMutations') === true;
      let approvedBy = task.approvedBy ?? getStringInput(task, 'approvedBy');
      let readOnlyMode = !allowMutations;

      if (allowMutations && !approvedBy && deps.approvalHandler) {
        const decision = await deps.approvalHandler.requestApproval({
          requestId: `apr-api-${task.id}`,
          orchestrationId: context.orchestrationId,
          taskId: task.id,
          action: 'api_mutating_verification',
          summary: `Approve controlled mutating API verification against "${app.id}" (${app.baseUrl})`,
          riskLevel: 'high',
          targetUrl: app.baseUrl,
          details: { applicationId: app.id },
        });
        if (decision.approved && decision.approvedBy) {
          approvedBy = decision.approvedBy;
        } else {
          readOnlyMode = true;
        }
      }

      const liveAuth = await buildLiveAuthCallbacks({
        workspaceRoot,
        deps,
        memory: context.memory,
        appId: app.id,
        baseUrl: app.baseUrl,
        credentialProfileName: getStringInput(task, 'profile') ?? app.credentialProfileName,
        sessionKeyPrefix: `api-verify-${task.id}`,
      });

      const engine = new ApiVerificationEngine(deps.policyEngine, deps.secretProvider);
      const runOutput = await engine.verifyEndpoints({
        applicationId: appId,
        environment: getStringInput(task, 'environment') ?? app.environment,
        targetBaseUrl: app.baseUrl,
        endpoints: bundle.endpointInventory.endpoints,
        readOnlyMode,
        ...(approvedBy ? { approvedBy } : {}),
        ...(app.secretRefs ? { secretRefs: app.secretRefs } : {}),
        ...(liveAuth.resolveAuthHeaders ? { resolveAuthHeaders: liveAuth.resolveAuthHeaders } : {}),
        ...(liveAuth.onAuthUnauthorized ? { onAuthUnauthorized: liveAuth.onAuthUnauthorized } : {}),
        workspaceRoot,
        persistReport: true,
      });

      throwIfAborted(context.abortSignal, 'api-verify:post-verify');
      await context.checkpoints.save(
        'api-verify-complete',
        { reportId: runOutput.report.id, summary: runOutput.report.summary },
        100,
      );

      await context.memory.putJson({
        id: `api-verification-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `API Verification Report (${appId})`,
        tags: ['p10', 'api-verification', readOnlyMode ? 'read-only' : 'mutating-approved'],
        content: {
          reportId: runOutput.report.id,
          applicationId: appId,
          readOnlyMode: runOutput.report.readOnlyMode,
          summary: runOutput.report.summary,
          reportFilePath: runOutput.reportFilePath ?? null,
        },
        confidence: 0.94,
      });

      emitTaskEvent(
        deps,
        context,
        task,
        apiAgentId,
        'task_completed',
        `API verification finished for "${appId}": verified=${runOutput.report.summary.verified}, failed=${runOutput.report.summary.failed}, blocked=${runOutput.report.summary.blocked}`,
      );

      return buildResult({
        task,
        agentId: apiAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-apiver-${task.id}`,
            category: 'api-verification',
            summary: `Verified ${runOutput.report.summary.verified}/${runOutput.report.summary.totalEndpoints} endpoint(s) (failed=${runOutput.report.summary.failed}, blocked=${runOutput.report.summary.blocked}, review=${runOutput.report.summary.requiresReview})`,
            severity: runOutput.report.summary.failed > 0 ? 'medium' : 'info',
            subject: `app:${appId}`,
            attribute: 'apiVerificationSummary',
            value: runOutput.report.summary,
            details: { reportId: runOutput.report.id, readOnlyMode },
          },
        ],
        evidence: [
          {
            id: `ev-apiver-${task.id}`,
            type: 'artifact_file',
            source: apiAgentId,
            ...(runOutput.reportFilePath ? { path: runOutput.reportFilePath } : {}),
            summary: `API verification report "${runOutput.report.id}" (${runOutput.report.summary.verified} verified, ${runOutput.report.summary.blocked} blocked)`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.94,
        output: {
          applicationId: appId,
          reportId: runOutput.report.id,
          readOnlyMode: runOutput.report.readOnlyMode,
          summary: runOutput.report.summary,
          reportFilePath: runOutput.reportFilePath ?? null,
        },
      });
    },
    { replace: true },
  );

  // 4. Live Journey Modeling Agent
  const journeyAgentId = 'live-journey-modeling-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: journeyAgentId,
      name: 'Live Business Journey Modeling Agent',
      version: '1.0.0',
      description:
        'Synthesizes, validates, and persists canonical engine-independent Journey IR models.',
      capabilities: [
        {
          id: 'journey-modeling',
          name: 'Business Journey Modeling',
          category: 'journey_modeling',
          description: 'Analyzes discovery bundles into validated Journey IR models.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'journey-intelligence',
          name: 'Business Journey Intelligence',
          category: 'journey_modeling',
          description: 'Reconstructs and scores canonical business journeys.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'journey'],
      tags: ['p10', 'live-runtime', 'journey'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'journey:start');
      emitTaskEvent(
        deps,
        context,
        task,
        journeyAgentId,
        'task_started',
        `Modeling journeys for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const app = await deps.appContextResolver.getApplicationRegistry().requireApplication(appId);
      const bundle = await loadDiscoveryBundle(workspaceRoot, appId);

      if (!bundle) {
        return buildResult({
          task,
          agentId: journeyAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'DISCOVERY_BUNDLE_MISSING',
              reason: `No discovery bundle found for "${appId}". Run /explore or application-discovery first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'application-discovery',
            },
          ],
          output: { applicationId: appId },
        });
      }

      await context.checkpoints.save('journey-analyzing', { applicationId: appId }, 35);
      const catalog = analyzeJourneys({
        applicationId: appId,
        environment: bundle.environment,
        baseUrl: app.baseUrl,
        discoveryBundle: bundle,
        ...(bundle.browserTrace ? { browserTrace: bundle.browserTrace } : {}),
      });

      const validationReports = catalog.journeys.map((j) => validateJourneyIR(j));
      const store = new JourneyCatalogStore(workspaceRoot);
      const catalogFile = await store.saveCatalog(catalog);

      await context.memory.putJson({
        id: `journey-catalog-${appId}`,
        applicationId: appId,
        category: 'journeys',
        title: `Journey Catalog (${appId})`,
        tags: ['p10', 'journey-ir'],
        content: {
          applicationId: appId,
          journeyCount: catalog.journeys.length,
          journeyIds: catalog.journeys.map((j) => j.id),
          allValid: validationReports.every((r) => r.valid),
          catalogFile,
        },
        confidence: 0.91,
      });

      await context.checkpoints.save(
        'journey-complete',
        { journeyCount: catalog.journeys.length },
        100,
      );
      emitTaskEvent(
        deps,
        context,
        task,
        journeyAgentId,
        'task_completed',
        `Modeled ${catalog.journeys.length} Journey IR(s) for "${appId}"`,
      );

      return buildResult({
        task,
        agentId: journeyAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-jrn-${task.id}`,
            category: 'journey-modeling',
            summary: `Modeled ${catalog.journeys.length} canonical Journey IR(s) for "${appId}"`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'journeyCount',
            value: catalog.journeys.length,
            details: { journeyIds: catalog.journeys.map((j) => j.id) },
          },
        ],
        evidence: [
          {
            id: `ev-jrn-${task.id}`,
            type: 'artifact_file',
            source: journeyAgentId,
            path: catalogFile,
            summary: `Persisted JourneyCatalog with ${catalog.journeys.length} journey(s)`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.91,
        output: {
          applicationId: appId,
          journeyCount: catalog.journeys.length,
          journeyIds: catalog.journeys.map((j) => j.id),
          allValid: validationReports.every((r) => r.valid),
          catalogFile,
        },
      });
    },
    { replace: true },
  );

  // 5. Live Correlation Analysis Agent
  const correlationAgentId = 'live-correlation-analysis-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: correlationAgentId,
      name: 'Live Correlation & Parameterization Agent',
      version: '1.0.0',
      description:
        'Builds and validates auth-aware correlation plans (tokens, cookies, CSRF, entity IDs) for Journey IRs.',
      capabilities: [
        {
          id: 'correlation-analysis',
          name: 'Auth-Aware Correlation Analysis',
          category: 'correlation',
          description:
            'Plans dynamic value extraction/injection using AuthenticationProfile and Journey IR.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'parameterization',
          name: 'Test Data Parameterization',
          category: 'correlation',
          description: 'Plans parameterization and test data distribution rules.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'test-data-intelligence',
          name: 'Test Data Intelligence',
          category: 'correlation',
          description: 'Infers data dependencies and parameterization strategies.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'correlation'],
      tags: ['p10', 'live-runtime', 'correlation'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'correlation:start');
      emitTaskEvent(
        deps,
        context,
        task,
        correlationAgentId,
        'task_started',
        `Running correlation analysis for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const jStore = new JourneyCatalogStore(workspaceRoot);
      const catalog = await jStore.loadCatalog(appId);

      if (!catalog || catalog.journeys.length === 0) {
        return buildResult({
          task,
          agentId: correlationAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'JOURNEY_CATALOG_MISSING',
              reason: `No Journey IR catalog found for "${appId}". Run /journey-agent first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'journey-modeling',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const authProfile = await loadAuthProfile(workspaceRoot, context.memory, appId);
      const targetJourneyId = getStringInput(task, 'journey') ?? getStringInput(task, 'journeyId');
      const journeysToPlan = targetJourneyId
        ? catalog.journeys.filter((j) => j.id === targetJourneyId)
        : catalog.journeys;

      await context.checkpoints.save(
        'correlation-planning',
        { journeysCount: journeysToPlan.length, hasAuthProfile: Boolean(authProfile) },
        40,
      );

      const corrStore = new CorrelationPlanStore(workspaceRoot);
      const savedPlans: Array<{
        planId: string;
        journeyId: string;
        rulesCount: number;
        valid: boolean;
        filePath: string;
      }> = [];

      for (const journey of journeysToPlan) {
        throwIfAborted(context.abortSignal, `correlation:${journey.id}`);
        const plan = buildCorrelationPlan({
          journey,
          ...(authProfile ? { authProfile } : {}),
        });
        const validatedPlan = validateCorrelationPlan(plan, journey);
        const filePath = await corrStore.savePlan(validatedPlan);
        savedPlans.push({
          planId: validatedPlan.id,
          journeyId: journey.id,
          rulesCount: validatedPlan.rules.length,
          valid: validatedPlan.validationErrors.length === 0,
          filePath,
        });
      }

      await context.memory.putJson({
        id: `correlation-summary-${appId}`,
        applicationId: appId,
        category: 'correlations',
        title: `Correlation Plans (${appId})`,
        tags: ['p10', 'correlation', ...(authProfile ? ['auth-aware'] : [])],
        content: {
          applicationId: appId,
          authProfileId: authProfile?.id ?? null,
          plans: savedPlans,
        },
        confidence: 0.92,
      });

      await context.checkpoints.save('correlation-complete', { planCount: savedPlans.length }, 100);
      emitTaskEvent(
        deps,
        context,
        task,
        correlationAgentId,
        'task_completed',
        `Built ${savedPlans.length} correlation plan(s) for "${appId}" (authAware=${String(Boolean(authProfile))})`,
      );

      return buildResult({
        task,
        agentId: correlationAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-corr-${task.id}`,
            category: 'correlation-analysis',
            summary: `Generated ${savedPlans.length} correlation plan(s) for "${appId}" (authAware=${String(Boolean(authProfile))})`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'correlationPlansCount',
            value: savedPlans.length,
            details: { plans: savedPlans },
          },
        ],
        evidence: savedPlans.map((p) => ({
          id: `ev-corr-${p.planId}`,
          type: 'artifact_file' as const,
          source: correlationAgentId,
          path: p.filePath,
          summary: `CorrelationPlan "${p.planId}" with ${p.rulesCount} rule(s)`,
          capturedAt: nowIso(),
        })),
        confidence: 0.92,
        output: {
          applicationId: appId,
          authProfileId: authProfile?.id ?? null,
          plans: savedPlans,
        },
      });
    },
    { replace: true },
  );

  // 6. Live Workload Modeling Agent
  const workloadAgentId = 'live-workload-modeling-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: workloadAgentId,
      name: 'Live Workload Modeling Agent',
      version: '1.0.0',
      description:
        'Designs Load, Stress, Spike, and Endurance workload profiles with safety bounds and SLA thresholds.',
      capabilities: [
        {
          id: 'workload-modeling',
          name: 'Workload Profile Modeling',
          category: 'script_generation',
          description: 'Builds validated load/stress/spike/endurance workload models.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'workload-modelling',
          name: 'Workload Profile Modelling',
          category: 'script_generation',
          description: 'Builds validated workload models with safety bounds.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'workload'],
      tags: ['p10', 'live-runtime', 'workload'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'workload:start');
      emitTaskEvent(
        deps,
        context,
        task,
        workloadAgentId,
        'task_started',
        `Designing workload profile for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const app = await deps.appContextResolver.getApplicationRegistry().requireApplication(appId);
      const jStore = new JourneyCatalogStore(workspaceRoot);
      const catalog = await jStore.loadCatalog(appId);

      if (!catalog || catalog.journeys.length === 0) {
        return buildResult({
          task,
          agentId: workloadAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'JOURNEY_CATALOG_MISSING',
              reason: `No Journey IR catalog found for "${appId}". Run /journey-agent first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'journey-modeling',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const rawType = (
        getStringInput(task, 'testType') ??
        getStringInput(task, 'type') ??
        'load'
      ).toLowerCase();
      const testType: PerformanceTestType =
        rawType === 'stress' || rawType === 'spike' || rawType === 'endurance' ? rawType : 'load';

      const virtualUsers =
        getNumberInput(task, 'vus') ?? getNumberInput(task, 'virtualUsers') ?? 10;
      const approvedMaxVus =
        getNumberInput(task, 'maxVus') ??
        getNumberInput(task, 'max-vus') ??
        getNumberInput(task, 'approvedMaxVus');
      const targetRps = getNumberInput(task, 'rps') ?? getNumberInput(task, 'targetRps');
      const durationSeconds = parseDurationToSeconds(
        (task.input['duration'] as string | number | undefined) ??
          (task.input['durationSeconds'] as string | number | undefined),
      );
      const stressSteps = getNumberInput(task, 'step') ?? getNumberInput(task, 'stressSteps');

      const count = catalog.journeys.length;
      const baseWeight = Math.floor((100 / count) * 100) / 100;
      const remainder = Number((100 - baseWeight * count).toFixed(2));
      const journeyDistribution = catalog.journeys.map((j, idx) => ({
        journeyId: j.id,
        weightPct: idx === 0 ? Number((baseWeight + remainder).toFixed(2)) : baseWeight,
      }));

      await context.checkpoints.save('workload-building', { testType, virtualUsers }, 40);

      const explicitRampUpSeconds = getNumberInput(task, 'rampUpSeconds');
      const explicitRampDownSeconds = getNumberInput(task, 'rampDownSeconds');

      const workload = buildWorkloadProfile({
        applicationId: appId,
        environment: getStringInput(task, 'environment') ?? app.environment,
        testType,
        virtualUsers,
        ...(approvedMaxVus !== undefined ? { approvedMaxVus, peakVus: approvedMaxVus } : {}),
        ...(targetRps !== undefined ? { targetRps } : {}),
        ...(durationSeconds !== undefined ? { steadyStateSeconds: durationSeconds } : {}),
        ...(explicitRampUpSeconds !== undefined ? { rampUpSeconds: explicitRampUpSeconds } : {}),
        ...(explicitRampDownSeconds !== undefined
          ? { rampDownSeconds: explicitRampDownSeconds }
          : {}),
        ...(stressSteps !== undefined ? { stressSteps } : {}),
        journeyDistribution,
      });

      // Validate safety policy bounds; for design-only stress models without execution approval yet,
      // still enforce max VUs, max RPS, max duration, and domain allowlist.
      const approvedBy = task.approvedBy ?? getStringInput(task, 'approvedBy');
      const isDesignOnly = getBooleanInput(task, 'designOnly') === true;
      if (!isDesignOnly || testType !== 'stress' || approvedBy) {
        enforceWorkloadSafetyPolicy(workload, deps.policyEngine, {
          targetUrl: app.baseUrl,
          environment: workload.environment,
          ...(approvedBy
            ? { approvedBy }
            : isDesignOnly
              ? { approvedBy: 'design-validation' }
              : {}),
          ...(approvedMaxVus !== undefined ? { approvedMaxVus } : {}),
        });
      } else {
        enforceWorkloadSafetyPolicy(workload, deps.policyEngine, {
          targetUrl: app.baseUrl,
          environment: workload.environment,
          approvedBy: 'design-validation',
          ...(approvedMaxVus !== undefined ? { approvedMaxVus } : {}),
        });
      }

      const wlStore = new WorkloadAndScriptStore(workspaceRoot);
      const filePath = await wlStore.saveWorkload(workload);

      await context.memory.putJson({
        id: `workload-${workload.id}`,
        applicationId: appId,
        category: 'engineering',
        title: `Workload Profile: ${workload.name}`,
        tags: ['p10', 'workload', testType],
        content: workload as unknown as Record<string, unknown>,
        confidence: 0.94,
      });

      await context.checkpoints.save('workload-saved', { workloadId: workload.id }, 100);
      emitTaskEvent(
        deps,
        context,
        task,
        workloadAgentId,
        'task_completed',
        `Designed ${testType} workload "${workload.id}" (${workload.virtualUsers} VUs) for "${appId}"`,
      );

      return buildResult({
        task,
        agentId: workloadAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-wl-${task.id}`,
            category: 'workload-modeling',
            summary: `Created ${testType} workload "${workload.id}" (${workload.virtualUsers} VUs, ${workload.stages?.length ?? 0} stage(s))`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'workloadId',
            value: workload.id,
            details: {
              testType,
              virtualUsers: workload.virtualUsers,
              approvedMaxVus: workload.safetyBounds?.approvedMaxVus ?? null,
            },
          },
        ],
        evidence: [
          {
            id: `ev-wl-${task.id}`,
            type: 'artifact_file',
            source: workloadAgentId,
            path: filePath,
            summary: `Persisted WorkloadModel "${workload.id}"`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.94,
        output: {
          applicationId: appId,
          workloadId: workload.id,
          testType,
          virtualUsers: workload.virtualUsers,
          stages: workload.stages ?? [],
          filePath,
        },
      });
    },
    { replace: true },
  );

  // 7. Live Script Generation & Validation Agent
  const scriptAgentId = 'live-script-generation-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: scriptAgentId,
      name: 'Live Auth-Aware Script Generation Agent',
      version: '1.0.0',
      description:
        'Compiles auth-aware k6 and Apache JMeter scripts from Journey IR, CorrelationPlan, AuthenticationProfile, and WorkloadModel with zero hardcoded secrets.',
      capabilities: [
        {
          id: 'script-generation',
          name: 'Auth-Aware Script Generation',
          category: 'script_generation',
          description: 'Generates and validates k6 or JMeter scripts.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'script-validation',
          name: 'Generated Script Validation',
          category: 'script_generation',
          description:
            'Validates generated scripts for syntax, SHA-256, correlation completeness, and zero secrets.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'script-generation'],
      tags: ['p10', 'live-runtime', 'script-generation'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'script-gen:start');
      emitTaskEvent(
        deps,
        context,
        task,
        scriptAgentId,
        'task_started',
        `Generating load script for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const jStore = new JourneyCatalogStore(workspaceRoot);
      const catalog = await jStore.loadCatalog(appId);
      const journeyId = getStringInput(task, 'journeyId') ?? catalog?.journeys[0]?.id;
      const journey = journeyId ? await jStore.loadJourney(appId, journeyId) : null;

      if (!journey) {
        return buildResult({
          task,
          agentId: scriptAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'JOURNEY_IR_MISSING',
              reason: `No Journey IR found for "${appId}". Run /journey-agent first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'journey-modeling',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const workload = await loadLatestWorkload(
        workspaceRoot,
        appId,
        getStringInput(task, 'workloadId'),
      );
      if (!workload) {
        return buildResult({
          task,
          agentId: scriptAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'WORKLOAD_MODEL_MISSING',
              reason: `No WorkloadModel found for "${appId}". Run /workload-agent first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'workload-modeling',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const authProfile = await loadAuthProfile(workspaceRoot, context.memory, appId);
      const corrStore = new CorrelationPlanStore(workspaceRoot);
      let corrPlan = await corrStore.loadPlan(appId, journey.id);
      if (!corrPlan) {
        corrPlan = buildCorrelationPlan({
          journey,
          ...(authProfile ? { authProfile } : {}),
        });
        await corrStore.savePlan(corrPlan);
      }

      const rawExecMode = getStringInput(task, 'executionMode') ?? deps.defaultExecutionMode;
      const rawEngine = (
        getStringInput(task, 'engine') ??
        getStringInput(task, 'tool') ??
        (rawExecMode === 'local_jmeter'
          ? 'jmeter'
          : rawExecMode === 'local_k6'
            ? 'k6'
            : (deps.defaultEngine ?? 'k6'))
      ).toLowerCase();
      const engine: LoadEngine = rawEngine === 'jmeter' ? 'jmeter' : 'k6';
      const version = getStringInput(task, 'version') ?? 'v1';

      await context.checkpoints.save('script-compiling', { engine, workloadId: workload.id }, 45);

      const wlStore = new WorkloadAndScriptStore(workspaceRoot);
      const generated = await wlStore.generateAndPersistScript({
        journey,
        correlationPlan: corrPlan,
        workload,
        engine,
        version,
        ...(authProfile ? { authProfile } : {}),
      });

      await context.memory.putJson({
        id: `script-${generated.artifact.id}`,
        applicationId: appId,
        category: 'engineering',
        title: `Generated ${engine} Script (${appId})`,
        tags: ['p10', 'script', engine],
        content: {
          scriptId: generated.artifact.id,
          engine,
          filePath: generated.artifact.filePath,
          sha256: generated.artifact.sha256,
          workloadId: workload.id,
          journeyId: journey.id,
          authProfileId: authProfile?.id ?? null,
          validationPassed: generated.validation.valid,
        },
        confidence: 0.95,
      });

      await context.checkpoints.save(
        'script-validated',
        { scriptId: generated.artifact.id, valid: generated.validation.valid },
        100,
      );

      emitTaskEvent(
        deps,
        context,
        task,
        scriptAgentId,
        'task_completed',
        `Generated ${engine} script "${generated.artifact.fileName}" (valid=${String(generated.validation.valid)})`,
      );

      return buildResult({
        task,
        agentId: scriptAgentId,
        status: generated.validation.valid ? 'completed' : 'failed',
        startedAt,
        findings: [
          {
            id: `find-scr-${task.id}`,
            category: 'script-generation',
            summary: `Compiled ${engine} script "${generated.artifact.fileName}" (valid=${String(generated.validation.valid)}, secretsClean=${String(generated.validation.secretScanPassed)})`,
            severity: generated.validation.valid ? 'info' : 'high',
            subject: `app:${appId}`,
            attribute: 'generatedScriptPath',
            value: generated.artifact.filePath,
            details: {
              scriptId: generated.artifact.id,
              sha256: generated.artifact.sha256,
              validationErrors: generated.validation.errors,
            },
          },
        ],
        evidence: generated.artifact.evidence,
        confidence: 0.95,
        output: {
          applicationId: appId,
          scriptId: generated.artifact.id,
          engine,
          filePath: generated.artifact.filePath,
          sha256: generated.artifact.sha256,
          workloadId: workload.id,
          validationPassed: generated.validation.valid,
          secretScanPassed: generated.validation.secretScanPassed,
        },
      });
    },
    { replace: true },
  );

  // 8. Live Load Execution Agent (Approval-Gated)
  const executionAgentId = 'live-load-execution-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: executionAgentId,
      name: 'Live Load Execution Agent',
      version: '1.0.0',
      description:
        'Executes approval-gated k6 or JMeter load tests within PolicyEngine safety bounds with ephemeral in-memory secret injection.',
      capabilities: [
        {
          id: 'load-execution',
          name: 'Approval-Gated Load Execution',
          category: 'execution',
          description: 'Executes validated load scripts within safety bounds.',
          readOnly: false,
          requiresApproval: true,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'load-execution'],
      tags: ['p10', 'live-runtime', 'execution'],
      readOnlyByDefault: false,
      requiresApproval: true,
      maxConcurrency: 2,
      defaultTimeoutMs: 180000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'load-exec:start');
      emitTaskEvent(
        deps,
        context,
        task,
        executionAgentId,
        'task_started',
        `Preparing load execution for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const app = await deps.appContextResolver.getApplicationRegistry().requireApplication(appId);

      const workload = await loadLatestWorkload(
        workspaceRoot,
        appId,
        getStringInput(task, 'workloadId'),
      );
      const rawTool = getStringInput(task, 'tool') ?? getStringInput(task, 'engine');
      const preferredEngine: LoadEngine | undefined =
        rawTool === 'jmeter' ? 'jmeter' : rawTool === 'k6' ? 'k6' : undefined;
      const script = await loadLatestGeneratedScript(workspaceRoot, appId, preferredEngine);
      const scriptPath = getStringInput(task, 'scriptPath') ?? script?.filePath;

      if (!scriptPath) {
        return buildResult({
          task,
          agentId: executionAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'LOAD_SCRIPT_MISSING',
              reason: `No generated load script found for "${appId}". Run script-generation first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'script-generation',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const rawTestType = (
        getStringInput(task, 'testType') ??
        workload?.testType ??
        'load'
      ).toLowerCase();
      const testType: PerformanceTestType =
        rawTestType === 'stress' || rawTestType === 'spike' || rawTestType === 'endurance'
          ? rawTestType
          : 'load';

      let approvedBy = task.approvedBy ?? getStringInput(task, 'approvedBy');
      if (!approvedBy && deps.approvalHandler) {
        const decision = await deps.approvalHandler.requestApproval({
          requestId: `apr-exec-${task.id}`,
          orchestrationId: context.orchestrationId,
          taskId: task.id,
          action: 'execute_load_test',
          summary: `Execute ${testType} test against "${app.id}" (${app.baseUrl}) with ${workload?.virtualUsers ?? 10} VUs`,
          riskLevel: testType === 'stress' || testType === 'spike' ? 'high' : 'medium',
          targetUrl: app.baseUrl,
          details: {
            applicationId: app.id,
            testType,
            scriptPath,
            virtualUsers: workload?.virtualUsers ?? 10,
          },
        });
        if (decision.approved && decision.approvedBy) {
          approvedBy = decision.approvedBy;
        }
      }

      if (!approvedBy) {
        return buildResult({
          task,
          agentId: executionAgentId,
          status: 'needs_approval',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.95,
          blockers: [
            {
              code: 'APPROVAL_REQUIRED',
              reason: `Load execution (${testType}) against "${app.id}" requires explicit operator approval.`,
              recoverable: true,
              requiresApproval: true,
            },
          ],
          output: { applicationId: appId, testType, scriptPath },
        });
      }

      const approvedMaxVus =
        getNumberInput(task, 'maxVus') ??
        getNumberInput(task, 'approvedMaxVus') ??
        workload?.safetyBounds?.approvedMaxVus;

      const totalWorkloadDurationSeconds = workload
        ? computeWorkloadPeakMetrics(workload).durationSeconds
        : 50;

      // Enforce centralized load safety bounds before launching engine
      deps.policyEngine.assertLoadTestWithinSafetyBounds({
        targetUrl: app.baseUrl,
        environment: app.environment,
        testType,
        peakVus: workload ? computeWorkloadPeakMetrics(workload).peakVus : 10,
        durationSeconds: totalWorkloadDurationSeconds,
        approvedBy,
        ...(approvedMaxVus !== undefined ? { approvedMaxVus } : {}),
      });

      // Resolve ephemeral env-only secret injection (NEVER persisted or logged!)
      const ephemeralEnv: Record<string, string> = {
        APE_BASE_URL: app.baseUrl,
        BASE_URL: app.baseUrl,
        APE_TARGET_URL: app.baseUrl,
      };
      const knownSecrets: string[] = [];
      const resolvedCtx = await deps.appContextResolver.resolveApplicationContext({
        applicationId: appId,
        credentialProfileName: getStringInput(task, 'profile') ?? app.credentialProfileName,
      });
      if (resolvedCtx.credentialProfile) {
        for (const [refName, ref] of Object.entries(resolvedCtx.credentialProfile.secretRefs)) {
          const handle = await deps.secretProvider.resolveRef(ref);
          const rawVal = handle.revealForTransportOnly();
          if (rawVal) {
            knownSecrets.push(rawVal);
            deps.eventStream?.addKnownSecret(rawVal);
            const envName = `APE_AUTH_${refName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
            ephemeralEnv[envName] = rawVal;
          }
        }
      }

      const rawExecutionMode =
        (getStringInput(task, 'executionMode') as
          'deterministic' | 'local' | 'local_k6' | 'local_jmeter' | undefined) ??
        deps.defaultExecutionMode ??
        'local';

      const engine: LoadEngine =
        rawExecutionMode === 'local_jmeter'
          ? 'jmeter'
          : rawExecutionMode === 'local_k6'
            ? 'k6'
            : (preferredEngine ??
              deps.defaultEngine ??
              (scriptPath.endsWith('.jmx') ? 'jmeter' : 'k6'));

      const adapter: LoadExecutionAdapter =
        rawExecutionMode === 'deterministic'
          ? new DeterministicLoadExecutionAdapter({ engine })
          : engine === 'jmeter'
            ? new LocalJMeterExecutionAdapter()
            : new LocalK6ExecutionAdapter();

      const budgetBreakdown = calculateWorkloadExecutionBudget({
        engine: rawExecutionMode === 'deterministic' ? 'deterministic' : engine,
        rampUpSeconds: workload?.rampUpSeconds ?? 10,
        steadyStateSeconds: workload?.steadyStateSeconds ?? 30,
        rampDownSeconds: workload?.rampDownSeconds ?? 10,
        stagesDurationSeconds: totalWorkloadDurationSeconds,
      });
      const effectiveRunTimeoutMs = Math.min(task.timeoutMs, budgetBreakdown.totalBudgetMs);

      await context.checkpoints.save(
        'load-exec-starting',
        {
          engine,
          executionMode: adapter.mode,
          testType,
          scriptPath,
          plannedTimeoutMs: task.timeoutAudit?.plannedTimeoutMs ?? budgetBreakdown.totalBudgetMs,
          effectiveTimeoutMs: effectiveRunTimeoutMs,
          workloadDurationSeconds: totalWorkloadDurationSeconds,
        },
        30,
      );
      throwIfAborted(context.abortSignal, 'load-exec:before-submit');

      const run = await deps.executionOrchestrator.submitRun({
        applicationId: appId,
        environment: app.environment,
        scriptPath,
        adapter,
        approvedBy,
        ...(workload ? { workloadId: workload.id, workload } : {}),
        targetUrl: app.baseUrl,
        testType,
        durationSeconds: totalWorkloadDurationSeconds,
        ...(approvedMaxVus !== undefined ? { approvedMaxVus } : {}),
        timeoutMs: effectiveRunTimeoutMs,
        budgetBreakdown,
        abortSignal: context.abortSignal,
        ephemeralEnv,
        ...(workload?.slaThresholds ? { thresholds: workload.slaThresholds } : {}),
        onStreamLine: (line) => {
          const safeLine = redactSensitiveText(line, knownSecrets).value;
          emitTaskEvent(deps, context, task, executionAgentId, 'task_progress', safeLine);
        },
      });

      await context.memory.putJson({
        id: `exec-run-${run.runId}`,
        applicationId: appId,
        category: 'performance',
        title: `Load Execution ${run.runId} (${run.engine}, ${run.status})`,
        tags: ['p10', 'execution', testType, run.engine, run.status],
        content: {
          runId: run.runId,
          applicationId: appId,
          engine: run.engine,
          engineVersion: run.engineVersion ?? null,
          executionMode: run.executionMode,
          testType,
          status: run.status,
          approvedBy,
          plannedTimeoutMs: run.plannedTimeoutMs ?? budgetBreakdown.totalBudgetMs,
          effectiveTimeoutMs: run.effectiveTimeoutMs ?? run.timeoutMs,
          actualDurationMs: run.durationMs ?? 0,
          workloadDurationSeconds: totalWorkloadDurationSeconds,
          timeoutSource: run.timeoutSource ?? task.timeoutAudit?.source ?? 'workload_budget',
          budgetBreakdown: run.budgetBreakdown ?? budgetBreakdown,
          resultSummary: run.resultSummary ?? null,
        },
        confidence: 0.96,
      });

      await context.checkpoints.save(
        'load-exec-complete',
        {
          runId: run.runId,
          status: run.status,
          engine: run.engine,
          engineVersion: run.engineVersion ?? null,
          executionMode: run.executionMode,
        },
        100,
      );
      emitTaskEvent(
        deps,
        context,
        task,
        executionAgentId,
        'task_completed',
        `Execution run "${run.runId}" (${run.engine}${run.engineVersion ? ` ${run.engineVersion}` : ''}, ${run.executionMode}) finished with status=${run.status} (p95=${run.resultSummary?.p95Ms ?? 'n/a'}ms, rps=${run.resultSummary?.throughputRps ?? 'n/a'})`,
      );

      return buildResult({
        task,
        agentId: executionAgentId,
        status: run.status === 'completed' ? 'completed' : 'failed',
        startedAt,
        findings: [
          {
            id: `find-exec-${task.id}`,
            category: 'load-execution',
            summary: `Executed ${testType} test "${run.runId}" via ${run.engine}${run.engineVersion ? ` (${run.engineVersion})` : ''} (${run.executionMode}): p95=${run.resultSummary?.p95Ms ?? 'n/a'}ms, err=${run.resultSummary?.errorRatePct ?? 'n/a'}%`,
            severity: run.status === 'completed' ? 'info' : 'high',
            subject: `app:${appId}`,
            attribute: 'latestExecutionRunId',
            value: run.runId,
            details: {
              engine: run.engine,
              engineVersion: run.engineVersion ?? null,
              executionMode: run.executionMode,
              resultSummary: run.resultSummary ?? null,
              ...(run.error ? { error: run.error } : {}),
            },
          },
        ],
        evidence: [
          {
            id: `ev-exec-${run.runId}`,
            type: 'analysis_note',
            source: executionAgentId,
            summary: `Execution run "${run.runId}" (${run.status}, engine=${run.engine}${run.engineVersion ? ` ${run.engineVersion}` : ''}, mode=${run.executionMode}) approved by ${approvedBy}`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.96,
        knownSecrets,
        output: {
          applicationId: appId,
          runId: run.runId,
          engine: run.engine,
          engineVersion: run.engineVersion ?? null,
          executionMode: run.executionMode,
          testType,
          status: run.status,
          plannedTimeoutMs: run.plannedTimeoutMs ?? budgetBreakdown.totalBudgetMs,
          effectiveTimeoutMs: run.effectiveTimeoutMs ?? run.timeoutMs,
          actualDurationMs: run.durationMs ?? 0,
          workloadDurationSeconds: totalWorkloadDurationSeconds,
          timeoutSource: run.timeoutSource ?? task.timeoutAudit?.source ?? 'workload_budget',
          budgetBreakdown: run.budgetBreakdown ?? budgetBreakdown,
          ...(run.error ? { error: run.error } : {}),
          resultSummary: run.resultSummary ?? null,
        },
      });
    },
    { replace: true },
  );

  // 9. Live Performance Analysis & Epistemic RCA Agent
  const perfAgentId = 'live-performance-analysis-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: perfAgentId,
      name: 'Live Performance Intelligence & Epistemic RCA Agent',
      version: '1.0.0',
      description:
        'Analyzes execution metrics, SLA compliance, baseline regressions, bottlenecks, and epistemic RCA hypotheses.',
      capabilities: [
        {
          id: 'performance-analysis',
          name: 'Performance Analysis',
          category: 'analysis',
          description: 'Analyzes latency percentiles, throughput, SLAs, bottlenecks, and capacity.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'bottleneck-analysis',
          name: 'Bottleneck Analysis',
          category: 'analysis',
          description: 'Detects bottlenecks from execution and telemetry evidence.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'capacity-engineering',
          name: 'Capacity Engineering',
          category: 'analysis',
          description: 'Estimates sustainable RPS and headroom.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'regression-intelligence',
          name: 'Regression Intelligence',
          category: 'analysis',
          description: 'Compares candidate runs against immutable baselines.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'root-cause-analysis',
          name: 'Epistemic Root Cause Analysis',
          category: 'analysis',
          description:
            'Separates measured facts, statistical inferences, and falsifiable hypotheses.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
        {
          id: 'rca-analysis',
          name: 'Epistemic RCA Analysis',
          category: 'analysis',
          description: 'Performs epistemic root-cause analysis on execution runs.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'performance', 'rca'],
      tags: ['p10', 'live-runtime', 'performance', 'rca'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'perf-analysis:start');
      emitTaskEvent(
        deps,
        context,
        task,
        perfAgentId,
        'task_started',
        `Analyzing performance metrics for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const requestedRunId = getStringInput(task, 'run') ?? getStringInput(task, 'runId');
      const allRuns = await deps.executionOrchestrator.listRuns(appId);
      const completedRuns = allRuns.filter((r) => r.resultSummary !== undefined);
      const targetRun = requestedRunId
        ? completedRuns.find((r) => r.runId === requestedRunId)
        : completedRuns[0];

      if (!targetRun?.resultSummary) {
        return buildResult({
          task,
          agentId: perfAgentId,
          status: 'blocked',
          startedAt,
          findings: [],
          evidence: [],
          confidence: 0.9,
          blockers: [
            {
              code: 'EXECUTION_RUN_MISSING',
              reason: `No completed load execution run found for "${appId}". Run /load-agent first.`,
              recoverable: true,
              requiresApproval: false,
              requiredCapability: 'load-execution',
            },
          ],
          output: { applicationId: appId },
        });
      }

      const workload = targetRun.workloadId
        ? await new WorkloadAndScriptStore(workspaceRoot).loadWorkload(appId, targetRun.workloadId)
        : await loadLatestWorkload(workspaceRoot, appId);

      const historicalSummaries = completedRuns.flatMap((r) =>
        r.runId !== targetRun.runId && r.resultSummary ? [r.resultSummary] : [],
      );

      await context.checkpoints.save('perf-analyzing', { runId: targetRun.runId }, 40);

      const analysis = analyzePerformanceRun({
        applicationId: appId,
        runId: targetRun.runId,
        resultSummary: targetRun.resultSummary,
        ...(workload?.slaThresholds ? { slaThresholds: workload.slaThresholds } : {}),
        ...(historicalSummaries.length > 0 ? { historicalSummaries } : {}),
      });

      const perfStore = new PerformanceIntelligenceStore(workspaceRoot);
      const savedAnalysis = await perfStore.saveAnalysisReport(analysis);
      const analysisPath = savedAnalysis.jsonPath;

      // Optional baseline comparison
      const requestedBaselineId =
        getStringInput(task, 'baseline') ?? getStringInput(task, 'baselineId');
      const baselines = await perfStore.listBaselines(appId);
      const baseline = requestedBaselineId
        ? baselines.find((b) => b.baselineId === requestedBaselineId)
        : baselines[0];

      let comparisonPath: string | undefined;
      let regressionVerdict: string | undefined;
      if (baseline) {
        const comparison = compareAgainstBaseline({
          baseline,
          candidateRunId: targetRun.runId,
          candidateSummary: targetRun.resultSummary,
        });
        const savedComparison = await perfStore.saveComparisonReport(comparison);
        comparisonPath = savedComparison.jsonPath;
        regressionVerdict = comparison.verdict;
      }

      await context.memory.putJson({
        id: `perf-analysis-${analysis.reportId}`,
        applicationId: appId,
        category: 'performance',
        title: `Performance & RCA Analysis (${targetRun.runId})`,
        tags: ['p10', 'performance-analysis', 'rca'],
        content: {
          reportId: analysis.reportId,
          runId: targetRun.runId,
          slaPassed: analysis.slaPassed,
          bottleneckCount: analysis.bottlenecks.length,
          hypothesesCount: analysis.rca.hypotheses.length,
          regressionVerdict: regressionVerdict ?? null,
          analysisPath,
          comparisonPath: comparisonPath ?? null,
        },
        confidence: 0.93,
      });

      await context.checkpoints.save('perf-complete', { reportId: analysis.reportId }, 100);
      emitTaskEvent(
        deps,
        context,
        task,
        perfAgentId,
        'task_completed',
        `Completed performance & RCA analysis "${analysis.reportId}" (slaPassed=${String(analysis.slaPassed)}, bottlenecks=${analysis.bottlenecks.length})`,
      );

      return buildResult({
        task,
        agentId: perfAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-perf-${task.id}`,
            category:
              task.requiredCapability === 'root-cause-analysis' ||
              task.requiredCapability === 'rca-analysis'
                ? 'root-cause-analysis'
                : 'performance-analysis',
            summary: `Analyzed run "${targetRun.runId}": slaPassed=${String(analysis.slaPassed)}, bottlenecks=${analysis.bottlenecks.length}, hypotheses=${analysis.rca.hypotheses.length}`,
            severity: analysis.slaPassed ? 'info' : 'high',
            subject: `app:${appId}`,
            attribute: 'slaPassed',
            value: analysis.slaPassed,
            details: {
              reportId: analysis.reportId,
              measuredFactsCount: analysis.rca.measuredFacts.length,
              inferencesCount: analysis.rca.statisticalInferences.length,
              hypothesesCount: analysis.rca.hypotheses.length,
              regressionVerdict: regressionVerdict ?? null,
            },
          },
        ],
        evidence: [
          ...analysis.evidence,
          {
            id: `ev-perf-${analysis.reportId}`,
            type: 'artifact_file',
            source: perfAgentId,
            path: analysisPath,
            summary: `Persisted PerformanceAnalysisReport "${analysis.reportId}"`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.93,
        output: {
          applicationId: appId,
          reportId: analysis.reportId,
          runId: targetRun.runId,
          slaPassed: analysis.slaPassed,
          bottlenecks: analysis.bottlenecks,
          rca: {
            measuredFactsCount: analysis.rca.measuredFacts.length,
            statisticalInferencesCount: analysis.rca.statisticalInferences.length,
            hypothesesCount: analysis.rca.hypotheses.length,
          },
          regressionVerdict: regressionVerdict ?? null,
          analysisPath,
          ...(comparisonPath ? { comparisonPath } : {}),
        },
      });
    },
    { replace: true },
  );

  // 10. Live Consolidated Report Generation Agent
  const reportAgentId = 'live-report-generation-agent';
  registry.register(
    AgentDefinitionSchema.parse({
      id: reportAgentId,
      name: 'Live Consolidated Performance Report Agent',
      version: '1.0.0',
      description:
        'Assembles and persists ConsolidatedPerformanceReport (JSON + Markdown) with strict epistemic separation and zero raw secrets.',
      capabilities: [
        {
          id: 'report-generation',
          name: 'Consolidated Report Generation',
          category: 'analysis',
          description:
            'Builds and persists consolidated JSON and Markdown performance engineering reports.',
          readOnly: true,
          requiresApproval: false,
          specializationWeight: 10,
        },
      ],
      specializationTags: ['live-runtime', 'reporting'],
      tags: ['p10', 'live-runtime', 'report'],
      readOnlyByDefault: true,
      requiresApproval: false,
      maxConcurrency: 4,
      defaultTimeoutMs: 60000,
      deterministicTestAgent: false,
    }),
    async (task, context) => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'report:start');
      emitTaskEvent(
        deps,
        context,
        task,
        reportAgentId,
        'task_started',
        `Building consolidated report for task ${task.id}`,
      );

      const appId = resolveAppId(task, context);
      const app = await deps.appContextResolver.getApplicationRegistry().getApplication(appId);
      const discoveryBundle = await loadDiscoveryBundle(workspaceRoot, appId);
      const apiVerificationReport = await loadApiVerificationReport(workspaceRoot, appId);
      const authProfile = await loadAuthProfile(workspaceRoot, context.memory, appId);

      const jStore = new JourneyCatalogStore(workspaceRoot);
      const journeyCatalog = await jStore.loadCatalog(appId);
      const journeys: JourneyIR[] = journeyCatalog?.journeys ?? [];

      const corrStore = new CorrelationPlanStore(workspaceRoot);
      const correlationPlans: CorrelationPlan[] = [];
      for (const j of journeys) {
        const plan = await corrStore.loadPlan(appId, j.id);
        if (plan) correlationPlans.push(plan);
      }

      const workloadModel = await loadLatestWorkload(workspaceRoot, appId);
      const generatedScript = await loadLatestGeneratedScript(workspaceRoot, appId);
      const actualScriptValidationPassed = await readActualScriptValidationPassed(
        workspaceRoot,
        generatedScript,
      );
      const runs = await deps.executionOrchestrator.listRuns(appId);
      const requestedRunId = getStringInput(task, 'run') ?? getStringInput(task, 'runId');
      const executionRun = requestedRunId
        ? (runs.find((r) => r.runId === requestedRunId) ?? runs[0])
        : runs[0];
      const performanceAnalysis = await loadLatestPerformanceAnalysis(workspaceRoot, appId);
      const regressionReport = await loadLatestRegressionComparison(
        workspaceRoot,
        appId,
        executionRun?.runId,
      );

      await context.checkpoints.save('report-assembled', { applicationId: appId }, 50);

      const builder = new ConsolidatedReportBuilder(workspaceRoot);
      const { report, paths } = await builder.buildAndSave({
        applicationId: appId,
        orchestrationId: getStringInput(task, 'orchestration') ?? context.orchestrationId,
        ...(app ? { application: app } : {}),
        ...(discoveryBundle ? { discoveryBundle } : {}),
        ...(apiVerificationReport ? { apiVerificationReport } : {}),
        ...(authProfile ? { authenticationProfile: authProfile } : {}),
        ...(journeys.length > 0 ? { journeys } : {}),
        ...(correlationPlans.length > 0 ? { correlationPlans } : {}),
        ...(workloadModel ? { workloadModel } : {}),
        ...(generatedScript
          ? {
              generatedScript,
              ...(actualScriptValidationPassed !== undefined
                ? { scriptValidationPassed: actualScriptValidationPassed }
                : {}),
            }
          : {}),
        ...(executionRun ? { executionRun } : {}),
        ...(performanceAnalysis ? { performanceAnalysis } : {}),
        ...(regressionReport ? { regressionReport } : {}),
      });

      await context.memory.putJson({
        id: `consolidated-report-${appId}`,
        applicationId: appId,
        category: 'performance',
        title: `Consolidated Performance Report (${appId})`,
        tags: ['p10', 'consolidated-report'],
        content: {
          reportId: report.id,
          applicationId: appId,
          jsonFilePath: paths.jsonFilePath,
          markdownFilePath: paths.markdownFilePath,
          measuredFactsCount: report.measuredFacts.length,
          inferencesCount: report.statisticalInferences.length,
          hypothesesCount: report.rcaHypotheses.length,
          recommendationsCount: report.recommendations.length,
          limitationsCount: report.limitations.length,
        },
        confidence: 0.96,
      });

      await context.checkpoints.save('report-saved', { reportId: report.id }, 100);
      emitTaskEvent(
        deps,
        context,
        task,
        reportAgentId,
        'task_completed',
        `Saved consolidated report "${report.id}" to ${paths.markdownFilePath}`,
      );

      return buildResult({
        task,
        agentId: reportAgentId,
        status: 'completed',
        startedAt,
        findings: [
          {
            id: `find-rep-${task.id}`,
            category: 'report-generation',
            summary: `Generated consolidated report "${report.id}" (${report.measuredFacts.length} facts, ${report.recommendations.length} recommendations, ${report.limitations.length} limitations)`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'consolidatedReportId',
            value: report.id,
            details: {
              jsonFilePath: paths.jsonFilePath,
              markdownFilePath: paths.markdownFilePath,
            },
          },
        ],
        evidence: [
          {
            id: `ev-rep-${report.id}`,
            type: 'artifact_file',
            source: reportAgentId,
            path: paths.jsonFilePath,
            summary: `ConsolidatedPerformanceReport JSON & Markdown persisted for "${appId}"`,
            capturedAt: nowIso(),
          },
        ],
        confidence: 0.96,
        output: {
          applicationId: appId,
          reportId: report.id,
          jsonFilePath: paths.jsonFilePath,
          markdownFilePath: paths.markdownFilePath,
          measuredFactsCount: report.measuredFacts.length,
          inferencesCount: report.statisticalInferences.length,
          hypothesesCount: report.rcaHypotheses.length,
          recommendationsCount: report.recommendations.length,
          limitationsCount: report.limitations.length,
        },
      });
    },
    { replace: true },
  );

  // ── 12. Reusable Performance Test Asset Execution Agent (Agent O) ───────────
  const assetRegistry = deps.assetRegistry ?? new PerformanceAssetRegistry(deps.workspaceRoot);
  const assetImporter =
    deps.assetImporter ??
    new PerformanceAssetImporter({
      workspaceRoot: deps.workspaceRoot,
      registry: assetRegistry,
      policyEngine: deps.policyEngine,
    });
  const assetExecutor =
    deps.assetExecutor ??
    new PerformanceAssetExecutor({
      workspaceRoot: deps.workspaceRoot,
      policyEngine: deps.policyEngine,
      secretProvider: deps.secretProvider,
      assetRegistry,
    });

  registry.register(
    PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = nowIso();
      throwIfAborted(context.abortSignal, 'asset-agent-entry');

      await context.checkpoints.save(
        'live_asset_agent_entry',
        {
          taskId: task.id,
          capability: task.requiredCapability,
          resumedFromCheckpoint: context.resumeCheckpoint?.stepName ?? null,
        },
        15,
      );

      // 1. Cancel an active or paused asset run
      if (task.requiredCapability === 'performance-asset-cancel') {
        const runId = getStringInput(task, 'runId') ?? getStringInput(task, 'run');
        if (!runId) {
          throw new ApeError({
            code: 'VALIDATION_ERROR',
            message: `Task "${task.id}" requires "runId" for capability "performance-asset-cancel".`,
          });
        }
        const cancelledBy = getStringInput(task, 'cancelledBy') ?? task.approvedBy;
        const reason = getStringInput(task, 'reason');
        const cancelled = await assetExecutor.cancelRun(runId, {
          ...(cancelledBy ? { cancelledBy } : {}),
          ...(reason ? { reason } : {}),
        });
        const memRecord = await context.memory.putJson({
          id: `p14-asset-run-${cancelled.runId}-cancelled`,
          category: 'performance',
          applicationId: cancelled.applicationId,
          title: `Cancelled Asset Run ${cancelled.runId} (${cancelled.assetId}@${cancelled.assetVersion})`,
          tags: ['p14', 'asset-run', 'cancelled', cancelled.assetId],
          content: redactUnknownValue({
            runId: cancelled.runId,
            assetId: cancelled.assetId,
            assetVersion: cancelled.assetVersion,
            status: cancelled.status,
            cancelledBy: cancelled.cancelledBy ?? null,
            cancellationReason: cancelled.cancellationReason ?? null,
          }).value as Record<string, unknown>,
          confidence: 0.98,
        });
        await context.checkpoints.save(
          'live_asset_agent_cancel_complete',
          { runId: cancelled.runId, status: cancelled.status },
          100,
        );
        return buildResult({
          task,
          agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
          status: 'completed',
          startedAt,
          confidence: 0.98,
          findings: [
            {
              id: `find-asset-cancel-${task.id}`,
              category: 'asset-execution',
              summary: `Cancelled asset run "${cancelled.runId}" (${cancelled.assetId}@${cancelled.assetVersion})`,
              severity: 'info',
              subject: `run:${cancelled.runId}`,
              attribute: 'status',
              value: cancelled.status,
              details: {
                assetId: cancelled.assetId,
                cancelledBy: cancelled.cancelledBy ?? null,
              },
            },
          ],
          evidence: [],
          memoryRecordIds: [memRecord.id],
          output: redactUnknownValue({ run: cancelled }).value as Record<string, unknown>,
        });
      }

      // 2. Resume an approval-gated asset run
      if (task.requiredCapability === 'performance-asset-resume') {
        const runId = getStringInput(task, 'runId') ?? getStringInput(task, 'run');
        if (!runId) {
          throw new ApeError({
            code: 'VALIDATION_ERROR',
            message: `Task "${task.id}" requires "runId" for capability "performance-asset-resume".`,
          });
        }
        const approvedBy = getStringInput(task, 'approvedBy') ?? task.approvedBy ?? '';
        const approve = getBooleanInput(task, 'approve') ?? Boolean(approvedBy);
        const approvalReason =
          getStringInput(task, 'reason') ?? getStringInput(task, 'approvalReason');
        const resumed = await assetExecutor.resumeRun(runId, {
          approved: approve,
          approvedBy,
          ...(approvalReason ? { approvalReason } : {}),
          abortSignal: context.abortSignal,
        });
        const memRecord = await context.memory.putJson({
          id: `p14-asset-run-${resumed.run.runId}`,
          category: 'performance',
          applicationId: resumed.run.applicationId,
          title: `Resumed Asset Run ${resumed.run.runId} (${resumed.run.assetId}@${resumed.run.assetVersion})`,
          tags: ['p14', 'asset-run', 'resumed', resumed.run.assetId, resumed.run.profile.name],
          content: redactUnknownValue({
            runId: resumed.run.runId,
            assetId: resumed.run.assetId,
            assetVersion: resumed.run.assetVersion,
            engine: resumed.run.engine,
            profile: resumed.run.profile.name,
            status: resumed.run.status,
            resumedBy: resumed.run.resumedBy ?? approvedBy,
            metricsSummary: resumed.run.metricsSummary ?? null,
            executionIndependence: resumed.run.executionIndependence,
          }).value as Record<string, unknown>,
          confidence: 0.97,
        });
        await context.checkpoints.save(
          'live_asset_agent_resume_complete',
          { runId: resumed.run.runId, status: resumed.run.status },
          100,
        );
        return buildResult({
          task,
          agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
          status: 'completed',
          startedAt,
          confidence: 0.97,
          findings: [
            {
              id: `find-asset-resume-${task.id}`,
              category: 'asset-execution',
              summary: `Resumed and completed asset run "${resumed.run.runId}" (${resumed.run.assetId}@${resumed.run.assetVersion}, profile=${resumed.run.profile.name})`,
              severity: 'info',
              subject: `asset:${resumed.run.assetId}`,
              attribute: 'runId',
              value: resumed.run.runId,
              details: {
                version: resumed.run.assetVersion,
                engine: resumed.run.engine,
                profile: resumed.run.profile.name,
                resumedBy: resumed.run.resumedBy ?? approvedBy,
              },
            },
          ],
          evidence: [
            {
              id: `ev-asset-run-${resumed.run.runId}`,
              type: 'artifact_file',
              source: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
              path: resumed.run.artifacts.executionJsonPath,
              summary: `Immutable AssetRunRecord persisted for resumed run ${resumed.run.runId}`,
              capturedAt: nowIso(),
            },
          ],
          memoryRecordIds: [memRecord.id],
          output: redactUnknownValue({ run: resumed.run, plan: resumed.plan }).value as Record<
            string,
            unknown
          >,
        });
      }

      // 3. Import & statically inspect external JMX/k6 script (quarantined in IMPORTED status)
      if (task.requiredCapability === 'performance-asset-import') {
        const filePath = getStringInput(task, 'filePath') ?? getStringInput(task, 'scriptPath');
        const applicationId = getStringInput(task, 'applicationId') ?? getStringInput(task, 'app');
        const assetId = getStringInput(task, 'assetId') ?? getStringInput(task, 'asset');
        if (!filePath || !applicationId || !assetId) {
          throw new ApeError({
            code: 'VALIDATION_ERROR',
            message: `Task "${task.id}" requires "filePath", "applicationId", and "assetId" for capability "performance-asset-import".`,
          });
        }
        const version = getStringInput(task, 'version') ?? '1.0.0';
        const engineRaw = getStringInput(task, 'engine')?.toLowerCase();
        const engine: AssetEngineType =
          engineRaw === 'k6'
            ? 'k6'
            : engineRaw === 'jmeter'
              ? 'jmeter'
              : detectPerformanceScriptEngine(filePath);
        const envName = getStringInput(task, 'environment') ?? 'local';
        const targetUrl = getStringInput(task, 'targetUrl') ?? 'http://localhost:8080';
        const environments: Record<string, AssetEnvironmentTarget> = {
          [envName]: {
            baseUrl: targetUrl,
            allowedDomains: [new URL(targetUrl).hostname],
          },
        };
        const imported = await assetImporter.importScriptFile({
          filePath,
          assetId,
          applicationId,
          name: getStringInput(task, 'name') ?? assetId,
          description: getStringInput(task, 'description'),
          version,
          engine,
          defaultEnvironment: envName,
          environments,
        });
        const memRecord = await context.memory.putJson({
          id: `p14-asset-import-${imported.asset.manifest.assetId}-${imported.asset.manifest.version}`,
          category: 'performance',
          applicationId,
          title: `Imported Asset ${imported.asset.manifest.assetId}@${imported.asset.manifest.version}`,
          tags: ['p14', 'asset-import', imported.asset.manifest.assetId, engine],
          content: redactUnknownValue({
            assetId: imported.asset.manifest.assetId,
            version: imported.asset.manifest.version,
            status: imported.asset.manifest.status,
            engine,
            riskLevel: imported.inspection.riskLevel,
            passed: imported.inspection.passed,
          }).value as Record<string, unknown>,
          confidence: 0.96,
        });
        await context.checkpoints.save(
          'live_asset_agent_import_complete',
          {
            assetId: imported.asset.manifest.assetId,
            version: imported.asset.manifest.version,
            status: imported.asset.manifest.status,
          },
          100,
        );
        return buildResult({
          task,
          agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
          status: imported.blocked ? 'blocked' : 'completed',
          startedAt,
          confidence: 0.96,
          findings: [
            {
              id: `find-asset-import-${task.id}`,
              category: 'asset-import',
              summary: `Imported "${imported.asset.manifest.assetId}@${imported.asset.manifest.version}" (${engine}, status=${imported.asset.manifest.status}, risk=${imported.inspection.riskLevel})`,
              severity: imported.blocked ? 'critical' : 'info',
              subject: `asset:${imported.asset.manifest.assetId}`,
              attribute: 'status',
              value: imported.asset.manifest.status,
              details: {
                version: imported.asset.manifest.version,
                riskLevel: imported.inspection.riskLevel,
              },
            },
          ],
          evidence: [],
          memoryRecordIds: [memRecord.id],
          output: redactUnknownValue({
            manifest: imported.asset.manifest,
            inspection: imported.inspection,
            blocked: imported.blocked,
          }).value as Record<string, unknown>,
        });
      }

      // 4. Register versioned APE-generated asset
      if (task.requiredCapability === 'performance-asset-register') {
        const assetId = getStringInput(task, 'assetId') ?? getStringInput(task, 'asset');
        const applicationId = getStringInput(task, 'applicationId') ?? getStringInput(task, 'app');
        const scriptContent = getStringInput(task, 'scriptContent');
        if (!assetId || !applicationId || !scriptContent) {
          throw new ApeError({
            code: 'VALIDATION_ERROR',
            message: `Task "${task.id}" requires "assetId", "applicationId", and "scriptContent" for capability "performance-asset-register".`,
          });
        }
        const version = getStringInput(task, 'version') ?? '1.0.0';
        const engineRaw = getStringInput(task, 'engine')?.toLowerCase();
        const engine: AssetEngineType = engineRaw === 'k6' ? 'k6' : 'jmeter';
        const envName = getStringInput(task, 'environment') ?? 'local';
        const targetUrl = getStringInput(task, 'targetUrl') ?? 'http://localhost:8080';
        const registered = await assetRegistry.registerAsset({
          assetId,
          applicationId,
          name: getStringInput(task, 'name') ?? assetId,
          description: getStringInput(task, 'description') ?? `Performance asset ${assetId}`,
          version,
          source: 'compiled',
          origin: 'ape-generated',
          trusted: true,
          scripts: [
            {
              engine,
              fileName:
                getStringInput(task, 'fileName') ??
                (engine === 'k6' ? `${assetId}.k6.js` : `${assetId}.jmx`),
              content: scriptContent,
            },
          ],
          defaultEnvironment: envName,
          environments: {
            [envName]: {
              baseUrl: targetUrl,
              allowedDomains: [new URL(targetUrl).hostname],
            },
          },
          policyEngine: deps.policyEngine,
        });
        const memRecord = await context.memory.putJson({
          id: `p14-asset-reg-${registered.manifest.assetId}-${registered.manifest.version}`,
          category: 'performance',
          applicationId,
          title: `Registered Asset ${registered.manifest.assetId}@${registered.manifest.version}`,
          tags: ['p14', 'asset-register', registered.manifest.assetId, engine],
          content: redactUnknownValue({
            assetId: registered.manifest.assetId,
            version: registered.manifest.version,
            status: registered.manifest.status,
            engines: registered.manifest.engines,
          }).value as Record<string, unknown>,
          confidence: 0.98,
        });
        await context.checkpoints.save(
          'live_asset_agent_register_complete',
          {
            assetId: registered.manifest.assetId,
            version: registered.manifest.version,
            status: registered.manifest.status,
          },
          100,
        );
        return buildResult({
          task,
          agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
          status: 'completed',
          startedAt,
          confidence: 0.98,
          findings: [
            {
              id: `find-asset-reg-${task.id}`,
              category: 'asset-registration',
              summary: `Registered asset "${registered.manifest.assetId}@${registered.manifest.version}" [${registered.manifest.status}]`,
              severity: 'info',
              subject: `asset:${registered.manifest.assetId}`,
              attribute: 'version',
              value: registered.manifest.version,
              details: { engines: registered.manifest.engines, status: registered.manifest.status },
            },
          ],
          evidence: [],
          memoryRecordIds: [memRecord.id],
          output: redactUnknownValue({
            manifest: registered.manifest,
            entry: registered.entry,
          }).value as Record<string, unknown>,
        });
      }

      const assetId = getStringInput(task, 'assetId') ?? getStringInput(task, 'asset');
      if (!assetId) {
        throw new ApeError({
          code: 'VALIDATION_ERROR',
          message: `Task "${task.id}" requires "assetId" in task input.`,
        });
      }
      const version = getStringInput(task, 'version');

      // 5. Validate asset integrity
      if (task.requiredCapability === 'performance-asset-validation') {
        const integrity = await assetRegistry.validateAssetIntegrity(assetId, version);
        await context.checkpoints.save(
          'live_asset_agent_validation_complete',
          {
            assetId: integrity.assetId,
            version: integrity.version,
            valid: integrity.valid,
          },
          100,
        );
        return buildResult({
          task,
          agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
          status: integrity.valid ? 'completed' : 'blocked',
          startedAt,
          confidence: 0.98,
          findings: [
            {
              id: `find-asset-val-${task.id}`,
              category: 'asset-validation',
              summary: `Asset "${integrity.assetId}@${integrity.version}" integrity=${String(integrity.valid)} (${integrity.checks.length} checks, ${integrity.errors.length} error(s))`,
              severity: integrity.valid ? 'info' : 'critical',
              subject: `asset:${integrity.assetId}`,
              attribute: 'integrityValid',
              value: integrity.valid,
              details: { version: integrity.version, errorsCount: integrity.errors.length },
            },
          ],
          evidence: [],
          output: redactUnknownValue({ integrity }).value as Record<string, unknown>,
        });
      }

      // 6. Execute saved versioned performance asset (performance-asset-execution)
      const engineRaw = getStringInput(task, 'engine');
      const engine = engineRaw === 'k6' ? 'k6' : engineRaw === 'jmeter' ? 'jmeter' : undefined;
      const profile = getStringInput(task, 'profile') ?? 'smoke';
      const environment = getStringInput(task, 'environment') ?? getStringInput(task, 'env');
      const approvedBy = getStringInput(task, 'approvedBy') ?? task.approvedBy;
      const approve = getBooleanInput(task, 'approve') ?? Boolean(approvedBy);

      const execResult = await assetExecutor.executeAsset({
        assetId,
        ...(version ? { version } : {}),
        ...(engine ? { engine } : {}),
        profile,
        ...(environment ? { environment } : {}),
        approve,
        ...(approvedBy ? { approvedBy } : {}),
        abortSignal: context.abortSignal,
      });

      const memRecord = await context.memory.putJson({
        id: `p14-asset-run-${execResult.run.runId}`,
        category: 'performance',
        applicationId: execResult.run.applicationId,
        title: `Asset Run ${execResult.run.runId} (${execResult.run.assetId}@${execResult.run.assetVersion})`,
        tags: [
          'p14',
          'asset-run',
          execResult.run.assetId,
          execResult.run.profile.name,
          execResult.run.status,
        ],
        content: redactUnknownValue({
          runId: execResult.run.runId,
          assetId: execResult.run.assetId,
          assetVersion: execResult.run.assetVersion,
          engine: execResult.run.engine,
          engineVersion: execResult.run.engineVersion,
          profile: execResult.run.profile.name,
          environment: execResult.run.environment,
          status: execResult.run.status,
          metricsSummary: execResult.run.metricsSummary ?? null,
          baselineRunId: execResult.run.baselineRunId ?? null,
          executionIndependence: execResult.run.executionIndependence,
        }).value as Record<string, unknown>,
        confidence: 0.97,
      });

      await context.checkpoints.save(
        'live_asset_agent_execution_complete',
        {
          runId: execResult.run.runId,
          assetId: execResult.run.assetId,
          version: execResult.run.assetVersion,
          status: execResult.run.status,
        },
        100,
      );

      return buildResult({
        task,
        agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
        status: 'completed',
        startedAt,
        confidence: 0.97,
        findings: [
          {
            id: `find-asset-run-${task.id}`,
            category: 'asset-execution',
            summary: `Executed reusable asset "${execResult.run.assetId}@${execResult.run.assetVersion}" (${execResult.run.engine}, profile=${execResult.run.profile.name}) -> runId=${execResult.run.runId}`,
            severity: 'info',
            subject: `asset:${execResult.run.assetId}`,
            attribute: 'runId',
            value: execResult.run.runId,
            details: {
              version: execResult.run.assetVersion,
              engine: execResult.run.engine,
              profile: execResult.run.profile.name,
            },
          },
        ],
        evidence: [
          {
            id: `ev-asset-run-${execResult.run.runId}`,
            type: 'artifact_file',
            source: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
            path: execResult.run.artifacts.executionJsonPath,
            summary: `Immutable AssetRunRecord persisted for ${execResult.run.assetId}@${execResult.run.assetVersion}`,
            capturedAt: nowIso(),
          },
        ],
        memoryRecordIds: [memRecord.id],
        output: redactUnknownValue({ run: execResult.run, plan: execResult.plan }).value as Record<
          string,
          unknown
        >,
      });
    },
    { replace: true },
  );
}
