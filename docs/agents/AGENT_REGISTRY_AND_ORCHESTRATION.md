# Agent Registry, Intelligent Selection & Dynamic Orchestration Guide

## 1. Registering Specialist Agents

Specialist agents register with `AgentRegistry` (`@ape/agents`) by supplying an `AgentDefinition` and a runtime `SpecialistAgentHandler`:

```ts
registry.register(definition, async (task, context) => {
  const knownAccountId = context.sharedContext?.facts['accountId']?.value;
  await context.checkpoints.save('step-1', { hasAccountId: Boolean(knownAccountId) }, 50);
  // ...
  return result;
});
```

Agents must **never** invoke another agent directly or import `node:fs`; all persistence and collaboration route through `AgentContext` and `MasterSupervisor`.

## 2. Deterministic Intelligent Agent Selection & Atomic Reservation (`selectAndReserveBestAgent`)

`AgentRegistry.selectBestAgent(task, options)` evaluates all registered candidates and computes an `AgentSelectionDecision` (`agent`, `score`, `breakdown`, `reassignedFrom`), while `AgentRegistry.selectAndReserveBestAgent(task, options)` performs selection and execution-slot reservation **atomically in a single synchronous operation** to prevent concurrent slot overbooking across parallel same-capability tasks:

1. **Capability & Read-Only Gate**: Must declare `task.requiredCapability` and satisfy read-only constraints.
2. **Availability & Concurrency Limits**: Excludes `unavailable` or `busy` agents (`activeTasks >= maxConcurrency`). When all capable agents are transiently `busy`, `getCapabilityAvailabilityStatus(task)` returns `'all_busy'` so `MasterSupervisor` defers the task cleanly rather than failing or blocking it.
3. **Granular Failure Telemetry & Reassignment**: Deprioritizes agents listed in `task.failedAgentIds` (reassignment on retry) and records distinct telemetry counters for `completed`, `blocked`, `needs_approval`, `failed`, `timeout`, and `cancelled` outcomes. Valid `blocked`, `needs_approval`, and `cancelled` outcomes never penalize agent reliability.
4. **Specialization**: Rewards `specializationWeight`, matching `preferredSpecialization` / `specializationTags`, and focused specialist definitions.
5. **Workload Headroom & Task Priority**: Prefers agents with higher available concurrency ratio and weights capability strength higher on high-priority tasks.
6. **Guaranteed Reservation Release**: `AgentReservation.release()` is idempotent and invoked in `finally` blocks across success, failure, timeout, policy denial, and cancellation paths (`releaseAllReservations()` supports process-level recovery cleanup).

## 3. Provider-Neutral Planning & Deterministic Test Adapters

`PlannerAdapter` (`@ape/orchestrator`) defines provider-neutral hooks for:

- `createPlan(request)`: Objective decomposition, capability wave parallelization, explicit `completionRequirements`, and blueprint DAG construction with structural, ID-independent `computePlanFingerprint(...)`.
- `replan(request)`: Dynamic task insertion for recoverable blockers, missing information, investigation requests (rejecting `blocksCurrentTask: true` and canonical dependency mutations on terminal tasks), conflict verification requests, and recommended next actions with normalized ancestor-lineage cycle protection (`computeCanonicalTaskIntentSignature(...)`).
- `evaluateCompletion(request)` & Centralized Governance (`evaluateObjectiveCompletion`): Evidence-aware objective satisfaction and lifecycle settlement evaluation distinguishing task completion from objective completion (validating required evidence, provenance, freshness, findings, required facts, and non-disputed facts). `MasterSupervisor` always enforces `evaluateObjectiveCompletion(...)` as both the default evaluator and a mandatory governance gate so custom `PlannerAdapter` implementations can never mark an objective `completed` when mandatory requirements are unmet.

## 4. Runtime Integrity Guards (`MasterSupervisor`)

- **Evidence-First Execution Order**: Every task result passes through `SharedContextService.ingestTaskEvidence(...)` before `ConflictResolutionService.evaluateResultFindings(...)`, guaranteeing quarantined/colliding evidence can never score or corrupt conflict provenance.
- **Authoritative Fact Protection & Explicit Re-Verification**: Late contradictory claims against verified conflicts or authoritative facts are retained with full provenance without overwriting the authoritative resolution; legitimate supersession requires an explicit `requestConflictReverification(...)` call creating a new verification task ID and archiving prior resolutions in `resolutionHistory`.
- **Idempotent Mid-Flight Cancellation**: `cancelOrchestration(...)` coalesces concurrent cancel requests, aborts active `AbortController`s, awaits in-flight promise settlement (`Promise.allSettled`), transitions remaining tasks idempotently without TOCTOU `InvalidStateTransitionError` failures, emits `objective_cancelled` at most once, and guarantees exact-once agent reservation release.
- **Safe Identifier Validation**: All public supervisor methods and persistence/lookup helpers validate `orchestrationId`, `planId`, `taskId`, `conflictId`, and `applicationId` against `SafeIdentifierSchema` prior to any path resolution or filesystem I/O.

For deterministic development and automated testing without live LLM dependencies, APE provides:

- `DeterministicPlannerAdapter` (`@ape/orchestrator`)
- Baseline deterministic test agents (`registerDeterministicBootstrapAgents`):
  - `app-surface-inspector` (`app-surface-discovery`)
  - `workflow-correlation-mapper` (`api-correlation-analysis`)
  - `journey-blueprint-synthesizer` (`performance-journey-modeling`)
- P1 deterministic collaboration & verification test agents (`registerP1CollaborationAgents`):
  - `workflow-explorer-test-agent` (`workflow-exploration`)
  - `evidence-verifier-test-agent` (`finding-verification`)

All test adapters declare `deterministicTestAgent: true` and are never misrepresented as autonomous LLM reasoning engines.
