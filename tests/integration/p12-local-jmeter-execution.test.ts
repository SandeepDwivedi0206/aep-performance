import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ConsolidatedReportBuilder,
  ExecutionOrchestrator,
  LocalJMeterExecutionAdapter,
  WorkloadAndScriptStore,
} from '@ape/integrations';
import { PolicyEngine } from '@ape/policy';
import { createApeRuntime } from '@ape/runtime';
import {
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  JourneyIRSchema,
  WorkloadModelSchema,
  type ConsolidatedPerformanceReport,
} from '@ape/shared';

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isJMeterAvailable(tempLogDir: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(
      'jmeter',
      ['--version', '-j', join(tempLogDir, 'jmeter-probe.log')],
      { shell: process.platform === 'win32', timeout: 10_000 },
      (err) => {
        resolve(!err);
      },
    );
  });
}

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM') && attempt < 4) {
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

describe('P12 Local Apache JMeter Execution Parity (P11-F08, P11-F04, P11-F16)', () => {
  let server: Server;
  let baseUrl = '';
  let requestCount = 0;
  let tempWorkspace: string;
  let originalCwd: string;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      requestCount += 1;
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', count: requestCount }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 'it-1' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    originalCwd = process.cwd();
    requestCount = 0;
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p12-jmeter-'));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await removeDirWithRetry(tempWorkspace);
  });

  it('executes compiled multi-stage .jmx with real local Apache JMeter without polluting CWD with jmeter.log and produces recomputable report checksums', async () => {
    const available = await isJMeterAvailable(tempWorkspace);
    if (!available) {
      // Skip cleanly if host environment does not have JMeter installed
      return;
    }

    // Isolate CWD inside tempWorkspace to guarantee zero jmeter.log written to CWD or repo root
    const isolatedCwd = await mkdtemp(join(tmpdir(), 'ape-p12-jmeter-cwd-'));
    process.chdir(isolatedCwd);

    try {
      const journey = JourneyIRSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'jrn-p12-live-jmx',
        applicationId: 'live-jmx-app',
        environment: 'local',
        name: 'Live JMeter Health & Items Journey',
        description: 'Minimal multi-stage real JMeter test',
        clusterKey: 'live-jmx-smoke',
        signatureFingerprint: 'fp-live-jmx-1',
        baseUrl,
        entryPoint: '/api/health',
        source: 'live_http',
        confidence: 0.95,
        businessCriticality: 'high',
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
        steps: [
          {
            id: 'step-health',
            order: 1,
            name: 'Health Check',
            method: 'GET',
            path: '/api/health',
            urlTemplate: `${baseUrl}/api/health`,
            normalizedPath: '/api/health',
            expectedStatusCodes: [200],
            requiresAuth: false,
            isStateChanging: false,
            thinkTimeMs: 50,
            requestHeaders: {},
            queryParams: {},
            pathParams: [],
          },
          {
            id: 'step-items',
            order: 2,
            name: 'List Items',
            method: 'GET',
            path: '/api/items',
            urlTemplate: `${baseUrl}/api/items`,
            normalizedPath: '/api/items',
            expectedStatusCodes: [200],
            requiresAuth: false,
            isStateChanging: false,
            thinkTimeMs: 50,
            requestHeaders: {},
            queryParams: {},
            pathParams: [],
          },
        ],
        dynamicValues: [],
        assertions: [],
        evidence: [
          {
            id: 'ev-live-jmx',
            type: 'analysis_note',
            source: 'p12-test',
            summary: 'Live JMeter journey',
            capturedAt: '2026-12-18T10:00:00.000Z',
          },
        ],
      });

      const corr = CorrelationPlanSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'corr-live-jmx',
        applicationId: 'live-jmx-app',
        journeyId: journey.id,
        rules: [],
        unresolvedMandatoryValues: [],
        filteredFalsePositives: [],
        dependencyGraph: { journeyId: journey.id, nodes: ['step-health', 'step-items'], edges: [] },
        testDataStrategy: {
          schemaVersion: CURRENT_SCHEMA_VERSION,
          applicationId: 'live-jmx-app',
          journeyId: journey.id,
          isolationModel: 'read_only_shared_catalog',
          parameterRules: [],
          datasetRequirements: [],
          generatedAt: '2026-12-18T10:00:00.000Z',
        },
        evidence: [
          {
            id: 'ev-corr-live',
            type: 'analysis_note',
            source: 'p12-test',
            summary: 'Empty correlation',
            capturedAt: '2026-12-18T10:00:00.000Z',
          },
        ],
        validated: true,
        validationErrors: [],
        generatedAt: '2026-12-18T10:00:00.000Z',
      });

      const workload = WorkloadModelSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'wl-live-jmx',
        applicationId: 'live-jmx-app',
        environment: 'local',
        testType: 'load',
        name: 'Short Local JMeter Load',
        modelType: 'arrival_rate',
        virtualUsers: 2,
        targetRps: 4,
        maxVirtualUsers: 2,
        rampUpSeconds: 2,
        steadyStateSeconds: 2,
        rampDownSeconds: 1,
        stages: [
          { name: 'stage-1', durationSeconds: 2, targetVus: 1, targetRps: 2 },
          { name: 'stage-2', durationSeconds: 2, targetVus: 2, targetRps: 4 },
        ],
        journeyDistribution: [{ journeyId: journey.id, weightPct: 100 }],
        slaThresholds: {
          maxErrorRatePct: 5,
          maxP95Ms: 2000,
          maxP99Ms: 4000,
        },
        stopConditions: [
          { metric: 'error_rate_pct', operator: '>', threshold: 25, abortTest: true },
        ],
        safetyBounds: {
          maxConcurrentUsers: 5,
          maxRequestRateRps: 50,
          maxDurationSeconds: 30,
          stopOnErrorRatePercent: 25,
        },
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
      });

      const scriptStore = new WorkloadAndScriptStore(tempWorkspace);
      const generated = await scriptStore.generateAndPersistScript({
        journey,
        correlationPlan: corr,
        workload,
        engine: 'jmeter',
        version: 'v1',
      });
      const absScriptPath = join(tempWorkspace, generated.artifact.filePath);

      const policy = new PolicyEngine({ allowedDomains: ['localhost', '127.0.0.1'] });
      const orchestrator = new ExecutionOrchestrator({
        workspaceRoot: tempWorkspace,
        policyEngine: policy,
      });

      const run = await orchestrator.submitRun({
        applicationId: 'live-jmx-app',
        environment: 'local',
        adapter: new LocalJMeterExecutionAdapter(),
        scriptPath: absScriptPath,
        workload,
        workloadId: workload.id,
        targetUrl: baseUrl,
        testType: 'load',
        peakVus: 2,
        durationSeconds: 4,
        approvedBy: 'p12-jmeter-tester',
        approvedMaxVus: 5,
        timeoutMs: 60_000,
      });

      expect(run.status).toBe('completed');
      expect(run.isDeterministicTestAdapter).toBe(false);
      expect(run.engineVersion).toBeTruthy();
      expect(requestCount).toBeGreaterThan(0);
      expect(run.resultSummary?.totalRequests ?? 0).toBeGreaterThan(0);

      // JMeter log MUST be inside runArtifactsDir, NEVER in CWD!
      const runDir = join(tempWorkspace, 'artifacts', 'live-jmx-app', 'runs', run.runId);
      expect(await exists(join(runDir, 'jmeter.log'))).toBe(true);
      expect(await exists(join(isolatedCwd, 'jmeter.log'))).toBe(false);

      // Generate Consolidated Report and verify every artifact checksum matches disk SHA-256
      const builder = new ConsolidatedReportBuilder(tempWorkspace);
      const { report } = await builder.buildAndSave({
        applicationId: 'live-jmx-app',
        executionRun: run,
        generatedScript: generated.artifact,
        scriptValidationPassed: generated.validation.valid,
      });

      expect(report.executionSummary['engineVersion']).toBe(run.engineVersion);
      expect(report.executionSummary['isDeterministicTestAdapter']).toBe(false);
      expect((report.artifactChecksums ?? []).length).toBeGreaterThan(0);
      for (const item of report.artifactChecksums ?? []) {
        const resolvedPath = isAbsolute(item.filePath)
          ? item.filePath
          : join(tempWorkspace, item.filePath);
        const bytes = await readFile(resolvedPath);
        const actualSha = createHash('sha256').update(bytes).digest('hex');
        expect(actualSha).toBe(item.sha256);
      }
    } finally {
      process.chdir(originalCwd);
      await removeDirWithRetry(isolatedCwd);
    }
  }, 90_000);

  it('runs full /ape --execution-mode local --engine jmeter -> pause -> /resume -> real Apache JMeter -> analysis -> report E2E without timeout or CWD jmeter.log', async () => {
    const probeDir = await mkdtemp(join(tmpdir(), 'ape-p12-ape-jmx-probe-'));
    const hasJMeter = await isJMeterAvailable(probeDir);
    await removeDirWithRetry(probeDir);
    if (!hasJMeter) {
      return;
    }

    const originalCwd = process.cwd();
    const isolatedCwd = await mkdtemp(join(tmpdir(), 'ape-p12-ape-jmx-cwd-'));
    process.chdir(isolatedCwd);
    const rt = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-p12-ape-local-jmx',
    });
    try {
      const addRes = await rt.executeInput(
        `/app add live-ape-jmx --name "Live APE JMX App" --url ${baseUrl} --env local`,
      );
      expect(addRes.status).toBe('completed');
      const selRes = await rt.executeInput('/app select live-ape-jmx');
      expect(selRes.status).toBe('completed');

      const paused = await rt.executeInput(
        '/ape Assess checkout performance --execution-mode local --engine jmeter --duration 3s --vus 2 --max-vus 5',
      );
      expect(paused.status).toBe('needs_approval');
      expect(paused.orchestrationId).toBeTruthy();

      const resumed = await rt.executeInput(
        `/resume --orchestration-id ${paused.orchestrationId ?? ''} --approve --approved-by p12-operator`,
      );
      expect(resumed.status).toBe('completed');
      expect(requestCount).toBeGreaterThan(0);

      // Verify CWD was NEVER polluted with jmeter.log
      expect(await exists(join(isolatedCwd, 'jmeter.log'))).toBe(false);

      // Verify persisted ConsolidatedPerformanceReport reflects real local Apache JMeter execution
      const reportPath = join(
        tempWorkspace,
        'artifacts',
        'live-ape-jmx',
        'reports',
        'consolidated-report.json',
      );
      const report = JSON.parse(
        await readFile(reportPath, 'utf8'),
      ) as ConsolidatedPerformanceReport;
      expect(report.executionSummary['isDeterministicTestAdapter']).toBe(false);
      expect(report.executionSummary['executionCategory']).toBe('real_local_engine');
      expect(report.executionSummary['engineVersion']).toBeTruthy();
      expect((report.artifactChecksums ?? []).length).toBeGreaterThan(0);
      for (const item of report.artifactChecksums ?? []) {
        const resolvedPath = isAbsolute(item.filePath)
          ? item.filePath
          : join(tempWorkspace, item.filePath);
        const bytes = await readFile(resolvedPath);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(item.sha256);
      }
    } finally {
      await rt.dispose();
      process.chdir(originalCwd);
      await removeDirWithRetry(isolatedCwd);
    }
  }, 120_000);
});
