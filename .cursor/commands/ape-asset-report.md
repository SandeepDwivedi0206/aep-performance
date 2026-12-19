# `/ape-asset-report` — Consolidated Report & Baseline Comparison for an Asset Run

> **Runtime Note:** Delegates exclusively to the canonical `@ape/runtime` `/ape-asset-report` (`/ape-asset report`) command and has full parity with MCP tool `ape_get_asset_report`.

## Canonical CLI / Runtime Commands

```bash
ape asset report <run-id> [--json]
# Or via runtime slash command:
pnpm ape exec "/ape-asset-report <run-id>"
# Compare two asset versions or baselines:
ape asset compare <asset-id> --from <v1> --to <v2> [--json]
```

## Immutable Report Artifacts

Every completed asset run writes immutable, secret-redacted artifacts strictly separated from reusable asset definitions:

- `artifacts/runs/<asset-id>/<run-id>/execution.json` — Execution metadata, resolved version/profile/target, checksums, approval audit trail, and status.
- `artifacts/runs/<asset-id>/<run-id>/report/report.json` — Machine-readable consolidated metrics, SLA/threshold pass/fail checks, and baseline deltas.
- `artifacts/runs/<asset-id>/<run-id>/report/report.md` — Human-readable performance report with provenance and regression summary.

## Baseline Comparison

- Automatically compares observed latency percentiles (`p50`, `p90`, `p95`, `p99`), throughput, and error rate against the asset's configured baseline run (when available).
- Highlights threshold breaches and regressions without conflating observed metrics with hypotheses.

## MCP Tool Parity

- Retrieve consolidated report: `ape_get_asset_report`
- Retrieve run execution metadata: `ape_get_asset_run`
- List runs for an asset: `ape_list_asset_runs`
