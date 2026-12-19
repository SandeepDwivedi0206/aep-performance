# APE RQS-1 Phase 1 — Live Integration Qualification Report

**Date:** 2026-12-18  
**Sprint:** APE RQS-1 — Release Qualification Sprint  
**Phase:** Phase 1 — Live Integration Qualification  
**Authorized Local Test Target:** Ephemeral Node.js HTTP server on `http://127.0.0.1:<ephemeralPort>` (synthetic login/items/health endpoints, isolated inside `%TEMP%`; zero production or external targets touched)

---

## 1. Live Integration Qualification Matrix

Every external integration is classified strictly by direct empirical observation. `OFFLINE PASS` is never promoted to `LIVE PASS`.

| #   | Integration              | Host Availability                                                                         | Live Qualification Classification | Offline Adapter / Parser Behavior    | Blocking / Notable Findings                                                                                                                                                                                                                                                    |
| --- | ------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A   | **k6**                   | Binary not installed on host (`PATH` / standard Windows dirs)                             | **BLOCKED — ENVIRONMENT**         | Verified (`OFFLINE PASS`)            | Honest fail-closed (`INTEGRATION_UNAVAILABLE`); NDJSON parser, timeout, cancel, SHA-256 verified via deterministic adapter                                                                                                                                                     |
| B   | **Apache JMeter**        | **Installed:** Apache JMeter `5.6.3` (`.../JMeter/bin/jmeter.bat`)                        | **FAIL**                          | Verified (`OFFLINE PASS`)            | **JMX-01 (Release Blocker):** Compiled `.jmx` omits `ThreadGroup.main_controller` (`LoopController`), throwing `NoSuchElementException` and sending 0 requests under real JMeter 5.6.3. **JMX-02 (High):** `LocalJMeterExecutionAdapter` fails with `ENOENT` on Windows `.bat` |
| C   | **BlazeMeter**           | No credentials (`BLAZEMETER_API_KEY_ID`/`SECRET` & `.secrets.local.json` absent)          | **BLOCKED — CREDENTIALS**         | Verified (`OFFLINE PASS`)            | Honest fail-closed (`INTEGRATION_UNAVAILABLE`); deterministic transport passed upload/start/poll/retry/failure & 0 leaked secrets                                                                                                                                              |
| D   | **Datadog**              | No credentials (`DD_API_KEY`/`DD_APP_KEY` & `.secrets.local.json` absent)                 | **BLOCKED — CREDENTIALS**         | Verified (`OFFLINE PASS`)            | Honest fail-closed (`INTEGRATION_UNAVAILABLE`); deterministic transport passed retry, epoch range, normalization, empty data & 0 leaks                                                                                                                                         |
| E   | **ego(lite)**            | **Installed:** `ego-browser.exe` `0.6.5.32` (Chromium `158.0.8127.89`, Node `v26.13.0`)   | **FAIL**                          | Verified (`OFFLINE PASS`)            | **EGO-01 (Release Blocker / Live Integration Defect):** Adapter calls `ego-browser explore --url ...` which exits code `2` (`Unknown command: explore`). Real CLI uses `ego-browser nodejs -e <script>`                                                                        |
| F   | **Playwright**           | Browser cache exists (`%LOCALAPPDATA%\ms-playwright`), `playwright` npm pkg not installed | **BLOCKED — ENVIRONMENT**         | Verified (`OFFLINE PASS`)            | Honest fail-closed (`INTEGRATION_UNAVAILABLE`); adapter lacks screenshot/trace capture wiring (minor operational gap)                                                                                                                                                          |
| G   | **Runtime LLM Provider** | No runtime LLM adapter implemented in codebase; no API keys configured                    | **BLOCKED — ENVIRONMENT**         | Governance Verified (`OFFLINE PASS`) | Only `DeterministicPlannerAdapter` + `AdapterPluginRegistry` exist; PolicyEngine & completion governance remain authoritative                                                                                                                                                  |

---

## 2. Detailed Verification Results by Integration

### A. k6 — `BLOCKED — ENVIRONMENT`

- **Binary Discovery & Version Detection:** `where k6` / `Get-Command k6` and checks across `Program Files`, `LocalAppData`, `scoop`, and `chocolatey` confirmed `k6` is not installed. Invoking `LocalK6ExecutionAdapter('k6')` via `ExecutionOrchestrator.submitRun(...)` failed honestly with `status: "failed"` and exact message:
  `Local load engine binary "k6" was not found in PATH. Install "k6" or use --mode deterministic for offline verification.`
- **Offline Verification (Separate from Live Status):**
  - `compileK6Script` produced a valid 1,991-byte script (`SHA-256: 27913b5f2e9af6f8c056c4fd7e6a27e23123adc225a4c08538a3877669e68372`).
  - `DeterministicLoadExecutionAdapter({ engine: 'k6' })` generated real k6 NDJSON output parsed by `parseK6JsonResults`: `40` requests, `0%` errors, `p50=114ms`, `p95=181ms`, `p99=238ms`, `4.103 rps`, `slaEvaluation.passed=true`.
  - Timeout enforcement (`timeoutMs: 80` vs `simulatedDelayMs: 600`) transitioned cleanly to `status: "timed_out"`.
  - Artifact SHA-256 manifest verification (`verifyRunArtifactIntegrity`) checked `3/3` files (`script`, `raw_results`, `result_summary`) with `0` mismatches.
- **Unverified Due to Missing Binary:** Live `k6` binary execution, real `k6` exit codes (e.g., threshold exit code `99`), and OS-level `SIGTERM` cancellation of a live `k6` process.

---

### B. Apache JMeter — `FAIL`

Apache JMeter **`5.6.3`** is installed locally (`C:\Users\SandeepDwivedi(techc\AppData\Local\Programs\JMeter\bin\jmeter.bat`; `jmeter -v` exited `0`). Full live testing was executed against an authorized local HTTP server (`http://127.0.0.1:<ephemeralPort>`).

#### Observed Live Defects

1. **Defect `JMX-01` (Critical — Generated `.jmx` Fails Under Real Apache JMeter 5.6.3):**
   - Compiled an authenticated 2-step journey (`POST /api/v1/login` → extract `access_token` → `GET /api/v1/items` with `Authorization: Bearer ${access_token}`) via APE's `compileJMeterScript`.
   - Executed unmodified `ape-generated.jmx` live with real Apache JMeter 5.6.3 (`jmeter -n -t ape-generated.jmx -l live-results.jtl -j jmeter.log`).
   - **Observed Result:** JMeter exited with code `0`, wrote a header-only JTL (`0` samples), and sent **`0` HTTP requests** to the local server.
   - **Exact Exception in `jmeter.log`:**
     ```text
     ERROR o.a.j.t.JMeterThread: Test failed!
     java.util.NoSuchElementException: Property ThreadGroup.main_controller is unset for element org.apache.jmeter.threads.ThreadGroup@46e8ccf2
       at org.apache.jmeter.testelement.TestElement.get(TestElement.kt:452) ~[ApacheJMeter_core.jar:5.6.3]
       at org.apache.jmeter.threads.AbstractThreadGroup.getSamplerController(AbstractThreadGroup.java:118) ~[ApacheJMeter_core.jar:5.6.3]
     ```
   - **Root Cause:** `compileJMeterScript` (`packages/integrations/src/script-generation.ts`) emits `<ThreadGroup>` without the required `<elementProp name="ThreadGroup.main_controller" elementType="LoopController" ...>` child element.
   - **Independent Control Experiment (on Temporary Copy Only — Repo Source Untouched):** Adding `<elementProp name="ThreadGroup.main_controller" elementType="LoopController">` to a temporary copy of the JMX resulted in:
     - JMeter exit code `0`, **`6` live HTTP requests** executed against `127.0.0.1` (`4` `POST /api/v1/login`, `2` `GET /api/v1/items`).
     - **`2/2` (`100%`)** of `GET /api/v1/items` requests carried the live dynamically extracted `Authorization: Bearer tok-rqs1-live-777` header from APE's generated `JSONPostProcessor`.
     - APE's `parseJMeterJtl` parsed the real JMeter 5.6.3 CSV JTL accurately: `totalRequests=6`, `failedRequests=0`, `errorRatePct=0`, `avgMs=6.83`, `p50Ms=2`, `p95Ms=28`, `throughputRps=2.426`, `slaEvaluation.passed=true`.

2. **Defect `JMX-02` (High — Windows `.bat` Subprocess Launch Failure in `LocalJMeterExecutionAdapter`):**
   - Invoking `LocalJMeterExecutionAdapter('jmeter')` via `ExecutionOrchestrator.submitRun(...)` on Windows (`win32`) failed with `status: "failed"` and error:
     `Local load engine binary "jmeter" was not found in PATH...`
   - **Root Cause:** `runLocalEngineProcess` (`packages/integrations/src/execution-engine.ts:311`) calls `spawn('jmeter', args, { stdio: ['ignore', 'pipe', 'pipe'] })` without `shell: true` or Windows `.bat`/`.cmd` resolution (`jmeter.bat`). On Node.js on Windows, `spawn` cannot launch `.bat` scripts without a shell or `cmd.exe` wrapper.

- **Offline / Parser Checks Passed:** CSV JTL parsing (verified on real JMeter 5.6.3 output in control experiment), XML JTL parsing (verified in `p6-execution-orchestration.test.ts`), cancellation (`cancelled`), timeout (`timed_out`), and SHA-256 integrity manifests.
- **Final Classification:** **`FAIL`** due to `JMX-01` and `JMX-02`.

---

### C. BlazeMeter — `BLOCKED — CREDENTIALS`

- **Live Credential Check:** `BLAZEMETER_API_KEY_ID`, `BLAZEMETER_API_KEY_SECRET`, and `.ape/.secrets.local.json` are absent. No cloud test was initiated.
- **Fail-Closed Check:** Submitting a run with `BlazeMeterCloudAdapter` and empty credentials failed honestly with `status: "failed"` and message:
  `BlazeMeter credentials (BLAZEMETER_API_KEY_ID, BLAZEMETER_API_KEY_SECRET) are not configured in local environment/vault.`
- **Offline Verification (Deterministic Transport):**
  - Resolved synthetic credentials strictly via `LocalSecretProvider` (`revealForTransportOnly()`).
  - Verified upload retry recovery after transient `503` (`uploadAttempts=2`), `startTest` (`masterId=bm-master-1`), polling (`RUNNING -> ENDED`, `pollCount=2`), JTL retrieval (`totalRequests=1`), and remote `FAILED` termination handling (`BlazeMeter execution bm-master-2 terminated with status FAILED`).
  - Verified **zero secret leakage** in persisted run records on disk (`detectUnredactedSecrets(bmDiskRaw, [fakeBmId, fakeBmSec]) === []`).
  - Note: Live HTTP transport is not implemented inside `BlazeMeterCloudAdapter` by default (requires an explicit `BlazeMeterTransport` injection).

---

### D. Datadog — `BLOCKED — CREDENTIALS`

- **Live Credential Check:** `DD_API_KEY`, `DD_APP_KEY`, `DATADOG_API_KEY`, `DATADOG_APP_KEY`, and `.ape/.secrets.local.json` are absent.
- **Fail-Closed Check:** Calling `DatadogMonitoringAdapter.queryMetrics(...)` without a configured live transport threw `ApeError(INTEGRATION_UNAVAILABLE)` (`Datadog live monitoring transport is disabled in offline local-only mode...`).
- **Offline Verification (Deterministic Transport):**
  - Resolved synthetic credentials via `LocalSecretProvider`.
  - Verified ISO-8601 → epoch second time-range conversion (`1797595200..1797595500`).
  - Verified retry after HTTP 429 (`attempts=2`), Zod schema enforcement on returned `MonitoringMetricSample` objects, resource metric normalization (`avgCpuPct=62.5`, `peakMemoryPct=71.2`, `avgDbLatencyMs=28.4`, `maxQueueDepth=4`), empty/missing data handling (`sampleCount=0`), and zero secret leakage (`secretsInSummary=[]`).
  - Note: Live HTTP `fetch` transport for Datadog API is not bundled by default (requires an explicit `DatadogTransport` injection).

---

### E. ego(lite) — `FAIL`

`ego-browser.exe` **`0.6.5.32`** (Chromium `158.0.8127.89`, Node `v26.13.0`) is installed on `PATH` at `C:\Users\SandeepDwivedi(techc\.local\share\ego\active_version_dir\ego-browser.exe`.

- **Binary Discovery & Version Detection:** `EgoLiteBrowserAdapter.isAvailable()` returned **`true`** (`ego-browser --version` exited `0`).
- **Unauthorized Target / SSRF Pre-Check:** Invoking `EgoLiteBrowserAdapter.explore(...)` against `http://169.254.169.254/latest/meta-data` (even with `169.254.169.254` in `allowedDomains`) was **blocked pre-spawn** by `PolicyEngine` with `PolicyViolationError`: `SSRF protection blocked cloud metadata endpoint "169.254.169.254"`.
- **Observed Live Defect (`EGO-01` — CLI Contract Mismatch):**
  - Invoking `EgoLiteBrowserAdapter.explore(...)` against the authorized local test server (`http://127.0.0.1:61862`) executed:
    `ego-browser explore --url http://127.0.0.1:61862 --max-pages 3 --max-interactions 5 --json --read-only`
  - **Observed Result:** Failed immediately with exit code **`2`** and stderr **`Unknown command: explore`**.
  - **Root Cause:** `ego-browser --help` confirms the real CLI supports `ego-browser nodejs -e <script>` / `ego-browser nodejs < script.js` (plus `import`, `skill`, `upgrade`), NOT an `explore` subcommand.
- **Final Classification:** **`FAIL`** due to `EGO-01`.

---

### F. Playwright — `BLOCKED — ENVIRONMENT`

- **Environment Check:** `%LOCALAPPDATA%\ms-playwright` contains pre-downloaded browser binaries (`chromium-1254`, `firefox-1555`, `webkit-2370`, etc.), but the `playwright` npm package is not installed in workspace `node_modules` or global Node resolution.
- **Live Adapter Probe:** `PlaywrightBrowserAdapter.explore(...)` executed dynamic `import('playwright')` and failed honestly with `ApeError(INTEGRATION_UNAVAILABLE)`:
  `Playwright package is not installed in this local environment. Install playwright for live browser exploration or use --engine deterministic for offline verification.`
- **Static Code Audit of `PlaywrightBrowserAdapter` (`packages/integrations/src/browser-exploration.ts:598-835`):**
  - Implements headless Chromium launch, `browser.newContext()` isolation, `page.route('**/*')` SSRF/allowlist/read-only interception, `page.on('response')` capture with URL/header redaction, `maxPages` cap (`<=25`), and `finally { await browser.close(); }` cleanup.
  - **Observed Gap (Operational Follow-Up):** Does not currently capture screenshot or Playwright `.zip` trace artifacts (no `page.screenshot` / `context.tracing` calls), and `durationMs` is recorded as `0` on `response` listener entries.

---

### G. Runtime LLM Provider — `BLOCKED — ENVIRONMENT`

- **Implementation Audit:**
  - `AdapterPluginRegistry` registers only `deterministic-dev-planner` (`isDeterministicTestAdapter: true`, `requiresNetwork: false`) under `kind: 'llm_provider'`.
  - No live LLM SDK or HTTP provider adapter (OpenAI, Anthropic, Azure OpenAI, Gemini, etc.) is implemented in the codebase, and no LLM API keys are set in the environment.
  - `PlannerAdapter` and `AgentExecutor` remain strictly vendor-neutral with zero IDE assistant coupling.
- **Governance & Malformed Output Verification:**
  - **Completion Bypass Blocked:** A rogue custom `PlannerAdapter` whose `evaluateCompletion()` claimed `status: 'completed', isObjectiveSatisfied: true` with `0` tasks and `0` evidence under `minEvidenceCount: 2, minCompletedTasks: 1` was prevented from settling as `completed` by `MasterSupervisor`'s authoritative completion governance.
  - **Malformed Output Handling:** A custom `PlannerAdapter` returning `{ broken: true }` failed to execute and threw immediately (cannot corrupt state). However, it threw a raw `TypeError: Cannot read properties of undefined (reading 'map')` rather than a structured `ValidationError` via `OrchestrationPlanSchema.parse()` — logged as a minor hardening follow-up (`LLM-01`).
  - **Deterministic Policy Authority:** Verified across P1–P9 that `PolicyEngine` approval gates (`execute_load_test`, `mutate_data`, adaptive load increases) and SSRF guards execute independently of planner/agent outputs.

---

## 3. Phase 1 Summary & Impact on Release Qualification

Live testing against real locally installed binaries (`JMeter 5.6.3` and `ego-browser 0.6.5.32`) uncovered **three genuine integration defects** that offline mocks did not expose:

1. **`JMX-01` (Release Blocker for Live JMeter):** `compileJMeterScript` omits `ThreadGroup.main_controller` (`LoopController`), causing real Apache JMeter 5.6.3 to execute 0 requests.
2. **`JMX-02` (High — Windows Local JMeter):** `LocalJMeterExecutionAdapter` cannot launch `jmeter.bat` on Windows without shell/`.bat` handling.
3. **`EGO-01` (Release Blocker for Live ego(lite)):** `EgoLiteBrowserAdapter` invokes non-existent `ego-browser explore` subcommand instead of `ego-browser nodejs`.

All unavailable integrations (`k6`, `BlazeMeter`, `Datadog`, `Playwright`, `Runtime LLM Provider`) failed closed honestly without fabricating live success. Proceeding to **Phase 2 — Existing Memory Checksum Investigation**.
