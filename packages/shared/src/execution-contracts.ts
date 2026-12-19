import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
  TimeoutResolutionSourceSchema,
  WorkloadBudgetBreakdownSchema,
} from './contracts.js';
import { SecretReferenceSchema } from './discovery-contracts.js';
import { LoadEngineSchema, SlaThresholdsSchema } from './workload-script-contracts.js';

export const ExecutionModeSchema = z.enum([
  'local_k6',
  'local_jmeter',
  'blazemeter_cloud',
  'deterministic_local_k6',
  'deterministic_local_jmeter',
  'deterministic_blazemeter',
]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const ExecutionRunStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]);
export type ExecutionRunStatus = z.infer<typeof ExecutionRunStatusSchema>;

export const EndpointMetricSummarySchema = z.object({
  label: z.string().min(1),
  requests: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  errorRatePct: z.number().min(0).max(100),
  avgMs: z.number().nonnegative(),
  p50Ms: z.number().nonnegative(),
  p90Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
  p99Ms: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
});
export type EndpointMetricSummary = z.infer<typeof EndpointMetricSummarySchema>;

export const SlaCheckResultSchema = z.object({
  passed: z.boolean(),
  violations: z.array(z.string()).default([]),
  thresholds: SlaThresholdsSchema,
});
export type SlaCheckResult = z.infer<typeof SlaCheckResultSchema>;

export const ExecutionResultSummarySchema = z.object({
  totalRequests: z.number().int().nonnegative(),
  failedRequests: z.number().int().nonnegative(),
  errorRatePct: z.number().min(0).max(100),
  durationSeconds: z.number().nonnegative(),
  throughputRps: z.number().nonnegative(),
  minMs: z.number().nonnegative(),
  avgMs: z.number().nonnegative(),
  p50Ms: z.number().nonnegative(),
  p90Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
  p99Ms: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
  perEndpoint: z.array(EndpointMetricSummarySchema).default([]),
  slaEvaluation: SlaCheckResultSchema.optional(),
});
export type ExecutionResultSummary = z.infer<typeof ExecutionResultSummarySchema>;

export const ArtifactIntegrityEntrySchema = z.object({
  name: z.string().min(1),
  filePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
});
export type ArtifactIntegrityEntry = z.infer<typeof ArtifactIntegrityEntrySchema>;

export const RunCheckpointSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  runId: SafeIdentifierSchema,
  sequence: z.number().int().nonnegative(),
  status: ExecutionRunStatusSchema,
  progressPct: z.number().min(0).max(100),
  samplesObserved: z.number().int().nonnegative().default(0),
  recordedAt: IsoTimestampSchema,
  note: z.string().default(''),
});
export type RunCheckpoint = z.infer<typeof RunCheckpointSchema>;

export const ExecutionRunRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  runId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  engine: LoadEngineSchema,
  engineVersion: z.string().min(1).optional(),
  executionMode: ExecutionModeSchema,
  isDeterministicTestAdapter: z.boolean().default(false),
  scriptPath: z.string().min(1),
  scriptSha256: z.string().length(64),
  workloadId: SafeIdentifierSchema.optional(),
  status: ExecutionRunStatusSchema,
  approvedBy: z.string().min(1),
  timeoutMs: z.number().int().positive(),
  plannedTimeoutMs: z.number().int().positive().optional(),
  effectiveTimeoutMs: z.number().int().positive().optional(),
  timeoutSource: TimeoutResolutionSourceSchema.optional(),
  budgetBreakdown: WorkloadBudgetBreakdownSchema.optional(),
  startedAt: IsoTimestampSchema.optional(),
  completedAt: IsoTimestampSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  remoteRunId: z.string().optional(),
  rawResultFile: z.string().optional(),
  resultSummary: ExecutionResultSummarySchema.optional(),
  artifactManifest: z.array(ArtifactIntegrityEntrySchema).default([]),
  telemetry: z
    .object({
      cpuHintPct: z.number().min(0).max(100).optional(),
      memoryMb: z.number().nonnegative().optional(),
      queueWaitMs: z.number().nonnegative().default(0),
      streamedLines: z.number().int().nonnegative().default(0),
    })
    .default({ queueWaitMs: 0, streamedLines: 0 }),
  error: z.string().optional(),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ExecutionRunRecord = z.infer<typeof ExecutionRunRecordSchema>;

export const BlazeMeterConfigSchema = z.object({
  baseUrl: z.string().url().default('https://a.blazemeter.com/api/v4'),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  apiKeyIdRef: SecretReferenceSchema,
  apiKeySecretRef: SecretReferenceSchema,
  pollIntervalMs: z.number().int().positive().default(2000),
  maxRetries: z.number().int().nonnegative().default(3),
});
export type BlazeMeterConfig = z.infer<typeof BlazeMeterConfigSchema>;
