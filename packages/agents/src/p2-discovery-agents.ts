import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  ApplicationTopologyGraphSchema,
  AuthFlowModelSchema,
  BrowserExplorationTraceSchema,
  CURRENT_SCHEMA_VERSION,
  EndpointInventorySchema,
  type AgentContext,
  type AgentDefinition,
  type AgentFinding,
  type AgentTask,
  type ApplicationTopologyGraph,
  type AuthFlowModel,
  type BrowserExplorationTrace,
  type EndpointInventory,
  type EvidenceReference,
  type RecommendedNextAction,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

function nowIso(): string {
  return new Date().toISOString();
}

function buildResult(params: {
  task: AgentTask;
  agentId: string;
  startedAt: string;
  summary: string;
  output?: Record<string, unknown>;
  findings?: AgentFinding[];
  evidence?: EvidenceReference[];
  recommendedNextActions?: RecommendedNextAction[];
  memoryRecordIds?: string[];
  confidence?: number;
}): ValidatedAgentResult {
  const completedAt = nowIso();
  const sanitizedOutput = redactUnknownValue(params.output ?? {}).value as Record<string, unknown>;
  return AgentResultSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    taskId: params.task.id,
    agentId: params.agentId,
    status: 'completed',
    summary: params.summary,
    output: sanitizedOutput,
    findings: params.findings ?? [],
    evidence: params.evidence ?? [],
    blockers: [],
    missingInformation: [],
    investigationRequests: [],
    recommendedNextActions: params.recommendedNextActions ?? [],
    memoryRecordIds: params.memoryRecordIds ?? [],
    confidence: params.confidence ?? 0.9,
    timestamps: {
      startedAt: params.startedAt,
      completedAt,
      durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(params.startedAt)),
    },
  });
}

export const P2_DISCOVERY_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p2-application-discovery-agent',
    name: 'Application Discovery Agent',
    version: '1.0.0',
    description:
      'Coordinates multi-source application discovery (metadata, OpenAPI, HAR, source intelligence) and persists isolated application profiles into local memory.',
    capabilities: [
      {
        id: 'application-discovery',
        name: 'Application Discovery',
        category: 'discovery',
        description:
          'Register and synthesize application metadata, environments, and discovery scope.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['discovery', 'application-metadata', 'environment-config'],
    tags: ['p2', 'discovery', 'application'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p2-api-intelligence-agent',
    name: 'API Intelligence Agent',
    version: '1.0.0',
    description:
      'Analyzes OpenAPI specifications, redacted HAR traffic, and static route definitions into a canonical, evidence-backed API endpoint inventory.',
    capabilities: [
      {
        id: 'api-intelligence',
        name: 'API Intelligence',
        category: 'discovery',
        description:
          'Build and enrich normalized API endpoint inventories with parameter and auth metadata.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['openapi', 'har', 'api-inventory', 'source-routes'],
    tags: ['p2', 'api', 'openapi', 'har'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p2-browser-exploration-agent',
    name: 'Browser Exploration Agent',
    version: '1.0.0',
    description:
      'Analyzes policy-guarded browser exploration traces (ego(lite) / Playwright / deterministic local) to catalog pages, UI components, navigations, and triggered API calls.',
    capabilities: [
      {
        id: 'browser-exploration',
        name: 'Browser Exploration',
        category: 'workflow_exploration',
        description:
          'Catalog pages, interactive components, navigation transitions, and redacted browser network calls.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['browser-exploration', 'ego-lite', 'playwright', 'ui-components'],
    tags: ['p2', 'browser', 'ego-lite', 'playwright'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p2-auth-discovery-agent',
    name: 'Authentication Discovery Agent',
    version: '1.0.0',
    description:
      'Identifies authentication flows, token/cookie propagation, CSRF mechanisms, and required secret references without ever persisting raw credentials.',
    capabilities: [
      {
        id: 'auth-discovery',
        name: 'Authentication Flow Discovery',
        category: 'discovery',
        description:
          'Synthesize authentication flow models, token locations, CSRF guards, and secret references.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['authentication', 'oauth2', 'jwt', 'csrf', 'session'],
    tags: ['p2', 'auth', 'security', 'csrf'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p2-application-topology-agent',
    name: 'Application Topology Agent',
    version: '1.0.0',
    description:
      'Constructs the application topology and dependency graph linking UI pages, API endpoints, auth services, request/response flows, and external hosts.',
    capabilities: [
      {
        id: 'application-topology',
        name: 'Application Topology Mapping',
        category: 'discovery',
        description:
          'Synthesize application topology graphs and request/response dependency relationships.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['topology', 'dependency-graph', 'service-relationships'],
    tags: ['p2', 'topology', 'dependency-graph'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the 5 P2 Application Discovery & Browser Exploration specialist agents.
 * Strictly filesystem-free: persists exclusively via `context.memory` with automatic redaction.
 */
export function registerP2DiscoveryAgents(registry: AgentRegistry): void {
  const [appDiscoveryDef, apiIntelDef, browserDef, authDef, topologyDef] =
    P2_DISCOVERY_AGENT_DEFINITIONS;

  if (appDiscoveryDef) {
    registry.register(appDiscoveryDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const environment = String(task.input['environment'] ?? 'local');
      const baseUrl = String(task.input['baseUrl'] ?? task.targetUrl ?? 'http://localhost:3000');
      const sources = Array.isArray(task.input['discoveredFrom'])
        ? (task.input['discoveredFrom'] as string[])
        : [];

      const profileRecord = await context.memory.putJson({
        id: `app-profile-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Application Profile: ${appId} (${environment})`,
        tags: ['p2', 'application-profile', environment],
        content: redactUnknownValue({
          applicationId: appId,
          environment,
          baseUrl,
          discoveredFrom: sources,
          readOnlyEnforced: task.readOnly,
        }).value as Record<string, unknown>,
        confidence: 0.95,
      });

      const ev: EvidenceReference = {
        id: `ev-app-disc-${task.id}`,
        type: 'memory_record',
        source: appDiscoveryDef.id,
        summary: `Cataloged application "${appId}" (${environment}) at ${baseUrl}`,
        capturedAt: nowIso(),
        sourceTaskId: task.id,
        sourceAgentId: appDiscoveryDef.id,
      };

      const nextActions: RecommendedNextAction[] = [];
      if (task.input['endpointInventory']) {
        nextActions.push({
          actionId: `act-api-intel-${task.id}`,
          title: `Analyze API endpoint inventory for ${appId}`,
          requiredCapability: 'api-intelligence',
          rationale: 'Endpoint inventory available for API intelligence cataloging.',
          priority: 1,
          input: {
            applicationId: appId,
            environment,
            endpointInventory: task.input['endpointInventory'],
          },
        });
      }

      return buildResult({
        task,
        agentId: appDiscoveryDef.id,
        startedAt,
        summary: `Discovered application profile for "${appId}" (${environment}) across ${sources.length} source(s).`,
        output: { applicationId: appId, environment, baseUrl, profileRecordId: profileRecord.id },
        findings: [
          {
            id: `find-app-${task.id}`,
            category: 'application-discovery',
            summary: `Application "${appId}" registered in environment "${environment}"`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'baseUrl',
            value: baseUrl,
            details: { environment, sources },
          },
        ],
        evidence: [ev],
        recommendedNextActions: nextActions,
        memoryRecordIds: [profileRecord.id],
      });
    });
  }

  if (apiIntelDef) {
    registry.register(apiIntelDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const rawInv = task.input['endpointInventory'];
      const parsedInv = EndpointInventorySchema.safeParse(rawInv);

      const inventory: EndpointInventory = parsedInv.success
        ? parsedInv.data
        : EndpointInventorySchema.parse({
            applicationId: appId,
            environment: String(task.input['environment'] ?? 'local'),
            baseUrl: String(task.input['baseUrl'] ?? task.targetUrl ?? 'http://localhost:3000'),
            endpoints: [],
            discoveredFrom: [],
            evidence: [],
            generatedAt: nowIso(),
          });

      const memRecord = await context.memory.putJson({
        id: `endpoint-inventory-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `API Endpoint Inventory: ${appId} (${inventory.endpoints.length} endpoints)`,
        tags: ['p2', 'api-inventory', inventory.environment],
        content: redactUnknownValue(inventory).value as Record<string, unknown>,
        confidence: 0.92,
      });

      const authRequiredCount = inventory.endpoints.filter((e) => e.requiresAuth).length;
      const mutatingCount = inventory.endpoints.filter((e) => e.isStateChanging).length;

      const recommendedNextActions: RecommendedNextAction[] = [];
      if (authRequiredCount > 0) {
        recommendedNextActions.push({
          actionId: `act-auth-intel-${task.id}`,
          title: `Discover and model authentication profile for ${appId}`,
          requiredCapability: 'authentication-intelligence',
          rationale: `Discovered ${authRequiredCount} authenticated API endpoint(s); authentication intelligence is required before correlation and script generation.`,
          priority: 9,
          input: {
            applicationId: appId,
            environment: inventory.environment,
            baseUrl: inventory.baseUrl,
            endpointInventory: inventory,
          },
        });
      }

      return buildResult({
        task,
        agentId: apiIntelDef.id,
        startedAt,
        summary: `Cataloged ${inventory.endpoints.length} API endpoints (${authRequiredCount} authenticated, ${mutatingCount} state-changing) for "${appId}".`,
        output: {
          applicationId: appId,
          endpointCount: inventory.endpoints.length,
          authRequiredCount,
          mutatingCount,
          memoryRecordId: memRecord.id,
        },
        findings: [
          {
            id: `find-api-${task.id}`,
            category: 'api-intelligence',
            summary: `Discovered ${inventory.endpoints.length} normalized API endpoints`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'endpointCount',
            value: inventory.endpoints.length,
            details: {
              authRequiredCount,
              mutatingCount,
              sources: inventory.discoveredFrom,
            },
          },
        ],
        evidence: [
          ...inventory.evidence,
          {
            id: `ev-api-intel-${task.id}`,
            type: 'memory_record',
            source: apiIntelDef.id,
            summary: `Validated API inventory of ${inventory.endpoints.length} endpoints for ${appId}`,
            capturedAt: nowIso(),
            sourceTaskId: task.id,
            sourceAgentId: apiIntelDef.id,
          },
        ],
        recommendedNextActions,
        memoryRecordIds: [memRecord.id],
      });
    });
  }

  if (browserDef) {
    registry.register(browserDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsedTrace = BrowserExplorationTraceSchema.safeParse(task.input['browserTrace']);

      const trace: BrowserExplorationTrace = parsedTrace.success
        ? parsedTrace.data
        : BrowserExplorationTraceSchema.parse({
            traceId: `btrace-empty-${task.id}`,
            applicationId: appId,
            environment: String(task.input['environment'] ?? 'local'),
            engine: 'deterministic-local',
            isDeterministicTestAdapter: true,
            readOnlyEnforced: true,
            startUrl: String(task.input['baseUrl'] ?? task.targetUrl ?? 'http://localhost:3000'),
            pages: [],
            interactions: [],
            networkCalls: [],
            blockedUrls: [],
            redactedCount: 0,
            evidence: [],
            startedAt,
            completedAt: nowIso(),
          });

      const memRecord = await context.memory.putJson({
        id: `browser-trace-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Browser Exploration Trace: ${appId} (${trace.engine})`,
        tags: ['p2', 'browser-exploration', trace.engine],
        content: redactUnknownValue({
          traceId: trace.traceId,
          engine: trace.engine,
          isDeterministicTestAdapter: trace.isDeterministicTestAdapter,
          readOnlyEnforced: trace.readOnlyEnforced,
          pageCount: trace.pages.length,
          interactionCount: trace.interactions.length,
          networkCallCount: trace.networkCalls.length,
          blockedUrlCount: trace.blockedUrls.length,
          redactedCount: trace.redactedCount,
          pages: trace.pages.map((p) => ({
            path: p.path,
            title: p.title,
            componentCount: p.components.length,
            outboundLinks: p.outboundLinks,
          })),
        }).value as Record<string, unknown>,
        confidence: 0.88,
      });

      return buildResult({
        task,
        agentId: browserDef.id,
        startedAt,
        summary: `Cataloged ${trace.pages.length} browser pages, ${trace.interactions.length} interactions, and ${trace.networkCalls.length} redacted network calls via ${trace.engine}.`,
        output: {
          applicationId: appId,
          traceId: trace.traceId,
          engine: trace.engine,
          pageCount: trace.pages.length,
          networkCallCount: trace.networkCalls.length,
          blockedUrlCount: trace.blockedUrls.length,
          redactedCount: trace.redactedCount,
        },
        findings: [
          {
            id: `find-browser-${task.id}`,
            category: 'browser-exploration',
            summary: `Explored ${trace.pages.length} pages via ${trace.engine} (readOnly=${trace.readOnlyEnforced})`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'exploredPageCount',
            value: trace.pages.length,
            details: {
              engine: trace.engine,
              blockedUrls: trace.blockedUrls.length,
              redactedCount: trace.redactedCount,
            },
          },
        ],
        evidence: [
          ...trace.evidence,
          {
            id: `ev-browser-agent-${task.id}`,
            type: 'http_observation',
            source: browserDef.id,
            summary: `Browser exploration trace "${trace.traceId}" verified and stored`,
            capturedAt: nowIso(),
            sourceTaskId: task.id,
            sourceAgentId: browserDef.id,
          },
        ],
        memoryRecordIds: [memRecord.id],
      });
    });
  }

  if (authDef) {
    registry.register(authDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsedAuth = AuthFlowModelSchema.safeParse(task.input['authModel']);

      const authModel: AuthFlowModel = parsedAuth.success
        ? parsedAuth.data
        : AuthFlowModelSchema.parse({
            applicationId: appId,
            environment: String(task.input['environment'] ?? 'local'),
            strategies: ['none'],
            primaryStrategy: 'none',
            generatedAt: nowIso(),
          });

      const memRecord = await context.memory.putJson({
        id: `auth-model-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Authentication Flow Model: ${appId} (${authModel.primaryStrategy})`,
        tags: ['p2', 'auth-model', authModel.primaryStrategy],
        content: redactUnknownValue(authModel).value as Record<string, unknown>,
        confidence: authModel.confidence,
      });

      return buildResult({
        task,
        agentId: authDef.id,
        startedAt,
        summary: `Modeled authentication flow for "${appId}": primary=${authModel.primaryStrategy}, csrf=${authModel.csrfProtection.detected}, loginEndpoints=${authModel.loginEndpoints.length}.`,
        output: {
          applicationId: appId,
          primaryStrategy: authModel.primaryStrategy,
          strategies: authModel.strategies,
          csrfDetected: authModel.csrfProtection.detected,
          loginEndpointCount: authModel.loginEndpoints.length,
        },
        findings: [
          {
            id: `find-auth-${task.id}`,
            category: 'auth-discovery',
            summary: `Primary auth strategy: ${authModel.primaryStrategy}`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'primaryAuthStrategy',
            value: authModel.primaryStrategy,
            details: {
              strategies: authModel.strategies,
              csrfDetected: authModel.csrfProtection.detected,
              secretRefCount: authModel.requiredSecretRefs.length,
            },
          },
        ],
        evidence: [
          ...authModel.evidence,
          {
            id: `ev-auth-agent-${task.id}`,
            type: 'analysis_note',
            source: authDef.id,
            summary: `Authentication model persisted for ${appId} with zero raw credentials`,
            capturedAt: nowIso(),
            sourceTaskId: task.id,
            sourceAgentId: authDef.id,
          },
        ],
        memoryRecordIds: [memRecord.id],
      });
    });
  }

  if (topologyDef) {
    registry.register(topologyDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsedTopo = ApplicationTopologyGraphSchema.safeParse(task.input['topology']);

      const topology: ApplicationTopologyGraph = parsedTopo.success
        ? parsedTopo.data
        : ApplicationTopologyGraphSchema.parse({
            applicationId: appId,
            environment: String(task.input['environment'] ?? 'local'),
            nodes: [],
            edges: [],
            relationships: [],
            entryPoints: [],
            externalDependencies: [],
            evidence: [],
            generatedAt: nowIso(),
          });

      const memRecord = await context.memory.putJson({
        id: `topology-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Application Topology: ${appId} (${topology.nodes.length} nodes, ${topology.edges.length} edges)`,
        tags: ['p2', 'topology', topology.environment],
        content: redactUnknownValue(topology).value as Record<string, unknown>,
        confidence: 0.9,
      });

      return buildResult({
        task,
        agentId: topologyDef.id,
        startedAt,
        summary: `Persisted application topology for "${appId}": ${topology.nodes.length} nodes, ${topology.edges.length} edges, ${topology.relationships.length} request/response relationships.`,
        output: {
          applicationId: appId,
          nodeCount: topology.nodes.length,
          edgeCount: topology.edges.length,
          relationshipCount: topology.relationships.length,
          externalDependencies: topology.externalDependencies,
        },
        findings: [
          {
            id: `find-topo-${task.id}`,
            category: 'application-topology',
            summary: `Topology graph built with ${topology.nodes.length} nodes and ${topology.edges.length} edges`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'topologyNodeCount',
            value: topology.nodes.length,
            details: {
              edgeCount: topology.edges.length,
              relationshipCount: topology.relationships.length,
              externalDependencies: topology.externalDependencies,
            },
          },
        ],
        evidence: [
          ...topology.evidence,
          {
            id: `ev-topo-agent-${task.id}`,
            type: 'analysis_note',
            source: topologyDef.id,
            summary: `Application topology graph persisted for ${appId}`,
            capturedAt: nowIso(),
            sourceTaskId: task.id,
            sourceAgentId: topologyDef.id,
          },
        ],
        memoryRecordIds: [memRecord.id],
      });
    });
  }
}
