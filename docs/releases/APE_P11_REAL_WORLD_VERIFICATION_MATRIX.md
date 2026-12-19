# APE P11 — Real-World Verification Matrix

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Environment:** Windows `win32 10.0.26200`, Node.js `v25.2.1`, pnpm `11.18.0`, Apache JMeter `5.6.3`, ego-browser `0.6.5.32`, k6 `NOT INSTALLED`, Playwright npm pkg `NOT INSTALLED`

---

## 1. Classification Definitions

- **VERIFIED:** Directly confirmed by implementation and successful execution.
- **PARTIALLY VERIFIED:** Implementation exists and partially succeeds, but an important path, integration, or safety invariant remains defective or unverified.
- **SIMULATED:** Verified only through a fixture, mock, stub, or synthetic environment.
- **BLOCKED:** Required credentials, binaries, provider access, or external target authorization are unavailable.
- **FAILED:** Reproducible implementation or execution failure.
- **NOT IMPLEMENTED:** No supporting live implementation exists.

---

## 2. Mandatory Real-World Readiness Matrix (Section 5)

| Dimension | Synthetic Verification | Local Live Verification | External Integration | Key Evidence & Blocking Notes |
|---|---|---|---|---|
| **Runtime** | **VERIFIED** | **PARTIALLY VERIFIED** | N/A | `createApeRuntime()` & 8-package acyclic graph verified; downgraded locally due to dual registry / broken `ape orchestrate resume` handoff (`P11-F03`), `/ape` locked to deterministic execution (`P11-F04`), unregistered `/resume` (`P11-F12`), and piped `ape interactive` hang (`P11-F15`). |
| **Application discovery** | **VERIFIED** | **PARTIALLY VERIFIED** | **BLOCKED** | `LiveHttpExplorer` + OpenAPI JSON/HAR/Source scanners verified against local `127.0.0.1` servers. Downgraded due to allowlist/SSRF bypass (`P11-F01`), unwired auth headers (`P11-F05`), no response size cap (`P11-F11`), and JSON-only OpenAPI (`P11-F19`). External target unauthorized. |
| **Browser exploration** | **VERIFIED** | **PARTIALLY VERIFIED** | **BLOCKED** | `EgoLiteBrowserAdapter` live-verified against local `127.0.0.1` (`2` pages, `4` network calls, `isDeterministicTestAdapter: false`), but lacks pre-request network interception & SSRF parity and is not exposed via `/explore` (`P11-F09`). `PlaywrightBrowserAdapter` is **BLOCKED** (`playwright` npm pkg missing, `P11-F22`). |
| **Authentication** | **VERIFIED** | **PARTIALLY VERIFIED** | **BLOCKED** | Form/JSON/Bearer/JWT/Cookie/HttpOnly/BFF/OAuth2 `client_credentials` + single-flight refresh + 401 limits verified against local `SyntheticTargetApp`. Downgraded due to un-gitignored plaintext vault (`P11-F02`), unimplemented OAuth2 PKCE/OIDC & static token gap (`P11-F10`), broken k6 Basic auth (`P11-F07`), and broken JMeter auth (`P11-F08`). No external IdP authorized. |
| **API verification** | **VERIFIED** | **PARTIALLY VERIFIED** | **BLOCKED** | Safe read-only, list-to-detail chaining, and fail-closed approval gates verified against local HTTP target. Downgraded due to allowlist bypass (`P11-F01`), unwired auth headers (`P11-F05`), missing response size cap & prod guard, and Category 5 false-pass (`P11-F11`). External target unauthorized. |
| **Journey reconstruction** | **VERIFIED** | **VERIFIED** | **BLOCKED** | `JourneyIntelligenceEngine` reconstructs, deduplicates, scores, and validates canonical `JourneyIR` from both synthetic fixtures and live local `127.0.0.1` traces. External target unauthorized. |
| **Correlation** | **VERIFIED** | **VERIFIED** | **BLOCKED** | `CorrelationEngine` validates JSONPath/regex/cookie/header/CSRF/session correlations, dependency graphs, false positives, and incomplete-correlation rejection on local live traces. External target unauthorized. |
| **k6 execution** | **SIMULATED** | **BLOCKED** | N/A | Script compilation, NDJSON parsing, and `DeterministicLoadExecutionAdapter` verified synthetically; live `k6` binary is not installed on host (`P11-F22`), and `compileK6Script` has Basic auth + `APE_BASE_URL` env mismatch defects (`P11-F07`). |
| **JMeter execution** | **VERIFIED** | **PARTIALLY VERIFIED** | N/A | Live `Apache JMeter 5.6.3` executed against local `127.0.0.1` (`2` requests, `0%` errors, `p95=26ms`, JTL parsed). Downgraded due to flattened multi-stage profiles, missing arrival-rate/stop conditions, broken cross-thread `shared_setup_token` & `api_key`/`basic` compilation, and CWD `jmeter.log` pollution (`P11-F08`). |
| **Performance analysis** | **VERIFIED** | **PARTIALLY VERIFIED** | **NOT IMPLEMENTED** | `PerformanceIntelligenceEngine` accurately computes percentiles, throughput, error rate, saturation, anomalies, regressions, and forecasts. Downgraded locally because `live-performance-analysis-agent` picks the **oldest** run (`P11-F06`); external Datadog APM telemetry has no live HTTP transport and is unwired (`P11-F14`). |
| **RCA** | **VERIFIED** | **PARTIALLY VERIFIED** | **NOT IMPLEMENTED** | Strict separation of measured facts, statistical inferences, falsifiable hypotheses, and recommendations verified. Downgraded locally due to oldest-run selection (`P11-F06`) and absence of live host/APM resource telemetry (`P11-F14`). |
| **Reporting** | **VERIFIED** | **PARTIALLY VERIFIED** | N/A | `ConsolidatedReportBuilder` produces honest JSON/Markdown reports with secret redaction and deterministic-adapter warnings. Downgraded due to oldest-run selection (`P11-F06`), hardcoded `scriptValidationPassed: true`, omitted `regressionReport`, and missing engine version / host metadata / result artifact checksums (`P11-F16`). |
| **Recovery** | **VERIFIED** | **PARTIALLY VERIFIED** | N/A | `CheckpointManager`, `TaskStateManager`, `AdaptiveRecoveryService`, and `ExecutionOrchestrator` crash/interruption recovery and cancellation are verified in unit/integration tests. Downgraded locally because CLI `ape orchestrate resume` routes to deterministic stubs (`P11-F03`) and `ape exec "/resume"` fails (`P11-F12`). |
| **Cursor parity** | **VERIFIED** | **PARTIALLY VERIFIED** | N/A | Cursor slash commands and `.cursor/agents/ape-performance-engineer.md` delegate cleanly to `@ape/cli` with no second orchestrator; APE operates standalone without Cursor. Downgraded due to `--format json` vs `--json` mismatch in `.cursor/commands/ape.md:11` and missing `/resume` in `ape exec` (`P11-F12`). |

---

## 3. Readiness Rollup Summary

| Verification Tier | VERIFIED | PARTIALLY VERIFIED | SIMULATED | BLOCKED | NOT IMPLEMENTED | N/A |
|---|---|---|---|---|---|---|
| **Synthetic Verification** (14 dims) | 13 | 0 | 1 | 0 | 0 | 0 |
| **Local Live Verification** (14 dims) | 2 | 11 | 0 | 1 | 0 | 0 |
| **External Integration** (14 dims) | 0 | 0 | 0 | 6 | 2 | 6 |

**Key Conclusion:** Synthetic verification is nearly complete (13/14 `VERIFIED`), **but local live verification reveals 11 `PARTIALLY VERIFIED` and 1 `BLOCKED` (`k6`) dimensions**, and **zero external integrations are live-verified**. Synthetic test greenness must not be conflated with real-world operational readiness.
