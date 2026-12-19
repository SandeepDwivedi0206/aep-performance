# APE Phase P13 — Test & Verification Evidence

**Date:** 2026-12-18  
**Host Environment:** Windows 11 (`win32 10.0.26200`), Node `v25.2.1`, pnpm `11.18.0`, Apache JMeter `5.6.3`, `ego-browser` `0.6.5.32` (Chromium `158.0.8127.89`)

---

## 1. Mandatory Quality Gates

| Command | Result | Details |
|---|---|---|
| `pnpm run build` | **PASS** | 9/9 workspace packages (`@ape/shared`, `@ape/policy`, `@ape/memory`, `@ape/agents`, `@ape/integrations`, `@ape/orchestrator`, `@ape/runtime`, `@ape/cli`, `@ape/mcp`), 0 errors |
| `pnpm run typecheck` | **PASS** | 9/9 workspace packages + `tsconfig.tests.json --noEmit`, 0 errors |
| `pnpm run lint` | **PASS** | `eslint .` — 0 errors, 0 warnings |
| `npx prettier --check` (all P13 created/modified files) | **PASS** | 0 formatting issues |
| `pnpm run test` | **PASS** | **35/35 test files passed, 203/203 tests passed, 0 failed, 0 skipped** (131.50s) |

---

## 2. P13.12 Coverage Matrix (All 16 Categories Verified)

| # | P13.12 Category | Test File & Suite | Result |
|---|---|---|---|
| 1 | `ego(lite)` integration | `tests/integration/p13-e2e-record-to-load-report.test.ts` (real Chromium 158.0.8127.89 via `ego-browser`) | **PASS** |
| 2 | Browser recording | `tests/integration/p13-e2e-record-to-load-report.test.ts` (9 UI actions: navigate, fill, click) | **PASS** |
| 3 | Network capture (GET/POST/PUT/PATCH/DELETE, JSON, form, cookies, redirects) | `tests/unit/p13-intelligent-record-play.test.ts` | **PASS** |
| 4 | Capture completeness & unsupported case diagnostics | `tests/unit/p13-intelligent-record-play.test.ts` (binary, oversized, cross-origin, WebSocket/SSE diagnostics) | **PASS** |
| 5 | Secret redaction (zero raw passwords/tokens/cookies/auth headers on disk) | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 6 | Request/response size limits with truncation metadata | `tests/unit/p13-intelligent-record-play.test.ts` (`maxResponseBodyBytes` truncation) | **PASS** |
| 7 | Canonical Journey IR v2.0.0 & element traceability | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 8 | API classification (`auth`, `query`, `mutation`, `static`) | `tests/unit/p13-intelligent-record-play.test.ts` | **PASS** |
| 9 | Correlation discovery (CSRF, session, JWT, customerId, accountId, transactionId + low-confidence approval gating) | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 10 | Test-data allocation, collision prevention & zero secrets in CSV/JMX | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 11 | Intelligent JMeter compilation (valid XML, determinism, all required JMeter elements) | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 12 | k6 compilation parity + fail-closed without `k6` binary | `tests/unit/p13-intelligent-record-play.test.ts` | **PASS** |
| 13 | One-user replay & validation (real Apache JMeter 5.6.3) | `tests/integration/p13-e2e-record-to-load-report.test.ts` (7/7 steps passed) | **PASS** |
| 14 | Authentication & per-VU session isolation | `tests/integration/p13-e2e-record-to-load-report.test.ts` (>=7 distinct authenticated sessions & session-owned transactions across 3 VUs × 2 loops) | **PASS** |
| 15 | Approval & replay-gate enforcement | `tests/unit/p13-intelligent-record-play.test.ts` + `p13-e2e-record-to-load-report.test.ts` | **PASS** |
| 16 | 20-Step Recording-to-Load-Report E2E + Mandatory Negative Incomplete-Journey E2E | `tests/integration/p13-e2e-record-to-load-report.test.ts` | **PASS** |

---

## 3. Live 20-Step E2E Execution Metrics (Local Synthetic Customer Payment App)

- **Browser Engine:** `ego(lite)` (`ego-browser` 0.6.5.32 / Chromium 158.0.8127.89) driving 9 live UI actions against ephemeral `127.0.0.1` HTTP app.
- **Recording Artifacts Verified:** All 6 files created under isolated temp `artifacts/recordings/customer-payments/<rec-id>/` with verified SHA-256 `capture-manifest.json` and zero raw credential leakage.
- **Journey IR & Correlations:** 7 ordered HTTP steps grouped into 4 business transactions; 6 dynamic correlation rules automatically discovered and resolved (`csrf_token`, `jwt_access_token`, `session_id`, `customer_id`, `account_id`, `transaction_id`).
- **One-User Replay (Apache JMeter 5.6.3):** `passed=true`, `authenticationPassed=true`, `correlationValidationPassed=true`, `stepOrderingValid=true`, `assertionsPassed=true`, **7/7 steps passed (0 failures)**.
- **Load Gate Verification:** Pipeline paused cleanly with `status='paused_for_approval'`; unapproved `executeApprovedLoad()` threw approval-required error.
- **Approved Multi-VU Load Test (Apache JMeter 5.6.3):** `3 VUs × 2 loops × 7 steps = 42 HTTP requests`, **`0` failed requests (`0%` error rate)**, strict per-VU `HttpOnly` cookie + Bearer JWT + `x-session-id` + CSRF isolation verified server-side.
- **Consolidated Report:** Generated JSON + Markdown with >=7 SHA-256 artifact checksums and all 4 provenance sections (`Recorded Facts`, `AI-Generated Inferences`, `Deterministic Validation Results`, `Actual Execution Evidence`), zero raw password occurrences.
- **Mandatory Negative E2E (Incomplete Journey):** Recorded payment submission without upstream login or payment creation -> deterministic validation failed closed with `MISSING_AUTH_PREREQUISITE` & `MISSING_CORRELATION_PRODUCER` -> `status='blocked'` -> `jmeterCompile=undefined` -> load execution refused.

---

## 4. P12.7 Condition 2 (`P12.7-F01`) Regression Evidence

- Test: `tests/integration/p1-dynamic-orchestrator.test.ts` → `propagates upstream failure across a multi-hop diamond DAG without oscillating until timeout (P12.7-F01)`
- Result: **PASS** (9/9 tests in `p1-dynamic-orchestrator.test.ts`). Verified `Branch A1 Fail = failed`, `Branch A2 Blocked = blocked`, `Branch B2 OK = completed`, `Diamond Merge = blocked`, `orchestration.status = failed`, and finite event count (`< 40`, zero oscillation).

---

## 5. Preservation & Hygiene Verification

- **`.ape/` directory:** Preserved byte-for-byte (32 dirs, 174 files, 290,481 bytes; sorted `relPath:sha256` manifest digest `31E5E138C1DBF87D7D578EDF0519FA0BAF5BA83D4BFEBC603728340FE61F48BF`; newest file timestamp `2026-12-18 16:41:54`, prior to P13 start).
- **Protected historical reports (`APE_P11_*`, `APE_P12_*`):** All 20 files verified byte-for-byte untouched.
- **Zero `node:fs` in `packages/agents/`:** Verified via `tests/architecture/architecture-boundaries.test.ts` and static grep.
- **Repository Root Cleanliness:** Zero stray `jmeter.log` or temp directories; all live E2E tests ran in isolated `os.tmpdir()` workspaces and closed synthetic HTTP servers cleanly in `finally` hooks.
