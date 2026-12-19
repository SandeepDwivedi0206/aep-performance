import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '@ape/cli';
import {
  BlazeMeterCloudAdapter,
  DeterministicLoadExecutionAdapter,
  ExecutionOrchestrator,
  parseJMeterJtl,
  parseK6JsonResults,
  type BlazeMeterTransport,
} from '@ape/integrations';
import { LocalSecretProvider, PolicyEngine } from '@ape/policy';
import {
  BlazeMeterConfigSchema,
  ExecutionRunRecordSchema,
  PolicyViolationError,
  atomicWriteJson,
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

describe('P6 Execution Orchestration: k6/JMeter Parsers, Bounded Concurrency, Recovery, BlazeMeter & CLI', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p6-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Parses real k6 NDJSON, JMeter CSV JTL, and JMeter XML JTL accurately with SLA evaluation', () => {
    const k6Ndjson = [
      JSON.stringify({
        type: 'Point',
        metric: 'http_req_duration',
        data: {
          time: '2026-12-18T12:00:00.000Z',
          value: 120,
          tags: { stepId: 'login', status: '200' },
        },
      }),
      JSON.stringify({
        type: 'Point',
        metric: 'http_req_duration',
        data: {
          time: '2026-12-18T12:00:01.000Z',
          value: 250,
          tags: { stepId: 'catalog', status: '200' },
        },
      }),
      JSON.stringify({
        type: 'Point',
        metric: 'http_req_duration',
        data: {
          time: '2026-12-18T12:00:02.000Z',
          value: 620,
          tags: { stepId: 'catalog', status: '500', expected_response: 'false' },
        },
      }),
    ].join('\n');

    const k6Sum = parseK6JsonResults(k6Ndjson, {
      p95Ms: 500,
      p99Ms: 1000,
      maxErrorRatePct: 5,
      minThroughputRps: 0.5,
    });
    expect(k6Sum.totalRequests).toBe(3);
    expect(k6Sum.failedRequests).toBe(1);
    expect(k6Sum.p95Ms).toBe(620);
    expect(k6Sum.slaEvaluation?.passed).toBe(false);
    expect(k6Sum.perEndpoint).toHaveLength(2);

    const jtlCsv = [
      'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success',
      '1700000000000,80,GET /items,200,OK,VU-1,text,true',
      '1700000001000,140,GET /items,200,OK,VU-1,text,true',
      '1700000002000,310,POST /order,503,Unavailable,VU-1,text,false',
    ].join('\n');
    const csvSum = parseJMeterJtl(jtlCsv);
    expect(csvSum.totalRequests).toBe(3);
    expect(csvSum.failedRequests).toBe(1);
    expect(csvSum.p50Ms).toBe(140);

    const jtlXml = `<?xml version="1.0" encoding="UTF-8"?>
<testResults version="1.2">
  <httpSample t="55" ts="1700000000000" s="true" lb="GET /health" rc="200"/>
  <httpSample t="95" ts="1700000001000" s="true" lb="GET /health" rc="200"/>
</testResults>`;
    const xmlSum = parseJMeterJtl(jtlXml);
    expect(xmlSum.totalRequests).toBe(2);
    expect(xmlSum.failedRequests).toBe(0);
    expect(xmlSum.maxMs).toBe(95);
  });

  it('Enforces explicit policy approval, bounded concurrency cap, timeouts, crash recovery, SHA-256 verification, and BlazeMeter retry recovery', async () => {
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const scriptPath = join(tempDir, 'test.k6.js');
    await writeFile(
      scriptPath,
      "import http from 'k6/http';\nexport default function() {}\n",
      'utf8',
    );

    const orch = new ExecutionOrchestrator({
      workspaceRoot: tempDir,
      policyEngine: policy,
      maxConcurrentExecutions: 2,
    });

    // 1. Unapproved load execution MUST be blocked by PolicyEngine
    await expect(
      orch.submitRun({
        applicationId: 'app-p6',
        scriptPath,
        adapter: new DeterministicLoadExecutionAdapter({ engine: 'k6' }),
      }),
    ).rejects.toThrow(PolicyViolationError);

    // 2. Controlled parallel execution: 4 concurrent submissions MUST respect maxConcurrentExecutions=2
    const runs = await Promise.all([
      orch.submitRun({
        applicationId: 'app-a',
        scriptPath,
        adapter: new DeterministicLoadExecutionAdapter({ engine: 'k6', simulatedDelayMs: 40 }),
        approvedBy: 'perf-lead',
      }),
      orch.submitRun({
        applicationId: 'app-b',
        scriptPath,
        adapter: new DeterministicLoadExecutionAdapter({ engine: 'jmeter', simulatedDelayMs: 40 }),
        approvedBy: 'perf-lead',
      }),
      orch.submitRun({
        applicationId: 'app-c',
        scriptPath,
        adapter: new DeterministicLoadExecutionAdapter({ engine: 'k6', simulatedDelayMs: 40 }),
        approvedBy: 'perf-lead',
      }),
      orch.submitRun({
        applicationId: 'app-d',
        scriptPath,
        adapter: new DeterministicLoadExecutionAdapter({ engine: 'jmeter', simulatedDelayMs: 40 }),
        approvedBy: 'perf-lead',
      }),
    ]);
    expect(runs.every((r) => r.status === 'completed')).toBe(true);
    expect(orch.getPeakConcurrentObserved()).toBeLessThanOrEqual(2);

    // 3. SHA-256 artifact integrity verification & tamper detection
    const firstRun = runs[0];
    expect(firstRun).toBeDefined();
    if (firstRun) {
      const okCheck = await orch.verifyRunArtifactIntegrity(firstRun.runId);
      expect(okCheck.valid).toBe(true);
      expect(okCheck.checked).toBe(3);

      // Tamper with raw result file
      if (firstRun.rawResultFile) {
        await writeFile(firstRun.rawResultFile, 'corrupted-data', 'utf8');
        const badCheck = await orch.verifyRunArtifactIntegrity(firstRun.runId);
        expect(badCheck.valid).toBe(false);
        expect(badCheck.mismatches.length).toBeGreaterThanOrEqual(1);
      }
    }

    // 4. Timeout enforcement
    const timedOut = await orch.submitRun({
      applicationId: 'app-timeout',
      scriptPath,
      adapter: new DeterministicLoadExecutionAdapter({ engine: 'k6', simulatedDelayMs: 250 }),
      approvedBy: 'perf-lead',
      timeoutMs: 15,
    });
    expect(timedOut.status).toBe('timed_out');

    // 5. Crash-interrupted run recovery
    const crashedPath = orch.getRunRecordPath('run-crashed1');
    const now = new Date().toISOString();
    await atomicWriteJson(
      crashedPath,
      ExecutionRunRecordSchema.parse({
        runId: 'run-crashed1',
        applicationId: 'app-crash',
        engine: 'k6',
        executionMode: 'deterministic_local_k6',
        scriptPath,
        scriptSha256: 'a'.repeat(64),
        status: 'running',
        approvedBy: 'perf-lead',
        timeoutMs: 30000,
        createdAt: now,
        updatedAt: now,
      }),
    );
    const recovered = await orch.recoverInterruptedRuns();
    expect(recovered.some((r) => r.runId === 'run-crashed1' && r.status === 'interrupted')).toBe(
      true,
    );

    // 6. BlazeMeter cloud integration with transient failure retry recovery & LocalSecretProvider
    let statusCalls = 0;
    const mockTransport: BlazeMeterTransport = {
      async uploadScript(p) {
        expect(p.authHeader).toMatch(/^Basic /);
        return { testId: 'bm-test-101' };
      },
      async startTest() {
        return { masterId: 'bm-master-555' };
      },
      async getStatus() {
        statusCalls += 1;
        if (statusCalls === 1) {
          throw new Error('Transient 503 from BlazeMeter API');
        }
        return statusCalls < 3
          ? { status: 'RUNNING', progressPct: 60 }
          : { status: 'ENDED', progressPct: 100 };
      },
      async fetchJtlOrResults() {
        return {
          format: 'jtl',
          content:
            'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success\n1700000000000,72,GET /api,200,OK,VU-1,text,true\n1700000001000,88,GET /api,200,OK,VU-1,text,true\n',
        };
      },
    };

    const secretProvider = new LocalSecretProvider(tempDir, {
      BM_KEY_ID: 'bm-id-secret',
      BM_KEY_SECRET: 'bm-secret-xyz',
    });
    const bmAdapter = new BlazeMeterCloudAdapter({
      config: BlazeMeterConfigSchema.parse({
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        apiKeyIdRef: { name: 'bm-id', source: 'env', key: 'BM_KEY_ID' },
        apiKeySecretRef: { name: 'bm-sec', source: 'env', key: 'BM_KEY_SECRET' },
        pollIntervalMs: 10,
        maxRetries: 2,
      }),
      engine: 'jmeter',
      secretProvider,
      transport: mockTransport,
      isDeterministicTestAdapter: true,
    });

    const bmRun = await orch.submitRun({
      applicationId: 'app-cloud',
      scriptPath,
      adapter: bmAdapter,
      approvedBy: 'release-eng',
    });
    expect(bmRun.status).toBe('completed');
    expect(bmRun.remoteRunId).toBe('bm-master-555');
    expect(bmRun.resultSummary?.totalRequests).toBe(2);
    expect(JSON.stringify(bmRun)).not.toContain('bm-secret-xyz');
  });

  it('Executes CLI run, status, results --verify, and cancel commands end-to-end', async () => {
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    await mkdir(join(tempDir, 'scripts'), { recursive: true });
    const scriptFile = join(tempDir, 'scripts', 'smoke.k6.js');
    await writeFile(
      scriptFile,
      "import http from 'k6/http';\nexport default function() {}\n",
      'utf8',
    );

    // Unapproved `ape run` fails cleanly (exit code 1)
    const unapproved = createIo(tempDir);
    expect(
      await runCli(
        ['run', 'cli-app', '--script', scriptFile, '--engine', 'k6', '--json'],
        unapproved.io,
      ),
    ).toBe(1);

    // Approved `ape run` succeeds
    const runBuf = createIo(tempDir);
    expect(
      await runCli(
        [
          'run',
          'cli-app',
          '--script',
          scriptFile,
          '--engine',
          'k6',
          '--mode',
          'deterministic',
          '--approved-by',
          'sre-lead',
          '--json',
        ],
        runBuf.io,
      ),
    ).toBe(0);
    const runJson = JSON.parse(runBuf.getOut()) as { runId: string; status: string };
    expect(runJson.status).toBe('completed');

    // `ape status` lists runs
    const statusBuf = createIo(tempDir);
    expect(await runCli(['status', '--app', 'cli-app', '--json'], statusBuf.io)).toBe(0);
    expect(JSON.parse(statusBuf.getOut()).count).toBe(1);

    // `ape results <runId> --verify` passes SHA-256 verification
    const resBuf = createIo(tempDir);
    expect(await runCli(['results', runJson.runId, '--verify', '--json'], resBuf.io)).toBe(0);
    expect(JSON.parse(resBuf.getOut()).integrity.valid).toBe(true);

    // `ape cancel <runId>` on completed run is idempotent
    const cancelBuf = createIo(tempDir);
    expect(await runCli(['cancel', runJson.runId, '--json'], cancelBuf.io)).toBe(0);
  });
});
