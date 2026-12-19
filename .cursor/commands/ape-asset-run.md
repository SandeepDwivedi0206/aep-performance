# `/ape-asset-run` — Execute a Reusable Performance Test Asset

> **Runtime Note:** Delegates exclusively to the canonical `@ape/runtime` `/ape-asset-run` (`/ape-asset run`) command and has full parity with MCP tool `ape_execute_asset`.

## Natural-Language Example

```text
Run customer-payment using JMeter with the smoke profile against QA.
```

`NaturalLanguageIntentParser` deterministically routes this directly to `/ape-asset-run` with `assetId=customer-payment`, `engine=jmeter`, `profile=smoke`, and `environment=qa`.

## Canonical CLI / Runtime Commands

```bash
pnpm ape exec "/ape-asset-run <assetId> [--version <ver>] [--engine <jmeter|k6>] [--profile <smoke|load|stress|spike|endurance>] [--environment <env>] [--url <baseUrl>] [--vus <n>] [--duration <dur>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <operator>]"
# Or via direct CLI subcommand:
ape asset run <assetId> --engine jmeter --profile smoke --environment qa [--json]
ape asset run <assetId> --profile load --environment qa --approve --approved-by <operator> [--json]
```

## 11-Step Execution Experience

Every `/ape-asset-run` invocation follows the deterministic 11-step runtime flow:

1. **Resolve Asset**: Locate `<assetId>` in `PerformanceAssetRegistry` under `performance-tests/<application-id>/<asset-id>/`.
2. **Show Version**: Display the resolved immutable semver version (`--version <ver>` or current `ACTIVE` version).
3. **Show Engine**: Confirm the execution engine (`jmeter` or `k6`) and verify binary availability.
4. **Show Target**: Display the resolved target environment (`--environment`) and base URL (`--url`).
5. **Show Workload Profile**: Display the selected profile (`smoke`, `load`, `stress`, `spike`, `endurance`) and effective VUs, duration, iterations, and ramp-up.
6. **Check Authorization**: Enforce `PolicyEngine` target domain allowlist (`allowedDomains`), SSRF controls, and environment risk rules.
7. **Check Script Integrity**: Verify manifest + script + dependency SHA-256 checksums, secret hygiene, and import approval status (fail-closed on tampering or unapproved imports).
8. **Show Execution Plan**: Render the full structured plan via `ExecutionPlanPresenter` before launching the load generator.
9. **Request Approval (If Required)**: Pause for explicit operator approval (`awaiting_approval` checkpoint) for `load`, `stress`, `spike`, `endurance`, or `production` executions.
10. **Execute**: Run JMeter or k6 directly while streaming `RuntimeEventStream` progress events.
11. **Show Progress, Immutable Artifacts & Report**: Persist immutable outputs under `artifacts/runs/<asset-id>/<run-id>/` (`execution.json`, raw results, and `report/report.json` + `report/report.md`) and display the summary.

## Cancellation & Approval-Gated Resume

- **Cancel an active or paused run**:
  ```bash
  ape asset cancel <run-id> [--cancelled-by <actor>] [--reason <text>]
  # Runtime slash command:
  # /ape-asset cancel <run-id> --cancelled-by <actor> --reason "<reason>"
  ```
- **Resume an approval-gated (`awaiting_approval`) run**:
  ```bash
  ape asset resume <run-id> --approve --approved-by <actor> [--reason <text>]
  # Runtime slash command:
  # /ape-asset resume <run-id> --approve --approved-by <actor>
  ```

## Execution Independence Guarantee

Executing a saved, validated performance test asset **does NOT require**:
- `ego(lite)`
- Playwright or any headless/headed browser
- Browser recording sessions
- Canonical Journey IR reconstruction
- Script compilation
- Any runtime AI/LLM provider

## Guardrails

- Fails closed on tampered checksums, uninspected or unapproved imported scripts, blocked assets, unauthorized target domains, or missing explicit operator approval.
- MCP Parity: `ape_execute_asset` invokes the exact same `@ape/runtime` `PerformanceAssetExecutor` path.
