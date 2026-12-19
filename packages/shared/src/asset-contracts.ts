import { z } from 'zod';
import { CURRENT_SCHEMA_VERSION, IsoTimestampSchema, SafeIdentifierSchema } from './contracts.js';

export const AssetLifecycleStateSchema = z.enum([
  'DRAFT',
  'IMPORTED',
  'VALIDATING',
  'VALIDATED',
  'ACTIVE',
  'DEPRECATED',
  'BLOCKED',
]);
export type AssetLifecycleState = z.infer<typeof AssetLifecycleStateSchema>;

export const PerformanceAssetStatusSchema = z.enum([
  // Canonical P14 7-state lifecycle
  'DRAFT',
  'IMPORTED',
  'VALIDATING',
  'VALIDATED',
  'ACTIVE',
  'DEPRECATED',
  'BLOCKED',
  // Legacy lowercase statuses (backward compatible)
  'draft',
  'imported',
  'validating',
  'validated',
  'released',
  'active',
  'deprecated',
  'blocked',
]);
export type PerformanceAssetStatus = z.infer<typeof PerformanceAssetStatusSchema>;

export const ALLOWED_ASSET_LIFECYCLE_TRANSITIONS: Readonly<
  Record<AssetLifecycleState, readonly AssetLifecycleState[]>
> = {
  DRAFT: ['VALIDATING', 'VALIDATED', 'ACTIVE', 'DEPRECATED', 'BLOCKED'],
  IMPORTED: ['VALIDATING', 'BLOCKED', 'DEPRECATED'],
  VALIDATING: ['VALIDATED', 'BLOCKED', 'DRAFT', 'IMPORTED'],
  VALIDATED: ['ACTIVE', 'DEPRECATED', 'BLOCKED', 'VALIDATING'],
  ACTIVE: ['DEPRECATED', 'BLOCKED'],
  DEPRECATED: ['ACTIVE', 'BLOCKED'],
  BLOCKED: ['VALIDATING', 'DEPRECATED'],
};

const ASSET_STATUS_NORMALIZATION_MAP: Readonly<Record<string, AssetLifecycleState>> = {
  draft: 'DRAFT',
  imported: 'IMPORTED',
  validating: 'VALIDATING',
  validated: 'VALIDATED',
  released: 'ACTIVE',
  active: 'ACTIVE',
  deprecated: 'DEPRECATED',
  blocked: 'BLOCKED',
};

/**
 * Normalizes any canonical P14 lifecycle state or legacy lowercase asset status
 * into the canonical 7-state uppercase AssetLifecycleState.
 */
export function normalizeAssetStatus(status: PerformanceAssetStatus | string): AssetLifecycleState {
  const normalized = ASSET_STATUS_NORMALIZATION_MAP[status.trim().toLowerCase()];
  if (!normalized) {
    throw new Error(`Unknown performance asset lifecycle status: "${status}"`);
  }
  return normalized;
}

/**
 * Checks whether transitioning an asset from one lifecycle status to another is allowed.
 */
export function canTransitionAssetLifecycle(
  from: PerformanceAssetStatus,
  to: PerformanceAssetStatus,
): boolean {
  const canonicalFrom = normalizeAssetStatus(from);
  const canonicalTo = normalizeAssetStatus(to);
  if (canonicalFrom === canonicalTo) {
    return true;
  }
  return ALLOWED_ASSET_LIFECYCLE_TRANSITIONS[canonicalFrom].includes(canonicalTo);
}

export const AssetRiskLevelSchema = z.enum(['low', 'medium', 'high', 'critical']);
export type AssetRiskLevel = z.infer<typeof AssetRiskLevelSchema>;

export const AssetOriginSchema = z.enum(['ape-generated', 'user-imported']);
export type AssetOrigin = z.infer<typeof AssetOriginSchema>;

export const AssetEngineTypeSchema = z.enum(['jmeter', 'k6']);
export type AssetEngineType = z.infer<typeof AssetEngineTypeSchema>;

export const WorkloadProfileNameSchema = z.enum([
  'smoke',
  'load',
  'stress',
  'spike',
  'endurance',
  'custom',
]);
export type WorkloadProfileName = z.infer<typeof WorkloadProfileNameSchema>;

export const SemverStringSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, 'Must be valid semver');

export const Sha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/i, 'Must be a 64-character SHA-256 hex digest');

export const AssetWorkloadStageSchema = z.object({
  duration: z.string().min(1),
  target: z.number().int().min(0),
});
export type AssetWorkloadStage = z.infer<typeof AssetWorkloadStageSchema>;

export const AssetWorkloadProfileSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  name: WorkloadProfileNameSchema,
  description: z.string().min(1),
  vus: z.number().int().positive(),
  rampUpSeconds: z.number().int().min(0).default(1),
  durationSeconds: z.number().int().min(0).default(0),
  iterations: z.number().int().positive().optional(),
  thinkTimeMs: z.number().int().min(0).default(100),
  thinkTimeJitterMs: z.number().int().min(0).default(25),
  stages: z.array(AssetWorkloadStageSchema).optional(),
  targetRps: z.number().positive().optional(),
  requiresApproval: z.boolean(),
  runtimeProperties: z.record(z.string(), z.string()).default({}),
  envOverrides: z.record(z.string(), z.string()).default({}),
});
export type AssetWorkloadProfile = z.infer<typeof AssetWorkloadProfileSchema>;

export const AssetProvenanceSchema = z.object({
  createdAt: IsoTimestampSchema,
  createdBy: z.string().min(1),
  source: z.enum(['record_and_play', 'imported', 'compiled']),
  origin: AssetOriginSchema.optional(),
  recordingId: z.string().min(1).optional(),
  journeyId: z.string().min(1).optional(),
  correlationPlanId: z.string().min(1).optional(),
  testDataPlanId: z.string().min(1).optional(),
  importedFromFileName: z.string().min(1).optional(),
  importApprovedBy: z.string().min(1).optional(),
  importApprovedAt: IsoTimestampSchema.optional(),
  trusted: z.boolean(),
});
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

export const AssetScriptEntrySchema = z.object({
  engine: AssetEngineTypeSchema,
  relativePath: z.string().min(1),
  sha256: Sha256HexSchema,
  inspected: z.boolean(),
  validated: z.boolean(),
});
export type AssetScriptEntry = z.infer<typeof AssetScriptEntrySchema>;

export const AssetDependencyKindSchema = z.enum([
  'journey_ir',
  'correlation_rules',
  'profile',
  'data_template',
  'validation',
  'readme',
]);
export type AssetDependencyKind = z.infer<typeof AssetDependencyKindSchema>;

export const AssetDependencyEntrySchema = z.object({
  kind: AssetDependencyKindSchema,
  relativePath: z.string().min(1),
  sha256: Sha256HexSchema,
  required: z.boolean(),
});
export type AssetDependencyEntry = z.infer<typeof AssetDependencyEntrySchema>;

export const AssetEnvironmentTargetSchema = z.object({
  baseUrl: z.string().url(),
  authVaultRef: z.string().min(1).optional(),
  allowedDomains: z.array(z.string().min(1)).optional(),
});
export type AssetEnvironmentTarget = z.infer<typeof AssetEnvironmentTargetSchema>;

export const AssetTargetConfigSchema = z.object({
  defaultEnvironment: z.string().min(1),
  baseUrlTemplate: z.string().min(1).optional(),
  environments: z.record(z.string(), AssetEnvironmentTargetSchema),
});
export type AssetTargetConfig = z.infer<typeof AssetTargetConfigSchema>;

export const AssetValidationStateSchema = z.object({
  status: z.enum(['unvalidated', 'passed', 'failed']),
  replayVerified: z.boolean(),
  replayRunId: z.string().min(1).optional(),
  replayVerifiedAt: IsoTimestampSchema.optional(),
  maxReplayAgeHours: z.number().positive().default(168),
  scriptInspectionPassed: z.boolean(),
  inspectedAt: IsoTimestampSchema.optional(),
  issues: z.array(z.string()).default([]),
});
export type AssetValidationState = z.infer<typeof AssetValidationStateSchema>;

export const AssetAuthenticationProfileSchema = z.union([
  z.string().min(1),
  z.object({
    profileName: z.string().min(1),
    method: z.string().min(1).optional(),
    vaultRef: z.string().min(1).optional(),
    required: z.boolean().default(false),
  }),
]);
export type AssetAuthenticationProfile = z.infer<typeof AssetAuthenticationProfileSchema>;

export const AssetReplayValidationSchema = z.object({
  status: z.enum(['unvalidated', 'passed', 'failed', 'stale']),
  replayRunId: z.string().min(1).optional(),
  validatedAt: IsoTimestampSchema.optional(),
  evidencePath: z.string().min(1).optional(),
  freshnessSeconds: z.number().int().nonnegative().optional(),
  maxFreshnessSeconds: z.number().int().positive().optional(),
  passedChecks: z.number().int().nonnegative().optional(),
  totalChecks: z.number().int().nonnegative().optional(),
  notes: z.array(z.string()).default([]),
});
export type AssetReplayValidation = z.infer<typeof AssetReplayValidationSchema>;

export const DiscoveredScriptDependencySchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['csv', 'include', 'import', 'open', 'other']),
  safe: z.boolean(),
  reason: z.string().min(1).optional(),
});
export type DiscoveredScriptDependency = z.infer<typeof DiscoveredScriptDependencySchema>;

export const AssetImportMetadataSchema = z.object({
  importedFromFileName: z.string().min(1).optional(),
  importedAt: IsoTimestampSchema.optional(),
  importApproved: z.boolean().default(false),
  importApprovedBy: z.string().min(1).optional(),
  importApprovedAt: IsoTimestampSchema.optional(),
  importApprovalReason: z.string().min(1).optional(),
  riskLevel: AssetRiskLevelSchema.default('medium'),
  detectedPlugins: z.array(z.string()).default([]),
  discoveredTargetUrls: z.array(z.string()).default([]),
  discoveredDependencies: z.array(DiscoveredScriptDependencySchema).default([]),
});
export type AssetImportMetadata = z.infer<typeof AssetImportMetadataSchema>;

export const AssetManifestBodySchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  assetId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  version: SemverStringSchema,
  status: PerformanceAssetStatusSchema,
  lifecycleState: AssetLifecycleStateSchema.optional(),
  immutable: z.boolean(),
  tags: z.array(z.string().min(1)).default([]),
  origin: AssetOriginSchema.optional(),
  provenance: AssetProvenanceSchema,
  compilerVersion: z.string().min(1),
  journeyId: z.string().min(1).optional(),
  journeyIrVersion: z.string().min(1),
  journeyIRVersion: z.string().min(1).optional(),
  engines: z.array(AssetEngineTypeSchema).min(1),
  supportedEngines: z.array(AssetEngineTypeSchema).min(1).optional(),
  engineVersions: z.record(z.string(), z.string().min(1)).optional(),
  authenticationProfile: AssetAuthenticationProfileSchema.optional(),
  replayValidation: AssetReplayValidationSchema.optional(),
  requiresApproval: z.boolean().optional(),
  riskLevel: AssetRiskLevelSchema.optional(),
  importMetadata: AssetImportMetadataSchema.optional(),
  scripts: z.array(AssetScriptEntrySchema).min(1),
  dependencies: z.array(AssetDependencyEntrySchema).default([]),
  target: AssetTargetConfigSchema,
  validation: AssetValidationStateSchema,
  deprecationReason: z.string().min(1).optional(),
  deprecatedAt: IsoTimestampSchema.optional(),
});
export type AssetManifestBody = z.infer<typeof AssetManifestBodySchema>;

export const AssetManifestSchema = AssetManifestBodySchema.extend({
  manifestChecksum: Sha256HexSchema,
});
export type AssetManifest = z.infer<typeof AssetManifestSchema>;

export const AssetRegistryEntrySchema = z.object({
  assetId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  activeVersion: SemverStringSchema,
  latestVersion: SemverStringSchema,
  versions: z.array(SemverStringSchema).min(1),
  status: PerformanceAssetStatusSchema,
  engines: z.array(AssetEngineTypeSchema).min(1),
  tags: z.array(z.string().min(1)).default([]),
  assetRootRelativePath: z.string().min(1),
  manifestChecksum: Sha256HexSchema,
  updatedAt: IsoTimestampSchema,
});
export type AssetRegistryEntry = z.infer<typeof AssetRegistryEntrySchema>;

export const AssetRegistryIndexSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  updatedAt: IsoTimestampSchema,
  entries: z.record(z.string(), AssetRegistryEntrySchema),
});
export type AssetRegistryIndex = z.infer<typeof AssetRegistryIndexSchema>;

export const ScriptInspectionIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['error', 'warning']),
  message: z.string().min(1),
});
export type ScriptInspectionIssue = z.infer<typeof ScriptInspectionIssueSchema>;

export const ScriptInspectionReportSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  engine: AssetEngineTypeSchema,
  passed: z.boolean(),
  inspectedAt: IsoTimestampSchema,
  sha256: Sha256HexSchema,
  issues: z.array(ScriptInspectionIssueSchema),
  syntaxValid: z.boolean().default(true),
  syntaxErrors: z.array(z.string()).default([]),
  discoveredDependencies: z.array(DiscoveredScriptDependencySchema).default([]),
  detectedPlugins: z.array(z.string()).default([]),
  discoveredTargetUrls: z.array(z.string()).default([]),
  unsafePathReferences: z.array(z.string()).default([]),
  riskLevel: AssetRiskLevelSchema.default('low'),
  riskReasons: z.array(z.string()).default([]),
  requiresImportApproval: z.boolean().default(false),
});
export type ScriptInspectionReport = z.infer<typeof ScriptInspectionReportSchema>;

export const AssetIntegrityCheckSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().min(1),
});
export type AssetIntegrityCheck = z.infer<typeof AssetIntegrityCheckSchema>;

export const AssetIntegrityReportSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  assetId: SafeIdentifierSchema,
  version: SemverStringSchema,
  valid: z.boolean(),
  checkedAt: IsoTimestampSchema,
  manifestChecksumValid: z.boolean(),
  checks: z.array(AssetIntegrityCheckSchema),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type AssetIntegrityReport = z.infer<typeof AssetIntegrityReportSchema>;

export const AssetRunApprovalReferenceSchema = z.object({
  approved: z.boolean(),
  approvedBy: z.string().min(1).optional(),
  approvedAt: IsoTimestampSchema.optional(),
  reason: z.string().min(1).optional(),
  auditEntryId: z.string().min(1).optional(),
});
export type AssetRunApprovalReference = z.infer<typeof AssetRunApprovalReferenceSchema>;

export const AssetRunStatusSchema = z.enum([
  'planned',
  'awaiting_approval',
  'running',
  'completed',
  'failed',
  'blocked',
  'cancelled',
  'rejected',
]);
export type AssetRunStatus = z.infer<typeof AssetRunStatusSchema>;

export const AssetRunArtifactsSchema = z.object({
  resultsPath: z.string().min(1),
  engineLogPath: z.string().min(1),
  reportJsonPath: z.string().min(1),
  reportMarkdownPath: z.string().min(1),
  executionJsonPath: z.string().min(1),
  checksumsJsonPath: z.string().min(1).optional(),
});
export type AssetRunArtifacts = z.infer<typeof AssetRunArtifactsSchema>;

export const AssetRunMetricsSummarySchema = z.object({
  samples: z.number().int().min(0),
  failedSamples: z.number().int().min(0),
  errorRate: z.number().min(0),
  minMs: z.number().min(0),
  avgMs: z.number().min(0),
  p50Ms: z.number().min(0),
  p90Ms: z.number().min(0),
  p95Ms: z.number().min(0),
  p99Ms: z.number().min(0),
  maxMs: z.number().min(0),
  rps: z.number().min(0),
  durationSeconds: z.number().min(0),
});
export type AssetRunMetricsSummary = z.infer<typeof AssetRunMetricsSummarySchema>;

export const AssetRunBaselineComparisonSchema = z.object({
  status: z.enum(['no_baseline', 'improved', 'stable', 'regressed']),
  baselineRunId: z.string().min(1).optional(),
  deltas: z
    .object({
      p95DeltaPct: z.number(),
      p99DeltaPct: z.number(),
      errorRateDeltaPct: z.number(),
      rpsDeltaPct: z.number(),
    })
    .optional(),
  regressionFlags: z.array(z.string()).default([]),
});
export type AssetRunBaselineComparison = z.infer<typeof AssetRunBaselineComparisonSchema>;

export const AssetExecutionIndependenceSchema = z.object({
  browserSessionUsed: z.literal(false),
  recordingActive: z.literal(false),
  egoLiteInvoked: z.literal(false),
  journeyReconstructed: z.literal(false),
  aiProviderRequired: z.literal(false),
});
export type AssetExecutionIndependence = z.infer<typeof AssetExecutionIndependenceSchema>;

export const AssetRunRecordSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  runId: SafeIdentifierSchema,
  assetId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  assetVersion: SemverStringSchema,
  manifestChecksum: Sha256HexSchema,
  scriptChecksum: Sha256HexSchema.optional(),
  engine: AssetEngineTypeSchema,
  engineVersion: z.string().min(1),
  profile: AssetWorkloadProfileSchema,
  environment: z.string().min(1),
  targetUrl: z.string().min(1),
  sanitizedExecutionConfig: z.record(z.string(), z.unknown()),
  approvalReference: AssetRunApprovalReferenceSchema,
  approvalRequestId: SafeIdentifierSchema.optional(),
  status: AssetRunStatusSchema,
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.optional(),
  cancelledAt: IsoTimestampSchema.optional(),
  cancelledBy: z.string().min(1).optional(),
  cancellationReason: z.string().min(1).optional(),
  resumedAt: IsoTimestampSchema.optional(),
  resumedBy: z.string().min(1).optional(),
  durationMs: z.number().int().min(0),
  artifacts: AssetRunArtifactsSchema,
  artifactChecksumsPath: z.string().min(1).optional(),
  artifactChecksums: z.record(z.string(), Sha256HexSchema),
  metricsSummary: AssetRunMetricsSummarySchema.optional(),
  baselineRunId: SafeIdentifierSchema.optional(),
  baselineComparison: AssetRunBaselineComparisonSchema.optional(),
  executionIndependence: AssetExecutionIndependenceSchema,
  errorMessage: z.string().min(1).optional(),
});
export type AssetRunRecord = z.infer<typeof AssetRunRecordSchema>;

/**
 * Resumable checkpoint persisted for approval-gated asset executions.
 * Stores only sanitized configuration and references — NEVER raw secret values.
 */
export const AssetRunCheckpointSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  checkpointId: SafeIdentifierSchema,
  runId: SafeIdentifierSchema,
  approvalRequestId: SafeIdentifierSchema.optional(),
  assetId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  assetVersion: SemverStringSchema,
  manifestChecksum: Sha256HexSchema,
  engine: AssetEngineTypeSchema,
  profile: AssetWorkloadProfileSchema,
  environment: z.string().min(1),
  targetUrl: z.string().min(1),
  sanitizedRuntimeProperties: z.record(z.string(), z.string()).default({}),
  sanitizedEnvOverrides: z.record(z.string(), z.string()).default({}),
  status: z.enum(['awaiting_approval', 'resumed', 'cancelled', 'expired']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema.optional(),
  resumedAt: IsoTimestampSchema.optional(),
  resumedBy: z.string().min(1).optional(),
  cancelledAt: IsoTimestampSchema.optional(),
  cancelledBy: z.string().min(1).optional(),
  cancellationReason: z.string().min(1).optional(),
});
export type AssetRunCheckpoint = z.infer<typeof AssetRunCheckpointSchema>;

export const AssetVersionDiffEntrySchema = z.object({
  field: z.string().min(1),
  changeType: z.enum(['added', 'removed', 'modified']),
  fromValue: z.unknown().optional(),
  toValue: z.unknown().optional(),
  detail: z.string().min(1).optional(),
});
export type AssetVersionDiffEntry = z.infer<typeof AssetVersionDiffEntrySchema>;

export const AssetVersionComparisonSchema = z.object({
  schemaVersion: z.string().min(1).default(CURRENT_SCHEMA_VERSION),
  assetId: SafeIdentifierSchema,
  fromVersion: SemverStringSchema,
  toVersion: SemverStringSchema,
  comparedAt: IsoTimestampSchema,
  manifestChecksumChanged: z.boolean(),
  statusChanged: z.boolean(),
  fromStatus: PerformanceAssetStatusSchema,
  toStatus: PerformanceAssetStatusSchema,
  enginesAdded: z.array(AssetEngineTypeSchema).default([]),
  enginesRemoved: z.array(AssetEngineTypeSchema).default([]),
  scriptsChanged: z.array(z.string()).default([]),
  profilesChanged: z.array(z.string()).default([]),
  dependenciesChanged: z.array(z.string()).default([]),
  differences: z.array(AssetVersionDiffEntrySchema).default([]),
  summary: z.string().min(1),
});
export type AssetVersionComparison = z.infer<typeof AssetVersionComparisonSchema>;
