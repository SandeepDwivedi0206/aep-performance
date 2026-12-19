# APE Phase P12.6 — Regression Evidence

> **Phase:** P12.6 — Remediate P12.5 Release Blockers  
> **Date:** 2026-12-18  
> **Host:** Windows (`win32` 10.0.26200), Node.js `v25.2.1`, pnpm `11.18.0`, Java `jdk-25.0.2`, Apache JMeter `5.6.3` (`C:\Users\SandeepDwivedi(techc\AppData\Local\Programs\JMeter\bin\jmeter.bat`)

---

## 1. Build, Typecheck, Lint & Formatting Verification

| Check        | Command                                                                                                                                                        | Exit Code | Outcome                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build        | `pnpm run build`                                                                                                                                               | `0`       | All 8 workspace packages (`@ape/shared`, `@ape/memory`, `@ape/policy`, `@ape/agents`, `@ape/integrations`, `@ape/orchestrator`, `@ape/runtime`, `@ape/cli`) built cleanly |
| Typecheck    | `pnpm run typecheck`                                                                                                                                           | `0`       | All 8 workspace packages + `tsconfig.tests.json` typechecked with 0 errors                                                                                                |
| Lint         | `pnpm run lint`                                                                                                                                                | `0`       | `eslint .` exited 0 with 0 errors and 0 warnings                                                                                                                          |
| Format Check | `pnpm exec prettier --check "apps/**/*.ts" "packages/**/*.ts" "tests/**/*.ts" "docs/releases/APE_P12_IMPLEMENTATION_REPORT.md" "docs/releases/APE_P12_6_*.md"` | `0`       | 100% of source, tests, and P12.6 docs pass Prettier check                                                                                                                 |

---

## 2. Three Consecutive Full `pnpm run test` Runs (`P11-F15` Stability Evidence)

All three consecutive executions ran the complete parallel Vitest suite (`vitest run`) with zero retries, zero disabled parallel tests, zero arbitrary sleeps, and zero skipped tests:

| Run   | Command         | Exit Code | Test Files Passed | Tests Passed | Skipped | Failed | Wall Duration | `p1-dynamic-orchestrator.test.ts` | `p12-6-timeout-policy-and-backup.test.ts` | `p12-local-jmeter-execution.test.ts` |
| ----- | --------------- | --------- | ----------------- | ------------ | ------- | ------ | ------------- | --------------------------------- | ----------------------------------------- | ------------------------------------ |
| Run 1 | `pnpm run test` | `0`       | `33 / 33`         | `196 / 196`  | `0`     | `0`    | `97.54s`      | `8 / 8` PASS (`19.36s`)           | `6 / 6` PASS (`3.07s`)                    | `2 / 2` PASS (`40.22s`)              |
| Run 2 | `pnpm run test` | `0`       | `33 / 33`         | `196 / 196`  | `0`     | `0`    | `94.70s`      | `8 / 8` PASS (`17.33s`)           | `6 / 6` PASS (`3.45s`)                    | `2 / 2` PASS (`38.58s`)              |
| Run 3 | `pnpm run test` | `0`       | `33 / 33`         | `196 / 196`  | `0`     | `0`    | `92.79s`      | `8 / 8` PASS (`17.02s`)           | `6 / 6` PASS (`3.xx`s)                    | `2 / 2` PASS (`37.72s`)              |

Baseline comparison: P12.5 recorded `0/3` clean parallel runs (`32` files / `187` tests). P12.6 achieves **`3/3` clean parallel runs** (`33` files / `196` tests, `+1` new P12.6 test file, `+7` new regression tests covering F04, F15 fan-in, and `.secrets*` backup security).

---

## 3. Full Real Apache JMeter 5.6.3 CLI E2E Evidence (`P12.6.2`)

Executed via the built `@ape/cli` binary (`apps/cli/dist/bin.js`) against an authorized local HTTP server (`http://127.0.0.1:63353`) in an isolated temporary workspace with default policy (`defaultTaskTimeoutMs: 30000`, `maxTaskTimeoutMs: 120000`) and default workload duration (no `--duration` shortening — directly reproducing and passing the exact P12.5 failure command):

### 3.1 Exact CLI Sequence Executed

1. `node apps/cli/dist/bin.js init --workspace <tempWs> --project p12-6-e2e` (plus explicit `allowedDomains: ['127.0.0.1', 'localhost']`, `allowPrivateNetworkTargets: true`)
2. `node apps/cli/dist/bin.js exec "/app add p126-e2e --url http://127.0.0.1:63353 --env local --name \"P12.6 E2E\"" --workspace <tempWs> --session p126-e2e-session --json`
   - Exit code: `0`, status: `completed`, wall time: `595ms`
3. `node apps/cli/dist/bin.js exec "/ape --app p126-e2e --execution-mode local --engine jmeter" --workspace <tempWs> --session p126-e2e-session --json`
   - Exit code: `1` (expected pause-for-approval exit), status: `needs_approval`, orchestrationId: `orch-aa131beb`, pendingApprovalTaskIds: `["plan-3979fc6b-task-8"]`, wall time: `5,007ms`
4. `node apps/cli/dist/bin.js exec "/resume --approve --approved-by p12-verifier" --workspace <tempWs> --session p126-e2e-session --json`
   - Exit code: `0`, status: `completed`, orchestrationId: `orch-aa131beb`, completedTasks: `11 / 11`, wall time: `96,306ms`

### 3.2 Timeout Budget & Duration Telemetry (`P11-F04`)

- **Task ID:** `plan-3979fc6b-task-8` (`requiredCapability: "load-execution"`)
- **Timeout Source:** `workload_budget`
- **Planned Timeout:** `135,000 ms`
- **Effective Timeout:** `135,000 ms` (`clampedByPolicy: false`, `policyCeilingMs: 3,665,000 ms`)
- **Actual Task Duration:** `93,769 ms`
- **Actual Engine Execution Duration:** `93,537 ms`
- **Budget Breakdown:**
  - `engine`: `"jmeter"`
  - `rampUpMs`: `15,000 ms`
  - `steadyStateMs`: `60,000 ms`
  - `rampDownMs`: `15,000 ms`
  - `workloadDurationMs`: `90,000 ms`
  - `startupOverheadMs`: `20,000 ms`
  - `resultCollectionOverheadMs`: `15,000 ms`
  - `safetyBufferMs`: `10,000 ms`
  - `totalBudgetMs`: `135,000 ms`

### 3.3 JMeter Execution, JTL, Artifacts, Checksums & Audit Verification

- **Engine Version:** `Apache JMeter 5.6.3`
- **Local Server Requests Handled:** `819`
- **JTL Output:** `artifacts/p126-e2e/runs/run-e61e9fb8/jmeter-results.jtl` (`812` lines = 1 header + `811` real HTTP samples)
- **Generated Artifacts:** `27` files across `auth/`, `correlations/`, `discovery/`, `journeys/`, `reports/`, `runs/`, `scripts/`, `verification/`, and `workloads/`
- **Recomputed SHA-256 Artifact Checksums (3/3 Verified):**
  - `artifacts/p126-e2e/scripts/jmeter/v1/jrn-browser-explored-flow-bb51c7ff.wl-load-348067.jmx`: `31,022` bytes — `cf1b2215e4a4c46f97be861910c53282ca6f6e52aa854fbb692d71f83b531c93` (**MATCH**)
  - `artifacts/p126-e2e/runs/run-e61e9fb8/jmeter-results.jtl`: `132,011` bytes — `1e331253026146504722304e12b3698a2fa30f31754249681194dae3932fbafc` (**MATCH**)
  - `artifacts/p126-e2e/runs/run-e61e9fb8/result-summary.json`: `1,358` bytes — `4979856e558ec338c92dba43be3e94b3a008eef0170aa83bd32ec9860337503f` (**MATCH**)
- **Audit Log Chain Verification:** `ape security verify` verified `7` hash-chained audit entries (`audit_log_chain: status "ok"`).
- **CWD `jmeter.log` Pollution:** `false` (JMeter logs confined strictly to `artifacts/p126-e2e/runs/run-e61e9fb8/jmeter.log` and `jmeter-version.log`).
- **Process Cleanup:** Ephemeral local HTTP server closed cleanly in `finally`; temporary workspace deleted cleanly; zero orphaned processes.

---

## 4. Backup Security Regression Verification (`P12.6.4`)

Verified in `tests/unit/p12-6-timeout-policy-and-backup.test.ts` (2 tests) and `tests/unit/p12-security-and-compilers.test.ts`:

- **Backup Exclusion:** Placed sentinel payloads in `.ape/.secrets.local.json`, `.ape/.secrets.key.dpapi`, `.ape/.secrets.v3.enc`, `.ape/state/nested/.secrets.rotation.json`, `.ape/.secrets-archive/vault-copy.json`, and `artifacts/demo-app/.secrets.key.dpapi`. Confirmed every safe file was backed up, zero `.secrets*` entries appeared in `backup-manifest.json`, and a byte-level scan of every file in the backup archive contained zero sentinel strings.
- **Restore Guard:** Crafted SHA-256-valid backup archives containing `.ape/.secrets.local.json`, `.ape/.secrets.key.dpapi`, `.ape/state/sub/.secrets.future.enc`, and `.ape/.secrets-dir/wrapped.key`. Confirmed `restoreWorkspaceBackup()` rejected all 4 with `PolicyViolationError` (`rule: 'backup_restore_secret_guard'`).

---

## 5. Secret Leakage Scan & Data Preservation Proof

### 5.1 Static Secret Leakage Scan

- **Scope:** All 20 P12.6 modified/created source, test, and documentation files (plus the 4 P12.6 deliverable files).
- **Patterns Checked:** PEM private keys, AWS access keys, GitHub PATs, JWTs, literal Bearer tokens.
- **Result:** `0` secret hits.

### 5.2 Repository `.ape/` & Protected Historical Files Byte-for-Byte Preservation

| Target                                                | Pre-P12.6 Baseline                                                             | Post-P12.6 Verified                                                            | Match |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ----- |
| `.ape/` directory tree                                | `32` dirs, `174` files, `290,481` bytes                                        | `32` dirs, `174` files, `290,481` bytes                                        | YES   |
| `.ape/.secrets.local.json`                            | `159` B, `637D3FBEA4E5A6CA2412CD47B775E754F6596B002F623B4573F3E25F46AD4FED`    | `159` B, `637D3FBEA4E5A6CA2412CD47B775E754F6596B002F623B4573F3E25F46AD4FED`    | YES   |
| `.ape/config.json`                                    | `310` B, `EE627F4F5C2B79D373EE620DFFF3D56E08316F7FF249D42C09010D5F2C2772B8`    | `310` B, `EE627F4F5C2B79D373EE620DFFF3D56E08316F7FF249D42C09010D5F2C2772B8`    | YES   |
| `.ape/indexes/memory-index.json`                      | `5,264` B, `1586D611668A5AA70AC516C1940A2546D37F5943AD22803B539F1BC5F73471D8`  | `5,264` B, `1586D611668A5AA70AC516C1940A2546D37F5943AD22803B539F1BC5F73471D8`  | YES   |
| Root `jmeter.log`                                     | `1,720` B, `D473CD895C07BF9353186FA51A359D103FA94873CD848AE51264060A52998FE9`  | `1,720` B, `D473CD895C07BF9353186FA51A359D103FA94873CD848AE51264060A52998FE9`  | YES   |
| Root `console.log('ABSENT`                            | Present                                                                        | Present                                                                        | YES   |
| `docs/releases/APE_P11_FINAL_AUDIT_REPORT.md`         | `9,970` B, `E579A6F618490B84D4022D72CD96189B7FB9E80219A9BB2E153679C40475C20C`  | `9,970` B, `E579A6F618490B84D4022D72CD96189B7FB9E80219A9BB2E153679C40475C20C`  | YES   |
| `docs/releases/APE_P11_FINDINGS_AND_RISK_REGISTER.md` | `37,960` B, `59B9A3DAA0CB38CCACF6A495D3006C1ED28D43C8C5A441D627E8189CA0B45258` | `37,960` B, `59B9A3DAA0CB38CCACF6A495D3006C1ED28D43C8C5A441D627E8189CA0B45258` | YES   |
| `docs/releases/APE_P12_FINAL_ACCEPTANCE_REPORT.md`    | `25,473` B, `B2803CAFB4661C9527B214B647403353EFE3B21C63A08132BF6073A01DBA42B4` | `25,473` B, `B2803CAFB4661C9527B214B647403353EFE3B21C63A08132BF6073A01DBA42B4` | YES   |
| `docs/releases/APE_P12_P11_FINDING_TRACEABILITY.md`   | `39,080` B, `2CC390FA2146AA84B9B3F37E580134A1688B4C760E0BD4F94B7063E62B5D797A` | `39,080` B, `2CC390FA2146AA84B9B3F37E580134A1688B4C760E0BD4F94B7063E62B5D797A` | YES   |
