import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRegistry,
  P5_WORKLOAD_SCRIPT_AGENT_DEFINITIONS,
  RegistryAgentExecutor,
  registerP5WorkloadScriptAgents,
} from '@ape/agents';
import { runCli } from '@ape/cli';
import {
  analyzeJourneys,
  buildCorrelationPlan,
  compileJMeterScript,
  compileK6Script,
  ingestHarDocument,
  validateGeneratedScriptContent,
  validateWorkloadModel,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import {
  JourneyIRSchema,
  ValidationError,
  WorkloadModelSchema,
  type GeneratedScriptArtifact,
  type ScriptValidationReport,
} from '@ape/shared';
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

describe('P5 Workload Intelligence & Script Generation: k6 & JMeter Compilers, Correlation Gate & CLI', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p5-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Compiles deterministic k6 & JMeter scripts from Journey IR, enforces hard correlation completeness gate, and detects tampering', () => {
    const har = ingestHarDocument(
      {
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: '2026-12-18T12:20:00.000Z',
              time: 22,
              request: {
                method: 'POST',
                url: 'http://localhost:5000/api/v1/login',
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                postData: { text: '{"email":"u@test","password":"TestPassword!"}' },
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"access_token":"tok-123456"}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:20:01.000Z',
              time: 19,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/orders',
                headers: [{ name: 'Authorization', value: 'Bearer tok-123456' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"items":[{"id":55}]}' },
              },
            },
          ],
        },
      },
      { allowedDomains: ['localhost'] },
    );

    const journey = analyzeJourneys({
      applicationId: 'orders-app',
      environment: 'local',
      baseUrl: 'http://localhost:5000',
      harTransactions: har.transactions,
    }).journeys[0];
    expect(journey).toBeDefined();
    if (!journey) return;

    const corr = buildCorrelationPlan({
      journey,
      sampleResponsesByStepId: {
        'step-1': { body: '{"access_token":"tok-123456"}' },
        'step-2': { body: '{"items":[{"id":55}]}' },
      },
    });
    expect(corr.validated).toBe(true);

    const now = new Date().toISOString();
    const workload = WorkloadModelSchema.parse({
      id: 'wl-orders-arrival',
      applicationId: 'orders-app',
      environment: 'local',
      name: 'Orders Arrival Rate',
      modelType: 'arrival_rate',
      virtualUsers: 20,
      maxVirtualUsers: 50,
      targetRps: 30,
      rampUpSeconds: 10,
      steadyStateSeconds: 30,
      rampDownSeconds: 10,
      thinkTimeMs: 500,
      journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
      slaThresholds: { p95Ms: 300, p99Ms: 600, maxErrorRatePct: 1, minThroughputRps: 20 },
      createdAt: now,
      updatedAt: now,
    });
    expect(validateWorkloadModel(workload).valid).toBe(true);

    // Deterministic k6 compilation
    const k6Run1 = compileK6Script({ journey, correlationPlan: corr, workload });
    const k6Run2 = compileK6Script({ journey, correlationPlan: corr, workload });
    expect(k6Run1).toBe(k6Run2);
    expect(k6Run1).toContain("import http from 'k6/http'");
    expect(k6Run1).toContain('ramping-arrival-rate');
    expect(k6Run1).toContain('vars.access_token');
    expect(k6Run1).toContain('p(95)<300');

    // Deterministic Apache JMeter compilation
    const jmxRun1 = compileJMeterScript({ journey, correlationPlan: corr, workload });
    const jmxRun2 = compileJMeterScript({ journey, correlationPlan: corr, workload });
    expect(jmxRun1).toBe(jmxRun2);
    expect(jmxRun1).toContain('<jmeterTestPlan');
    expect(jmxRun1).toContain('<HTTPSamplerProxy');
    expect(jmxRun1).toContain('<JSONPostProcessor');
    expect(jmxRun1).toContain('${access_token}');

    // Adversarial: invalid workload weight sum (!= 100%)
    const badWl = WorkloadModelSchema.parse({
      ...workload,
      journeyDistribution: [{ journeyId: journey.id, weightPct: 60 }],
    });
    expect(validateWorkloadModel(badWl).valid).toBe(false);

    // Adversarial: HARD GATE refuses to silently generate scripts when mandatory correlation/auth is unresolved
    const brokenJourney = JourneyIRSchema.parse({
      ...journey,
      id: 'jrn-missing-auth',
      steps: [
        {
          id: 'step-1',
          order: 1,
          name: 'GET /api/v1/secret-orders/{id}',
          method: 'GET',
          path: '/api/v1/secret-orders/99',
          normalizedPath: '/api/v1/secret-orders/{id}',
          requiresAuth: true,
        },
      ],
      dynamicValues: [
        {
          id: 'dyn-id',
          name: 'id',
          kind: 'entity_id',
          location: 'path',
          consumedByStepIds: ['step-1'],
          mandatory: true,
        },
      ],
    });
    const brokenCorr = buildCorrelationPlan({ journey: brokenJourney });
    expect(() =>
      compileK6Script({
        journey: brokenJourney,
        correlationPlan: brokenCorr,
        workload: {
          ...workload,
          journeyDistribution: [{ journeyId: brokenJourney.id, weightPct: 100 }],
        },
      }),
    ).toThrow(ValidationError);
    expect(() =>
      compileJMeterScript({
        journey: brokenJourney,
        correlationPlan: brokenCorr,
        workload: {
          ...workload,
          journeyDistribution: [{ journeyId: brokenJourney.id, weightPct: 100 }],
        },
      }),
    ).toThrow(ValidationError);
  });

  it('Executes end-to-end CLI workload/generate/validate workflow and orchestrates all 3 P5 specialist agents', async () => {
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    await mkdir(join(tempDir, 'specs'), { recursive: true });
    await writeFile(
      join(tempDir, 'specs', 'public-api.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Catalog', version: '1.0.0' },
        paths: {
          '/api/v1/health': { get: { responses: { '200': {} } } },
          '/api/v1/products': { get: { responses: { '200': {} } } },
        },
      }),
      'utf8',
    );

    expect(
      await runCli(
        [
          'app',
          'add',
          'cat-p5',
          '--url',
          'http://localhost:5000',
          '--openapi',
          'specs/public-api.json',
          '--json',
        ],
        createIo(tempDir).io,
      ),
    ).toBe(0);
    expect(await runCli(['discover', 'cat-p5', '--json'], createIo(tempDir).io)).toBe(0);
    expect(await runCli(['journey', 'analyze', 'cat-p5', '--json'], createIo(tempDir).io)).toBe(0);

    const wlBuf = createIo(tempDir);
    expect(
      await runCli(
        [
          'workload',
          'create',
          'cat-p5',
          '--id',
          'wl-cat',
          '--model',
          'concurrency',
          '--vus',
          '15',
          '--ramp-up',
          '10',
          '--duration',
          '30',
          '--ramp-down',
          '5',
          '--p95',
          '400',
          '--json',
        ],
        wlBuf.io,
      ),
    ).toBe(0);

    const wlValBuf = createIo(tempDir);
    expect(
      await runCli(['workload', 'validate', 'wl-cat', '--app', 'cat-p5', '--json'], wlValBuf.io),
    ).toBe(0);

    const genBuf = createIo(tempDir);
    expect(
      await runCli(
        [
          'generate',
          'cat-p5',
          '--workload',
          'wl-cat',
          '--engine',
          'both',
          '--version',
          'v1',
          '--json',
        ],
        genBuf.io,
      ),
    ).toBe(0);
    const genJson = JSON.parse(genBuf.getOut()) as {
      generated: { artifact: GeneratedScriptArtifact; validation: ScriptValidationReport }[];
    };
    expect(genJson.generated).toHaveLength(2);
    const k6Entry = genJson.generated.find((g) => g.artifact.engine === 'k6');
    const jmxEntry = genJson.generated.find((g) => g.artifact.engine === 'jmeter');
    expect(k6Entry?.validation.valid).toBe(true);
    expect(jmxEntry?.validation.valid).toBe(true);

    // Validate generated script via CLI
    if (k6Entry) {
      const valCli = createIo(tempDir);
      expect(await runCli(['validate', k6Entry.artifact.filePath, '--json'], valCli.io)).toBe(0);

      // Tamper detection check
      const original = await readFile(join(tempDir, k6Entry.artifact.filePath), 'utf8');
      const tamperedReport = validateGeneratedScriptContent({
        artifact: k6Entry.artifact,
        content: `${original}\n// tampered`,
      });
      expect(tamperedReport.valid).toBe(false);
      expect(tamperedReport.sha256Verified).toBe(false);
    }

    // Orchestrate all 3 P5 specialist agents
    expect(P5_WORKLOAD_SCRIPT_AGENT_DEFINITIONS).toHaveLength(3);
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const registry = new AgentRegistry();
    registerP5WorkloadScriptAgents(registry);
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
      objective: 'Run P5 workload, script generation, and script validation agents',
      applicationId: 'cat-p5',
      taskBlueprints: [
        {
          key: 'wl',
          title: 'Record workload model',
          requiredCapability: 'workload-modelling',
          input: { applicationId: 'cat-p5' },
        },
        {
          key: 'gen',
          title: 'Record generated k6 script',
          requiredCapability: 'script-generation',
          dependsOnKeys: ['wl'],
          input: { applicationId: 'cat-p5', scriptArtifact: k6Entry?.artifact },
        },
        {
          key: 'val',
          title: 'Record script validation report',
          requiredCapability: 'script-validation',
          dependsOnKeys: ['gen'],
          input: { applicationId: 'cat-p5', validationReport: k6Entry?.validation },
        },
      ],
      completionRequirements: { requireEvidence: true, minEvidenceCount: 3 },
    });
    expect(orch.orchestration.status).toBe('completed');
  });
});
