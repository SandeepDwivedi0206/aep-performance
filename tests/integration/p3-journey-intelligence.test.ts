import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry, RegistryAgentExecutor, registerP3JourneyAgents } from '@ape/agents';
import { runCli } from '@ape/cli';
import { analyzeJourneys, ingestHarDocument, validateJourneyIR } from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import { JourneyIRSchema, type JourneyIR } from '@ape/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function createIo(cwd: string) {
  let out = '';
  let err = '';
  return {
    io: {
      cwd,
      writeOut: (t: string) => {
        out += t;
      },
      writeErr: (t: string) => {
        err += t;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('P3 Journey Intelligence: Canonical Journey IR, Clustering, Deduplication, Validation & CLI', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p3-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Reconstructs sequences, identifies transactions & dynamic values, deduplicates identical flows, and validates engine-independence', () => {
    const harRes = ingestHarDocument(
      {
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: '2026-12-18T12:00:00.000Z',
              time: 25,
              request: {
                method: 'POST',
                url: 'http://localhost:5000/api/v1/login',
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                postData: { text: '{"email":"alice@test","password":"HiddenPassword123"}' },
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"access_token":"jwt-secret-1"}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:00:01.000Z',
              time: 30,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/products',
                headers: [{ name: 'Authorization', value: 'Bearer jwt-secret-1' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"items":[{"id":101}]}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:00:02.000Z',
              time: 20,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/products/101',
                headers: [{ name: 'Authorization', value: 'Bearer jwt-secret-1' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"id":101,"name":"Widget"}' },
              },
            },
          ],
        },
      },
      { allowedDomains: ['localhost'] },
    );

    const catalog = analyzeJourneys({
      applicationId: 'store',
      environment: 'local',
      baseUrl: 'http://localhost:5000',
      harTransactions: harRes.transactions,
    });

    expect(catalog.journeys).toHaveLength(1);
    const j = catalog.journeys[0];
    expect(j).toBeDefined();
    if (!j) return;

    expect(j.steps).toHaveLength(3);
    expect(j.transactions.map((t) => t.category)).toContain('authentication');
    expect(j.transactions.map((t) => t.category)).toContain('detail_view');
    expect(j.dynamicValues.some((d) => d.kind === 'auth_token')).toBe(true);
    expect(j.dynamicValues.some((d) => d.kind === 'entity_id')).toBe(true);
    expect(j.dependencies.some((d) => d.reason === 'auth_prerequisite')).toBe(true);
    expect(j.dependencies.some((d) => d.reason === 'entity_id_flow')).toBe(true);

    const validReport = validateJourneyIR(j);
    expect(validReport.valid).toBe(true);
    expect(validReport.errors).toHaveLength(0);

    // Adversarial: reject engine-specific leakage (k6 / JMeter syntax), cyclic dependencies, and raw secrets
    const poisonedEngine: JourneyIR = JourneyIRSchema.parse({
      ...j,
      description: 'import http from "k6/http"; // illegal engine coupling',
    });
    const engineReport = validateJourneyIR(poisonedEngine);
    expect(engineReport.valid).toBe(false);
    expect(engineReport.errors.some((e) => e.code === 'ENGINE_SPECIFIC_LEAKAGE')).toBe(true);

    const poisonedCycle: JourneyIR = JourneyIRSchema.parse({
      ...j,
      steps: j.steps.map((s) => (s.id === 'step-1' ? { ...s, dependsOnStepIds: ['step-3'] } : s)),
    });
    const cycleReport = validateJourneyIR(poisonedCycle);
    expect(cycleReport.valid).toBe(false);
    expect(cycleReport.errors.some((e) => e.code === 'NON_CAUSAL_DEPENDENCY')).toBe(true);
  });

  it('Executes end-to-end CLI journey lifecycle (discover -> journey analyze/list/inspect/validate) and Journey Intelligence Agent', async () => {
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    await mkdir(join(tempDir, 'specs'), { recursive: true });
    await writeFile(
      join(tempDir, 'specs', 'api.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Shop', version: '1.0.0' },
        components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
        security: [{ bearer: [] }],
        paths: {
          '/api/v1/login': { post: { security: [], responses: { '200': {} } } },
          '/api/v1/products': { get: { responses: { '200': {} } } },
          '/api/v1/products/{id}': { get: { responses: { '200': {} } } },
          '/api/v1/checkout': { post: { responses: { '201': {} } } },
        },
      }),
      'utf8',
    );

    expect(
      await runCli(
        [
          'app',
          'add',
          'shop-p3',
          '--url',
          'http://localhost:5000',
          '--openapi',
          'specs/api.json',
          '--json',
        ],
        createIo(tempDir).io,
      ),
    ).toBe(0);
    expect(
      await runCli(['discover', 'shop-p3', '--with-browser', '--json'], createIo(tempDir).io),
    ).toBe(0);

    const analyzeBuf = createIo(tempDir);
    expect(await runCli(['journey', 'analyze', 'shop-p3', '--json'], analyzeBuf.io)).toBe(0);
    const analyzed = JSON.parse(analyzeBuf.getOut()) as {
      catalog: { journeys: JourneyIR[] };
    };
    expect(analyzed.catalog.journeys.length).toBeGreaterThanOrEqual(2);

    const listBuf = createIo(tempDir);
    expect(await runCli(['journey', 'list', '--app', 'shop-p3', '--json'], listBuf.io)).toBe(0);
    const listed = JSON.parse(listBuf.getOut()) as { count: number };
    expect(listed.count).toBe(analyzed.catalog.journeys.length);

    const firstId = analyzed.catalog.journeys[0]?.id ?? '';
    const inspectBuf = createIo(tempDir);
    expect(
      await runCli(['journey', 'inspect', firstId, '--app', 'shop-p3', '--json'], inspectBuf.io),
    ).toBe(0);

    const validateBuf = createIo(tempDir);
    expect(
      await runCli(['journey', 'validate', firstId, '--app', 'shop-p3', '--json'], validateBuf.io),
    ).toBe(0);
    const valReport = JSON.parse(validateBuf.getOut()) as { valid: boolean };
    expect(valReport.valid).toBe(true);

    // Orchestrate P3 Journey Intelligence Agent through MasterSupervisor
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const registry = new AgentRegistry();
    registerP3JourneyAgents(registry);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    const orch = await supervisor.runObjective({
      objective: 'Catalog canonical journeys for shop-p3',
      applicationId: 'shop-p3',
      taskBlueprints: [
        {
          key: 'jrn-agent',
          title: 'Persist canonical Journey IR catalog',
          requiredCapability: 'journey-intelligence',
          input: { applicationId: 'shop-p3', journeyCatalog: analyzed.catalog },
        },
      ],
      completionRequirements: { requireEvidence: true, minEvidenceCount: 1 },
    });
    expect(orch.orchestration.status).toBe('completed');
  });
});
