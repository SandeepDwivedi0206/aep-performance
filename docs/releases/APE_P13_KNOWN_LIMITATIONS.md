# APE Phase P13 — Known Limitations & Host Prerequisites

**Phase:** P13 — Intelligent Record & Play  
**Status:** `IMPLEMENTATION COMPLETE — WITH DOCUMENTED LIMITATIONS`  
**Date:** 2026-12-18

---

## 1. Host-Environment Prerequisites (Non-Code Limitations)

| ID | Limitation | Current Behavior | Resolution / Operator Action |
|---|---|---|---|
| **P13-LIM-01** | **`k6` binary is not installed on the verification host** | k6 script compilation parity (`compileP13K6Script`), determinism, correlation extraction, checks, and `__ENV` secret referencing are 100% implemented and verified. Invoking live `k6` execution via `LocalK6ExecutionAdapter` fails closed cleanly with clear prerequisite diagnostics (zero fabricated pass). | Install `k6` on `PATH` (or configure `APE_K6_PATH`) to execute compiled k6 scripts locally. |
| **P13-LIM-02** | **`playwright` npm package is not installed in workspace dependencies** | `ego(lite)` (`ego-browser` 0.6.5.32 / Chromium 158.0.8127.89) is the primary live browser recording engine and is verified end-to-end. Selecting `engine: 'playwright'` fails closed with an actionable `PLAYWRIGHT_UNAVAILABLE` error instead of fabricating browser runs. | Install `playwright` and Chromium binaries (`pnpm add -D playwright && npx playwright install chromium`) if Playwright-driven recording is specifically required alongside `ego(lite)`. |
| **P13-LIM-03** | **`ego(lite)` default CDP cookie-read privacy guard** | By default, `ego(lite)` restricts `Network.getCookies` via CDP (`Reading cookies is not allowed. To allow it, enable ego://flags/#allow-ego-node-cdp-cookie-reads`). APE explicitly records this in `capture-diagnostics.json` warnings so completeness is reported honestly. `HttpOnly` cookies (such as `APE_SESSION`) are still handled automatically per-VU by Apache JMeter's `<CookieManager>` during one-user replay and load execution. | Enable `ego://flags/#allow-ego-node-cdp-cookie-reads` in `ego(lite)` only if explicit raw cookie-jar inspection during recording is needed. |

---

## 2. Explicit Unsupported Protocol & Capture Boundaries (By Design)

Per P13.1 Requirement 15, APE explicitly detects and reports unsupported capture cases in `capture-diagnostics.json` rather than silently producing broken load scripts:

- **WebSockets (`Network.webSocketCreated`)**: Detected and recorded in `unsupportedCases` (`category: 'websocket'`); full bidirectional WebSocket frame replay is out of scope for HTTP JMX/k6 compilation.
- **Server-Sent Events (`text/event-stream`)**: Detected and recorded in `unsupportedCases` (`category: 'sse'`).
- **Binary payloads (`application/octet-stream`, images, PDFs, media)**: Excluded from text body capture and logged in `unsupportedCases` (`category: 'binary_body'`).
- **Oversized request/response bodies**: Truncated cleanly to `CapturePolicy.maxRequestBodyBytes` / `maxResponseBodyBytes` with `bodyTruncated: true`, `originalBodyBytes`, and `unsupportedCases` entry (`category: 'oversized_body'`).
- **Cross-origin third-party requests outside `allowedDomains`**: Excluded by policy and logged in `unsupportedCases` (`category: 'cross_origin'`).
- **Uncertain / low-confidence high-impact correlations**: Never auto-accepted; flagged with `approvalState: 'pending_approval'` and block compilation until explicitly reviewed and approved by the operator.
