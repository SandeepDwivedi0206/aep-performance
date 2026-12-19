import { z } from 'zod';
import {
  ApplicationAuthProfileConfigSchema,
  CURRENT_SCHEMA_VERSION,
  ExplorationBoundarySchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
  type ApplicationAuthProfileConfig,
  type ExplorationBoundary,
} from './contracts.js';
import {
  ApiEndpointRiskSchema,
  ApiVerificationStatusSchema,
  HttpMethodSchema,
  SecretReferenceSchema,
  type ApiEndpointRisk,
  type ApiVerificationStatus,
} from './discovery-contracts.js';
import {
  PerformanceTestTypeSchema,
  WorkloadSafetyBoundsSchema,
  type PerformanceTestType,
  type WorkloadSafetyBounds,
} from './workload-script-contracts.js';

export {
  ApplicationAuthProfileConfigSchema,
  ExplorationBoundarySchema,
  ApiEndpointRiskSchema,
  ApiVerificationStatusSchema,
  PerformanceTestTypeSchema,
  WorkloadSafetyBoundsSchema,
  type ApplicationAuthProfileConfig,
  type ExplorationBoundary,
  type ApiEndpointRisk,
  type ApiVerificationStatus,
  type PerformanceTestType,
  type WorkloadSafetyBounds,
};

/**
 * Persisted credential profile metadata under `.ape/state/credential-profiles/<profileName>.json`.
 * Stores ONLY secret references & metadata — NEVER raw secret values.
 */
export const CredentialProfileRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  profileName: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema.optional(),
  description: z.string().optional(),
  authMethod: ApplicationAuthProfileConfigSchema.shape.method.default('none'),
  secretRefs: z.record(z.string().min(1), SecretReferenceSchema).default({}),
  updatedAt: IsoTimestampSchema,
  rotatedAt: IsoTimestampSchema.optional(),
});
export type CredentialProfileRecord = z.infer<typeof CredentialProfileRecordSchema>;

export const CredentialRefCheckItemSchema = z.object({
  key: z.string().min(1),
  refKey: z.string().min(1),
  source: z.enum(['env', 'local_vault_ref']),
  available: z.boolean(),
  maskedPreview: z.string().optional(),
});
export type CredentialRefCheckItem = z.infer<typeof CredentialRefCheckItemSchema>;

export const CredentialAvailabilityResultSchema = z.object({
  profileName: SafeIdentifierSchema,
  available: z.boolean(),
  checkedRefs: z.array(CredentialRefCheckItemSchema).default([]),
  missingKeys: z.array(z.string().min(1)).default([]),
});
export type CredentialAvailabilityResult = z.infer<typeof CredentialAvailabilityResultSchema>;

export const SlashCommandModeSchema = z.enum(['interactive', 'non_interactive', 'cursor']);
export type SlashCommandMode = z.infer<typeof SlashCommandModeSchema>;

export const SlashCommandDefinitionSchema = z.object({
  version: z.string().min(1).default('1.0.0'),
  name: z.string().regex(/^\/[a-z][a-z0-9-]*$/, 'Slash command name must start with "/"'),
  aliases: z.array(z.string().min(1)).default([]),
  description: z.string().min(1),
  usage: z.string().min(1),
  argumentSchemaDescription: z.string().min(1),
  requiredContext: z
    .array(z.enum(['workspace', 'application', 'credentials', 'none']))
    .default(['workspace']),
  capabilityMapping: z.array(z.string().min(1)).default([]),
  policyRequirements: z.array(z.string().min(1)).default([]),
  approvalRequirements: z.enum(['none', 'conditional', 'always']).default('none'),
  expectedOutput: z.string().min(1),
  timeoutMs: z.number().int().positive().default(60000),
  supportedModes: z.array(SlashCommandModeSchema).min(1),
});
export type SlashCommandDefinition = z.infer<typeof SlashCommandDefinitionSchema>;

export const ParsedIntentSchema = z.object({
  kind: z.enum(['slash_command', 'natural_language']),
  rawInput: z.string().min(1),
  resolvedCommand: z.string().min(1),
  args: z.array(z.string()).default([]),
  flags: z.record(z.string(), z.union([z.string(), z.boolean()])).default({}),
  objective: z.string().min(1),
  confidence: z.number().min(0).max(1),
  inferredCapabilities: z.array(z.string().min(1)).default([]),
});
export type ParsedIntent = z.infer<typeof ParsedIntentSchema>;

export const RuntimeSessionHistoryEntrySchema = z.object({
  timestamp: IsoTimestampSchema,
  input: z.string().min(1),
  resolvedCommand: z.string().min(1),
  status: z.enum(['completed', 'failed', 'cancelled', 'paused_for_approval', 'blocked']),
  orchestrationId: SafeIdentifierSchema.optional(),
  summary: z.string().min(1),
});
export type RuntimeSessionHistoryEntry = z.infer<typeof RuntimeSessionHistoryEntrySchema>;

export const RuntimeSessionStateSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  sessionId: SafeIdentifierSchema,
  workspaceRoot: z.string().min(1),
  activeApplicationId: SafeIdentifierSchema.optional(),
  activeCredentialProfile: SafeIdentifierSchema.optional(),
  activeOrchestrationId: SafeIdentifierSchema.optional(),
  environment: z.string().min(1).default('local'),
  history: z.array(RuntimeSessionHistoryEntrySchema).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type RuntimeSessionState = z.infer<typeof RuntimeSessionStateSchema>;

export const RuntimeEventTypeSchema = z.enum([
  'session_started',
  'command_parsed',
  'plan_presented',
  'orchestration_started',
  'task_started',
  'task_progress',
  'task_completed',
  'task_failed',
  'approval_requested',
  'approval_resolved',
  'orchestration_completed',
  'orchestration_cancelled',
  'orchestration_failed',
  'asset_registered',
  'asset_imported',
  'asset_validated',
  'asset_status_changed',
  'asset_deprecated',
  'asset_approval_required',
  'asset_execution_started',
  'asset_execution_progress',
  'asset_execution_completed',
  'asset_execution_failed',
  'asset_execution_cancelled',
  'asset_execution_resumed',
  'warning',
  'error',
]);
export type RuntimeEventType = z.infer<typeof RuntimeEventTypeSchema>;

export const RuntimeEventSchema = z.object({
  eventId: SafeIdentifierSchema,
  timestamp: IsoTimestampSchema,
  type: RuntimeEventTypeSchema,
  sessionId: SafeIdentifierSchema.optional(),
  orchestrationId: SafeIdentifierSchema.optional(),
  taskId: SafeIdentifierSchema.optional(),
  agentId: SafeIdentifierSchema.optional(),
  message: z.string().min(1),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

export const ApprovalPromptRequestSchema = z.object({
  requestId: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema.optional(),
  taskId: SafeIdentifierSchema.optional(),
  action: z.string().min(1),
  summary: z.string().min(1),
  riskLevel: z.enum(['low', 'medium', 'high', 'critical']),
  details: z.record(z.string(), z.unknown()).default({}),
  targetUrl: z.string().url().optional(),
});
export type ApprovalPromptRequest = z.infer<typeof ApprovalPromptRequestSchema>;

export const ApprovalPromptDecisionSchema = z.object({
  requestId: SafeIdentifierSchema,
  approved: z.boolean(),
  approvedBy: z.string().min(1).optional(),
  reason: z.string().optional(),
  decidedAt: IsoTimestampSchema,
});
export type ApprovalPromptDecision = z.infer<typeof ApprovalPromptDecisionSchema>;

export const ApiVerificationCategorySchema = z.enum([
  'authentication',
  'reachability',
  'http_status',
  'response_schema',
  'required_parameters',
  'dependency',
  'error_handling',
  'read_only_functional',
]);
export type ApiVerificationCategory = z.infer<typeof ApiVerificationCategorySchema>;

export const ApiVerificationCheckResultSchema = z.object({
  category: ApiVerificationCategorySchema,
  status: z.enum(['passed', 'failed', 'skipped', 'blocked']),
  httpStatus: z.number().int().min(100).max(599).optional(),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().min(1),
  evidenceRef: z.string().min(1).optional(),
});
export type ApiVerificationCheckResult = z.infer<typeof ApiVerificationCheckResultSchema>;

export const ApiEndpointVerificationResultSchema = z.object({
  endpointId: SafeIdentifierSchema,
  method: HttpMethodSchema,
  normalizedPath: z.string().min(1),
  url: z.string().min(1),
  riskClass: ApiEndpointRiskSchema,
  verificationStatus: ApiVerificationStatusSchema,
  requiresApproval: z.boolean().default(false),
  approvedBy: z.string().min(1).optional(),
  checks: z.array(ApiVerificationCheckResultSchema).default([]),
  authRequired: z.boolean().default(false),
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string().min(1)).default([]),
  verifiedAt: IsoTimestampSchema,
});
export type ApiEndpointVerificationResult = z.infer<typeof ApiEndpointVerificationResultSchema>;

export const ApiVerificationReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  targetBaseUrl: z.string().url(),
  readOnlyMode: z.boolean().default(true),
  summary: z.object({
    totalEndpoints: z.number().int().nonnegative(),
    discovered: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    requiresReview: z.number().int().nonnegative(),
  }),
  results: z.array(ApiEndpointVerificationResultSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type ApiVerificationReport = z.infer<typeof ApiVerificationReportSchema>;

export const MeasuredFactEntrySchema = z.object({
  claim: z.string().min(1),
  metric: z.string().min(1).optional(),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type MeasuredFactEntry = z.infer<typeof MeasuredFactEntrySchema>;

export const StatisticalInferenceEntrySchema = z.object({
  claim: z.string().min(1),
  basis: z.string().min(1),
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type StatisticalInferenceEntry = z.infer<typeof StatisticalInferenceEntrySchema>;

export const RcaHypothesisEntrySchema = z.object({
  hypothesis: z.string().min(1),
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string().min(1)).default([]),
  falsificationCriteria: z.string().min(1).optional(),
});
export type RcaHypothesisEntry = z.infer<typeof RcaHypothesisEntrySchema>;

export const ConsolidatedRecommendationEntrySchema = z.object({
  priority: z.enum(['p0', 'p1', 'p2', 'p3', 'low', 'medium', 'high', 'critical']),
  title: z.string().min(1),
  action: z.string().min(1),
  rationale: z.string().min(1),
  evidenceRefs: z.array(z.string().min(1)).default([]),
});
export type ConsolidatedRecommendationEntry = z.infer<typeof ConsolidatedRecommendationEntrySchema>;

export const ConsolidatedPerformanceReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema.optional(),
  generatedAt: IsoTimestampSchema,
  applicationOverview: z.record(z.string(), z.unknown()).default({}),
  recordingSummary: z.record(z.string(), z.unknown()).optional(),
  explorationCoverage: z.record(z.string(), z.unknown()).default({}),
  apiInventorySummary: z.record(z.string(), z.unknown()).default({}),
  apiVerificationSummary: z.record(z.string(), z.unknown()).default({}),
  authenticationSummary: z.record(z.string(), z.unknown()).default({}),
  journeyCoverage: z.record(z.string(), z.unknown()).default({}),
  correlationCoverage: z.record(z.string(), z.unknown()).default({}),
  testDataCoverage: z.record(z.string(), z.unknown()).optional(),
  workloadConfiguration: z.record(z.string(), z.unknown()).default({}),
  generatedScriptDetails: z.record(z.string(), z.unknown()).default({}),
  oneUserReplaySummary: z.record(z.string(), z.unknown()).optional(),
  executionSummary: z.record(z.string(), z.unknown()).default({}),
  provenanceBreakdown: z
    .object({
      recordedFacts: z.array(z.string()).default([]),
      aiInferences: z.array(z.string()).default([]),
      deterministicValidations: z.array(z.string()).default([]),
      actualExecutionEvidence: z.array(z.string()).default([]),
    })
    .optional(),
  hostEnvironment: z.record(z.string(), z.unknown()).optional(),
  artifactChecksums: z
    .array(
      z.object({
        name: z.string().min(1),
        filePath: z.string().min(1),
        sha256: z.string().length(64),
        bytes: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  regressionSummary: z.record(z.string(), z.unknown()).optional(),
  measuredFacts: z.array(MeasuredFactEntrySchema).default([]),
  statisticalInferences: z.array(StatisticalInferenceEntrySchema).default([]),
  rcaHypotheses: z.array(RcaHypothesisEntrySchema).default([]),
  recommendations: z.array(ConsolidatedRecommendationEntrySchema).default([]),
  limitations: z.array(z.string().min(1)).default([]),
  evidenceReferences: z.array(z.string().min(1)).default([]),
});
export type ConsolidatedPerformanceReport = z.infer<typeof ConsolidatedPerformanceReportSchema>;
