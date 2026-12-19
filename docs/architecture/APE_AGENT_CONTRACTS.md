# APE Agent Contracts, Collaboration Protocol & Task State Machine

## 1. Core Contracts (`@ape/shared`)

All contracts are defined in `packages/shared/src/contracts.ts` with paired TypeScript types and runtime Zod schemas.

### `AgentCapability` & `AgentDefinition`

- `AgentCapability`: `id`, `name`, `category`, `description`, `readOnly`, `requiresApproval`, and optional `specializationWeight` (`0..10`, used by intelligent agent selection).
- `AgentDefinition`: `id`, `name`, `version` (semver), `description`, `capabilities`, `readOnlyByDefault`, `requiresApproval`, `maxConcurrency`, `defaultTimeoutMs`, `tags`, optional `specializationTags`, and `deterministicTestAgent` (explicitly labeling deterministic Sprint 0/P1 test adapters).

### `AgentTask` & `TaskDependency`

Durable work unit persisted under `.ape/state/tasks/<taskId>.json`:

- `id`, `planId`, `orchestrationId`, `applicationId`, `title`, `description`.
- `requiredCapability`, optional `assignedAgentId`, optional `preferredSpecialization`.
- `status` (`AgentExecutionStatus`):
  `pending | running | completed | blocked | failed | needs_approval | cancelled`
- `dependencies`: `TaskDependency[]` (`{ taskId, type: 'must_complete' | 'optional', reason? }`).
- `delegationDepth`, optional `parentTaskId`, optional `blockedReasonType` (`upstream_dependency | awaiting_investigation | no_capable_agent | manual`), `failedAgentIds` (tracks agents that failed prior attempts to drive reassignment).
- `actionType`, `targetUrl`, `readOnly`, `requiresApproval`, `approvedBy`, `priority`, `attempts`, `maxAttempts`, `timeoutMs`, `lastCheckpointId`, `lastError`, `timestamps`.

### Structured Collaboration Protocol (`AgentResult`)

Validated by `AgentRegistry.validateResultContract(...)` after every execution:

- `findings`: `AgentFinding[]` (`id`, `category`, `summary`, `severity`, `details`, plus optional structured claim fields `subject`, `attribute`, `value`, `environment`, `evidenceIds` for conflict detection and shared context).
- `evidence`: `EvidenceReference[]` (`id`, `type`, `source`, `path?`, `summary`, `capturedAt`, `sha256?`).
- `blockers`: `AgentBlocker[]` (`code`, `reason`, `recoverable`, `requiresApproval`, plus P1 collaboration fields `requiredCapability?`, `missingKeys?`, `investigationInput?`).
- `missingInformation`: `MissingInformation[]` (`key`, `description`, `required`, `suggestedCapability?`).
- `investigationRequests`: `InvestigationRequest[]` (`requestId`, `title`, `question`, `requiredCapability`, `priority`, `blocksCurrentTask`, `input`).
- `recommendedCapabilities`: `string[]` (capability IDs recommended for follow-up).
- `recommendedNextActions`: `RecommendedNextAction[]`.
- `output`: `Record<string, unknown>` (supports `discoveredFacts` promoted into `SharedContextService`).
- `confidence` (`0..1`) and `timestamps` (`startedAt`, `completedAt`, `durationMs`).

### Controlled Shared Context (`SharedContextDocument` & `ControlledSharedContextView`)

Managed by `SharedContextService`:

- Versioned per orchestration (`version`, `revisionHistory`, `ContextProvenance` tracking `objective | task_result | memory_seed | conflict_resolution`).
- Explicit fact governance states (`FactStatus`): `observed | verified | disputed | authoritative`, preserving `competingClaims` and `history`. Disputed or unverified claims cannot overwrite authoritative facts (whether objective-seeded or verification-resolved), and `applyConflictResolution(...)` enforces conflict lifecycle and authority invariants—rejecting non-terminal statuses, missing or reused `verificationTaskId`s, and heuristic overwrites of existing `authoritative` facts.
- Evidence uniqueness validation and collision quarantine run **before** conflict evaluation via `SharedContextService.ingestTaskEvidence(...)`. Evidence records carry authoritative `sourceTaskId` / `sourceAgentId` provenance. Duplicate evidence IDs with conflicting payloads or distinct task owners never overwrite the original record, are deterministically quarantined in `quarantinedEvidence` (emitting an `evidence_collision` event), and are excluded from `ConflictResolutionService` scoring and `supportingEvidenceIds`.
- `buildControlledViewForTask(...)` projects a scoped `ControlledSharedContextView` (`context.sharedContext`) exposing `facts`, `authoritativeFacts` (strictly `status === 'authoritative'`), `verifiedFacts` (strictly `status === 'verified'`), `disputedFacts` (`status === 'disputed'`), transitive upstream dependency outputs/findings, child investigation results, strictly authorized evidence (excluding unrelated parallel task evidence and unauthorized references), and bounded application memory summaries.

### Conflict, Completion & Event Contracts (`ConflictRecord`, `ObjectiveCompletionRequirements` & `OrchestrationEvent`)

- `ConflictRecord`: Preserves all `competingCandidates` (`finding`, `taskId`, `agentId`, `confidence`, `environment`, `computedScore`, `evidence`), tracks `status` (`verification_pending | verification_required | unresolved | resolved | environment_scoped`), optional `verificationTaskId`, `reverificationTaskIds`, `resolution`, and `resolutionHistory`. Exact ties and ambiguous conflicts (`scoreMargin < 0.22`) without a registered verification agent remain `verification_required` (`resolution: undefined`) and never manufacture a winning fact. Already-resolved conflicts and authoritative facts cannot be silently overwritten or reverted to an orphaned `verification_pending` state by ordinary unverified findings; explicit re-verification (`MasterSupervisor.requestConflictReverification(...)` / `ConflictResolutionService.requestReverification(...)`) archives prior resolutions in `resolutionHistory` and dispatches a fresh verification task ID.
- `ObjectiveCompletionRequirements` & Centralized Completion Governance: Optional objective/plan-level contract specifying `requireEvidence`, `minEvidenceCount`, `allowedEvidenceSourceTaskIds`, `allowedEvidenceCapabilities`, `requiredEvidenceTypes`, `maxEvidenceAgeMs`, `requiredFindingCategories`, `optionalFindingCategories`, `requiredFacts`, `requiredFactSubjects`, and `rejectDisputedFacts`. Enforced centrally via `evaluateObjectiveCompletion(...)` in both `DeterministicPlannerAdapter` and `MasterSupervisor` so custom `PlannerAdapter` implementations cannot bypass governance by omitting or overriding `evaluateCompletion`.
- `OrchestrationEvent`: `eventId`, `orchestrationId`, optional `taskId`, `timestamp`, `type` (`objective_received`, `plan_created`, `task_created`, `agent_selected`, `task_delegated`, `agent_result_received`, `context_updated`, `evidence_collision`, `blocker_detected`, `task_unblocked`, `task_recovered`, `plan_revised`, `retry_initiated`, `conflict_detected`, `conflict_resolved`, `approval_requested`, `approval_received`, `objective_paused`, `objective_completed`, `objective_failed`, `objective_cancelled`), and `details`.
- `OrchestrationRecord`: Persists `environment` and `completionRequirements` alongside lifecycle state so `resumeOrchestration(...)` restores full execution context across process restarts.

## 2. Task Finite State Machine

`TaskStateManager.transitionTask(...)` enforces the following state transitions (and `TaskStateManager.addDependencies(...)` rejects mutating terminal `completed`, `failed`, or `cancelled` tasks with new blocking dependencies):

| Current Status   | Allowed Target Statuses                                         | Notes                                                                                                                                                |
| ---------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`        | `running`, `blocked`, `needs_approval`, `cancelled`, `failed`   | Entering `running` increments `attempts` and requires `attempts < maxAttempts`.                                                                      |
| `running`        | `completed`, `failed`, `blocked`, `needs_approval`, `cancelled` | `running -> pending` is forbidden during normal operation and permitted **only** via `recoverInterruptedTasks()` (`allowInterruptedRecovery: true`). |
| `blocked`        | `pending`, `cancelled`, `failed`                                | Transitions to `pending` when prerequisite investigation dependencies complete, or `failed` if prerequisite investigation fails.                     |
| `needs_approval` | `pending`, `running`, `cancelled`, `failed`                     | Transitions via `approveTask(taskId, approvedBy)` when operator approval is recorded.                                                                |
| `failed`         | `pending`, `cancelled`                                          | Bounded retry (`failed -> pending`) records `failedAgentIds` so `AgentRegistry.selectBestAgent` reassigns to another capable agent.                  |
| `completed`      | _(none — terminal)_                                             | Any outgoing transition throws `InvalidStateTransitionError`.                                                                                        |
| `cancelled`      | _(none — terminal)_                                             | Any outgoing transition throws `InvalidStateTransitionError`.                                                                                        |
