# APE P1 — Independent Architecture Acceptance Audit

- **Audit Date**: 2026-12-18
- **Audit Mode**: Read-only, code-level + empirical runtime verification (zero source or test files modified)
- **Scope**: P1 Dynamic Master Orchestrator & Agent Collaboration (`@ape/orchestrator`, `@ape/agents`, `@ape/policy`, `@ape/shared`, `tests/`)
- **Overall P2 Gate Decision**: **NOT APPROVED — HOLD FOR P1 REMEDIATION**

---

## 1. Executive Summary

| Scenario                                   | Verdict                 | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scenario 1: Genuine dynamic delegation** | **FAIL**                | Dynamic task creation via `investigationRequests`, dependency wiring, persistence, and unblocking work, **but** controlled shared context leaks unrelated parallel evidence (`shared-context-service.ts:366-368`), `evaluateCompletion` ignores resulting evidence (`deterministic-planner.ts:342-406`), `RegistryAgentExecutor` misclassifies collaborative `blocked` responses as agent failures (`agent-executor.ts:84-88`), and `investigationRequests` has zero test coverage.                                         |
| **Scenario 2: Parallel agent execution**   | **FAIL**                | Independent tasks with distinct capabilities run concurrently and dependent tasks wait as required, **but** concurrent tasks requiring the **same capability** hit a critical slot-overbooking race between `selectBestAgent` and `acquireSlot` (`master-supervisor.ts:593-605, 979` + `agent-executor.ts:48`), throwing a non-retryable `ValidationError` and failing the orchestration even when a second idle capable agent is registered.                                                                               |
| **Scenario 3: Replanning integrity**       | **FAIL**                | Cyclic DAG rejection and `maxReplanIterations` enforcement work, **but** ancestor lineage (`collectAncestorSignatures`, `deterministic-planner.ts:654-675`) fails on `A -> B -> A` because root tasks include `{ objective, priorMemoryCount }` in `input` while replanned tasks do not (allowing `ping -> pong -> ping` to re-execute `ping-cap`), and `computePlanFingerprint` hashes `task.id` (`deterministic-planner.ts:47-57`) so semantically duplicate plans with newly generated IDs bypass fingerprint rejection. |
| **Scenario 4: Recovery integrity**         | **PASS (with caveats)** | All 5 core runtime recovery invariants (completed tasks skipped, interrupted task + checkpoint recovered, shared context restored, pending downstream dependencies evaluated, consistent final state) verified empirically on a 3-task crash chain. Caveats: `OrchestrationRecord` drops `environment` across `resumeOrchestration`, no recovery event is recorded in `OrchestrationEventStore`, and existing automated tests only cover 1-task P1 recovery.                                                                |
| **Scenario 5: Evidence integrity**         | **FAIL**                | Both competing findings and evidence are retained and ambiguous conflicts dispatch a verification task when `finding-verification` is registered, **but** when no verification capability is available, exact score ties (`0.59 vs 0.59`) are arbitrarily marked `status: "resolved"` (`conflict-resolution-service.ts:188-245`), and `SharedContextDocument.facts` mutates last-write-wins before conflict detection runs (`master-supervisor.ts:615-640`).                                                                |

---

## 2. Exact Source Files & Methods Inspected

| Component                     | Source File                                                     | Key Methods / Symbols Inspected                                                                                                                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MasterSupervisor`            | `packages/orchestrator/supervisor/master-supervisor.ts`         | `runObjective`, `resumePlan`, `resumeOrchestration`, `cancelOrchestration`, `getOrchestrationState`, `drivePlanExecution`, `tryApplyAdaptiveReplan`, `dispatchSingleTask`, `defaultCompletionEvaluation`, `findAvailableVerificationCapability`, `validateAndCheckPlan` |
| `PlannerAdapter`              | `packages/orchestrator/planner/planner-adapter.ts`              | `PlannerAdapter`, `PlanCreationRequest`, `ReplanRequest`, `PlanCompletionEvaluationRequest`, `PlanTaskBlueprint`                                                                                                                                                        |
| `DeterministicPlannerAdapter` | `packages/orchestrator/planner/deterministic-planner.ts`        | `computeTaskSemanticSignature`, `computePlanFingerprint`, `createPlan`, `replan`, `evaluateCompletion`, `buildFromBlueprints`, `buildFromCapabilityWaves`, `buildAdaptiveWaveTasks`, `collectAncestorSignatures`                                                        |
| `AgentRegistry`               | `packages/agents/src/agent-registry.ts`                         | `register`, `listAgents`, `findByCapability`, `selectBestAgent`, `recordExecutionOutcome`, `acquireSlot`, `validateTaskContract`, `validateResultContract`, `scoreCandidate`, `computeEffectiveAvailability`                                                            |
| `RegistryAgentExecutor`       | `packages/agents/src/agent-executor.ts`                         | `execute`                                                                                                                                                                                                                                                               |
| `SharedContextService`        | `packages/orchestrator/context/shared-context-service.ts`       | `createContext`, `getContext`, `enrichFromTaskResult`, `applyConflictResolution`, `buildControlledViewForTask`, `collectTransitiveUpstreamIds`                                                                                                                          |
| `ConflictResolutionService`   | `packages/orchestrator/conflict/conflict-resolution-service.ts` | `evaluateResultFindings`, `attachVerificationTask`, `listConflicts`, `scoreCandidates`, `hasIntraEnvironmentContradiction`, `resolveFindingEvidence`                                                                                                                    |
| `TaskGraph`                   | `packages/orchestrator/task-graph/task-graph.ts`                | `validateTaskDag`, `topologicalSortTasks`, `evaluateTaskGraph`                                                                                                                                                                                                          |
| `TaskStateManager`            | `packages/orchestrator/recovery/task-state-manager.ts`          | `createTask`, `transitionTask`, `addDependencies`, `approveTask`, `recordCheckpoint`, `recoverInterruptedTasks`                                                                                                                                                         |
| `CheckpointManager`           | `packages/orchestrator/recovery/checkpoint-manager.ts`          | `saveCheckpoint`, `getCheckpoint`, `listCheckpoints`, `getLatestCheckpoint`                                                                                                                                                                                             |
| `OrchestrationEventStore`     | `packages/orchestrator/events/event-store.ts`                   | `record`, `list`, `readEventsUnlocked`                                                                                                                                                                                                                                  |
| `PolicyEngine` (supporting)   | `packages/policy/src/policy-engine.ts`                          | `evaluateTask`, `evaluatePlan`, `assertPlanAllowed`, `assertOrchestrationDurationAllowed`                                                                                                                                                                               |

---

## 3. Baseline Test Suite Execution Evidence

Command executed: `pnpm run test` (`vitest run`) — **9 test files passed, 36 tests passed (0 failures, duration 11.58s)**:

- `tests/architecture/architecture-boundaries.test.ts` (4 tests) — PASS
- `tests/unit/agent-registry-and-policy.test.ts` (2 tests) — PASS
- `tests/unit/memory.test.ts` (6 tests) — PASS
- `tests/unit/task-state-and-graph.test.ts` (4 tests) — PASS
- `tests/unit/p1-selection-context-conflict.test.ts` (4 tests) — PASS
- `tests/integration/cli.test.ts` (3 tests) — PASS
- `tests/integration/orchestrator-and-recovery.test.ts` (4 tests) — PASS
- `tests/integration/p1-cli.test.ts` (2 tests) — PASS
- `tests/integration/p1-dynamic-orchestrator.test.ts` (7 tests) — PASS

In addition, read-only runtime acceptance probes were executed against the compiled `packages/*/dist/` builds in isolated OS temp directories (subsequently deleted) to test edge cases not covered by the existing suite.

---

## 4. Detailed Scenario-by-Scenario Audit

### Scenario 1: Genuine Dynamic Delegation — **FAIL**

#### Criteria Verification

1. **Orchestrator receives structured investigation request**: **PASS** — `MasterSupervisor.drivePlanExecution` (`master-supervisor.ts:673-684`) checks `result.investigationRequests?.length > 0` for both `completed` and `blocked` statuses and invokes `tryApplyAdaptiveReplan`.
2. **Genuinely new task created dynamically**: **PASS** — `DeterministicPlannerAdapter.replan` (`deterministic-planner.ts:249-260`) creates `plan-<id>-replan-1-1` (`delegationDepth: 1`, `parentTaskId: triggeringTask.id`) and `MasterSupervisor.tryApplyAdaptiveReplan` (`master-supervisor.ts:890-929`) persists it via `taskStateManager.createTask`.
3. **Not part of original hardcoded plan**: **PASS** — Initial plan contained only 1 task (`plan-a751834e-task-1`, `api-audit`); dynamic specialist task (`plan-a751834e-replan-1-1`, `session-disc`) was inserted at runtime.
4. **Capability-based agent selection occurs**: **PASS** — `dispatchSingleTask` (`master-supervisor.ts:979`) calls `agentRegistry.selectBestAgent(task)`, selecting `spec-ag` for `session-disc`.
5. **Dependencies correctly attached**: **PASS** — `replan` (`deterministic-planner.ts:305-319`) and `tryApplyAdaptiveReplan` (`master-supervisor.ts:942-947`) attach `plan-a751834e-replan-1-1` (`must_complete`) to `plan-a751834e-task-1` with `blockedReasonType: 'awaiting_investigation'`.
6. **Specialist receives controlled shared context**: **FAIL** — While `relevantMemory` properly isolates by `applicationId` (`["app1"]`, excluding `app2`), `SharedContextService.buildControlledViewForTask` (`shared-context-service.ts:366-368`) contains an evidence scoping bug:
   ```ts
   const scopedEvidence = doc.evidence.filter(
     (ev) => referencedEvidenceIds.has(ev.id) || upstreamSet.size > 0,
   );
   ```
   Whenever a task has **any** upstream dependency (`upstreamSet.size > 0`), `|| upstreamSet.size > 0` evaluates to `true` for **every** evidence object in `doc.evidence`. In our read-only probe, downstream task `tDown` (depending only on `tA`) received `leakedEvidenceIds: ["ev-A", "ev-UNRELATED"]` from unrelated parallel task `tUnrel`.
7. **Specialist returns new evidence**: **PASS** — `ev-tok` (`http_observation`) returned and validated by `AgentResultSchema`.
8. **Evidence persisted**: **PASS** — Verified directly on disk in `.ape/state/executions/context-orch-s1.json` (`diskEv: ["ev-tok", "ev-done"]`).
9. **Original blocked task resumes**: **PASS** — `TaskGraph.evaluate` (`task-graph.ts:148-195`) unblocked `plan-a751834e-task-1`, `MasterSupervisor` emitted `task_unblocked`, and `init-ag` ran a second time (`calls: 2`) reading `sessionToken = "tok-xyz"` from `sharedContext.facts`.
10. **Final objective completion evaluated using resulting evidence**: **FAIL** — `DeterministicPlannerAdapter.evaluateCompletion` (`deterministic-planner.ts:342-406`) accepts `sharedContext` in `PlanCompletionEvaluationRequest`, **but never inspects `sharedContext.evidence`, `sharedContext.findings`, or `sharedContext.facts`**. It checks only `completed.length === tasks.length` and `pendingConflicts.length === 0`, interpolating `sharedContext?.version` into a message string. Tasks completing with zero evidence still evaluate to `isObjectiveSatisfied: true`.

#### Additional Defect Found in Scenario 1

- **False Failure Penalty on Collaborative Blockers** (`packages/agents/src/agent-executor.ts:84-88`):
  `RegistryAgentExecutor.execute` records `succeeded = (validatedResult.status === 'completed')`. In our probe, `init-ag` cleanly returned `status: 'blocked'` with an `investigationRequest`, yet `registry.getAgent('init-ag')` recorded `failedTasksCount: 1` and `capabilityFailureCounts: { "api-audit": 1 }`, permanently penalizing a healthy collaborating agent's selection score by `-35` points per investigation request.
- **Completed-Task `blocksCurrentTask: true` Corruption** (`packages/orchestrator/planner/deterministic-planner.ts:249-259, 305-319`): If a task returns `status: 'completed'` with an `investigationRequest` where `blocksCurrentTask: true`, `replan` appends a `must_complete` dependency and `blockedReasonType: 'awaiting_investigation'` onto an already terminal `completed` task.

#### Existing Test Coverage vs. False Positives

- `tests/integration/p1-dynamic-orchestrator.test.ts` — `"collaboratively resolves missing accountId blocker by spawning exploration agent, enriching context, and re-dispatching blocked task"` exercises `blockers` + `missingInformation`, **not `investigationRequests`**. Zero tests in the repository cover `investigationRequests`.
- `tests/unit/p1-selection-context-conflict.test.ts` — `"creates, enriches, versions, validates, and scopes SharedContextService views..."` gave `taskUnrelated` `evidence: []` and never asserted `scopedView.evidence`, producing a **false-positive pass** that hid the `|| upstreamSet.size > 0` evidence leak.

---

### Scenario 2: Parallel Agent Execution — **FAIL**

#### Runtime Probe Evidence

- **Distinct capabilities (`[['cap-a', 'cap-b'], ['cap-c']]`)**:
  - `cap-a`: `start = 1797572456725`, `end = 1797572456825` (100ms)
  - `cap-b`: `start = 1797572456742`, `end = 1797572456833` (91ms)
  - **Concurrent overlap**: `83ms` (`min(endA, endB) - max(startA, startB) = 83ms > 0`)
  - `cap-c` (dependent on both): `start = 1797572457231`, `end = 1797572457263` -> `cap-c.start >= max(cap-a.end, cap-b.end)` = **`true`** (dependent task did not execute prematurely).
- **Same capability on two parallel tasks (`p1`, `p2` requiring `'shared-cap'`, with two idle agents `sc-1` and `sc-2`, each `maxConcurrency: 1`)**:
  - `s2_sameCapStatus`: **`"failed"`**
  - `plan-6bf60b7b-task-1`: `status: "completed"`, `agent: "sc-1"`
  - `plan-6bf60b7b-task-2`: **`status: "failed"`, `err: "Agent \"sc-1\" is not currently available"`**

#### Root Cause (Critical Concurrency Race)

In `MasterSupervisor.drivePlanExecution` (`master-supervisor.ts:593-605`), `Promise.all(batch.map((task) => this.dispatchSingleTask(...)))` starts all tasks in the batch concurrently. Inside `dispatchSingleTask`:

1. `agentRegistry.selectBestAgent(task)` (`master-supervisor.ts:979`) runs synchronously before any slot is acquired.
2. Multiple `await` operations execute (`eventStore.record` at line 997, `taskStateManager.transitionTask` at line 1039, `eventStore.record` at line 1043, `getLatestCheckpoint` at line 1054, `buildControlledViewForTask` at line 1058).
3. `agentRegistry.acquireSlot(agentId)` is NOT invoked until `RegistryAgentExecutor.execute` (`agent-executor.ts:48`).
4. Both parallel tasks therefore select the highest-scoring agent (`sc-1`), even though `sc-2` is idle and capable. When Task 2 reaches `acquireSlot('sc-1')`, `AgentRegistry.acquireSlot` (`agent-registry.ts:335-340`) throws `ValidationError`.
5. `MasterSupervisor.dispatchSingleTask` (`master-supervisor.ts:1213-1215`) classifies **every** `ValidationError` as `isPermanentlyInvalid = true`, suppressing retry and reassignment and failing the entire orchestration.

#### Minor Architectural Limitation

- `drivePlanExecution` uses wave-barrier batching (`await Promise.all(batch.map(...))`), so a fast branch cannot schedule its own downstream dependent until the slowest sibling in the same batch completes.

#### Existing Test Coverage vs. False Positives

- `tests/integration/p1-dynamic-orchestrator.test.ts` — `"decomposes objectives into parallel waves and executes independent tasks concurrently"` only tests two **distinct** capabilities (`surface-scan-a`, `surface-scan-b`) on two distinct agents, masking the same-capability concurrency crash; it also never asserts `correlator.start >= max(scanA.end, scanB.end)` (only checking `sawBothFacts === true`).

---

### Scenario 3: Replanning Integrity — **FAIL**

#### Criteria Verification

1. **Cyclic dependencies rejected**: **PASS** — `TaskGraph.validateDag` (`task-graph.ts:64-99`) detects cycles via 3-color DFS and self-dependency checks. In our custom cyclic-planner probe, `MasterSupervisor.tryApplyAdaptiveReplan` (`master-supervisor.ts:865-885`) rejected the cyclic replan (`"Rejected replan: Circular task dependency detected: plan-fd99875d-task-1 -> plan-fd99875d-c1 -> plan-fd99875d-task-1"`), emitted `plan_revised` with `accepted: false`, and left persisted task state clean.
2. **Replanning limits enforced**: **PASS** — Enforced both in `MasterSupervisor.tryApplyAdaptiveReplan` (`master-supervisor.ts:827`) and `PolicyEngine.evaluatePlan` (`policy-engine.ts:244`).
3. **Unchanged failed/blocked plan cannot loop indefinitely**: **PASS** — Failed tasks do not trigger `hasCollaborationTriggers` (`master-supervisor.ts:673-684`), and blocked tasks whose replan yields no new tasks remain `blockedReasonType: 'manual'`, causing `TaskGraph.evaluate` to settle cleanly with `eligibleTasks: []`.
4. **Duplicate plans rejected**: **PARTIAL / GAP** — In our duplicate-planner probe returning the same task IDs, `MasterSupervisor.tryApplyAdaptiveReplan` (`master-supervisor.ts:853-861`) rejected the duplicate via `computePlanFingerprint` (`"Prevented duplicate/cyclic plan revision fingerprint (63f1ef4db7b4)..."`). **However**:
   - `computePlanFingerprint` (`deterministic-planner.ts:47-57`) includes `id: t.id`. Any planner returning a semantically identical task graph with freshly generated task IDs produces a different SHA-256 fingerprint and bypasses duplicate-plan detection.
   - Duplicate fingerprint rejection does not emit a `plan_revised` (`accepted: false`) audit event in `OrchestrationEventStore`.
5. **Ancestor lineage respected**: **FAIL** — In our empirical `ping -> pong -> ping` probe with generous limits (`maxReplanIterations: 5`, `maxDelegationDepth: 5`), the executed task sequence was:
   `[{ cap: "ping-cap", depth: 0 }, { cap: "pong-cap", depth: 1 }, { cap: "ping-cap", depth: 2 }]`.
   **Why**: Root task `ping-cap` (`depth: 0`) was created with `input: { objective: "Lineage cycle", priorMemoryCount: 0 }`, whereas `pong` recommended `ping-cap` with `input: {}`. `collectAncestorSignatures` (`deterministic-planner.ts:654-675`) hashes `{ requiredCapability, input }`, so the root ancestor signature did **not** match, allowing `ping-cap` to run a second time! Moreover, any task varying a single input field (e.g., `{ fromTask: task.id }`) bypasses `ancestorSignatures` completely until `maxDelegationDepth` or `maxReplanIterations` halts the loop.

#### Existing Test Coverage vs. False Positives

- `tests/integration/p1-dynamic-orchestrator.test.ts` — `"enforces maxDelegationDepth, maxReplanIterations, maxOrchestrationDurationMs, and prevents infinite A <-> B delegation loops"` contains a **false-positive assertion**: it set `maxDelegationDepth: 2` and `maxReplanIterations: 2` and asserted `ping-cap` count `toBeLessThanOrEqual(2)` (line 703), masking the fact that `ping-cap` actually ran twice and was halted by the depth/replan ceiling rather than ancestor lineage!
- No integration test in `tests/` exercises cyclic replan rejection or duplicate-plan fingerprint rejection through `MasterSupervisor`.

---

### Scenario 4: Recovery Integrity — **PASS (with caveats)**

#### Runtime Probe Evidence (3-Task Chain: `T1 completed` -> `T2 crashed running + checkpoint` -> `T3 pending`)

Executed across a simulated process restart (new `MasterSupervisor` + new `TaskStateManager` instance reading `.ape/` from disk):

- `s4_status`: **`"completed"`**
- `s4_calls`: **`{ t1: 1, t2: 2, t3: 1 }`**
  - Completed `T1` was **not** re-executed (`calls.t1 === 1`).
  - Interrupted `T2` recovered from `running -> pending` via `TaskStateManager.recoverInterruptedTasks` (`task-state-manager.ts:463-502`), received latest checkpoint `s4_t2Chk: "cp-50"` via `CheckpointManager.getLatestCheckpoint`, and completed on attempt 2.
- Shared context restored:
  - Recovered `T2` received `s4_t2Fact: "val-1"` (persisted by `T1` before crash).
  - Downstream `T3` received `s4_t3Facts: { t1: "val-1", t2: "val-2" }`.
- Pending dependency `T3` evaluated after `T2` completed, ran once, and orchestration settled cleanly as `"completed"`.

#### Architectural Gaps & Caveats Identified

1. **Lost `environment` Across Resume** (`packages/shared/src/contracts.ts` `OrchestrationRecordSchema` & `master-supervisor.ts:216-230, 395-403`): In our probe, `s4_t2EnvBefore` was `"staging"`, while after `resumeOrchestration`, `s4_t2EnvAfter` was `undefined`. Because `OrchestrationRecord` does not persist `environment`, resumed conflict evaluations fall back to `'default'`, which can spuriously classify post-crash vs. pre-crash findings as `environment_scoped` instead of detecting a true same-environment contradiction.
2. **Missing Recovery Event in `OrchestrationEventStore`** (`master-supervisor.ts:366-369`): `resumeOrchestration` runs `recoverInterruptedTasks(...)` without emitting any recovery event to the durable event log.
3. **Weak Existing Automated Test Coverage**:
   - `tests/integration/p1-dynamic-orchestrator.test.ts:840-919` tests P1 crash recovery on a **single-task** plan (no completed upstream task, no pending downstream task, no restored shared context check).
   - `tests/integration/orchestrator-and-recovery.test.ts:155-272` tests a 2-task Sprint 0 `resumePlan` with manually seeded tasks (no completed upstream task and no shared context verification).

---

### Scenario 5: Evidence Integrity — **FAIL**

#### Criteria Verification

1. **Both competing findings and evidence remain available**: **PASS** — `ConflictResolutionService` (`conflict-resolution-service.ts:106-114, 159, 202, 231`) appends all observations and retains every candidate + evidence array inside `competingCandidates`; `SharedContextDocument.findings` and `evidence` append findings and preserve evidence entries.
2. **Ambiguous conflicts dispatch a verification task when verifier capability exists**: **PASS** — Verified in `tests/integration/p1-dynamic-orchestrator.test.ts:307-436` (`"detects contradictory endpoint auth findings, dynamically dispatches verification agent, preserves both claims, and records resolution"`) and `tests/unit/p1-selection-context-conflict.test.ts:294-398`.
3. **Ambiguous conflicts do NOT fall back to arbitrary resolution**: **FAIL** — Look at `ConflictResolutionService.evaluateResultFindings` (`conflict-resolution-service.ts:187-245`):
   ```ts
   const needsVerification =
     !isVerificationResponse &&
     existingConflict?.verificationTaskId === undefined &&
     scoreMargin < 0.22 &&
     params.verificationCapability !== undefined;
   ```
   When `scoreMargin < 0.22` (ambiguous) and `params.verificationCapability === undefined` (no verification agent registered), `needsVerification` becomes `false` and execution falls through to lines 220-245, **arbitrarily picking candidate `top` and marking the conflict `status: "resolved"`**!
   - **Empirical proof from our read-only probe (`SCENARIO_4_AND_5`)**:
     - Agent A (`requiresAuth = true`) score: **`0.59`**
     - Agent B (`requiresAuth = false`) score: **`0.59`** (exact `0.000` tie!)
     - Outcome: `s5_conflictStatus: "resolved"`, `s5_method: "evidence_and_freshness_score"`, `s5_winner: "fa"`, `s5_tieStatus: "completed"`!
4. **Premature Last-Write-Wins Overwrite in `SharedContextDocument.facts`**: **FAIL** — In `MasterSupervisor.drivePlanExecution` (`master-supervisor.ts:615-640`), `sharedContextService.enrichFromTaskResult` runs **before** `conflictService.evaluateResultFindings`. In `shared-context-service.ts:193`, any new claim overwrites `facts[claimKey]` whenever `existingFact?.provenance.sourceType !== 'conflict_resolution'`. Thus, while a conflict is in `verification_pending`, `SharedContextDocument.facts` silently presents the second agent's unverified claim as the current fact with no conflict indicator.
5. **Minor Evidence ID Collision Risk** (`shared-context-service.ts:205-210`): `evidenceById.set(ev.id, ev)` silently overwrites an earlier evidence reference in `SharedContextDocument.evidence` if two agents emit the same `evidence.id`.

#### Existing Test Coverage vs. False Positives

- Both existing conflict tests (`p1-selection-context-conflict.test.ts:294-398` and `p1-dynamic-orchestrator.test.ts:307-436`) always passed `verificationCapability: 'finding-verification'` / registered `evidence-verifier-test-agent`, never testing ambiguous conflicts without a verifier or checking `SharedContextDocument.facts` while a conflict is `verification_pending`.

---

## 5. Summary of Architectural Gaps & Required Remediation Before P2

| Priority | Severity     | File & Location                                                                                                                      | Required Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0**   | **Critical** | `packages/orchestrator/supervisor/master-supervisor.ts:593-605, 979` + `packages/agents/src/agent-registry.ts` / `agent-executor.ts` | Reserve an agent concurrency slot atomically during selection (or select sequentially with slot reservation before `Promise.all` execution, queuing overflow tasks for the next tick) so parallel tasks sharing a capability distribute across idle capable agents and never throw `ValidationError: Agent "..." is not currently available`.                                                                                                                                         |
| **P0**   | **High**     | `packages/orchestrator/conflict/conflict-resolution-service.ts:187-245` & `master-supervisor.ts:615-670`                             | Never arbitrarily resolve an ambiguous conflict (`scoreMargin < 0.22`) when `verificationCapability` is absent—keep it in `status: 'detected'` / `'verification_pending'` (unresolved/blocked for operator/verification). Run conflict detection before mutating `SharedContextDocument.facts` (or mark disputed facts as unresolved until resolved).                                                                                                                                 |
| **P0**   | **High**     | `packages/orchestrator/context/shared-context-service.ts:366-368`                                                                    | Remove `                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |     | upstreamSet.size > 0`from`scopedEvidence`filtering and track evidence provenance by`sourceTaskId` so downstream tasks receive ONLY evidence produced by or referenced by their transitive upstream dependencies/child investigations. |
| **P1**   | **High**     | `packages/orchestrator/planner/deterministic-planner.ts:47-57, 149-158, 654-675`                                                     | Fix `collectAncestorSignatures` to detect capability-level ancestor cycles independent of root `{ objective, priorMemoryCount }` wrapper keys (and guard capability repetition in the ancestor chain), and make `computePlanFingerprint` structural (canonicalizing dependency topology + capabilities rather than raw generated `task.id`s). Emit `plan_revised (accepted: false)` on duplicate rejection.                                                                           |
| **P1**   | **Medium**   | `packages/orchestrator/planner/deterministic-planner.ts:342-406`                                                                     | Update `evaluateCompletion` so completion evaluation genuinely validates evidence/context integrity (e.g., unresolved `detected`/`verification_pending` conflicts, evidence presence/backing where required) rather than only counting `completed` task statuses.                                                                                                                                                                                                                     |
| **P1**   | **Medium**   | `packages/agents/src/agent-executor.ts:84-88`                                                                                        | Only treat `status === 'failed'` (or thrown errors) as execution failures in `recordExecutionOutcome`; do not penalize agents for legitimate collaborative `status: 'blocked'` or `status: 'needs_approval'` returns.                                                                                                                                                                                                                                                                 |
| **P2**   | **Medium**   | `packages/shared/src/contracts.ts`, `packages/orchestrator/supervisor/master-supervisor.ts:216-230, 366-403`                         | Persist `environment` on `OrchestrationRecord` so `resumeOrchestration` restores it faithfully; emit a recovery audit event when `recoverInterruptedTasks` requeues/fails stranded tasks.                                                                                                                                                                                                                                                                                             |
| **P2**   | **Medium**   | `tests/unit/p1-selection-context-conflict.test.ts`, `tests/integration/p1-dynamic-orchestrator.test.ts`                              | Add non-false-positive tests for: `investigationRequests`, evidence non-leakage across parallel branches, same-capability parallel execution across finite-concurrency agents, dependent start-after-end timestamps, `A -> B -> A` lineage with generous limits (`ping` count `=== 1`), cyclic & duplicate replan rejection via `MasterSupervisor`, 3-task crash recovery with context & environment restoration, and exact-tie ambiguous conflict handling without a verifier agent. |

---

## 6. Final P2 Gate Decision

**Status: NOT APPROVED FOR P2 (HOLD)**

While P1 establishes clean local-first persistence, strict TypeScript boundaries, policy controls, durable event logs, and CLI ergonomics, the five code-level defects empirically reproduced above—most critically the **parallel same-capability slot-reservation crash**, **unrelated evidence leakage in `SharedContextService`**, **arbitrary resolution of exact-tie conflicts without a verifier**, **root-input ancestor-lineage bypass**, and **evidence-blind completion evaluation**—must be remediated and covered by non-false-positive tests before starting P2.
