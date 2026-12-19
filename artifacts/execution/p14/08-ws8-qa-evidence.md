# APE P14 — WS-8A QA Execution Journal & Quality Gate Evidence

**Workstream:** Wave 5A / WS-8A (Comprehensive P14 Security, Parity & E2E Acceptance Tests + Full Quality Gates)  
**Date:** 2026-12-18  
**Status:** PASS (All 5 Section 13 Quality Gates Green; 38/38 Test Files, 237/237 Tests Passed)

---

## 1. Host Prerequisites (Observed)

| Prerequisite | Host Status | Verification Method |
|---|---|---|
| **Apache JMeter 5.6.3** | Present on `PATH` (`jmeter`) | Live end-to-end execution across Scenarios A–I against local synthetic target app (`startSyntheticTargetApp`) |
| **k6** | Absent on host (`K6_ABSENT_ON_HOST`) | Verified via static syntax/security inspection, compiler parameterization, `customEngineRunner` workload override tests, and fail-closed `ApeError` prerequisite check when `k6` binary is unavailable |
| **Playwright** | Absent on host | Record & Play E2E runs deterministically via `controlled-http-recorder`; saved asset execution verified completely independent of browser/`ego(lite)`/recording/AI |

---

## 2. Section 13 Quality Gates (Exact Commands & Exit Codes)

All five quality gates were executed sequentially in a single verified chain after final formatting and fixes:

| # | Command | Exit Code | Result |
|---|---|---|---|
| 1 | `pnpm run build` | `0` | All 9 workspace projects built cleanly (`@ape/shared`, `@ape/memory`, `@ape/policy`, `@ape/agents`, `@ape/integrations`, `@ape/orchestrator`, `@ape/runtime`, `@ape/mcp`, `@ape/cli`) |
| 2 | `pnpm run typecheck` | `0` | Zero TypeScript errors across all 9 packages and `tsconfig.tests.json` |
| 3 | `pnpm run lint` | `0` | `eslint .` passed with 0 errors and 0 warnings |
| 4 | `pnpm exec prettier --check "packages/**/*.ts" "apps/**/*.ts" "tests/**/*.ts"` | `0` | `All matched files use Prettier code style!` |
| 5 | `pnpm run test` | `0` | **38 passed (38)** test files; **237 passed (237)** tests; **0 failed**; **0 skipped** (duration `126.62s`) |

---

## 3. Comprehensive P14 Unit, Security, MCP, Cursor & Runtime Parity Suite

**Test File:** `tests/unit/p14-script-import-mcp-cursor-parity.test.ts` (**21 passed / 21 total**)

1. **Script Import & Deep Static Validation (JMX & k6) — 9 tests**:
   - Valid JMX passes tag-stack XML syntax validation (`validateJmxXmlSyntax`), extracts target URLs, dependencies (`CSVDataSet`), and SHA-256 checksum.
   - Malformed JMX XML (mismatched/unclosed tags, missing `<TestPlan>`) fails `syntaxValid: false` with `syntaxErrors` and is rejected on import.
   - JMX XXE (`<!ENTITY>`), `OSProcessSampler`/`SystemSampler`, and `BeanShellSampler` are rejected with `riskLevel: 'critical'`.
   - Valid k6 JS passes `validateK6ScriptSyntax`; malformed k6 JS fails `syntaxValid: false` without executing user code (`globalThis.__APE_SHOULD_NEVER_RUN === undefined`).
   - k6 `k6/x/exec`, `eval(`, `child_process`, and remote HTTP imports are rejected with `riskLevel: 'critical'`.
   - Embedded secrets (Bearer JWT, hardcoded API key/password) in JMX & k6 are detected, rejected, and never persisted to disk.
   - Dependency discovery (`CSVDataSet`, `IncludeController`, k6 `open()`, relative `import`) verified; path traversal vectors (`../secrets.csv`, `/etc/passwd`, `C:\Windows\win.ini`, `file:///etc/shadow`) rejected as `critical`.
   - External plugin detection (`kg.apc.jmeter.*`, `com.blazemeter.*`, `JSR223Sampler`, `k6/x/sql`) sets elevated `riskLevel` and `riskReasons`.
   - `PolicyEngine` SSRF/allowlist strictly blocks unauthorized domains (`evil-target.internal`) with no hostname self-allowlisting bypass.
2. **7-State Lifecycle, Versioning, Rollback & Immutability — 2 tests**:
   - Imported JMX registers in `IMPORTED` state (`importMetadata.importApproved === false`), blocks execution until explicit `approveImport` -> `ACTIVE`.
   - `compareAssetVersions` detects checksum/target diffs between `1.0.0` and `2.0.0`; `rollbackAssetVersion` restores `1.0.0` without mutating immutable `2.0.0` files; `rebuildIndexFromManifests` recovers from corrupted or deleted `.ape/registry/assets-index.json`.
   - `DRAFT`, `DEPRECATED`, and `BLOCKED` assets fail closed on execution (`PolicyViolationError`).
3. **Cancellation, Approval-Gated Pause/Resume, k6 Profile Execution & Secret Hygiene — 4 tests**:
   - Unapproved `load` run throws `PolicyViolationError`, persists `awaiting_approval` run record + secret-free `checkpoint.json`, and `resumeRun(..., { approved: true, approvedBy: 'qa-lead' })` completes and writes all 11 required run artifacts (`execution.json`, `manifest-snapshot.json`, `selected-profile.json`, `execution-config.json`, `engine.log`, `results.jtl`, `report/summary.json`, `report/summary.md`, `report/performance-analysis.json`, `report/baseline-comparison.json`, `checksums.json`).
   - `cancelRun(runId)` transitions an `awaiting_approval` run to `status: 'cancelled'` with `cancelledAt` and `cancelledBy`.
   - k6 execution passes `APE_VUS`/`APE_DURATION` without mutating saved `.k6.js` script; missing `k6` binary fails closed with `ApeError`.
   - JMeter secret hygiene: synthetic secret passed via `-q <runDir>/.ephemeral-secrets-<id>.properties` (never via `-J` CLI args), temporary properties file deleted post-run, and zero raw occurrences found in `execution-config.json`, `execution.json`, `engine.log`, `jmeter.log`, or workspace root.
4. **Full MCP Protocol, Tools, Resources, Prompts, Streaming, Cancellation & Stdio — 2 tests**:
   - `initialize` advertises `tools`, `resources`, `prompts`, `logging`.
   - `tools/list` exposes all **36** tools including every Section 9 tool name.
   - `resources/list`, `resources/templates/list`, `resources/read` verified for all 6 URIs/templates; path traversal (`../`) rejected in both resource URIs and tool arguments.
   - `prompts/list` & `prompts/get` verified for all 4 prompts.
   - Secret redaction verified in MCP errors and forwarded `notifications/message` events; `notifications/cancelled` handled cleanly.
   - Live stdio subprocess smoke test via `node packages/mcp/dist/bin.js` verified `initialize`, `tools/list` (36 tools), `resources/list` (2 resources), and `prompts/list` (4 prompts).
5. **Cursor Integration & Runtime Parity — 4 tests**:
   - All 16 required `.cursor/commands/*.md` files, `.cursor/rules/ape-assets-mcp.mdc`, `.cursor/agents/ape-asset-operator.md`, `.cursor/agents/ape-performance-engineer.md`, and `.cursor/mcp.json` verified present and valid.
   - `/ape-github` routes through `runtime.facade` as strictly informational and read-only (`readOnly: true`).
   - NL intent parsing for `"Run customer-payment using JMeter with the smoke profile against QA"` resolves to `/ape-asset-run` with `args: ['customer-payment']`, `engine: 'jmeter'`, `profile: 'smoke'`, `environment: 'qa'`.
   - Strict 3-way parity verified across CLI (`runCli`), Cursor/Runtime Facade (`runtime.facade.executeInput`), and MCP (`ApeMcpServer.handleJsonRpc`) for asset list, manifest checksum/version, validation status, and run report ID.

---

## 4. End-to-End Acceptance Scenarios (A–I) with Real Apache JMeter 5.6.3

**Test File:** `tests/integration/p14-reusable-asset-management.test.ts` (**8 passed / 8 total**, real Apache JMeter 5.6.3 against `startSyntheticTargetApp`)

| Scenario | Test Case | Observed Real JMeter 5.6.3 Result |
|---|---|---|
| **A** | `Scenarios A–D: Record & Play -> Save versioned reusable asset -> Close session -> Disable ego(lite)` | Recorded workflow, reconstructed & validated Journey IR, correlated, compiled JMX+k6, passed 1-user replay, saved immutable `1.0.0` asset, closed session, disabled `ego(lite)`, verified integrity (`PASS`, `12.18s`). |
| **B** | `Scenario E: Execute saved JMX through CLI (ape asset run)` + `Scenarios H, I & L` | Executed saved JMX via CLI (`smoke` and `load` profiles) with `ego(lite)` disabled & zero active recording; `samples > 0`, `executionIndependence` all `false`, saved JMX/k6 SHA-256 unchanged (`PASS`, `13.07s` / `9.42s`). |
| **C** | `Scenario C: File-based JMX import via CLI -> inspect -> block before approval -> approve-import -> execute with real JMeter 5.6.3 -> consolidated report` | Imported external JMX via `ape asset import` (`lifecycleState: 'IMPORTED'`, `importApproved: false`), confirmed unapproved execution blocked (`exit 1`), approved via `ape asset approve-import --activate`, executed live against synthetic target app with real JMeter 5.6.3 (`samples > 0`), verified consolidated report (`PASS`, `9.59s`). |
| **D** | `Scenario D: Execute the same asset through Cursor canonical runtime slash commands (/ape-asset, /ape-asset-run, /ape-asset-import, /ape-asset-report) and NL prompt` | Executed `/ape-asset run`, `/ape-asset-run`, `/ape-asset-report`, NL prompt `"Run p14-catalog-browse using JMeter with the smoke profile"`, and `/ape-asset-import` through shared `@ape/runtime` (`PASS`, `39.20s`). |
| **E** | `Scenario E: MCP operations & runtime parity (list, manifest, validate, import, approve-import, execute, report, cancel, resume)` | Verified `ape_list_assets`, `ape_get_asset_manifest`, `ape_validate_asset`, `ape_import_asset`, `ape_approve_asset_import`, `ape_execute_asset` (real JMeter 5.6.3), `ape_list_asset_runs`, `ape_get_asset_run`, `ape_get_asset_report`, and `ape_cancel_asset_run` (`PASS`, `9.21s`). |
| **F** | `Scenario J: Detects script tampering via SHA-256 integrity verification and blocks execution` | Tampered saved JMX detected by `ape asset validate` (`Tampering detected`) and blocked fail-closed by `ape asset run` (`rule: 'asset_integrity_failed'`) (`PASS`). |
| **G** | `Scenarios H, I & L: ... verify AI-provider independence` | Poisoned `OPENAI_BASE_URL` and cleared `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`; approved `load` run executed deterministically via real JMeter 5.6.3 with `aiProviderRequired: false` (`PASS`). |
| **H** | `Scenario H: Blocks unapproved load/stress across CLI, Cursor & MCP, persists awaiting_approval checkpoint, and resumes with explicit approval via real JMeter 5.6.3` | Blocked unapproved `stress`/`load` across CLI, Cursor, and MCP, verified `checkpoint.json` persisted under `artifacts/runs/<asset-id>/<run-id>/`, and resumed via MCP `ape_resume_asset_run` with explicit operator approval to completion via real JMeter 5.6.3 (`PASS`, `12.46s`). |
| **I** | `Scenarios H, I & L` + cross-scenario run accumulation | Verified all completed runs have unique `runId`s, separate immutable run directories (`execution.json`, `results.jtl`, `engine.log`, `report.json`, `report.md`, `report/baseline-comparison.json`, `checksums.json`), and exact immutable `assetVersion: '1.0.0'` references (`PASS`). |

---

## 5. Additional Fixes Applied During Quality Gate Verification

- **Legacy command-count assertions updated (`25` -> `34`)** in `tests/unit/p10-2c-runtime-router-commands.test.ts`, `tests/integration/p10-3-runtime-and-interactive.test.ts`, and `tests/integration/p10-e2e-platform.test.ts` to reflect the 9 new P14 commands (`/ape-asset-*` and `/ape-github`).
- **Cursor agent documentation parity**: Added `/ape-asset-list`, `/ape-asset-show`, `/ape-asset-validate`, `/ape-asset-versions`, `/ape-asset-runs` to `.cursor/agents/ape-performance-engineer.md` so all 34 registered slash commands align with `AgentCommandRegistry`.
- **ESLint fixes (6 -> 0)**: Fixed `consistent-type-imports` and `no-control-regex` in `packages/integrations/src/performance-asset-importer.ts`, `consistent-type-imports` and `no-extra-boolean-cast` in `packages/integrations/src/performance-asset-registry.ts`, `prefer-const` in `packages/runtime/src/runtime-bootstrap.ts`, and `no-dynamic-delete` in `tests/unit/p14-script-import-mcp-cursor-parity.test.ts`.
- **Prettier formatting**: Formatted 16 TypeScript files under `packages/`, `apps/`, and `tests/` and verified `prettier --check` passes with exit code `0`.

---

## 6. Workspace Hygiene & Protected Paths

- **Temporary isolation:** All P14 unit and integration tests execute exclusively inside `os.tmpdir()` (`mkdtemp`) and clean up after completion.
- **Stray `jmeter.log` check:** Zero `jmeter.log` files were created by WS-8A tests; the existing 1,720-byte `jmeter.log` in workspace root has `LastWriteTime = 2026-12-18 10:32:24 PM` (pre-dating WS-8A execution at 11:09 PM).
- **Protected paths untouched:** `.ape/**`, `artifacts/qa01/**`, `artifacts/demo-shop/**`, `docs/releases/APE_P11_*`, `docs/releases/APE_P12_*`, and `docs/releases/APE_P13_*` were not modified.
- **Secret hygiene:** Zero raw secrets in code, tests, artifacts, or this evidence journal.
