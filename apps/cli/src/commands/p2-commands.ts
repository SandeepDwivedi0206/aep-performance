import { join } from 'node:path';
import {
  ApplicationDiscoveryService,
  ApplicationRegistry,
  createBrowserExplorationAdapter,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { PolicyEngine } from '@ape/policy';
import {
  BrowserExplorationEngineSchema,
  ValidationError,
  atomicWriteJson,
  ensureApeWorkspace,
  safeReadText,
  type ApplicationConfig,
  type BrowserExplorationEngine,
} from '@ape/shared';
import { mkdir } from 'node:fs/promises';

export interface CommandIo {
  readonly cwd: string;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

export type CliFlags = Record<string, string | boolean>;

function getStr(flags: CliFlags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function getCsv(flags: CliFlags, key: string): string[] {
  const raw = getStr(flags, key);
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function handleAppAdd(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape app add <appId> --name "<Name>" --url <baseUrl> [--env local|development|staging|testing|production] [--allowed-domains d1,d2] [--openapi <path>] [--har <p1,p2>] [--source <dir>] [--overwrite] [--json]\n',
    );
    return 2;
  }

  const name = getStr(flags, 'name') ?? appId;
  const baseUrl = getStr(flags, 'url');
  if (!baseUrl) {
    io.writeErr('Missing required option: --url <baseUrl>\n');
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const registry = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);

  const envRaw = getStr(flags, 'env') ?? 'local';
  const validEnvs: readonly ApplicationConfig['environment'][] = [
    'local',
    'development',
    'staging',
    'testing',
    'production',
  ];
  if (!validEnvs.includes(envRaw as ApplicationConfig['environment'])) {
    throw new ValidationError(`Invalid environment "${envRaw}". Expected: ${validEnvs.join(', ')}`);
  }

  const harPaths = getCsv(flags, 'har');
  const openApiPath = getStr(flags, 'openapi');
  const sourceRoot = getStr(flags, 'source');
  const description = getStr(flags, 'description');

  const app = await registry.registerApplication(
    {
      id: appId,
      name,
      ...(description !== undefined ? { description } : {}),
      baseUrl,
      environment: envRaw as ApplicationConfig['environment'],
      allowedDomains: getCsv(flags, 'allowed-domains'),
      readOnlyExploration: flags['allow-mutations'] !== true,
      tags: getCsv(flags, 'tags'),
      ...(openApiPath !== undefined ? { openApiPath } : {}),
      ...(harPaths.length > 0 ? { harPaths } : {}),
      ...(sourceRoot !== undefined ? { sourceRoot } : {}),
      overwrite: flags['overwrite'] === true,
    },
    policyEngine,
  );

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ registered: true, application: app }, null, 2)}\n`);
  } else {
    io.writeOut(`Registered application "${app.id}" (${app.name})\n`);
    io.writeOut(`  Base URL:       ${app.baseUrl}\n`);
    io.writeOut(`  Environment:    ${app.environment}\n`);
    io.writeOut(`  AllowedDomains: ${app.allowedDomains.join(', ')}\n`);
    io.writeOut(`  Read-Only:      ${String(app.readOnlyExploration)}\n`);
  }
  return 0;
}

export async function handleAppInspect(
  io: CommandIo,
  appId: string | undefined,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr('Usage: ape app inspect <appId> [--json]\n');
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const registry = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const app = await registry.requireApplication(appId);
  const memoryManager = new LocalMemoryManager(io.cwd);
  const memoryRecords = await memoryManager.search({ applicationId: appId });

  const bundlePath = join(io.cwd, 'artifacts', appId, 'discovery', 'discovery-bundle.json');
  const rawBundle = await safeReadText(bundlePath);
  let discoverySummary: Record<string, unknown> | null = null;
  if (rawBundle) {
    try {
      const parsed = JSON.parse(rawBundle) as {
        endpointInventory?: { endpoints?: unknown[] };
        authModel?: { primaryStrategy?: string };
        topology?: { nodes?: unknown[]; edges?: unknown[] };
        generatedAt?: string;
      };
      discoverySummary = {
        endpointCount: parsed.endpointInventory?.endpoints?.length ?? 0,
        primaryAuthStrategy: parsed.authModel?.primaryStrategy ?? 'none',
        topologyNodes: parsed.topology?.nodes?.length ?? 0,
        topologyEdges: parsed.topology?.edges?.length ?? 0,
        generatedAt: parsed.generatedAt ?? null,
      };
    } catch {
      discoverySummary = null;
    }
  }

  const payload = {
    application: app,
    memoryRecordCount: memoryRecords.length,
    memoryCategories: Array.from(new Set(memoryRecords.map((r) => r.category))),
    discovery: discoverySummary,
  };

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.writeOut(`Application: ${app.id} (${app.name})\n`);
    io.writeOut(`  Base URL:       ${app.baseUrl}\n`);
    io.writeOut(`  Environment:    ${app.environment}\n`);
    io.writeOut(`  AllowedDomains: ${app.allowedDomains.join(', ')}\n`);
    io.writeOut(`  Read-Only:      ${String(app.readOnlyExploration)}\n`);
    io.writeOut(`  Memory Records: ${memoryRecords.length}\n`);
    if (discoverySummary) {
      io.writeOut(
        `  Discovery:      endpoints=${String(discoverySummary['endpointCount'])} auth=${String(discoverySummary['primaryAuthStrategy'])} topology=${String(discoverySummary['topologyNodes'])}n/${String(discoverySummary['topologyEdges'])}e\n`,
      );
    } else {
      io.writeOut('  Discovery:      not yet run (use `ape discover <appId>`)\n');
    }
  }
  return 0;
}

export async function handleDiscover(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape discover <appId> [--openapi <path>] [--har <p1,p2>] [--source <dir>] [--env <env>] [--with-browser] [--engine deterministic-local|ego-lite|playwright] [--json]\n',
    );
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const appRegistry = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const service = new ApplicationDiscoveryService({
    workspaceRoot: io.cwd,
    policyEngine,
    appRegistry,
  });

  const engineRaw = getStr(flags, 'engine') ?? 'deterministic-local';
  const parsedEngine = BrowserExplorationEngineSchema.safeParse(engineRaw);
  if (!parsedEngine.success) {
    throw new ValidationError(
      `Invalid browser engine "${engineRaw}". Expected: deterministic-local, ego-lite, playwright`,
    );
  }

  const harPaths = getCsv(flags, 'har');
  const openApiPath = getStr(flags, 'openapi');
  const sourceRoot = getStr(flags, 'source');
  const env = getStr(flags, 'env');
  const approvedBy = getStr(flags, 'approved-by');

  const result = await service.runDiscovery({
    applicationId: appId,
    ...(env ? { environment: env } : {}),
    ...(openApiPath ? { openApiPath } : {}),
    ...(harPaths.length > 0 ? { harPaths } : {}),
    ...(sourceRoot ? { sourceRoot } : {}),
    includeBrowserExploration: flags['with-browser'] === true,
    browserEngine: parsedEngine.data,
    ...(flags['allow-mutations'] === true ? { allowStateChanges: true } : {}),
    ...(approvedBy ? { approvedBy } : {}),
  });

  // Persist structured summary in isolated per-application local memory
  const memoryManager = new LocalMemoryManager(io.cwd);
  await memoryManager.putJson({
    id: `discovery-inventory-${appId}`,
    applicationId: appId,
    category: 'applications',
    title: `Discovery Summary: ${appId} (${result.bundle.environment})`,
    tags: ['p2', 'discovery', result.bundle.environment],
    sourceAgentId: 'p2-application-discovery-agent',
    content: {
      applicationId: appId,
      environment: result.bundle.environment,
      endpointCount: result.bundle.endpointInventory.endpoints.length,
      primaryAuthStrategy: result.bundle.authModel.primaryStrategy,
      topologyNodes: result.bundle.topology.nodes.length,
      topologyEdges: result.bundle.topology.edges.length,
      redactedCount: result.bundle.redactedCount,
      discoveredFrom: result.bundle.endpointInventory.discoveredFrom,
      bundleArtifact: result.artifactPaths.bundleFile,
    },
    confidence: 0.92,
  });

  if (jsonOutput) {
    io.writeOut(
      `${JSON.stringify(
        {
          applicationId: appId,
          environment: result.bundle.environment,
          endpointCount: result.bundle.endpointInventory.endpoints.length,
          authStrategy: result.bundle.authModel.primaryStrategy,
          topologyNodes: result.bundle.topology.nodes.length,
          topologyEdges: result.bundle.topology.edges.length,
          redactedCount: result.bundle.redactedCount,
          artifacts: result.artifactPaths,
          bundle: result.bundle,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.writeOut(`Discovery completed for "${appId}" (${result.bundle.environment})\n`);
    io.writeOut(`  Endpoints:      ${result.bundle.endpointInventory.endpoints.length}\n`);
    io.writeOut(`  Auth Strategy:  ${result.bundle.authModel.primaryStrategy}\n`);
    io.writeOut(
      `  Topology:       ${result.bundle.topology.nodes.length} nodes, ${result.bundle.topology.edges.length} edges\n`,
    );
    io.writeOut(`  Redacted Items: ${result.bundle.redactedCount}\n`);
    io.writeOut(`  Artifacts Dir:  ${result.artifactPaths.dir}\n`);
  }
  return 0;
}

export async function handleExplore(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape explore <appId> [--engine deterministic-local|ego-lite|playwright] [--url <startUrl>] [--max-pages <n>] [--allow-mutations --approved-by <actor>] [--json]\n',
    );
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const appRegistry = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const app = await appRegistry.requireApplication(appId);

  const engineRaw = getStr(flags, 'engine') ?? 'deterministic-local';
  const parsedEngine = BrowserExplorationEngineSchema.safeParse(engineRaw);
  if (!parsedEngine.success) {
    throw new ValidationError(
      `Invalid browser engine "${engineRaw}". Expected: deterministic-local, ego-lite, playwright`,
    );
  }
  const engine: BrowserExplorationEngine = parsedEngine.data;

  const maxPagesRaw = getStr(flags, 'max-pages');
  const maxPages = maxPagesRaw !== undefined ? Number.parseInt(maxPagesRaw, 10) : 10;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new ValidationError(`Invalid --max-pages value "${maxPagesRaw ?? ''}"`);
  }

  const startUrl = getStr(flags, 'url') ?? app.baseUrl;
  const approvedBy = getStr(flags, 'approved-by');
  const allowedDomains = Array.from(
    new Set([new URL(app.baseUrl).hostname.toLowerCase(), ...app.allowedDomains]),
  );

  const adapter = createBrowserExplorationAdapter(engine, policyEngine);
  const trace = await adapter.explore({
    applicationId: app.id,
    environment: getStr(flags, 'env') ?? app.environment,
    startUrl,
    allowedDomains,
    maxPages,
    allowStateChanges: flags['allow-mutations'] === true,
    ...(approvedBy ? { approvedBy } : {}),
  });

  const artifactDir = join(io.cwd, 'artifacts', app.id, 'discovery');
  await mkdir(artifactDir, { recursive: true });
  const traceFile = join(artifactDir, 'browser-trace.json');
  await atomicWriteJson(traceFile, trace);

  const memoryManager = new LocalMemoryManager(io.cwd);
  await memoryManager.putJson({
    id: `browser-trace-${app.id}`,
    applicationId: app.id,
    category: 'applications',
    title: `Browser Exploration Trace: ${app.id} (${trace.engine})`,
    tags: ['p2', 'browser-exploration', trace.engine],
    sourceAgentId: 'p2-browser-exploration-agent',
    content: {
      traceId: trace.traceId,
      engine: trace.engine,
      isDeterministicTestAdapter: trace.isDeterministicTestAdapter,
      readOnlyEnforced: trace.readOnlyEnforced,
      pageCount: trace.pages.length,
      interactionCount: trace.interactions.length,
      networkCallCount: trace.networkCalls.length,
      blockedUrlCount: trace.blockedUrls.length,
      redactedCount: trace.redactedCount,
      traceArtifact: traceFile,
    },
    confidence: 0.88,
  });

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ traceFile, trace }, null, 2)}\n`);
  } else {
    io.writeOut(`Browser exploration completed for "${app.id}" using ${trace.engine}\n`);
    io.writeOut(`  Pages Visited:  ${trace.pages.length}\n`);
    io.writeOut(`  Interactions:   ${trace.interactions.length}\n`);
    io.writeOut(`  Network Calls:  ${trace.networkCalls.length}\n`);
    io.writeOut(`  Blocked URLs:   ${trace.blockedUrls.length}\n`);
    io.writeOut(`  Redacted Items: ${trace.redactedCount}\n`);
    io.writeOut(`  Trace Artifact: ${traceFile}\n`);
  }
  return 0;
}
