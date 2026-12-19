# APE P14 Reusable Performance Test Asset Management — Test Evidence

## 1. Test Suites Executed

- **Unit Suite:** `tests/unit/p14-asset-registry-and-security.test.ts` (5/5 passed)
- **End-to-End Integration Suite:** `tests/integration/p14-reusable-asset-management.test.ts` (7/7 passed, executed against live local `startSyntheticTargetApp()` with real Apache JMeter `jmeter.bat`)
- **Architecture Boundary Suite:** `tests/architecture/architecture-boundaries.test.ts` (verifies zero `node:fs` imports in `packages/agents/src/`, zero banned dependencies, strict TypeScript)

## 2. Scenario Matrix (A–L)

| Scenario | Verification Method | Result |
|---|---|---|
| **A. Create test via Record & Play** | `runtime.p13.recordWorkflow` -> `reconstructAndValidateJourney` -> `correlateJourney` -> `prepareTestData` -> `compileJourney` (JMX + k6) -> `replayOneUser` | **PASS** |
| **B. Save JMX & k6 as versioned reusable asset** | `runtime.assetRegistry.saveAssetFromRecordPlay` -> verified `performance-tests/<app>/<asset>/` + `versions/1.0.0/` + `.ape/registry/assets-index.json` | **PASS** |
| **C. Close recording session** | `await runtime.dispose()` followed by fresh runtime instantiation with no active recording | **PASS** |
| **D. Disable `ego(lite)`** | `APE_DISABLE_EGO_LITE=1`; verified `executionIndependence.egoLiteInvoked === false` and `browserSessionUsed === false` | **PASS** |
| **E. Execute saved JMX via CLI** | `runCli(['asset', 'run', assetId, '--profile', 'smoke', '--engine', 'jmeter', '--json'])` + `list`, `show --version 1.0.0`, `report` | **PASS** |
| **F. Execute via Cursor runtime slash command** | `runtime.executeInput('/ape-asset run <assetId> --profile smoke --engine jmeter', { mode: 'cursor' })` | **PASS** |
| **G. Execute via MCP** | `ApeMcpServer.callTool('ape_execute_asset', ...)` + all 7 companion `ape_*_asset*` MCP tools | **PASS** |
| **H. Different workload profile without modifying scripts** | Executed `--profile load --approve --approved-by qa-release-lead`; verified saved JMX & k6 SHA-256 digests unchanged on disk | **PASS** |
| **I. Separate run IDs, logs, results, and reports** | Verified 4 distinct `runId` directories under `artifacts/runs/<asset-id>/<run-id>/`, each containing `execution.json`, `results.jtl`, `engine.log`, `report.json`, `report.md`, `checksums.json` | **PASS** |
| **J. Tampering detection & execution block** | Appended unauthorized comment to saved `.jmx`; proved `ape asset validate` and `ape asset run` both fail closed with `asset_integrity_failed` | **PASS** |
| **K. Unapproved load/stress profile blocked** | Attempted unapproved `stress`/`load` runs via CLI (`awaiting_approval`), Cursor runtime (`needs_approval`), and MCP (`isError: true`) | **PASS** |
| **L. Unavailable AI provider independence** | Unset `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` and set `OPENAI_BASE_URL=http://127.0.0.1:1/unreachable-ai-provider`; verified execution succeeded with `aiProviderRequired: false` | **PASS** |

## 3. Security & Resilience Unit Evidence

- **Immutable version protection:** Overwriting released `1.0.0` threw `PolicyViolationError` (`asset_version_immutability`).
- **Registry recovery:** Corrupting and deleting `.ape/registry/assets-index.json` automatically reconstructed the index from `performance-tests/*/*/manifest.json`.
- **Secret hygiene:** Embedded passwords/API keys in JMX and CSV templates were rejected with `ValidationError` (`UNREDACTED_SECRET_PERSISTENCE_BLOCKED`).
- **Path traversal:** `../evil-asset` and `../../pwn.k6.js` were rejected before any filesystem write.
- **Untrusted imports:** Imported assets defaulted to `trusted: false` and `scriptInspectionPassed: false`, blocking execution until explicitly inspected; `SystemSampler`, `Runtime.exec`, remote HTTP k6 imports, and `eval()` were flagged by `inspectPerformanceScript`.
