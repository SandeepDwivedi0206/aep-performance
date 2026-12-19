# 8.4 CI/CD Integration Status

**Implementation Status: `NOT IMPLEMENTED` (No Native CI/CD Integration)**

APE v0.1.0 does **not** ship native CI/CD pipeline integrations: there is no `.github/workflows/` pipeline in the repository, no Jenkins plugin, no GitLab CI template, no Azure DevOps task, and no dedicated CI runner module.

---

## What *Is* Possible Today (Wrapping the APE CLI in Your Own Pipeline)

Although native CI/CD connectors are not implemented, APE's CLI (`apps/cli`) is intentionally designed for deterministic, non-interactive scriptability. Teams can invoke `pnpm ape` from their own CI scripts using four built-in CLI capabilities:

1. **Standardized Exit Codes**:
   - `0` — Command succeeded (and SLA/validation checks passed).
   - `1` — Execution failure, policy block, or SLA breach.
   - `2` — Invalid CLI arguments or usage error.
2. **Machine-Readable JSON Output (`--json`)**: Returns structured, secret-redacted JSON to `stdout` so pipeline scripts can parse run IDs, report paths, and pass/fail verdicts cleanly.
3. **Non-Interactive Approval Flags (`--approve --approved-by <actor>`)**: Because APE fails closed in non-interactive shells, CI jobs that execute approved staging load tests must explicitly pass `--approve` and a traceable `--approved-by` identity (for example, `"ci-staging-pipeline"` or the triggering engineer's handle).
4. **Reusable Asset Execution (`ape asset run`)**: Saved, validated performance test assets under `performance-tests/<appId>/<assetId>/` run deterministically via local JMeter or k6 without requiring a browser, `ego(lite)`, Playwright, or any AI provider — making them the cleanest candidate for automated staging regression gates.

### Example Shell Wrapper Pattern

> Illustrative example — not captured from a real APE execution.

```bash
# 1. Verify workspace health and policy files
pnpm ape doctor --json

# 2. Execute a previously validated reusable asset against staging
pnpm ape asset run checkout-load \
  --version 1.0.0 \
  --env staging \
  --approve \
  --approved-by "ci-staging-gate" \
  --json
```

If the test breaches SLA thresholds or fails policy checks, `pnpm ape` exits with code `1`, failing the pipeline step automatically while preserving the HTML, Markdown, and JSON reports under `artifacts/` for CI artifact upload.

---

## Important Limitations to Plan Around

- **Runner prerequisites**: Your CI runner must have Node.js, `pnpm`, and the required local load engine (`jmeter` + Java, or `k6`) installed on `PATH`.
- **Workspace state persistence**: Because APE stores memory, baselines, and asset metadata locally under `.ape/` and `performance-tests/`, ephemeral CI runners must either check versioned assets into Git or restore/cache baselines explicitly if you want cross-run baseline comparisons.
- **No native PR comments or build-status widgets**: You must upload APE's generated `.html`/`.md`/`.json` reports as standard CI build artifacts using your CI platform's built-in upload step.

---

## Technical Reference

- **CLI Runner & Exit Codes**: [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- **Non-Interactive Approval Rules**: [`.cursor/rules/ape-runtime.mdc`](../../.cursor/rules/ape-runtime.mdc)
- **Reusable Asset Execution Independence**: [`.cursor/rules/ape-assets-mcp.mdc`](../../.cursor/rules/ape-assets-mcp.mdc)

---

## Related Chapters

- [8.1 Integration Overview](INTEGRATION_OVERVIEW.md)
- [8.3 GitHub Integration](GITHUB_INTEGRATION.md)
- [5.10 Existing Script Execution](../05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md)
