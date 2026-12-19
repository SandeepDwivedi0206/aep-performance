import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';
import { HttpMethodSchema } from './discovery-contracts.js';

export const JOURNEY_IR_VERSION = '1.0.0' as const;
export const P13_JOURNEY_IR_VERSION = '2.0.0' as const;

export const ProvenanceKindSchema = z.enum([
  'recorded_fact',
  'ai_inference',
  'deterministic_validation',
  'execution_evidence',
]);
export type ProvenanceKind = z.infer<typeof ProvenanceKindSchema>;

export const SourceTraceabilitySchema = z.object({
  recordingId: SafeIdentifierSchema.optional(),
  browserActionIds: z.array(SafeIdentifierSchema).default([]),
  requestIds: z.array(SafeIdentifierSchema).default([]),
  responseIds: z.array(SafeIdentifierSchema).default([]),
  provenance: ProvenanceKindSchema.default('recorded_fact'),
});
export type SourceTraceability = z.infer<typeof SourceTraceabilitySchema>;

export const JourneyWorkflowStageSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  description: z.string().optional(),
  stepIds: z.array(SafeIdentifierSchema).default([]),
});
export type JourneyWorkflowStage = z.infer<typeof JourneyWorkflowStageSchema>;

export const JourneyBusinessWorkflowSchema = z.object({
  name: z.string().min(1),
  domain: z.string().optional(),
  stages: z.array(JourneyWorkflowStageSchema).default([]),
  entryCriteria: z.array(z.string()).default([]),
  exitCriteria: z.array(z.string()).default([]),
  expectedOutcomes: z.array(z.string()).default([]),
});
export type JourneyBusinessWorkflow = z.infer<typeof JourneyBusinessWorkflowSchema>;

export const JourneyAuthRequirementSchema = z.object({
  required: z.boolean().default(false),
  mechanism: z.string().default('none'),
  loginStepId: SafeIdentifierSchema.optional(),
  refreshStepId: SafeIdentifierSchema.optional(),
  csrfStepId: SafeIdentifierSchema.optional(),
  credentialRefNames: z.array(SafeIdentifierSchema).default([]),
  perVuIsolation: z.boolean().default(true),
});
export type JourneyAuthRequirement = z.infer<typeof JourneyAuthRequirementSchema>;

export const JourneySessionRequirementSchema = z.object({
  usesCookies: z.boolean().default(false),
  cookieNames: z.array(z.string()).default([]),
  clearCookiesPerIteration: z.boolean().default(true),
  isolationMode: z
    .enum(['per_vu_isolated', 'per_iteration_fresh', 'shared_setup_token'])
    .default('per_vu_isolated'),
});
export type JourneySessionRequirement = z.infer<typeof JourneySessionRequirementSchema>;

export const JourneyTestDataRequirementSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  classification: z.enum([
    'static_config',
    'authentication',
    'business_test_data',
    'runtime_generated',
  ]),
  uniqueness: z
    .enum(['unique_per_vu', 'shared_read_only', 'per_iteration', 'runtime_extracted'])
    .default('shared_read_only'),
  required: z.boolean().default(true),
  sourceHint: z.string().optional(),
  cleanupPolicy: z
    .enum(['unique_per_vu', 'recycle', 'stop_thread', 'cleanup_after_run'])
    .default('recycle'),
  usedInStepIds: z.array(SafeIdentifierSchema).default([]),
});
export type JourneyTestDataRequirement = z.infer<typeof JourneyTestDataRequirementSchema>;

export const JourneyCorrelationCategorySchema = z.enum([
  'session_id',
  'csrf_token',
  'jwt_access_token',
  'refresh_token',
  'customer_id',
  'account_id',
  'transaction_id',
  'claim_id',
  'resource_id',
  'workflow_ref',
  'other',
]);
export type JourneyCorrelationCategory = z.infer<typeof JourneyCorrelationCategorySchema>;

export const JourneyCorrelationCandidateSchema = z.object({
  id: SafeIdentifierSchema,
  variableName: SafeIdentifierSchema,
  category: JourneyCorrelationCategorySchema,
  producerStepId: SafeIdentifierSchema.optional(),
  producerLocation: z.enum(['json_body', 'header', 'cookie', 'html_form', 'regex_body']).optional(),
  producerExpression: z.string().optional(),
  consumerStepIds: z.array(SafeIdentifierSchema).default([]),
  consumerLocation: z.enum(['header', 'cookie', 'path', 'query', 'body', 'form']).optional(),
  extractionMethod: z
    .enum(['jsonpath', 'regex', 'header', 'cookie', 'jmeter_extractor'])
    .optional(),
  replacementTemplate: z.string().optional(),
  scope: z.enum(['vu', 'session', 'transaction', 'request', 'global']).default('vu'),
  validationRule: z.string().optional(),
  confidenceLevel: z.enum(['high', 'medium', 'low']).default('medium'),
  confidenceScore: z.number().min(0).max(1).default(0.75),
  highImpact: z.boolean().default(true),
  approvalState: z
    .enum(['auto_approved', 'pending_approval', 'approved', 'rejected'])
    .default('pending_approval'),
  approvedBy: z.string().optional(),
  provenance: ProvenanceKindSchema.default('ai_inference'),
  sourceRequestIds: z.array(SafeIdentifierSchema).default([]),
  rationale: z.string().default(''),
});
export type JourneyCorrelationCandidate = z.infer<typeof JourneyCorrelationCandidateSchema>;

export const JourneyBrowserActionRefSchema = z.object({
  actionId: SafeIdentifierSchema,
  sequence: z.number().int().positive(),
  actionType: z.string().min(1),
  label: z.string().min(1),
  pageUrl: z.string().min(1),
  triggeredStepIds: z.array(SafeIdentifierSchema).default([]),
});
export type JourneyBrowserActionRef = z.infer<typeof JourneyBrowserActionRefSchema>;

export const JourneyProvenanceSummarySchema = z.object({
  recordedFacts: z.array(z.string()).default([]),
  aiInferences: z.array(z.string()).default([]),
  deterministicValidations: z.array(z.string()).default([]),
});
export type JourneyProvenanceSummary = z.infer<typeof JourneyProvenanceSummarySchema>;

export const DynamicValueCandidateSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  kind: z.enum([
    'auth_token',
    'session_cookie',
    'csrf_token',
    'entity_id',
    'uuid',
    'pagination_cursor',
    'correlation_header',
    'query_parameter',
    'body_field',
  ]),
  location: z.enum(['path', 'query', 'header', 'cookie', 'request_body', 'response_body']),
  producedByStepId: SafeIdentifierSchema.optional(),
  consumedByStepIds: z.array(SafeIdentifierSchema).default([]),
  mandatory: z.boolean().default(true),
  confidence: z.number().min(0).max(1).default(0.8),
  rationale: z.string().default(''),
});
export type DynamicValueCandidate = z.infer<typeof DynamicValueCandidateSchema>;

export const JourneyStepAssertionSchema = z.object({
  kind: z.enum([
    'status_in',
    'content_type_contains',
    'json_field_exists',
    'json_path_equals',
    'body_contains',
    'business_state_equals',
    'max_duration_ms',
  ]),
  path: z.string().optional(),
  expected: z.union([z.string(), z.number(), z.boolean(), z.array(z.number().int())]),
});
export type JourneyStepAssertion = z.infer<typeof JourneyStepAssertionSchema>;

export const JourneyStepSchema = z.object({
  id: SafeIdentifierSchema,
  order: z.number().int().positive(),
  name: z.string().min(1),
  transactionId: SafeIdentifierSchema.optional(),
  method: HttpMethodSchema,
  path: z.string().min(1),
  normalizedPath: z.string().min(1),
  queryParams: z.record(z.string(), z.string()).default({}),
  headers: z.record(z.string(), z.string()).default({}),
  requestBodyTemplate: z.string().optional(),
  contentType: z.string().optional(),
  expectedStatuses: z.array(z.number().int().min(100).max(599)).default([200]),
  requiresAuth: z.boolean().default(false),
  authTokenKind: z.string().min(1).optional(),
  isStateChanging: z.boolean().default(false),
  dependsOnStepIds: z.array(SafeIdentifierSchema).default([]),
  thinkTimeMs: z.number().nonnegative().default(1000),
  assertions: z.array(JourneyStepAssertionSchema).default([]),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  apiCategory: z.enum(['auth', 'query', 'mutation', 'static', 'navigation', 'unknown']).optional(),
  businessActionLabel: z.string().optional(),
  sourceTraceability: SourceTraceabilitySchema.optional(),
});
export type JourneyStep = z.infer<typeof JourneyStepSchema>;

export const BusinessTransactionSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  category: z.enum([
    'authentication',
    'browse_catalog',
    'search',
    'detail_view',
    'cart_checkout',
    'account_management',
    'health_check',
    'general_api',
  ]),
  stepIds: z.array(SafeIdentifierSchema).min(1),
  critical: z.boolean().default(false),
  slaP95Ms: z.number().positive().optional(),
});
export type BusinessTransaction = z.infer<typeof BusinessTransactionSchema>;

export const JourneyApiDependencySchema = z.object({
  fromStepId: SafeIdentifierSchema,
  toStepId: SafeIdentifierSchema,
  reason: z.enum(['auth_prerequisite', 'csrf_prerequisite', 'entity_id_flow', 'sequence_order']),
  fieldOrHeader: z.string().min(1),
});
export type JourneyApiDependency = z.infer<typeof JourneyApiDependencySchema>;

/**
 * Canonical, engine-independent Journey Intermediate Representation (Journey IR).
 * Bridges P2 discovery and P4 correlation / P5 workload & k6/JMeter compilation.
 * Must NEVER contain engine-specific k6/JMeter syntax or raw unredacted secrets.
 */
export const JourneyIRSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  irVersion: z.string().default(JOURNEY_IR_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  authProfileId: SafeIdentifierSchema.optional(),
  name: z.string().min(1),
  description: z.string().default(''),
  clusterKey: z.string().min(1),
  signatureFingerprint: z.string().min(8),
  baseUrl: z.string().url(),
  entryPoint: z.string().min(1),
  steps: z.array(JourneyStepSchema).min(1),
  transactions: z.array(BusinessTransactionSchema).default([]),
  dependencies: z.array(JourneyApiDependencySchema).default([]),
  dynamicValues: z.array(DynamicValueCandidateSchema).default([]),
  observationCount: z.number().int().positive().default(1),
  sources: z
    .array(z.enum(['openapi', 'har', 'browser', 'recording', 'source_code', 'synthesized']))
    .default([]),
  confidence: z.number().min(0).max(1),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  recordingId: SafeIdentifierSchema.optional(),
  workflow: JourneyBusinessWorkflowSchema.optional(),
  browserActions: z.array(JourneyBrowserActionRefSchema).optional(),
  authRequirements: JourneyAuthRequirementSchema.optional(),
  sessionRequirements: JourneySessionRequirementSchema.optional(),
  correlationCandidates: z.array(JourneyCorrelationCandidateSchema).optional(),
  testDataRequirements: z.array(JourneyTestDataRequirementSchema).optional(),
  provenanceSummary: JourneyProvenanceSummarySchema.optional(),
  sourceTraceability: SourceTraceabilitySchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type JourneyIR = z.infer<typeof JourneyIRSchema>;

export const JourneyValidationIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
  stepId: SafeIdentifierSchema.optional(),
});
export type JourneyValidationIssue = z.infer<typeof JourneyValidationIssueSchema>;

export const JourneyValidationReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  journeyId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  valid: z.boolean(),
  errors: z.array(JourneyValidationIssueSchema).default([]),
  warnings: z.array(JourneyValidationIssueSchema).default([]),
  stepCount: z.number().int().nonnegative(),
  transactionCount: z.number().int().nonnegative(),
  dynamicValueCount: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1),
  validatedAt: IsoTimestampSchema,
});
export type JourneyValidationReport = z.infer<typeof JourneyValidationReportSchema>;

export const JourneyCatalogSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  journeys: z.array(JourneyIRSchema).default([]),
  deduplicatedCount: z.number().int().nonnegative().default(0),
  generatedAt: IsoTimestampSchema,
});
export type JourneyCatalog = z.infer<typeof JourneyCatalogSchema>;
