import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';

export const ExtractorTypeSchema = z.enum(['jsonpath', 'regex', 'header', 'cookie']);
export type ExtractorType = z.infer<typeof ExtractorTypeSchema>;

export const InjectionTargetSchema = z.object({
  stepId: SafeIdentifierSchema,
  location: z.enum(['header', 'cookie', 'path', 'query', 'body']),
  targetName: z.string().min(1),
  templatePattern: z.string().min(1),
});
export type InjectionTarget = z.infer<typeof InjectionTargetSchema>;

export const CorrelationRuleSchema = z.object({
  id: SafeIdentifierSchema,
  variableName: SafeIdentifierSchema,
  kind: z.enum(['auth_token', 'session_cookie', 'csrf_token', 'entity_id', 'uuid', 'custom']),
  mandatory: z.boolean().default(true),
  producerStepId: SafeIdentifierSchema,
  extractorType: ExtractorTypeSchema,
  expression: z.string().min(1),
  matchGroup: z.number().int().nonnegative().default(1),
  defaultValue: z.string().optional(),
  injections: z.array(InjectionTargetSchema).min(1),
  reviewStatus: z.enum(['proposed', 'verified', 'rejected']).default('proposed'),
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  rationale: z.string().default(''),
  lifecycleScope: z.enum(['setup', 'per_vu', 'per_iteration']).optional(),
  refreshable: z.boolean().optional(),
  category: z
    .enum([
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
      'custom',
    ])
    .optional(),
  producerResponseLocation: z
    .enum(['json_body', 'header', 'cookie', 'html_form', 'regex_body'])
    .optional(),
  scope: z.enum(['vu', 'session', 'transaction', 'request', 'global']).optional(),
  validationRule: z
    .object({
      nonEmpty: z.boolean().default(true),
      regexPattern: z.string().optional(),
      description: z.string().optional(),
    })
    .optional(),
  confidenceLevel: z.enum(['high', 'medium', 'low']).optional(),
  highImpact: z.boolean().optional(),
  approvalState: z.enum(['auto_approved', 'pending_approval', 'approved', 'rejected']).optional(),
  approvedBy: z.string().optional(),
  provenance: z.enum(['recorded_fact', 'ai_inference', 'deterministic_validation']).optional(),
});
export type CorrelationRule = z.infer<typeof CorrelationRuleSchema>;

export const FalsePositiveCandidateSchema = z.object({
  name: z.string().min(1),
  sampleValue: z.string().optional(),
  reason: z.string().min(1),
});
export type FalsePositiveCandidate = z.infer<typeof FalsePositiveCandidateSchema>;

export const DataDependencyEdgeSchema = z.object({
  fromStepId: SafeIdentifierSchema,
  toStepId: SafeIdentifierSchema,
  variableName: SafeIdentifierSchema,
  extractorType: ExtractorTypeSchema,
  injectionLocation: InjectionTargetSchema.shape.location,
  mandatory: z.boolean(),
});
export type DataDependencyEdge = z.infer<typeof DataDependencyEdgeSchema>;

export const DataDependencyGraphSchema = z.object({
  journeyId: SafeIdentifierSchema,
  nodes: z.array(SafeIdentifierSchema).default([]),
  edges: z.array(DataDependencyEdgeSchema).default([]),
});
export type DataDependencyGraph = z.infer<typeof DataDependencyGraphSchema>;

export const ParameterizationRuleSchema = z.object({
  id: SafeIdentifierSchema,
  parameterName: SafeIdentifierSchema,
  sourceType: z.enum(['csv_dataset', 'json_dataset', 'synthetic_generator', 'secret_ref']),
  datasetPath: z.string().optional(),
  columnOrField: z.string().min(1),
  sharingMode: z
    .enum(['per_vu_unique', 'per_iteration_sequential', 'random', 'shared_pool'])
    .default('per_iteration_sequential'),
  usedInStepIds: z.array(SafeIdentifierSchema).default([]),
  secretRefName: SafeIdentifierSchema.optional(),
  rationale: z.string().default(''),
});
export type ParameterizationRule = z.infer<typeof ParameterizationRuleSchema>;

export const TestDataStrategySchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  journeyId: SafeIdentifierSchema,
  isolationModel: z.enum([
    'dedicated_test_accounts',
    'synthetic_per_vu',
    'read_only_shared_catalog',
  ]),
  minimumDatasetRows: z.number().int().positive().default(100),
  recyclable: z.boolean().default(true),
  cleanupRequired: z.boolean().default(false),
  parameterRules: z.array(ParameterizationRuleSchema).default([]),
  notes: z.array(z.string()).default([]),
  generatedAt: IsoTimestampSchema,
});
export type TestDataStrategy = z.infer<typeof TestDataStrategySchema>;

export const CorrelationPlanSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  journeyId: SafeIdentifierSchema,
  authProfileId: SafeIdentifierSchema.optional(),
  rules: z.array(CorrelationRuleSchema).default([]),
  unresolvedMandatoryValues: z.array(z.string()).default([]),
  filteredFalsePositives: z.array(FalsePositiveCandidateSchema).default([]),
  dependencyGraph: DataDependencyGraphSchema,
  testDataStrategy: TestDataStrategySchema,
  evidence: z.array(EvidenceReferenceSchema).default([]),
  validated: z.boolean().default(false),
  validationErrors: z.array(z.string()).default([]),
  pendingApprovalRuleIds: z.array(SafeIdentifierSchema).default([]),
  blockedByUnapprovedCorrelations: z.boolean().default(false),
  generatedAt: IsoTimestampSchema,
});
export type CorrelationPlan = z.infer<typeof CorrelationPlanSchema>;
