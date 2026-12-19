import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LocalSecretProvider, type PolicyEngine } from '@ape/policy';
import {
  ApiEndpointSchema,
  CURRENT_SCHEMA_VERSION,
  DiscoveryBundleSchema,
  ValidationError,
  atomicWriteJson,
  safeReadText,
  type ApiEndpoint,
  type AuthStrategy,
  type AuthTokenLocation,
  type BrowserExplorationEngine,
  type BrowserExplorationTrace,
  type DiscoveryBundle,
  type EvidenceReference,
  type ExplorationBoundary,
  type RequestResponseRelationship,
  type SanitizedAuthObservation,
} from '@ape/shared';
import { classifyEndpointRisk } from './api-verification.js';
import { ApplicationRegistry } from './application-registry.js';
import {
  createBrowserExplorationAdapter,
  type DeterministicPageFixture,
} from './browser-exploration.js';
import { ingestHarDocument } from './har-discovery.js';
import { LiveHttpExplorer, type LiveExplorationCoverageSummary } from './live-http-explorer.js';
import { discoverFromOpenApiDocument, makeEndpointId } from './openapi-discovery.js';
import { scanSourceCodeIntelligence } from './source-intelligence.js';
import {
  buildApplicationTopology,
  buildEndpointInventory,
  synthesizeAuthFlowModel,
} from './topology-builder.js';

export interface RunDiscoveryOptions {
  readonly applicationId: string;
  readonly environment?: string;
  readonly openApiPath?: string;
  readonly harPaths?: readonly string[];
  readonly sourceRoot?: string;
  readonly includeBrowserExploration?: boolean;
  readonly browserEngine?: BrowserExplorationEngine;
  readonly browserMaxPages?: number;
  readonly includeLiveHttpExploration?: boolean;
  readonly explorationBoundary?: Partial<ExplorationBoundary>;
  readonly seedPaths?: readonly string[];
  readonly authHeaders?: Readonly<Record<string, string>>;
  readonly resolveAuthHeaders?: () => Promise<Record<string, string>>;
  readonly onAuthUnauthorized?: () => Promise<Record<string, string> | undefined>;
  readonly allowStateChanges?: boolean;
  readonly approvedBy?: string;
  readonly fixtureMode?: 'storefront' | 'authenticated_app';
  readonly fixturePages?: readonly DeterministicPageFixture[];
}

export interface RunDiscoveryResult {
  readonly bundle: DiscoveryBundle;
  readonly liveExplorationCoverage?: LiveExplorationCoverageSummary;
  readonly authObservations?: SanitizedAuthObservation[];
  readonly inferredSchemas?: Record<string, Record<string, string>>;
  readonly artifactPaths: {
    readonly dir: string;
    readonly bundleFile: string;
    readonly endpointsFile: string;
    readonly authModelFile: string;
    readonly topologyFile: string;
    readonly browserTraceFile?: string;
  };
}

/**
 * Deduplicates discovered API endpoints across OpenAPI, HAR, source code,
 * ego(lite), Playwright, and LiveHttpExplorer by `(method, normalizedPath)`.
 * Preserves all metadata, assigns `riskClass`, and ALWAYS initializes
 * `verificationStatus: 'discovered'` (never equating discovery with verification).
 */
export function deduplicateDiscoveredEndpoints(
  endpointLists: readonly (readonly ApiEndpoint[])[],
): ApiEndpoint[] {
  const merged = new Map<string, ApiEndpoint>();

  for (const list of endpointLists) {
    for (const ep of list) {
      const key = `${ep.method}:${ep.normalizedPath}`;
      const existing = merged.get(key);
      const computedRisk = ep.riskClass ?? classifyEndpointRisk(ep);
      const primaryContentType = ep.contentType ?? ep.responseContentTypes[0];

      if (!existing) {
        merged.set(
          key,
          ApiEndpointSchema.parse({
            ...ep,
            id: makeEndpointId(ep.method, ep.normalizedPath),
            verificationStatus: 'discovered',
            riskClass: computedRisk,
            ...(primaryContentType ? { contentType: primaryContentType } : {}),
            ...(ep.correlationDependencies && ep.correlationDependencies.length > 0
              ? { correlationDependencies: Array.from(new Set(ep.correlationDependencies)) }
              : {}),
          }),
        );
        continue;
      }

      const paramMap = new Map(existing.parameters.map((p) => [`${p.in}:${p.name}`, p]));
      for (const p of ep.parameters) {
        const pk = `${p.in}:${p.name}`;
        const prev = paramMap.get(pk);
        if (!prev) {
          paramMap.set(pk, p);
        } else if (!prev.required && p.required) {
          paramMap.set(pk, { ...prev, required: true });
        }
      }

      const mergedCorrDeps = Array.from(
        new Set([
          ...(existing.correlationDependencies ?? []),
          ...(ep.correlationDependencies ?? []),
        ]),
      );
      const mergedResponseContentTypes = Array.from(
        new Set([...existing.responseContentTypes, ...ep.responseContentTypes]),
      );
      const mergedContentType =
        existing.contentType ?? ep.contentType ?? mergedResponseContentTypes[0];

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
          responseContentTypes: mergedResponseContentTypes,
          ...(mergedContentType ? { contentType: mergedContentType } : {}),
          requiresAuth: existing.requiresAuth || ep.requiresAuth,
          authSchemes: Array.from(new Set([...existing.authSchemes, ...ep.authSchemes])),
          isStateChanging: existing.isStateChanging || ep.isStateChanging,
          sources: Array.from(new Set([...existing.sources, ...ep.sources])),
          evidenceIds: Array.from(new Set([...existing.evidenceIds, ...ep.evidenceIds])),
          confidence: Number(
            Math.min(1, Math.max(existing.confidence, ep.confidence) + 0.03).toFixed(4),
          ),
          verificationStatus: 'discovered',
          riskClass: existing.riskClass ?? computedRisk,
          ...(mergedCorrDeps.length > 0 ? { correlationDependencies: mergedCorrDeps } : {}),
        }),
      );
    }
  }

  return Array.from(merged.values()).sort((a, b) =>
    `${a.normalizedPath}:${a.method}`.localeCompare(`${b.normalizedPath}:${b.method}`),
  );
}

/**
 * End-to-end policy-guarded application discovery service.
 * Combines OpenAPI, HAR, source-code intelligence, browser exploration (ego-lite / Playwright /
 * deterministic-local), and LiveHttpExplorer while keeping application artifacts strictly
 * isolated under `artifacts/<appId>/discovery/`.
 */
export class ApplicationDiscoveryService {
  private readonly workspaceRoot: string;
  private readonly policyEngine: PolicyEngine;
  private readonly appRegistry: ApplicationRegistry;
  private readonly secretProvider: LocalSecretProvider;

  public constructor(params: {
    workspaceRoot: string;
    policyEngine: PolicyEngine;
    appRegistry?: ApplicationRegistry;
    secretProvider?: LocalSecretProvider;
  }) {
    this.workspaceRoot = resolve(params.workspaceRoot);
    this.policyEngine = params.policyEngine;
    this.appRegistry = params.appRegistry ?? new ApplicationRegistry(this.workspaceRoot);
    this.secretProvider = params.secretProvider ?? new LocalSecretProvider(this.workspaceRoot);
  }

  public getArtifactsDir(applicationId: string): string {
    return join(this.workspaceRoot, 'artifacts', applicationId, 'discovery');
  }

  public async runDiscovery(options: RunDiscoveryOptions): Promise<RunDiscoveryResult> {
    const app = await this.appRegistry.requireApplication(options.applicationId);
    const environment = options.environment ?? app.environment;
    const envOverride = app.environments?.[environment];
    const baseUrl = envOverride?.baseUrl ?? app.baseUrl;
    const allowedDomains = Array.from(
      new Set([
        new URL(baseUrl).hostname.toLowerCase(),
        ...app.allowedDomains,
        ...(envOverride?.allowedDomains ?? []),
      ]),
    );

    const openApiPath =
      options.openApiPath ?? envOverride?.openApiPath ?? app.openApiPath ?? app.openApiSpecPath;
    const harPaths = options.harPaths ?? envOverride?.harPaths ?? app.harPaths ?? [];
    const sourceRoot = options.sourceRoot ?? envOverride?.sourceRoot ?? app.sourceRoot;

    const knownSecrets = await this.secretProvider.collectActiveSecretValues(app.secretRefs ?? []);

    const endpointLists: ApiEndpoint[][] = [];
    const discoveredFrom: string[] = [];
    const allEvidence: EvidenceReference[] = [];
    const detectedStrategies: AuthStrategy[] = [];
    const tokenLocations: AuthTokenLocation[] = [];
    const relationships: RequestResponseRelationship[] = [];
    const externalHosts: string[] = [];
    const authObservations: SanitizedAuthObservation[] = [];
    let inferredSchemas: Record<string, Record<string, string>> | undefined;
    let liveExplorationCoverage: LiveExplorationCoverageSummary | undefined;
    let csrfHeaderName: string | undefined;
    let totalRedacted = 0;

    // 1. OpenAPI / Swagger discovery
    if (openApiPath) {
      const fullSpecPath = resolve(this.workspaceRoot, openApiPath);
      const rawSpec = await safeReadText(fullSpecPath);
      if (rawSpec === null) {
        throw new ValidationError(`OpenAPI specification file not found: ${openApiPath}`);
      }
      let parsedSpec: unknown;
      try {
        parsedSpec = JSON.parse(rawSpec);
      } catch (err) {
        throw new ValidationError(`OpenAPI specification "${openApiPath}" is not valid JSON`, {
          cause: err instanceof Error ? err.message : String(err),
        });
      }
      const oa = discoverFromOpenApiDocument(parsedSpec as Record<string, unknown>, openApiPath);
      endpointLists.push(oa.endpoints);
      discoveredFrom.push(`openapi:${openApiPath}`);
      allEvidence.push(...oa.evidence);
      detectedStrategies.push(...oa.detectedAuthStrategies);
      for (const h of oa.securitySchemeHeaders) {
        tokenLocations.push({
          kind: h.kind,
          name: h.name,
          ...(h.prefix ? { prefix: h.prefix } : {}),
        });
      }
    }

    // 2. HAR traffic ingestion (with SSRF filtering & mandatory redaction)
    for (const harPath of harPaths) {
      const fullHarPath = resolve(this.workspaceRoot, harPath);
      const rawHar = await safeReadText(fullHarPath);
      if (rawHar === null) {
        throw new ValidationError(`HAR capture file not found: ${harPath}`);
      }
      let parsedHar: unknown;
      try {
        parsedHar = JSON.parse(rawHar);
      } catch (err) {
        throw new ValidationError(`HAR file "${harPath}" is not valid JSON`, {
          cause: err instanceof Error ? err.message : String(err),
        });
      }
      const harResult = ingestHarDocument(parsedHar as Record<string, unknown>, {
        allowedDomains,
        policyEngine: this.policyEngine,
        sourceRef: harPath,
        knownSecrets,
      });
      endpointLists.push(harResult.endpoints);
      discoveredFrom.push(`har:${harPath}`);
      allEvidence.push(...harResult.evidence);
      detectedStrategies.push(...harResult.detectedAuthStrategies);
      relationships.push(...harResult.relationships);
      totalRedacted += harResult.redactedCount;
      if (harResult.csrfHeaderName) {
        csrfHeaderName = csrfHeaderName ?? harResult.csrfHeaderName;
      }
    }

    // 3. Static source-code intelligence
    if (sourceRoot) {
      const srcResult = await scanSourceCodeIntelligence({
        workspaceRoot: this.workspaceRoot,
        sourceRoot,
      });
      endpointLists.push(srcResult.endpoints);
      discoveredFrom.push(`source:${sourceRoot}`);
      allEvidence.push(...srcResult.evidence);
      externalHosts.push(...srcResult.externalHosts);
    }

    // 4. Optional browser exploration (ego-lite / Playwright / deterministic-local)
    let browserTrace: BrowserExplorationTrace | undefined;
    if (options.includeBrowserExploration) {
      const engine = options.browserEngine ?? 'deterministic-local';
      const adapter = createBrowserExplorationAdapter(engine, this.policyEngine);
      browserTrace = await adapter.explore({
        applicationId: app.id,
        environment,
        startUrl: baseUrl,
        allowedDomains,
        ...(options.browserMaxPages !== undefined ? { maxPages: options.browserMaxPages } : {}),
        ...(options.allowStateChanges !== undefined
          ? { allowStateChanges: options.allowStateChanges }
          : {}),
        ...(options.approvedBy ? { approvedBy: options.approvedBy } : {}),
        knownSecrets,
        ...(options.fixtureMode ? { fixtureMode: options.fixtureMode } : {}),
        ...(options.fixturePages ? { fixturePages: options.fixturePages } : {}),
      });
      discoveredFrom.push(`browser:${engine}`);
      allEvidence.push(...browserTrace.evidence);
      totalRedacted += browserTrace.redactedCount;

      const browserEndpoints: ApiEndpoint[] = browserTrace.networkCalls.map((call) =>
        ApiEndpointSchema.parse({
          id: makeEndpointId(call.method, call.normalizedPath),
          method: call.method,
          path: new URL(call.url).pathname,
          normalizedPath: call.normalizedPath,
          summary: `Observed during ${engine} browser exploration`,
          responseStatuses: call.status >= 100 ? [call.status] : [],
          ...(call.contentType
            ? { contentType: call.contentType, responseContentTypes: [call.contentType] }
            : {}),
          requiresAuth: call.status === 401 || call.status === 403,
          isStateChanging:
            call.method === 'POST' ||
            call.method === 'PUT' ||
            call.method === 'PATCH' ||
            call.method === 'DELETE',
          sources: ['browser'],
          evidenceIds: browserTrace?.evidence.map((e) => e.id) ?? [],
          confidence: 0.88,
          verificationStatus: 'discovered',
          riskClass: classifyEndpointRisk({
            method: call.method,
            normalizedPath: call.normalizedPath,
            path: new URL(call.url).pathname,
          }),
        }),
      );
      endpointLists.push(browserEndpoints);
    }

    // 5. Optional bounded read-only LiveHttpExplorer
    if (options.includeLiveHttpExploration) {
      const explorer = new LiveHttpExplorer(this.policyEngine, this.secretProvider);
      const boundary: Partial<ExplorationBoundary> = {
        ...(app.explorationBoundaries ?? {}),
        ...(options.explorationBoundary ?? {}),
        ...(options.allowStateChanges !== undefined
          ? { readOnly: !options.allowStateChanges }
          : {}),
      };
      const liveResult = await explorer.explore({
        applicationId: app.id,
        environment,
        baseUrl,
        allowedDomains,
        boundary,
        ...(options.approvedBy ? { approvedBy: options.approvedBy } : {}),
        ...(options.authHeaders ? { authHeaders: options.authHeaders } : {}),
        ...(options.resolveAuthHeaders ? { resolveAuthHeaders: options.resolveAuthHeaders } : {}),
        ...(options.onAuthUnauthorized ? { onAuthUnauthorized: options.onAuthUnauthorized } : {}),
        ...(app.secretRefs ? { secretRefs: app.secretRefs } : {}),
        knownSecrets,
        ...(options.seedPaths ? { seedPaths: options.seedPaths } : {}),
      });

      endpointLists.push(liveResult.endpoints);
      discoveredFrom.push('live-http-explorer');
      allEvidence.push(...liveResult.trace.evidence);
      authObservations.push(...liveResult.authObservations);
      inferredSchemas = liveResult.inferredSchemas;
      liveExplorationCoverage = liveResult.coverage;
      totalRedacted += liveResult.redactedCount;

      if (!browserTrace) {
        browserTrace = liveResult.trace;
      }

      for (const obs of liveResult.authObservations) {
        if (obs.wwwAuthenticate?.toLowerCase().includes('bearer')) {
          detectedStrategies.push('bearer_jwt');
        } else if (obs.wwwAuthenticate?.toLowerCase().includes('basic')) {
          detectedStrategies.push('basic');
        }
        if (obs.setCookieMetadata.some((c) => c.httpOnly)) {
          detectedStrategies.push('cookie_session');
        }
      }
    }

    // 6. Deduplicate endpoints across all sources (verificationStatus stays 'discovered')
    const deduplicatedEndpoints = deduplicateDiscoveredEndpoints(endpointLists);

    const endpointInventory = buildEndpointInventory({
      applicationId: app.id,
      environment,
      baseUrl,
      endpointLists: [deduplicatedEndpoints],
      discoveredFrom,
      evidence: allEvidence,
    });
    // Preserve deduplicated verificationStatus: 'discovered', riskClass, contentType, correlationDependencies
    endpointInventory.endpoints = deduplicatedEndpoints;

    const authModel = synthesizeAuthFlowModel({
      applicationId: app.id,
      environment,
      endpoints: endpointInventory.endpoints,
      detectedStrategies,
      tokenLocations,
      ...(csrfHeaderName ? { csrfHeaderName } : {}),
      secretRefs: app.secretRefs ?? [],
      evidence: allEvidence,
    });

    const topology = buildApplicationTopology({
      applicationId: app.id,
      environment,
      inventory: endpointInventory,
      authModel,
      ...(browserTrace ? { browserTrace } : {}),
      relationships,
      externalHosts,
      evidence: allEvidence,
    });

    const bundle = DiscoveryBundleSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      applicationId: app.id,
      environment,
      endpointInventory,
      authModel,
      ...(browserTrace ? { browserTrace } : {}),
      topology,
      redactedCount: totalRedacted,
      evidence: allEvidence,
      generatedAt: new Date().toISOString(),
    });

    // Persist redacted artifacts under artifacts/<appId>/discovery/
    const dir = this.getArtifactsDir(app.id);
    await mkdir(dir, { recursive: true });
    const bundleFile = join(dir, 'discovery-bundle.json');
    const endpointsFile = join(dir, 'endpoint-inventory.json');
    const authModelFile = join(dir, 'auth-model.json');
    const topologyFile = join(dir, 'topology-graph.json');
    const browserTraceFile = browserTrace ? join(dir, 'browser-trace.json') : undefined;

    await atomicWriteJson(bundleFile, bundle);
    await atomicWriteJson(endpointsFile, endpointInventory);
    await atomicWriteJson(authModelFile, authModel);
    await atomicWriteJson(topologyFile, topology);
    if (browserTrace && browserTraceFile) {
      await atomicWriteJson(browserTraceFile, browserTrace);
    }

    return {
      bundle,
      ...(liveExplorationCoverage ? { liveExplorationCoverage } : {}),
      ...(authObservations.length > 0 ? { authObservations } : {}),
      ...(inferredSchemas ? { inferredSchemas } : {}),
      artifactPaths: {
        dir,
        bundleFile,
        endpointsFile,
        authModelFile,
        topologyFile,
        ...(browserTraceFile ? { browserTraceFile } : {}),
      },
    };
  }
}
