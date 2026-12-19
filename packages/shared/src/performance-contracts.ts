import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';
import { SecretReferenceSchema } from './discovery-contracts.js';
import { ExecutionResultSummarySchema } from './execution-contracts.js';

export const MonitoringMetricSampleSchema = z.object({
  timestamp: IsoTimestampSchema,
  service: z.string().min(1).max(200),
  cpuUtilizationPct: z.number().min(0).max(100),
  memoryUtilizationPct: z.number().min(0).max(100),
  dbLatencyMs: z.number().nonnegative().optional(),
  queueDepth: z.number().nonnegative().optional(),
  hostErrorRatePct: z.number().min(0).max(100).optional(),
});
export type MonitoringMetricSample = z.infer<typeof MonitoringMetricSampleSchema>;

export const ResourceUtilizationSummarySchema = z.object({
  source: z.enum(['datadog', 'local_telemetry', 'deterministic_monitoring']),
  sampleCount: z.number().int().nonnegative(),
  avgCpuPct: z.number().min(0).max(100),
  peakCpuPct: z.number().min(0).max(100),
  avgMemoryPct: z.number().min(0).max(100),
  peakMemoryPct: z.number().min(0).max(100),
  avgDbLatencyMs: z.number().nonnegative().optional(),
  peakDbLatencyMs: z.number().nonnegative().optional(),
  maxQueueDepth: z.number().nonnegative().optional(),
  isDeterministicTestData: z.boolean().default(false),
});
export type ResourceUtilizationSummary = z.infer<typeof ResourceUtilizationSummarySchema>;

export const DatadogAdapterConfigSchema = z.object({
  site: z.string().min(3).max(120).default('datadoghq.com'),
  serviceName: z.string().min(1).max(160),
  environment: z.string().min(1).max(80).default('staging'),
  apiKeyRef: SecretReferenceSchema,
  appKeyRef: SecretReferenceSchema,
  maxRetries: z.number().int().min(0).max(5).default(2),
});
export type DatadogAdapterConfig = z.infer<typeof DatadogAdapterConfigSchema>;

export const BottleneckFindingSchema = z.object({
  id: SafeIdentifierSchema,
  type: z.enum([
    'cpu_saturation',
    'memory_pressure',
    'database_contention',
    'endpoint_latency_tail',
    'error_spike',
    'throughput_ceiling',
  ]),
  severity: z.enum(['info', 'warning', 'high', 'critical']),
  component: z.string().min(1).max(200),
  summary: z.string().min(1).max(800),
  measuredMetrics: z.record(z.number()),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type BottleneckFinding = z.infer<typeof BottleneckFindingSchema>;

export const CapacityEstimateSchema = z.object({
  observedThroughputRps: z.number().nonnegative(),
  estimatedMaxSustainableRps: z.number().nonnegative(),
  kneeOfCurveRps: z.number().nonnegative(),
  headroomPct: z.number(),
  saturationDetected: z.boolean(),
  limitingFactor: z.string().min(1).max(200),
  confidence: z.number().min(0).max(1),
});
export type CapacityEstimate = z.infer<typeof CapacityEstimateSchema>;

export const AnomalyFindingSchema = z.object({
  id: SafeIdentifierSchema,
  metric: z.string().min(1).max(120),
  endpoint: z.string().min(1).max(200).optional(),
  observedValue: z.number(),
  baselineMean: z.number(),
  baselineStdDev: z.number().nonnegative(),
  zScore: z.number(),
  severity: z.enum(['warning', 'high', 'critical']),
  summary: z.string().min(1).max(600),
});
export type AnomalyFinding = z.infer<typeof AnomalyFindingSchema>;

export const TrendAnalysisSchema = z.object({
  metric: z.string().min(1).max(120),
  direction: z.enum(['improving', 'stable', 'degrading']),
  slopePerRun: z.number(),
  sampleCount: z.number().int().min(1),
  rSquared: z.number().min(0).max(1),
});
export type TrendAnalysis = z.infer<typeof TrendAnalysisSchema>;

export const ForecastResultSchema = z.object({
  horizonRuns: z.number().int().min(1).max(50),
  projectedP95Ms: z.number().nonnegative(),
  projectedErrorRatePct: z.number().min(0).max(100),
  projectedThroughputRps: z.number().nonnegative(),
  projectedSlaBreachRunOffset: z.number().int().min(1).optional(),
  confidence: z.number().min(0).max(1),
  basis: z.string().min(1).max(400),
});
export type ForecastResult = z.infer<typeof ForecastResultSchema>;

export const MeasuredFactSchema = z.object({
  id: SafeIdentifierSchema,
  statement: z.string().min(1).max(800),
  metric: z.string().min(1).max(120),
  value: z.number(),
  unit: z.string().min(1).max(40),
  evidenceRef: z.string().min(1).max(200),
});
export type MeasuredFact = z.infer<typeof MeasuredFactSchema>;

export const StatisticalInferenceSchema = z.object({
  id: SafeIdentifierSchema,
  statement: z.string().min(1).max(800),
  method: z.string().min(1).max(200),
  confidence: z.number().min(0).max(1),
  supportingFactIds: z.array(SafeIdentifierSchema).min(1),
});
export type StatisticalInference = z.infer<typeof StatisticalInferenceSchema>;

/**
 * Root-cause hypotheses MUST NEVER be labeled as confirmed root causes without
 * external controlled verification. Status is strictly bounded to hypothesis tiers.
 */
export const RootCauseHypothesisSchema = z.object({
  id: SafeIdentifierSchema,
  hypothesis: z.string().min(1).max(800),
  status: z.enum(['unverified_hypothesis', 'corroborated_hypothesis']),
  confidence: z.number().min(0).max(0.95),
  supportingFactIds: z.array(SafeIdentifierSchema).min(1),
  supportingInferenceIds: z.array(SafeIdentifierSchema).default([]),
  verificationStepsRequired: z.array(z.string().min(1)).min(1),
});
export type RootCauseHypothesis = z.infer<typeof RootCauseHypothesisSchema>;

export const PerformanceRecommendationSchema = z.object({
  id: SafeIdentifierSchema,
  title: z.string().min(1).max(200),
  priority: z.enum(['low', 'medium', 'high', 'critical']),
  action: z.string().min(1).max(800),
  requiresHumanApproval: z.boolean().default(true),
  expectedImpact: z.string().min(1).max(400),
  linkedHypothesisIds: z.array(SafeIdentifierSchema).default([]),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type PerformanceRecommendation = z.infer<typeof PerformanceRecommendationSchema>;

export const RcaReportSchema = z.object({
  measuredFacts: z.array(MeasuredFactSchema),
  statisticalInferences: z.array(StatisticalInferenceSchema),
  hypotheses: z.array(RootCauseHypothesisSchema),
  recommendations: z.array(PerformanceRecommendationSchema),
  epistemicGuardNote: z
    .string()
    .min(1)
    .default(
      'Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.',
    ),
});
export type RcaReport = z.infer<typeof RcaReportSchema>;

export const BaselineRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  baselineId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  name: z.string().min(1).max(160),
  runId: SafeIdentifierSchema,
  resultSummary: ExecutionResultSummarySchema,
  resourceSummary: ResourceUtilizationSummarySchema.optional(),
  createdAt: IsoTimestampSchema,
  sha256: z.string().length(64),
});
export type BaselineRecord = z.infer<typeof BaselineRecordSchema>;

export const RegressionDeltaItemSchema = z.object({
  metric: z.string().min(1).max(120),
  endpoint: z.string().min(1).max(200).optional(),
  baselineValue: z.number(),
  candidateValue: z.number(),
  deltaPct: z.number(),
  severity: z.enum(['info', 'warning', 'high', 'critical']),
  summary: z.string().min(1).max(600),
});
export type RegressionDeltaItem = z.infer<typeof RegressionDeltaItemSchema>;

export const RegressionComparisonReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  comparisonId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  baselineId: SafeIdentifierSchema,
  baselineRunId: SafeIdentifierSchema,
  candidateRunId: SafeIdentifierSchema,
  verdict: z.enum(['pass', 'regression_detected', 'improvement']),
  p95DeltaPct: z.number(),
  p99DeltaPct: z.number(),
  errorRateDeltaPct: z.number(),
  throughputDeltaPct: z.number(),
  regressions: z.array(RegressionDeltaItemSchema).default([]),
  improvements: z.array(RegressionDeltaItemSchema).default([]),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type RegressionComparisonReport = z.infer<typeof RegressionComparisonReportSchema>;

export const PerformanceAnalysisReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  reportId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  runId: SafeIdentifierSchema,
  resultSummary: ExecutionResultSummarySchema,
  resourceSummary: ResourceUtilizationSummarySchema.optional(),
  slaPassed: z.boolean(),
  slaBreaches: z.array(z.string()).default([]),
  bottlenecks: z.array(BottleneckFindingSchema).default([]),
  capacityEstimate: CapacityEstimateSchema,
  anomalies: z.array(AnomalyFindingSchema).default([]),
  trends: z.array(TrendAnalysisSchema).default([]),
  forecast: ForecastResultSchema,
  rca: RcaReportSchema,
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type PerformanceAnalysisReport = z.infer<typeof PerformanceAnalysisReportSchema>;
