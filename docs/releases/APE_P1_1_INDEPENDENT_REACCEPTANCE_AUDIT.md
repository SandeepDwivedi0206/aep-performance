# APE P1.1 — Independent Architecture Reacceptance Audit

- **Audit Date**: 2026-12-18
- **Auditor Role**: Independent Principal Software Architect, TypeScript Runtime Engineer, Distributed Systems Reviewer, and Adversarial Test Engineer
- **Audit Mode**: Read-only against production source, existing tests, and `.ape/` state (zero production files, zero existing tests, and zero `.ape/` records modified; all adversarial runtime probes executed in isolated OS temporary directories and cleaned up immediately)
- **Scope**: Full independent verification of APE P1.1 remediation across `@ape/shared`, `@ape/policy`, `@ape/memory`, `@ape/agents`, `@ape/orchestrator`, and `tests/`
- **Explicit P2 Gate Decision**: **HOLD**

---

## 1. Executive Summary

APE P1.1 substantially improves upon the original P1 baseline. **12 of 14** required adversarial verification scenarios pass under independent inspection and empirical execution, including all previous P0/P1 failures around parallel evidence isolation, atomic multi-agent same-capability reservation, single-agent contention queuing, normalized `ping -> pong -> ping` (and 3-hop) ancestor lineage enforcement, ID/order-independent structural plan fingerprinting, exact/near-tie conflict handling without a verifier, multi-task crash recovery across a fresh `MasterSupervisor` with pre-P1.1 schema backward compatibility, terminal task blocking-dependency guards, and granular 6-state agent telemetry.

However, **independent adversarial testing uncovered two High-severity defects and four Medium / Low-Medium defects** that were missed by the existing 53-test suite due to unit/integration boundary blind spots:

1. **[F-01 — High / Blocking]** **Authoritative Fact Overwrite & Resolved-Conflict Reversion (`ConflictResolutionService` + `MasterSupervisor`)**: After a verification agent resolves a conflict and promotes a fact to `status: "authoritative"`, a subsequent unverified task emitting a contradictory finding can either **overwrite the authoritative fact** via `ConflictResolutionService` -> `applyConflictResolution` (when its heuristic score wins by `>= 0.22`) or **revert the already-resolved conflict back to `verification_pending`** without dispatching a new verification task, permanently blocking an orchestration whose tasks all completed.
2. **[F-02 — High / Blocking]** **Colliding/Quarantined Evidence Still Scores in `ConflictResolutionService` (Provenance Spoofing)**: Because `MasterSupervisor` invokes `ConflictResolutionService.evaluateResultFindings` _before_ `SharedContextService.enrichFromTaskResult` detects and quarantines duplicate evidence IDs, a second agent reusing an existing evidence ID with a forged higher-weight payload (`http_observation` colliding with `analysis_note`) receives full conflict-scoring weight, wins authoritative resolution, and records `supportingEvidenceIds` pointing to the **first agent's opposite evidence record** in `SharedContextDocument.evidence`.
3. **[F-03 — Medium]** **Mid-Flight `cancelOrchestration` TOCTOU Race**: Aborting an actively running orchestration via `MasterSupervisor.cancelOrchestration` races with `dispatchSingleTask`'s cancellation handler, causing `cancelOrchestration()` to throw `InvalidStateTransitionError ("cancelled" -> "cancelled")` to the caller (though reservations still release cleanly).
4. **[F-04 — Medium]** **`MasterSupervisor.defaultCompletionEvaluation` Bypasses `ObjectiveCompletionRequirements` & Disputed Facts**: When a custom `PlannerAdapter` omits optional `evaluateCompletion`, `MasterSupervisor` falls back to `defaultCompletionEvaluation`, which ignores `plan.completionRequirements` and `sharedContext.facts` (`disputed`), marking an orchestration `completed` with `0` evidence even when `requireEvidence: true, minEvidenceCount: 1` is configured.
5. **[F-05 — Low/Medium]** **`ControlledSharedContextView.authoritativeFacts` Conflates `verified` and `authoritative`**: `SharedContextService.buildControlledViewForTask` inserts both `status === 'authoritative'` and `status === 'verified'` facts into `view.authoritativeFacts`, contradicting the 4-state fact governance model and `evaluateCompletion`'s `requireAuthoritative` check.
6. **[F-06 — Low/Medium]** **Missing `SafeIdentifierSchema` Guard in `MasterSupervisor` Lookup/Persistence Helpers**: `loadOrchestrationRecord` / `loadPlan` rely solely on `ensureSafeSubpath(executionsDir, "orch-" + id + ".json")`. While deep escapes (`../../../config`) are blocked by `ensureSafeSubpath`, crafted inputs like `../../config` resolve inside `executionsDir` (`executionsDir/config.json`) and return `null` instead of rejecting with `ValidationError`.

Because **F-01** and **F-02** directly violate mandatory P1.1 invariants (Authoritative Fact Governance and Evidence Identifier Collision / Provenance Integrity), P2 approval is **HOLD** pending targeted P1.2 remediation and re-verification.

---

## 2. Repository Baseline & Environment Metadata

- **Workspace Root**: `c:\Users\SandeepDwivedi(techc\Downloads\performance`
- **Package Version (`package.json`)**: `ape-monorepo@0.1.0` (`type: "module"`, pnpm workspace with 7 packages/apps: `@ape/shared`, `@ape/policy`, `@ape/memory`, `@ape/integrations`, `@ape/agents`, `@ape/orchestrator`, `@ape/cli`)
- **Git Commit Identifier**: Local repository has an initialized git tree with **no commits yet** (`git rev-parse HEAD` -> `fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree`; all repository paths are currently untracked in `git status --short`).
- **Runtime Toolchain**: Node.js `v25.2.1`, pnpm `11.18.0`, TypeScript `^5.8.2`, Vitest `3.2.7`, Zod `^3.24.2`, ESLint `^9.22.0`, Prettier `^3.5.3`
- **Existing Local `.ape/` State Preserved**: 34 files under `.ape/` (including pre-P1.1 orchestration `orch-3c4bfa21` / `plan-3547f9f9`), inspected read-only and never modified.
- **Architectural Boundary Verification**:
  - `Grep` for `node:fs` / `from 'fs'` in `packages/agents`: **0 matches** (strict compliance).
  - `Grep` for `pg|sqlite|redis|mongodb|express|fastify|http.createServer|react` in `packages/`: **0 matches** (strict local-first CLI-only compliance).

---

## 3. Commands Executed & Actual Results

| #   | Command                                                       | Exit Code | Observed Output Summary                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `git status --short; git rev-parse HEAD; node -v; pnpm -v`    | `0`       | No `HEAD` commit yet (all workspace entries untracked); Node `v25.2.1`; pnpm `11.18.0`.                                                                                                                                                                 |
| 2   | `pnpm run format:check`                                       | `0`       | `All matched files use Prettier code style!`                                                                                                                                                                                                            |
| 3   | `pnpm run lint`                                               | `0`       | `eslint .` exited cleanly with 0 errors and 0 warnings.                                                                                                                                                                                                 |
| 4   | `pnpm run typecheck`                                          | `0`       | All 7 workspace projects + `tsconfig.tests.json --noEmit` passed cleanly.                                                                                                                                                                               |
| 5   | `pnpm run build`                                              | `0`       | All 7 workspace projects compiled cleanly to `dist/`.                                                                                                                                                                                                   |
| 6   | `pnpm run test`                                               | `0`       | `Test Files 11 passed (11)`, `Tests 53 passed (53)`, duration `17.46s`, 0 failures.                                                                                                                                                                     |
| 7   | Isolated Adversarial Probe Batch 1 (`os.tmpdir()` `.mjs` run) | `0`       | Empirically reproduced **F-01** (`probe11b`, `probe11c`), **F-02** (`probe3b`), **F-04** (`probe4b`), **F-05** (`probe11d`), **F-06** (`probe15.traversalChecks`), and verified `probe1`, `probe12b`, external-busy, mixed-contention, and 3-hop cycle. |
| 8   | Isolated Adversarial Probe Batch 2 (`os.tmpdir()` `.mjs` run) | `0`       | Empirically reproduced **F-03** (`midFlightCancel`), and verified `deepTraversal`, `nearTieEndToEnd`, `recoveryPreservesCompletionReq`, and `cancelledTerminalGuards`.                                                                                  |
| 9   | `git status --short` (post-audit verification)                | `0`       | Confirmed working tree and `.ape/` completely unmodified by audit probes.                                                                                                                                                                               |

---

## 4. Findings Mapped to Original P1 Audit IDs & P1.1 Mandatory Requirements

| Original Audit / P1.1 ID                                          | Independent Verdict      | Notes & Remaining Defects                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Remediation A** — Evidence scoping leak                         | **VERIFIED PASS**        | `\|\| upstreamSet.size > 0` removed; forged `sourceTaskId` overwritten with authoritative task/agent IDs.                                                                                                                                                                                                |
| **Remediation B** — Evidence-aware objective completion           | **PASS WITH GAP (F-04)** | `DeterministicPlannerAdapter.evaluateCompletion` is thorough, but `MasterSupervisor.defaultCompletionEvaluation` bypasses it for custom planners.                                                                                                                                                        |
| **Remediation C** — Atomic agent reservation & parallel execution | **PASS WITH GAP (F-03)** | Multi-agent concurrency, single-agent queuing, no HOL starvation, and leak-free release verified; mid-flight `cancelOrchestration` has TOCTOU throw (`F-03`).                                                                                                                                            |
| **Remediation D** — Ancestor lineage normalization                | **VERIFIED PASS**        | Blocks 2-hop (`ping -> pong -> ping`) and 3-hop (`a -> b -> c -> a`) cycles under generous limits; allows distinct input.                                                                                                                                                                                |
| **Remediation E** — Semantic plan fingerprinting                  | **VERIFIED PASS**        | ID-independent, order-independent structural DAG hash; rejects renamed duplicates and cycles with `plan_revised (accepted: false)`.                                                                                                                                                                      |
| **Remediation F** — Conflict resolution governance (no verifier)  | **VERIFIED PASS**        | Exact ties (`0.59 vs 0.59`) and near ties (`0.613 vs 0.568`) stay `verification_required` (`resolution: undefined`), blocking completion.                                                                                                                                                                |
| **Remediation G** — Prevent premature fact overwrite              | **VERIFIED PASS**        | Conflicts evaluated before context enrichment; initial disputed claims preserve original value with `status: "disputed"`.                                                                                                                                                                                |
| **Remediation H** — Granular agent telemetry                      | **VERIFIED PASS**        | All 6 outcome statuses accurately tracked; `blocked`, `needs_approval`, `cancelled` do not penalize failure counters.                                                                                                                                                                                    |
| **Remediation I** — Recovery metadata & multi-task recovery       | **VERIFIED PASS**        | `environment` and `completionRequirements` persisted and restored across fresh supervisor; `task_recovered` emitted; pre-P1.1 `.ape/` compatible.                                                                                                                                                        |
| **Additional A** — Terminal task dependency corruption            | **VERIFIED PASS**        | `completed`, `failed`, and `cancelled` tasks rejected in `replan`, `addDependencies`, and `MasterSupervisor`. Minor note on in-place dep replacement.                                                                                                                                                    |
| **Additional B** — Evidence identifier collision                  | **FAIL (F-02)**          | `SharedContextService` preserves & quarantines correctly, **but** `ConflictResolutionService` runs first and scores quarantined payloads as authoritative evidence.                                                                                                                                      |
| **Additional C** — Authoritative fact governance                  | **FAIL (F-01, F-05)**    | Direct context writes are guarded, **but** end-to-end `ConflictResolutionService` -> `applyConflictResolution` lets unverified tasks overwrite verified authoritative facts or revert resolved conflicts to `verification_pending`. Also `authoritativeFacts` conflates `verified` with `authoritative`. |

---

## 5. Independent Adversarial Verification Results (All 14 Scenarios)

| #   | Adversarial Scenario                                                  | Existing Test Coverage                                                                  | Independent Verdict   | Observed Evidence & Assertion Quality Analysis                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Evidence isolation between unrelated parallel branches                | `p1-1-remediation.test.ts` (Rem A), `p1-1-adversarial-reacceptance.test.ts` (A)         | **PASS**              | Downstream of Branch A received only `['ev-a']` / `['ev-root','ev-branch-a','ev-inv-child']`; unrelated Branch B evidence strictly excluded.                                                                                                                                                                                                                                                                                     |
| 2   | Evidence provenance & unauthorized evidence reference rejection       | `p1-1-remediation.test.ts` (Rem A), `p1-1-adversarial-reacceptance.test.ts` (A)         | **PASS**              | Independent `probe1_forgedProvenance` confirmed forged `sourceTaskId: "task-a-forged"` was overwritten with `"task-b-real"` and rejected from `downEv`.                                                                                                                                                                                                                                                                          |
| 3   | Evidence identifier collision preservation & quarantine               | `p1-1-remediation.test.ts` (Extra B), `p1-1-adversarial-reacceptance.test.ts` (A)       | **FAIL (F-02)**       | **Insufficient existing assertion**: Existing tests had `findings: []` during collision. `probe3b_collisionConflictScoring` proved a colliding `http_observation` scored in `ConflictResolutionService`, won `resolvedValue: false`, and cited Agent A's original `ev-shared` (`requiresAuth=true`).                                                                                                                             |
| 4   | Objective completion blocked when mandatory evidence is missing       | `p1-1-remediation.test.ts` (Rem B), `p1-1-adversarial-reacceptance.test.ts` (H&J)       | **PASS (Gap F-04)**   | `DeterministicPlannerAdapter.evaluateCompletion` blocks missing/unrelated/stale/disputed evidence (including after crash recovery). Custom planners omitting `evaluateCompletion` bypass checks (`probe4b_defaultCompletionBypass`: `orchStatus: "completed"`, `evidenceCount: 0`).                                                                                                                                              |
| 5   | Same-capability concurrent agent reservation across multiple agents   | `p1-1-remediation.test.ts` (Rem C), `p1-1-adversarial-reacceptance.test.ts` (B)         | **PASS**              | Deterministic barrier confirmed true parallel overlap across 2 `maxConcurrency: 1` agents; mixed-contention probe confirmed `otherStartedWhileSoloActive: true` (no HOL starvation).                                                                                                                                                                                                                                             |
| 6   | Single-agent contention queues without reservation leaks              | `p1-1-remediation.test.ts` (Rem C), `p1-1-adversarial-reacceptance.test.ts` (C)         | **PASS (Gap F-03)**   | `peakActive === 1`, zero `ValidationError`, `activeTasks === 0` after completion/failure/timeout/cancel; external-busy settled `blocked` without deadlock. Mid-flight `cancelOrchestration` threw `InvalidStateTransitionError ("cancelled" -> "cancelled")` (`F-03`).                                                                                                                                                           |
| 7   | Dependency execution begins only after all upstream tasks complete    | `p1-1-adversarial-reacceptance.test.ts` (B & I)                                         | **PASS**              | `dep.start >= max(w1.end, w2.end)` and `t3StartedAt >= t2CompletedAt` verified; `TaskGraph.evaluate` enforces `must_complete` strictly.                                                                                                                                                                                                                                                                                          |
| 8   | Ping -> Pong -> Ping lineage cycle prevention with generous limits    | `p1-1-remediation.test.ts` (Rem D), `p1-1-adversarial-reacceptance.test.ts` (D)         | **PASS**              | 2-hop (`ping -> pong -> ping`) executed `ping` once; independent 3-hop probe (`hop-a -> hop-b -> hop-c -> hop-a`, limits=6) stopped at `['hop-a','hop-b','hop-c']`.                                                                                                                                                                                                                                                              |
| 9   | Semantic duplicate plan rejection across changed IDs & array ordering | `p1-1-remediation.test.ts` (Rem E), `p1-1-adversarial-reacceptance.test.ts` (E)         | **PASS**              | Structural bottom-up DAG hash ignores generated IDs, array ordering, and transient input keys; emits `plan_revised (accepted: false)`.                                                                                                                                                                                                                                                                                           |
| 10  | Exact and near-tie conflict handling without a verifier               | `p1-1-remediation.test.ts` (Rem F), `p1-1-adversarial-reacceptance.test.ts` (F)         | **PASS**              | Both exact tie (`0.59 vs 0.59`) and independent end-to-end near-tie (`0.613 vs 0.568`, `nearTieEndToEnd`) remained `verification_required`, `resolution: undefined`, orchestration `blocked`.                                                                                                                                                                                                                                    |
| 11  | Authoritative facts cannot be overwritten by contradictory claims     | `p1-1-remediation.test.ts` (Rem G/C), `p1-1-adversarial-reacceptance.test.ts` (G)       | **FAIL (F-01, F-05)** | **False-positive gap**: Existing test only called `sharedContextService.enrichFromTaskResult` directly. `probe11b` proved end-to-end unverified Task 3 overwrote verification-resolved `authoritative: true` -> `authoritative: false`; `probe11c` proved ambiguous Task 3 reverted `resolved` -> `verification_pending` permanently blocking the run; `probe11d` showed `verified` facts leaked into `view.authoritativeFacts`. |
| 12  | Recovery across fresh supervisor with environment & checkpoints       | `p1-1-adversarial-reacceptance.test.ts` (I)                                             | **PASS**              | Verified 3-task fresh-supervisor recovery (`calls = {t1:1, t2:2, t3:1}`, `cp-halfway`, `environment: 'staging'`, `task_recovered`), preserved `completionRequirements` across crash (`recoveryPreservesCompletionReq`), and backward-compatible load of real pre-P1.1 `.ape/` (`probe12b`).                                                                                                                                      |
| 13  | Terminal tasks cannot receive blocking dependencies                   | `p1-1-remediation.test.ts` (Extra A), `p1-1-adversarial-reacceptance.test.ts` (Extra A) | **PASS**              | Verified `completed`, `failed`, and independent `cancelled` task probes (`cancelledTerminalGuards: { addDepRejected: true, replanRejected: true }`); `blocked` & `running` accepted.                                                                                                                                                                                                                                             |
| 14  | Agent telemetry distinguishes all 6 outcome statuses                  | `p1-1-remediation.test.ts` (Rem H), `p1-1-adversarial-reacceptance.test.ts` (H&J)       | **PASS**              | Exact counts verified for `completed`, `blocked`, `needs_approval`, `cancelled`, `timeout`, `failed`; non-failure statuses never increment `failedTasksCount`.                                                                                                                                                                                                                                                                   |

---

## 6. Code References & Reproducible Defect Evidence

### Defect F-01 (High — P0 Blocker): Authoritative Fact Overwrite & Resolved-Conflict Reversion

- **Affected Files & Lines**:
  - `packages/orchestrator/conflict/conflict-resolution-service.ts:133-270` (`evaluateResultFindings`)
  - `packages/orchestrator/context/shared-context-service.ts:582-668` (`applyConflictResolution`)
  - `packages/orchestrator/supervisor/master-supervisor.ts:738-816` (`drivePlanExecution`)
- **Root Cause**:
  1. `ConflictResolutionService.evaluateResultFindings` never checks whether `existingConflict?.status === 'resolved'` (especially when `resolution.method === 'verification_task'`) or whether the target fact in `SharedContextDocument` is already `authoritative`.
  2. When a later unverified task submits a contradictory finding on an already-verified conflict:
     - If the new unverified finding outscores the verification task by `>= 0.22`, `evaluateResultFindings` (`lines 238-270`) overwrites the resolved conflict with `method: 'evidence_and_freshness_score'` and returns it in `resolvedConflicts`, causing `MasterSupervisor` (`line 802`) -> `SharedContextService.applyConflictResolution` (`lines 633-649`) to unconditionally overwrite the `authoritative` fact.
     - If the margin is `< 0.22`, `evaluateResultFindings` (`lines 200-221`) sees `existingConflict.verificationTaskId !== undefined`, sets `canDispatchVerification = false`, overwrites `status` from `'resolved'` back to `'verification_pending'` (dropping `resolution`), emits zero `verificationRequests`, and permanently blocks the orchestration.
- **Reproducible Evidence**:
  - **Probe 11B (`probe11b_postVerificationOverwrite`)**:
    - Before Task 3: `factBeforeT3 = { status: "authoritative", value: true }` (from `finding-verification`).
    - Task 3 (`ag-3`, regular `c3` capability) emits `f3-attack` (`value: false`, 2 evidence items, `confidence: 1.0`, newer timestamp).
    - Actual outcome: `finalFactStatus: "authoritative"`, **`finalFactValue: false`**, `conflictMethod: "evidence_and_freshness_score"`, `conflictWinner: "f3-attack"`, `orchStatus: "completed"`.
  - **Probe 11C (`probe11c_postVerificationRevert`)**:
    - After `finding-verification` resolved `GET /ledger::requiresAuth = true`, Task 3 (`ag-3`) emitted `f3-ambig` (`value: false`, `http_observation`, `confidence: 0.85`).
    - Actual outcome: `conflictStatus: "verification_pending"`, `conflictResolution: undefined`, `allTasksCompleted: true`, **`orchStatus: "blocked"`**.
- **Recommended Remediation**:
  - Once a conflict is resolved via `verification_task` (or once a fact is `authoritative` via objective seed / verified resolution), do not permit non-verification findings to silently overwrite the resolution or revert it to a deadlocked `verification_pending` state. Record the late competing claim in `competingCandidates` / `fact.competingClaims` and either preserve the authoritative resolution or require an explicit re-verification workflow (with a fresh verification task ID) rather than heuristic score overwrite.
  - Guard `SharedContextService.applyConflictResolution` against overwriting an `authoritative` objective/verified fact with a lower-authority `evidence_and_freshness_score` resolution.

### Defect F-02 (High — P1 Blocker): Colliding/Quarantined Evidence Scores in `ConflictResolutionService`

- **Affected Files & Lines**:
  - `packages/orchestrator/supervisor/master-supervisor.ts:737-785` (`drivePlanExecution`)
  - `packages/orchestrator/context/shared-context-service.ts:262-307` (`enrichFromTaskResult`)
  - `packages/orchestrator/conflict/conflict-resolution-service.ts:107-118, 382-390` (`evaluateResultFindings`, `resolveFindingEvidence`)
- **Root Cause**: `MasterSupervisor` passes raw `result` (including colliding evidence payloads) to `conflictService.evaluateResultFindings` at line 738 _before_ `sharedContextService.enrichFromTaskResult` validates evidence uniqueness and quarantines collisions at line 750.
- **Reproducible Evidence (`probe3b_collisionConflictScoring`)**:
  - Task 1 (`ag-a`) submits `ev-shared` (`analysis_note`, `requiresAuth=true`, `sha256: "orig-a"`).
  - Task 2 (`ag-b`) submits colliding `ev-shared` (`http_observation`, `requiresAuth=false`, `sha256: "forged-b"`) + finding `f-b` citing `evidenceIds: ["ev-shared"]`.
  - Actual outcome:
    - `conflictStatus: "resolved"`, `winningFindingId: "f-b"`, `resolvedValue: false`, `factValue: false`, `factStatus: "authoritative"`.
    - `supportingEvidenceIds: ["ev-shared"]`, while `SharedContextDocument.evidence` holds `primaryEvSummary: "Original A analysis note (requiresAuth=true)"` (`quarantinedCount: 1`).
- **Recommended Remediation**:
  - Perform evidence ID uniqueness validation / collision quarantine _before_ conflict evaluation (or pass only `acceptedEvidence` / sanitized `result` stripped of quarantined evidence IDs into `ConflictResolutionService.evaluateResultFindings`), so colliding/quarantined evidence never contributes conflict-scoring weight or mismatched `supportingEvidenceIds`.

### Defect F-03 (Medium): Mid-Flight `cancelOrchestration` TOCTOU Race

- **Affected Files & Lines**:
  - `packages/orchestrator/supervisor/master-supervisor.ts:452-472` (`cancelOrchestration`)
  - `packages/orchestrator/supervisor/master-supervisor.ts:1391-1399` (`dispatchSingleTask`)
- **Root Cause**: `cancelOrchestration` aborts in-flight controllers at line 456, awaits `listTasks` at line 460, and then calls `transitionTask(task.id, 'cancelled')` on the stale snapshot. Meanwhile `dispatchSingleTask` handles `APE_EXECUTION_CANCELLED` and already transitions the running task to `'cancelled'`, causing `cancelOrchestration` to throw `InvalidStateTransitionError: "cancelled" -> "cancelled"`.
- **Reproducible Evidence (`midFlightCancel`)**:
  - `cancelErr: { type: "InvalidStateTransitionError", msg: "Invalid state transition for task \"plan-25025f94-task-1\": \"cancelled\" -> \"cancelled\"" }`.
- **Recommended Remediation**:
  - In `cancelOrchestration`, re-check task status or catch `InvalidStateTransitionError` idempotently when the target task has already reached `'cancelled'` (and avoid duplicate `objective_cancelled` persistence races with `drivePlanExecution`).

### Defect F-04 (Medium): `MasterSupervisor.defaultCompletionEvaluation` Ignores `completionRequirements` & Disputed Facts

- **Affected Files & Lines**:
  - `packages/orchestrator/supervisor/master-supervisor.ts:846-853, 1493-1536`
- **Root Cause**: `defaultCompletionEvaluation` does not inspect `plan.completionRequirements` or `sharedContext?.facts` (`status === 'disputed'`).
- **Reproducible Evidence (`probe4b_defaultCompletionBypass`)**:
  - Minimal `PlannerAdapter` without `evaluateCompletion` + `completionRequirements: { requireEvidence: true, minEvidenceCount: 1 }` returned `orchStatus: "completed"` with `evidenceCount: 0`.
- **Recommended Remediation**:
  - Extract objective completion evaluation into a shared helper used by both `DeterministicPlannerAdapter.evaluateCompletion` and `MasterSupervisor.defaultCompletionEvaluation` (or enforce `plan.completionRequirements` and disputed-fact checks inside `MasterSupervisor` regardless of planner adapter).

### Defect F-05 (Low/Medium): `authoritativeFacts` Projection Includes `verified` Facts

- **Affected Files & Lines**:
  - `packages/orchestrator/context/shared-context-service.ts:718-720`
- **Root Cause**: `if (fact.status === 'authoritative' || fact.status === 'verified') { authoritativeFacts[key] = fact; }`.
- **Reproducible Evidence (`probe11d_verifiedInAuthoritativeFacts`)**:
  - Corroborated fact with `actualFactStatus: "verified"` appeared in `view.authoritativeFacts` (`presentInAuthoritativeFacts: true`).
- **Recommended Remediation**:
  - Restrict `authoritativeFacts` strictly to `fact.status === 'authoritative'` (and optionally expose `verifiedFacts` separately if consumers need corroborated non-authoritative facts).

### Defect F-06 (Low/Medium): Missing `SafeIdentifierSchema` Check in `MasterSupervisor` File Loaders

- **Affected Files & Lines**:
  - `packages/orchestrator/supervisor/master-supervisor.ts:1570-1644`
- **Root Cause**: `loadOrchestrationRecord`, `loadPlan`, `persistPlan`, `persistOrchestrationRecord`, and `persistTaskResult` pass raw string IDs directly into `ensureSafeSubpath(this.paths.executionsDir, \`orch-${id}.json\`)`without calling`SafeIdentifierSchema.parse(id)` first.
- **Reproducible Evidence (`probe15.traversalChecks.getOrchestrationState_dotdot`)**:
  - `getOrchestrationState("../../config")` resolved `orch-../../config.json` -> `executionsDir/config.json` and returned `null` instead of throwing `ValidationError` (whereas `"../../../config"` correctly threw `ValidationError`).
- **Recommended Remediation**:
  - Validate `orchestrationId`, `planId`, and `taskId` against `SafeIdentifierSchema` at the entry of `MasterSupervisor`'s persistence/lookup methods, matching `SharedContextService`, `TaskStateManager`, `ConflictResolutionService`, and `OrchestrationEventStore`.

---

## 7. Remaining Limitations & Phase 3 Safety Review Notes

1. **In-Place Terminal Dependency Mutation Check (`master-supervisor.ts:1027, 1135`)**: `tryApplyAdaptiveReplan` checks `plannedTask.dependencies.length > prior.dependencies.length` rather than comparing the canonical dependency set; a rogue custom planner replacing an existing dependency on a terminal task while keeping length equal would update `plan.json` (though persisted `TaskStateManager` tasks are not mutated).
2. **Policy Ceiling vs. Blocked Re-dispatch Slot (`task-state-manager.ts:382-390` + `policy-engine.ts:115, 146`)**: `TaskStateManager.addDependencies` increments `task.maxAttempts` when `attempts >= maxAttempts`, but `PolicyEngine.evaluateTask` enforces `Math.min(task.maxAttempts, policy.maxTaskAttempts)`. A task blocked on its final policy attempt (e.g., attempt 3 of 3) will be unblocked by `TaskGraph` and then immediately denied/failed by `PolicyEngine`.
3. **Failed Task Emitting Non-Blocking `investigationRequest` (`master-supervisor.ts:827`, `deterministic-planner.ts:314-316`)**: If a `failed` task emits an `investigationRequest` with `blocksCurrentTask: false`, `replan` wires the new task with `{ taskId: failedTask.id, type: 'must_complete' }`, which immediately blocks on the failed parent.
4. **Unexpected Rejection Inside `dispatchSingleTask` (`master-supervisor.ts:666-674`)**: If an unhandled I/O error escapes outside `dispatchSingleTask`'s inner `try/catch`, `Promise.race` exits `drivePlanExecution` while sibling in-flight promises may still be settling (though each sibling's own `finally` block still releases its agent reservation).
5. **Pre-P1.1 State Compatibility**: Confirmed **PASS** — real pre-P1.1 persisted `.ape/` state (`orch-3c4bfa21`) parsed cleanly under P1.1 Zod schemas with safe defaults (`quarantinedEvidence: []`, `fact.status: 'observed'`, optional `environment`/`completionRequirements`/`sourceTaskId`).
6. **Atomic Persistence & Locking**: `withFileLock` (in-process FIFO queue + exclusive `wx` lock file with stale lock cleanup) + `atomicWriteFile` (temp file + `fsync` + atomic `rename` with Windows `EPERM`/`EBUSY` retry) is clean, crash-safe, and verified under concurrency.

---

## 8. Risk Assessment

| Risk Area                              | Current Severity | Assessment                                                                                                                                                  |
| -------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authoritative fact integrity           | **High**         | Unverified downstream claims can overwrite verified authoritative facts or stall already-resolved conflicts (`F-01`). Must fix before P2.                   |
| Evidence collision & conflict scoring  | **High**         | Colliding/quarantined evidence payloads still influence `ConflictResolutionService` and corrupt winning resolution provenance (`F-02`). Must fix before P2. |
| Operator cancellation reliability      | **Medium**       | Live `cancelOrchestration` can throw `InvalidStateTransitionError` due to TOCTOU race (`F-03`). Should fix before P2.                                       |
| Custom planner governance enforcement  | **Medium**       | `defaultCompletionEvaluation` omits `ObjectiveCompletionRequirements` and disputed-fact checks (`F-04`). Should fix before P2.                              |
| Context projection contract precision  | **Low/Medium**   | `verified` facts exposed inside `authoritativeFacts` (`F-05`). Easy surgical fix.                                                                           |
| Identifier validation defense-in-depth | **Low/Medium**   | `MasterSupervisor` ID loaders lack `SafeIdentifierSchema` pre-validation (`F-06`). Easy surgical fix.                                                       |
| Parallel scheduling & deadlocks        | **Low**          | Atomic reservations, active in-flight pool, no HOL starvation, and leak-free `finally` release are solid.                                                   |
| Recovery & pre-P1.1 compatibility      | **Low**          | Multi-task fresh-supervisor recovery, checkpoint/environment/requirements restoration, and pre-P1.1 state loading all verified cleanly.                     |

---

## 9. Explicit P2 Gate Decision

**Decision: HOLD**

P2 must remain **frozen** until the two High-severity governance/provenance defects (**F-01** and **F-02**) — and ideally the four accompanying Medium/Low-Medium hardening items (**F-03** through **F-06**) — are remediated in a focused **P1.2 patch**, covered by dedicated end-to-end regression tests reproducing each exact attack vector (`probe11b`, `probe11c`, `probe3b`, `midFlightCancel`, `probe4b`, `probe11d`, `probe15`), and re-verified.
