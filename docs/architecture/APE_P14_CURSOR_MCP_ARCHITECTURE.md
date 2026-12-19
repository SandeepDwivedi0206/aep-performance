# APE P14 Cursor & MCP Unified Architecture Guide

> **Canonical P14 Workflow:**
> **Record once -> Generate once -> Save permanently -> Execute repeatedly -> Analyze and compare**

---

## 1. Executive Overview

APE P14 transforms performance test engineering from one-off script generation into a durable, repeatable, local-first engineering workflow. Once a performance test script is compiled from an Intelligent Record & Play (P13) journey—or safely imported from an existing Apache JMeter (`.jmx`) or k6 (`.k6.js` / `.js` / `.mjs`) script—it is stored permanently as an immutable, semantically versioned asset under `performance-tests/<application-id>/<asset-id>/`.

From that point onward, operators can execute the saved asset repeatedly across workload profiles (`smoke`, `load`, `stress`, `spike`, `endurance`, `custom`) and target environments with **zero dependency** on `ego(lite)`, Playwright, browser sessions, Journey IR reconstruction, script compilation, or runtime AI/LLM providers.

P14 exposes this capability uniformly across three operator surfaces:

1. **CLI (`@ape/cli`):** Primary standalone product interface (`ape asset ...`, `ape exec ...`, `ape interactive`). APE operates 100% independently via the CLI without Cursor or any IDE.
2. **Cursor Integration (`.cursor/`):** Thin operator ergonomics via slash commands (`.cursor/commands/`), workspace rules (`.cursor/rules/`), specialist subagents (`.cursor/agents/`), and local stdio MCP configuration (`.cursor/mcp.json`).
3. **MCP Server (`@ape/mcp`):** Strict JSON-RPC 2.0 `stdio` adapter (`ape-mcp`) exposing 36 schema-validated tools, 2 static resources, 4 URI resource templates, and 4 guided prompts.

**Shared Runtime Invariant:** All three surfaces route 100% of operational behavior through `createApeRuntime()` and `MasterOrchestratorFacade` in `@ape/runtime`. There are no parallel orchestrators, duplicated routing tables, or policy bypasses.

---

## 2. Unified Shared Runtime Architecture

Every CLI invocation, Cursor slash command, natural-language instruction, and MCP tool/resource call enters the single `@ape/runtime` composition root created by `createApeRuntime()`.

```mermaid
flowchart TB
  subgraph Surfaces["Operator Surfaces (Thin Adapters Only)"]
    CLI["@ape/cli\nape asset ... | ape exec | ape interactive"]
    Cursor["Cursor IDE\n.cursor/commands/* | .cursor/rules/*\n.cursor/agents/* | .cursor/mcp.json"]
    MCP["@ape/mcp (ape-mcp)\nJSON-RPC 2.0 stdio Server\n36 Tools | 6 Resources/Templates | 4 Prompts"]
  end

  CLI --> RuntimeEntry
  Cursor -->|Slash / NL via CLI| CLI
  Cursor -->|JSON-RPC 2.0 stdio| MCP
  MCP --> RuntimeEntry

  subgraph Runtime["@ape/runtime — createApeRuntime()"]
    RuntimeEntry["ApeRuntime Composition Root"]
    Facade["MasterOrchestratorFacade"]
    Router["CommandRouter &\nAgentCommandRegistry"]
    Parser["NaturalLanguageIntentParser\n(Deterministic, Vendor-Free)"]
    Session["SessionManager"]
    AppCtx["ApplicationContextResolver"]
    Approval["ApprovalInteractionHandler\n(Fail-Closed)"]
    Events["RuntimeEventStream\n(Secret-Redacted)"]
    Plan["ExecutionPlanPresenter &\nOutputRenderer"]
    P13["P13RecordPlayService"]
  end

  RuntimeEntry --> Facade
  Facade --> Router
  Router --> Parser
  Facade --> Session
  Facade --> AppCtx
  Facade --> Approval
  Facade --> Events
  Facade --> Plan
  Facade --> P13

  subgraph Orchestration["@ape/orchestrator & @ape/agents"]
    Supervisor["MasterSupervisor &\nDeterministicPlannerAdapter"]
    AgentReg["AgentRegistry\n(incl. Agent O:\nlive-performance-asset-execution-agent)"]
  end

  Facade --> Supervisor
  Supervisor --> AgentReg

  subgraph Engines["@ape/integrations & @ape/policy & @ape/memory"]
    Policy["PolicyEngine &\nLocalSecretProvider\n(SSRF Async DNS, Allowlist, Redaction)"]
    AssetReg["PerformanceAssetRegistry\n(performance-tests/ & .ape/registry/)"]
    AssetImp["PerformanceAssetImporter\n(Static Inspection, Zero Execution)"]
    AssetExec["PerformanceAssetExecutor\n(20-Step Direct JMeter/k6 Pipeline)"]
    Memory["LocalMemoryManager\n(.ape/memory/ & .ape/indexes/)"]
    Audit["TamperEvidentAuditLogger"]
  end

  RuntimeEntry --> Policy
  RuntimeEntry --> AssetReg
  RuntimeEntry --> AssetImp
  RuntimeEntry --> AssetExec
  RuntimeEntry --> Memory
  AssetExec --> Policy
  AssetExec --> AssetReg
  AssetExec --> Audit
  AssetImp --> Policy
  AssetImp --> AssetReg
  Events -.->|notifications/message &\nnotifications/progress| MCP
```

### ASCII Layer View

```text
+-----------------------------------------------------------------------------+
|  @ape/cli (apps/cli)          |  Cursor (.cursor/*)  |  @ape/mcp (stdio)    |
+-----------------------------------------------------------------------------+
                                         |
                                         v
+-----------------------------------------------------------------------------+
|                       @ape/runtime — createApeRuntime()                     |
|  MasterOrchestratorFacade | CommandRouter | NaturalLanguageIntentParser     |
|  SessionManager | ApplicationContextResolver | ApprovalInteractionHandler   |
|  RuntimeEventStream | ExecutionPlanPresenter | OutputRenderer | P13 Service |
+-----------------------------------------------------------------------------+
                    |                                        |
                    v                                        v
+---------------------------------------+  +----------------------------------+
| @ape/orchestrator & @ape/agents       |  | @ape/integrations                |
| MasterSupervisor | AgentRegistry      |  | PerformanceAssetRegistry         |
| live-performance-asset-execution-agent|  | PerformanceAssetImporter         |
| (Agent O — zero node:fs imports)      |  | PerformanceAssetExecutor (JMeter |
+---------------------------------------+  | & k6 direct subprocess adapters) |
                    |                      +----------------------------------+
                    +-------------------+--------------------+
                                        v
+-----------------------------------------------------------------------------+
| @ape/policy (PolicyEngine, LocalSecretProvider, Redaction)                  |
| @ape/memory (LocalMemoryManager) | @ape/shared (Zod Contracts, Atomic I/O)  |
+-----------------------------------------------------------------------------+
| Local Filesystem Only: .ape/ | performance-tests/ | artifacts/runs/         |
+-----------------------------------------------------------------------------+
```

---

## 3. Cursor Integration Guide

Cursor acts strictly as a convenience operator layer over `@ape/cli`, `@ape/runtime`, and `@ape/mcp`. Every workflow can be executed identically from a terminal without Cursor.

### 3.1 All 16 Canonical Cursor Commands

All 16 canonical P13/P14 operational commands under `.cursor/commands/` delegate to `AgentCommandRegistry` and `MasterOrchestratorFacade`:

| #   | Slash Command       | Domain               | Approval Policy               | Purpose                                                                                                                                                                                                                               |
| --- | ------------------- | -------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `/ape`              | Autonomous E2E       | Conditional                   | Dynamic multi-agent orchestration across discovery, auth, APIs, journeys, correlation, workload, scripting, execution, analysis, and reporting.                                                                                       |
| 2   | `/ape-record`       | P13 Record & Play    | Conditional                   | Record an authorized browser/HTTP workflow via `ego(lite)`, Playwright, or controlled HTTP recorder with bounded bodies and secret redaction.                                                                                         |
| 3   | `/ape-explore`      | P13 Discovery        | None (read-only)              | Alias for `/explore`; bounded read-only browser and HTTP discovery of routes, assets, and API surfaces.                                                                                                                               |
| 4   | `/ape-journey`      | P13 Journey IR       | None                          | Alias for `/journey-agent`; reconstruct and validate Canonical Journey IR v2.0.0 from a recording.                                                                                                                                    |
| 5   | `/ape-correlate`    | P13 Correlation      | None                          | Alias for `/correlation-agent`; discover dynamic tokens, CSRF values, session IDs, and entity IDs into an 8-field `CorrelationPlan`.                                                                                                  |
| 6   | `/ape-data`         | P13 Test Data        | None                          | Generate collision-safe per-VU CSV datasets and secret-free `TestDataPlan` bindings.                                                                                                                                                  |
| 7   | `/ape-compile`      | P13 Compilation      | None                          | Deterministically compile validated Canonical Journey IR into Apache JMeter (`.jmx`) and/or k6 (`.k6.js`) scripts.                                                                                                                    |
| 8   | `/ape-replay`       | P13 Replay Gate      | None                          | Execute deterministic 1-VU, 1-iteration Apache JMeter replay validation required before load approval.                                                                                                                                |
| 9   | `/ape-load`         | P13 Load Test        | Conditional / Required        | Alias for `/load-agent`; execute replay-validated, explicitly approved load tests.                                                                                                                                                    |
| 10  | `/ape-analyze`      | P13 Analysis         | None                          | Alias for `/performance-agent`; evaluate SLAs, bottlenecks, capacity curves, and baseline regressions.                                                                                                                                |
| 11  | `/ape-report`       | P13 Reporting        | None                          | Alias for `/report`; generate consolidated evidence-backed JSON + Markdown performance reports.                                                                                                                                       |
| 12  | `/ape-asset`        | P14 Asset Lifecycle  | Conditional                   | Full 16-action reusable performance test asset manager (`list`, `show`, `validate`, `versions`, `compare`, `import`, `approve-import`, `register`, `run`, `runs`, `report`, `cancel`, `resume`, `activate`, `deprecate`, `rollback`). |
| 13  | `/ape-asset-run`    | P14 Direct Execution | Conditional                   | Execute a saved, validated performance test asset directly on JMeter or k6 via the 11-step operator experience (20-step executor pipeline).                                                                                           |
| 14  | `/ape-asset-import` | P14 Script Import    | Always (`approve-import`)     | Statically inspect and import a user-supplied `.jmx` or `.k6.js` / `.js` / `.mjs` script into `IMPORTED` quarantine (never auto-executes).                                                                                            |
| 15  | `/ape-asset-report` | P14 Run Report       | None                          | Retrieve immutable JSON + Markdown reports and baseline comparisons for an asset execution run.                                                                                                                                       |
| 16  | `/ape-github`       | Repository Context   | None (**Strictly Read-Only**) | Informational read-only local git branch/status summary and P14 no-write GitHub policy guidance. **NEVER** commits, pushes, merges, rebases, or creates/mutates PRs or issues.                                                        |

> **Additional Convenience Commands:** `AgentCommandRegistry` and `.cursor/commands/` also provide shorthand wrappers (`/ape-asset-list`, `/ape-asset-show`, `/ape-asset-validate`, `/ape-asset-versions`, `/ape-asset-runs`) and core workspace commands (`/help`, `/app`, `/credentials`, `/status`, `/cancel`, `/resume`, `/auth-agent`, `/api-agent`, `/workload-agent`, `/stress-agent`, `/spike-agent`, `/endurance-agent`, `/rca-agent`).

### 3.2 Natural-Language Intent Routing

`NaturalLanguageIntentParser` (`packages/runtime/src/intent-parser.ts`) deterministically converts natural-language prompts into validated `ParsedIntent` objects with **zero vendor LLM dependency**:

| Natural-Language Example                                                     | Resolved Command    | Extracted Args & Flags                                                                           |
| ---------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `"Run customer-payment using JMeter with the smoke profile against QA."`     | `/ape-asset-run`    | `args: ["customer-payment"]`, `flags: { engine: "jmeter", profile: "smoke", environment: "QA" }` |
| `"Execute the saved asset checkout-flow with k6 load profile for 5 minutes"` | `/ape-asset-run`    | `args: ["checkout-flow"]`, `flags: { engine: "k6", profile: "load", duration: "5m" }`            |
| `"Import ./scripts/checkout.jmx for shop-app"`                               | `/ape-asset-import` | `args: ["./scripts/checkout.jmx"]`, `flags: { app: "shop-app" }`                                 |
| `"List all saved performance test assets"`                                   | `/ape-asset`        | `args: ["list"]`                                                                                 |
| `"Validate performance asset customer-payment"`                              | `/ape-asset`        | `args: ["validate", "customer-payment"]`                                                         |
| `"Show versions for asset customer-payment"`                                 | `/ape-asset`        | `args: ["versions", "customer-payment"]`                                                         |
| `"Show the asset report for run-customer-payment-1734567890-a1b2c3"`         | `/ape-asset-report` | `args: ["run-customer-payment-1734567890-a1b2c3"]`                                               |
| `"Cancel asset run run-customer-payment-1734567890-a1b2c3"`                  | `/ape-asset`        | `args: ["cancel", "run-customer-payment-1734567890-a1b2c3"]`                                     |
| `"Resume asset run run-customer-payment-1734567890-a1b2c3"`                  | `/ape-asset`        | `args: ["resume", "run-customer-payment-1734567890-a1b2c3"]`                                     |

### 3.3 Workspace Rules (`.cursor/rules/`)

| Rule File                   | Scope & Enforcement                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ape-architecture.mdc`      | Local-first `.ape/` persistence (no DBs), CLI-only surface (no web UI), strict package boundaries, dynamic orchestration.                                                                                          |
| `ape-assets-mcp.mdc`        | P14 shared runtime invariant, immutable versioned asset layout vs `artifacts/runs/`, 7-state lifecycle, `Checksum != Trust` import safety, execution independence, MCP safety boundaries, read-only `/ape-github`. |
| `ape-runtime.mdc`           | Unified `@ape/runtime` command routing, Zod argument validation, fail-closed `ApprovalInteractionHandler`, mandatory secret redaction, vendor-free intent parsing.                                                 |
| `ape-security.mdc`          | Centralized `PolicyEngine`, 6 mandatory controls (allowed domains, read-only default, approvals, retries, timeouts, delegation limits), `SafeIdentifierSchema` + `ensureSafeSubpath`.                              |
| `ape-typescript.mdc`        | Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`), NodeNext `.js` imports, Zod boundary validation, typed `ApeError` subclasses.                                                      |
| `ape-agent-development.mdc` | Zero `node:fs` in `packages/agents/`, `AgentMemoryFacade` + `AgentCheckpointWriter` only, no hardcoded workflows.                                                                                                  |
| `ape-memory.mdc`            | Atomic writes, file locking, index integrity, and memory hygiene under `.ape/memory/`.                                                                                                                             |

### 3.4 Specialist Cursor Agents (`.cursor/agents/`)

| Agent                      | Role                                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ape-architect`            | Reviews and implements APE modules while enforcing strict package separation, local-first storage, Zod contracts, and `PolicyEngine` invariants.                                                                                                               |
| `ape-performance-engineer` | End-to-end autonomous performance engineering operator routing discovery, auth, API verification, P13 Record & Play, P14 reusable assets, approved execution, analysis, and reporting through `@ape/cli`, `@ape/runtime`, and `@ape/mcp`.                      |
| `ape-asset-operator`       | Specialist operator for Agent O (`PerformanceAssetRegistry`, `PerformanceAssetImporter`, `PerformanceAssetExecutor`): 7-state lifecycle transitions, import security review, repeatable JMeter/k6 execution, pause/resume/cancel, and immutable run reporting. |

### 3.5 `.cursor/mcp.json` Stdio Configuration

Cursor launches `@ape/mcp` locally over `stdio` using the repository configuration in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ape": {
      "command": "node",
      "args": ["packages/mcp/dist/bin.js"],
      "env": {
        "APE_WORKSPACE_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

The executable entry point (`packages/mcp/src/bin.ts`, exposed as bin `ape-mcp`) supports both environment variables and CLI flags:

- `--workspace <path>` / `-w <path>` / `--workspace=<path>` (defaults to `APE_WORKSPACE_ROOT`, then `process.cwd()`).
- `--session <id>` / `-s <id>` / `--session=<id>` (defaults to `APE_SESSION_ID`).
- All diagnostic logs are scrubbed via `redactSensitiveText()` and written strictly to `stderr` so `stdout` remains clean newline-delimited JSON-RPC 2.0.

---

## 4. Complete CLI Usage Guide (`ape asset`)

The CLI handler in `apps/cli/src/commands/p14-asset-commands.ts` exposes **16 subcommands** under `ape asset`, all delegating to `createApeRuntime({ workspaceRoot, mode: 'non_interactive' })`. Every output stream (JSON and text, `stdout` and `stderr`) is scrubbed via `@ape/policy` redaction.

### Exit Codes

- `0` (`EXIT_SUCCESS`): Operation completed cleanly.
- `1` (`EXIT_OPERATIONAL_ERROR`): Policy block, awaiting approval, integrity validation failure, or execution failure.
- `2` (`EXIT_USAGE_ERROR`): Missing or invalid subcommand, required positional argument, or flag validation error.

### All 16 Subcommands & Flags

| #   | Subcommand       | Synopsis                                                    | Key Flags                                                                                                                                                                                                                                                             |
| --- | ---------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `list`           | `ape asset list`                                            | `--application <id>` / `--app <id>`, `--engine <jmeter\|k6>` / `--tool`, `--status <state>`, `--tag <tag>`, `--json`                                                                                                                                                  |
| 2   | `show`           | `ape asset show <asset-id>`                                 | `--version <semver>`, `--json`                                                                                                                                                                                                                                        |
| 3   | `validate`       | `ape asset validate <asset-id>`                             | `--version <semver>`, `--json`                                                                                                                                                                                                                                        |
| 4   | `versions`       | `ape asset versions <asset-id>`                             | `--json`                                                                                                                                                                                                                                                              |
| 5   | `compare`        | `ape asset compare <asset-id> --from <v1> --to <v2>`        | `--from <v1>` (or pos 2), `--to <v2>` (or pos 3), `--json`                                                                                                                                                                                                            |
| 6   | `import`         | `ape asset import <file-path> --application <app-id>`       | `--file`/`--path`, `--application`/`--app`, `--engine <jmeter\|k6>`, `--asset-id <id>`, `--version <ver>`, `--environment`/`--env <env>`, `--url <baseUrl>`, `--name <name>`, `--description <desc>`, `--json`                                                        |
| 7   | `approve-import` | `ape asset approve-import <asset-id> --approved-by <actor>` | `--version <ver>` (defaults to active), `--approved-by <actor>` (required), `--reason <text>`, `--activate`, `--json`                                                                                                                                                 |
| 8   | `register`       | `ape asset register <asset-id> --application <app-id>`      | `--application`/`--app`, `--version <ver>`, `--jmx <path>`, `--k6 <path>` (at least one required), `--status <state>`, `--environment`/`--env`, `--url <baseUrl>`, `--name <name>`, `--description <desc>`, `--json`                                                  |
| 9   | `run`            | `ape asset run <asset-id>`                                  | `--version <ver>`, `--engine`/`--tool <jmeter\|k6>`, `--profile <name>` (default `smoke`), `--environment`/`--env <env>`, `--url <baseUrl>`, `--vus <n>`, `--duration <sec\|dur>`, `--iterations <n>`, `--ramp-up <sec>`, `--approve --approved-by <actor>`, `--json` |
| 10  | `runs`           | `ape asset runs [asset-id]`                                 | Optional positional `<asset-id>`, `--json`                                                                                                                                                                                                                            |
| 11  | `report`         | `ape asset report <run-id>`                                 | `--json` (returns `{ run, report }`; text mode renders Markdown report)                                                                                                                                                                                               |
| 12  | `cancel`         | `ape asset cancel <run-id>`                                 | `--cancelled-by <actor>`, `--reason <text>`, `--json`                                                                                                                                                                                                                 |
| 13  | `resume`         | `ape asset resume <run-id> --approve --approved-by <actor>` | `--approve` (required), `--approved-by <actor>` (required), `--reason <text>`, `--json`                                                                                                                                                                               |
| 14  | `activate`       | `ape asset activate <asset-id> --version <ver>`             | `--version <ver>` (required), `--json`                                                                                                                                                                                                                                |
| 15  | `deprecate`      | `ape asset deprecate <asset-id>`                            | `--version <ver>` (defaults to active), `--reason <text>`, `--json`                                                                                                                                                                                                   |
| 16  | `rollback`       | `ape asset rollback <asset-id> --version <ver>`             | `--version <ver>` (required), `--json`                                                                                                                                                                                                                                |

### Common CLI Examples

```bash
# 1. Inspect and import an existing JMeter script (never auto-executes)
ape asset import ./tests/checkout.jmx --application shop-app --engine jmeter --url https://qa.example.internal

# 2. Explicitly approve the inspected import and promote to ACTIVE
ape asset approve-import checkout --version 1.0.0 --approved-by jane.doe --reason "Static inspection clean" --activate

# 3. Validate cryptographic integrity & security status
ape asset validate checkout --json

# 4. Run a 1-VU smoke check directly (no approval required)
ape asset run checkout --engine jmeter --profile smoke --environment local

# 5. Start a load test (pauses in awaiting_approval if --approve omitted)
ape asset run checkout --profile load --environment qa --json
# Resume the paused run with explicit operator approval
ape asset resume run-checkout-1734567890-a1b2c3 --approve --approved-by jane.doe --reason "QA load window approved"

# 6. Inspect runs, render report, compare versions, or roll back
ape asset runs checkout
ape asset report run-checkout-1734567890-a1b2c3
ape asset compare checkout --from 1.0.0 --to 1.1.0
ape asset rollback checkout --version 1.0.0
```

---

## 5. MCP Server Architecture (`@ape/mcp`)

`@ape/mcp` (`packages/mcp/src/index.ts`, `resources.ts`, `prompts.ts`, `bin.ts`) is a thin JSON-RPC 2.0 `stdio` adapter that contains **zero** duplicated recording, correlation, compilation, inspection, or execution logic.

### 5.1 JSON-RPC 2.0 Stdio Lifecycle

1. **Startup (`ape-mcp`):** Parses `--workspace`/`--session` (or `APE_WORKSPACE_ROOT`/`APE_SESSION_ID`), constructs `ApeMcpServer`, and binds newline-delimited JSON-RPC 2.0 reading on `process.stdin` and writing on `process.stdout` via `startStdio()`.
2. **Initialization (`initialize`):** Validates `InitializeParamsSchema`; if `params.sessionId` is supplied, initializes or resumes the session via `runtime.sessionManager.getOrCreateSession(sessionId)`. Returns `protocolVersion: "2024-11-05"`, `serverInfo: { name: "@ape/mcp", version: "0.1.0" }`, and capabilities (`tools`, `resources`, `prompts`, `logging`).
3. **Handshake & Health:** Handles `notifications/initialized` and `ping`.
4. **Discovery & Dispatch:**
   - `tools/list` -> 36 tool descriptors (`APE_MCP_TOOLS`).
   - `tools/call` -> validates `ToolCallParamsSchema` and per-tool strict Zod schema, allocates an `AbortController` tracked in `inFlightRequests`, and delegates to `ApeRuntime`.
   - `resources/list` -> 2 static resources (`ape://assets`, `ape://workspace/status`).
   - `resources/templates/list` -> 4 URI templates (`ape://assets/{assetId}/manifest`, `.../versions`, `.../runs`, `ape://runs/{runId}/report`).
   - `resources/read` -> validates URI scheme and path segments with `assertSafeResourceSegment()`, delegates to `ApeRuntime`, and returns redacted JSON.
   - `prompts/list` & `prompts/get` -> 4 guided operational prompts with Zod argument validation and secret scrubbing.
5. **Graceful Shutdown:** On `SIGINT`, `SIGTERM`, or `stdin` EOF, aborts all in-flight `AbortController` handles, unsubscribes from `RuntimeEventStream`, clears tracking maps, and awaits `runtime.dispose()`.

### 5.2 Session Management

`ApeMcpServer` lazily initializes a single `ApeRuntime` per server process (`mode: 'non_interactive'`). When `sessionId` is configured at startup or supplied in `initialize`, `SessionManager` persists non-secret session state under `.ape/state/` and tags all forwarded `RuntimeEvent` notifications with `sessionId`.

### 5.3 `RuntimeEventStream` Notification Forwarding

Upon attaching to `ApeRuntime`, `ApeMcpServer` subscribes to `runtime.eventStream` and forwards every event over `stdout` as JSON-RPC 2.0 notifications:

- **`notifications/message`:** Every `RuntimeEvent` (including P14 events `asset_registered`, `asset_imported`, `asset_validated`, `asset_status_changed`, `asset_deprecated`, `asset_approval_required`, `asset_execution_started`, `asset_execution_progress`, `asset_execution_completed`, `asset_execution_failed`, `asset_execution_cancelled`, `asset_execution_resumed`) is redacted via `redactUnknownValue()` and emitted with `logger: "@ape/mcp"` and severity mapped to `error` (`*failed`/`*error`), `warning` (`*approval*`/`*cancelled*`/`*blocked*`), or `info`.
- **`notifications/progress`:** For every in-flight `tools/call` request whose `_meta.progressToken` was provided by the MCP client, each incoming runtime event increments `progress` and emits a redacted `notifications/progress` message.

### 5.4 Cancellation Propagation (`notifications/cancelled`)

When an MCP client sends `notifications/cancelled` with `{ requestId, reason? }`:

1. `ApeMcpServer.cancelRequest()` looks up `inFlightRequests.get(requestId)` and invokes `controller.abort(reason)`.
2. For `ape_execute_asset` and `ape_resume_asset_run`, `controller.signal` is passed as `abortSignal` into `PerformanceAssetExecutor`.
3. `PerformanceAssetExecutor` forwards the signal into `LocalJMeterExecutionAdapter` / `LocalK6ExecutionAdapter` -> `runLocalEngineProcess()`.
4. On abort, `terminateChildProcess()` kills the subprocess tree (`taskkill /pid <pid> /T /F` on Windows, `SIGTERM` on POSIX), writes a redacted `engine.log`, persists a `cancelled` `AssetRunRecord` and `checksums.json`, and emits `asset_execution_cancelled`.

### 5.5 Strict Input Validation & Prohibited Operations

Every MCP tool and resource enforces strict Zod schemas:

- `StrictSafeIdSchema`: `SafeIdentifierSchema` (`^(_global|[a-zA-Z0-9][a-zA-Z0-9._-]*)$`, max 128 chars) plus explicit rejection of `/`, `\`, `\0`, and `..`.
- `StrictSemverSchema`: Valid semver string rejecting path separators, NUL bytes, and `..`.
- `SafeFilePathSchema`: Max 512 chars, zero NUL bytes, zero `..` parent traversal segments.
- `SafeActorSchema`: Trimmed non-empty string (1–128 chars), zero NUL/CR/LF control characters.
- `SafeHttpUrlSchema`: Valid URL restricted strictly to `http://` and `https://`.
- Resource URI segments (`assertSafeResourceSegment`): Rejects `\0`, `/`, `\`, `..`, and `%` (encoded traversal).

**Explicitly Prohibited Operations in `@ape/mcp`:**

- **Zero arbitrary shell execution** (no `exec`, `bash`, `powershell`, or command-runner tools).
- **Zero unrestricted filesystem access** (no generic file read/write/list tools; only workspace-contained asset & run operations).
- **Zero unrestricted outbound HTTP exposure** (every target URL passes `PolicyEngine` allowlist + async DNS SSRF validation).
- **Zero git/GitHub mutations** (`/ape-github` is strictly informational and read-only).

---

## 6. Security & Safety Architecture

### 6.1 Async DNS-Rebinding SSRF Protection & No Self-Allowlisting

Before executing any saved asset, `PerformanceAssetExecutor` (Step 9) calls `PolicyEngine.assertNetworkRequestAllowedAsync()`:

- Evaluates static URL safety (`validateTargetUrlSafety`), rejecting embedded credentials (`user:pass@host`), disallowed schemes/ports, cloud metadata endpoints (`isCloudMetadataHost`), and link-local ranges (`isLinkLocalAddress`).
- Performs live DNS resolution (`validateTargetUrlWithDns`) and **fails closed** if DNS lookup fails, returns no addresses, or resolves to cloud metadata, link-local, or unauthorized private/reserved IP ranges (preventing DNS rebinding attacks).
- **No hostname self-allowlisting:** The target URL's own hostname is **never** automatically appended to the allowlist. Authorization is granted solely from `policy.allowedDomains` plus any explicitly caller-authorized `extraAllowedDomains`.

### 6.2 JMeter `-q` Ephemeral Secret Hygiene & Raw Log Cleanup

In `LocalJMeterExecutionAdapter` (`packages/integrations/src/execution-engine.ts`):

- Every runtime property key is classified with `isSensitiveRuntimeProperty(key)` (matching `isSensitiveKey(key)`, `^ape\.auth\.`, or `/pass|secret|token|key|auth/i`).
- Non-sensitive properties are passed on the command line via `-Jkey=value`.
- Sensitive properties are **never** passed on the command line (avoiding exposure in `ps` / process tables). Instead, they are formatted as an escaped Java `.properties` file at `.ephemeral-secrets-<uuid>.properties` inside the run directory with permissions `chmod 0o600` and supplied via JMeter's `-q` flag.
- JMeter writes its raw diagnostic log to `.raw-jmeter.log` (`-j`).
- In a guaranteed `finally` block:
  1. The ephemeral `-q` secret properties file is deleted (`rm(..., { force: true })`).
  2. `.raw-jmeter.log` is read, scrubbed with `redactSensitiveText(rawLog, allKnownSecrets)`, and written atomically to `jmeter.log` (and subsequently copied/redacted to `engine.log`).
  3. `.raw-jmeter.log` is deleted unconditionally.

### 6.3 Import Approval != Checksum Integrity (`Checksum != Trust`)

- Computing a SHA-256 digest (`sha256`) verifies **file integrity** (tamper detection) only—it never establishes **trust** for a user-supplied script.
- Every imported script passes static inspection (`inspectPerformanceScript`) with **zero code execution**.
- Scripts containing embedded raw secrets are **always rejected** and never persisted—even when `registerBlockedOnFailure: true`.
- Clean imports are staged in `IMPORTED` status with `trusted: false`, `requiresApproval: true`, and `autoExecuted: false`.
- Execution is hard-blocked until an operator reviews the `ScriptInspectionReport` and explicitly runs `approve-import` (`ape asset approve-import` / `ape_approve_asset_import`) with a non-empty `approvedBy` actor identity.

### 6.4 Fail-Closed Approval Gates & Audit Trail

- `smoke` profiles (1 VU, non-production, APE-generated, `requiresApproval: false`) may execute without load approval.
- `load`, `stress`, `spike`, `endurance`, `production` environments, user-imported assets, and any manifest/profile with `requiresApproval: true` **fail closed** unless both `approve: true` and a non-empty `approvedBy` actor are supplied.
- When blocked for approval, `PerformanceAssetExecutor` persists an immutable `awaiting_approval` run record and a secret-free `checkpoint.json`, records an `asset.execute.blocked_approval` entry in `TamperEvidentAuditLogger`, emits `asset_approval_required`, and returns deterministic resume instructions (`ape asset resume <runId> --approve --approved-by <actor>` or `ape_resume_asset_run`).
- Approved executions record a hash-chained `asset.execute.approved` entry in `TamperEvidentAuditLogger`, storing its `auditEntryId` (`entryHash`) inside `execution.json`.
