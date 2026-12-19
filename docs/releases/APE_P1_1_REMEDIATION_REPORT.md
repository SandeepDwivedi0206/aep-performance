# APE P1.1 — Critical Remediation & Reacceptance Report

- **Remediation Date**: 2026-12-18
- **Source of Truth Audit**: `docs/releases/APE_P1_ARCHITECTURE_ACCEPTANCE_AUDIT.md`
- **Scope**: Remediation of every P0, P1, and P2 finding from the independent APE P1 Architecture Acceptance Audit plus mandatory follow-up findings (Terminal Task Dependency Corruption, Evidence Identifier Collision, and Authoritative Fact Governance).
- **Persistence Boundary**: Local filesystem under `.ape/` exclusively (zero external databases, caches, or web UIs introduced).

---

## 1. Executive Remediation Matrix

| Finding ID        | Category                                                                                              | Audit Severity | Status                    | Primary Regression Tests                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------- | -------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Remediation A** | Evidence scoping leak in `SharedContextService`                                                       | P0 / High      | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation A), `p1-1-adversarial-reacceptance.test.ts` (Scenario A)              |
| **Remediation B** | Evidence-aware objective completion evaluation                                                        | P1 / Medium    | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation B), `p1-1-adversarial-reacceptance.test.ts` (Scenario H & J)          |
| **Remediation C** | Atomic agent reservation & parallel same-capability execution                                         | P0 / Critical  | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation C & H), `p1-1-adversarial-reacceptance.test.ts` (Scenarios B & C)     |
| **Remediation D** | Ancestor lineage normalization (`ping -> pong -> ping`)                                               | P1 / High      | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation D & E), `p1-1-adversarial-reacceptance.test.ts` (Scenario D)          |
| **Remediation E** | ID-independent, order-independent semantic plan fingerprinting                                        | P1 / High      | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation D & E), `p1-1-adversarial-reacceptance.test.ts` (Scenario E)          |
| **Remediation F** | Conflict resolution governance without verifier (ties & near ties)                                    | P0 / High      | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation F, G & Extra C), `p1-1-adversarial-reacceptance.test.ts` (Scenario F) |
| **Remediation G** | Prevent premature fact overwrite prior to conflict resolution                                         | P0 / High      | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation F, G & Extra C), `p1-1-adversarial-reacceptance.test.ts` (Scenario G) |
| **Remediation H** | Granular agent telemetry (`blocked`, `needs_approval`, `cancelled`, `timeout`, `failed`, `completed`) | P1 / Medium    | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation C & H), `p1-1-adversarial-reacceptance.test.ts` (Scenario H & J)      |
| **Remediation I** | Recovery metadata (`environment` persistence + `task_recovered` audit events)                         | P2 / Medium    | **REMEDIATED & VERIFIED** | `p1-1-adversarial-reacceptance.test.ts` (Scenario I)                                                          |
| **Additional A**  | Terminal task (`completed` / `failed` / `cancelled`) dependency corruption guard                      | High           | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Extra A), `p1-1-adversarial-reacceptance.test.ts` (Extra A End-to-End)            |
| **Additional B**  | Duplicate evidence ID collision preservation & quarantine                                             | High           | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Extra B), `p1-1-adversarial-reacceptance.test.ts` (Scenario A)                    |
| **Additional C**  | Explicit authoritative fact governance (`observed`, `verified`, `disputed`, `authoritative`)          | High           | **REMEDIATED & VERIFIED** | `p1-1-remediation.test.ts` (Remediation F, G & Extra C), `p1-1-adversarial-reacceptance.test.ts` (Scenario G) |

---

## 2. Detailed Remediation Records

### 2.1 Remediation A — Evidence Scoping Leak

- **Original defect**: `SharedContextService.buildControlledViewForTask` filtered evidence using `referencedEvidenceIds.has(ev.id) || upstreamSet.size > 0`, leaking every evidence record in the orchestration (including unrelated parallel branch evidence) whenever a task had at least one upstream dependency.
- **Root cause**: Evidence lacked `sourceTaskId` ownership provenance and fell back to an unconstrained `|| upstreamSet.size > 0` predicate.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `EvidenceReferenceSchema` (optional `sourceTaskId`, `sourceAgentId`).
  - `packages/orchestrator/context/shared-context-service.ts`: `enrichFromTaskResult`, `buildControlledViewForTask`.
- **Implemented correction**: Stamped authoritative `sourceTaskId` and `sourceAgentId` on every evidence entry recorded from a task result. Removed `|| upstreamSet.size > 0`. Task-owned evidence is now included strictly when `authorizedTaskIds.has(ev.sourceTaskId)` (transitive upstream dependencies or completed child investigation tasks) or explicitly cited by an authoritative conflict resolution/objective fact. Objective/legacy evidence without a `sourceTaskId` requires explicit authorized reference. Unauthorized explicit references in `task.input.authorizedEvidenceIds` / `evidenceIds` pointing to unrelated parallel task evidence are rejected.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation A`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario A`).
- **Verification evidence**: Verified exact evidence ID arrays across parallel tasks, single-branch downstream task, transitive `root -> branch-a -> down-a`, completed child investigation task, objective-seed explicit reference, and unauthorized cross-branch reference (`ev-branch-b` / `ev-b-unrelated` strictly excluded).
- **Remaining limitation**: Evidence without `sourceTaskId` from pre-P1.1 legacy persisted context files relies on explicit reference matching rather than task ownership.

### 2.2 Remediation B — Evidence-Aware Objective Completion

- **Original defect**: `DeterministicPlannerAdapter.evaluateCompletion` ignored `sharedContext.evidence`, `findings`, and `facts`, marking objectives `completed` purely on task statuses even when required evidence was missing or contradictory.
- **Root cause**: No structured completion-requirements contract existed on `OrchestrationPlan` / `RunObjectiveRequest`, and `evaluateCompletion` only inspected task statuses and `verification_pending` conflicts.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `ObjectiveCompletionRequirementsSchema`, `RequiredFactSubjectSchema`, `OrchestrationPlanSchema`, `OrchestrationRecordSchema`.
  - `packages/orchestrator/planner/planner-adapter.ts`: `PlanCreationRequest`.
  - `packages/orchestrator/planner/deterministic-planner.ts`: `createPlan`, `evaluateCompletion`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `RunObjectiveRequest`, `runObjective`, `resumeOrchestration`, `defaultCompletionEvaluation`.
- **Implemented correction**: Added explicit optional `ObjectiveCompletionRequirements` (evidence presence/count, provenance restriction by `allowedEvidenceSourceTaskIds` / `allowedEvidenceCapabilities`, `requiredEvidenceTypes`, `maxEvidenceAgeMs` freshness, `requiredFindingCategories`, `optionalFindingCategories`, `requiredFacts`, `requiredFactSubjects`, `rejectDisputedFacts`). `evaluateCompletion` explicitly distinguishes task completion from objective completion, keeping objectives incomplete (`status: 'blocked'`, `isObjectiveSatisfied: false`) when required evidence, provenance, freshness, findings, or non-disputed facts are not satisfied while allowing missing optional findings.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation B`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario H & J`).
- **Verification evidence**: Verified missing evidence, unrelated-task-only evidence, contradictory/disputed required facts, and valid evidence with missing optional finding.
- **Remaining limitation**: Objectives that omit `completionRequirements` still require all tasks to complete and reject unresolved conflicts/disputed facts, without imposing arbitrary evidence minimums on non-evidence objectives.

### 2.3 Remediation C — Atomic Agent Reservation & Parallel Execution

- **Original defect**: Parallel independent tasks requiring the same capability raced between `selectBestAgent` (before async `await` boundaries) and `acquireSlot` (inside `RegistryAgentExecutor.execute`), causing slot overbooking and a non-retryable `ValidationError` that failed the orchestration even when a second idle capable agent existed.
- **Root cause**: Selection and slot reservation were split across asynchronous boundaries, and `MasterSupervisor` dispatched batches without distinguishing transient capacity saturation (`all_busy`) from missing capabilities (`none_capable`).
- **Modified files & methods**:
  - `packages/agents/src/agent-registry.ts`: `AgentReservation`, `selectAndReserveBestAgent`, `getCapabilityAvailabilityStatus`, `hasReservation`, `releaseAllReservations`, `acquireSlot`.
  - `packages/agents/src/agent-executor.ts`: `AgentExecutor.execute`, `RegistryAgentExecutor.execute`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `drivePlanExecution`, `dispatchSingleTask`, `cancelOrchestration`, `findAvailableVerificationCapability`, `collectAvailableCapabilities`.
- **Implemented correction**: Implemented synchronous atomic `selectAndReserveBestAgent` combining full capability/specialization/workload/reliability scoring with slot reservation. Replaced wave-barrier `Promise.all` with an active in-flight pool (`Map` + `Promise.race`) in `MasterSupervisor`: tasks with available agents execute concurrently, tasks whose capable agents are transiently `all_busy` remain `pending` and dispatch immediately when a slot frees, and only `none_capable` (or externally busy with zero in-flight tasks) transition to `blocked`. `RegistryAgentExecutor` honors pre-acquired reservations without double-acquiring and releases idempotently in `finally` across success, failure, timeout, policy denial, and cancellation.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation C & H`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenarios B & C`).
- **Verification evidence**: Deterministic barrier test proved two same-capability tasks overlapped concurrently across two `maxConcurrency: 1` agents while gating the dependent task (`dep.start >= max(w1.end, w2.end)`); single-agent `maxConcurrency: 1` contention queued cleanly with `peakActive === 1`, zero `ValidationError`s, and `activeTasks === 0` after completion/failure/timeout/cancellation.
- **Remaining limitation**: Reservations are in-memory per supervisor process (which aligns with single-process local-first CLI execution; `releaseAllReservations()` and durable task recovery handle process restarts).

### 2.4 Remediation D — Ancestor Lineage Normalization

- **Original defect**: `collectAncestorSignatures` hashed raw `{ requiredCapability, input }`, so root tasks with `{ objective, priorMemoryCount }` did not match replanned tasks with `{}` (or transient keys like `recommendedByTaskId`), allowing `ping-cap -> pong-cap -> ping-cap` to execute `ping-cap` twice.
- **Root cause**: Objective wrapper metadata and transient execution identifiers polluted the lineage signature hash.
- **Modified files & methods**:
  - `packages/orchestrator/planner/deterministic-planner.ts`: `normalizeTaskInputForSignature`, `computeCanonicalTaskIntentSignature`, `computeTaskSemanticSignature`, `collectAncestorSignatures`, `replan`.
- **Implemented correction**: Introduced recursive canonical input normalization stripping transient/objective wrapper metadata (`objective`, `priorMemoryCount`, `recommendedByTaskId`, `triggeredByTaskId`, `parentTaskId`, `taskId`, `requestId`, `actionId`, `timestamp`, `attempt`, etc.) while preserving all meaningful domain parameters. Both `collectAncestorSignatures` and candidate checks use `computeCanonicalTaskIntentSignature`.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation D & E`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario D`).
- **Verification evidence**: With `maxDelegationDepth: 5` and `maxReplanIterations: 5`, `ping-cap -> pong-cap -> ping-cap` executed `ping-cap` strictly once (`pingTasks.length === 1`), while materially different `ping-cap` input (`{ targetEndpoint: '/api/v2/checkout' }`) was accepted.
- **Remaining limitation**: Semantic equivalence is structural over normalized JSON inputs; natural-language paraphrases in arbitrary free-text keys cannot be equated deterministically without an LLM planner.

### 2.5 Remediation E — Semantic Plan Fingerprinting

- **Original defect**: `computePlanFingerprint` included generated `task.id`s and sorted by `task.id`, allowing semantically identical plans with newly generated IDs to bypass duplicate-plan rejection; duplicate rejections also omitted `plan_revised (accepted: false)` audit events.
- **Root cause**: Raw task identifiers were hashed directly instead of canonical DAG structure.
- **Modified files & methods**:
  - `packages/orchestrator/planner/deterministic-planner.ts`: `computePlanFingerprint`, `createPlan`, `replan`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `runObjective`, `tryApplyAdaptiveReplan`.
- **Implemented correction**: Replaced ID-based hashing with cycle-safe bottom-up structural DAG node hashing over normalized intrinsic task properties (`requiredCapability`, `preferredSpecialization`, `actionType`, `readOnly`, `requiresApproval`, `targetUrl`, `delegationDepth`, normalized `input`), sorted structural dependency edges (`depNodeHash:type`), and plan `objective`. Validated DAG cycles before fingerprinting and emitted durable `plan_revised` (`accepted: false`) events on duplicate fingerprint rejection.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation D & E`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario E`).
- **Verification evidence**: Verified identical fingerprints across renamed IDs and reordered task arrays, distinct fingerprints across changed dependency types or meaningful inputs, and rejection of both renamed duplicate plans and cyclic plans via `MasterSupervisor`.
- **Remaining limitation**: Plans with identical normalized inputs differing only in human-readable `title`/`description` intentionally share a semantic fingerprint.

### 2.6 Remediation F — Conflict Resolution Governance

- **Original defect**: `ConflictResolutionService.evaluateResultFindings` gated `needsVerification` on `params.verificationCapability !== undefined`, causing ambiguous conflicts—including exact `0.59 vs 0.59` ties—to fall through and resolve arbitrarily when no verification agent was registered.
- **Root cause**: Missing verification capability disabled ambiguity handling rather than transitioning the conflict to an explicit unresolved/verification-required state.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `ConflictRecordSchema` (`verification_required`, `unresolved`).
  - `packages/orchestrator/conflict/conflict-resolution-service.ts`: `ConflictEvaluationOutcome` (`unresolvedConflicts`), `evaluateResultFindings`.
  - `packages/orchestrator/planner/deterministic-planner.ts`: `evaluateCompletion`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `defaultCompletionEvaluation`.
- **Implemented correction**: Compared the top-scoring candidate against the highest-scoring candidate asserting a distinct value. Whenever `!isVerificationResponse && scoreMargin < 0.22` (including exact ties `0.000`), if a verification capability is registered the conflict enters `verification_pending` and emits a verification request; if unavailable, the conflict enters `verification_required` with `resolution: undefined`, preserves all competing findings/evidence/scores, never manufactures a winning fact, and blocks objective completion.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation F, G & Extra C`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario F`).
- **Verification evidence**: Verified exact `0.59 vs 0.59` tie, near tie, clear evidence-backed winner (`scoreMargin >= 0.22`), verifier-available, verifier-unavailable (`orchestration.status === 'blocked'`), and environment-scoped partition cases.
- **Remaining limitation**: The ambiguity margin threshold (`0.22`) is currently a constant policy value in `ConflictResolutionService` rather than per-application configurable.

### 2.7 Remediation G & Additional C — Prevent Premature Fact Overwrite & Authoritative Fact Governance

- **Original defect**: `MasterSupervisor` called `sharedContextService.enrichFromTaskResult` before `conflictService.evaluateResultFindings`, allowing Agent B's unverified claim to overwrite Agent A's fact last-write-wins while a conflict was still `verification_pending`. Facts also lacked explicit governance lifecycle states.
- **Root cause**: Execution ordering mutated facts prior to conflict detection, and `SharedContextFact` only checked `provenance.sourceType !== 'conflict_resolution'`.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `FactStatusSchema` (`observed`, `verified`, `disputed`, `authoritative`), `CompetingFactClaimSchema`, `FactRevisionEntrySchema`, `SharedContextFactSchema`, `ControlledSharedContextView` (`authoritativeFacts`, `disputedFacts`).
  - `packages/orchestrator/context/shared-context-service.ts`: `createContext`, `enrichFromTaskResult`, `applyConflictResolution`, `buildControlledViewForTask`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `drivePlanExecution`.
- **Implemented correction**: Reordered `drivePlanExecution` to evaluate conflicts **before** enriching `SharedContextService`, passing `unresolvedConflicts` and `resolvedConflicts` into `enrichFromTaskResult`. Enforced the 4-state fact lifecycle (`observed`, `verified`, `disputed`, `authoritative`) with full `history` and deduplicated `competingClaims`. Contradictory claims preserve the original value and mark the fact `disputed` without overwriting; unverified/disputed claims can never overwrite `authoritative` facts; `applyConflictResolution` is the sole pathway promoting a disputed claim to `authoritative`. `ControlledSharedContextView` exposes `authoritativeFacts` and `disputedFacts` distinctly.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation F, G & Extra C`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario G`).
- **Verification evidence**: Inspected context live inside the verification agent while `verification_pending` — confirmed `status === 'disputed'`, original Agent A value `true` preserved, both competing claims present, and `authoritative` promotion only after conflict resolution with `history.length >= 2`.
- **Remaining limitation**: Corroboration (`observed -> verified`) currently uses canonical JSON equality across distinct tasks; semantic equivalence of structurally distinct object values is not inferred.

### 2.8 Remediation H — Agent Telemetry Correctness

- **Original defect**: `RegistryAgentExecutor.execute` called `recordExecutionOutcome(..., validatedResult.status === 'completed')`, wrongly penalizing agents as execution failures when returning legitimate `blocked` or `needs_approval` collaborative statuses.
- **Root cause**: Boolean success tracking collapsed non-completed statuses into failures.
- **Modified files & methods**:
  - `packages/agents/src/agent-registry.ts`: `AgentExecutionOutcomeKind`, `RegisteredAgentMetadata`, `recordExecutionOutcome`, `toMetadata`.
  - `packages/agents/src/agent-executor.ts`: `mapStatusToOutcomeKind`, `RegistryAgentExecutor.execute`.
- **Implemented correction**: Extended telemetry with explicit counters (`completedTasksCount`, `blockedTasksCount`, `approvalRequiredTasksCount`, `failedTasksCount`, `timedOutTasksCount`, `cancelledTasksCount`) while keeping `recordExecutionOutcome(id, cap, boolean)` backward-compatible. `blocked`, `needs_approval`, and `cancelled` never increment `failedTasksCount` or `failuresByCapability`; `failed` and `timeout` accurately record failure telemetry. Added clean pre-abort and mid-flight cancellation handling via `APE_EXECUTION_CANCELLED`.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Remediation C & H`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario H & J`).
- **Verification evidence**: Verified all 6 statuses individually at unit level and `blocked` + `needs_approval` end-to-end through `MasterSupervisor`.
- **Remaining limitation**: Telemetry counters remain in-memory per `AgentRegistry` instance (persisted per-run outcomes live in `.ape/state/executions/`).

### 2.9 Remediation I — Recovery Metadata

- **Original defect**: `OrchestrationRecord` did not persist `environment` (dropping it on `resumeOrchestration`), and `resumeOrchestration` emitted no recovery event into `OrchestrationEventStore`.
- **Root cause**: `environment` was only passed transiently into `drivePlanExecution`, and the return value of `recoverInterruptedTasks` was discarded.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `OrchestrationRecordSchema` (`environment`, `completionRequirements`), `OrchestrationPlanSchema` (`environment`, `completionRequirements`), `OrchestrationEventTypeSchema` (`task_recovered`).
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `runObjective`, `resumePlan`, `resumeOrchestration`, `recordRecoveryEvents`.
- **Implemented correction**: Persisted `environment` and `completionRequirements` on `OrchestrationRecord` and `OrchestrationPlan`, restored both on `resumeOrchestration` / `resumePlan`, and emitted durable `task_recovered` events recording `taskId`, `outcome` (`requeued | exhausted`), `attempts`, `lastCheckpointId`, `checkpointStepName`, and `restoredEnvironment`.
- **Regression tests**: `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario I`).
- **Verification evidence**: 3-task crash recovery across a fresh `MasterSupervisor` instance verified `calls = { t1: 1, t2: 2, t3: 1 }`, `t2` received `cp-halfway` and `environment === 'staging'`, `t3` ran strictly after `t2` with restored shared facts, and `task_recovered` event was durably persisted.
- **Remaining limitation**: Recovery of orchestrations created before P1.1 without an `environment` field defaults gracefully to `undefined`.

### 2.10 Additional Finding A — Terminal Task Dependency Corruption

- **Original defect**: If a terminal (`completed`, `failed`, or `cancelled`) task emitted an `investigationRequest` with `blocksCurrentTask: true`, `DeterministicPlannerAdapter.replan` and `TaskStateManager.addDependencies` silently mutated the terminal task with a `must_complete` dependency and `blockedReasonType: 'awaiting_investigation'`.
- **Root cause**: Neither `replan` nor `addDependencies` validated terminal task lifecycle status before attaching blocking dependencies.
- **Modified files & methods**:
  - `packages/orchestrator/recovery/task-state-manager.ts`: `addDependencies`.
  - `packages/orchestrator/planner/deterministic-planner.ts`: `replan`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `tryApplyAdaptiveReplan`, `drivePlanExecution`.
- **Implemented correction**: `TaskStateManager.addDependencies` throws `InvalidStateTransitionError` for `completed`, `failed`, or `cancelled` tasks. `DeterministicPlannerAdapter.replan` throws `ValidationError` if any `investigationRequest` sets `blocksCurrentTask: true` for a terminal task/result. `MasterSupervisor.tryApplyAdaptiveReplan` catches planner/DAG/terminal-mutation rejections, preserves the terminal task unmodified, and records a durable `plan_revised` (`accepted: false`) audit event.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Extra A`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Extra A End-to-End`).
- **Verification evidence**: Verified rejection on `completed` and `failed` tasks (both unit and end-to-end) and clean acceptance on `blocked` and `running` tasks.
- **Remaining limitation**: None for terminal lifecycle invariants.

### 2.11 Additional Finding B — Evidence Identifier Collision

- **Original defect**: `SharedContextService.enrichFromTaskResult` used `evidenceById.set(ev.id, ev)`, silently overwriting an earlier agent's evidence when a second agent submitted a different payload reusing the same evidence ID.
- **Root cause**: Blind `Map.set` overwrite without payload or owner comparison.
- **Modified files & methods**:
  - `packages/shared/src/contracts.ts`: `QuarantinedEvidenceEntrySchema`, `SharedContextDocumentSchema` (`quarantinedEvidence`), `OrchestrationEventTypeSchema` (`evidence_collision`).
  - `packages/orchestrator/context/shared-context-service.ts`: `enrichFromTaskResult`.
  - `packages/orchestrator/supervisor/master-supervisor.ts`: `drivePlanExecution`.
- **Implemented correction**: Validated evidence ID uniqueness during enrichment: identical payloads from the same owner are preserved idempotently, while conflicting payloads or duplicate IDs from different tasks never overwrite the original record and are deterministically quarantined in `doc.quarantinedEvidence` with full provenance (`incomingTaskId`, `incomingAgentId`, `reason`, `recordedAt`), emitting an `evidence_collision` event.
- **Regression tests**: `tests/unit/p1-1-remediation.test.ts` (`Extra B`) and `tests/integration/p1-1-adversarial-reacceptance.test.ts` (`Scenario A`).
- **Verification evidence**: Verified original evidence preserved intact (`summary`, `sha256`, `sourceTaskId`, `sourceAgentId`), colliding payload quarantined deterministically without duplication on retry, and `evidence_collision` event emitted.
- **Remaining limitation**: Quarantined evidence requires operator or specialist inspection if manual reconciliation is desired.

---

## 3. Verification Execution Evidence

All five mandatory verification commands were executed cleanly after final edits:

| Command                 | Result   | Details                                                                                                                                                      |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm run format:check` | **PASS** | All matched files conform to Prettier style                                                                                                                  |
| `pnpm run lint`         | **PASS** | 0 errors, 0 warnings across all packages, apps, and tests                                                                                                    |
| `pnpm run typecheck`    | **PASS** | Strict TypeScript (`strict`, `noImplicitAny`, `strictNullChecks`) clean across all 7 workspace projects + `tsconfig.tests.json`                              |
| `pnpm run build`        | **PASS** | All 7 workspace projects compiled cleanly                                                                                                                    |
| `pnpm run test`         | **PASS** | **11 test files passed (11), 53 tests passed (53), 0 failures** (all 23 Sprint 0 tests + all 13 P1 tests + 17 new P1.1 unit & adversarial integration tests) |

### Test Suite Breakdown (`vitest run`)

- `tests/architecture/architecture-boundaries.test.ts` — 4 passed
- `tests/unit/agent-registry-and-policy.test.ts` — 2 passed
- `tests/unit/memory.test.ts` — 6 passed
- `tests/unit/task-state-and-graph.test.ts` — 4 passed
- `tests/unit/p1-selection-context-conflict.test.ts` — 4 passed
- `tests/unit/p1-1-remediation.test.ts` — 7 passed _(new P1.1 unit regression suite)_
- `tests/integration/cli.test.ts` — 3 passed
- `tests/integration/orchestrator-and-recovery.test.ts` — 4 passed
- `tests/integration/p1-cli.test.ts` — 2 passed
- `tests/integration/p1-dynamic-orchestrator.test.ts` — 7 passed
- `tests/integration/p1-1-adversarial-reacceptance.test.ts` — 10 passed _(new P1.1 adversarial reacceptance suite covering Scenarios A–J + Extra A & B)_

---

## 4. Audit Reacceptance Status

Every blocking (P0), high-priority (P1), medium-priority (P2), and follow-up finding documented in `docs/releases/APE_P1_ARCHITECTURE_ACCEPTANCE_AUDIT.md` has been **remediated in source code, verified with dedicated non-false-positive unit and adversarial end-to-end integration tests, and checked against all formatting, linting, strict typechecking, build, and architecture boundary gates**.

P1.1 is ready for **independent reacceptance audit** prior to any P2 gate decision.
