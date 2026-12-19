# APE P12 — Engine Fidelity & Report Provenance Verification Report

> **Covered Findings:** `P11-F06`, `P11-F07`, `P11-F08`, `P11-F16`
> **Workstreams:** P12.3 (Engine Fidelity & Measurement Integrity), P12.4 (Report Provenance)

---

## 1. `P11-F06` — Newest-First Run Selection & Explicit `--run-id` Override

### Root Cause in P11

`ExecutionOrchestrator.listRuns()` sorted runs ascending (oldest-first), causing downstream analysis and reporting consumers using `runs[0]` to select stale older runs when multiple runs existed for an application.

### Implemented Changes

- **`packages/integrations/src/execution-engine.ts`:** Updated `ExecutionOrchestrator.listRuns()` to sort newest-first (`b.createdAt.localeCompare(a.createdAt)` with deterministic `b.runId.localeCompare(a.runId)` tie-breaker).
- **`packages/runtime/src/live-agent-bindings.ts`:** Verified `live-performance-analysis-agent` and `live-report-generation-agent` select `runs[0]` (newest) by default and always honor explicit `runId` / `--run` overrides.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F06` test): Persists 3 runs with distinct timestamps (`run-old`, `run-mid`, `run-newest`) and verifies `listRuns()` returns `[run-newest, run-mid, run-old]`.

---

## 2. `P11-F07` — k6 Compiler Basic Auth & Environment Variable Alignment

### Root Cause in P11

1. `buildVuAuthHeaders` in `compileK6Script` did not emit `Authorization: Basic ...` using `k6/encoding` when Basic auth was configured.
2. Environment variable naming diverged between `compileK6Script` (`BASE_URL` / `APE_TARGET_URL`) and `live-load-execution-agent`.
3. `local_vault_ref` keys containing punctuation (e.g., `vault-prof.password`) could be interpolated into `__ENV.<rawRef>` producing invalid JavaScript syntax.

### Implemented Changes

- **`packages/integrations/src/script-generation.ts`:**
  - Imported `encoding from 'k6/encoding'` when Basic auth is active and emitted `Authorization: Basic ${encoding.b64encode(authState.basicCreds)}`.
  - Standardized target base URL resolution to `__ENV.APE_BASE_URL || __ENV.BASE_URL || __ENV.APE_TARGET_URL || '<default>'`.
  - Hardened `findEnvKeyForSecret()` so `local_vault_ref` names never leak dotted/hyphenated vault keys into `__ENV.<identifier>` — always resolving clean uppercase POSIX env var names.
- **`packages/runtime/src/live-agent-bindings.ts`:** Passed `APE_BASE_URL: app.baseUrl` alongside `BASE_URL` and `APE_TARGET_URL` in `live-load-execution-agent`.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F07` test): Verifies compiled k6 script imports `k6/encoding`, emits `encoding.b64encode`, resolves `APE_BASE_URL`, passes `validateGeneratedScriptContent`, and contains zero hardcoded credentials.
- **Host Caveat:** `k6` is not installed on `PATH` on this Windows host; live `local_k6` process execution could not be executed locally.

---

## 3. `P11-F08` — JMeter Script Compiler Fidelity & Zero-CWD-Pollution Adapter

### Root Cause in P11

1. `LocalJMeterExecutionAdapter` invoked `jmeter` without `-j <logFile>`, causing Apache JMeter to pollute the repository root / CWD with `jmeter.log`.
2. `compileJMeterScript` collapsed multi-stage workloads into a single `<ThreadGroup>`, omitted `<ConstantThroughputTimer>` for `arrival_rate` models, omitted stop-condition enforcement, wrote `shared_setup_token` into thread-local `vars` instead of cross-thread JMeter `props`, emitted bogus POST login samplers for `api_key` and `basic` auth, and did not replay the failed sampler after 401 token refresh.

### Implemented Changes

- **`packages/integrations/src/execution-engine.ts`:**
  - `LocalJMeterExecutionAdapter.execute()` now ALWAYS passes `-j ${join(ctx.runArtifactsDir, 'jmeter.log')}`.
  - `probeLocalEngineVersion()` passes `-j ${join(runArtifactsDir, 'jmeter-version.log')}` when querying `jmeter --version`.
- **`packages/integrations/src/script-generation.ts`:**
  - **Multi-Stage Workloads:** Emits one `<ThreadGroup>` per workload stage with `ThreadGroup.scheduler=true`, per-stage `num_threads`, `ramp_time`, `duration`, and cumulative `delay` (e.g., Stage 1 delay `0`, Stage 2 delay `20`, Stage 3 delay `60`).
  - **Arrival-Rate Pacing:** Emits `<ConstantThroughputTimer>` (`calcMode=2`) when `modelType === 'arrival_rate'` or target RPS is configured.
  - **Stop-Condition Enforcement:** Emits Groovy `<JSR223Assertion>` (`Stop Conditions Enforcer`) tracking error-rate and latency thresholds and invoking `SampleResult.setStopTest(true)` on breach.
  - **Cross-Thread `shared_setup_token`:** Emits `<SetupThreadGroup>` with Groovy `JSR223PostProcessor` publishing `props.put('ape_shared_token', tok)` and `props.put('ape_shared_csrf', csrf)`, and reads `${__P(ape_shared_token,)}` / `${__P(ape_shared_csrf,)}` in worker `<HeaderManager>` (protecting cross-thread header expressions from being overwritten by thread-local correlation rules).
  - **Static `api_key` & `basic` Auth:** Injects headers directly via `<HeaderManager>` using `System.getenv(...)` / `java.util.Base64.encoder.encodeToString(...)` with zero hardcoded secrets and zero bogus POST login samplers (`<SetupThreadGroup>` / `Per-VU Auth Login` omitted).
  - **Bounded 401 Refresh Replay:** Emits conditional `Replay After Auth Refresh` `<IfController>` + replay sampler + fail-closed `Stop Thread on Auth Failure` `<TestAction>`.

### Real Local Apache JMeter 5.6.3 Execution Evidence

- **Test File:** `tests/integration/p12-local-jmeter-execution.test.ts`
- **Host Binary:** `Apache JMeter 5.6.3` (`C:\Users\SandeepDwivedi(techc\AppData\Local\Programs\JMeter\bin\jmeter.bat`)
- **Isolated Execution:** Ran inside isolated `mkdtemp` workspace AND isolated `process.chdir(isolatedCwd)` against a live local synthetic HTTP server:
  - Generated and validated multi-stage `.jmx` from canonical `JourneyIR` + `CorrelationPlan` + `WorkloadModel`.
  - Executed via `ExecutionOrchestrator.submitRun({ adapter: new LocalJMeterExecutionAdapter(), ... })` with `status === 'completed'`, `isDeterministicTestAdapter === false`, non-empty `engineVersion` (`Apache JMeter 5.6.3`), non-zero HTTP requests observed by both the live server and parsed JTL `resultSummary.totalRequests`.
  - Verified `jmeter.log` exists inside `artifacts/live-jmx-app/runs/<runId>/jmeter.log` and **does NOT exist** in `isolatedCwd` (and repository root `jmeter.log` mtime/size remained completely unchanged).
  - Generated `ConsolidatedPerformanceReport` and independently recomputed SHA-256 checksums for every file listed in `report.artifactChecksums` — 100% match.
  - Verified full end-to-end `/ape --execution-mode local --engine jmeter --duration 3s --vus 2 --max-vus 5` -> pause -> `/resume --approve --approved-by p12-operator` -> real local Apache JMeter 5.6.3 -> analysis -> consolidated report completes cleanly (`status === 'completed'`, `executionCategory === 'real_local_engine'`, `isDeterministicTestAdapter === false`, live `engineVersion`, recomputable SHA-256 checksums, zero CWD `jmeter.log`).

---

## 4. `P11-F16` — Report Provenance, Checksums, Baseline Regression & Truthful Validation

### Root Cause in P11

Consolidated reports lacked engine version, host environment metadata, and full artifact SHA-256 manifests; `live-report-generation-agent` hardcoded `scriptValidationPassed: true` without reading `.validation.json`, and did not wire saved baseline `RegressionComparisonReport` records.

### Implemented Changes

- **`packages/shared/src/execution-contracts.ts` & `runtime-contracts.ts`:**
  - Added optional `engineVersion` to `ExecutionRunRecordSchema`.
  - Added `hostEnvironment` (`platform`, `release`, `arch`, `nodeVersion`, `cpuCount`, `totalMemoryMb`, `hostname`), `artifactChecksums` (`name`, `kind`, `filePath`, `sha256`, `bytes`), and `regressionSummary` to `ConsolidatedPerformanceReportSchema`.
- **`packages/integrations/src/consolidated-reporting.ts`:**
  - Populated `hostEnvironment`, `engineVersion`, `executionCategory` (`synthetic_deterministic` vs `real_local_engine`), `artifactChecksums` (propagated from `ExecutionRunRecord.artifactManifest`), `regressionSummary`, and truthful `validationStatus` (`passed` | `failed` | `unknown`).
- **`packages/runtime/src/live-agent-bindings.ts`:**
  - Updated `live-report-generation-agent` to resolve `generatedScript.filePath` against `workspaceRoot` and read `${absScriptPath}.validation.json` (never hardcoding `true`; passing `undefined` / `'unknown'` if missing, `false` if invalid), honor explicit `runId`, and load saved baseline `RegressionComparisonReport` records from memory when present.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F16` test): Verifies `engineVersion`, `hostEnvironment`, recomputable SHA-256 `artifactChecksums`, `isDeterministicTestAdapter: false`, and `scriptValidationPassed: false` propagation into both JSON and Markdown reports.
- `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F16` E2E test): Runs `/ape`, mutates the generated `.validation.json` to `valid: false`, invokes `/report`, and asserts the persisted report records `validationPassed: false` (`validationStatus: 'failed'`), `hostEnvironment`, and non-empty `artifactChecksums`.
- `tests/integration/p12-local-jmeter-execution.test.ts`: Recomputes SHA-256 digests directly from disk for every entry in `report.artifactChecksums` after a live Apache JMeter 5.6.3 run.
