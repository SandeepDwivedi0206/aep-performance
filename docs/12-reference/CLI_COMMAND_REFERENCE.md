# 12.1 CLI Command Reference

> **Scope:** Complete, code-verified reference for every CLI command and subcommand in `@ape/cli` (`v0.1.0`), plus all **34 interactive slash commands** in `@ape/runtime` and all **36 MCP tools** in `@ape/mcp`.
>
> **Source files:** [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts), [`apps/cli/src/commands/p2-commands.ts`](../../apps/cli/src/commands/p2-commands.ts), [`apps/cli/src/commands/p3-commands.ts`](../../apps/cli/src/commands/p3-commands.ts), [`apps/cli/src/commands/p5-commands.ts`](../../apps/cli/src/commands/p5-commands.ts), [`apps/cli/src/commands/p6-commands.ts`](../../apps/cli/src/commands/p6-commands.ts), [`apps/cli/src/commands/p7-commands.ts`](../../apps/cli/src/commands/p7-commands.ts), [`apps/cli/src/commands/p10-commands.ts`](../../apps/cli/src/commands/p10-commands.ts), [`apps/cli/src/commands/p14-asset-commands.ts`](../../apps/cli/src/commands/p14-asset-commands.ts), [`packages/runtime/src/command-registry.ts`](../../packages/runtime/src/command-registry.ts), [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts).

---

## Global Conventions, Exit Codes & Parsing Rules

- **Binary:** `ape <command> [subcommand] [positional...] [--flag value] [--bool-flag]`
- **Global flags:** `--help` / `-h`, `-v` / `--version` (when no positional precedes `--version`), `--json` (supported by inspection/reporting/asset commands)
- **Exit Codes:**
  - `0` (`EXIT_SUCCESS`) — Command succeeded
  - `1` (`EXIT_OPERATIONAL_ERROR`) — Runtime, policy, validation, storage, or execution failure *(note: `p7-commands.ts` usage errors also return `1`)*
  - `2` (`EXIT_USAGE_ERROR`) — Invalid or missing CLI arguments (`cli-runner.ts`, `p2`, `p3`, `p5`, `p6`, `p10`, `p14`)
- **Important `parseArgv` rule:** Always place boolean flags (`--json`, `--approve`, `--verify`, `--overwrite`, `--with-browser`, `--allow-mutations`) **after** positional arguments so they do not greedily consume a positional argument as a string value.
- **`--approved-by` vs `--approve-by`:** Use `--approved-by <actor>` everywhere. (`orchestrate resume`, `exec`, `verify-api`, and `/resume` accept both; `run`, `discover`, `explore`, `asset run|resume|approve-import`, `/load-agent`, `/ape`, `/ape-asset` accept `--approved-by` only.)

---

## 1. Core Workspace & Security Commands

### `ape help [group]`
- **Syntax:** `ape help [group]`
- **Mandatory args:** None
- **Optional args:** `group` (`orchestrate`, `app`, `discover`, `explore`, `memory`, `agent`, `task`, `asset`, etc.)
- **Defaults:** Displays top-level command groups when `group` is omitted.
- **Example:** `ape help asset`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  APE CLI v0.1.0 — Group: asset
  Usage: ape asset <list|show|validate|versions|compare|import|approve-import|register|activate|rollback|deprecate|run|runs|report|cancel|resume> ...
  ```
- **Common failures:** Unknown help group prints general help or usage warning.
- **Related:** `ape version`, `/help`

### `ape version`
- **Syntax:** `ape version` (or `ape -v` / `ape --version`)
- **Mandatory / Optional args:** None
- **Example:** `ape version`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  ape 0.1.0 (schema 1.0.0)
  ```
- **Common failures:** Passing `--version <ver>` *after* a positional command (like `ape asset show my-asset --version 1.0.0`) is parsed as the `--version` flag, not the CLI version.
- **Related:** `ape doctor`

### `ape init [--name <projectName>]`
- **Syntax:** `ape init [--name <projectName>]`
- **Mandatory args:** None
- **Optional args:** `--name <projectName>` (default: current directory name)
- **Example:** `ape init --name checkout-perf`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Initialized APE workspace "checkout-perf" (schema 1.0.0)
  Created .ape/, config/policies/default-policy.json, config/applications/, artifacts/
  ```
- **Common failures:** Directory permission errors; invalid JSON in an existing `.ape/config.json`.
- **Related:** `ape doctor`, `ape app add`

### `ape doctor`
- **Syntax:** `ape doctor`
- **Mandatory / Optional args:** None
- **Example:** `ape doctor`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Workspace directories: OK
  Schema compatibility: OK (v1.0.0)
  Checkpoints & memory integrity: OK
  Secret vault & .gitignore: OK
  Audit hash chain: OK (12 entries verified)
  ```
- **Common failures:** `APE_STORAGE_CORRUPTION` on corrupted memory/checkpoint files; warnings for `secret_vault_legacy_plaintext` or missing `.gitignore` rules; audit chain mismatch.
- **Related:** `ape security verify`, `ape init`

### `ape security verify`
- **Syntax:** `ape security verify`
- **Mandatory / Optional args:** None
- **Example:** `ape security verify`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Audit log chain valid: true (entriesChecked: 12, logPath: .ape/state/audit-log.ndjson)
  ```
- **Common failures:** Exit `1` if `.ape/state/audit-log.ndjson` has a hash mismatch, discontinuity, or malformed JSON line.
- **Related:** `ape doctor`

---

## 2. Orchestration Commands

### `ape orchestrate "<objective>"`
- **Syntax:** `ape orchestrate "<objective>" [--app <appId>] [--url <targetUrl>] [--capabilities <cap1,cap2>] [--id <orchestrationId>]`
- **Mandatory args:** `<objective>` (quoted string)
- **Optional args:** `--app <appId>`, `--url <targetUrl>`, `--capabilities <csv>`, `--id <orchestrationId>` (default: auto-generated ID)
- **Example:** `ape orchestrate "Discover APIs and model baseline load" --app demo-app --url http://localhost:3000`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Orchestration orch-20261219-01 completed (or paused: needs_approval)
  Tasks: 4 completed, 0 failed, 1 needs_approval
  ```
- **Common failures:** `APE_POLICY_VIOLATION` (domain not in `allowedDomains`); `APE_APPROVAL_REQUIRED` (pauses for `ape orchestrate resume`).
- **Related:** `ape orchestrate status`, `ape orchestrate resume`, `ape task graph`

### `ape orchestrate status <id>`
- **Syntax:** `ape orchestrate status <id>`
- **Mandatory args:** `<id>` (orchestration ID)
- **Example:** `ape orchestrate status orch-20261219-01`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Orchestration: orch-20261219-01 | Status: awaiting_approval | Tasks: 4/5 completed
  ```
- **Common failures:** `APE_NOT_FOUND` if `<id>` does not exist.
- **Related:** `ape orchestrate inspect`, `ape orchestrate history`

### `ape orchestrate inspect <id>`
- **Syntax:** `ape orchestrate inspect <id>`
- **Mandatory args:** `<id>`
- **Example:** `ape orchestrate inspect orch-20261219-01`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Full orchestration plan, task statuses, shared context facts, and conflict records...
  ```
- **Common failures:** `APE_NOT_FOUND`.
- **Related:** `ape orchestrate status`, `ape task graph`

### `ape orchestrate history <id>`
- **Syntax:** `ape orchestrate history <id> [--type <eventType>] [--task <taskId>]`
- **Mandatory args:** `<id>`
- **Optional args:** `--type <eventType>`, `--task <taskId>`
- **Example:** `ape orchestrate history orch-20261219-01 --type task_completed`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  [2026-12-19T08:00:01Z] task_completed task=task-discover-1 agent=discovery-agent
  ```
- **Common failures:** Invalid `--type` value (exit `2`); `APE_NOT_FOUND`.
- **Related:** `ape orchestrate inspect`

### `ape orchestrate resume <id>`
- **Syntax:** `ape orchestrate resume <id> [--approved-by <actor>|--approve-by <actor>] [--approve-all] [--task <taskId>]`
- **Mandatory args:** `<id>`
- **Optional args:** `--approved-by <actor>` / `--approve-by <actor>`, `--approve-all`, `--task <taskId>`
- **Example:** `ape orchestrate resume orch-20261219-01 --approved-by alice --approve-all`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Resumed orchestration orch-20261219-01 (approvedBy=alice): 5/5 tasks completed.
  ```
- **Common failures:** Missing `--approved-by` when approving gated tasks; `APE_STORAGE_CORRUPTION` on damaged checkpoint.
- **Related:** `ape orchestrate status`, `/resume`

---

## 3. Interactive, Runtime Exec & Shorthand Commands

### `ape interactive`
- **Syntax:** `ape interactive [--session <sessionId>] [--app <appId>] [--execution-mode <local|local_k6|local_jmeter|deterministic>] [--engine|--tool <k6|jmeter>]`
- **Mandatory args:** None
- **Optional args:** `--session`, `--app`, `--execution-mode` (default: `local`), `--engine` / `--tool`
- **Example:** `ape interactive --app demo-app --engine jmeter`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  APE Interactive Session (session=sess-01, app=demo-app, mode=local)
  Type /help for 34 slash commands or enter a natural-language objective.
  ape>
  ```
- **Common failures:** Invalid `--execution-mode` or `--engine` (exit `2`).
- **Related:** `ape exec`, [Slash Commands](#11-interactive-slash-commands-34-built-in)

### `ape exec "<input>"`
- **Syntax:** `ape exec "<input>" [--app <appId>] [--session <sessionId>] [--profile <credProfile>] [--engine|--tool <k6|jmeter>] [--execution-mode <mode>] [--test-mode <load|stress|spike|endurance>] [--approve] [--approved-by|--approve-by <actor>]`
- **Mandatory args:** `<input>` (slash command or natural-language objective)
- **Optional args:** `--app`, `--session`, `--profile`, `--engine`/`--tool`, `--execution-mode` (default: `local`), `--test-mode`, `--approve`, `--approved-by`/`--approve-by`
- **Example:** `ape exec "/explore --app demo-app --max-pages 10"`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Routed /explore -> 6 pages, 14 API endpoints discovered (read-only).
  ```
- **Common failures:** `--approve` without `--approved-by`; unknown slash command (`validation_error`).
- **Related:** `ape interactive`, `ape orchestrate`

### Shorthand Forwards: `record`, `data`, `compile`, `replay`, `github`
- **Syntax:**
  - `ape record [args...]` -> forwards to `/ape-record`
  - `ape data [args...]` -> forwards to `/ape-data`
  - `ape compile [args...]` -> forwards to `/ape-compile`
  - `ape replay [args...]` -> forwards to `/ape-replay`
  - `ape github [--format <text|json|markdown>]` -> forwards to `/ape-github` (strictly read-only)
- **Example:** `ape compile --app demo-app --journey jrn-checkout --engine jmeter`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Compiled JMeter JMX: artifacts/demo-app/scripts/jrn-checkout.jmx (sha256: ...)
  ```
- **Common failures:** Missing journey/recording prerequisites; `ego(lite)`/`playwright` unavailable on `record`; `jmeter` missing on `replay`.
- **Related:** `ape exec`, `ape asset register`

---

## 4. Application Management Commands

### `ape app add <appId>`
- **Syntax:** `ape app add <appId> --url <url> [--name <name>] [--description <desc>] [--env <local|development|staging|testing|production>] [--allowed-domains <csv>] [--allow-mutations] [--tags <csv>] [--openapi <path>] [--har <csv>] [--source <dir>] [--overwrite]`
- **Mandatory args:** `<appId>`, `--url <url>`
- **Optional args:** `--name` (default: `<appId>`), `--description`, `--env` (default: `local`), `--allowed-domains`, `--allow-mutations` (default: read-only), `--tags`, `--openapi`, `--har`, `--source`, `--overwrite`
- **Example:** `ape app add demo-app --url http://localhost:3000 --env local --openapi ./openapi.yaml`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Registered application "demo-app" -> config/applications/demo-app.json
  ```
- **Common failures:** Existing app without `--overwrite`; invalid `SafeIdentifierSchema` ID; invalid URL. *(Reminder: `--allowed-domains` does NOT override `config/policies/default-policy.json`.)*
- **Related:** `ape app list`, `ape app select`, `ape app inspect`

### `ape app list` | `ape app select <appId> [--session <id>]` | `ape app inspect <appId>`
- **Syntax:** `ape app list` / `ape app select <appId> [--session <id>]` / `ape app inspect <appId>`
- **Mandatory args:** `<appId>` for `select` and `inspect`
- **Example:** `ape app select demo-app`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Active application set to "demo-app" in session default.
  ```
- **Common failures:** `APE_NOT_FOUND` if `<appId>` is not registered.
- **Related:** `ape app add`, `/app`

---

## 5. Credentials, Auth & API Verification Commands

### `ape credentials <configure|check|rotate|delete|list> [profileName]`
- **Syntax:** `ape credentials <configure|check|rotate|delete|list> [profileName]`
- **Mandatory args:** Subcommand; `[profileName]` required for all subcommands except `list`
- **Example:** `ape credentials check demo-auth`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Profile "demo-auth": 2/2 secret references resolved (vault backend: windows-dpapi).
  ```
- **Common failures:** `secret_vault_encryption_unavailable` (Linux/macOS without `APE_VAULT_KEY`); `secret_vault_legacy_plaintext` on writes.
- **Related:** `ape auth`, [Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md)

### `ape auth <analyze|inspect|validate> <appId>`
- **Syntax:** `ape auth <analyze|inspect|validate> <appId>`
- **Mandatory args:** Subcommand (`analyze`, `inspect`, `validate`), `<appId>`
- **Example:** `ape auth validate demo-app`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Auth validation for "demo-app": PASS (method=bearer_token, origins authorized, secrets resolved).
  ```
- **Common failures:** `AUTH_FAIL_CLOSED`, `AUTH_UNRESOLVED_SECRETS`, `AUTH_ORIGIN_UNAUTHORIZED`.
- **Related:** `ape credentials`, `ape verify-api`

### `ape verify-api <appId>`
- **Syntax:** `ape verify-api <appId> [--approve] [--approved-by <actor>|--approve-by <actor>]`
- **Mandatory args:** `<appId>`
- **Optional args:** `--approve`, `--approved-by` / `--approve-by` (required when verifying mutating endpoints)
- **Example:** `ape verify-api demo-app`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  API Verification (8 categories): 14/14 read-only endpoints verified; 3 mutating endpoints skipped (approval required).
  ```
- **Common failures:** `APE_POLICY_VIOLATION` on production target (`allowProductionApiVerification: false`); `DISCOVERY_BUNDLE_MISSING`.
- **Related:** `ape discover`, `/api-agent`

---

## 6. Discovery, Exploration & Journey Commands

### `ape discover <appId>`
- **Syntax:** `ape discover <appId> [--openapi <path>] [--har <csv>] [--source <dir>] [--env <env>] [--with-browser] [--engine <engine>] [--allow-mutations] [--approved-by <actor>]`
- **Mandatory args:** `<appId>`
- **Optional args:** `--openapi`, `--har`, `--source`, `--env`, `--with-browser`, `--engine`, `--allow-mutations`, `--approved-by`
- **Example:** `ape discover demo-app --openapi ./openapi.yaml`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Discovery complete for "demo-app": 18 endpoints, 6 routes saved to .ape/memory/.
  ```
- **Common failures:** Target domain outside `allowedDomains`; `--allow-mutations` without `--approved-by`.
- **Related:** `ape explore`, `ape journey analyze`

### `ape explore <appId>`
- **Syntax:** `ape explore <appId> [--engine <engine>] [--url <url>] [--env <env>] [--max-pages <n>] [--allow-mutations] [--approved-by <actor>]`
- **Mandatory args:** `<appId>`
- **Optional args:** `--engine`, `--url`, `--env`, `--max-pages` (default: `25`), `--allow-mutations`, `--approved-by`
- **Example:** `ape explore demo-app --max-pages 15`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Explored 12 pages and 19 observed API requests (read-only).
  ```
- **Common failures:** `INTEGRATION_UNAVAILABLE` if Playwright requested without install; SSRF/domain policy denial.
- **Related:** `ape discover`, `/explore`

### `ape journey <analyze|list|inspect|validate>`
- **Syntax:**
  - `ape journey analyze <appId> [--har <path>] [--env <env>]`
  - `ape journey list [--app <appId>]`
  - `ape journey inspect <journeyId> [--app <appId>]`
  - `ape journey validate <journeyId> [--app <appId>]`
- **Example:** `ape journey analyze demo-app`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Synthesized 3 user journeys for "demo-app" (jrn-browse, jrn-search, jrn-checkout).
  ```
- **Common failures:** `DISCOVERY_BUNDLE_MISSING`, `APE_NOT_FOUND`.
- **Related:** `ape workload create`, `ape generate`

---

## 7. Workload Modeling & Script Generation Commands

### `ape workload <create|validate>`
- **Syntax:**
  - `ape workload create <appId> [--type <load|stress|spike|endurance>] [--vus <n>] [--duration <sec|dur>] [--ramp-up <sec>] [--ramp-down <sec>] [--name <name>]`
  - `ape workload validate <workloadId> --app <appId>`
- **Mandatory args:** `<appId>` for `create`; `<workloadId>` and `--app <appId>` for `validate`
- **Defaults:** `--type load`, duration `60s` (`600s` for `endurance`), ramp-up/down `15s`
- **Example:** `ape workload create demo-app --type load --vus 25 --duration 60s`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Created workload profile wl-demo-load-01 (type=load, vus=25, totalDuration=90s, within policy bounds).
  ```
- **Common failures:** Exceeding `loadSafetyPolicy` (`maxConcurrentUsers`, `maxRequestRateRps`, `maxTestDurationSeconds`).
- **Related:** `ape generate`, `/workload-agent`

### `ape generate <appId>` & `ape validate <scriptPath>`
- **Syntax:**
  - `ape generate <appId> --workload <wlId> [--engine <k6|jmeter|both>] [--journey <journeyId>] [--version <ver>]`
  - `ape validate <scriptPath>`
- **Mandatory args:** `<appId>` and `--workload <wlId>` for `generate`; `<scriptPath>` for `validate`
- **Defaults:** `--engine both` (generates k6 and/or JMeter scripts)
- **Example:** `ape generate demo-app --workload wl-demo-load-01 --engine jmeter`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Generated artifacts/demo-app/scripts/wl-demo-load-01.jmx (validation: PASS, secrets: 0 raw).
  ```
- **Common failures:** `JOURNEY_CATALOG_MISSING`, unresolved correlations, syntax error on `ape validate`.
- **Related:** `ape run`, `ape asset register`

---

## 8. Execution, Analysis & Reporting Commands

### `ape run <appId>`
- **Syntax:** `ape run <appId> --script <path> [--engine <k6|jmeter>] [--mode <deterministic|local>] [--env <env>] [--workload <wlId>] [--approved-by <actor>] [--timeout-ms <ms>]`
- **Mandatory args:** `<appId>`, `--script <path>`
- **Defaults:** `--mode deterministic` *(pass `--mode local` for live k6/JMeter!)*
- **Example:** `ape run demo-app --script artifacts/demo-app/scripts/load.jmx --engine jmeter --mode local --approved-by alice`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Run run-20261219-01 completed (engine=jmeter, mode=local, p95=142ms, errorRate=0.00%)
  Reports written:
    HTML: artifacts/demo-app/reports/run-20261219-01.html
    MD:   artifacts/demo-app/reports/run-20261219-01.md
    JSON: artifacts/demo-app/reports/run-20261219-01.json
  ```
- **Common failures:** Missing `--approved-by`; `INTEGRATION_UNAVAILABLE` (`jmeter`/`k6` not on `PATH`); `APE_EXECUTION_TIMEOUT`.
- **Related:** `ape status`, `ape cancel`, `ape results`, `ape report`

### `ape status [runId] [--app <appId>]` | `ape cancel <runId>` | `ape results <runId> [--verify]`
- **Syntax:** `ape status [runId] [--app <appId>]` | `ape cancel <runId>` | `ape results <runId> [--verify]`
- **Example:** `ape results run-20261219-01 --verify` *(put `--verify` AFTER `<runId>`!)*
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Run run-20261219-01 | Samples: 1,240 | p50: 45ms | p95: 142ms | p99: 210ms | Integrity: VERIFIED
  ```
- **Common failures:** `EXECUTION_RUN_MISSING`; putting `--verify` before `<runId>` (greedy flag parsing).
- **Related:** `ape run`, `ape analyze`, `ape report`

### `ape baseline` | `ape analyze` | `ape compare` | `ape report` | `ape consolidated-report`
- **Syntax:**
  - `ape baseline set <appId> --run <runId> [--name <baselineName>]`
  - `ape baseline list <appId>`
  - `ape analyze <runId> [--app <appId>]`
  - `ape compare <baselineId> <candidateRunId> --app <appId>`
  - `ape report <runId> [--app <appId>] [--baseline <baselineId>]`
  - `ape consolidated-report <appId> [--orchestration <id>] [--run <runId>]`
- **Example:** `ape report run-20261219-01 --app demo-app --baseline bl-v1`
- **Expected output:**
  > Illustrative example — not captured from a real APE execution.
  ```text
  Generated detailed report:
    HTML: artifacts/demo-app/reports/run-20261219-01.html
    MD:   artifacts/demo-app/reports/run-20261219-01.md
    JSON: artifacts/demo-app/reports/run-20261219-01.json
  ```
- **Common failures:** Exit `1` on usage errors in `p7-commands.ts`; `EXECUTION_RUN_MISSING`.
- **Related:** `ape run`, `/report`

---

## 9. Reusable Performance Test Asset Commands (`ape asset` — 16 Subcommands)

Implemented in [`apps/cli/src/commands/p14-asset-commands.ts`](../../apps/cli/src/commands/p14-asset-commands.ts). Reusable assets live under `performance-tests/<application-id>/<asset-id>/`; immutable runs live under `artifacts/runs/<asset-id>/<run-id>/`.

| Subcommand | Syntax | Key Flags / Notes |
|---|---|---|
| `list` | `ape asset list [--app <id>] [--engine <jmeter\|k6>] [--status <state>] [--tag <tag>] [--json]` | Filters registered assets across the 7 lifecycle states. |
| `show` | `ape asset show <assetId> [--version <ver>] [--json]` | Displays active (or specified) manifest, profiles, and provenance. |
| `validate` | `ape asset validate <assetId> [--version <ver>] [--json]` | Verifies SHA-256 checksums, secret hygiene, and security/replay status. |
| `versions` | `ape asset versions <assetId> [--json]` | Lists all immutable semver versions and marks active version. |
| `compare` | `ape asset compare <assetId> <versionA> <versionB> [--json]` | Compares manifests, script hashes, and profiles between two semver versions. |
| `import` | `ape asset import <filePath> --app <appId> [--engine <jmeter\|k6>] [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <baseUrl>]` | Statically inspects & quarantines external script in `IMPORTED` status (never auto-executes). |
| `approve-import` | `ape asset approve-import <assetId> --version <ver> --approved-by <actor> [--activate]` | Explicitly approves a quarantined imported script after operator inspection. |
| `register` | `ape asset register --app <appId> --asset-id <id> --script <path> [--engine <jmeter\|k6>] [--version <ver>] [--name <name>] [--environment <env>] [--url <baseUrl>]` | Registers a compiled/validated script as a versioned reusable asset. |
| `activate` | `ape asset activate <assetId> --version <ver>` | Promotes a validated semver version to `ACTIVE`. |
| `rollback` | `ape asset rollback <assetId> --version <ver> [--reason <text>]` | Rolls back the active version pointer to a prior validated semver version. |
| `deprecate` | `ape asset deprecate <assetId> --version <ver> [--reason <text>]` | Marks a semver version `DEPRECATED` without deleting historical records. |
| `run` | `ape asset run <assetId> [--version <ver>] [--engine <jmeter\|k6>] [--profile <name>] [--environment <env>] [--url <baseUrl>] [--vus <n>] [--duration <dur>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <actor>]` | Executes saved asset deterministically (zero browser/AI dependency). |
| `runs` | `ape asset runs [assetId] [--json]` | Lists immutable run records under `artifacts/runs/`. |
| `report` | `ape asset report <runId> [--json]` | Displays consolidated JSON/Markdown report and provenance for an asset run. |
| `cancel` | `ape asset cancel <runId> [--cancelled-by <actor>] [--reason <text>]` | Cancels an active asset run and terminates its process tree. |
| `resume` | `ape asset resume <runId> --approve --approved-by <actor> [--reason <text>]` | Resumes an `awaiting_approval` asset run with explicit approval and attribution. |

---

## 10. Inspection Commands (`memory`, `agent`, `task`)

| Command | Syntax | Purpose |
|---|---|---|
| `ape memory inspect` | `ape memory inspect [--app <appId>] [--category <cat>] [--tag <tag>] [--id <recordId>]` | Queries local durable memory records under `.ape/memory/`. |
| `ape agent list` | `ape agent list [--capability <cap>]` | Lists registered agents and capabilities in `AgentRegistry`. |
| `ape agent inspect` | `ape agent inspect <agentId>` | Prints full definition, timeouts, and metadata for one agent. |
| `ape agent capabilities` | `ape agent capabilities <agentId>` | Lists declared capabilities of `<agentId>`. |
| `ape task list` | `ape task list [--status <status>] [--app <appId>]` | Lists persisted orchestration tasks filtered by status or app. |
| `ape task inspect` | `ape task inspect <taskId>` | Displays task inputs, outputs, timeout audit, and error details. |
| `ape task graph` | `ape task graph <orchestrationId>` | Renders the DAG of tasks and dependencies for an orchestration. |

---

## 11. Interactive Slash Commands (34 Built-In)

Registered in [`packages/runtime/src/command-registry.ts`](../../packages/runtime/src/command-registry.ts) (`REGISTRY_VERSION = "1.0.0"`), available in `ape interactive`, `ape exec`, and Cursor:

| # | Slash Command | Aliases | Approval | Summary |
|---|---|---|---|---|
| 1 | `/help` | `h`, `?` | none | Display command reference or detailed help for one command. |
| 2 | `/app` | `application` | none | `add`, `list`, `select`, `inspect` target applications. |
| 3 | `/credentials` | `creds`, `cred` | none | `configure`, `check`, `rotate`, `delete`, `list` credential profiles. |
| 4 | `/explore` | `discover`, `ape-explore` | none | Read-only browser/HTTP exploration of routes and APIs. |
| 5 | `/auth-agent` | `auth` | none | Analyze authentication flows and token lifecycles. |
| 6 | `/api-agent` | `api` | conditional | Build API inventory and run 8-category verification. |
| 7 | `/journey-agent` | `journey`, `ape-journey` | none | Discover business journeys and build Journey IR. |
| 8 | `/correlation-agent` | `correlation`, `correlate`, `ape-correlate` | none | Plan dynamic correlations and parameterization rules. |
| 9 | `/workload-agent` | `workload` | none | Model load, stress, spike, and endurance workloads. |
| 10 | `/load-agent` | `load`, `ape-load` | conditional | Generate, validate, and execute an approved load test. |
| 11 | `/stress-agent` | `stress` | always | Execute a stepped stress test within escalation bounds. |
| 12 | `/spike-agent` | `spike` | always | Execute a controlled traffic spike test. |
| 13 | `/endurance-agent` | `endurance`, `soak` | always | Execute a sustained endurance/soak test. |
| 14 | `/performance-agent` | `perf`, `analyze`, `ape-analyze` | none | Analyze metrics, SLA compliance, baselines, and bottlenecks. |
| 15 | `/rca-agent` | `rca` | none | Epistemic root-cause analysis (facts vs. inferences vs. hypotheses). |
| 16 | `/report` | `reports`, `ape-report` | none | Generate consolidated performance report (JSON + Markdown). |
| 17 | `/status` | `st` | none | Inspect active runtime session, app context, and task graph. |
| 18 | `/cancel` | `stop`, `abort` | none | Gracefully cancel active orchestration preserving checkpoints. |
| 19 | `/resume` | `continue` | conditional | Resume paused/interrupted orchestration with approval or denial. |
| 20 | `/ape` | `auto`, `orchestrate` | conditional | Autonomous end-to-end multi-agent orchestration. |
| 21 | `/ape-record` | `record` | conditional | Record authorized browser workflow (`ego-lite`/`playwright`/`controlled-http-recorder`). |
| 22 | `/ape-data` | `data`, `test-data` | none | Build collision-safe Test-Data Plans and secret-free CSVs. |
| 23 | `/ape-compile` | `compile` | none | Compile validated Journey IR into JMeter JMX or k6 JS. |
| 24 | `/ape-replay` | `replay` | none | Execute deterministic 1-VU JMeter replay validation. |
| 25 | `/ape-asset` | `asset` | conditional | Unified reusable asset command (all 16 sub-actions). |
| 26 | `/ape-asset-list` | `asset-list` | none | List saved reusable performance test assets. |
| 27 | `/ape-asset-show` | `asset-show` | none | Inspect asset manifest, profiles, and scripts. |
| 28 | `/ape-asset-validate` | `asset-validate` | none | Verify SHA-256 integrity, secret hygiene, and security status. |
| 29 | `/ape-asset-versions` | `asset-versions` | none | List all immutable semver versions of an asset. |
| 30 | `/ape-asset-import` | `asset-import` | always | Statically inspect and import external `.jmx`/`.k6.js` into `IMPORTED`. |
| 31 | `/ape-asset-run` | `asset-run` | conditional | Execute a saved asset directly via JMeter or k6. |
| 32 | `/ape-asset-runs` | `asset-runs` | none | List immutable asset execution runs. |
| 33 | `/ape-asset-report` | `asset-report` | none | Inspect consolidated report for an asset run. |
| 34 | `/ape-github` | `github` | none | Read-only local git/GitHub workflow status summary (zero writes). |

---

## 12. MCP Server Tools, Resources & Prompts (`@ape/mcp` — 36 Tools)

Exposed over stdio JSON-RPC 2.0 by [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts), [`packages/mcp/src/resources.ts`](../../packages/mcp/src/resources.ts), and [`packages/mcp/src/prompts.ts`](../../packages/mcp/src/prompts.ts).

### 36 MCP Tools

| Category | Tool Names |
|---|---|
| **Reusable Asset Management (16)** | `ape_list_assets`, `ape_get_asset`, `ape_get_asset_manifest`, `ape_validate_asset`, `ape_list_asset_versions`, `ape_compare_asset_versions`, `ape_import_asset`, `ape_approve_asset_import`, `ape_register_asset`, `ape_rollback_asset_version`, `ape_execute_asset`, `ape_get_asset_run`, `ape_list_asset_runs`, `ape_cancel_asset_run`, `ape_resume_asset_run`, `ape_get_asset_report` *(Note: `activate` and `deprecate` are CLI/runtime-only; see [Known Limitations](KNOWN_LIMITATIONS.md).)* |
| **Record, Journey, Compile & Load Pipeline (9)** | `ape_start_recording`, `ape_stop_recording`, `ape_build_journey`, `ape_validate_journey`, `ape_analyze_correlations`, `ape_compile_jmeter`, `ape_compile_k6`, `ape_replay_journey`, `ape_execute_load_test` |
| **High-Level Workflow & Analysis Shorthands (11)** | `ape_record`, `ape_explore`, `ape_journey`, `ape_correlate`, `ape_data`, `ape_compile`, `ape_replay`, `ape_load`, `ape_analyze`, `ape_report`, `ape_objective` |

### 6 MCP Resources (2 Static + 4 Templates)
- **Static:** `ape://assets`, `ape://workspace/status`
- **Templates:** `ape://assets/{assetId}/manifest`, `ape://assets/{assetId}/versions`, `ape://assets/{assetId}/runs`, `ape://runs/{runId}/report`

### 4 MCP Prompts
- `ape_execute_asset_workflow`, `ape_import_script_review`, `ape_record_to_reusable_asset`, `ape_analyze_asset_run`

---

## Related Documentation

- [12.2 Configuration Reference](CONFIGURATION_REFERENCE.md)
- [11.2 CLI Errors](../11-troubleshooting/CLI_ERRORS.md)
- [5.1 CLI Guide](../05-working-with-ape/CLI_GUIDE.md)
