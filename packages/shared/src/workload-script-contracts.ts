import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';

export const LoadEngineSchema = z.enum(['k6', 'jmeter']);
export type LoadEngine = z.infer<typeof LoadEngineSchema>;

export const WorkloadModelTypeSchema = z.enum(['concurrency', 'arrival_rate']);
export type WorkloadModelType = z.infer<typeof WorkloadModelTypeSchema>;

export const JourneyWeightSchema = z.object({
  journeyId: SafeIdentifierSchema,
  weightPct: z.number().positive().max(100),
});
export type JourneyWeight = z.infer<typeof JourneyWeightSchema>;

export const SlaThresholdsSchema = z.object({
  p95Ms: z.number().positive().default(500),
  p99Ms: z.number().positive().default(1000),
  maxErrorRatePct: z.number().min(0).max(100).default(1),
  minThroughputRps: z.number().nonnegative().default(1),
});
export type SlaThresholds = z.infer<typeof SlaThresholdsSchema>;

export const PerformanceTestTypeSchema = z.enum(['load', 'stress', 'spike', 'endurance']);
export type PerformanceTestType = z.infer<typeof PerformanceTestTypeSchema>;

export const WorkloadSafetyBoundsSchema = z.object({
  maxConcurrentUsers: z.number().int().positive(),
  maxRequestRateRps: z.number().positive(),
  maxDurationSeconds: z.number().int().positive(),
  stopOnErrorRatePercent: z.number().min(0).max(100),
  stopOnP95LatencyMs: z.number().positive().optional(),
  blockProductionTargets: z.boolean().default(true),
  approvedMaxVus: z.number().int().positive().optional(),
});
export type WorkloadSafetyBounds = z.infer<typeof WorkloadSafetyBoundsSchema>;

export const WorkloadStageSchema = z.object({
  durationSeconds: z.number().int().positive(),
  targetVus: z.number().int().nonnegative().optional(),
  targetRps: z.number().nonnegative().optional(),
  label: z.string().min(1).optional(),
});
export type WorkloadStage = z.infer<typeof WorkloadStageSchema>;

export const WorkloadStopConditionSchema = z.object({
  metric: z.string().min(1),
  threshold: z.number(),
  operator: z.enum(['>', '>=', '<', '<=']),
  abortTest: z.boolean(),
});
export type WorkloadStopCondition = z.infer<typeof WorkloadStopConditionSchema>;

export const WorkloadModelSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  name: z.string().min(1),
  modelType: WorkloadModelTypeSchema.default('concurrency'),
  testType: PerformanceTestTypeSchema.optional(),
  virtualUsers: z.number().int().positive().default(10),
  targetRps: z.number().positive().default(10),
  maxVirtualUsers: z.number().int().positive().optional(),
  rampUpSeconds: z.number().int().nonnegative().default(15),
  steadyStateSeconds: z.number().int().positive().default(60),
  rampDownSeconds: z.number().int().nonnegative().default(15),
  stages: z.array(WorkloadStageSchema).optional(),
  thinkTimeMs: z.number().nonnegative().default(1000),
  thinkTimeSeconds: z.number().nonnegative().optional(),
  pacingMs: z.number().nonnegative().default(0),
  pacingSeconds: z.number().nonnegative().optional(),
  errorBudgetPercent: z.number().min(0).max(100).optional(),
  stopConditions: z.array(WorkloadStopConditionSchema).optional(),
  safetyBounds: WorkloadSafetyBoundsSchema.optional(),
  journeyDistribution: z.array(JourneyWeightSchema).min(1),
  slaThresholds: SlaThresholdsSchema.default({}),
  testDataDistribution: z
    .enum(['per_vu_unique', 'per_iteration_sequential', 'random', 'shared_pool'])
    .default('per_iteration_sequential'),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type WorkloadModel = z.infer<typeof WorkloadModelSchema>;

export const WorkloadValidationReportSchema = z.object({
  workloadId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  valid: z.boolean(),
  totalDurationSeconds: z.number().nonnegative(),
  weightSumPct: z.number(),
  errors: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  validatedAt: IsoTimestampSchema,
});
export type WorkloadValidationReport = z.infer<typeof WorkloadValidationReportSchema>;

export const GeneratedScriptArtifactSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  journeyId: SafeIdentifierSchema,
  workloadId: SafeIdentifierSchema,
  correlationPlanId: SafeIdentifierSchema,
  engine: LoadEngineSchema,
  version: z.string().min(1),
  fileName: z.string().min(1),
  filePath: z.string().min(1),
  sha256: z.string().length(64),
  correlationVariablesUsed: z.array(SafeIdentifierSchema).default([]),
  deterministicSeed: z.string().min(8),
  generatedAt: IsoTimestampSchema,
  evidence: z.array(EvidenceReferenceSchema).default([]),
});
export type GeneratedScriptArtifact = z.infer<typeof GeneratedScriptArtifactSchema>;

export const ScriptValidationIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type ScriptValidationIssue = z.infer<typeof ScriptValidationIssueSchema>;

export const ScriptValidationReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  scriptId: SafeIdentifierSchema,
  engine: LoadEngineSchema,
  filePath: z.string().min(1),
  valid: z.boolean(),
  sha256Verified: z.boolean(),
  correlationCompletenessPassed: z.boolean(),
  staticAnalysisPassed: z.boolean(),
  secretScanPassed: z.boolean(),
  errors: z.array(ScriptValidationIssueSchema).default([]),
  warnings: z.array(ScriptValidationIssueSchema).default([]),
  validatedAt: IsoTimestampSchema,
});
export type ScriptValidationReport = z.infer<typeof ScriptValidationReportSchema>;
