# APE P11 — Operational Readiness Audit

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Host Environment:** Windows `win32 10.0.26200` (PowerShell), Node.js `v25.2.1`, pnpm `11.18.0`  
**Audit Mode:** Read-only, zero mutation to repo or `.ape/`

---

## 1. Quality Gate Verification Results (Section 4)

All quality gates were executed against the repository baseline without modifying code, lockfiles, or `.ape/` (Vitest suites create isolated temporary workspaces via `mkdtemp(join(tmpdir(), ...))`).

| Quality Gate | Exact Command | Exit Code | Result Summary |
|---|---|---|---|
| Build | `pnpm run build` | `0` | Clean TypeScript ESM + declaration emit across all 8 workspace packages |
| Typecheck | `pnpm run typecheck` | `0` | `pnpm -r run typecheck && tsc -p tsconfig.tests.json --noEmit` — zero errors |
| Lint | `pnpm run lint` | `0` | `eslint .` — zero errors, zero warnings |
| Format Check | `pnpm run format:check` | `0` | `prettier --check .` — zero formatting drift |
| Full Test Suite (Parallel) | `pnpm run test` | `1` | **FAILED:** 28/29 files passed (165/166 tests passed) in `97.09s`; 1 failure in `tests/integration/p1-cli.test.ts` (timed out at `15000ms` default `testTimeout` under parallel CPU contention, followed by Windows `ENOTEMPTY` `rmdir` cleanup error) (`P11-F15`) |
| Isolated Re-Run of Failing File | `npx vitest run tests/integration/p1-cli.test.ts` | `0` | 1/1 file passed (2/2 tests passed in `8.51s`; test 1 took `7.48s`), confirming timeout fragility under full-suite parallel execution |

---

## 2. External Integration & Tooling Inventory (P11.9)

All environment variables were checked for **presence only**; no secret values were read or logged. No external paid services or unauthorized production endpoints were contacted.

| Integration / Dependency | Adapter Implemented? | Config / Binary Available? | Credentials Available? | Connectivity Verified? | Functional Call Verified? | Error / Timeout Behavior Verified? | Operational Readiness |
|---|---|---|---|---|---|---|---|
| **Node.js Runtime** | Native | **Yes** (`v25.2.1` at `C:\Program Files\Volta\node.exe`) | N/A | N/A | **VERIFIED** | N/A | **VERIFIED** |
| **pnpm** | Native | **Yes** (`11.18.0` at `C:\Program Files\Volta\pnpm.exe`) | N/A | N/A | **VERIFIED** | N/A | **VERIFIED** |
| **Playwright Browsers** | **Yes** (`PlaywrightBrowserAdapter`, `packages/integrations/src/browser-exploration.ts:1165`) | **Partial** — cached browser binaries exist (`%LOCALAPPDATA%\ms-playwright`, `PLAYWRIGHT_BROWSERS_PATH` set), **but `playwright` / `playwright-core` npm packages are NOT installed** in `node_modules/` | N/A | N/A | **BLOCKED** (dynamic `import('playwright')` throws `INTEGRATION_UNAVAILABLE`) | **VERIFIED** (fails closed cleanly) | **BLOCKED** (`P11-F22`) |
| **ego(lite) (`ego-browser`)** | **Yes** (`EgoLiteBrowserAdapter`, `browser-exploration.ts:615`) | **Yes** (`ego-browser 0.6.5.32`, Chromium `158.0.8127.89`) | N/A | Local `127.0.0.1` **VERIFIED** | **VERIFIED** (isolated temp-dir live crawl captured 2 pages, 4 network calls, `isDeterministicTestAdapter: false`) | **PARTIALLY VERIFIED** (timeout handled, but lacks pre-request network interception & SSRF parity, `P11-F09`) | **PARTIALLY VERIFIED** |
| **k6** | **Yes** (`LocalK6ExecutionAdapter`, `execution-engine.ts:529`) | **No** (`k6` binary not found on PATH or standard Windows install paths; `APE_K6_BIN` unset) | N/A | N/A | **BLOCKED** (unit tests cover NDJSON parsing & script compilation only; live k6 execution blocked) | **VERIFIED** (timeout/cancel via `AbortSignal` & `runLocalEngineProcess`) | **BLOCKED** (`P11-F22`, `P11-F07`) |
| **Apache JMeter** | **Yes** (`LocalJMeterExecutionAdapter`, `execution-engine.ts:565`) | **Yes** (`Apache JMeter 5.6.3` + Java JDK 21) | N/A | Local `127.0.0.1` **VERIFIED** | **VERIFIED** (isolated temp-dir live run executed 2 samples, `0%` errors, `p95=26ms`, parsed JTL) | **PARTIALLY VERIFIED** (omits `-j <runArtifactsDir>/jmeter.log` causing CWD `jmeter.log` pollution; compiler gaps in `P11-F08`) | **PARTIALLY VERIFIED** |
| **BlazeMeter API** | **Stub/Interface Only** (`BlazeMeterCloudAdapter`, `execution-engine.ts:630-784` — requires injected custom `transport`) | **No** (`BLAZEMETER_API_KEY` / `BLAZEMETER_API_SECRET` unset; no built-in HTTP transport) | **No** | **BLOCKED** | **SIMULATED** (mock transport in tests only) | **VERIFIED** (fails closed with `INTEGRATION_UNAVAILABLE`) | **NOT IMPLEMENTED (Live Transport) / BLOCKED** (`P11-F14`) |
| **Datadog API** | **Stub/Interface Only** (`DatadogMonitoringAdapter`, `performance-intelligence.ts:123-204` — requires injected custom `transport`) | **No** (`DATADOG_API_KEY` / `DATADOG_APP_KEY` / `DD_*` unset; no built-in HTTP transport) | **No** | **BLOCKED** | **SIMULATED** (mock transport in tests only; unwired from `live-performance-analysis-agent`) | **VERIFIED** (fails closed with `INTEGRATION_UNAVAILABLE`) | **NOT IMPLEMENTED (Live Transport) / BLOCKED** (`P11-F14`) |
| **Runtime LLM Provider** | **Interface Only** (`PlannerAdapter` in `@ape/orchestrator`; only `DeterministicPlannerAdapter` implemented) | **No** (`APE_LLM_*`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY` unset) | **No** | **BLOCKED** | **NOT IMPLEMENTED** | N/A | **NOT IMPLEMENTED** (`P11-F14`) |
| **External Auth Providers (OAuth/OIDC/IdP)** | **Partial** (`TokenLifecycleManager` supports `client_credentials` & `password`; `authorization_code_pkce` / `oidc` fall back to JSON password POST) | **No** external IdP configured | **No** | **BLOCKED** | **SIMULATED** (synthetic local HTTP server only) | **PARTIALLY VERIFIED** (missing fetch timeouts & `redirect: 'manual'`, `P11-F10`) | **BLOCKED / PARTIALLY VERIFIED** |

---

## 3. Workstream Capability Audit (P11.2, P11.5–P11.8, P11.10)

### 3.1 Real Application Discovery (P11.2)
- **Live HTTP exploration (`LiveHttpExplorer`, `packages/integrations/src/live-http-explorer.ts`):** **PARTIALLY VERIFIED.** Executes real HTTP `GET`/`HEAD` requests, discovers HTML links, forms, login pages, and JS `fetch`/XHR patterns, captures network calls, enforces read-only navigation, deduplicates endpoints, and preserves provenance. **Gaps:** bypasses `PolicyEngine.allowedDomains` by injecting `baseUrl`'s hostname (`P11-F01`), lacks streaming response byte-size caps (`P11-F11`), lacks auth header injection when invoked via `live-discovery-agent` (`P11-F05`), and tags trace `engine: 'deterministic-local'` (`P11-F19`).
- **Browser exploration (`PlaywrightBrowserAdapter`, `EgoLiteBrowserAdapter`):**
  - `EgoLiteBrowserAdapter`: **PARTIALLY VERIFIED** — confirmed live against local `127.0.0.1` (`2` pages, `4` network calls), but lacks pre-request network interception and private-IP SSRF parity inside its inline script (`P11-F09`), and `/explore` does not expose browser engine flags (`P11-F09`).
  - `PlaywrightBrowserAdapter`: **BLOCKED** — implementation includes pre-request `page.route` interception, but `playwright` npm package is absent (`P11-F22`).
- **OpenAPI/Swagger, HAR, and Static Source Discovery:** **VERIFIED** on local fixtures (`OpenApiDiscoveryAdapter`, `HarDiscoveryAdapter`, `SourceIntelligenceScanner`), with deduplication and provenance via `ApplicationDiscoveryService`. **Gap:** OpenAPI parser handles JSON only, not YAML (`P11-F19`).

### 3.2 Journey Intelligence & Correlation (P11.5)
- **Journey Reconstruction (`JourneyIntelligenceEngine`, `packages/integrations/src/journey-intelligence.ts`):** **VERIFIED** (synthetic + local live traces). Reconstructs multi-step canonical `JourneyIR` from discovery traces, deduplicates journeys, computes confidence scores, identifies business workflows, and rejects unredacted secrets on write.
- **Correlation Engine (`CorrelationEngine`, `packages/integrations/src/correlation-engine.ts`):** **VERIFIED** (synthetic + local live traces). Extracts dynamic values via JSONPath and regex, correlates cookies, headers, CSRF tokens, and session IDs, builds step dependency graphs, detects false-positive correlations, validates correlation completeness, and fails closed on incomplete required correlations.
- **Engine-Independent IR Enforcement:** **VERIFIED.** `ScriptGenerationEngine` (`packages/integrations/src/script-generation.ts`) compiles k6 and JMeter scripts exclusively from validated canonical `JourneyIR` + `CorrelationPlan` + `WorkloadProfile` — never directly from raw HAR.

### 3.3 Workload Engineering & Execution (P11.6)
- **Workload Profiles (`WorkloadModelingEngine`, `packages/integrations/src/workload-profiles.ts`):** **VERIFIED.** Supports Load, Stress, Spike, and Endurance profiles, multi-stage schedules, concurrency and arrival-rate models, ramp-up/ramp-down, automated stop conditions, and `PolicyEngine` VU/RPS/duration/approved-stress-ceiling checks.
- **k6 Script Generation & Execution (`script-generation.ts`, `LocalK6ExecutionAdapter`):** **PARTIALLY VERIFIED / BLOCKED (live binary).**
  - Code defects found (`P11-F07`): `compileK6Script` stores `basicCreds` (`:394`) but `buildVuAuthHeaders` (`:361-370`) never emits `Authorization: Basic ...`; `compileK6Script` reads `__ENV.APE_BASE_URL` (`:596`) while `live-load-execution-agent` injects `BASE_URL` and `APE_TARGET_URL` (`live-agent-bindings.ts:1951-1954`).
  - Live `k6` binary is absent on host (`P11-F22`).
- **JMeter Script Generation & Execution (`script-generation.ts`, `LocalJMeterExecutionAdapter`):** **PARTIALLY VERIFIED.**
  - Live `Apache JMeter 5.6.3` executed cleanly against local `127.0.0.1` (`2` requests, `0%` errors, `p95=26ms`, JTL parsed).
  - Code defects found (`P11-F08`): `compileJMeterScript` flattens Stress/Spike/Endurance multi-stage schedules into a single `<ThreadGroup>` (stages only in XML comment), omits `ConstantThroughputTimer` for `arrival_rate`, emits no automated stop conditions, extracts `shared_setup_token` into thread-local `${access_token}` rather than cross-thread `props`, does not retry failed samplers after 401 token refresh, emits POST login samplers for `api_key`/`basic` auth instead of headers, and `LocalJMeterExecutionAdapter` omits `-j <runArtifactsDir>/jmeter.log` (polluting CWD with `jmeter.log`).
- **Queueing, Checksums, Crash Recovery, Secret Injection:** **VERIFIED** in `ExecutionOrchestrator` (`execution-engine.ts`) — FIFO queue, SHA-256 `artifactManifest`, interrupted-run recovery, ephemeral env-only secret injection, and NDJSON/JTL parsing.

### 3.4 Performance Intelligence & RCA (P11.7)
- **Analytics Engine (`PerformanceIntelligenceEngine`, `packages/integrations/src/performance-intelligence.ts`):** **PARTIALLY VERIFIED.**
  - Accurately computes latency percentiles, throughput, error rate, saturation indicators, bottleneck classification, capacity estimation, anomaly detection, baseline comparison, regression detection, forecasting, falsifiable RCA hypotheses, recommendations, statistical confidence, and evidence provenance.
  - Strictly separates `measuredFacts`, `statisticalInferences`, `rcaHypotheses`, and `recommendations`.
  - **Operational defects:** `live-performance-analysis-agent` selects `completedRuns[0]` (**oldest** run because `ExecutionOrchestrator.listRuns()` sorts ascending by `createdAt`, `P11-F06`) and never fetches/passes `resourceSummary` from APM/Datadog (`P11-F14`).

### 3.5 Reporting & Auditability (P11.8)
- **Consolidated Reports (`ConsolidatedReportBuilder`, `packages/integrations/src/consolidated-reporting.ts`):** **PARTIALLY VERIFIED.**
  - Generates paired JSON + Markdown reports with application identity, workload profile, sanitized auth mode (zero secret exposure), journey coverage, API verification results, measured metrics, SLA evaluation, bottlenecks, RCA hypotheses, recommendations, explicit limitations, and deterministic-adapter honesty warnings (`consolidated-reporting.ts:360-364`).
  - **Gaps (`P11-F06`, `P11-F16`):** Selects oldest run (`runs[0]`); omits execution engine version, host environment metadata (OS/Node/CPU/git commit), raw result artifact checksums (`artifactManifest`), and `regressionReport`; `live-report-generation-agent` (`live-agent-bindings.ts:2414`) hardcodes `scriptValidationPassed: true` without reading `.validation.json`.

### 3.6 Interactive Operator Experience (P11.10)
Verified in an isolated `%TEMP%\ape-p11-*` workspace against an ephemeral `127.0.0.1` HTTP server (zero mutation to repo or `.ape/`):
- **Working commands confirmed:** `/help`, `/status`, `/app add`, `/app list`, `/app inspect`, `/credentials check`, `/explore`, `/auth-agent`, `/api-agent`, `/journey-agent`, `/ape` (pauses at approval gate), `/resume` (interactive shell only), `/cancel`, and natural-language status/routing.
- **Standalone execution without Cursor:** **VERIFIED** (`node apps/cli/dist/bin.js` runs completely independently).
- **Defects empirically reproduced during P11.10 audit:**
  1. `ape exec "/resume --approve --approved-by auditor" --json` exited with code `2` (`validation_error`) because `/resume` is missing from `AgentCommandRegistry` / `CommandRouter` (`P11-F12`).
  2. Piping an 18-command batch into `ape interactive --cwd <tempWs>` hung past the 90s timeout (`INTERACTIVE_EXIT=null`) after emitting 9,492 bytes of stdout (`P11-F15`).
  3. `ape exec "explore p11-demo" --json` returned `status: "blocked"` (`"Missing required context for /explore"`) because each `ape exec` creates a fresh session without auto-selecting the sole registered application and `NaturalLanguageIntentParser` does not parse bare `<appId>` tokens (`P11-F20`).
  4. `.cursor/commands/ape.md:11` instructs operators to run `ape exec "..." --format json`, whereas `apps/cli` accepts `--json` (`P11-F12`).
