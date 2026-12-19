# APE P12 — Runtime Unification & Operational Reliability Report

> **Covered Findings:** `P11-F03`, `P11-F04`, `P11-F12`, `P11-F15`
> **Workstreams:** P12.2 (Unified Runtime & Autonomous Execution), P12.4 (Command Integrity & Terminal Reliability)

---

## 1. `P11-F03` — Single Unified CLI Runtime (Elimination of Dual Registry)

### Root Cause in P11

`apps/cli/src/cli-runner.ts` maintained a separate `createDefaultRegistry()` / `createCliSupervisor()` containing deterministic test agents alongside `@ape/runtime`'s live agents. Resuming an orchestration paused under `/ape` via `ape orchestrate resume` could execute deterministic stub agents instead of live agents.

### Implemented Changes

1. **Removed Independent CLI Registry (`apps/cli/src/cli-runner.ts`):**
   - Completely removed `createDefaultRegistry()` and `createCliSupervisor()`.
   - Unified `ape orchestrate`, `ape orchestrate resume`, `ape agent list`, `ape agent inspect`, `ape agent capabilities`, `ape exec`, and `ape interactive` onto the single shared composition root `createApeRuntime()`.
2. **Strict Separation of Live vs Explicit Test Mode (`packages/runtime/src/runtime-bootstrap.ts`, `packages/agents/src/agent-registry.ts`):**
   - `createApeRuntime({ includeDeterministicTestAgents?: boolean })` defaults to `includeDeterministicTestAgents: false`, registering **only** live agents (`live-*`) for all operational CLI commands.
   - Deterministic test agents (`deterministicTestAgent: true`) are registered **only** when explicitly opted into via `--test-mode` / `--deterministic-agents` (or `includeDeterministicTestAgents: true` in explicit test harnesses).
   - `AgentRegistry.selectBestAgent()` and `getCapabilityAvailabilityStatus()` strictly exclude `deterministicTestAgent === true` candidates for `live-runtime` tasks (`preferredSpecialization === 'live-runtime'` or `excludeDeterministicTestAgents: true`), returning `undefined` / `'none_capable'` so `MasterSupervisor` fails closed instead of silently falling back to stubs.

### Verification Evidence

- `tests/integration/p12-runtime-auth-and-cli.test.ts`:
  - Runs `ape agent list --json` in operational mode and asserts 100% of registered agents have `deterministicTestAgent === false` (`live-*` only).
  - Confirms `selectBestAgent()` returns `undefined` and `getCapabilityAvailabilityStatus()` returns `'none_capable'` for a `live-runtime` task when only deterministic agents exist.
  - Confirms `ape orchestrate resume <id> --approve-all --approved-by <op>` executes the paused `/ape` orchestration using `live-*` agents and preserves full task graph, approval ledger, and execution context.
- `tests/integration/p1-cli.test.ts`: Updated to explicitly pass `--test-mode` for deterministic P1 orchestrator lifecycle testing.

---

## 2. `P11-F04` — Real Local Execution Controls Through `/ape`

### Root Cause in P11

`/ape` defaulted to `DeterministicLoadExecutionAdapter` with no CLI flags to select `local`, `local_k6`, `local_jmeter`, or engine (`k6` / `jmeter`), and did not persist execution mode across pause and resume checkpoints.

### Implemented Changes

- **CLI & Slash Command Flags (`packages/runtime/src/command-registry.ts`, `orchestrator-facade.ts`, `apps/cli/src/commands/p10-commands.ts`):**
  - Added `--execution-mode <local|local_k6|local_jmeter|deterministic>` and `--engine <k6|jmeter>` across `/ape`, `ape exec`, and `ape interactive`.
  - Changed operational default `defaultExecutionMode` in `createApeRuntime()` from `'deterministic'` to `'local'` (explicitly requesting `--execution-mode deterministic` or `defaultExecutionMode: 'deterministic'` is required for deterministic simulation).
- **Blueprint, Timeout & Checkpoint Propagation (`packages/orchestrator/planner/planner-adapter.ts`, `deterministic-planner.ts`, `supervisor/master-supervisor.ts`, `packages/runtime/src/orchestrator-facade.ts`, `live-agent-bindings.ts`):**
  - Forwarded validated `executionMode` and `engine` from `handleAutonomousApe` into `script` and `execute` task blueprints so values persist in task inputs and checkpoints across pause & resume.
  - Added optional `timeoutMs` on `PlanTaskBlueprint`, replaced hardcoded `30000ms` load-execution timeouts in `DeterministicPlannerAdapter` with `180_000ms` defaults, and updated `MasterSupervisor` to respect `Math.max(plannedTask.timeoutMs, matchedAgent?.defaultTimeoutMs ?? 0)` clamped by `PolicyEngine.config.maxTaskTimeoutMs` (`120_000ms`).
  - Scaled short `--duration` (< 30s) ramp-up/ramp-down windows proportionally in `live-workload-modeling-agent` while preserving full defaults when `--duration` is omitted, and aligned `ExecutionOrchestrator.submitRun` timeout with `task.timeoutMs`.
  - Enforced workload safety approval prior to load execution and recorded `engine`, `engineVersion`, and `executionMode` in task findings, memory records, checkpoints, and consolidated reports.

### Verification Evidence

- `tests/integration/p12-runtime-auth-and-cli.test.ts`: Verifies `/ape --engine k6 --execution-mode deterministic` persists mode across pause & resume via both `ape exec "/resume ..."` and `ape orchestrate resume`, and verifies operational default resolves `local` (failing closed with clear diagnostics when an unavailable local engine binary is requested without `--execution-mode deterministic`).
- `tests/integration/p12-local-jmeter-execution.test.ts`: Verifies both direct `LocalJMeterExecutionAdapter` execution AND full `/ape --execution-mode local --engine jmeter --duration 3s --vus 2 --max-vus 5` -> pause -> `/resume --approve` -> real Apache JMeter 5.6.3 -> analysis -> consolidated report E2E with `status: 'completed'`, `executionCategory: 'real_local_engine'`, `isDeterministicTestAdapter: false`, live `engineVersion`, recomputable SHA-256 checksums, and zero CWD `jmeter.log`.

---

## 3. `P11-F12` — First-Class `/resume` Command & Cursor Alignment

### Root Cause in P11

`/resume` was handled by an ad-hoc branch inside `apps/cli/src/interactive-shell.ts`, bypassing `AgentCommandRegistry`, `CommandRouter`, `ApprovalInteractionHandler`, and `SessionManager`, and was unavailable through `ape exec`. Additionally, `.cursor/commands/ape.md` referenced invalid flag `--format json`.

### Implemented Changes

- **`packages/runtime/src/command-registry.ts`:** Registered `/resume` as a first-class built-in command (bringing built-in commands from 19 to 20) supporting `--orchestration-id`, `--approve`, `--approve-all`, `--approved-by`, `--deny`, `--reason`, and `--task`.
- **`packages/runtime/src/orchestrator-facade.ts`:** Added `handleResume()` routing through `CommandRouter` -> `ApprovalInteractionHandler` (persisting approval/denial decisions in the approval ledger + audit log) -> `resumeOrchestration()` -> `SessionManager` history.
- **`apps/cli/src/interactive-shell.ts`:** Removed the ad-hoc `/resume` bypass branch so interactive `/resume` and non-interactive `ape exec "/resume ..."` follow the exact same router/facade pipeline.
- **Cursor Contract Docs:** Fixed `.cursor/commands/ape.md` (`--format json` -> `--json`) and documented `/resume` in `.cursor/agents/ape-performance-engineer.md`.

### Verification Evidence

- `tests/integration/p12-runtime-auth-and-cli.test.ts`: Verifies `ape exec "/resume --orchestration-id <id> --approve --approved-by p12-operator" --json` resumes a paused `/ape` orchestration cleanly and records approval ledger + audit entries.
- `tests/unit/p10-2c-runtime-router-commands.test.ts`, `tests/integration/p10-3-runtime-and-interactive.test.ts`, `tests/integration/p10-e2e-platform.test.ts`: Verified 20 built-in commands and full Cursor/runtime alignment.

---

## 4. `P11-F15` — Parallel Test Stability & Interactive Stdin EOF Reliability

### Root Cause in P11

1. `tests/integration/p1-cli.test.ts` intermittently timed out at `15000ms` under parallel Vitest execution on Windows due to subprocess cold-start contention.
2. `apps/cli/src/interactive-shell.ts` could hang or drop queued async commands when piped stdin emitted `close` (EOF).

### Implemented Changes

- **`packages/orchestrator/supervisor/master-supervisor.ts`:** Fixed a real concurrency race in `drivePlanExecution` where a parallel task transitioned to `completed` inside `dispatchSingleTask` before `Promise.race` harvested it and ran `ingestTaskEvidence` / `evaluateResultFindings` / `enrichFromTaskResult`, allowing downstream tasks to launch before seeing all upstream shared-context facts. Filtering `candidateEligible` with `!t.dependencies.some((dep) => inFlight.has(dep.taskId))` guarantees upstream post-processing always completes before downstream dispatch.
- **`vitest.config.ts`, `tests/integration/p1-cli.test.ts` & `tests/integration/p1-dynamic-orchestrator.test.ts`:** Raised default `testTimeout` and `hookTimeout` to `30000ms`, set explicit `60_000ms` timeout and Windows-safe `removeDirWithRetry` on `p1-cli.test.ts`, and widened the simulated parallel work window in `p1-dynamic-orchestrator.test.ts` from `80ms` to `250ms` to remain resilient under parallel Windows disk I/O contention while still proving genuine overlapping concurrent execution.
- **`apps/cli/src/interactive-shell.ts`:** Replaced unserialized `readline` line callbacks with `QueuedLineReader`, serializing async command execution via a promise queue so piped stdin EOF awaits all queued commands cleanly and resolves/exits with code `0`, and wired `SIGINT` handling to cancel active orchestrations cleanly.

### Verification Evidence

- `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F15` test): Spawns `node apps/cli/dist/bin.js interactive --workspace <tmp>`, pipes `/help\n/status\n` then closes stdin (EOF), and asserts clean exit code `0` in ~0.6–0.9s without hanging.
- Full parallel `pnpm run test`: **32/32 test files passed (189/189 tests, exit 0)**, including `tests/integration/p1-cli.test.ts` completing in ~16.9s.
