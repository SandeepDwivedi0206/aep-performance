# `/ape-asset` — Reusable Performance Test Asset Management (Agent O)

> **Runtime Note:** Delegates exclusively to the canonical `@ape/runtime` `/ape-asset` command (`MasterOrchestratorFacade` / `PerformanceAssetRegistry` / `PerformanceAssetImporter` / `PerformanceAssetExecutor`). CLI, Cursor, and `@ape/mcp` share the exact same runtime implementation.

## Canonical CLI / Runtime Commands

```bash
pnpm ape exec "/ape-asset <action> [assetId|runId|filePath] [--app <appId>] [--version <ver>] [--engine <jmeter|k6>] [--profile <name>] [--environment <env>] [--approve --approved-by <op>]"
# Or via direct CLI subcommands:
ape asset <list|show|validate|versions|compare|import|approve-import|register|run|runs|report|cancel|resume|activate|deprecate|rollback> [args...]
```

## Supported Actions (All 16)

1. `list` — List registered assets with optional filters (`--app`, `--engine`, `--status`, `--tag`).
2. `show` — Show asset manifest, workload profiles, checksums, and registry metadata (`<assetId> [--version <ver>]`).
3. `validate` — Verify manifest checksum, script/dependency SHA-256 integrity, secret hygiene, static inspection, and replay freshness (`<assetId> [--version <ver>]`).
4. `versions` — List all immutable semver versions stored for an asset (`<assetId>`).
5. `compare` — Compare two asset versions or compare run baselines (`<assetId> --from <v1> --to <v2>`).
6. `import` — Statically inspect and import an existing `.jmx` or `.k6.js` script (`<filePath> --app <appId> --engine <jmeter|k6>`). Never auto-executes.
7. `approve-import` — Explicitly approve an inspected imported script version before first execution (`<assetId> --version <ver> --approved-by <actor> [--reason <text>] [--activate]`).
8. `register` — Register a compiled or prepared performance test asset version in the local registry (`<assetId> --app <appId> [--version <ver>] [--jmx <path>] [--k6 <path>]`).
9. `run` — Execute a validated saved asset directly via JMeter or k6 (`<assetId> [--version <ver>] [--engine <jmeter|k6>] [--profile <name>] [--environment <env>] [--approve --approved-by <op>]`).
10. `runs` — List immutable execution runs for an asset or across all assets (`[assetId]`).
11. `report` — Render the consolidated JSON + Markdown report and baseline comparison for a run (`<runId>`).
12. `cancel` — Cancel an active or pending asset execution run (`<runId> [--cancelled-by <actor>] [--reason <text>]`).
13. `resume` — Resume an approval-paused (`awaiting_approval`) run with explicit operator authorization (`<runId> --approve --approved-by <actor> [--reason <text>]`).
14. `activate` — Promote a validated asset version to `ACTIVE` (`<assetId> --version <ver>`).
15. `deprecate` — Mark an asset version as `DEPRECATED` without deleting immutable history (`<assetId> [--version <ver>] [--reason <text>]`).
16. `rollback` — Roll back the active version pointer to a prior validated immutable version (`<assetId> --version <ver>`).

## 7-State Asset Lifecycle

Assets transition strictly through the validated 7-state lifecycle:

- `DRAFT` — Initial authored/generated asset prior to full validation.
- `IMPORTED` — User-provided `.jmx` / `.k6.js` script ingested and inspected; **blocked from execution** until explicit `approve-import` + validation.
- `VALIDATING` — Active integrity, policy, static inspection, or replay validation in progress.
- `VALIDATED` — Passed checksum, secret hygiene, policy, and replay validation; eligible for activation.
- `ACTIVE` — Current default immutable version for repeatable execution.
- `DEPRECATED` — Superseded version retained immutably for auditability and rollback.
- `BLOCKED` — Failed integrity/security/policy checks or tampered checksum; execution hard-blocked.

## MCP Tool Parity

All `/ape-asset` operations have direct parity via `@ape/mcp` (configured in `.cursor/mcp.json`):
- `ape_list_assets`, `ape_get_asset`, `ape_validate_asset`, `ape_list_asset_versions`
- `ape_import_asset`, `ape_approve_asset_import`
- `ape_execute_asset`, `ape_list_asset_runs`, `ape_get_asset_run`, `ape_get_asset_report`

## Guardrails

- Reusable assets live under `performance-tests/<application-id>/<asset-id>/` and are strictly separated from immutable run outputs under `artifacts/runs/<asset-id>/<run-id>/`.
- Released/validated versions are immutable — never overwrite in place; publish a new semver version instead.
- Never store plaintext secrets in assets, manifests, CSV datasets, or run configs.
- Verifies manifest and script SHA-256 checksums before execution (fail-closed on tampering).
- Enforces explicit operator approval (`--approve --approved-by <actor>`) for `load`, `stress`, `spike`, `endurance`, and `production` targets.
