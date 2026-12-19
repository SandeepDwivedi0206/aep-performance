import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRegistry,
  P2_DISCOVERY_AGENT_DEFINITIONS,
  RegistryAgentExecutor,
  registerP2DiscoveryAgents,
} from '@ape/agents';
import { runCli } from '@ape/cli';
import { ApplicationDiscoveryService, ApplicationRegistry } from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine, detectUnredactedSecrets } from '@ape/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function createBufferedIo(cwd: string) {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      cwd,
      writeOut: (t: string) => {
        stdout += t;
      },
      writeErr: (t: string) => {
        stderr += t;
      },
    },
    getOut: () => stdout,
    getErr: () => stderr,
  };
}

describe('P2 Integration: CLI Discovery/Exploration, 5 Specialist Agents & App Isolation', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p2-e2e-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Executes full CLI workflow (app add/list/inspect, discover, explore) with multi-app isolation and zero secret leakage', async () => {
    // 1. Initialize workspace
    const initBuf = createBufferedIo(tempDir);
    expect(await runCli(['init', '--json'], initBuf.io)).toBe(0);

    // Prepare OpenAPI, HAR, and source fixtures inside workspace
    await mkdir(join(tempDir, 'fixtures', 'src'), { recursive: true });
    await writeFile(
      join(tempDir, 'fixtures', 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Checkout Service', version: '1.0.0' },
        components: {
          securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
        },
        security: [{ bearer: [] }],
        paths: {
          '/api/v1/auth/login': {
            post: { summary: 'Login', security: [], responses: { '200': {} } },
          },
          '/api/v1/cart': { get: { summary: 'Get cart', responses: { '200': {} } } },
          '/api/v1/orders': { post: { summary: 'Create order', responses: { '201': {} } } },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(tempDir, 'fixtures', 'traffic.har'),
      JSON.stringify({
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: '2026-12-18T11:00:00.000Z',
              time: 33,
              request: {
                method: 'POST',
                url: 'http://localhost:8080/api/v1/auth/login',
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                postData: { text: '{"user":"alice","password":"TopSecretPassword99!"}' },
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"access_token":"jwt-secret-value-abc"}' },
              },
            },
            {
              startedDateTime: '2026-12-18T11:00:01.000Z',
              time: 18,
              request: {
                method: 'GET',
                url: 'http://localhost:8080/api/v1/cart',
                headers: [{ name: 'Authorization', value: 'Bearer jwt-secret-value-abc' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"items":[]}' },
              },
            },
          ],
        },
      }),
      'utf8',
    );
    await writeFile(
      join(tempDir, 'fixtures', 'src', 'routes.ts'),
      'app.get("/api/v1/status", ok);\n',
      'utf8',
    );

    // 2. Register two separate apps (app-alpha & app-beta)
    const addA = createBufferedIo(tempDir);
    expect(
      await runCli(
        [
          'app',
          'add',
          'app-alpha',
          '--name',
          'Alpha Commerce',
          '--url',
          'http://localhost:8080',
          '--env',
          'local',
          '--openapi',
          'fixtures/openapi.json',
          '--har',
          'fixtures/traffic.har',
          '--source',
          'fixtures/src',
          '--json',
        ],
        addA.io,
      ),
    ).toBe(0);

    const addB = createBufferedIo(tempDir);
    expect(
      await runCli(
        [
          'app',
          'add',
          'app-beta',
          '--name',
          'Beta Portal',
          '--url',
          'http://127.0.0.1:9090',
          '--json',
        ],
        addB.io,
      ),
    ).toBe(0);

    // 3. Run `ape discover app-alpha --with-browser --json`
    const discBuf = createBufferedIo(tempDir);
    expect(await runCli(['discover', 'app-alpha', '--with-browser', '--json'], discBuf.io)).toBe(0);
    const discOut = JSON.parse(discBuf.getOut()) as {
      endpointCount: number;
      authStrategy: string;
      redactedCount: number;
      artifacts: { bundleFile: string };
    };
    expect(discOut.endpointCount).toBeGreaterThanOrEqual(4);
    expect(discOut.authStrategy).toBe('bearer_jwt');
    expect(discOut.redactedCount).toBeGreaterThanOrEqual(3);

    // Verify zero secrets leaked into persisted bundle artifact
    const persistedBundle = await readFile(discOut.artifacts.bundleFile, 'utf8');
    expect(persistedBundle).not.toContain('TopSecretPassword99!');
    expect(persistedBundle).not.toContain('jwt-secret-value-abc');
    expect(
      detectUnredactedSecrets(persistedBundle, ['TopSecretPassword99!', 'jwt-secret-value-abc']),
    ).toHaveLength(0);

    // 4. Run `ape explore app-beta --engine deterministic-local --json`
    const expBuf = createBufferedIo(tempDir);
    expect(
      await runCli(['explore', 'app-beta', '--engine', 'deterministic-local', '--json'], expBuf.io),
    ).toBe(0);
    const expOut = JSON.parse(expBuf.getOut()) as {
      trace: { pages: unknown[]; applicationId: string };
    };
    expect(expOut.trace.applicationId).toBe('app-beta');
    expect(expOut.trace.pages.length).toBeGreaterThanOrEqual(2);

    // 5. Inspect both apps and verify strict memory isolation between app-alpha and app-beta
    const inspA = createBufferedIo(tempDir);
    expect(await runCli(['app', 'inspect', 'app-alpha', '--json'], inspA.io)).toBe(0);
    const inspAJson = JSON.parse(inspA.getOut()) as {
      discovery: { endpointCount: number };
      memoryRecordCount: number;
    };
    expect(inspAJson.discovery.endpointCount).toBeGreaterThanOrEqual(4);
    expect(inspAJson.memoryRecordCount).toBeGreaterThanOrEqual(1);

    const mem = new LocalMemoryManager(tempDir);
    const alphaRecs = await mem.search({ applicationId: 'app-alpha' });
    const betaRecs = await mem.search({ applicationId: 'app-beta' });
    expect(alphaRecs.every((r) => r.applicationId === 'app-alpha')).toBe(true);
    expect(betaRecs.every((r) => r.applicationId === 'app-beta')).toBe(true);
  });

  it('Orchestrates all 5 P2 specialist agents through MasterSupervisor and persists isolated memory contracts', async () => {
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const appReg = new ApplicationRegistry(tempDir);
    await appReg.registerApplication({
      id: 'svc-orch',
      name: 'Orchestrated Service',
      baseUrl: 'http://localhost:3100',
    });

    const discoveryService = new ApplicationDiscoveryService({
      workspaceRoot: tempDir,
      policyEngine: policy,
      appRegistry: appReg,
    });
    const { bundle } = await discoveryService.runDiscovery({
      applicationId: 'svc-orch',
      includeBrowserExploration: true,
      browserEngine: 'deterministic-local',
    });

    const registry = new AgentRegistry();
    registerP2DiscoveryAgents(registry);
    expect(P2_DISCOVERY_AGENT_DEFINITIONS).toHaveLength(5);

    const executor = new RegistryAgentExecutor(registry, policy);
    const taskState = new TaskStateManager(tempDir);
    const memory = new LocalMemoryManager(tempDir);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: executor,
      taskStateManager: taskState,
      memoryManager: memory,
      policyEngine: policy,
    });

    const report = await supervisor.runObjective({
      objective:
        'Run P2 application discovery, API intelligence, browser exploration, auth modeling, and topology mapping',
      applicationId: 'svc-orch',
      targetUrl: 'http://localhost:3100',
      taskBlueprints: [
        {
          key: 'discover-app',
          title: 'Discover application metadata',
          requiredCapability: 'application-discovery',
          input: {
            applicationId: 'svc-orch',
            environment: 'local',
            baseUrl: 'http://localhost:3100',
            discoveredFrom: bundle.endpointInventory.discoveredFrom,
          },
        },
        {
          key: 'api-intel',
          title: 'Build API endpoint inventory',
          requiredCapability: 'api-intelligence',
          dependsOnKeys: ['discover-app'],
          input: {
            applicationId: 'svc-orch',
            endpointInventory: bundle.endpointInventory,
          },
        },
        {
          key: 'browser-exp',
          title: 'Catalog browser exploration trace',
          requiredCapability: 'browser-exploration',
          dependsOnKeys: ['discover-app'],
          input: {
            applicationId: 'svc-orch',
            browserTrace: bundle.browserTrace,
          },
        },
        {
          key: 'auth-disc',
          title: 'Synthesize authentication flow model',
          requiredCapability: 'auth-discovery',
          dependsOnKeys: ['api-intel'],
          input: {
            applicationId: 'svc-orch',
            authModel: bundle.authModel,
          },
        },
        {
          key: 'topology',
          title: 'Build application topology graph',
          requiredCapability: 'application-topology',
          dependsOnKeys: ['api-intel', 'browser-exp', 'auth-disc'],
          input: {
            applicationId: 'svc-orch',
            topology: bundle.topology,
          },
        },
      ],
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 5,
        rejectDisputedFacts: true,
      },
    });

    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks.filter((t) => t.status === 'completed').length).toBeGreaterThanOrEqual(5);

    const records = await memory.search({ applicationId: 'svc-orch', category: 'applications' });
    const recordIds = records.map((r) => r.id);
    expect(recordIds).toContain('app-profile-svc-orch');
    expect(recordIds).toContain('endpoint-inventory-svc-orch');
    expect(recordIds).toContain('browser-trace-svc-orch');
    expect(recordIds).toContain('auth-model-svc-orch');
    expect(recordIds).toContain('topology-svc-orch');
  });
});
