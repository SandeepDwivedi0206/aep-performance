# APE P12.7 — Independent Verification Evidence

**Audit Phase:** Phase P12.7 — Independent P12 Re-Acceptance  
**Audit Date:** 2026-12-18  
**Audit Mode:** Strictly Read-Only (isolated temp workspaces under `os.tmpdir()` against ephemeral `127.0.0.1` HTTP servers; zero source/test/config/`.ape/`/historical-doc modifications; zero raw secrets printed or persisted)

---

## 1. Host & Tooling Inventory

| Check         | Command / Source                               | Observed Value                                                                                       |
| ------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| OS / Shell    | `<user_info>` / `node`                         | Windows `win32 10.0.26200` (x64, PowerShell)                                                         |
| Node.js       | `node -v`                                      | `v25.2.1`                                                                                            |
| pnpm          | `pnpm -v`                                      | `11.18.0`                                                                                            |
| Apache JMeter | `Get-Command jmeter` + `jmeter -v`             | `Apache JMeter 5.6.3` (`C:\Users\SandeepDwivedi(techc\AppData\Local\Programs\JMeter\bin\jmeter.bat`) |
| k6 Binary     | `Get-Command k6 -ErrorAction SilentlyContinue` | **ABSENT** (not installed on host)                                                                   |
| Git History   | `git log -n 5 --oneline`                       | `fatal: your current branch 'master' does not have any commits yet` (zero commits/pushes/PRs)        |

---

## 2. Workstream E — Mandatory Regression Gates

### 2.1 Build, Typecheck, Lint, and Formatting

| Gate                                   | Command                                                                                                                                                        | Exit Code |               Duration | Observed Result                                                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | ---------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build                                  | `pnpm run build`                                                                                                                                               |       `0` | `17,092 ms` (`17.09s`) | 8/8 workspace packages compiled cleanly                                                                                                                                                                         |
| Typecheck                              | `pnpm run typecheck`                                                                                                                                           |       `0` | `16,477 ms` (`16.48s`) | 8/8 packages + `tsconfig.tests.json` passed with 0 TS errors                                                                                                                                                    |
| Lint                                   | `pnpm run lint`                                                                                                                                                |       `0` | `13,813 ms` (`13.81s`) | 0 errors, 0 warnings across entire monorepo                                                                                                                                                                     |
| Prettier (P12.6 / source / test scope) | `pnpm exec prettier --check "apps/**/*.ts" "packages/**/*.ts" "tests/**/*.ts" "docs/releases/APE_P12_IMPLEMENTATION_REPORT.md" "docs/releases/APE_P12_6_*.md"` |       `0` |   `4,320 ms` (`4.32s`) | All matched files pass formatting check                                                                                                                                                                         |
| Prettier (repo-wide)                   | `pnpm run format:check`                                                                                                                                        |       `1` |   `5,188 ms` (`5.19s`) | Flags **only** the 10 pre-existing untouched preserved files (`config/applications/demo-shop.json`, `config/applications/qa01.json`, `config/policies/default-policy.json`, and 7 `docs/releases/APE_P11_*.md`) |

### 2.2 Three Consecutive Full `pnpm run test` Runs (`P11-F15` Stability Gate)

| Run       | Exit Code | Test Files | Tests Passed | Skipped | Failed | Vitest Duration |            Wall Duration | Key Suite Timings                                                                                                                                                                                                              |
| --------- | --------: | ---------: | -----------: | ------: | -----: | --------------: | -----------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Run 1** |       `0` |  `33 / 33` |  `196 / 196` |     `0` |    `0` |        `99.26s` | `101,157 ms` (`101.16s`) | `p1-dynamic-orchestrator.test.ts`: 8/8 (`19,508 ms`); `p12-local-jmeter-execution.test.ts`: 2/2 (`41,973 ms`); `p12-runtime-auth-and-cli.test.ts`: 5/5 (`52,655 ms`); `p12-security-and-compilers.test.ts`: 16/16 (`5,321 ms`) |
| **Run 2** |       `0` |  `33 / 33` |  `196 / 196` |     `0` |    `0` |        `93.72s` |   `95,572 ms` (`95.57s`) | `p1-dynamic-orchestrator.test.ts`: 8/8 (`17,472 ms`); `p12-local-jmeter-execution.test.ts`: 2/2 (`39,430 ms`); `p12-runtime-auth-and-cli.test.ts`: 5/5 (`48,749 ms`); `p12-security-and-compilers.test.ts`: 16/16 (`3,600 ms`) |
| **Run 3** |       `0` |  `33 / 33` |  `196 / 196` |     `0` |    `0` |        `95.25s` |   `97,100 ms` (`97.10s`) | `p1-dynamic-orchestrator.test.ts`: 8/8 (`18,433 ms`); `p12-local-jmeter-execution.test.ts`: 2/2 (`38,884 ms`); `p12-runtime-auth-and-cli.test.ts`: 5/5 (`49,887 ms`)                                                           |

### 2.3 Targeted Security, Timeout Policy, and Backup Regression Runs

| Command                                                              | Exit Code |   Files |     Tests | Duration |
| -------------------------------------------------------------------- | --------: | ------: | --------: | -------: |
| `npx vitest run tests/unit/p12-6-timeout-policy-and-backup.test.ts`  |       `0` | `1 / 1` |   `6 / 6` |  `6.66s` |
| `pnpm exec vitest run tests/unit/p12-security-and-compilers.test.ts` |       `0` | `1 / 1` | `16 / 16` |  `7.06s` |

### 2.4 `P11-F15` Fix Integrity Inspection

- `packages/orchestrator/supervisor/master-supervisor.ts:911`: Verified explicit in-flight dependency gate `!t.dependencies.some((dep) => inFlight.has(dep.taskId))` prevents premature dispatch of fan-in tasks before concurrent producers persist their memory outputs.
- `packages/shared/src/fs-atomic.ts:185-204`: Verified bounded Windows transient `EPERM` / `EACCES` / `EBUSY` retry on `safeReadText()`.
- `tests/integration/p1-dynamic-orchestrator.test.ts`: Verified all original concurrency assertions (`winA.start < winB.end`, `winB.start < winA.end`, `sawBothFacts === true`) remain intact, strengthened with a deterministic rendezvous barrier (`maxObservedConcurrent === 2`) and an additional 4-producer fan-in test; zero weakened assertions, zero disabled parallel tests, zero arbitrary sleeps.

---

## 3. Workstream A — Security Verification Evidence

### 3.1 Live Isolated Security Probe Results

Executed in an isolated `%TEMP%\ape-p12-7-live2-*` workspace against an ephemeral `127.0.0.1` server:

| Security Control                                 | Probe Input                                                                                               | Observed Outcome                                                                                                                                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target domain allowlist (`P11-F01`)              | `registerApplication({ baseUrl: 'https://evil-unapproved.example.com' })`                                 | **REJECTED** (`rule: "allowed_domains"`)                                                                                                                                                                   |
| RFC1918 private IP block (`P11-F01`)             | `registerApplication({ baseUrl: 'http://192.168.1.10' })`                                                 | **REJECTED** (`rule: "ssrf_protection"`)                                                                                                                                                                   |
| Cloud metadata IP block (`P11-F01`)              | `registerApplication({ baseUrl: 'http://169.254.169.254/latest/meta-data/' })`                            | **REJECTED** (`rule: "ssrf_protection"`)                                                                                                                                                                   |
| DNS rebinding protection (`P11-F01`)             | `validateTargetUrlWithDns('http://rebind.local.test/api', ['rebind.local.test'])` resolving to `10.0.0.5` | **BLOCKED** (`allowed: false`, `blockedBySsrf: true`)                                                                                                                                                      |
| Redirect revalidation (`P11-F01`)                | `LiveHttpExplorer.explore()` hitting `302 -> http://169.254.169.254/latest/meta-data/`                    | **BLOCKED** (`redirectHits: 1`, `pagesVisited: 0`)                                                                                                                                                         |
| DPAPI v2 encrypted vault (`P11-F02`)             | `LocalSecretProvider(ws, {}, { backend: 'windows-dpapi' }).setSecret(...)`                                | `schemaVersion: "2.0.0"`, `encrypted: true`, `backend: "windows-dpapi"`, `algorithm: "aes-256-gcm"`, `dpapiKeyFileExists: true`, `containsPlaintextOnDisk: false`                                          |
| Fail-closed without key/backend (`P11-F02`)      | `LocalSecretProvider(ws, {}, { platform: 'linux', backend: 'auto' }).setSecret(...)`                      | **REJECTED** (`rule: "secret_vault_encryption_unavailable"`)                                                                                                                                               |
| Legacy plaintext vault non-overwrite (`P11-F02`) | Legacy JSON written to `.ape/.secrets.local.json`; `inspectVaultSecurity()` + `setSecret()`               | `legacyPlaintextDetected: true`; `setSecret()` **REJECTED** (`rule: "secret_vault_legacy_plaintext"`)                                                                                                      |
| `.gitignore` vault protection (`P11-F02`)        | `git check-ignore -v .ape/.secrets.local.json .ape/.secrets.key.dpapi .ape/.secrets.v3.enc`               | All 3 matched `.gitignore:17:.ape/.secrets*`                                                                                                                                                               |
| Backup secret exclusion (`P11-F02` / `P12.5-B2`) | `createWorkspaceBackup(secWs, bkpDir)` on DPAPI-encrypted workspace                                       | `backupExcludesSecrets: true` (0 `.secrets*` entries in manifest); restore guard verified in `enterprise-hardening.ts:377-383` (`backup_restore_secret_guard`) & `p12-6-timeout-policy-and-backup.test.ts` |

### 3.2 Static Secret Leakage & Architecture Boundary Checks

- **`node:fs` isolation in `@ape/agents`:** `Grep` for `node:fs` across `packages/agents/src/` returned **0 matches**.
- **Static secret scan:** Scanned **168 files** across `packages/`, `apps/`, and `docs/releases/` for AWS keys, PEM private keys, GitHub PATs, Slack tokens, JWTs, and DPAPI blobs. Observed **0 real secrets** (1 pattern hit was the standard AWS documentation placeholder `AKIAIOSFODNN7EXAMPLE` in historical report `docs/releases/APE_RQS1_SECURITY_OPERATIONS_REPORT.md:156`).
- **E2E artifact secret scan:** Scanned **97 generated files** from the default-90s JMeter E2E workspace — **0 secret hits**.

---

## 4. Workstream B — Runtime & Timeout Policy Verification Evidence

### 4.1 Single Canonical Runtime Check

- `ape agent list --workspace <temp> --json`: returned **10 agents**, all `live-*` (`allLiveAgents: true`, `anyDeterministicInDefaultCli: false`).
- `apps/cli/src/cli-runner.ts`: zero occurrences of `createDefaultRegistry` or `createCliSupervisor`.
- `.cursor/commands/ape.md`: uses `--json` (zero `--format json` occurrences).

### 4.2 `P11-F04` Timeout Policy — 10-Requirement Inspection Matrix

|   # | Requirement                                                                                   | Verified Code Location                                                    | Independent Evidence                                                                                        |
| --: | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
|   1 | Deterministic precedence (`workload_budget > explicit_task > agent_default > policy_default`) | `packages/policy/src/timeout-policy.ts`                                   | Verified in `resolveTaskTimeout()` + 6/6 unit tests                                                         |
|   2 | Preserve agent-specific timeouts                                                              | `packages/orchestrator/planner/deterministic-planner.ts`                  | Planner passes agent default timeout without clobbering                                                     |
|   3 | Workspace policy respected without accidentally shortening valid load budgets                 | `packages/policy/src/policy-engine.ts`, `timeout-policy.ts`               | Default-90s E2E resolved `effectiveTimeoutMs: 135000`, `policyCeilingMs: 3665000`, `clampedByPolicy: false` |
|   4 | Workload budget models startup, ramp-up, steady-state, ramp-down, collection, safety buffer   | `packages/policy/src/timeout-policy.ts`                                   | Default-90s breakdown: `20s + 15s + 60s + 15s + 15s + 10s = 135s`                                           |
|   5 | Bounded retries preserved                                                                     | `packages/orchestrator/supervisor/master-supervisor.ts`                   | `maxTaskAttempts` enforced; verified in `p12-6-timeout-policy-and-backup.test.ts`                           |
|   6 | Cancellation / `abortSignal` propagation                                                      | `master-supervisor.ts`, `execution-engine.ts`                             | AbortController signal passed to child engine & task runner                                                 |
|   7 | Duration consistency across CLI, workload profile, compiler                                   | `packages/integrations/src/workload-profiles.ts`                          | Shared `parseDurationToSeconds` & `resolveWorkloadScheduleDurations`                                        |
|   8 | Finite hard upper bounds                                                                      | `packages/policy/src/timeout-policy.ts`                                   | Standard `600,000 ms`, Load `4,200,000 ms`, Orchestration `7,200,000 ms`                                    |
|   9 | Planned / effective / actual duration recorded across state, events, run, report, audit       | `orchestrator-facade.ts`, `live-agent-bindings.ts`, `execution-engine.ts` | Verified live in both 90s (`135000 / 135000 / 94693`) and 3s (`50000 / 50000 / 8329`) runs                  |
|  10 | Default `/ape` E2E succeeds without shortening `--duration`                                   | Live CLI run (Section 6.1)                                                | 90s default JMeter E2E completed 11/11 in `98,081 ms`                                                       |

### 4.3 Newly Discovered Defect Reproduction (`P12.7-F01` — Diamond-DAG Oscillation)

Direct `TaskGraph.evaluate()` probe (`packages/orchestrator/task-graph/task-graph.ts:165-193`):

```json
{
  "step1_newlyBlockedIds": ["t7"],
  "step2_unblockableIds": ["t7"],
  "oscillatesBlockedPending": true
}
```

- **Step 1 input:** `t5` (`blocked`, `upstream_dependency`), `t6` (`pending`), `t7` (`pending`, depends on `[t5, t6]`) -> `TaskGraph.evaluate()` emits `newlyBlocked: ["t7"]`.
- **Step 2 input:** `t5` (`blocked`, `upstream_dependency`), `t6` (`pending`), `t7` (`blocked`, `upstream_dependency`, depends on `[t5, t6]`) -> `TaskGraph.evaluate()` emits `unblockableTasks: ["t7"]` because `anyPendingApprovalReset === true` (`t6` is `pending`) and `failedUps.length === 0` (`t5` is `blocked`, not `failed`), while `blockedUps.length === 0` is not checked.
- **Live manifestation:** Observed during an isolated `/ape` run where `task-2` (`live-auth-intelligence-agent`) failed closed on an SSRF redirect link on `/`, blocking `task-5` while `task-6` remained `pending`; `MasterSupervisor.drivePlanExecution()` oscillated (`1,132` `task_unblocked` events) until `maxOrchestrationDurationMs` (`300s`) aborted the run.

---

## 5. Workstream C — Authentication Verification Evidence

Executed in isolated `%TEMP%\ape-p12-7-live2-*\auth-ws` with DPAPI v2 encrypted vault against ephemeral `127.0.0.1` auth endpoints (`/auth/login`, `/auth/refresh`, `/api/private`):

| Auth Check                                                                | Observed Result                                                                                                                                |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-VU isolation (`vu-1` vs `vu-2`, `per_vu_isolated`)                    | `perVuIsolated: true` (distinct Bearer tokens issued per VU)                                                                                   |
| Bounded 401 refresh recovery                                              | Forced 401 on `/api/private` -> `refreshCountOnServer: 1` -> `refresh401RecoveredStatus: 200`                                                  |
| Static token vault reference (`auth.static_tok`)                          | `staticTokenStatus: 200` (resolved via `LocalSecretProvider`, zero raw token in profile)                                                       |
| Diagnostics redaction (`getRedactedDiagnostics()`)                        | `diagnosticsRedactedNoRawTokens: true`                                                                                                         |
| Invalid credentials fail-closed                                           | Rotated password to wrong value -> **REJECTED** (`code: "AUTH_FAIL_CLOSED"`, HTTP `401`)                                                       |
| Live agent wiring (`live-discovery-agent`, `live-api-verification-agent`) | Verified `buildLiveAuthCallbacks()` at `live-agent-bindings.ts:419,662,1168` + `p12-runtime-auth-and-cli.test.ts` (5/5 PASS across all 3 runs) |

---

## 6. Workstream D — Execution Engine Verification Evidence

### 6.1 Real Apache JMeter 5.6.3 CLI E2E — Default 90-Second Workload (Unshortened)

Executed in isolated `%TEMP%` workspace & separate `%TEMP%` CWD against `http://127.0.0.1:58397`:

| Step | CLI Invocation                                                          | Exit Code |    Duration | Key Observed Output                                                                                                |
| ---- | ----------------------------------------------------------------------- | --------: | ----------: | ------------------------------------------------------------------------------------------------------------------ |
| 1    | `ape init --workspace <tmp> --project p12-7-e2e`                        |       `0` |           — | Workspace initialized                                                                                              |
| 2    | `ape exec "/app add p127-e2e --url http://127.0.0.1:58397 --env local"` |       `0` |    `677 ms` | `status: "completed"`                                                                                              |
| 3    | `ape exec "/ape --app p127-e2e --execution-mode local --engine jmeter"` |       `1` |  `5,821 ms` | `status: "needs_approval"`, `orchestrationId: "orch-3ca60686"`, `pendingApprovalTaskIds: ["plan-4cb80125-task-8"]` |
| 4    | `ape exec "/resume --approve --approved-by p12-7-auditor"`              |       `0` | `98,081 ms` | `status: "completed"`, **11/11 tasks completed**, 10 distinct `live-*` agents, **953 real HTTP hits**              |

**Load Task (`plan-4cb80125-task-8`) & Consolidated Report (`conrep-e3d76d421f`) Telemetry:**

- `executionMode`: `"local_jmeter"`, `executionCategory`: `"real_local_engine"`, `engine`: `"jmeter"`, `engineVersion`: `"Apache JMeter 5.6.3"`, `isDeterministicTestAdapter`: `false`
- `timeoutSource`: `"workload_budget"`, `plannedTimeoutMs`: `135000`, `effectiveTimeoutMs`: `135000`, `policyCeilingMs`: `3665000`, `clampedByPolicy`: `false`, `actualDurationMs`: `94693` (task) / `94404` (run record)
- `budgetBreakdown`: `{ rampUpMs: 15000, steadyStateMs: 60000, rampDownMs: 15000, workloadDurationMs: 90000, startupOverheadMs: 20000, resultCollectionOverheadMs: 15000, safetyBufferMs: 10000, totalBudgetMs: 135000 }`
- `hostEnvironment`: `win32`, `10.0.26200`, `x64`, Node `v25.2.1`, `12` CPUs, `32400` MB RAM
- `audit_log_chain`: `status: "ok"`, `7` hash-chained entries (`register_application`, `approval_denied`, `approval_granted`, `orchestration_resume_started`, `load_execution_started`, `load_execution_completed`, `orchestration_resume_finished`)
- `cwdJmeterLogExists`: `false`; `scannedFilesCount`: `97`; `secretHitsCount`: `0`

### 6.2 Real Apache JMeter 5.6.3 CLI E2E — Short 3-Second Run with Independent SHA-256 Recomputation

Executed in isolated `%TEMP%\ape-p12-7-live2-*\e2e-ws` (`--duration 3s --vus 2 --max-vus 5`, `.gitignore` copied):

- Pause exit: `1` (`needs_approval`); Resume exit: `0` (`status: "completed"`)
- Run record: `runId: "run-ba8a9d2b"`, `engine: "jmeter"`, `engineVersion: "Apache JMeter 5.6.3"`, `executionMode: "local_jmeter"`, `isDeterministicTestAdapter: false`
- Durations: `plannedTimeoutMs: 50000`, `effectiveTimeoutMs: 50000`, `actualDurationMs: 8329` (`budgetBreakdown`: `1s + 3s + 1s = 5s` workload + `20s + 15s + 10s = 45s` overhead = `50,000 ms`)
- Parsed JTL metrics: `jtlSamples: 6`, `totalRequests: 6`, `failedRequests: 0`, `errorRatePct: 0`, `throughputRps: 3.619`, `minMs: 2`, `p50Ms: 3`, `p95Ms: 57`, `maxMs: 57`, `slaEvaluation.passed: true`
- `ape security verify --json`: exit `0`, **`verified: true`** (`policy_configuration: ok`, `secrets_gitignored: ok`, `secret_vault_encryption: ok`, `audit_log_chain: ok` with `7` verified entries)
- `cwdJmeterLogExists`: `false`

**Independently Recomputed Artifact SHA-256 Checksums (`3 / 3 EXACT MATCH`):**

| Artifact Relative Path                                                                         | Size (B) | Reported & Independently Recomputed SHA-256                        | Match           |
| ---------------------------------------------------------------------------------------------- | -------: | ------------------------------------------------------------------ | --------------- |
| `artifacts/p127-short/scripts/jmeter/v1/jrn-browser-explored-flow-03088a72.wl-load-3fdc6e.jmx` | `37,823` | `15b3e043f56f868752a5c1af05a6be745a3f8d3481c53ee796e57b622ba1d262` | **EXACT MATCH** |
| `artifacts/p127-short/runs/run-ba8a9d2b/jmeter-results.jtl`                                    |  `1,149` | `4a4a4ee961dc70621f3c664738cb96fe49b5ffc06f51e0f8ef7d748c2ff1657c` | **EXACT MATCH** |
| `artifacts/p127-short/runs/run-ba8a9d2b/result-summary.json`                                   |  `1,125` | `8da8266c06dd61af948c0daf33b32a504415b2030ec60fdea37a4976f56766f9` | **EXACT MATCH** |

### 6.3 `k6` Fail-Closed Verification

- **Direct adapter probe:** `new LocalK6ExecutionAdapter().execute(...)` threw `INTEGRATION_UNAVAILABLE`: `Local load engine binary "k6" was not found in PATH. Install "k6" or use --mode deterministic for offline verification.`
- **Full CLI E2E probe:** `/ape --app k6-check --execution-mode local_k6 --engine k6 --duration 3s --vus 1` paused (`exit 1`), then `/resume --approve` failed closed (`exit 1`, `resumeStatus: "failed"`, `loadTaskStatus: "failed"`, zero fallback to deterministic).

---

## 7. Preservation & Repository Integrity Verification

All baseline files, `.ape/` inventory, and historical audit reports were hashed before and after audit execution and matched byte-for-byte:

- **`.ape/` Inventory:** `dirs=32`, `files=174`, `bytes=290481` (unchanged from P12/P12.6 baseline).
- **Protected & Baseline File SHA-256 Hashes (Pre-Audit = Post-Audit):**

| File                                                               | Size (B) | SHA-256                                                            |
| ------------------------------------------------------------------ | -------: | ------------------------------------------------------------------ |
| `.ape/.secrets.local.json`                                         |    `159` | `637D3FBEA4E5A6CA2412CD47B775E754F6596B002F623B4573F3E25F46AD4FED` |
| `.ape/config.json`                                                 |    `310` | `EE627F4F5C2B79D373EE620DFFF3D56E08316F7FF249D42C09010D5F2C2772B8` |
| `.ape/indexes/memory-index.json`                                   |  `5,264` | `1586D611668A5AA70AC516C1940A2546D37F5943AD22803B539F1BC5F73471D8` |
| `jmeter.log`                                                       |  `1,720` | `D473CD895C07BF9353186FA51A359D103FA94873CD848AE51264060A52998FE9` |
| `pnpm-lock.yaml`                                                   | `66,770` | `6056E6D95763B5721F1CC1C49DD4EF28B01BFB30DD40B417D03B11273969B4E4` |
| `docs/releases/APE_P11_FINAL_AUDIT_REPORT.md`                      |  `9,970` | `E579A6F618490B84D4022D72CD96189B7FB9E80219A9BB2E153679C40475C20C` |
| `docs/releases/APE_P11_FINDINGS_AND_RISK_REGISTER.md`              | `37,960` | `59B9A3DAA0CB38CCACF6A495D3006C1ED28D43C8C5A441D627E8189CA0B45258` |
| `docs/releases/APE_P11_ARCHITECTURE_AUDIT.md`                      | `14,537` | `3E172EBA326F8123FC5054A0494CED613528BE632F4D239E86BF752F6B623693` |
| `docs/releases/APE_P11_OPERATIONAL_READINESS_AUDIT.md`             | `13,750` | `AF3EF7F1417B627AA973DA55A9F84AF202C86C6F993112E868CA8EE86AB51EDA` |
| `docs/releases/APE_P11_SECURITY_AND_AUTHENTICATION_AUDIT.md`       | `11,372` | `931E35F23DEDC1B49FB20C23961CAA8AB6AE73548DC44748BABF78851F9191FE` |
| `docs/releases/APE_P11_REAL_WORLD_VERIFICATION_MATRIX.md`          |  `6,933` | `79EF685FF3A080CB211CBFC3E8E89F478CDD75889F59E1587E850D75A126687D` |
| `docs/releases/APE_P11_RECOMMENDATIONS_AND_REMEDIATION_ROADMAP.md` |  `7,978` | `9AB94083FD40A25CE5A8E3F9829399F2F4F37F0FAAC24810E61E6D80E0C06B9D` |
| `docs/releases/APE_P12_FINAL_ACCEPTANCE_REPORT.md`                 | `25,473` | `B2803CAFB4661C9527B214B647403353EFE3B21C63A08132BF6073A01DBA42B4` |
| `docs/releases/APE_P12_P11_FINDING_TRACEABILITY.md`                | `39,080` | `2CC390FA2146AA84B9B3F37E580134A1688B4C760E0BD4F94B7063E62B5D797A` |
| `docs/releases/APE_P12_IMPLEMENTATION_REPORT.md`                   | `22,040` | `AD82B9CBFA441A0C5C34FC70880697CBECBE797E49CD990B2774725D5142862B` |

- **Severity Alignment (`APE_P12_IMPLEMENTATION_REPORT.md`):** Table 2 independently checked row-by-row against `APE_P11_FINDINGS_AND_RISK_REGISTER.md` — `13/13` severities align (`P11-F01`–`P11-F05` High, `P11-F06`–`P11-F16` Medium).
