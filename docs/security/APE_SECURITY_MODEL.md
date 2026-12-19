# APE Security & Orchestration Governance Model

## 1. Threat Model & Goals

Performance engineering agents inspect application endpoints, correlate state parameters, collaborate dynamically, and prepare performance models. Left unchecked, autonomous or misconfigured agents could:

- Probe unauthorized external domains.
- Mutate application state during exploration (`POST`/`DELETE` side effects).
- Trigger non-read-only actions without explicit human approval.
- Enter unbounded retry, replanning, or mutually recursive A <-> B delegation loops.
- Leak unrelated application data across tasks via uncontrolled memory dumps.
- Escape the workspace directory via crafted task, orchestration, or memory identifiers.

APE mitigates these risks through **defense-in-depth enforcement** centered on `@ape/policy` (`PolicyEngine`), `@ape/orchestrator` governance checks, and `@ape/shared` containment utilities.

## 2. Centralized Policy & Governance Controls (`PolicyEngine`)

Configured in `config/policies/default-policy.json` and validated via `SecurityPolicyConfigSchema`:

1. **Allowed Target Domains (`allowedDomains`)**
   - Supports exact hostnames and explicit wildcard subdomains (`*.local.test`); rejects URLs with embedded credentials (`user:pass@host`) and unlisted domains.
2. **Read-Only Exploration by Default (`readOnlyByDefault: true`)**
   - Blocks tasks with `readOnly: false` and outbound HTTP methods outside `GET`, `HEAD`, and `OPTIONS` unless explicitly approved (`approvedBy`).
3. **Approval-Required Actions (`approvalRequiredActions`)**
   - Actions such as `mutate_data`, `execute_load_test`, `modify_script_baseline`, and `external_network_write` (or tasks/agents declaring `requiresApproval: true`) transition to `needs_approval` and pause the orchestration (`paused_for_approval`) until `approvedBy` is recorded via `resumeOrchestration`.
4. **Maximum Retry Attempts (`maxTaskAttempts`)**
   - Caps total execution attempts across runtime retries and crash recovery; permanently invalid tasks (`ValidationError`, non-approval `PolicyViolationError`, non-recoverable blockers) are never retried.
5. **Agent Execution Timeouts (`defaultTaskTimeoutMs`, `maxTaskTimeoutMs`)**
   - Rejects tasks exceeding `maxTaskTimeoutMs` and enforces hard runtime deadlines via `AbortController` + timer race in `RegistryAgentExecutor`.
6. **Orchestration Delegation, Concurrency, Replanning & Duration Limits**
   - `delegationLimits.maxDelegationDepth`: Caps parent-to-child dynamic task depth.
   - `delegationLimits.maxTasksPerPlan`: Caps total tasks permitted in a single orchestration plan.
   - `delegationLimits.maxConcurrentTasks`: Caps parallel in-flight task dispatches.
   - `maxReplanIterations` / `delegationLimits.maxReplanIterations`: Caps adaptive replanning cycles.
   - `maxOrchestrationDurationMs` / `delegationLimits.maxOrchestrationDurationMs`: Enforces a wall-clock deadline across the entire orchestration loop.

## 3. Anti-Loop, Context Containment & Non-Bypassable Gates

- **Infinite Delegation & Cycle Guards**: Every plan revision is checked by `TaskGraph.validateDag(...)` (cycle detection), ancestor `(capability, title)` lineage checks, and `computePlanFingerprint(...)` duplicate plan rejection.
- **Controlled Shared Context**: `SharedContextService.buildControlledViewForTask(...)` scopes context strictly to transitive task dependencies, child investigations, and target `applicationId` memory summaries.
- **Preservation of Contradictory Findings**: `ConflictResolutionService` never silently overwrites conflicting claims; all competing findings and evidence scores are durably retained.
- **Dual Dispatch & Runtime Policy Gates**: Enforced both in `MasterSupervisor.dispatchSingleTask(...)` and independently inside `RegistryAgentExecutor.execute(...)`.
- **Filesystem & Path Containment**: ESLint + architecture tests forbid `node:fs` in `@ape/agents`; `SafeIdentifierSchema` and `ensureSafeSubpath` prevent path traversal across all `.ape/` stores.
