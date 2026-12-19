import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderPerformanceHtmlReport } from './performance-html-report.js';
import type { LocalSecretProvider } from '@ape/policy';
import {
  ApeError,
  BaselineRecordSchema,
  CURRENT_SCHEMA_VERSION,
  CapacityEstimateSchema,
  DatadogAdapterConfigSchema,
  EntityNotFoundError,
  EvidenceReferenceSchema,
  ForecastResultSchema,
  MonitoringMetricSampleSchema,
  PerformanceAnalysisReportSchema,
  RcaReportSchema,
  RegressionComparisonReportSchema,
  ResourceUtilizationSummarySchema,
  SafeIdentifierSchema,
  TrendAnalysisSchema,
  ValidationError,
  atomicWriteJson,
  canonicalJsonStringify,
  type AnomalyFinding,
  type BaselineRecord,
  type BottleneckFinding,
  type DatadogAdapterConfig,
  type ExecutionResultSummary,
  type MeasuredFact,
  type MonitoringMetricSample,
  type PerformanceAnalysisReport,
  type PerformanceRecommendation,
  type RegressionComparisonReport,
  type RegressionDeltaItem,
  type ResourceUtilizationSummary,
  type RootCauseHypothesis,
  type SlaThresholds,
  type StatisticalInference,
  type TrendAnalysis,
} from '@ape/shared';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function mean(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function stdDev(vals: readonly number[]): number {
  if (vals.length < 2) return 0;
  const m = mean(vals);
  const variance = vals.reduce((acc, v) => acc + (v - m) ** 2, 0) / vals.length;
  return Math.sqrt(variance);
}

/**
 * Simple Ordinary Least Squares linear regression y = intercept + slope * x
 * over sequential run indices 0..n-1.
 */
function linearRegression(ys: readonly number[]): {
  slope: number;
  intercept: number;
  rSquared: number;
} {
  const n = ys.length;
  if (n < 2) {
    return { slope: 0, intercept: ys[0] ?? 0, rSquared: 0 };
  }
  const xs = ys.map((_, idx) => idx);
  const xBar = mean(xs);
  const yBar = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - xBar;
    const dy = (ys[i] ?? 0) - yBar;
    num += dx * dy;
    den += dx * dx;
  }
  const slope = den > 0 ? num / den : 0;
  const intercept = yBar - slope * xBar;
  const ssTot = ys.reduce((acc, y) => acc + (y - yBar) ** 2, 0);
  const ssRes = ys.reduce((acc, y, i) => acc + (y - (intercept + slope * (xs[i] ?? 0))) ** 2, 0);
  const rSquared = ssTot > 0 ? Math.max(0, Math.min(1, 1 - ssRes / ssTot)) : 0;
  return { slope, intercept, rSquared };
}

export interface MonitoringQueryInput {
  readonly applicationId: string;
  readonly serviceName: string;
  readonly startedAt: string;
  readonly completedAt: string;
}

/**
 * Provider-neutral monitoring source adapter boundary.
 */
export interface MonitoringAdapter {
  readonly id: string;
  readonly source: 'datadog' | 'local_telemetry' | 'deterministic_monitoring';
  readonly isDeterministicTestAdapter: boolean;
  queryMetrics(input: MonitoringQueryInput): Promise<readonly MonitoringMetricSample[]>;
}

export interface DatadogTransport {
  queryTimeSeries(params: {
    site: string;
    serviceName: string;
    environment: string;
    fromEpochSec: number;
    toEpochSec: number;
    apiKey: string;
    appKey: string;
  }): Promise<readonly MonitoringMetricSample[]>;
}

/**
 * Datadog monitoring integration using LocalSecretProvider and provider-neutral
 * MonitoringAdapter boundary. Fails closed when live network transport is unconfigured.
 */
export class DatadogMonitoringAdapter implements MonitoringAdapter {
  public readonly id = 'datadog-monitoring-adapter';
  public readonly source = 'datadog' as const;
  public readonly isDeterministicTestAdapter: boolean;
  private readonly config: DatadogAdapterConfig;
  private readonly secretProvider: LocalSecretProvider;
  private readonly transport?: DatadogTransport;

  public constructor(options: {
    config: DatadogAdapterConfig;
    secretProvider: LocalSecretProvider;
    transport?: DatadogTransport;
    isDeterministicTestAdapter?: boolean;
  }) {
    this.config = DatadogAdapterConfigSchema.parse(options.config);
    this.secretProvider = options.secretProvider;
    if (options.transport) {
      this.transport = options.transport;
    }
    this.isDeterministicTestAdapter = options.isDeterministicTestAdapter ?? false;
  }

  public async queryMetrics(
    input: MonitoringQueryInput,
  ): Promise<readonly MonitoringMetricSample[]> {
    const transport = this.transport;
    if (!transport) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message:
          'Datadog live monitoring transport is disabled in offline local-only mode. Configure an explicit transport or use a local/deterministic monitoring adapter.',
      });
    }
    const apiKeyHandle = await this.secretProvider.resolveRef(this.config.apiKeyRef);
    const appKeyHandle = await this.secretProvider.resolveRef(this.config.appKeyRef);
    const apiKey = apiKeyHandle.revealForTransportOnly();
    const appKey = appKeyHandle.revealForTransportOnly();
    if (!apiKey || !appKey) {
      throw new ApeError({
        code: 'MISSING_CREDENTIALS',
        message: 'Datadog API key or App key could not be resolved from LocalSecretProvider.',
      });
    }
    const fromMs = Date.parse(input.startedAt);
    const toMs = Date.parse(input.completedAt);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
      throw new ValidationError(
        `Invalid ISO-8601 timestamp in Datadog query window (startedAt="${input.startedAt}", completedAt="${input.completedAt}")`,
        { startedAt: input.startedAt, completedAt: input.completedAt },
      );
    }
    const fromEpochSec = Math.floor(fromMs / 1000);
    const toEpochSec = Math.max(fromEpochSec + 1, Math.floor(toMs / 1000));

    let rawSamples: readonly MonitoringMetricSample[] | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        rawSamples = await transport.queryTimeSeries({
          site: this.config.site,
          serviceName: input.serviceName || this.config.serviceName,
          environment: this.config.environment,
          fromEpochSec,
          toEpochSec,
          apiKey,
          appKey,
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < this.config.maxRetries) {
          await new Promise((r) => setTimeout(r, Math.min(50 * (attempt + 1), 500)));
        }
      }
    }
    if (rawSamples === undefined) {
      throw lastErr;
    }
    // Validate schema OUTSIDE the transport retry loop so schema errors are never retried
    return rawSamples.map((s) => MonitoringMetricSampleSchema.parse(s));
  }
}

export class DeterministicLocalMonitoringAdapter implements MonitoringAdapter {
  public readonly id = 'deterministic-local-monitoring';
  public readonly source = 'deterministic_monitoring' as const;
  public readonly isDeterministicTestAdapter = true;
  private readonly samples: readonly MonitoringMetricSample[];

  public constructor(samples: readonly MonitoringMetricSample[]) {
    this.samples = samples.map((s) => MonitoringMetricSampleSchema.parse(s));
  }

  public async queryMetrics(
    _input: MonitoringQueryInput,
  ): Promise<readonly MonitoringMetricSample[]> {
    return this.samples;
  }
}

export function summarizeResourceSamples(
  samples: readonly MonitoringMetricSample[],
  source: ResourceUtilizationSummary['source'],
  isDeterministicTestData = false,
): ResourceUtilizationSummary {
  if (samples.length === 0) {
    return ResourceUtilizationSummarySchema.parse({
      source,
      sampleCount: 0,
      avgCpuPct: 0,
      peakCpuPct: 0,
      avgMemoryPct: 0,
      peakMemoryPct: 0,
      isDeterministicTestData,
    });
  }
  const cpus = samples.map((s) => s.cpuUtilizationPct);
  const mems = samples.map((s) => s.memoryUtilizationPct);
  const dbs = samples.map((s) => s.dbLatencyMs).filter((v): v is number => typeof v === 'number');
  const queues = samples.map((s) => s.queueDepth).filter((v): v is number => typeof v === 'number');

  return ResourceUtilizationSummarySchema.parse({
    source,
    sampleCount: samples.length,
    avgCpuPct: round2(mean(cpus)),
    peakCpuPct: round2(Math.max(...cpus)),
    avgMemoryPct: round2(mean(mems)),
    peakMemoryPct: round2(Math.max(...mems)),
    ...(dbs.length > 0
      ? { avgDbLatencyMs: round2(mean(dbs)), peakDbLatencyMs: round2(Math.max(...dbs)) }
      : {}),
    ...(queues.length > 0 ? { maxQueueDepth: round2(Math.max(...queues)) } : {}),
    isDeterministicTestData,
  });
}

export interface AnalyzePerformanceOptions {
  readonly applicationId: string;
  readonly runId: string;
  readonly resultSummary: ExecutionResultSummary;
  readonly slaThresholds?: SlaThresholds;
  readonly resourceSummary?: ResourceUtilizationSummary;
  readonly historicalSummaries?: readonly ExecutionResultSummary[];
}

/**
 * Performs comprehensive, evidence-backed performance intelligence analysis:
 * SLA evaluation, bottleneck detection, capacity/saturation estimation, z-score anomaly detection,
 * linear-regression trends & forecasting, and epistemically strict RCA separation.
 */
export function analyzePerformanceRun(
  options: AnalyzePerformanceOptions,
): PerformanceAnalysisReport {
  const appId = SafeIdentifierSchema.parse(options.applicationId);
  const runId = SafeIdentifierSchema.parse(options.runId);
  const now = new Date().toISOString();
  const s = options.resultSummary;
  const r = options.resourceSummary;
  const history = options.historicalSummaries ?? [];
  const reportId = `perf-${randomUUID().slice(0, 8)}`;

  const evidence = [
    EvidenceReferenceSchema.parse({
      id: `ev-run-${runId}`,
      type: 'analysis_note',
      source: 'performance-intelligence',
      summary: `Execution summary for ${runId}: ${s.totalRequests} requests, p95=${s.p95Ms}ms, p99=${s.p99Ms}ms, err=${s.errorRatePct}%, rps=${s.throughputRps}`,
      capturedAt: now,
    }),
  ];
  if (r) {
    evidence.push(
      EvidenceReferenceSchema.parse({
        id: `ev-res-${runId}`,
        type: 'analysis_note',
        source: r.source,
        summary: `Resource telemetry (${r.source}): peakCpu=${r.peakCpuPct}%, peakMem=${r.peakMemoryPct}%${r.peakDbLatencyMs !== undefined ? `, peakDb=${r.peakDbLatencyMs}ms` : ''}`,
        capturedAt: now,
      }),
    );
  }

  // 1. SLA evaluation
  const slaBreaches: string[] = [];
  if (options.slaThresholds) {
    if (s.p95Ms > options.slaThresholds.p95Ms) {
      slaBreaches.push(`p95 latency ${s.p95Ms}ms exceeded SLA ${options.slaThresholds.p95Ms}ms`);
    }
    if (s.p99Ms > options.slaThresholds.p99Ms) {
      slaBreaches.push(`p99 latency ${s.p99Ms}ms exceeded SLA ${options.slaThresholds.p99Ms}ms`);
    }
    if (s.errorRatePct > options.slaThresholds.maxErrorRatePct) {
      slaBreaches.push(
        `Error rate ${s.errorRatePct}% exceeded SLA ${options.slaThresholds.maxErrorRatePct}%`,
      );
    }
    if (s.throughputRps < options.slaThresholds.minThroughputRps) {
      slaBreaches.push(
        `Throughput ${s.throughputRps} rps below SLA ${options.slaThresholds.minThroughputRps} rps`,
      );
    }
  } else if (s.slaEvaluation) {
    slaBreaches.push(...s.slaEvaluation.violations);
  }

  // 2. Bottleneck detection
  const bottlenecks: BottleneckFinding[] = [];
  if (r && r.peakCpuPct >= 85) {
    bottlenecks.push({
      id: `bn-cpu-${runId}`,
      type: 'cpu_saturation',
      severity: r.peakCpuPct >= 95 ? 'critical' : 'high',
      component: `${appId}:compute`,
      summary: `Peak CPU utilization reached ${r.peakCpuPct}% (avg ${r.avgCpuPct}%), indicating compute saturation.`,
      measuredMetrics: { peakCpuPct: r.peakCpuPct, avgCpuPct: r.avgCpuPct },
      evidenceRefs: [`ev-res-${runId}`],
    });
  }
  if (r && r.peakMemoryPct >= 85) {
    bottlenecks.push({
      id: `bn-mem-${runId}`,
      type: 'memory_pressure',
      severity: r.peakMemoryPct >= 95 ? 'critical' : 'high',
      component: `${appId}:memory`,
      summary: `Peak memory utilization reached ${r.peakMemoryPct}% (avg ${r.avgMemoryPct}%), risking GC pauses or OOM.`,
      measuredMetrics: { peakMemoryPct: r.peakMemoryPct, avgMemoryPct: r.avgMemoryPct },
      evidenceRefs: [`ev-res-${runId}`],
    });
  }
  if (r && r.peakDbLatencyMs !== undefined && r.peakDbLatencyMs >= 150) {
    bottlenecks.push({
      id: `bn-db-${runId}`,
      type: 'database_contention',
      severity: r.peakDbLatencyMs >= 400 ? 'critical' : 'high',
      component: `${appId}:database`,
      summary: `Peak database latency reached ${r.peakDbLatencyMs}ms (avg ${r.avgDbLatencyMs ?? r.peakDbLatencyMs}ms).`,
      measuredMetrics: {
        peakDbLatencyMs: r.peakDbLatencyMs,
        avgDbLatencyMs: r.avgDbLatencyMs ?? r.peakDbLatencyMs,
      },
      evidenceRefs: [`ev-res-${runId}`],
    });
  }
  if (s.errorRatePct >= 2) {
    bottlenecks.push({
      id: `bn-err-${runId}`,
      type: 'error_spike',
      severity: s.errorRatePct >= 5 ? 'critical' : 'high',
      component: `${appId}:http`,
      summary: `HTTP error rate reached ${s.errorRatePct}% (${s.failedRequests}/${s.totalRequests} failed).`,
      measuredMetrics: { errorRatePct: s.errorRatePct, failedRequests: s.failedRequests },
      evidenceRefs: [`ev-run-${runId}`],
    });
  }
  for (let i = 0; i < s.perEndpoint.length; i++) {
    const ep = s.perEndpoint[i];
    if (!ep) continue;
    const tailRatio = ep.p50Ms > 0 ? ep.p95Ms / ep.p50Ms : 1;
    if (ep.p95Ms >= 500 || tailRatio >= 3) {
      bottlenecks.push({
        id: `bn-ep-${i + 1}`,
        type: 'endpoint_latency_tail',
        severity: ep.p95Ms >= 1000 ? 'critical' : 'warning',
        component: ep.label,
        summary: `Endpoint "${ep.label}" shows tail latency amplification (p50=${ep.p50Ms}ms, p95=${ep.p95Ms}ms, ratio=${round2(tailRatio)}x).`,
        measuredMetrics: { p50Ms: ep.p50Ms, p95Ms: ep.p95Ms, errorRatePct: ep.errorRatePct },
        evidenceRefs: [`ev-run-${runId}`],
      });
    }
  }

  // 3. Capacity & saturation analysis
  const cpuUtil = r ? Math.max(1, r.peakCpuPct) / 100 : Math.min(0.95, s.p95Ms / 1000);
  const saturationDetected =
    (r ? r.peakCpuPct >= 85 || r.peakMemoryPct >= 90 : false) ||
    s.errorRatePct >= 5 ||
    slaBreaches.length > 0;
  const maxSustainableRps = round2(
    saturationDetected
      ? s.throughputRps * 0.85
      : s.throughputRps / Math.max(0.25, Math.min(0.95, cpuUtil)),
  );
  const kneeOfCurveRps = round2(maxSustainableRps * 0.75);
  const headroomPct = round2(
    maxSustainableRps > 0 ? ((maxSustainableRps - s.throughputRps) / maxSustainableRps) * 100 : 0,
  );
  const limitingFactor =
    bottlenecks[0]?.type ?? (r ? 'compute_headroom' : 'response_latency_budget');
  const capacityEstimate = CapacityEstimateSchema.parse({
    observedThroughputRps: round2(s.throughputRps),
    estimatedMaxSustainableRps: Math.max(0, maxSustainableRps),
    kneeOfCurveRps: Math.max(0, kneeOfCurveRps),
    headroomPct,
    saturationDetected,
    limitingFactor,
    confidence: r ? 0.82 : 0.65,
  });

  // 4. Anomaly detection (z-score against history)
  const anomalies: AnomalyFinding[] = [];
  if (history.length >= 2) {
    const checkMetric = (metric: string, values: number[], current: number) => {
      const m = mean(values);
      const sd = stdDev(values);
      const effectiveSd = sd > 0.001 ? sd : Math.max(1, Math.abs(m) * 0.05);
      const z = (current - m) / effectiveSd;
      if (z >= 2.0) {
        anomalies.push({
          id: `anom-${metric}`,
          metric,
          observedValue: round2(current),
          baselineMean: round2(m),
          baselineStdDev: round2(sd),
          zScore: round2(z),
          severity: z >= 3.5 ? 'critical' : z >= 2.5 ? 'high' : 'warning',
          summary: `${metric} observed at ${round2(current)} deviates by +${round2(z)}σ from historical mean ${round2(m)}.`,
        });
      }
    };
    checkMetric(
      'p95Ms',
      history.map((h) => h.p95Ms),
      s.p95Ms,
    );
    checkMetric(
      'errorRatePct',
      history.map((h) => h.errorRatePct),
      s.errorRatePct,
    );
  }

  // 5. Trends & forecasting
  const series = [...history, s];
  const p95Reg = linearRegression(series.map((x) => x.p95Ms));
  const errReg = linearRegression(series.map((x) => x.errorRatePct));
  const rpsReg = linearRegression(series.map((x) => x.throughputRps));

  const classifyTrend = (slope: number, higherIsWorse: boolean): TrendAnalysis['direction'] => {
    if (Math.abs(slope) < 0.05) return 'stable';
    if (higherIsWorse) return slope > 0 ? 'degrading' : 'improving';
    return slope < 0 ? 'degrading' : 'improving';
  };

  const trends: TrendAnalysis[] = [
    TrendAnalysisSchema.parse({
      metric: 'p95Ms',
      direction: classifyTrend(p95Reg.slope, true),
      slopePerRun: round2(p95Reg.slope),
      sampleCount: series.length,
      rSquared: round2(p95Reg.rSquared),
    }),
    TrendAnalysisSchema.parse({
      metric: 'errorRatePct',
      direction: classifyTrend(errReg.slope, true),
      slopePerRun: round2(errReg.slope),
      sampleCount: series.length,
      rSquared: round2(errReg.rSquared),
    }),
    TrendAnalysisSchema.parse({
      metric: 'throughputRps',
      direction: classifyTrend(rpsReg.slope, false),
      slopePerRun: round2(rpsReg.slope),
      sampleCount: series.length,
      rSquared: round2(rpsReg.rSquared),
    }),
  ];

  const horizonRuns = 3;
  const nextIdx = series.length - 1 + horizonRuns;
  const projectedP95Ms = round2(Math.max(0, p95Reg.intercept + p95Reg.slope * nextIdx));
  const projectedErrorRatePct = round2(
    Math.min(100, Math.max(0, errReg.intercept + errReg.slope * nextIdx)),
  );
  const projectedThroughputRps = round2(Math.max(0, rpsReg.intercept + rpsReg.slope * nextIdx));

  let projectedSlaBreachRunOffset: number | undefined;
  if (options.slaThresholds && p95Reg.slope > 0.1 && s.p95Ms <= options.slaThresholds.p95Ms) {
    const runsUntil = Math.ceil((options.slaThresholds.p95Ms - s.p95Ms) / p95Reg.slope);
    if (runsUntil >= 1 && runsUntil <= 50) {
      projectedSlaBreachRunOffset = runsUntil;
    }
  }

  const forecast = ForecastResultSchema.parse({
    horizonRuns,
    projectedP95Ms,
    projectedErrorRatePct,
    projectedThroughputRps,
    ...(projectedSlaBreachRunOffset !== undefined ? { projectedSlaBreachRunOffset } : {}),
    confidence:
      series.length >= 3 ? round2(Math.max(0.45, Math.min(0.9, 0.5 + p95Reg.rSquared * 0.4))) : 0.4,
    basis: `Linear regression across ${series.length} run(s) projecting +${horizonRuns} runs ahead.`,
  });

  // 6. Structured RCA — strictly separating Measured Facts, Statistical Inferences, Hypotheses, Recommendations
  const measuredFacts: MeasuredFact[] = [
    {
      id: 'fact-p95',
      statement: `Observed p95 response latency was ${s.p95Ms}ms across ${s.totalRequests} requests.`,
      metric: 'p95Ms',
      value: s.p95Ms,
      unit: 'ms',
      evidenceRef: `ev-run-${runId}`,
    },
    {
      id: 'fact-err',
      statement: `Observed HTTP error rate was ${s.errorRatePct}% (${s.failedRequests} failed requests).`,
      metric: 'errorRatePct',
      value: s.errorRatePct,
      unit: '%',
      evidenceRef: `ev-run-${runId}`,
    },
    {
      id: 'fact-rps',
      statement: `Observed aggregate throughput was ${s.throughputRps} requests/sec.`,
      metric: 'throughputRps',
      value: s.throughputRps,
      unit: 'rps',
      evidenceRef: `ev-run-${runId}`,
    },
  ];
  if (r) {
    measuredFacts.push({
      id: 'fact-cpu',
      statement: `Observed peak CPU utilization was ${r.peakCpuPct}% (avg ${r.avgCpuPct}%).`,
      metric: 'peakCpuPct',
      value: r.peakCpuPct,
      unit: '%',
      evidenceRef: `ev-res-${runId}`,
    });
    if (r.peakDbLatencyMs !== undefined) {
      measuredFacts.push({
        id: 'fact-db',
        statement: `Observed peak database latency was ${r.peakDbLatencyMs}ms.`,
        metric: 'peakDbLatencyMs',
        value: r.peakDbLatencyMs,
        unit: 'ms',
        evidenceRef: `ev-res-${runId}`,
      });
    }
  }

  const statisticalInferences: StatisticalInference[] = [
    {
      id: 'inf-capacity',
      statement: `Estimated maximum sustainable throughput is ~${capacityEstimate.estimatedMaxSustainableRps} rps with knee-of-curve near ${capacityEstimate.kneeOfCurveRps} rps (${capacityEstimate.saturationDetected ? 'saturation detected' : `${capacityEstimate.headroomPct}% headroom`}).`,
      method: 'utilization-headroom-extrapolation',
      confidence: capacityEstimate.confidence,
      supportingFactIds: r ? ['fact-rps', 'fact-cpu'] : ['fact-rps', 'fact-p95'],
    },
  ];
  if (anomalies.length > 0) {
    statisticalInferences.push({
      id: 'inf-anomaly',
      statement: `Detected ${anomalies.length} statistically significant metric anomaly/anomalies (>=2.0σ above historical mean).`,
      method: 'z-score-historical-baseline',
      confidence: 0.85,
      supportingFactIds: ['fact-p95', 'fact-err'],
    });
  }

  const hypotheses: RootCauseHypothesis[] = [];
  const recommendations: PerformanceRecommendation[] = [];

  for (const bn of bottlenecks) {
    const hypId = `hyp-${bn.id}`;
    if (bn.type === 'database_contention') {
      hypotheses.push({
        id: hypId,
        hypothesis: `Elevated tail latency may be driven by database query contention or connection pool exhaustion on ${bn.component}.`,
        status: 'corroborated_hypothesis',
        confidence: 0.78,
        supportingFactIds: ['fact-p95', ...(r?.peakDbLatencyMs !== undefined ? ['fact-db'] : [])],
        supportingInferenceIds: ['inf-capacity'],
        verificationStepsRequired: [
          'Inspect slow-query plans and active lock waits during peak concurrency.',
          'Verify database connection pool saturation metrics under identical workload.',
        ],
      });
      recommendations.push({
        id: `rec-${bn.id}`,
        title: 'Investigate database slow queries and pool sizing',
        priority: bn.severity === 'critical' ? 'critical' : 'high',
        action:
          'Profile top slow queries, validate missing indexes, and review connection pool limits before re-running load test.',
        requiresHumanApproval: true,
        expectedImpact: 'Reduce database wait time and p95 tail latency under peak load.',
        linkedHypothesisIds: [hypId],
        evidenceRefs: bn.evidenceRefs,
      });
    } else if (bn.type === 'cpu_saturation') {
      hypotheses.push({
        id: hypId,
        hypothesis: `Compute CPU saturation (${r?.peakCpuPct ?? 0}%) may be causing request queuing and latency degradation.`,
        status: 'corroborated_hypothesis',
        confidence: 0.8,
        supportingFactIds: ['fact-p95', 'fact-cpu'],
        supportingInferenceIds: ['inf-capacity'],
        verificationStepsRequired: [
          'Capture CPU flamegraphs during steady-state peak load.',
          'Validate horizontal scaling behavior or thread-pool saturation.',
        ],
      });
      recommendations.push({
        id: `rec-${bn.id}`,
        title: 'Profile CPU hotspots and evaluate horizontal scaling',
        priority: 'high',
        action:
          'Collect CPU profile on hot endpoints and benchmark adding replica capacity in staging.',
        requiresHumanApproval: true,
        expectedImpact: 'Increase sustainable throughput and lower p95 latency.',
        linkedHypothesisIds: [hypId],
        evidenceRefs: bn.evidenceRefs,
      });
    } else {
      hypotheses.push({
        id: hypId,
        hypothesis: `Observed ${bn.type} on ${bn.component} may indicate upstream contention, throttling, or inefficient request handling.`,
        status: 'unverified_hypothesis',
        confidence: 0.62,
        supportingFactIds: ['fact-p95', 'fact-err'],
        supportingInferenceIds: ['inf-capacity'],
        verificationStepsRequired: [
          `Correlate application traces and error logs for ${bn.component} during run ${runId}.`,
        ],
      });
      recommendations.push({
        id: `rec-${bn.id}`,
        title: `Investigate ${bn.type} on ${bn.component}`,
        priority: bn.severity === 'critical' ? 'critical' : 'medium',
        action: `Inspect traces, upstream timeouts, and resource limits for ${bn.component}.`,
        requiresHumanApproval: true,
        expectedImpact: 'Stabilize error rate and reduce tail response times.',
        linkedHypothesisIds: [hypId],
        evidenceRefs: bn.evidenceRefs,
      });
    }
  }

  if (recommendations.length === 0) {
    recommendations.push({
      id: 'rec-baseline',
      title: 'Promote run as performance baseline and track longitudinal trends',
      priority: 'low',
      action: `Save run "${runId}" as a versioned baseline and monitor p95/error-rate trends across subsequent releases.`,
      requiresHumanApproval: false,
      expectedImpact: 'Enable automated regression detection on future builds.',
      linkedHypothesisIds: [],
      evidenceRefs: [`ev-run-${runId}`],
    });
  }

  const rca = RcaReportSchema.parse({
    measuredFacts,
    statisticalInferences,
    hypotheses,
    recommendations,
  });

  return PerformanceAnalysisReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    reportId,
    applicationId: appId,
    runId,
    resultSummary: s,
    ...(r ? { resourceSummary: r } : {}),
    slaPassed: slaBreaches.length === 0,
    slaBreaches,
    bottlenecks,
    capacityEstimate,
    anomalies,
    trends,
    forecast,
    rca,
    evidence,
    generatedAt: now,
  });
}

function pctDelta(baseline: number, candidate: number): number {
  if (baseline === 0) {
    return candidate === 0 ? 0 : 100;
  }
  return round2(((candidate - baseline) / Math.abs(baseline)) * 100);
}

/**
 * Compares a candidate run against an immutable baseline record to detect regressions
 * or improvements across p95, p99, error rate, throughput, and per-endpoint latencies.
 */
export function compareAgainstBaseline(params: {
  baseline: BaselineRecord;
  candidateRunId: string;
  candidateSummary: ExecutionResultSummary;
  latencyRegressionThresholdPct?: number;
  errorRateAbsoluteIncreasePct?: number;
  throughputDropThresholdPct?: number;
}): RegressionComparisonReport {
  const now = new Date().toISOString();
  const base = params.baseline.resultSummary;
  const cand = params.candidateSummary;
  const latThresh = params.latencyRegressionThresholdPct ?? 15;
  const errThresh = params.errorRateAbsoluteIncreasePct ?? 1.0;
  const rpsDropThresh = params.throughputDropThresholdPct ?? -15;

  const p95DeltaPct = pctDelta(base.p95Ms, cand.p95Ms);
  const p99DeltaPct = pctDelta(base.p99Ms, cand.p99Ms);
  const errorRateDeltaPct = round2(cand.errorRatePct - base.errorRatePct);
  const throughputDeltaPct = pctDelta(base.throughputRps, cand.throughputRps);

  const regressions: RegressionDeltaItem[] = [];
  const improvements: RegressionDeltaItem[] = [];

  if (p95DeltaPct >= latThresh) {
    regressions.push({
      metric: 'p95Ms',
      baselineValue: base.p95Ms,
      candidateValue: cand.p95Ms,
      deltaPct: p95DeltaPct,
      severity: p95DeltaPct >= latThresh * 2 ? 'critical' : 'high',
      summary: `p95 latency regressed by +${p95DeltaPct}% (${base.p95Ms}ms -> ${cand.p95Ms}ms).`,
    });
  } else if (p95DeltaPct <= -latThresh) {
    improvements.push({
      metric: 'p95Ms',
      baselineValue: base.p95Ms,
      candidateValue: cand.p95Ms,
      deltaPct: p95DeltaPct,
      severity: 'info',
      summary: `p95 latency improved by ${p95DeltaPct}% (${base.p95Ms}ms -> ${cand.p95Ms}ms).`,
    });
  }

  if (p99DeltaPct >= latThresh) {
    regressions.push({
      metric: 'p99Ms',
      baselineValue: base.p99Ms,
      candidateValue: cand.p99Ms,
      deltaPct: p99DeltaPct,
      severity: p99DeltaPct >= latThresh * 2 ? 'critical' : 'high',
      summary: `p99 latency regressed by +${p99DeltaPct}% (${base.p99Ms}ms -> ${cand.p99Ms}ms).`,
    });
  }

  if (errorRateDeltaPct >= errThresh) {
    regressions.push({
      metric: 'errorRatePct',
      baselineValue: base.errorRatePct,
      candidateValue: cand.errorRatePct,
      deltaPct: errorRateDeltaPct,
      severity: errorRateDeltaPct >= errThresh * 3 ? 'critical' : 'high',
      summary: `Error rate increased by +${errorRateDeltaPct}pp (${base.errorRatePct}% -> ${cand.errorRatePct}%).`,
    });
  }

  if (throughputDeltaPct <= rpsDropThresh) {
    regressions.push({
      metric: 'throughputRps',
      baselineValue: base.throughputRps,
      candidateValue: cand.throughputRps,
      deltaPct: throughputDeltaPct,
      severity: 'high',
      summary: `Throughput dropped by ${throughputDeltaPct}% (${base.throughputRps} -> ${cand.throughputRps} rps).`,
    });
  }

  const baseEndpoints = new Map(base.perEndpoint.map((e) => [e.label, e]));
  for (const ep of cand.perEndpoint) {
    const bEp = baseEndpoints.get(ep.label);
    if (!bEp) continue;
    const epDelta = pctDelta(bEp.p95Ms, ep.p95Ms);
    if (epDelta >= latThresh) {
      regressions.push({
        metric: 'endpoint.p95Ms',
        endpoint: ep.label,
        baselineValue: bEp.p95Ms,
        candidateValue: ep.p95Ms,
        deltaPct: epDelta,
        severity: epDelta >= latThresh * 2 ? 'critical' : 'warning',
        summary: `Endpoint "${ep.label}" p95 regressed by +${epDelta}% (${bEp.p95Ms}ms -> ${ep.p95Ms}ms).`,
      });
    }
  }

  const verdict: RegressionComparisonReport['verdict'] =
    regressions.length > 0
      ? 'regression_detected'
      : improvements.length > 0
        ? 'improvement'
        : 'pass';

  return RegressionComparisonReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    comparisonId: `cmp-${randomUUID().slice(0, 8)}`,
    applicationId: params.baseline.applicationId,
    baselineId: params.baseline.baselineId,
    baselineRunId: params.baseline.runId,
    candidateRunId: SafeIdentifierSchema.parse(params.candidateRunId),
    verdict,
    p95DeltaPct,
    p99DeltaPct,
    errorRateDeltaPct,
    throughputDeltaPct,
    regressions,
    improvements,
    evidence: [
      {
        id: `ev-cmp-${params.candidateRunId}`,
        type: 'analysis_note',
        source: 'regression-intelligence',
        summary: `Compared run ${params.candidateRunId} against baseline ${params.baseline.baselineId} (${verdict})`,
        capturedAt: now,
      },
    ],
    generatedAt: now,
  });
}

/**
 * Renders an operator-facing Markdown performance report preserving strict epistemic separation
 * between Measured Facts, Statistical Inferences, Unverified Hypotheses, and Recommendations.
 */
export function renderPerformanceMarkdownReport(
  analysis: PerformanceAnalysisReport,
  comparison?: RegressionComparisonReport,
): string {
  const lines: string[] = [
    `# Performance Engineering Report — ${analysis.applicationId} (${analysis.runId})`,
    '',
    `- **Report ID:** \`${analysis.reportId}\``,
    `- **Generated At:** ${analysis.generatedAt}`,
    `- **SLA Verdict:** ${analysis.slaPassed ? 'PASS' : 'BREACH'}`,
    `- **Saturation Detected:** ${analysis.capacityEstimate.saturationDetected ? 'YES' : 'NO'}`,
    '',
    '## 1. Measured Facts',
    '',
    ...analysis.rca.measuredFacts.map(
      (f) => `- **[${f.id}]** ${f.statement} (evidence: \`${f.evidenceRef}\`)`,
    ),
    '',
    '## 2. Statistical Inferences',
    '',
    ...analysis.rca.statisticalInferences.map(
      (inf) =>
        `- **[${inf.id}]** ${inf.statement} _(method: ${inf.method}, confidence: ${inf.confidence}, facts: ${inf.supportingFactIds.join(', ')})_`,
    ),
    '',
    '## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)',
    '',
    `> ${analysis.rca.epistemicGuardNote}`,
    '',
    ...(analysis.rca.hypotheses.length > 0
      ? analysis.rca.hypotheses.map(
          (h) =>
            `- **[${h.id}]** (${h.status}, confidence=${h.confidence}): ${h.hypothesis}\n  - Verification required: ${h.verificationStepsRequired.join('; ')}`,
        )
      : ['- No bottleneck hypotheses raised for this run.']),
    '',
    '## 4. Evidence-Backed Recommendations',
    '',
    ...analysis.rca.recommendations.map(
      (rec) =>
        `- **[${rec.priority.toUpperCase()}] ${rec.title}**: ${rec.action} _(expected impact: ${rec.expectedImpact}; requires human approval: ${rec.requiresHumanApproval})_`,
    ),
    '',
    '## 5. Capacity & Forecast',
    '',
    `- Observed Throughput: **${analysis.capacityEstimate.observedThroughputRps} rps**`,
    `- Estimated Max Sustainable Throughput: **${analysis.capacityEstimate.estimatedMaxSustainableRps} rps** (knee-of-curve: **${analysis.capacityEstimate.kneeOfCurveRps} rps**, headroom: **${analysis.capacityEstimate.headroomPct}%**)`,
    `- Forecast (+${analysis.forecast.horizonRuns} runs): p95 **${analysis.forecast.projectedP95Ms}ms**, error rate **${analysis.forecast.projectedErrorRatePct}%**, throughput **${analysis.forecast.projectedThroughputRps} rps**`,
  ];

  if (comparison) {
    lines.push(
      '',
      `## 6. Baseline Comparison (${comparison.baselineId})`,
      '',
      `- **Verdict:** \`${comparison.verdict}\``,
      `- p95 delta: ${comparison.p95DeltaPct}% | p99 delta: ${comparison.p99DeltaPct}% | Error rate delta: ${comparison.errorRateDeltaPct}pp | Throughput delta: ${comparison.throughputDeltaPct}%`,
      ...comparison.regressions.map((reg) => `- **REGRESSION [${reg.severity}]:** ${reg.summary}`),
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Local filesystem persistence for P7 baselines, analysis reports, comparisons, and Markdown reports
 * under `artifacts/<appId>/baselines/` and `artifacts/<appId>/reports/`.
 */
export class PerformanceIntelligenceStore {
  public constructor(private readonly workspaceRoot: string) {}

  private baselinesDir(appId: string): string {
    return join(this.workspaceRoot, 'artifacts', SafeIdentifierSchema.parse(appId), 'baselines');
  }

  private reportsDir(appId: string): string {
    return join(this.workspaceRoot, 'artifacts', SafeIdentifierSchema.parse(appId), 'reports');
  }

  public async saveBaseline(params: {
    applicationId: string;
    name: string;
    runId: string;
    resultSummary: ExecutionResultSummary;
    resourceSummary?: ResourceUtilizationSummary;
    baselineId?: string;
  }): Promise<{ baseline: BaselineRecord; path: string }> {
    const appId = SafeIdentifierSchema.parse(params.applicationId);
    const baselineId = SafeIdentifierSchema.parse(
      params.baselineId ?? `base-${randomUUID().slice(0, 8)}`,
    );
    const now = new Date().toISOString();
    const payloadForHash = {
      baselineId,
      applicationId: appId,
      name: params.name,
      runId: params.runId,
      resultSummary: params.resultSummary,
      ...(params.resourceSummary ? { resourceSummary: params.resourceSummary } : {}),
    };
    const sha256 = createHash('sha256')
      .update(canonicalJsonStringify(payloadForHash))
      .digest('hex');
    const baseline = BaselineRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      ...payloadForHash,
      createdAt: now,
      sha256,
    });
    const dir = this.baselinesDir(appId);
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, `${baselineId}.json`);
    await atomicWriteJson(filePath, baseline);
    return { baseline, path: filePath };
  }

  public async getBaseline(appId: string, baselineId: string): Promise<BaselineRecord> {
    const safeId = SafeIdentifierSchema.parse(baselineId);
    const filePath = join(this.baselinesDir(appId), `${safeId}.json`);
    try {
      const raw: unknown = JSON.parse(await readFile(filePath, 'utf8'));
      return BaselineRecordSchema.parse(raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new EntityNotFoundError('BaselineRecord', safeId);
      }
      throw err;
    }
  }

  public async listBaselines(appId: string): Promise<BaselineRecord[]> {
    const dir = this.baselinesDir(appId);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    const records: BaselineRecord[] = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const raw: unknown = JSON.parse(await readFile(join(dir, file), 'utf8'));
      records.push(BaselineRecordSchema.parse(raw));
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public async saveAnalysisReport(
    report: PerformanceAnalysisReport,
    comparison?: RegressionComparisonReport,
  ): Promise<{ jsonPath: string; markdownPath: string; htmlPath: string }> {
    const dir = this.reportsDir(report.applicationId);
    await mkdir(dir, { recursive: true });
    const jsonPath = join(dir, `${report.reportId}.json`);
    const markdownPath = join(dir, `${report.reportId}.md`);
    const htmlPath = join(dir, `${report.reportId}.html`);
    await atomicWriteJson(jsonPath, report);
    await writeFile(markdownPath, renderPerformanceMarkdownReport(report, comparison), 'utf8');
    await writeFile(htmlPath, renderPerformanceHtmlReport(report, comparison), 'utf8');
    return { jsonPath, markdownPath, htmlPath };
  }

  public async saveComparisonReport(
    comparison: RegressionComparisonReport,
  ): Promise<{ jsonPath: string }> {
    const dir = this.reportsDir(comparison.applicationId);
    await mkdir(dir, { recursive: true });
    const jsonPath = join(dir, `${comparison.comparisonId}.json`);
    await atomicWriteJson(jsonPath, comparison);
    return { jsonPath };
  }
}
