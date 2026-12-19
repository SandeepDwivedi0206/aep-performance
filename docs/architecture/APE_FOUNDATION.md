# APE Architecture Foundation (Sprint 0 + P1 Dynamic Master Orchestrator)

## 1. Overview

**APE (Agentic Performance Engineering Framework)** is a local-first, CLI-driven multi-agent system designed to understand target applications, explore business workflows, correlate API state transitions, model performance journeys, and—in subsequent sprints—generate scripts, execute tests, and analyze bottlenecks.

Sprint 0 established the modular workspace, atomic local storage, policy engine, and base contracts. **P1** extends APE with a **Dynamic Master Orchestrator** capable of adaptive planning, capability-driven agent selection, structured inter-agent collaboration, controlled shared context, evidence-based conflict resolution, bounded recovery, approval pause/resume, and durable local event history.

## 2. Package Dependency Graph

```text
@ape/cli (apps/cli)
  ├── @ape/orchestrator (supervisor, planner, context, conflict, events, task-graph, recovery)
  │     ├── @ape/agents
  │     ├── @ape/memory
  │     ├── @ape/policy
  │     └── @ape/shared
  └── @ape/integrations
        ├── @ape/policy
        └── @ape/shared
```

All dependencies are strictly acyclic:

1. **`@ape/shared`**: Domain contracts, Zod schemas (tasks, collaboration protocol, shared context, conflicts, events, orchestration records), `StructuredLogger`, typed `ApeError` subclasses, atomic file writes (`atomicWriteFile`, `atomicWriteJson`), file locking (`withFileLock`), and `.ape/` workspace initialization (`ensureApeWorkspace`).
2. **`@ape/policy`**: `PolicyEngine` enforcing allowed domains, read-only exploration by default, approval gates, attempt ceilings, task timeouts, orchestration duration ceilings, replanning iteration bounds, and delegation depth/plan size/concurrency limits.
3. **`@ape/memory`**: `LocalMemoryManager` managing `.ape/memory/<category>/<applicationId>/` and `.ape/indexes/memory-index.json`.
4. **`@ape/agents`**: `AgentRegistry` (including execution telemetry and deterministic `selectBestAgent` scoring), `RegistryAgentExecutor`, provider-agnostic `AgentExecutor` interface, and deterministic Sprint 0 + P1 test agents (`deterministicTestAgent: true`).
5. **`@ape/integrations`**: `PolicyGuardedIntegrationGateway` and provider-neutral contracts for future HTTP/OpenAPI/HAR adapters.
6. **`@ape/orchestrator`**:
   - `supervisor/`: `MasterSupervisor` (central orchestration authority)
   - `planner/`: `PlannerAdapter` interface, `DeterministicPlannerAdapter`, and `computePlanFingerprint`
   - `context/`: `SharedContextService` (controlled, versioned, dependency-scoped context projection)
   - `conflict/`: `ConflictResolutionService` (contradiction detection, preservation of competing claims, evidence scoring, and verification task triggering)
   - `events/`: `OrchestrationEventStore` (durable append-logged event & decision history)
   - `task-graph/`: `TaskGraph` DAG validator, cycle detector, readiness/unblocking/cancellation/failure evaluator
   - `recovery/`: `TaskStateManager` and `CheckpointManager`
7. **`@ape/cli`**: CLI commands (`init`, `doctor`, `version`, `orchestrate "<objective>"`, `orchestrate status|inspect|history|resume`, `app list`, `memory inspect`, `agent list|inspect|capabilities`, `task list|inspect|graph`).

## 3. Adaptive Orchestration Lifecycle (P1)

1. **Objective Intake & Context Initialization**:
   - `MasterSupervisor.runObjective(...)` assigns an `orchestrationId`, logs `objective_received`, queries application-scoped memory summaries, and initializes version `1` of `SharedContextDocument` (`context-<orchestrationId>.json`).
2. **Dynamic Decomposition & Wave Planning**:
   - `PlannerAdapter.createPlan(...)` decomposes objectives into parallel capability waves or explicit `PlanTaskBlueprint` DAGs without hardcoded sequential workflows.
   - `TaskGraph.validateDag(...)` and `PolicyEngine.assertPlanAllowed(...)` enforce acyclicity and governance bounds before tasks are persisted.
3. **Intelligent Agent Selection & Parallel Delegation**:
   - Up to `maxConcurrentTasks` eligible tasks are dispatched concurrently via `Promise.all`.
   - `AgentRegistry.selectBestAgent(task)` deterministically scores candidate agents across required capability, read-only compatibility, availability, concurrency headroom, prior failure history (`failedAgentIds` reassignment), specialization weights/tags, and task priority.
   - Agents never call other agents directly; every task receives a dependency-scoped `ControlledSharedContextView` (`context.sharedContext`) rather than a full repository memory dump.
4. **Collaboration, Conflict Resolution & Adaptive Replanning**:
   - `SharedContextService.enrichFromTaskResult(...)` increments context `version`, records provenance, and extracts `discoveredFacts` and structured claims.
   - `ConflictResolutionService.evaluateResultFindings(...)` detects contradictory `(subject, attribute)` claims, preserves all competing findings, partitions environment-scoped differences, resolves clear evidence-backed winners, or requests a `finding-verification` task when ambiguous.
   - When an agent emits recoverable `blockers` with `requiredCapability`, `missingInformation`, `investigationRequests`, `recommendedCapabilities`, or `recommendedNextActions`, `MasterSupervisor` invokes `PlannerAdapter.replan(...)` guarded by `maxReplanIterations`, `maxDelegationDepth`, ancestor cycle signatures, and `computePlanFingerprint` duplicate-plan detection.
   - Blocked tasks gain `must_complete` dependencies on dynamically inserted investigation tasks and automatically transition `blocked -> pending` (`task_unblocked`) once prerequisites succeed.
5. **Approval Pause, Bounded Recovery & Event Durability**:
   - Approval-gated tasks transition to `needs_approval`, pausing the orchestration cleanly as `paused_for_approval` (`objective_paused`) until `resumeOrchestration(id, { approvedBy })` records `approval_received`.
   - Transient agent failures retry within `maxTaskAttempts` and reassign to healthy capable agents; permanently invalid tasks (`ValidationError`, non-approval `PolicyViolationError`, non-recoverable blockers) fail immediately without futile retries.
   - Every state transition and decision is persisted locally under `.ape/state/executions/events-<orchestrationId>.json`.

## 4. Local State Persistence Map (`.ape/state/`)

- `.ape/state/tasks/<taskId>.json`: Durable `AgentTask` records.
- `.ape/state/checkpoints/<taskId>/<checkpointId>.json`: Incremental `TaskCheckpoint` snapshots.
- `.ape/state/executions/orch-<orchestrationId>.json`: `OrchestrationRecord` lifecycle state.
- `.ape/state/executions/plan-<planId>.json`: Current `OrchestrationPlan` & revision fingerprints.
- `.ape/state/executions/context-<orchestrationId>.json`: Versioned `SharedContextDocument`.
- `.ape/state/executions/conflicts-<orchestrationId>.json`: Competing observations & `ConflictRecord`s.
- `.ape/state/executions/events-<orchestrationId>.json`: Ordered `OrchestrationEvent` log.
- `.ape/state/executions/exec-<executionId>.json`: `ExecutionSummary` record.
- `.ape/state/executions/result-<taskId>-attempt-<n>.json`: Validated `AgentResult` snapshots.
