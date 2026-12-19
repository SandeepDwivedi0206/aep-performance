import { createHash } from 'node:crypto';
import {
  ApiEndpointSchema,
  ApplicationTopologyGraphSchema,
  AuthFlowModelSchema,
  CURRENT_SCHEMA_VERSION,
  EndpointInventorySchema,
  type ApiEndpoint,
  type ApplicationTopologyGraph,
  type AuthFlowModel,
  type AuthFlowStep,
  type AuthStrategy,
  type AuthTokenLocation,
  type BrowserExplorationTrace,
  type EndpointInventory,
  type EvidenceReference,
  type RequestResponseRelationship,
  type SecretReference,
  type TopologyEdge,
  type TopologyNode,
} from '@ape/shared';
import { makeEndpointId } from './openapi-discovery.js';

export function mergeEndpoints(endpointLists: readonly (readonly ApiEndpoint[])[]): ApiEndpoint[] {
  const merged = new Map<string, ApiEndpoint>();

  for (const list of endpointLists) {
    for (const ep of list) {
      const key = `${ep.method}:${ep.normalizedPath}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(
          key,
          ApiEndpointSchema.parse({ ...ep, id: makeEndpointId(ep.method, ep.normalizedPath) }),
        );
        continue;
      }

      const paramMap = new Map(existing.parameters.map((p) => [`${p.in}:${p.name}`, p]));
      for (const p of ep.parameters) {
        const pk = `${p.in}:${p.name}`;
        if (!paramMap.has(pk)) {
          paramMap.set(pk, p);
        }
      }

      merged.set(
        key,
        ApiEndpointSchema.parse({
          ...existing,
          summary: existing.summary || ep.summary,
          tags: Array.from(new Set([...existing.tags, ...ep.tags])),
          parameters: Array.from(paramMap.values()),
          requestContentTypes: Array.from(
            new Set([...existing.requestContentTypes, ...ep.requestContentTypes]),
          ),
          responseStatuses: Array.from(
            new Set([...existing.responseStatuses, ...ep.responseStatuses]),
          ).sort((a, b) => a - b),
          responseContentTypes: Array.from(
            new Set([...existing.responseContentTypes, ...ep.responseContentTypes]),
          ),
          requiresAuth: existing.requiresAuth || ep.requiresAuth,
          authSchemes: Array.from(new Set([...existing.authSchemes, ...ep.authSchemes])),
          isStateChanging: existing.isStateChanging || ep.isStateChanging,
          sources: Array.from(new Set([...existing.sources, ...ep.sources])),
          evidenceIds: Array.from(new Set([...existing.evidenceIds, ...ep.evidenceIds])),
          confidence: Math.min(1, Math.max(existing.confidence, ep.confidence) + 0.03),
        }),
      );
    }
  }

  return Array.from(merged.values()).sort((a, b) =>
    `${a.normalizedPath}:${a.method}`.localeCompare(`${b.normalizedPath}:${b.method}`),
  );
}

export function buildEndpointInventory(params: {
  applicationId: string;
  environment: string;
  baseUrl: string;
  endpointLists: readonly (readonly ApiEndpoint[])[];
  discoveredFrom: readonly string[];
  evidence: readonly EvidenceReference[];
}): EndpointInventory {
  return EndpointInventorySchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: params.applicationId,
    environment: params.environment,
    baseUrl: params.baseUrl,
    endpoints: mergeEndpoints(params.endpointLists),
    discoveredFrom: Array.from(new Set(params.discoveredFrom)),
    evidence: [...params.evidence],
    generatedAt: new Date().toISOString(),
  });
}

export function synthesizeAuthFlowModel(params: {
  applicationId: string;
  environment: string;
  endpoints: readonly ApiEndpoint[];
  detectedStrategies: readonly AuthStrategy[];
  tokenLocations?: readonly AuthTokenLocation[];
  csrfHeaderName?: string;
  secretRefs?: readonly SecretReference[];
  evidence: readonly EvidenceReference[];
}): AuthFlowModel {
  const strategies = new Set<AuthStrategy>(params.detectedStrategies);
  const loginEndpoints: string[] = [];
  const logoutEndpoints: string[] = [];
  const refreshEndpoints: string[] = [];
  const tokenLocations: AuthTokenLocation[] = [...(params.tokenLocations ?? [])];

  let csrfDetected = Boolean(params.csrfHeaderName);

  for (const ep of params.endpoints) {
    const lowerPath = ep.normalizedPath.toLowerCase();
    if (
      /\/(login|signin|sign-in|authenticate|oauth\/token|auth\/token|sessions?)$/.test(lowerPath)
    ) {
      if (ep.method === 'POST') {
        loginEndpoints.push(`${ep.method} ${ep.normalizedPath}`);
      }
    }
    if (/\/(logout|signout|sign-out)$/.test(lowerPath)) {
      logoutEndpoints.push(`${ep.method} ${ep.normalizedPath}`);
    }
    if (/\/(refresh|token\/refresh|auth\/refresh)$/.test(lowerPath)) {
      refreshEndpoints.push(`${ep.method} ${ep.normalizedPath}`);
    }
    if (/csrf|xsrf/.test(lowerPath)) {
      csrfDetected = true;
      strategies.add('csrf_form');
    }
  }

  if (strategies.size === 0) {
    strategies.add(params.endpoints.some((e) => e.requiresAuth) ? 'custom' : 'none');
  }

  const orderedStrategies = Array.from(strategies);
  const primaryStrategy: AuthStrategy = orderedStrategies.find((s) => s !== 'none') ?? 'none';

  const steps: AuthFlowStep[] = [];
  let order = 1;
  if (csrfDetected) {
    const csrfEp = params.endpoints.find((e) => /csrf|xsrf/i.test(e.normalizedPath));
    steps.push({
      order: order++,
      description: 'Fetch CSRF anti-forgery token before state-changing or login requests',
      method: csrfEp?.method ?? 'GET',
      path: csrfEp?.normalizedPath ?? '/api/v1/auth/csrf',
      emitsTokens: ['csrf_token'],
      consumesTokens: [],
    });
  }
  for (const login of loginEndpoints) {
    const [methodRaw, path] = login.split(' ');
    steps.push({
      order: order++,
      description: 'Authenticate using configured secret reference credentials',
      method: (methodRaw as AuthFlowStep['method']) ?? 'POST',
      path: path ?? '/login',
      emitsTokens: primaryStrategy === 'cookie_session' ? ['session_cookie'] : ['access_token'],
      consumesTokens: csrfDetected ? ['csrf_token'] : [],
    });
  }
  if (refreshEndpoints.length > 0) {
    const [methodRaw, path] = (refreshEndpoints[0] ?? 'POST /auth/refresh').split(' ');
    steps.push({
      order: order++,
      description: 'Refresh expiring authentication credentials',
      method: (methodRaw as AuthFlowStep['method']) ?? 'POST',
      path: path ?? '/auth/refresh',
      emitsTokens: ['access_token'],
      consumesTokens: ['refresh_token'],
    });
  }

  return AuthFlowModelSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: params.applicationId,
    environment: params.environment,
    strategies: orderedStrategies,
    primaryStrategy,
    loginEndpoints: Array.from(new Set(loginEndpoints)),
    logoutEndpoints: Array.from(new Set(logoutEndpoints)),
    refreshEndpoints: Array.from(new Set(refreshEndpoints)),
    tokenLocations,
    csrfProtection: {
      detected: csrfDetected,
      ...(params.csrfHeaderName ? { headerName: params.csrfHeaderName } : {}),
    },
    steps,
    requiredSecretRefs: [...(params.secretRefs ?? [])],
    confidence:
      orderedStrategies.includes('none') && !params.endpoints.some((e) => e.requiresAuth)
        ? 0.8
        : loginEndpoints.length > 0 || tokenLocations.length > 0
          ? 0.9
          : 0.72,
    evidence: [...params.evidence],
    generatedAt: new Date().toISOString(),
  });
}

function safeNodeId(prefix: string, raw: string): string {
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10);
  return `${prefix}-${hash}`;
}

export function buildApplicationTopology(params: {
  applicationId: string;
  environment: string;
  inventory: EndpointInventory;
  authModel: AuthFlowModel;
  browserTrace?: BrowserExplorationTrace;
  relationships?: readonly RequestResponseRelationship[];
  externalHosts?: readonly string[];
  evidence: readonly EvidenceReference[];
}): ApplicationTopologyGraph {
  const nodeMap = new Map<string, TopologyNode>();
  const edgeMap = new Map<string, TopologyEdge>();
  const entryPoints = new Set<string>();
  const relationships: RequestResponseRelationship[] = [...(params.relationships ?? [])];

  const addNode = (node: TopologyNode): void => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node);
    }
  };
  const addEdge = (
    from: string,
    to: string,
    relation: TopologyEdge['relation'],
    evidenceIds: readonly string[],
  ): void => {
    const id = `edge-${createHash('sha256').update(`${from}:${relation}:${to}`).digest('hex').slice(0, 10)}`;
    if (!edgeMap.has(id)) {
      edgeMap.set(id, { id, from, to, relation, weight: 1, evidenceIds: [...evidenceIds] });
    }
  };

  // Auth service node if auth is used
  let authNodeId: string | undefined;
  if (params.authModel.primaryStrategy !== 'none') {
    authNodeId = safeNodeId('auth', `${params.applicationId}:${params.authModel.primaryStrategy}`);
    addNode({
      id: authNodeId,
      kind: 'auth_service',
      label: `Auth (${params.authModel.primaryStrategy})`,
      metadata: {
        strategies: params.authModel.strategies,
        loginEndpoints: params.authModel.loginEndpoints,
      },
    });
  }

  // API endpoint nodes
  const endpointNodeByKey = new Map<string, string>();
  for (const ep of params.inventory.endpoints) {
    const key = `${ep.method} ${ep.normalizedPath}`;
    addNode({
      id: ep.id,
      kind: 'api_endpoint',
      label: key,
      metadata: {
        method: ep.method,
        normalizedPath: ep.normalizedPath,
        requiresAuth: ep.requiresAuth,
        isStateChanging: ep.isStateChanging,
        sources: ep.sources,
      },
    });
    endpointNodeByKey.set(key, ep.id);
    if (ep.requiresAuth && authNodeId) {
      addEdge(ep.id, authNodeId, 'authenticates_via', ep.evidenceIds);
    }
  }

  // Browser page nodes, navigation edges, and page -> API edges
  if (params.browserTrace) {
    const pageNodeByPath = new Map<string, string>();
    for (const page of params.browserTrace.pages) {
      const nodeId = safeNodeId('page', page.path);
      pageNodeByPath.set(page.path, nodeId);
      addNode({
        id: nodeId,
        kind: 'page',
        label: `${page.path}${page.title ? ` (${page.title})` : ''}`,
        metadata: { url: page.url, componentCount: page.components.length },
      });
      if (page.path === '/' || pagesEntryMatch(page.url, params.browserTrace.startUrl)) {
        entryPoints.add(nodeId);
      }
    }

    for (const page of params.browserTrace.pages) {
      const fromId = pageNodeByPath.get(page.path);
      if (!fromId) {
        continue;
      }
      for (const link of page.outboundLinks) {
        const toId = pageNodeByPath.get(link);
        if (toId && toId !== fromId) {
          addEdge(
            fromId,
            toId,
            'navigates_to',
            params.browserTrace.evidence.map((e) => e.id),
          );
        }
      }
      for (const callId of page.networkCallIds) {
        const call = params.browserTrace.networkCalls.find((c) => c.id === callId);
        if (!call) {
          continue;
        }
        const epKey = `${call.method} ${call.normalizedPath}`;
        let epNodeId = endpointNodeByKey.get(epKey);
        if (!epNodeId) {
          epNodeId = makeEndpointId(call.method, call.normalizedPath);
          addNode({
            id: epNodeId,
            kind: 'api_endpoint',
            label: epKey,
            metadata: {
              method: call.method,
              normalizedPath: call.normalizedPath,
              sources: ['browser'],
            },
          });
          endpointNodeByKey.set(epKey, epNodeId);
        }
        addEdge(
          fromId,
          epNodeId,
          'calls_api',
          params.browserTrace.evidence.map((e) => e.id),
        );
        relationships.push({
          id: `rel-${createHash('sha256').update(`page:${page.path}->${epKey}`).digest('hex').slice(0, 10)}`,
          sourceEndpoint: `PAGE ${page.path}`,
          targetEndpoint: epKey,
          relationshipType: 'page_to_api',
          fieldOrHeader: 'fetch',
          confidence: 0.9,
          evidenceIds: params.browserTrace.evidence.map((e) => e.id),
        });
      }
    }
  }

  // Request-to-response relationships between API endpoints
  for (const rel of relationships) {
    const srcId = endpointNodeByKey.get(rel.sourceEndpoint);
    const tgtId = endpointNodeByKey.get(rel.targetEndpoint);
    if (srcId && tgtId && srcId !== tgtId) {
      addEdge(srcId, tgtId, 'feeds_data_to', rel.evidenceIds);
    }
  }

  // External host dependencies
  const appHost = new URL(params.inventory.baseUrl).hostname.toLowerCase();
  const externalDependencies: string[] = [];
  for (const host of params.externalHosts ?? []) {
    const lower = host.toLowerCase();
    if (lower !== appHost) {
      externalDependencies.push(lower);
      const extId = safeNodeId('ext', lower);
      addNode({
        id: extId,
        kind: 'external_service',
        label: lower,
        metadata: { hostname: lower },
      });
      for (const epId of entryPoints) {
        addEdge(epId, extId, 'depends_on', []);
      }
    }
  }

  if (entryPoints.size === 0 && params.inventory.endpoints.length > 0) {
    const first = params.inventory.endpoints[0];
    if (first) {
      entryPoints.add(first.id);
    }
  }

  return ApplicationTopologyGraphSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    applicationId: params.applicationId,
    environment: params.environment,
    nodes: Array.from(nodeMap.values()),
    edges: Array.from(edgeMap.values()),
    relationships,
    entryPoints: Array.from(entryPoints),
    externalDependencies: Array.from(new Set(externalDependencies)),
    evidence: [...params.evidence],
    generatedAt: new Date().toISOString(),
  });
}

function pagesEntryMatch(pageUrl: string, startUrl: string): boolean {
  try {
    return new URL(pageUrl).pathname === new URL(startUrl).pathname;
  } catch {
    return false;
  }
}
