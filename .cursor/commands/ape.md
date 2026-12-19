# `/ape` — Autonomous End-to-End Performance Engineering

> **Runtime Note:** Cursor is an optional operator/developer interface. All execution uses the canonical `@ape/runtime` (`createApeRuntime()` / `MasterOrchestratorFacade`), `@ape/cli`, and `@ape/mcp` contracts and runs identically without Cursor.

## Objective

Run autonomous end-to-end performance engineering via the APE Master Orchestrator (`/ape`) using dynamic multi-agent delegation across discovery, auth, API verification, recording, journeys, correlation, test data, compilation, replay, reusable asset management, approved execution, analysis, RCA, and consolidated reporting.

## Canonical CLI / Runtime Command

```bash
pnpm ape exec "/ape <objective> [--app <appId>]" --json
# Or via CLI binary / interactive runtime:
# ape exec "/ape <objective> [--app <appId>]" --json
# /ape <objective> --app <appId>
```

## Full P14 Command Surface & MCP Parity

All commands route exclusively through `@ape/runtime` (CLI, Cursor, and `@ape/mcp` share one runtime):

| Slash Command | Purpose | MCP Tool Parity |
|---|---|---|
| `/ape` | Autonomous end-to-end objective orchestration | `ape_objective` |
| `/ape-record` | Policy-guarded browser & HTTP workflow recording | `ape_record` |
| `/ape-explore` | Read-only application discovery & topology | `ape_explore` |
| `/ape-journey` | Canonical Journey IR v2.0.0 reconstruction & validation | `ape_journey` |
| `/ape-correlate` | 8-field dynamic correlation plan & approval gating | `ape_correlate` |
| `/ape-data` | Collision-safe per-VU dataset generation | `ape_data` |
| `/ape-compile` | Deterministic JMeter JMX & k6 JS compilation | `ape_compile` |
| `/ape-replay` | Deterministic 1-VU replay validation gate | `ape_replay` |
| `/ape-load` | Approval-gated, replay-validated load execution | `ape_load` |
| `/ape-analyze` | Performance metrics & bottleneck analysis | `ape_analyze` |
| `/ape-report` | Consolidated evidence & provenance report | `ape_report` |
| `/ape-asset` | Full 16-action reusable asset lifecycle & execution | `ape_list_assets`, `ape_get_asset`, `ape_validate_asset`, `ape_list_asset_versions`, ... |
| `/ape-asset-import` | Static inspection & fail-closed import of `.jmx`/`.k6.js` | `ape_import_asset`, `ape_approve_asset_import` |
| `/ape-asset-run` | Direct repeatable execution of saved assets (zero browser/AI) | `ape_execute_asset` |
| `/ape-asset-report` | Immutable run report & baseline comparison | `ape_get_asset_report`, `ape_get_asset_run`, `ape_list_asset_runs` |
| `/ape-github` | Strictly informational / read-only repository & workflow guidance | Read-only runtime context |

## Operator Steps

1. Confirm active workspace and target application (`/app list` or `/app select <id>`).
2. Verify credential availability if authenticated flows are required (`/credentials check <profile>`).
3. Present the dynamic execution plan from `ExecutionPlanPresenter` before mutating or load-generating actions.
4. For any `approvalRequiredActions` (mutating APIs, untrusted script import approvals, load/stress/spike/endurance/production executions), require explicit operator approval (`--approve --approved-by <operator>`). Never auto-approve high/critical actions.
5. Inspect consolidated evidence-backed findings under `.ape/memory/` and `artifacts/runs/<asset-id>/<run-id>/report/`, separating recorded facts, inferences, deterministic validation results, and execution evidence.
