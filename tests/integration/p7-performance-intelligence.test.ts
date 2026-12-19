import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry, RegistryAgentExecutor, registerP7PerformanceAgents } from '@ape/agents';
import { runCli } from '@ape/cli';
import {
  DatadogMonitoringAdapter,
  PerformanceIntelligenceStore,
  analyzePerformanceRun,
  compareAgainstBaseline,
  summarizeResourceSamples,
  type DatadogTransport,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { LocalSecretProvider, PolicyEngine } from '@ape/policy';
import {
  DatadogAdapterConfigSchema,
  ExecutionResultSummarySchema,
  RootCauseHypothesisSchema,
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

describe('P7 Performance Intelligence: Analytics, Datadog Adapter, Epistemic RCA, Baselines, 5 Agents & CLI', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p7-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Computes bottlenecks, capacity/saturation, z-score anomalies, trends, forecast, Datadog metrics, and strictly separates RCA facts from unverified hypotheses', async () => {
    // 1. Datadog adapter via deterministic transport + LocalSecretProvider
    const secretProvider = new LocalSecretProvider(tempDir, {
      DD_API_KEY: 'dd-api-secret-value',
      DD_APP_KEY: 'dd-app-secret-value',
    });
    const mockTransport: DatadogTransport = {
      async queryTimeSeries(p) {
        expect(p.apiKey).toBe('dd-api-secret-value');
        expect(p.appKey).toBe('dd-app-secret-value');
        return [
          {
            timestamp: '2026-12-18T12:00:00.000Z',
            service: 'checkout-api',
            cpuUtilizationPct: 89,
            memoryUtilizationPct: 72,
            dbLatencyMs: 260,
            queueDepth: 45,
          },
          {
            timestamp: '2026-12-18T12:01:00.000Z',
            service: 'checkout-api',
            cpuUtilizationPct: 94,
            memoryUtilizationPct: 76,
            dbLatencyMs: 420,
            queueDepth: 88,
          },
        ];
      },
    };
    const ddAdapter = new DatadogMonitoringAdapter({
      config: DatadogAdapterConfigSchema.parse({
        serviceName: 'checkout-api',
        environment: 'staging',
        apiKeyRef: { name: 'dd-api', source: 'env', key: 'DD_API_KEY' },
        appKeyRef: { name: 'dd-app', source: 'env', key: 'DD_APP_KEY' },
      }),
      secretProvider,
      transport: mockTransport,
      isDeterministicTestAdapter: true,
    });
    const samples = await ddAdapter.queryMetrics({
      applicationId: 'shop-p7',
      serviceName: 'checkout-api',
      startedAt: '2026-12-18T12:00:00.000Z',
      completedAt: '2026-12-18T12:05:00.000Z',
    });
    const resourceSummary = summarizeResourceSamples(samples, 'datadog', true);
    expect(resourceSummary.peakCpuPct).toBe(94);
    expect(resourceSummary.peakDbLatencyMs).toBe(420);

    // Offline Datadog without transport fails closed
    const offlineDd = new DatadogMonitoringAdapter({
      config: DatadogAdapterConfigSchema.parse({
        serviceName: 'checkout-api',
        apiKeyRef: { name: 'dd-api', source: 'env', key: 'DD_API_KEY' },
        appKeyRef: { name: 'dd-app', source: 'env', key: 'DD_APP_KEY' },
      }),
      secretProvider,
    });
    await expect(
      offlineDd.queryMetrics({
        applicationId: 'shop-p7',
        serviceName: 'checkout-api',
        startedAt: '2026-12-18T12:00:00.000Z',
        completedAt: '2026-12-18T12:05:00.000Z',
      }),
    ).rejects.toThrow(/INTEGRATION_UNAVAILABLE|disabled/i);

    // 2. Analyze degraded run against 3 healthy historical runs
    const healthyHistory = [120, 125, 130].map((p95) =>
      ExecutionResultSummarySchema.parse({
        totalRequests: 1000,
        failedRequests: 2,
        errorRatePct: 0.2,
        throughputRps: 100,
        minMs: 20,
        avgMs: 70,
        p50Ms: 65,
        p90Ms: 110,
        p95Ms: p95,
        p99Ms: p95 + 40,
        maxMs: p95 + 100,
        durationSeconds: 10,
        perEndpoint: [
          {
            label: 'POST /checkout',
            requests: 500,
            failures: 1,
            errorRatePct: 0.2,
            avgMs: 80,
            p50Ms: 70,
            p90Ms: 110,
            p95Ms: p95,
            p99Ms: p95 + 30,
            maxMs: p95 + 80,
          },
        ],
      }),
    );

    const degradedRun = ExecutionResultSummarySchema.parse({
      totalRequests: 1000,
      failedRequests: 60,
      errorRatePct: 6.0,
      throughputRps: 72,
      minMs: 30,
      avgMs: 320,
      p50Ms: 210,
      p90Ms: 680,
      p95Ms: 890,
      p99Ms: 1450,
      maxMs: 2100,
      durationSeconds: 14,
      perEndpoint: [
        {
          label: 'POST /checkout',
          requests: 500,
          failures: 55,
          errorRatePct: 11,
          avgMs: 490,
          p50Ms: 250,
          p90Ms: 890,
          p95Ms: 1120,
          p99Ms: 1500,
          maxMs: 2050,
        },
      ],
    });

    const report = analyzePerformanceRun({
      applicationId: 'shop-p7',
      runId: 'run-degraded',
      resultSummary: degradedRun,
      slaThresholds: { p95Ms: 500, p99Ms: 1000, maxErrorRatePct: 1, minThroughputRps: 80 },
      resourceSummary,
      historicalSummaries: healthyHistory,
    });

    expect(report.slaPassed).toBe(false);
    expect(report.slaBreaches.length).toBeGreaterThanOrEqual(3);
    expect(report.bottlenecks.some((b) => b.type === 'cpu_saturation')).toBe(true);
    expect(report.bottlenecks.some((b) => b.type === 'database_contention')).toBe(true);
    expect(report.bottlenecks.some((b) => b.type === 'error_spike')).toBe(true);
    expect(report.capacityEstimate.saturationDetected).toBe(true);
    expect(report.anomalies.some((a) => a.metric === 'p95Ms' && a.zScore >= 2)).toBe(true);
    expect(report.trends.find((t) => t.metric === 'p95Ms')?.direction).toBe('degrading');

    // Epistemic discipline: facts, inferences, hypotheses, recommendations are strictly separated
    expect(report.rca.measuredFacts.length).toBeGreaterThanOrEqual(4);
    expect(report.rca.statisticalInferences.length).toBeGreaterThanOrEqual(2);
    expect(report.rca.hypotheses.length).toBeGreaterThanOrEqual(2);
    expect(
      report.rca.hypotheses.every(
        (h) => h.status === 'unverified_hypothesis' || h.status === 'corroborated_hypothesis',
      ),
    ).toBe(true);

    // Adversarial schema check: RootCauseHypothesisSchema MUST reject 'confirmed' status
    const forgedConfirmed = RootCauseHypothesisSchema.safeParse({
      id: 'hyp-forged',
      hypothesis: 'Claimed confirmed root cause without verification',
      status: 'confirmed',
      confidence: 1.0,
      supportingFactIds: ['fact-p95'],
      verificationStepsRequired: ['none'],
    });
    expect(forgedConfirmed.success).toBe(false);

    // Baseline comparison detects regression
    const store = new PerformanceIntelligenceStore(tempDir);
    const firstHealthy = healthyHistory[0];
    expect(firstHealthy).toBeDefined();
    if (!firstHealthy) {
      throw new Error('Expected healthy history entry');
    }
    const { baseline } = await store.saveBaseline({
      applicationId: 'shop-p7',
      name: 'release-1.0',
      runId: 'run-base-1',
      resultSummary: firstHealthy,
    });
    const comparison = compareAgainstBaseline({
      baseline,
      candidateRunId: 'run-degraded',
      candidateSummary: degradedRun,
    });
    expect(comparison.verdict).toBe('regression_detected');
    expect(comparison.regressions.length).toBeGreaterThanOrEqual(3);

    // Orchestrate all 5 P7 specialist agents through MasterSupervisor
    const registry = new AgentRegistry();
    registerP7PerformanceAgents(registry);
    const policy = new PolicyEngine();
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
      orchestrationId: 'orch-p7',
      objective: 'Run performance intelligence, bottleneck, capacity, RCA, and regression analysis',
      applicationId: 'shop-p7',
      taskBlueprints: [
        {
          key: 'perf',
          title: 'Performance Analysis',
          description: 'Evaluate latency and SLA',
          requiredCapability: 'performance-analysis',
          input: { analysisReport: report },
        },
        {
          key: 'bn',
          title: 'Bottleneck Analysis',
          description: 'Identify bottlenecks',
          requiredCapability: 'bottleneck-analysis',
          input: { analysisReport: report },
        },
        {
          key: 'cap',
          title: 'Capacity Engineering',
          description: 'Estimate sustainable capacity',
          requiredCapability: 'capacity-engineering',
          input: { analysisReport: report },
        },
        {
          key: 'rca',
          title: 'Root Cause Analysis',
          description: 'Synthesize hypotheses and recommendations',
          requiredCapability: 'root-cause-analysis',
          dependsOnKeys: ['perf', 'bn', 'cap'],
          input: { analysisReport: report },
        },
        {
          key: 'reg',
          title: 'Regression Intelligence',
          description: 'Compare against baseline',
          requiredCapability: 'regression-intelligence',
          input: { comparisonReport: comparison },
        },
      ],
    });
    expect(orch.orchestration.status).toBe('completed');
    expect(orch.tasks).toHaveLength(5);
    expect(JSON.stringify(orch)).not.toContain('dd-api-secret-value');
  });

  it('Executes full CLI workflow: run -> baseline set/list -> analyze -> compare -> report', async () => {
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    await mkdir(join(tempDir, 'scripts'), { recursive: true });
    const scriptFile = join(tempDir, 'scripts', 'checkout.k6.js');
    await writeFile(
      scriptFile,
      "import http from 'k6/http';\nexport default function() {}\n",
      'utf8',
    );

    const run1 = createIo(tempDir);
    expect(
      await runCli(
        [
          'run',
          'shop-cli',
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
        run1.io,
      ),
    ).toBe(0);
    const run1Id = (JSON.parse(run1.getOut()) as { runId: string }).runId;

    const baseSet = createIo(tempDir);
    expect(
      await runCli(
        ['baseline', 'set', 'shop-cli', '--run', run1Id, '--name', 'v1-baseline', '--json'],
        baseSet.io,
      ),
    ).toBe(0);
    const baselineId = (JSON.parse(baseSet.getOut()) as { baseline: { baselineId: string } })
      .baseline.baselineId;

    const baseList = createIo(tempDir);
    expect(await runCli(['baseline', 'list', 'shop-cli', '--json'], baseList.io)).toBe(0);
    expect(JSON.parse(baseList.getOut()).count).toBe(1);

    const run2 = createIo(tempDir);
    expect(
      await runCli(
        [
          'run',
          'shop-cli',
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
        run2.io,
      ),
    ).toBe(0);
    const run2Id = (JSON.parse(run2.getOut()) as { runId: string }).runId;

    const analyzeBuf = createIo(tempDir);
    expect(await runCli(['analyze', run2Id, '--app', 'shop-cli', '--json'], analyzeBuf.io)).toBe(0);
    expect(JSON.parse(analyzeBuf.getOut()).report.rca.measuredFacts.length).toBeGreaterThanOrEqual(
      3,
    );

    const compareBuf = createIo(tempDir);
    expect(
      await runCli(['compare', baselineId, run2Id, '--app', 'shop-cli', '--json'], compareBuf.io),
    ).toBe(0);
    expect(JSON.parse(compareBuf.getOut()).comparison.verdict).toBe('pass');

    const reportBuf = createIo(tempDir);
    expect(
      await runCli(
        ['report', run2Id, '--app', 'shop-cli', '--baseline', baselineId, '--json'],
        reportBuf.io,
      ),
    ).toBe(0);
    const mdPath = (JSON.parse(reportBuf.getOut()) as { markdownPath: string }).markdownPath;
    const md = await readFile(mdPath, 'utf8');
    expect(md).toContain('## 1. Measured Facts');
    expect(md).toContain('## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)');
    expect(md).toContain('## 6. Baseline Comparison');
  });
});
