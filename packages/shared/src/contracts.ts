import { z } from 'zod';
import type { StructuredLogger } from './logger.js';

export const CURRENT_SCHEMA_VERSION = '1.0.0' as const;

export const SafeIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^(_global|[a-zA-Z0-9][a-zA-Z0-9._-]*)$/,
    'Identifier must start with an alphanumeric character (or equal "_global") and contain only letters, digits, dots, underscores, or hyphens',
  )
  .refine((val) => !val.includes('..'), 'Identifier must not contain path traversal sequences');

export const IsoTimestampSchema = z.string().datetime({ offset: true });

/**
 * Task / Agent execution lifecycle statuses.
 */
export const AgentExecutionStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'blocked',
  'failed',
  'needs_approval',
  'cancelled',
]);
export type AgentExecutionStatus = z.infer<typeof AgentExecutionStatusSchema>;

/**
 * Agent availability states in the registry.
 */
export const AgentAvailabilitySchema = z.enum(['available', 'busy', 'unavailable']);
export type AgentAvailability = z.infer<typeof AgentAvailabilitySchema>;

/**
 * Capability declared by a specialist agent.
 */
export const AgentCapabilitySchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  category: z.enum([
    'discovery',
    'workflow_exploration',
    'correlation',
    'journey_modeling',
    'script_generation',
    'execution',
    'analysis',
    'diagnostics',
  ]),
  description: z.string().min(1),
  readOnly: z.boolean().default(true),
  requiresApproval: z.boolean().default(false),
  specializationWeight: z.number().min(0).max(10).optional(),
});
export type AgentCapability = z.infer<typeof AgentCapabilitySchema>;

/**
 * Strongly typed registration contract for an APE specialist agent.
 */
export const AgentDefinitionSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/, 'Must be valid semver'),
  description: z.string().min(1),
  capabilities: z.array(AgentCapabilitySchema).min(1),
  readOnlyByDefault: z.boolean().default(true),
  requiresApproval: z.boolean().default(false),
  maxConcurrency: z.number().int().positive().default(1),
  defaultTimeoutMs: z.number().int().positive().default(30000),
  tags: z.array(SafeIdentifierSchema).default([]),
  deterministicTestAgent: z.boolean().default(false),
  specializationTags: z.array(SafeIdentifierSchema).optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

/**
 * Dependency edge between two tasks in an orchestration plan.
 */
export const TaskDependencySchema = z.object({
  taskId: SafeIdentifierSchema,
  type: z.enum(['must_complete', 'optional']).default('must_complete'),
  reason: z.string().optional(),
});
export type TaskDependency = z.infer<typeof TaskDependencySchema>;

/**
 * Evidence reference produced by an agent to substantiate findings.
 */
export const EvidenceReferenceSchema = z.object({
  id: SafeIdentifierSchema,
  type: z.enum([
    'memory_record',
    'artifact_file',
    'http_observation',
    'config_reference',
    'log_excerpt',
    'analysis_note',
  ]),
  source: z.string().min(1),
  path: z.string().optional(),
  summary: z.string().min(1),
  capturedAt: IsoTimestampSchema,
  sha256: z.string().optional(),
  sourceTaskId: SafeIdentifierSchema.optional(),
  sourceAgentId: SafeIdentifierSchema.optional(),
});
export type EvidenceReference = z.infer<typeof EvidenceReferenceSchema>;

/**
 * Explicit objective-level completion criteria evaluated against evidence, findings, and facts.
 */
export const RequiredFactSubjectSchema = z.object({
  subject: z.string().min(1),
  attribute: z.string().min(1),
  requireEvidence: z.boolean().default(true),
  requireAuthoritative: z.boolean().default(false),
});
export type RequiredFactSubject = z.input<typeof RequiredFactSubjectSchema>;

export const ObjectiveCompletionRequirementsSchema = z.object({
  requireEvidence: z.boolean().default(false),
  minEvidenceCount: z.number().int().nonnegative().optional(),
  allowedEvidenceSourceTaskIds: z.array(SafeIdentifierSchema).optional(),
  allowedEvidenceCapabilities: z.array(SafeIdentifierSchema).optional(),
  requiredEvidenceTypes: z.array(EvidenceReferenceSchema.shape.type).optional(),
  maxEvidenceAgeMs: z.number().int().positive().optional(),
  requiredFindingCategories: z.array(z.string().min(1)).optional(),
  optionalFindingCategories: z.array(z.string().min(1)).optional(),
  requiredFacts: z.array(z.string().min(1)).optional(),
  requiredFactSubjects: z.array(RequiredFactSubjectSchema).optional(),
  rejectDisputedFacts: z.boolean().default(true),
});
export type ObjectiveCompletionRequirements = z.input<typeof ObjectiveCompletionRequirementsSchema>;
export type ValidatedObjectiveCompletionRequirements = z.output<
  typeof ObjectiveCompletionRequirementsSchema
>;

export const TaskActionTypeSchema = z.enum([
  'read_only_discovery',
  'memory_synthesis',
  'mutate_data',
  'execute_load_test',
  'modify_script_baseline',
  'external_network_write',
  'authenticate_target',
  'interactive_auth_capture',
]);
export type TaskActionType = z.infer<typeof TaskActionTypeSchema>;

export const TaskTimestampsSchema = z.object({
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.optional(),
  completedAt: IsoTimestampSchema.optional(),
});
export type TaskTimestamps = z.infer<typeof TaskTimestampsSchema>;

export const TimeoutResolutionSourceSchema = z.enum([
  'workload_budget',
  'explicit_task',
  'agent_default',
  'policy_default',
  'planner_default',
]);
export type TimeoutResolutionSource = z.infer<typeof TimeoutResolutionSourceSchema>;

export const WorkloadBudgetBreakdownSchema = z.object({
  engine: z.enum(['k6', 'jmeter', 'deterministic']),
  rampUpMs: z.number().int().nonnegative(),
  steadyStateMs: z.number().int().nonnegative(),
  rampDownMs: z.number().int().nonnegative(),
  workloadDurationMs: z.number().int().nonnegative(),
  startupOverheadMs: z.number().int().nonnegative(),
  resultCollectionOverheadMs: z.number().int().nonnegative(),
  safetyBufferMs: z.number().int().nonnegative(),
  totalBudgetMs: z.number().int().positive(),
});
export type WorkloadBudgetBreakdown = z.infer<typeof WorkloadBudgetBreakdownSchema>;

export const TaskTimeoutAuditSchema = z.object({
  plannedTimeoutMs: z.number().int().positive(),
  effectiveTimeoutMs: z.number().int().positive(),
  policyCeilingMs: z.number().int().positive(),
  source: TimeoutResolutionSourceSchema,
  clampedByPolicy: z.boolean().default(false),
  actualDurationMs: z.number().nonnegative().optional(),
  budgetBreakdown: WorkloadBudgetBreakdownSchema.optional(),
});
export type TaskTimeoutAudit = z.infer<typeof TaskTimeoutAuditSchema>;

/**
 * Durable unit of work managed by the TaskStateManager and MasterSupervisor.
 */
export const AgentTaskSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  planId: SafeIdentifierSchema.optional(),
  orchestrationId: SafeIdentifierSchema.optional(),
  applicationId: SafeIdentifierSchema.optional(),
  title: z.string().min(1),
  description: z.string().min(1),
  requiredCapability: SafeIdentifierSchema,
  assignedAgentId: SafeIdentifierSchema.optional(),
  preferredSpecialization: SafeIdentifierSchema.optional(),
  status: AgentExecutionStatusSchema,
  actionType: TaskActionTypeSchema.default('read_only_discovery'),
  targetUrl: z.string().url().optional(),
  readOnly: z.boolean().default(true),
  requiresApproval: z.boolean().default(false),
  approvedBy: z.string().optional(),
  delegationDepth: z.number().int().nonnegative().default(0),
  parentTaskId: SafeIdentifierSchema.optional(),
  blockedReasonType: z
    .enum(['upstream_dependency', 'awaiting_investigation', 'no_capable_agent', 'manual'])
    .optional(),
  failedAgentIds: z.array(SafeIdentifierSchema).optional(),
  priority: z.number().int().min(1).max(10).default(5),
  dependencies: z.array(TaskDependencySchema).default([]),
  input: z.record(z.string(), z.unknown()).default({}),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().default(3),
  timeoutMs: z.number().int().positive().default(30000),
  timeoutAudit: TaskTimeoutAuditSchema.optional(),
  lastCheckpointId: SafeIdentifierSchema.optional(),
  lastError: z.string().optional(),
  timestamps: TaskTimestampsSchema,
});
export type AgentTask = z.infer<typeof AgentTaskSchema>;

export const AgentFindingSchema = z.object({
  id: SafeIdentifierSchema,
  category: z.string().min(1),
  summary: z.string().min(1),
  severity: z.enum(['info', 'low', 'medium', 'high', 'critical']).default('info'),
  details: z.record(z.string(), z.unknown()).default({}),
  // Structured claim fields used for conflict detection & shared context resolution
  subject: z.string().optional(),
  attribute: z.string().optional(),
  value: z.unknown().optional(),
  environment: z.string().optional(),
  evidenceIds: z.array(SafeIdentifierSchema).optional(),
});
export type AgentFinding = z.infer<typeof AgentFindingSchema>;

export const AgentBlockerSchema = z.object({
  code: z.string().min(1),
  reason: z.string().min(1),
  recoverable: z.boolean().default(true),
  requiresApproval: z.boolean().default(false),
  requiredCapability: SafeIdentifierSchema.optional(),
  missingKeys: z.array(z.string()).optional(),
  investigationInput: z.record(z.string(), z.unknown()).optional(),
});
export type AgentBlocker = z.infer<typeof AgentBlockerSchema>;

export const MissingInformationSchema = z.object({
  key: z.string().min(1),
  description: z.string().min(1),
  suggestedCapability: SafeIdentifierSchema.optional(),
  required: z.boolean().default(true),
});
export type MissingInformation = z.infer<typeof MissingInformationSchema>;

export const InvestigationRequestSchema = z.object({
  requestId: SafeIdentifierSchema,
  title: z.string().min(1),
  question: z.string().min(1),
  requiredCapability: SafeIdentifierSchema,
  priority: z.number().int().min(1).max(10).default(7),
  blocksCurrentTask: z.boolean().default(false),
  input: z.record(z.string(), z.unknown()).default({}),
});
export type InvestigationRequest = z.infer<typeof InvestigationRequestSchema>;

export const RecommendedNextActionSchema = z.object({
  actionId: SafeIdentifierSchema,
  title: z.string().min(1),
  requiredCapability: SafeIdentifierSchema,
  rationale: z.string().min(1),
  priority: z.number().int().min(1).max(10).default(5),
  input: z.record(z.string(), z.unknown()).default({}),
});
export type RecommendedNextAction = z.infer<typeof RecommendedNextActionSchema>;

export const AgentResultTimestampsSchema = z.object({
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema,
  durationMs: z.number().nonnegative(),
});
export type AgentResultTimestamps = z.infer<typeof AgentResultTimestampsSchema>;

/**
 * Strongly typed result returned by any specialist agent execution.
 * Collaboration arrays (`missingInformation`, `investigationRequests`, `recommendedCapabilities`)
 * default to `[]` to preserve backward compatibility with Sprint 0 agents.
 */
export const AgentResultSchema = z.object({
  taskId: SafeIdentifierSchema,
  agentId: SafeIdentifierSchema,
  status: AgentExecutionStatusSchema,
  findings: z.array(AgentFindingSchema),
  evidence: z.array(EvidenceReferenceSchema),
  confidence: z.number().min(0).max(1),
  blockers: z.array(AgentBlockerSchema),
  missingInformation: z.array(MissingInformationSchema).default([]),
  investigationRequests: z.array(InvestigationRequestSchema).default([]),
  recommendedCapabilities: z.array(SafeIdentifierSchema).default([]),
  recommendedNextActions: z.array(RecommendedNextActionSchema),
  output: z.record(z.string(), z.unknown()).default({}),
  timestamps: AgentResultTimestampsSchema,
});
export type AgentResult = z.input<typeof AgentResultSchema> & {
  output?: Record<string, unknown>;
  missingInformation?: MissingInformation[];
  investigationRequests?: InvestigationRequest[];
  recommendedCapabilities?: string[];
};
export type ValidatedAgentResult = z.output<typeof AgentResultSchema>;

/**
 * Memory categories corresponding to `.ape/memory/<category>/`.
 */
export const MemoryCategorySchema = z.enum([
  'applications',
  'journeys',
  'correlations',
  'engineering',
  'performance',
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryFormatSchema = z.enum(['json', 'markdown']);
export type MemoryFormat = z.infer<typeof MemoryFormatSchema>;

/**
 * Validated, versioned, Git-friendly local memory record.
 */
export const AgentMemoryRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema.default('_global'),
  category: MemoryCategorySchema,
  format: MemoryFormatSchema.default('json'),
  title: z.string().min(1),
  tags: z.array(SafeIdentifierSchema).default([]),
  content: z.record(z.string(), z.unknown()).default({}),
  markdownBody: z.string().optional(),
  sourceAgentId: SafeIdentifierSchema.optional(),
  sourceTaskId: SafeIdentifierSchema.optional(),
  confidence: z.number().min(0).max(1).default(1),
  checksum: z.string().min(1),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type AgentMemoryRecord = z.infer<typeof AgentMemoryRecordSchema>;

/**
 * Orchestration plan produced and maintained by the Master Orchestrator.
 */
export const OrchestrationPlanSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema.optional(),
  objective: z.string().min(1),
  applicationId: SafeIdentifierSchema.optional(),
  environment: z.string().optional(),
  completionRequirements: ObjectiveCompletionRequirementsSchema.optional(),
  status: z.enum([
    'draft',
    'executing',
    'completed',
    'blocked',
    'paused_for_approval',
    'failed',
    'cancelled',
  ]),
  plannerId: SafeIdentifierSchema,
  replanCount: z.number().int().nonnegative().default(0),
  revisionFingerprints: z.array(z.string()).optional(),
  parentPlanId: SafeIdentifierSchema.optional(),
  tasks: z.array(AgentTaskSchema),
  notes: z.array(z.string()).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type OrchestrationPlan = z.infer<typeof OrchestrationPlanSchema>;

/**
 * Provenance metadata attached to entries in Controlled Shared Context.
 */
export const ContextProvenanceSchema = z.object({
  sourceType: z.enum(['objective', 'task_result', 'memory_seed', 'conflict_resolution']),
  sourceTaskId: SafeIdentifierSchema.optional(),
  sourceAgentId: SafeIdentifierSchema.optional(),
  attempt: z.number().int().positive().optional(),
  recordedAt: IsoTimestampSchema,
  contextVersion: z.number().int().positive(),
});
export type ContextProvenance = z.infer<typeof ContextProvenanceSchema>;

/**
 * Governance lifecycle state of a fact inside Controlled Shared Context.
 * Disputed claims can ONLY be promoted to `authoritative` via conflict resolution.
 */
export const FactStatusSchema = z.enum(['observed', 'verified', 'disputed', 'authoritative']);
export type FactStatus = z.infer<typeof FactStatusSchema>;

export const CompetingFactClaimSchema = z.object({
  value: z.unknown(),
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  findingId: SafeIdentifierSchema.optional(),
  environment: z.string().optional(),
  sourceTaskId: SafeIdentifierSchema.optional(),
  sourceAgentId: SafeIdentifierSchema.optional(),
  recordedAt: IsoTimestampSchema,
});
export type CompetingFactClaim = z.infer<typeof CompetingFactClaimSchema>;

export const FactRevisionEntrySchema = z.object({
  value: z.unknown(),
  status: FactStatusSchema,
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  provenance: ContextProvenanceSchema,
  reason: z.string().optional(),
});
export type FactRevisionEntry = z.infer<typeof FactRevisionEntrySchema>;

export const SharedContextFactSchema = z.object({
  key: z.string().min(1),
  value: z.unknown(),
  status: FactStatusSchema.default('observed'),
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  provenance: ContextProvenanceSchema,
  conflictId: SafeIdentifierSchema.optional(),
  competingClaims: z.array(CompetingFactClaimSchema).default([]),
  history: z.array(FactRevisionEntrySchema).default([]),
});
export type SharedContextFact = z.infer<typeof SharedContextFactSchema>;

export const QuarantinedEvidenceEntrySchema = z.object({
  existingEvidenceId: SafeIdentifierSchema,
  incomingEvidence: EvidenceReferenceSchema,
  incomingTaskId: SafeIdentifierSchema,
  incomingAgentId: SafeIdentifierSchema,
  reason: z.string().min(1),
  recordedAt: IsoTimestampSchema,
});
export type QuarantinedEvidenceEntry = z.infer<typeof QuarantinedEvidenceEntrySchema>;

export const SharedContextFindingEntrySchema = z.object({
  finding: AgentFindingSchema,
  confidence: z.number().min(0).max(1),
  provenance: ContextProvenanceSchema,
});
export type SharedContextFindingEntry = z.infer<typeof SharedContextFindingEntrySchema>;

export const MemorySummaryEntrySchema = z.object({
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema.optional(),
  category: MemoryCategorySchema,
  title: z.string().min(1),
  tags: z.array(SafeIdentifierSchema),
  confidence: z.number().min(0).max(1),
  updatedAt: IsoTimestampSchema,
});
export type MemorySummaryEntry = z.infer<typeof MemorySummaryEntrySchema>;

/**
 * Controlled, versioned shared context persisted per orchestration.
 */
export const SharedContextDocumentSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  orchestrationId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema.optional(),
  parentObjective: z.string().min(1),
  version: z.number().int().positive(),
  facts: z.record(z.string(), SharedContextFactSchema),
  findings: z.array(SharedContextFindingEntrySchema),
  evidence: z.array(EvidenceReferenceSchema),
  quarantinedEvidence: z.array(QuarantinedEvidenceEntrySchema).default([]),
  relevantMemory: z.array(MemorySummaryEntrySchema),
  taskOutputs: z.record(z.string(), z.record(z.string(), z.unknown())),
  revisionHistory: z.array(
    z.object({
      version: z.number().int().positive(),
      summary: z.string().min(1),
      provenance: ContextProvenanceSchema,
    }),
  ),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type SharedContextDocument = z.infer<typeof SharedContextDocumentSchema>;

/**
 * Filtered read-only view of shared context projected specifically for a single task.
 */
export interface ControlledSharedContextView {
  readonly orchestrationId: string;
  readonly contextVersion: number;
  readonly parentObjective: string;
  readonly applicationId?: string;
  readonly upstreamTaskIds: readonly string[];
  readonly facts: Readonly<Record<string, SharedContextFact>>;
  readonly authoritativeFacts: Readonly<Record<string, SharedContextFact>>;
  readonly verifiedFacts: Readonly<Record<string, SharedContextFact>>;
  readonly disputedFacts: Readonly<Record<string, SharedContextFact>>;
  readonly upstreamFindings: readonly SharedContextFindingEntry[];
  readonly upstreamOutputs: Readonly<Record<string, Record<string, unknown>>>;
  readonly evidence: readonly EvidenceReference[];
  readonly relevantMemory: readonly MemorySummaryEntry[];
}

/**
 * Evidence-based conflict record preserving competing findings and resolution state.
 */
export const ConflictCandidateSchema = z.object({
  finding: AgentFindingSchema,
  taskId: SafeIdentifierSchema,
  agentId: SafeIdentifierSchema,
  confidence: z.number().min(0).max(1),
  environment: z.string().default('default'),
  evidence: z.array(EvidenceReferenceSchema),
  recordedAt: IsoTimestampSchema,
  computedScore: z.number(),
});
export type ConflictCandidate = z.infer<typeof ConflictCandidateSchema>;

export const ConflictResolutionSchema = z.object({
  winningFindingId: SafeIdentifierSchema.optional(),
  resolvedValue: z.unknown(),
  rationale: z.string().min(1),
  supportingEvidenceIds: z.array(SafeIdentifierSchema),
  resolvedAt: IsoTimestampSchema,
  method: z.enum(['evidence_and_freshness_score', 'verification_task', 'environment_partition']),
});
export type ConflictResolution = z.infer<typeof ConflictResolutionSchema>;

export const ConflictResolutionHistoryEntrySchema = z.object({
  resolution: ConflictResolutionSchema,
  verificationTaskId: SafeIdentifierSchema.optional(),
  supersededAt: IsoTimestampSchema,
  reason: z.string().min(1),
});
export type ConflictResolutionHistoryEntry = z.infer<typeof ConflictResolutionHistoryEntrySchema>;

export const ConflictRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema,
  subject: z.string().min(1),
  attribute: z.string().min(1),
  status: z.enum([
    'verification_pending',
    'verification_required',
    'unresolved',
    'resolved',
    'environment_scoped',
  ]),
  competingCandidates: z.array(ConflictCandidateSchema).min(2),
  verificationTaskId: SafeIdentifierSchema.optional(),
  reverificationTaskIds: z.array(SafeIdentifierSchema).default([]),
  resolution: ConflictResolutionSchema.optional(),
  resolutionHistory: z.array(ConflictResolutionHistoryEntrySchema).default([]),
  detectedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ConflictRecord = z.infer<typeof ConflictRecordSchema>;

/**
 * Local orchestration event log types and record contract.
 */
export const OrchestrationEventTypeSchema = z.enum([
  'objective_received',
  'plan_created',
  'task_created',
  'agent_selected',
  'task_delegated',
  'agent_result_received',
  'context_updated',
  'evidence_collision',
  'blocker_detected',
  'task_unblocked',
  'task_recovered',
  'plan_revised',
  'retry_initiated',
  'conflict_detected',
  'conflict_resolved',
  'approval_requested',
  'approval_received',
  'objective_paused',
  'objective_completed',
  'objective_failed',
  'objective_cancelled',
]);
export type OrchestrationEventType = z.infer<typeof OrchestrationEventTypeSchema>;

export const OrchestrationEventSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  eventId: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema,
  taskId: SafeIdentifierSchema.optional(),
  timestamp: IsoTimestampSchema,
  type: OrchestrationEventTypeSchema,
  details: z.record(z.string(), z.unknown()).default({}),
});
export type OrchestrationEvent = z.infer<typeof OrchestrationEventSchema>;

/**
 * Durable orchestration lifecycle record persisted under `.ape/state/executions/orch-<id>.json`.
 */
export const OrchestrationRecordSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  planId: SafeIdentifierSchema,
  objective: z.string().min(1),
  applicationId: SafeIdentifierSchema.optional(),
  environment: z.string().optional(),
  targetUrl: z.string().url().optional(),
  completionRequirements: ObjectiveCompletionRequirementsSchema.optional(),
  status: z.enum(['running', 'paused_for_approval', 'completed', 'blocked', 'failed', 'cancelled']),
  contextVersion: z.number().int().nonnegative().default(1),
  replanCount: z.number().int().nonnegative().default(0),
  conflictIds: z.array(SafeIdentifierSchema).default([]),
  pendingApprovalTaskIds: z.array(SafeIdentifierSchema).default([]),
  extraAllowedDomains: z.array(z.string()).default([]),
  completionSummary: z.string().optional(),
  startedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.optional(),
});
export type OrchestrationRecord = z.infer<typeof OrchestrationRecordSchema>;

/**
 * Durable task checkpoint persisted under `.ape/state/checkpoints/`.
 */
export const TaskCheckpointSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  taskId: SafeIdentifierSchema,
  agentId: SafeIdentifierSchema.optional(),
  attempt: z.number().int().positive(),
  stepName: z.string().min(1),
  progressPercent: z.number().min(0).max(100).default(0),
  state: z.record(z.string(), z.unknown()),
  createdAt: IsoTimestampSchema,
});
export type TaskCheckpoint = z.infer<typeof TaskCheckpointSchema>;

/**
 * Persisted orchestration execution summary under `.ape/state/executions/`.
 */
export const ExecutionSummarySchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  orchestrationId: SafeIdentifierSchema.optional(),
  planId: SafeIdentifierSchema,
  objective: z.string().min(1),
  applicationId: SafeIdentifierSchema.optional(),
  status: z.enum(['running', 'completed', 'blocked', 'failed', 'cancelled']),
  completedTaskIds: z.array(SafeIdentifierSchema),
  blockedTaskIds: z.array(SafeIdentifierSchema),
  failedTaskIds: z.array(SafeIdentifierSchema),
  replanCount: z.number().int().nonnegative(),
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.optional(),
});
export type ExecutionSummary = z.infer<typeof ExecutionSummarySchema>;

/**
 * `.ape/config.json` schema.
 */
export const ApeWorkspaceConfigSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  projectName: z.string().min(1),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  defaultPolicyPath: z.string().default('config/policies/default-policy.json'),
  applicationsDir: z.string().default('config/applications'),
  artifactsDir: z.string().default('artifacts'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});
export type ApeWorkspaceConfig = z.infer<typeof ApeWorkspaceConfigSchema>;

export const ApplicationAuthProfileConfigSchema = z.object({
  profileName: SafeIdentifierSchema,
  method: z.enum([
    'none',
    'form_login',
    'json_login',
    'cookie_session',
    'bearer_token',
    'oauth2',
    'pre_authenticated_session',
  ]),
  loginUrl: z.string().url().optional(),
  tokenUrl: z.string().url().optional(),
  refreshUrl: z.string().url().optional(),
  usernameSecretRef: z.string().min(1).optional(),
  passwordSecretRef: z.string().min(1).optional(),
  tokenSecretRef: z.string().min(1).optional(),
  clientIdSecretRef: z.string().min(1).optional(),
  clientSecretRef: z.string().min(1).optional(),
  cookieSecretRef: z.string().min(1).optional(),
  customHeaderName: z.string().min(1).optional(),
  allowedAuthOrigins: z.array(z.string().min(1)).optional(),
});
export type ApplicationAuthProfileConfig = z.infer<typeof ApplicationAuthProfileConfigSchema>;

export const ExplorationBoundarySchema = z.object({
  maxPages: z.number().int().positive().default(25),
  maxDepth: z.number().int().positive().default(3),
  maxRequests: z.number().int().positive().default(200),
  includePathPrefixes: z.array(z.string().min(1)).default([]),
  excludePathPrefixes: z.array(z.string().min(1)).default([]),
  readOnly: z.boolean().default(true),
  requestRateLimitRps: z.number().positive().default(5),
  timeoutMs: z.number().int().positive().default(30000),
});
export type ExplorationBoundary = z.infer<typeof ExplorationBoundarySchema>;

/**
 * `config/applications/*.json` schema.
 * Backward-compatible with P0 minimal configs while supporting multi-environment metadata,
 * discovery source hints, and secret references (never raw secrets).
 */
export const ApplicationConfigSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  baseUrl: z.string().url(),
  environment: z.enum(['local', 'development', 'staging', 'testing', 'production']),
  allowedDomains: z.array(z.string().min(1)).default([]),
  readOnlyExploration: z.boolean().default(true),
  tags: z.array(SafeIdentifierSchema).default([]),
  openApiPath: z.string().min(1).optional(),
  openApiSpecPath: z.string().min(1).optional(),
  harPaths: z.array(z.string().min(1)).optional(),
  sourceRoot: z.string().min(1).optional(),
  credentialProfileName: SafeIdentifierSchema.optional(),
  authProfile: ApplicationAuthProfileConfigSchema.optional(),
  explorationBoundaries: ExplorationBoundarySchema.optional(),
  requestRateLimitRps: z.number().positive().optional(),
  environments: z
    .record(
      z.string(),
      z.object({
        baseUrl: z.string().url(),
        allowedDomains: z.array(z.string().min(1)).default([]),
        readOnlyExploration: z.boolean().default(true),
        openApiPath: z.string().min(1).optional(),
        harPaths: z.array(z.string().min(1)).optional(),
        sourceRoot: z.string().min(1).optional(),
        secretRefNames: z.array(SafeIdentifierSchema).optional(),
      }),
    )
    .optional(),
  secretRefs: z
    .array(
      z.object({
        name: SafeIdentifierSchema,
        source: z.enum(['env', 'local_vault_ref']).default('env'),
        key: z.string().min(1),
        required: z.boolean().default(true),
        description: z.string().default(''),
      }),
    )
    .optional(),
  createdAt: IsoTimestampSchema.optional(),
  updatedAt: IsoTimestampSchema.optional(),
});
export type ApplicationConfig = z.infer<typeof ApplicationConfigSchema>;

/**
 * Managed memory access facade exposed to specialist agents via AgentContext.
 * Prevents agents from touching the filesystem directly.
 */
export interface AgentMemoryFacade {
  search(query: {
    applicationId?: string;
    category?: MemoryCategory;
    tags?: string[];
    text?: string;
  }): Promise<AgentMemoryRecord[]>;
  get(params: {
    category: MemoryCategory;
    id: string;
    applicationId?: string;
  }): Promise<AgentMemoryRecord | null>;
  putJson(input: {
    id: string;
    applicationId?: string;
    category: MemoryCategory;
    title: string;
    tags?: string[];
    content: Record<string, unknown>;
    confidence?: number;
  }): Promise<AgentMemoryRecord>;
  putMarkdown(input: {
    id: string;
    applicationId?: string;
    category: MemoryCategory;
    title: string;
    tags?: string[];
    markdownBody: string;
    content?: Record<string, unknown>;
    confidence?: number;
  }): Promise<AgentMemoryRecord>;
}

/**
 * Managed checkpoint callback exposed to specialist agents during execution.
 */
export interface AgentCheckpointWriter {
  save(
    stepName: string,
    state: Record<string, unknown>,
    progressPercent?: number,
  ): Promise<TaskCheckpoint>;
}

/**
 * Runtime execution context supplied to an agent for a specific task.
 */
export interface AgentContext {
  readonly correlationId: string;
  readonly orchestrationId?: string;
  readonly planId?: string;
  readonly applicationId?: string;
  readonly environment?: string;
  readonly readOnly: boolean;
  readonly delegationDepth: number;
  readonly attempt: number;
  readonly resumeCheckpoint?: TaskCheckpoint;
  readonly sharedContext?: ControlledSharedContextView;
  readonly memory: AgentMemoryFacade;
  readonly checkpoints: AgentCheckpointWriter;
  readonly logger: StructuredLogger;
  readonly abortSignal: AbortSignal;
}
