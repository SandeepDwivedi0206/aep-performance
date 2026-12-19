# APE Unified Runtime Architecture (`@ape/runtime`)

**Status:** Implemented (APE P10)
**Package:** `@ape/runtime` (`packages/runtime/`)
**Primary Entry Point:** `createApeRuntime(options: CreateApeRuntimeOptions): Promise<ApeRuntime>`

---

## 1. Architectural Overview

APE P10 unifies all interactive CLI sessions (`ape interactive`), non-interactive CLI invocations (`ape exec`, `ape auth`, `ape app`, `ape credentials`, `ape verify-api`, `ape consolidated-report`), and optional Cursor operator workflows (`.cursor/commands/ape*.md`) onto a single canonical runtime package: **`@ape/runtime`**.

Rather than duplicating orchestration, policy, memory, or execution logic, `@ape/runtime` composes the existing APE foundational packages into a cohesive, event-streaming, policy-governed runtime surface backed by `MasterSupervisor`, `PolicyEngine`, `LocalMemoryManager`, `LocalSecretProvider`, and `ExecutionOrchestrator`.

### Strict Acyclic Package DAG

APE enforces a strict directed acyclic graph (DAG) across its monorepo packages (verified continuously by `tests/architecture/architecture-boundaries.test.ts`):

```text
@ape/shared
  ├── @ape/policy
  └── @ape/memory
        ├── @ape/agents         (zero node:fs imports; memory/checkpoint facades only)
        └── @ape/integrations   (policy-guarded external observation, engines, reporting)
              └── @ape/orchestrator   (MasterSupervisor, TaskGraph, PlannerAdapter, CheckpointManager)
                    └── @ape/runtime  (unified runtime facade, command router, session/context, event stream)
                          └── @ape/cli (interactive terminal & non-interactive CLI commands)
```

Key architectural invariants:

- **Zero circular dependencies**: No lower-layer package imports `@ape/runtime` or `@ape/cli`.
- **Single orchestration engine**: `@ape/runtime` delegates all multi-agent planning, dependency resolution, checkpointing, pause/resume, and cancellation directly to `MasterSupervisor` in `@ape/orchestrator`.
- **Local-first source of truth**: All durable state, memory, checkpoints, indexes, sessions, and credential profile metadata live under `.ape/` in the local repository filesystem.

---

## 2. Runtime Modules (`packages/runtime/src/`)

`@ape/runtime` is structured into 10 core runtime modules plus live specialist agent bindings and the unified bootstrap entry point:

| #   | Module                        | File                      | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `CommandRouter`               | `command-router.ts`       | Routes slash commands and natural-language instructions through registry lookup, Zod argument validation, required-context checks (`workspace`, `application`, `credentials`), mode enforcement, and bound handler execution. Never silently swallows unknown commands; emits explicit statuses (`completed`, `failed`, `cancelled`, `blocked`, `needs_approval`, `validation_error`, `not_implemented`).                                                                                               |
| 2   | `NaturalLanguageIntentParser` | `intent-parser.ts`        | Vendor-independent deterministic parser (`tokenizeCommandInput`, regex rule engine, entity extractors for URLs, VUs, durations, application IDs, and credential profiles). Validates every parsed intent against `ParsedIntentSchema` from `@ape/shared`.                                                                                                                                                                                                                                               |
| 3   | `SessionManager`              | `session-manager.ts`      | Persists and manages durable `RuntimeSessionState` records under `.ape/state/sessions/<sessionId>.json` using `withFileLock`, `atomicWriteJson`, `ensureSafeSubpath`, and `assertNoRawSecretsInSerializedData`. Tracks active application, credential profile, active orchestration, environment, and redacted command history.                                                                                                                                                                         |
| 4   | `ApplicationContextResolver`  | `app-context-resolver.ts` | Resolves active `ApplicationConfig` (via `ApplicationRegistry`) and `CredentialProfileRecord` metadata under `.ape/state/credential-profiles/<profileName>.json`. Delegates all secret values exclusively to `LocalSecretProvider` (`setProfileSecret`, `rotateProfileSecret`, `checkCredentialAvailability`) and never stores raw secrets in profile files.                                                                                                                                            |
| 5   | `AgentCommandRegistry`        | `command-registry.ts`     | Versioned (`REGISTRY_VERSION = '1.0.0'`) registry of all 19 built-in APE slash commands, aliases, capability mappings, policy requirements, approval modes, timeouts, and Zod-backed argument validators. Supports registering extension commands without mutating built-in definitions.                                                                                                                                                                                                                |
| 6   | `MasterOrchestratorFacade`    | `orchestrator-facade.ts`  | Binds all 19 slash commands and natural-language intents onto `MasterSupervisor`, `PolicyEngine`, `SessionManager`, `ApplicationContextResolver`, `ExecutionOrchestrator`, `RuntimeEventStream`, `ExecutionPlanPresenter`, `ApprovalInteractionHandler`, and `OutputRenderer`. Handles `executeInput`, `resumeOrchestration`, `cancelOrchestration`, and mandatory input redaction (`redactCommandInputForHistory`).                                                                                    |
| 7   | `ExecutionPlanPresenter`      | `plan-presenter.ts`       | Computes topological execution waves from `OrchestrationPlan` / `AgentTask[]` using `TaskGraph.topologicalSort` and renders redacted dependency trees in terminal text (`renderTerminal`), Markdown (`renderMarkdown`), and strict JSON (`renderJson`) with `READ-ONLY` / `MUTATING` / `APPROVAL REQUIRED` / `APPROVED:<operator>` badges and missing-capability diagnostics.                                                                                                                           |
| 8   | `ApprovalInteractionHandler`  | `approval-handler.ts`     | Unified approval gate for both `interactive` (prompt callback) and `non_interactive` (CLI/CI) modes. Maintains an auditable `ApprovalLedgerEntry[]` and emits `approval_requested` / `approval_resolved` runtime events. Fails closed in non-interactive mode unless explicit `--approve --approved-by <operator>` authorization is provided; requires operator identity on `high`/`critical` risk actions.                                                                                             |
| 9   | `RuntimeEventStream`          | `event-stream.ts`         | Pub/sub event stream delivering Zod-validated `RuntimeEvent` objects (`session_started`, `command_parsed`, `plan_presented`, `orchestration_started`, `task_started`, `task_progress`, `task_completed`, `task_failed`, `approval_requested`, `approval_resolved`, `orchestration_completed`, `orchestration_cancelled`, `orchestration_failed`, `warning`, `error`) with a bounded ring buffer (default `500` events) and mandatory secret scrubbing via `redactSensitiveText` / `redactUnknownValue`. |
| 10  | `OutputRenderer`              | `output-renderer.ts`      | Renders command results, help tables, session status, task progress, API verification summaries, authentication summaries, and structured errors in `text` or strict `json` mode, scrubbing every output through `@ape/policy` redaction utilities.                                                                                                                                                                                                                                                     |

### Live Specialist Agent Bindings (`live-agent-bindings.ts`)

`registerLiveRuntimeAgents(registry, deps)` registers 10 real, engine-backed specialist agents (`specializationWeight: 10`, `deterministicTestAgent: false`) into `AgentRegistry` alongside the deterministic baseline agents:

1. `live-discovery-agent` (`application-discovery`, `live-exploration`, `browser-exploration`, `application-topology`) — runs `ApplicationDiscoveryService` / `LiveHttpExplorer`.
2. `live-auth-intelligence-agent` (`authentication-intelligence`, `auth-discovery`) — runs `AuthorizedAuthTrafficObserver`, `analyzeAuthenticationProfile`, `AuthProfileStore`, and `saveSanitizedAuthProfile`.
3. `live-api-verification-agent` (`api-verification`, `api-intelligence`) — runs `ApiVerificationEngine` with 8-category risk-classified verification.
4. `live-journey-modeling-agent` (`journey-modeling`, `journey-intelligence`) — runs `analyzeJourneys`, `validateJourneyIR`, and `JourneyCatalogStore`.
5. `live-correlation-analysis-agent` (`correlation-analysis`, `parameterization`, `test-data-intelligence`) — runs auth-aware `buildCorrelationPlan`, `validateCorrelationPlan`, and `CorrelationPlanStore`.
6. `live-workload-modeling-agent` (`workload-modeling`, `workload-modelling`) — runs `buildWorkloadProfile`, `enforceWorkloadSafetyPolicy`, and `WorkloadAndScriptStore`.
7. `live-script-generation-agent` (`script-generation`, `script-validation`) — runs auth-aware `WorkloadAndScriptStore.generateAndPersistScript` for k6 and JMeter.
8. `live-load-execution-agent` (`load-execution`, `requiresApproval: true`) — enforces `PolicyEngine.assertLoadTestWithinSafetyBounds`, resolves ephemeral env-only secret injection, and runs `ExecutionOrchestrator.submitRun` (`LocalK6ExecutionAdapter`, `LocalJMeterExecutionAdapter`, or `DeterministicLoadExecutionAdapter`).
9. `live-performance-analysis-agent` (`performance-analysis`, `bottleneck-analysis`, `capacity-engineering`, `regression-intelligence`, `root-cause-analysis`, `rca-analysis`) — runs `analyzePerformanceRun`, `compareAgainstBaseline`, and `PerformanceIntelligenceStore`.
10. `live-report-generation-agent` (`report-generation`) — runs `ConsolidatedReportBuilder.buildAndSave` to produce secret-free JSON and Markdown reports.

### Runtime Bootstrap (`runtime-bootstrap.ts`)

`createApeRuntime(options: CreateApeRuntimeOptions)` is the single unified factory that:

1. Initializes `.ape/` workspace directories via `ensureApeWorkspace`.
2. Loads `PolicyEngine` from the workspace policy file (or accepts an injected `PolicyEngine`).
3. Initializes `LocalMemoryManager`, `LocalSecretProvider`, `ApplicationRegistry`, `ApplicationContextResolver`, `SessionManager`, `RuntimeEventStream`, `ExecutionPlanPresenter`, `OutputRenderer`, `ApprovalInteractionHandler`, and `ExecutionOrchestrator`.
4. Registers all specialist agent suites (P0–P10 + `registerLiveRuntimeAgents`) into `AgentRegistry`.
5. Wires `MasterSupervisor`, `AgentCommandRegistry`, `NaturalLanguageIntentParser`, `CommandRouter`, and `MasterOrchestratorFacade`.
6. Exposes `executeInput(rawInput, opts)` and `dispose()` (which gracefully cancels any active orchestration and clears the event stream buffer).

---

## 3. Dual Interface Model (Standalone CLI vs. Cursor)

APE supports two operator interfaces over the **exact same `@ape/runtime` contracts**:

1. **Standalone CLI & Interactive Terminal (`@ape/cli`)**:
   - Interactive shell: `ape interactive [--session <id>] [--app <appId>] [--workspace <dir>]`
   - Non-interactive commands: `ape exec "<command-or-nl>"`, `ape auth <analyze|inspect|validate> <appId>`, `ape app <add|list|select|inspect>`, `ape credentials <configure|check|rotate|delete|list>`, `ape verify-api <appId>`, `ape consolidated-report <appId>`.
   - Works completely independently in local terminals, SSH sessions, and CI/CD pipelines.

2. **Cursor Operator Interface (`.cursor/`)**:
   - Optional developer/operator workflows via `.cursor/commands/ape*.md`, `.cursor/rules/ape-runtime.mdc`, and `.cursor/agents/ape-performance-engineer.md`.
   - Delegates directly to the canonical `@ape/cli` / `@ape/runtime` commands and contracts rather than implementing parallel orchestration logic.
   - **Cursor is strictly optional and is NEVER a mandatory runtime dependency.**

---

## 4. Security Boundaries & Persistence Invariants

APE enforces defense-in-depth across every runtime boundary:

| Boundary                                    | Enforcement Mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Agent Filesystem Isolation**              | Specialist agents under `packages/agents/` must **never** import `node:fs`, `node:fs/promises`, or `fs` (verified by `tests/architecture/architecture-boundaries.test.ts`). All persistence goes through `AgentContext.memory` and `AgentContext.checkpoints`.                                                                                                                                                                                                                 |
| **Local-First `.ape/` Persistence**         | Sessions (`.ape/state/sessions/`), credential profile metadata (`.ape/state/credential-profiles/`), memory (`.ape/memory/`), indexes (`.ape/indexes/`), and checkpoints (`.ape/state/checkpoints/`) use atomic writes (`atomicWriteJson`) + file locks (`withFileLock`) + path containment (`ensureSafeSubpath`, `SafeIdentifierSchema`).                                                                                                                                      |
| **Vault Isolation (`LocalSecretProvider`)** | Raw secret values are stored exclusively in `.ape/.secrets.local.json` (git-ignored, `0o600` permissions) or supplied via environment variables. Credential profile metadata files store only `SecretReference` pointers (`env` or `local_vault_ref`).                                                                                                                                                                                                                         |
| **Write-Time Raw Secret Blocking**          | `assertNoRawSecretsInSerializedData` (`packages/shared/src/secret-guard.ts`) and `LocalMemoryManager` (`putJson` / `putMarkdown`) reject any write containing raw Bearer tokens, JWTs, Basic auth headers, PEM private keys, AWS access keys, or plaintext secret assignments (`UNREDACTED_SECRET_PERSISTENCE_BLOCKED`), while permitting safe runtime placeholders (`__ENV.*`, `process.env.*`, `${...}`, `{{...}}`, `vuAuth.*`, `authState.*`, `vars.get(...)`, `__P(...)`). |
| **Session History & Stream Redaction**      | `redactCommandInputForHistory` scrubs secret flags (`--password`, `--token`, `--client-secret`, `--secret`, `--api-key`, `--value`) and `/credentials rotate` positional values before writing to session history. `RuntimeEventStream`, `ExecutionPlanPresenter`, and `OutputRenderer` scrub all messages and JSON payloads through `redactSensitiveText` / `redactUnknownValue`.                                                                                             |
| **Fail-Closed Approvals & Policy**          | `PolicyEngine` enforces domain allowlists, read-only default exploration, approval-required actions, execution timeouts, delegation limits, auth origin safety, API verification risk gates, and load safety bounds. `ApprovalInteractionHandler` fails closed in non-interactive mode without explicit operator attribution.                                                                                                                                                  |
