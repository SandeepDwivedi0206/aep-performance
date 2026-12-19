# APE P11 — Architecture & Runtime Integrity Audit

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Baseline Audited:** P0–P10 (`@ape/*` monorepo, Node.js `v25.2.1`, pnpm `11.18.0`, Windows `win32 10.0.26200`)  
**Audit Mode:** Read-only, evidence-driven, zero code/state mutation

---

## 1. Executive Architecture Verdict

The APE platform exhibits a **well-structured, strictly acyclic eight-package monorepo architecture** with strong TypeScript/Zod contracts, local-first `.ape/` persistence, solid DAG task scheduling, checkpointing, and crash-recovery primitives.

However, **runtime composition integrity has critical operational fractures at the boundary between `@ape/runtime` and `@ape/cli` (`apps/cli/src/cli-runner.ts`)**:
- `apps/cli/src/cli-runner.ts` maintains a **second supervisor/registry path (`createCliSupervisor()` / `createDefaultRegistry()`)** that registers only deterministic test agents (`deterministicTestAgent: true`) and omits all 10 `live-*` runtime agents.
- When `/ape` or `/load-agent` pauses for approval, `MasterOrchestratorFacade` emits resume instructions pointing to `ape orchestrate resume <id> --approve-all --approved-by <operator>`, which executes against `createCliSupervisor()` and silently falls back to deterministic placeholder agents (`P11-F03`).
- Autonomous `/ape` execution constructs a fixed 10-task blueprint array with `skipRecommendations: true` (`P11-F17`), defaults to `DeterministicLoadExecutionAdapter`, and cannot accept `--execution-mode local` from the CLI (`P11-F04`).
- `/resume` is implemented only as an ad-hoc branch inside `apps/cli/src/interactive-shell.ts` rather than in `AgentCommandRegistry` / `CommandRouter`, causing `ape exec "/resume ..."` to fail with exit code 2 (`validation_error`) (`P11-F12`).

---

## 2. Eight-Package Dependency Graph & Boundary Verification

Direct inspection of all eight workspace `package.json` manifests and every TypeScript `import ... from '@ape/...'` statement across `packages/` and `apps/` confirms a **100% strictly acyclic dependency graph**:

| Layer | Package | Workspace Path | Direct `@ape/*` Dependencies | External Storage / Web UI Deps | Status |
|---|---|---|---|---|---|
| 0 | `@ape/shared` | `packages/shared` | None (`zod` only) | None | **VERIFIED** |
| 1 | `@ape/policy` | `packages/policy` | `@ape/shared` | None | **VERIFIED** |
| 1 | `@ape/memory` | `packages/memory` | `@ape/shared` | None | **VERIFIED** |
| 2 | `@ape/integrations` | `packages/integrations` | `@ape/policy`, `@ape/shared` | None | **VERIFIED** |
| 2 | `@ape/agents` | `packages/agents` | `@ape/policy`, `@ape/shared` | None | **VERIFIED** |
| 3 | `@ape/orchestrator` | `packages/orchestrator` | `@ape/agents`, `@ape/memory`, `@ape/policy`, `@ape/shared` | None | **VERIFIED** |
| 4 | `@ape/runtime` | `packages/runtime` | `@ape/agents`, `@ape/integrations`, `@ape/memory`, `@ape/orchestrator`, `@ape/policy`, `@ape/shared` | None | **VERIFIED** |
| 5 | `@ape/cli` | `apps/cli` | All 7 `@ape/*` packages | None | **VERIFIED** |

### Boundary Invariants Verified
- **Local-first storage:** Zero PostgreSQL, SQLite, Redis, vector database, or HTTP control server packages exist in `package.json` or `pnpm-lock.yaml`. All durable orchestration, checkpoint, memory, session, and credential state is stored under `.ape/` (with generated scripts, run results, and consolidated reports under `artifacts/<appId>/` and app profiles under `config/applications/`).
- **Zero `node:fs` in `@ape/agents`:** Confirmed via static grep across `packages/agents/src/`, ESLint `no-restricted-imports` rule in `eslint.config.mjs`, and `tests/architecture/architecture-boundaries.test.ts`.
- **Minor layout note (`P11-F21`):** `packages/orchestrator/` stores its TypeScript sources directly in top-level subdirectories (`supervisor/`, `planner/`, `task-graph/`, `recovery/`, `events/`, `context/`, `conflict/`) without a `src/` directory, unlike all other packages.

---

## 3. Runtime Composition & Agent Bindings Audit

### 3.1 `createApeRuntime()` (`packages/runtime/src/runtime-bootstrap.ts`)
`createApeRuntime()` (`packages/runtime/src/runtime-bootstrap.ts:68-221`) wires:
- `PolicyEngine` (loaded from `config/policies/default-policy.json` or workspace policy)
- `LocalMemoryManager` and `TaskStateManager`
- `AgentRegistry` populated with **both**:
  - Deterministic P0–P10 agents (`registerAllDeterministicAgents()` + `registerP2..P10*Agents()`, all marked `deterministicTestAgent: true`)
  - 10 live specialist agents via `registerLiveRuntimeAgents()` (`packages/runtime/src/live-agent-bindings.ts:2464-2485`), all marked `deterministicTestAgent: false`:
    1. `live-discovery-agent` (`application_discovery`, `endpoint_discovery`, `browser_exploration`, `api_discovery`)
    2. `live-auth-intelligence-agent` (`authentication_discovery`, `token_lifecycle_management`, `authenticated_exploration`)
    3. `live-api-verification-agent` (`api_verification`, `safe_api_validation`)
    4. `live-journey-intelligence-agent` (`journey_reconstruction`, `workflow_modeling`, `journey_validation`)
    5. `live-correlation-agent` (`dynamic_correlation`, `correlation_validation`)
    6. `live-workload-modeling-agent` (`workload_modeling`)
    7. `live-script-generation-agent` (`script_generation`)
    8. `live-load-execution-agent` (`load_execution`)
    9. `live-performance-analysis-agent` (`performance_analysis`, `rca_analysis`)
    10. `live-report-generation-agent` (`report_generation`)
- `DeterministicPlannerAdapter` (`packages/runtime/src/runtime-bootstrap.ts:152`) — **no live LLM `PlannerAdapter` implementation exists anywhere in the repository (`P11-F14`).**
- `ExecutionOrchestrator` configured with `defaultExecutionMode: options.defaultExecutionMode ?? 'deterministic'` (`runtime-bootstrap.ts:146`).

### 3.2 Live Agent vs. Deterministic Agent Verification
Inspection of `packages/agents/src/` confirms that **every agent in `@ape/agents` (`deterministic-agents.ts` and `p2`–`p10` files) has `deterministicTestAgent: true`** and merely summarizes task inputs or echoes structured payloads. Real engine/integration execution happens **exclusively** inside the 10 `live-*` agents in `packages/runtime/src/live-agent-bindings.ts`:

| Live Agent | Real Integration Invoked | Gaps Observed | Classification |
|---|---|---|---|
| `live-discovery-agent` | `ApplicationDiscoveryService` → `LiveHttpExplorer`, OpenAPI, HAR, source scanner | Does not pass `authHeaders` / `resolveAuthHeaders` (`P11-F05`); `/explore` does not expose Playwright/ego(lite) (`P11-F09`) | **PARTIALLY VERIFIED** |
| `live-auth-intelligence-agent` | `AuthTrafficObserver`, `AuthProfileStore`, `TokenLifecycleManager`, `LocalSecretProvider` | PKCE/OIDC fallback to JSON login; static `--token` ref not resolved in `TokenLifecycleManager` (`P11-F10`) | **PARTIALLY VERIFIED** |
| `live-api-verification-agent` | `ApiVerificationEngine` (live HTTP `fetch`) | Does not pass auth headers/token manager (`P11-F05`); allowlist bypass (`P11-F01`); no response size cap (`P11-F11`) | **PARTIALLY VERIFIED** |
| `live-journey-intelligence-agent` | `JourneyIntelligenceEngine` | Operates on persisted discovery traces; verified locally | **VERIFIED** |
| `live-correlation-agent` | `CorrelationEngine` | Operates on canonical `JourneyIR`; verified locally | **VERIFIED** |
| `live-workload-modeling-agent` | `WorkloadModelingEngine` + `PolicyEngine` | Verified locally across all 4 workload types | **VERIFIED** |
| `live-script-generation-agent` | `ScriptGenerationEngine` (`compileK6Script`, `compileJMeterScript`) | k6 Basic auth & `APE_BASE_URL` bugs (`P11-F07`); JMeter flattened stages & cross-thread auth bugs (`P11-F08`) | **PARTIALLY VERIFIED** |
| `live-load-execution-agent` | `ExecutionOrchestrator` (`LocalK6ExecutionAdapter`, `LocalJMeterExecutionAdapter`, `DeterministicLoadExecutionAdapter`) | Defaults to `deterministic`; `/ape` cannot pass `--execution-mode local` (`P11-F04`); JMeter writes `jmeter.log` to CWD (`P11-F08`) | **PARTIALLY VERIFIED** |
| `live-performance-analysis-agent` | `PerformanceIntelligenceEngine` | Selects `completedRuns[0]` (**oldest** run due to ascending `listRuns()` sort) (`P11-F06`); never passes APM/resource telemetry (`P11-F14`) | **PARTIALLY VERIFIED** |
| `live-report-generation-agent` | `ConsolidatedReportBuilder` | Selects `runs[0]` (**oldest** run) (`P11-F06`); hardcodes `scriptValidationPassed: true` (`P11-F16`); omits `regressionReport` (`P11-F16`) | **PARTIALLY VERIFIED** |

### 3.3 Dual Registry / Broken CLI Resume Handoff (`P11-F03`)
- `apps/cli/src/cli-runner.ts:134-174` defines `createDefaultRegistry()` and `createCliSupervisor()` which register only deterministic P0–P10 agents and do **not** call `createApeRuntime()` or `registerLiveRuntimeAgents()`.
- `packages/runtime/src/orchestrator-facade.ts:1474` prints:
  `Resume with: ape orchestrate resume <id> --approve-all --approved-by <operator>`
- Executing that command routes through `createCliSupervisor()` (`apps/cli/src/cli-runner.ts:515-538`), where all 10 `live-*` agents are absent; `MasterSupervisor` therefore dispatches resumed tasks to deterministic stubs (e.g., `p6-execution-agent`).
- Similarly, legacy CLI commands (`ape discover`, `ape explore`, `ape journey`, `ape workload`, `ape generate`, `ape run`, `ape analyze`, `ape report`) invoke `@ape/integrations` directly instead of routing through `createApeRuntime()` (`P11-F20`).

---

## 4. End-to-End Objective Trace (P11.1)

Traced complete objective: `"run full performance test for p11-demo"` → `/ape --app p11-demo`:

1. **Natural Language Input → `NaturalLanguageIntentParser`** (`packages/runtime/src/intent-parser.ts:46-210`):
   - Regex/keyword rules match full-lifecycle intent and emit `ParsedIntent { kind: 'natural_language', resolvedCommand: '/ape', confidence: 0.85–0.92 }`.
2. **Command Routing → `CommandRouter` + `AgentCommandRegistry`** (`packages/runtime/src/command-router.ts:36-112`, `packages/runtime/src/command-registry.ts:1-810`):
   - Registry version `1.0.0` exposes 19 registered slash commands (missing `/resume` — `P11-F12`).
   - Validates flags, checks application context via `AppContextResolver`, and dispatches to `MasterOrchestratorFacade.handleAutonomousApe()` (`packages/runtime/src/orchestrator-facade.ts:1185-1331`).
3. **Execution Plan → `MasterSupervisor.runObjective()`** (`packages/orchestrator/supervisor/master-supervisor.ts:161-320`):
   - `handleAutonomousApe()` passes a fixed 10-task `taskBlueprints` array (`explore` → `auth` → `api` → `journey` → `correlation` → `workload` → `script` → `execute` → `analyze` → `report`), setting `skipRecommendations: true` on `explore` (`P11-F17`).
   - `DeterministicPlannerAdapter.createPlan()` converts blueprints into `AgentTask[]` with `must_complete` / `optional` dependencies and computes a plan fingerprint.
4. **DAG Scheduling → `TaskGraph.evaluate()`** (`packages/orchestrator/task-graph/task-graph.ts:130-275`):
   - Validates zero cycles via 3-color DFS (`validateTaskDag`), evaluates eligible tasks, propagates upstream blocks/cancellations, and unlocks downstream tasks when dependencies reach `completed`.
5. **Agent Execution & Policy Gate → `AgentExecutor` + `PolicyEngine`**:
   - Pre-execution tasks (`explore` through `script`) execute live agents against `127.0.0.1` synthetic HTTP targets, persisting discovery traces, auth profiles, API verification results, Journey IR, correlations, workload profiles, and generated scripts.
   - Task `execute` (`actionType: 'execute_load_test'`, `requiresApproval: true`) hits `PolicyEngine` approval gate, transitions to `needs_approval`, and pauses the orchestration (`status: 'awaiting_approval'`) while persisting state under `.ape/tasks/` and `.ape/executions/`.
   - **Defect observed:** `execute` blueprint does not pass `--execution-mode`, so upon approval it executes `DeterministicLoadExecutionAdapter` unless programmatically overridden (`P11-F04`).
6. **Approval, Resume & Final Report**:
   - Resuming inside `ape interactive` via `/resume --approve --approved-by <operator>` invokes `facade.resumeOrchestration()` on the live `MasterSupervisor`, completing `execute` → `analyze` → `report` and writing `artifacts/<appId>/reports/consolidated-report.{json,md}` plus a summary record under `.ape/memory/performance/<appId>/`.
   - Resuming outside `ape interactive` via the printed `ape orchestrate resume ...` command silently downgrades to deterministic stubs (`P11-F03`), and `ape exec "/resume ..."` fails with `validation_error` (`P11-F12`).

---

## 5. Event Streaming, Sessions, Cancellation, Checkpoint & Recovery

| Mechanism | Implementation Evidence | Audit Assessment | Status |
|---|---|---|---|
| Runtime Event Streaming | `packages/runtime/src/event-stream.ts` (`RuntimeEventStream`) | Bounded ring buffer, subscriber subscribe/unsubscribe lifecycle, per-event redaction; vault secrets not auto-registered (`P11-F18`) | **VERIFIED** |
| Session Persistence & Isolation | `packages/runtime/src/session-manager.ts` | Atomic JSON persistence under `.ape/sessions/<sessionId>.json`, file locking, active app tracking, redacted history (gaps on `--cookie`/`--refresh-token`, `P11-F18`) | **VERIFIED** |
| Cancellation | `MasterSupervisor.cancelOrchestration()` (`master-supervisor.ts`) + `ExecutionOrchestrator.cancelRun()` | Propagates `AbortController` to active tasks & child processes; marks downstream tasks cancelled; verified in unit & integration tests | **VERIFIED** |
| Checkpointing | `CheckpointManager` (`packages/orchestrator/recovery/checkpoint-manager.ts`) | Locked atomic JSON checkpoints under `.ape/checkpoints/<taskId>/`, Zod schema validation, corruption detection | **VERIFIED** |
| Crash & Interrupted Recovery | `TaskStateManager.recoverInterruptedTasks()`, `AdaptiveRecoveryService`, `ExecutionOrchestrator.recoverInterruptedRuns()` | Detects orphaned `running` tasks/runs on restart, classifies retryable vs exhausted attempts, preserves artifacts | **VERIFIED** |
| CLI & Cursor Parity | `.cursor/commands/ape*.md`, `.cursor/agents/ape-performance-engineer.md`, `apps/cli/src/` | Cursor commands delegate to `@ape/cli` without a second orchestrator; APE operates standalone with Cursor closed. Minor parity bugs: `.cursor/commands/ape.md:11` documents `--format json` instead of `--json` (`P11-F12`) and `/resume` absent from `ape exec` (`P11-F12`) | **PARTIALLY VERIFIED** |
