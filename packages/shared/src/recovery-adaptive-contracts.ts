import { z } from 'zod';
import { CURRENT_SCHEMA_VERSION, IsoTimestampSchema, SafeIdentifierSchema } from './contracts.js';

export const RetryPolicyConfigSchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(3),
  initialDelayMs: z.number().int().min(10).max(60000).default(250),
  backoffMultiplier: z.number().min(1).max(5).default(2),
  maxDelayMs: z.number().int().min(50).max(300000).default(15000),
  retryableErrorCodes: z
    .array(z.string().min(1))
    .default(['TRANSIENT_FAILURE', 'EXECUTION_TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMITED']),
});
export type RetryPolicyConfig = z.infer<typeof RetryPolicyConfigSchema>;

export const IdempotentActionRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  idempotencyKey: SafeIdentifierSchema,
  actionType: z.string().min(1).max(120),
  applicationId: SafeIdentifierSchema.optional(),
  status: z.enum(['in_progress', 'completed', 'failed']),
  resultSummary: z.string().max(1000).optional(),
  resultHash: z.string().length(64).optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type IdempotentActionRecord = z.infer<typeof IdempotentActionRecordSchema>;

export const CheckpointValidationIssueSchema = z.object({
  scope: z.enum(['orchestration_checkpoint', 'task_state', 'execution_run']),
  entityId: z.string().min(1).max(200),
  severity: z.enum(['warning', 'error']),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(600),
  recoverable: z.boolean(),
});
export type CheckpointValidationIssue = z.infer<typeof CheckpointValidationIssueSchema>;

export const CheckpointValidationReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  validatedAt: IsoTimestampSchema,
  checkedOrchestrationCheckpoints: z.number().int().nonnegative(),
  checkedTaskRecords: z.number().int().nonnegative(),
  checkedExecutionRuns: z.number().int().nonnegative(),
  interruptedTaskIds: z.array(z.string()).default([]),
  interruptedRunIds: z.array(z.string()).default([]),
  issues: z.array(CheckpointValidationIssueSchema).default([]),
  resumeSafe: z.boolean(),
});
export type CheckpointValidationReport = z.infer<typeof CheckpointValidationReportSchema>;

/**
 * Adaptive workload recommendation produced from performance evidence.
 * Any increase in VUs, RPS, duration, or production-impacting setting MUST require explicit
 * human authorization (`approvedBy`) before it can be applied.
 */
export const AdaptiveWorkloadRecommendationSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  recommendationId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  sourceReportId: SafeIdentifierSchema,
  currentMaxVus: z.number().int().min(1),
  proposedMaxVus: z.number().int().min(1),
  currentTargetRps: z.number().positive(),
  proposedTargetRps: z.number().positive(),
  currentDurationSeconds: z.number().int().min(1),
  proposedDurationSeconds: z.number().int().min(1),
  increasesLoad: z.boolean(),
  affectsProductionSettings: z.boolean(),
  status: z.enum([
    'safe_read_only_advice',
    'requires_explicit_approval',
    'approved',
    'rejected_by_policy',
  ]),
  approvedBy: z.string().min(1).max(160).optional(),
  rationale: z.string().min(1).max(1000),
  evidenceRefs: z.array(z.string().min(1)).default([]),
  createdAt: IsoTimestampSchema,
});
export type AdaptiveWorkloadRecommendation = z.infer<typeof AdaptiveWorkloadRecommendationSchema>;

export const RegressionPatternEntrySchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  patternId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  knowledgeVersion: z.number().int().min(1).default(1),
  fingerprint: z.string().length(64),
  endpoint: z.string().min(1).max(200),
  bottleneckType: z.string().min(1).max(120),
  occurrences: z.number().int().min(1).default(1),
  avgP95DeltaPct: z.number(),
  firstSeenAt: IsoTimestampSchema,
  lastSeenAt: IsoTimestampSchema,
  mitigationNotes: z.array(z.string().min(1)).default([]),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type RegressionPatternEntry = z.infer<typeof RegressionPatternEntrySchema>;

export const MemoryMaintenanceReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  executedAt: IsoTimestampSchema,
  scannedRecords: z.number().int().nonnegative(),
  validRecords: z.number().int().nonnegative(),
  corruptedRecordIds: z.array(z.string()).default([]),
  duplicateGroupsFound: z.number().int().nonnegative(),
  compactedRecordIds: z.array(z.string()).default([]),
  knowledgeVersionsChecked: z.number().int().nonnegative(),
});
export type MemoryMaintenanceReport = z.infer<typeof MemoryMaintenanceReportSchema>;
