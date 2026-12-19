import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runInteractiveTerminal } from '@ape/cli';
import {
  ApiVerificationEngine,
  CorrelationPlanStore,
  JourneyCatalogStore,
  LiveHttpExplorer,
  WorkloadAndScriptStore,
  buildWorkloadProfile,
  deduplicateDiscoveredEndpoints,
  discoverFromOpenApiDocument,
  enforceWorkloadSafetyPolicy,
  ingestHarDocument,
  validateJourneyIR,
} from '@ape/integrations';
import { TaskGraph } from '@ape/orchestrator';
import { detectUnredactedSecrets } from '@ape/policy';
import { AgentCommandRegistry, NaturalLanguageIntentParser, createApeRuntime } from '@ape/runtime';
import {
  ApiVerificationReportSchema,
  CURRENT_SCHEMA_VERSION,
  ConsolidatedPerformanceReportSchema,
  PolicyViolationError,
  type AgentTask,
  type RuntimeEvent,
} from '@ape/shared';
import {
  startSyntheticTargetApp,
  type SyntheticTargetAppHandle,
} from '../helpers/synthetic-target-app.js';

const REPO_ROOT = process.cwd();

async function collectFilesRecursively(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursively(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('P10 End-to-End Platform Verification (20 Required Test Areas)', () => {
  let targetApp: SyntheticTargetAppHandle;
  let tempWorkspace: string;

  beforeAll(async () => {
    targetApp = await startSyntheticTargetApp();
  });

  afterAll(async () => {
    await targetApp.close();
  });

  beforeEach(async () => {
    targetApp.resetRecordedRequests();
    targetApp.setForceRefreshFailure(false);
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p10-e2e-'));
  });

  afterEach(async () => {
    await rm(tempWorkspace, { recursive: true, force: true });
  });

  it('1. Interactive CLI startup: renders banner, prompt, /help table, and exits cleanly via /exit', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = '';
    output.on('data', (chunk: Buffer | string) => {
      captured += chunk.toString();
    });

    const terminalPromise = runInteractiveTerminal({
      workspaceRoot: tempWorkspace,
      sessionId: 'sess-e2e-01',
      input,
      output,
    });

    input.write('/help\n');
    input.write('/exit\n');
    input.end();

    const result = await terminalPromise;
    expect(result.sessionId).toBe('sess-e2e-01');
    expect(result.exitReason).toBe('user_exit');
    expect(result.commandsExecuted).toBe(1);
    expect(captured).toContain('APE Interactive Terminal');
    expect(captured).toContain('ape>');
    expect(captured).toContain('APE Slash Commands (34)');
    expect(captured).toContain('Goodbye.');
  }, 30_000);

  it('2. Slash command parsing: parses all 24 commands, quoted arguments, flags, and natural-language intents', () => {
    const registry = new AgentCommandRegistry();
    const parser = new NaturalLanguageIntentParser(registry);

    const allCommands = registry.list();
    expect(allCommands).toHaveLength(34);

    for (const def of allCommands) {
      const parsed = parser.parse(def.name);
      expect(parsed.kind).toBe('slash_command');
      expect(parsed.resolvedCommand).toBe(def.name);
      expect(parsed.confidence).toBe(1);
    }

    const quoted = parser.parse(
      '/app add storefront --url http://127.0.0.1:8080 --name "Synthetic Storefront App" --env local',
    );
    expect(quoted.resolvedCommand).toBe('/app');
    expect(quoted.args).toEqual(['add', 'storefront']);
    expect(quoted.flags['url']).toBe('http://127.0.0.1:8080');
    expect(quoted.flags['name']).toBe('Synthetic Storefront App');
    expect(quoted.flags['env']).toBe('local');

    const withFlags = parser.parse(
      '/load-agent --app storefront --vus 20 --duration 30s --tool k6',
    );
    expect(withFlags.resolvedCommand).toBe('/load-agent');
    expect(withFlags.flags['vus']).toBe('20');
    expect(withFlags.flags['duration']).toBe('30s');
    expect(withFlags.flags['tool']).toBe('k6');

    expect(parser.parse('explore the application routes').resolvedCommand).toBe('/explore');
    expect(parser.parse('analyze authentication and token refresh').resolvedCommand).toBe(
      '/auth-agent',
    );
    expect(parser.parse('verify api endpoints').resolvedCommand).toBe('/api-agent');
    expect(parser.parse('generate consolidated performance report').resolvedCommand).toBe(
      '/report',
    );
    expect(parser.parse('show current status').resolvedCommand).toBe('/status');
    expect(parser.parse('run a stress test').resolvedCommand).toBe('/stress-agent');
  });

  it('3. Command argument validation: returns structured validation_error diagnostics for missing or invalid arguments', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-03',
    });

    try {
      const missingUrl = await runtime.executeInput('/app add broken-app');
      expect(missingUrl.status).toBe('validation_error');
      expect(missingUrl.validationIssues?.length).toBeGreaterThan(0);

      const missingProfile = await runtime.executeInput('/credentials configure');
      expect(missingProfile.status).toBe('validation_error');
      expect(missingProfile.validationIssues?.length).toBeGreaterThan(0);

      const invalidType = await runtime.executeInput('/workload-agent --type invalid_mode');
      expect(invalidType.status).toBe('validation_error');
      expect(invalidType.validationIssues?.some((i) => i.field === 'flags.type')).toBe(true);

      const invalidVusAndApprove = await runtime.executeInput('/load-agent --vus 0 --approve');
      expect(invalidVusAndApprove.status).toBe('validation_error');
      expect(invalidVusAndApprove.validationIssues?.some((i) => i.field === 'flags.vus')).toBe(
        true,
      );
      expect(
        invalidVusAndApprove.validationIssues?.some((i) => i.field === 'flags.approved-by'),
      ).toBe(true);

      const unknownCmd = await runtime.executeInput('/does-not-exist');
      expect(unknownCmd.status).toBe('validation_error');
      expect(unknownCmd.diagnostics?.length).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('4. Application context resolution: supports /app add, list, select, inspect and persists across sessions', async () => {
    const runtimeA = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-04',
    });

    try {
      const addRes = await runtimeA.executeInput(
        `/app add storefront --url ${targetApp.baseUrl} --name "Synthetic Store" --env local`,
      );
      expect(addRes.status).toBe('completed');

      const addSecond = await runtimeA.executeInput(
        `/app add secondary-app --url ${targetApp.baseUrl} --name "Secondary" --env local`,
      );
      expect(addSecond.status).toBe('completed');

      const listRes = await runtimeA.executeInput('/app list');
      expect(listRes.status).toBe('completed');
      const apps = listRes.data?.['applications'] as Array<{ id: string }>;
      expect(apps.map((a) => a.id).sort()).toEqual(['secondary-app', 'storefront']);

      const selectRes = await runtimeA.executeInput('/app select storefront');
      expect(selectRes.status).toBe('completed');

      const inspectRes = await runtimeA.executeInput('/app inspect storefront');
      expect(inspectRes.status).toBe('completed');
      expect(inspectRes.data?.['application']).toMatchObject({
        id: 'storefront',
        baseUrl: targetApp.baseUrl,
      });
    } finally {
      await runtimeA.dispose();
    }

    // New runtime instance with same workspace & session ID restores persisted app & active selection
    const runtimeB = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-04',
    });
    try {
      const statusRes = await runtimeB.executeInput('/status');
      expect(statusRes.status).toBe('completed');
      expect(statusRes.data?.['activeApplication']).toMatchObject({
        id: 'storefront',
        baseUrl: targetApp.baseUrl,
      });
    } finally {
      await runtimeB.dispose();
    }
  }, 30_000);

  it('5. Credential profile resolution: /credentials configure, check, rotate, delete via LocalSecretProvider with zero raw secrets returned', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-05',
    });

    const initialPassword = 'SyntheticPassword_Init_9911!';
    const rotatedPassword = 'SyntheticPassword_Rot_2288!';
    const initialToken = 'syn_tok_secret_value_abc123xyz';

    try {
      const cfgRes = await runtime.executeInput(
        `/credentials configure store-creds --method bearer_token --username syn-user --password ${initialPassword} --token ${initialToken}`,
      );
      expect(cfgRes.status).toBe('completed');
      const cfgRendered = runtime.outputRenderer.renderCommandResult(cfgRes, 'json');
      expect(cfgRendered).not.toContain(initialPassword);
      expect(cfgRendered).not.toContain(initialToken);

      const checkRes = await runtime.executeInput('/credentials check store-creds');
      expect(checkRes.status).toBe('completed');
      const availability = checkRes.data?.['availability'] as {
        available: boolean;
        missingKeys: string[];
      };
      expect(availability.available).toBe(true);
      expect(availability.missingKeys).toHaveLength(0);
      const checkRendered = runtime.outputRenderer.renderCommandResult(checkRes, 'json');
      expect(checkRendered).not.toContain(initialPassword);
      expect(checkRendered).not.toContain(initialToken);

      const rotateRes = await runtime.executeInput(
        `/credentials rotate store-creds password ${rotatedPassword}`,
      );
      expect(rotateRes.status).toBe('completed');
      const rotateRendered = runtime.outputRenderer.renderCommandResult(rotateRes, 'json');
      expect(rotateRendered).not.toContain(rotatedPassword);

      // Verify LocalSecretProvider actually updated the secret in the local vault
      const rotatedHandle = await runtime.secretProvider.resolveRef({
        name: 'password',
        description: 'Rotated password reference',
        source: 'local_vault_ref',
        key: 'store-creds.password',
        required: true,
      });
      expect(rotatedHandle.revealForTransportOnly()).toBe(rotatedPassword);

      const deleteRes = await runtime.executeInput('/credentials delete store-creds');
      expect(deleteRes.status).toBe('completed');

      const afterDeleteHandle = await runtime.secretProvider.resolveRef({
        name: 'password',
        description: 'Deleted password reference',
        source: 'local_vault_ref',
        key: 'store-creds.password',
        required: false,
      });
      expect(afterDeleteHandle.revealForTransportOnly()).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('6. Agent selection: AgentRegistry selects live runtime specialist agents by capability and specializationWeight', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-06',
    });

    try {
      const capabilityExpectations: Array<{ capability: string; expectedAgentId: string }> = [
        { capability: 'application-discovery', expectedAgentId: 'live-discovery-agent' },
        {
          capability: 'authentication-intelligence',
          expectedAgentId: 'live-auth-intelligence-agent',
        },
        { capability: 'api-verification', expectedAgentId: 'live-api-verification-agent' },
        { capability: 'journey-modeling', expectedAgentId: 'live-journey-modeling-agent' },
        { capability: 'correlation-analysis', expectedAgentId: 'live-correlation-analysis-agent' },
        { capability: 'workload-modeling', expectedAgentId: 'live-workload-modeling-agent' },
        { capability: 'script-generation', expectedAgentId: 'live-script-generation-agent' },
        { capability: 'load-execution', expectedAgentId: 'live-load-execution-agent' },
        { capability: 'performance-analysis', expectedAgentId: 'live-performance-analysis-agent' },
        { capability: 'report-generation', expectedAgentId: 'live-report-generation-agent' },
      ];

      const now = new Date().toISOString();
      for (const { capability, expectedAgentId } of capabilityExpectations) {
        const isLoadExec = capability === 'load-execution';
        const sampleTask: AgentTask = {
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: `task-select-${capability}`,
          planId: 'plan-select',
          orchestrationId: 'orch-select',
          applicationId: 'storefront',
          title: `Select agent for ${capability}`,
          description: `Capability selection check for ${capability}`,
          requiredCapability: capability,
          preferredSpecialization: 'live-runtime',
          status: 'pending',
          actionType: isLoadExec ? 'execute_load_test' : 'read_only_discovery',
          readOnly: !isLoadExec,
          requiresApproval: isLoadExec,
          delegationDepth: 0,
          failedAgentIds: [],
          priority: 10,
          dependencies: [],
          input: {},
          attempts: 0,
          maxAttempts: 3,
          timeoutMs: 30_000,
          timestamps: { createdAt: now, updatedAt: now },
        };
        const decision = runtime.registry.selectBestAgent(sampleTask);
        expect(decision?.agent.definition.id).toBe(expectedAgentId);
        expect(decision?.agent.definition.deterministicTestAgent).toBe(false);
        const capMeta = decision?.agent.definition.capabilities.find((c) => c.id === capability);
        expect(capMeta?.specializationWeight).toBe(10);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('7. Master Orchestrator delegation: MasterSupervisor builds dynamic TaskGraph and executes waves without hardcoded scripts', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-07',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);

      const report = await runtime.supervisor.runObjective({
        objective: 'Discover storefront endpoints and analyze authentication flows',
        applicationId: 'storefront',
        environment: 'local',
        targetUrl: targetApp.baseUrl,
        requestedCapabilities: ['application-discovery', 'authentication-intelligence'],
      });

      expect(report.orchestration.status).toBe('completed');
      expect(report.tasks.length).toBeGreaterThanOrEqual(2);
      const sorted = TaskGraph.topologicalSort(report.tasks);
      expect(sorted.length).toBe(report.tasks.length);
      const evalResult = TaskGraph.evaluate(report.tasks);
      expect(evalResult.isSettled).toBe(true);
      expect(evalResult.allCompleted).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('8. Application exploration: /explore discovers HTML pages, forms, links, OpenAPI, and APIs strictly in read-only mode', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-08',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);

      const exploreRes = await runtime.executeInput('/explore --max-pages 10 --max-depth 2');
      expect(exploreRes.status).toBe('completed');
      expect(exploreRes.orchestrationId).toBeTruthy();

      const requests = targetApp.getRecordedRequests();
      // Assert HTML pages & APIs were observed
      const visitedPaths = new Set(requests.map((r) => `${r.method} ${r.path}`));
      expect(visitedPaths.has('GET /')).toBe(true);
      expect(visitedPaths.has('GET /catalog')).toBe(true);
      expect(visitedPaths.has('GET /login')).toBe(true);
      expect(visitedPaths.has('GET /checkout')).toBe(true);
      expect(visitedPaths.has('GET /api/catalog')).toBe(true);

      // Strict read-only invariant: ZERO POST /api/orders and ZERO DELETE /api/orders/*
      expect(requests.filter((r) => r.method === 'POST' && r.path === '/api/orders')).toHaveLength(
        0,
      );
      expect(
        requests.filter((r) => r.method === 'DELETE' && r.path.startsWith('/api/orders/')),
      ).toHaveLength(0);

      const bundleRaw = await readFile(
        join(tempWorkspace, 'artifacts', 'storefront', 'discovery', 'discovery-bundle.json'),
        'utf8',
      );
      const bundle = JSON.parse(bundleRaw) as {
        endpointInventory: {
          endpoints: Array<{ method: string; normalizedPath: string; verificationStatus: string }>;
        };
      };
      expect(bundle.endpointInventory.endpoints.length).toBeGreaterThanOrEqual(3);
      for (const ep of bundle.endpointInventory.endpoints) {
        expect(ep.verificationStatus).toBe('discovered');
      }
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('9. API discovery: merges and deduplicates endpoints across LiveHttpExplorer, OpenAPI, and HAR with verificationStatus="discovered"', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-09',
    });

    try {
      // Source 1: LiveHttpExplorer
      const explorer = new LiveHttpExplorer(runtime.policy);
      const liveResult = await explorer.explore({
        applicationId: 'storefront',
        environment: 'local',
        baseUrl: targetApp.baseUrl,
        allowedDomains: ['127.0.0.1'],
        boundary: { maxPages: 10, maxDepth: 2, maxRequests: 30, readOnly: true },
      });

      // Source 2: OpenAPI fetched from synthetic app
      const openApiRes = await fetch(`${targetApp.baseUrl}/openapi.json`);
      const openApiDoc = (await openApiRes.json()) as Record<string, unknown>;
      const oaDiscovery = discoverFromOpenApiDocument(openApiDoc, 'openapi.json');

      // Source 3: HAR capture
      const harDoc = {
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: new Date().toISOString(),
              time: 12,
              request: {
                method: 'GET',
                url: `${targetApp.baseUrl}/api/catalog`,
                headers: [{ name: 'Accept', value: 'application/json' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { mimeType: 'application/json', text: '{"items":[]}' },
              },
            },
            {
              startedDateTime: new Date().toISOString(),
              time: 15,
              request: {
                method: 'GET',
                url: `${targetApp.baseUrl}/api/search?q=Widget`,
                headers: [{ name: 'Accept', value: 'application/json' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { mimeType: 'application/json', text: '{"items":[]}' },
              },
            },
          ],
        },
      };
      const harDiscovery = ingestHarDocument(harDoc, { allowedDomains: ['127.0.0.1'] });

      const merged = deduplicateDiscoveredEndpoints([
        liveResult.endpoints,
        oaDiscovery.endpoints,
        harDiscovery.endpoints,
      ]);

      const catalogEp = merged.find(
        (e) => e.method === 'GET' && e.normalizedPath === '/api/catalog',
      );
      expect(catalogEp).toBeDefined();
      expect(catalogEp?.sources).toContain('browser');
      expect(catalogEp?.sources).toContain('openapi');
      expect(catalogEp?.sources).toContain('har');

      // Every endpoint in the deduplicated inventory must start as 'discovered'
      for (const ep of merged) {
        expect(ep.verificationStatus).toBe('discovered');
      }
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('10. API verification: verifies 8 categories with dependency chaining & required params, blocks unapproved mutations, allows approved controlled mutations', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-10',
    });

    try {
      // Save OpenAPI spec to workspace and register app with it
      const openApiRes = await fetch(`${targetApp.baseUrl}/openapi.json`);
      const openApiDoc = (await openApiRes.json()) as Record<string, unknown>;
      const openApiFile = join(tempWorkspace, 'storefront-openapi.json');
      await writeFile(openApiFile, JSON.stringify(openApiDoc, null, 2), 'utf8');

      await runtime.executeInput(
        `/app add storefront --url ${targetApp.baseUrl} --env local --openapi storefront-openapi.json`,
      );

      // Obtain a synthetic Bearer token from /api/auth/login for authenticated verification
      const loginRes = await fetch(`${targetApp.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'verify-user', password: 'syn-verify-password' }),
      });
      const loginJson = (await loginRes.json()) as { access_token: string };
      expect(loginJson.access_token).toBeTruthy();

      // Phase A: /api-agent in default read-only mode
      const apiAgentRes = await runtime.executeInput('/api-agent');
      expect(apiAgentRes.status).toBe('completed');
      expect(
        targetApp
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path === '/api/orders'),
      ).toHaveLength(0);
      expect(
        targetApp
          .getRecordedRequests()
          .filter((r) => r.method === 'DELETE' && r.path.startsWith('/api/orders/')),
      ).toHaveLength(0);

      // Phase B: Direct 8-category verification with auth headers for dependency chaining + required_parameters
      const oaEndpoints = discoverFromOpenApiDocument(
        openApiDoc,
        'storefront-openapi.json',
      ).endpoints.filter((e) =>
        [
          'GET /api/catalog',
          'GET /api/catalog/{id}',
          'GET /api/search',
          'GET /api/profile',
          'POST /api/orders',
          'DELETE /api/orders/{id}',
        ].includes(`${e.method} ${e.normalizedPath}`),
      );

      const engine = new ApiVerificationEngine(runtime.policy, runtime.secretProvider);
      const readOnlyRun = await engine.verifyEndpoints({
        applicationId: 'storefront',
        targetBaseUrl: targetApp.baseUrl,
        endpoints: oaEndpoints,
        allowedDomains: ['127.0.0.1'],
        readOnlyMode: true,
        authHeaders: { authorization: `Bearer ${loginJson.access_token}` },
        knownSecrets: [loginJson.access_token],
        workspaceRoot: tempWorkspace,
      });

      const parsedReport = ApiVerificationReportSchema.parse(readOnlyRun.report);
      expect(parsedReport.summary.verified).toBe(4); // catalog, catalog/{id}, search, profile
      expect(parsedReport.summary.blocked).toBe(2); // POST /api/orders, DELETE /api/orders/{id}

      // Check all 8 categories and dependency chaining on GET /api/catalog/{id}
      const detailResult = parsedReport.results.find(
        (r) => r.method === 'GET' && r.normalizedPath === '/api/catalog/{id}',
      );
      expect(detailResult?.verificationStatus).toBe('verified');
      expect(detailResult?.checks.map((c) => c.category).sort()).toEqual([
        'authentication',
        'dependency',
        'error_handling',
        'http_status',
        'reachability',
        'read_only_functional',
        'required_parameters',
        'response_schema',
      ]);
      expect(detailResult?.checks.find((c) => c.category === 'dependency')?.status).toBe('passed');
      expect(detailResult?.checks.find((c) => c.category === 'error_handling')?.status).toBe(
        'passed',
      );

      // Check required_parameters on GET /api/search (400 when q missing, 200 when present)
      const searchResult = parsedReport.results.find(
        (r) => r.method === 'GET' && r.normalizedPath === '/api/search',
      );
      expect(searchResult?.verificationStatus).toBe('verified');
      const reqParamCheck = searchResult?.checks.find((c) => c.category === 'required_parameters');
      expect(reqParamCheck?.status).toBe('passed');
      expect(reqParamCheck?.detail).toContain('400');

      // Zero mutating calls before approval
      expect(
        targetApp
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path === '/api/orders'),
      ).toHaveLength(0);

      // Phase C: Approved controlled mutating verification
      const approvedRun = await engine.verifyEndpoints({
        applicationId: 'storefront',
        targetBaseUrl: targetApp.baseUrl,
        endpoints: oaEndpoints.filter((e) => e.method === 'POST' || e.method === 'DELETE'),
        allowedDomains: ['127.0.0.1'],
        readOnlyMode: false,
        approvedBy: 'qa-approver',
        authHeaders: { authorization: `Bearer ${loginJson.access_token}` },
        knownSecrets: [loginJson.access_token],
        mutatingTestData: {
          'POST /api/orders': {
            body: { itemId: 'item-1' },
            expectedStatuses: [201],
          },
          'DELETE /api/orders/{id}': {
            pathParams: { id: 'ord-100' },
            expectedStatuses: [200],
          },
        },
      });
      expect(approvedRun.report.summary.verified).toBe(2);
      expect(
        targetApp
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path === '/api/orders'),
      ).toHaveLength(1);
      expect(
        targetApp
          .getRecordedRequests()
          .filter((r) => r.method === 'DELETE' && r.path === '/api/orders/ord-100'),
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('11 & 12. Journey discovery (/journey-agent) and Correlation (/correlation-agent) produce validated Journey IR and auth-aware correlation plans', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-11-12',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);
      expect((await runtime.executeInput('/explore')).status).toBe('completed');
      expect((await runtime.executeInput('/auth-agent')).status).toBe('completed');

      // 11. /journey-agent
      const journeyRes = await runtime.executeInput('/journey-agent');
      expect(journeyRes.status).toBe('completed');
      const journeyStore = new JourneyCatalogStore(tempWorkspace);
      const catalog = await journeyStore.loadCatalog('storefront');
      expect(catalog).not.toBeNull();
      expect(catalog?.journeys.length).toBeGreaterThanOrEqual(1);
      for (const journey of catalog?.journeys ?? []) {
        expect(validateJourneyIR(journey).valid).toBe(true);
      }

      // 12. /correlation-agent
      const corrRes = await runtime.executeInput('/correlation-agent');
      expect(corrRes.status).toBe('completed');
      const corrStore = new CorrelationPlanStore(tempWorkspace);
      const firstJourney = catalog?.journeys[0];
      expect(firstJourney).toBeDefined();
      if (firstJourney) {
        const plan = await corrStore.loadPlan('storefront', firstJourney.id);
        expect(plan).not.toBeNull();
        expect(plan?.validationErrors).toEqual([]);
        expect(plan?.authProfileId).toBeTruthy();
      }
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('13. Workload generation: /workload-agent creates Load, Stress, Spike, and Endurance models with safety bounds', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-13',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);
      expect((await runtime.executeInput('/explore')).status).toBe('completed');
      expect((await runtime.executeInput('/journey-agent')).status).toBe('completed');

      const wlStore = new WorkloadAndScriptStore(tempWorkspace);

      for (const cmd of [
        '/workload-agent --type load --vus 12 --duration 30s',
        '/workload-agent --type stress --vus 10 --max-vus 30 --step 5 --duration 30s',
        '/workload-agent --type spike --vus 25 --duration 20s',
        '/workload-agent --type endurance --vus 15 --duration 120s',
      ]) {
        const res = await runtime.executeInput(cmd);
        expect(res.status).toBe('completed');
      }

      const dir = wlStore.getWorkloadsDir('storefront');
      const files = (await readdir(dir)).filter((f) => f.endsWith('.workload.json'));
      expect(files.length).toBeGreaterThanOrEqual(4);

      const typesSeen = new Set<string>();
      for (const file of files) {
        const raw = await readFile(join(dir, file), 'utf8');
        const parsed = JSON.parse(raw) as {
          testType: string;
          safetyBounds?: { maxVus?: number };
        };
        typesSeen.add(parsed.testType);
        expect(parsed.safetyBounds).toBeDefined();
      }
      expect(typesSeen.has('load')).toBe(true);
      expect(typesSeen.has('stress')).toBe(true);
      expect(typesSeen.has('spike')).toBe(true);
      expect(typesSeen.has('endurance')).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('14. Load execution: /load-agent executes approved load test via ExecutionOrchestrator and collects metrics', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-14',
      defaultExecutionMode: 'deterministic',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);
      expect((await runtime.executeInput('/explore')).status).toBe('completed');
      expect((await runtime.executeInput('/journey-agent')).status).toBe('completed');

      const loadRes = await runtime.executeInput(
        '/load-agent --vus 10 --duration 15s --tool k6 --approve --approved-by perf-lead',
      );
      expect(loadRes.status).toBe('completed');

      const runs = await runtime.executionOrchestrator.listRuns('storefront');
      expect(runs.length).toBeGreaterThanOrEqual(1);
      const latestRun = runs[0];
      expect(latestRun?.status).toBe('completed');
      expect(latestRun?.resultSummary?.totalRequests).toBeGreaterThan(0);
      expect(latestRun?.resultSummary?.p95Ms).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('15. Stress test approval: /stress-agent refuses unapproved stress test, blocks exceeding approvedMaxVus, and succeeds strictly within approved cap', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-15',
      defaultExecutionMode: 'deterministic',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);
      expect((await runtime.executeInput('/explore')).status).toBe('completed');
      expect((await runtime.executeInput('/journey-agent')).status).toBe('completed');

      // Unapproved stress test MUST pause fail-closed
      const unapproved = await runtime.executeInput(
        '/stress-agent --max-vus 25 --step 5 --duration 20s',
      );
      expect(unapproved.status).toBe('needs_approval');

      // Exceeding approvedMaxVus escalation cap MUST throw PolicyViolationError
      const overCapWorkload = buildWorkloadProfile({
        applicationId: 'storefront',
        testType: 'stress',
        baselineVus: 10,
        peakVus: 60,
        approvedMaxVus: 60,
        journeyDistribution: [{ journeyId: 'jrn-1', weightPct: 100 }],
      });
      expect(() =>
        enforceWorkloadSafetyPolicy(overCapWorkload, runtime.policy, {
          targetUrl: targetApp.baseUrl,
          environment: 'local',
          approvedBy: 'perf-lead',
          approvedMaxVus: 25,
        }),
      ).toThrow(PolicyViolationError);

      // Approved stress test strictly within cap succeeds
      const approved = await runtime.executeInput(
        '/stress-agent --max-vus 25 --step 5 --duration 20s --approve --approved-by perf-lead',
      );
      expect(approved.status).toBe('completed');

      const runs = await runtime.executionOrchestrator.listRuns('storefront');
      expect(runs.some((r) => r.status === 'completed')).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('16. Cancellation: /cancel safely cancels an active/paused orchestration and preserves checkpoints cleanly', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-16',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);
      expect((await runtime.executeInput('/explore')).status).toBe('completed');
      expect((await runtime.executeInput('/journey-agent')).status).toBe('completed');

      const paused = await runtime.executeInput('/load-agent --vus 8 --duration 10s');
      expect(paused.status).toBe('needs_approval');
      const orchId = paused.orchestrationId;
      expect(orchId).toBeTruthy();
      if (!orchId) throw new Error('Expected orchestrationId');

      const cancelRes = await runtime.executeInput(
        `/cancel ${orchId} --reason "Operator halted load run"`,
      );
      expect(cancelRes.status).toBe('cancelled');
      expect(cancelRes.orchestrationId).toBe(orchId);

      const state = await runtime.supervisor.getOrchestrationState(orchId);
      expect(state?.orchestration.status).toBe('cancelled');
      const checkpointFiles = await collectFilesRecursively(
        join(tempWorkspace, '.ape', 'state', 'checkpoints'),
      );
      expect(checkpointFiles.length).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('17. Recovery: resumeOrchestration recovers a paused orchestration without re-executing already-completed tasks', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-17',
      defaultExecutionMode: 'deterministic',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);

      // /ape pauses at load-execution after completing explore, auth, api_verify, journey, correlation, workload, script
      const paused = await runtime.executeInput('/ape End-to-end recovery check');
      expect(paused.status).toBe('needs_approval');
      const orchId = paused.orchestrationId;
      expect(orchId).toBeTruthy();
      if (!orchId) throw new Error('Expected orchestrationId');

      const beforeState = await runtime.supervisor.getOrchestrationState(orchId);
      const completedBefore = (beforeState?.tasks ?? []).filter((t) => t.status === 'completed');
      expect(completedBefore.length).toBeGreaterThanOrEqual(5);
      const attemptsBefore = new Map(completedBefore.map((t) => [t.id, t.attempts]));

      // Resume with operator approval -> finishes remaining tasks without re-running completed ones
      const resumed = await runtime.facade.resumeOrchestration(
        orchId,
        { approvedBy: 'recovery-lead' },
        'sess-e2e-17',
      );
      expect(resumed.orchestration.status).toBe('completed');
      expect(resumed.execution.completedTaskIds.length).toBe(resumed.tasks.length);

      for (const [taskId, prevAttempts] of attemptsBefore.entries()) {
        const afterTask = resumed.tasks.find((t) => t.id === taskId);
        expect(afterTask?.status).toBe('completed');
        expect(afterTask?.attempts).toBe(prevAttempts);
      }
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('18. Reporting: /report generates Consolidated Performance Report JSON + Markdown with strict epistemic separation', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-18',
      defaultExecutionMode: 'deterministic',
    });

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);

      const apeRes = await runtime.executeInput(
        '/ape Full performance test --approve --approved-by perf-lead',
      );
      expect(apeRes.status).toBe('completed');

      const reportRes = await runtime.executeInput('/report');
      expect(reportRes.status).toBe('completed');

      const jsonPath = join(
        tempWorkspace,
        'artifacts',
        'storefront',
        'reports',
        'consolidated-report.json',
      );
      const mdPath = join(
        tempWorkspace,
        'artifacts',
        'storefront',
        'reports',
        'consolidated-report.md',
      );

      const parsedJson = ConsolidatedPerformanceReportSchema.parse(
        JSON.parse(await readFile(jsonPath, 'utf8')),
      );
      expect(parsedJson.applicationId).toBe('storefront');
      expect(parsedJson.measuredFacts.length).toBeGreaterThan(0);
      expect(parsedJson.statisticalInferences.length).toBeGreaterThan(0);
      expect(Array.isArray(parsedJson.rcaHypotheses)).toBe(true);
      expect(parsedJson.recommendations.length).toBeGreaterThan(0);
      expect(parsedJson.limitations.length).toBeGreaterThan(0);

      const markdown = await readFile(mdPath, 'utf8');
      expect(markdown).toContain('## 11. Measured Facts');
      expect(markdown).toContain('## 12. Statistical Inferences');
      expect(markdown).toContain('## 13. Root Cause Analysis (RCA) Hypotheses');
      expect(markdown).toContain('## 14. Prioritized Recommendations');
      expect(markdown).toContain('## 15. Limitations & Coverage Gaps');
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('19. Secret redaction: zero raw passwords, tokens, or secrets appear anywhere under .ape/memory/, .ape/state/sessions/, artifacts/, events, or rendered outputs', async () => {
    const secretPassword = 'SynTopSecretPassword_447788!';
    const secretToken = 'syn_bearer_secret_token_998877665544';
    const secretApiKey = 'syn_apikey_secret_112233445566';
    const knownSecrets = [secretPassword, secretToken, secretApiKey];

    const events: RuntimeEvent[] = [];
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-19',
      defaultExecutionMode: 'deterministic',
      knownSecrets,
    });
    const unsub = runtime.eventStream.subscribe((evt) => events.push(evt));

    try {
      await runtime.executeInput(`/app add storefront --url ${targetApp.baseUrl} --env local`);

      const credRes = await runtime.executeInput(
        `/credentials configure vault-prof --app storefront --method bearer_token --username syn-op --password ${secretPassword} --token ${secretToken} --api-key ${secretApiKey}`,
      );
      expect(credRes.status).toBe('completed');

      const apeRes = await runtime.executeInput(
        '/ape Secret hygiene audit --approve --approved-by sec-lead',
      );
      expect(apeRes.status).toBe('completed');

      const reportRes = await runtime.executeInput('/report');
      expect(reportRes.status).toBe('completed');

      // 1. Check rendered outputs
      for (const res of [credRes, apeRes, reportRes]) {
        const textOut = runtime.outputRenderer.renderCommandResult(res, 'text');
        const jsonOut = runtime.outputRenderer.renderCommandResult(res, 'json');
        expect(detectUnredactedSecrets(textOut, knownSecrets)).toEqual([]);
        expect(detectUnredactedSecrets(jsonOut, knownSecrets)).toEqual([]);
      }

      // 2. Check all emitted events
      const serializedEvents = JSON.stringify(events);
      expect(detectUnredactedSecrets(serializedEvents, knownSecrets)).toEqual([]);

      // 3. Scan every file under .ape/memory/, .ape/state/sessions/, and artifacts/
      const dirsToScan = [
        join(tempWorkspace, '.ape', 'memory'),
        join(tempWorkspace, '.ape', 'state', 'sessions'),
        join(tempWorkspace, 'artifacts'),
      ];

      let filesScanned = 0;
      for (const dir of dirsToScan) {
        const files = await collectFilesRecursively(dir);
        for (const filePath of files) {
          if (filePath.endsWith('.secrets.local.json')) {
            continue;
          }
          filesScanned += 1;
          const content = await readFile(filePath, 'utf8');
          for (const secret of knownSecrets) {
            expect(content, `Secret leaked in ${filePath}`).not.toContain(secret);
          }
          // Generated k6 scripts reference `__ENV.APE_AUTH_PASSWORD` via `password: ...` syntax;
          // validate strict pattern-based secret detection on all persisted JSON/Markdown artifacts.
          if (!filePath.endsWith('.js') && !filePath.endsWith('.jmx')) {
            expect(
              detectUnredactedSecrets(content, knownSecrets),
              `Unredacted secret pattern detected in ${filePath}`,
            ).toEqual([]);
          }
        }
      }
      expect(filesScanned).toBeGreaterThan(5);
    } finally {
      unsub();
      await runtime.dispose();
    }
  }, 30_000);

  it('20. Cursor/runtime contract compatibility: .cursor commands/rules/agents exist and align with AgentCommandRegistry, while @ape/runtime runs independently without .cursor/', async () => {
    // 1. Verify Cursor integration files exist in repo root
    const requiredFiles = [
      resolve(REPO_ROOT, '.cursor', 'rules', 'ape-runtime.mdc'),
      resolve(REPO_ROOT, '.cursor', 'agents', 'ape-performance-engineer.md'),
      resolve(REPO_ROOT, '.cursor', 'commands', 'ape.md'),
      resolve(REPO_ROOT, '.cursor', 'commands', 'ape-explore.md'),
      resolve(REPO_ROOT, '.cursor', 'commands', 'ape-auth-agent.md'),
      resolve(REPO_ROOT, '.cursor', 'commands', 'ape-api-agent.md'),
    ];

    for (const filePath of requiredFiles) {
      const info = await stat(filePath);
      expect(info.isFile()).toBe(true);
    }

    // 2. Verify agent doc references canonical AgentCommandRegistry slash commands
    const agentDoc = await readFile(
      resolve(REPO_ROOT, '.cursor', 'agents', 'ape-performance-engineer.md'),
      'utf8',
    );
    const registry = new AgentCommandRegistry();
    for (const def of registry.list()) {
      expect(agentDoc).toContain(def.name);
    }

    // 3. Verify @ape/runtime executes cleanly in an isolated temp workspace with ZERO .cursor/ directory
    await expect(stat(join(tempWorkspace, '.cursor'))).rejects.toThrow();

    const standaloneRuntime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-e2e-20-standalone',
    });
    try {
      const helpRes = await standaloneRuntime.executeInput('/help');
      expect(helpRes.status).toBe('completed');
      expect(helpRes.data?.['count']).toBe(34);

      const addRes = await standaloneRuntime.executeInput(
        `/app add standalone-app --url ${targetApp.baseUrl} --env local`,
      );
      expect(addRes.status).toBe('completed');

      const statusRes = await standaloneRuntime.executeInput('/status');
      expect(statusRes.status).toBe('completed');
      expect(statusRes.data?.['activeApplication']).toMatchObject({ id: 'standalone-app' });
    } finally {
      await standaloneRuntime.dispose();
    }
  }, 30_000);
});
