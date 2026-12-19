# 5.6 Record and Replay

In traditional performance testing, recording a browser session and turning it into a working load script is famously painful: you have to hunt down hidden CSRF tokens, session cookies, and dynamic IDs by hand, parameterize test data, and debug broken replays. APE's **P13 Intelligent Record and Replay** pipeline automates this entire workflow with explicit human checkpoints wherever confidence is not high.

---

## 1. What Is This Feature?

**Record and Replay** captures a live user workflow against an authorized application, converts it into **Canonical Journey IR `v2.0.0`**, detects dynamic correlations, generates safe parameterized CSV test data, compiles deterministic JMeter (`.jmx`) and/or k6 (`.js`) scripts, and verifies the compiled script with a real **1-VU, 1-loop Apache JMeter replay** before any load test is allowed to run.

---

## 2. Why Do We Need It?

Think of Record and Replay like a dress rehearsal before opening night:

- **Catches dynamic tokens automatically:** Modern web apps break naive replay because cookies, CSRF tokens, and newly created record IDs change on every session. Correlation analysis detects and wires these values up before load testing.
- **Prevents secret leaks in test data:** CSV parameterization checks forbid secret columns (`password`, `secret`, `token`, `apikey`, `authorization`, `jwt`, `cookie`) and prevent Virtual User data collisions.
- **Proves the script works for 1 user before scaling to 100:** A 1-VU replay verifies authentication, variable extraction, and response assertions against the live target so you never waste a load run on a broken script.

---

## 3. How Does It Work?

The diagram below traces the complete 8-stage Record and Replay pipeline, including the correlation approval gate and the 1-VU replay verification gate.

```mermaid
flowchart TD
    Rec["1. Record Workflow\n(ego-lite, Playwright, or Controlled HTTP Recorder)\nartifacts/recordings/<appId>/<recordingId>/"]
    IR["2. Build Canonical Journey IR v2.0.0\n(Steps, Transactions, Assertions, Provenance)"]
    Corr["3. Analyze Dynamic Correlations\n(Cookies, CSRF, JSON IDs, Headers)"]
    CorrGate{"All Correlation Rules\nHigh-Confidence or Approved?"}
    CorrPause["Pause for Operator Correlation Review\n(pending_approval)"]
    Data["4. Build Test Data Plan and CSV\n(Secret Scan, Row Count, Collision Check)"]
    Validate["5. Validate Journey IR\n(Causal Order, Auth Prereqs, Engine Independence)"]
    Compile["6. Compile Deterministic Script\n(JMeter JMX and/or k6 JS)"]
    Replay["7. One-User Replay Validation\n(Real JMeter 1-VU, 1-Loop Check)"]
    ReplayGate{"Replay Passed and\nMatches Script SHA-256?"}
    FixLoop["Report Replay Failure\n(Auth, Unresolved Variable, or Assertion Error)"]
    SaveAsset["8. Ready for Reusable Asset Registration\nor Approved Load Execution"]

    Rec --> IR --> Corr --> CorrGate
    CorrGate -- "No" --> CorrPause
    CorrGate -- "Yes" --> Data --> Validate --> Compile --> Replay --> ReplayGate
    ReplayGate -- "No" --> FixLoop
    ReplayGate -- "Yes" --> SaveAsset
```

*(Diagram source: [`docs/diagrams/RECORD_AND_REPLAY.mmd`](../diagrams/RECORD_AND_REPLAY.mmd))*

In plain English: APE records the HTTP/browser workflow into `artifacts/recordings/<appId>/<recordingId>/`, lifts it into Canonical Journey IR v2.0.0, and scans for dynamic values passed from earlier responses to later requests. High-confidence correlations (`>= 0.85`) are auto-approved, while lower-confidence rules pause in `pending_approval` for a human operator to review. Next, APE generates a secret-free CSV dataset, validates causal order and engine independence, compiles JMeter/k6 scripts, and runs a real 1-VU JMeter replay. Only after the replay passes and matches the script's SHA-256 checksum is the script ready to register as a reusable asset or run under load.

---

## 4. How Does APE Implement It?

### Supported Recording Engines

1. **`ego-lite`** — Browser automation via `ego-browser`.
2. **`playwright`** — Optional Playwright browser automation package.
3. **`controlled-http-recorder`** — Native Node `fetch`-based HTTP workflow recorder (zero browser dependency).

### Explicitly Flagged Unsupported Capture Cases

Rather than silently dropping traffic it cannot replay reliably, APE explicitly flags unsupported capture events in the recording metadata:
- `websocket` — WebSocket upgrade/frames
- `sse` — Server-Sent Events streams
- `binary_payload` — Binary request/response payloads
- `oversized_body` — Request body `> 64 KB` or response body `> 128 KB`
- `cross_origin` — Third-party cross-origin requests outside the target boundary
- `blocked_by_policy` — Requests denied by `@ape/policy`
- `browser_unavailable` — Requested browser engine not installed/available

### Correlation Confidence & Test Data Guardrails

- **Correlation Auto-Approval Threshold:** Only `high` confidence rules (`>= 0.85`) are auto-approved. Any medium/low confidence correlation rule pauses in `pending_approval` until an operator approves or rejects it.
- **Test Data CSV (`artifacts/test-data/<appId>/<journeyId>/business-data.csv`):**
  - Strictly forbids secret column names matching `password`, `secret`, `token`, `apikey`, `authorization`, `jwt`, or `cookie`.
  - Enforces **row count >= planned VUs** and checks uniqueness to avoid data collisions across concurrent Virtual Users.

### 1-VU Replay Verification

- `executeOneUserJMeterReplay` invokes real Apache JMeter in non-GUI mode for **1 VU, 1 loop**, saving replay artifacts and evidence under `artifacts/replays/<appId>/<replayId>/`.
- Verifies that the replayed script's SHA-256 checksum matches the compiled script artifact.

### Technical Reference

- Recording artifacts: `artifacts/recordings/<appId>/<recordingId>/`
- Test data CSVs: `artifacts/test-data/<appId>/<journeyId>/business-data.csv`
- Replay artifacts: `artifacts/replays/<appId>/<replayId>/`
- P13 architecture & IR spec: [`docs/architecture/APE_P13_INTELLIGENT_RECORD_PLAY_ARCHITECTURE.md`](../architecture/APE_P13_INTELLIGENT_RECORD_PLAY_ARCHITECTURE.md), [`docs/architecture/APE_P13_JOURNEY_IR_SPECIFICATION.md`](../architecture/APE_P13_JOURNEY_IR_SPECIFICATION.md)
- MCP tools (`@ape/mcp`): `ape_start_recording`, `ape_stop_recording`, `ape_build_journey`, `ape_validate_journey`, `ape_analyze_correlations`, `ape_compile_jmeter`, `ape_compile_k6`, `ape_replay_journey`, `ape_execute_load_test`

---

## 5. How Can a User Use It?

You can drive the Record and Replay pipeline through CLI commands, interactive slash commands, or MCP tools:

| Stage | CLI Command | Interactive Slash Command | MCP Tool |
|---|---|---|---|
| **1. Record** | `ape record` | `/ape-record` | `ape_start_recording`, `ape_stop_recording` |
| **2. Build & Validate Journey** | `ape journey` | `/journey-agent` (`/ape-journey`) | `ape_build_journey`, `ape_validate_journey` |
| **3. Correlate** | — | `/correlation-agent` (`/ape-correlate`) | `ape_analyze_correlations` |
| **4. Test Data** | `ape data` | `/ape-data` | — |
| **5. Compile** | `ape compile` | `/ape-compile` | `ape_compile_jmeter`, `ape_compile_k6` |
| **6. 1-VU Replay** | `ape replay` | `/ape-replay` | `ape_replay_journey` |
| **7. Load Execution** | `ape run` | `/load-agent` (`/ape-load`) | `ape_execute_load_test` |

---

## 6. Example Scenario

Inside `pnpm ape interactive` (with `mock-shop` selected), you record a product browse flow, correlate the dynamic `productId`, compile a JMeter test plan, and run a 1-VU replay check:

```text
/ape-record mock-shop --engine controlled-http-recorder
/journey-agent mock-shop
/correlation-agent mock-shop
/ape-data mock-shop
/ape-compile mock-shop --engine jmeter
/ape-replay mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Recording captured: artifacts/recordings/mock-shop/rec-001/
Journey IR v2.0.0 built: journey-mock-shop-browse (2 steps, 1 transaction)
Correlations: 1 rule auto-approved (productId, confidence 0.94)
Test data validated: artifacts/test-data/mock-shop/journey-mock-shop-browse/business-data.csv
Compiled JMeter script: artifacts/mock-shop/scripts/jmeter/v1/journey-mock-shop-browse.jmx
1-VU JMeter replay: PASSED (2/2 requests 200 OK, SHA-256 verified)
Replay bundle: artifacts/replays/mock-shop/replay-001/
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Pipeline paused at `pending_approval`** | One or more correlation rules scored below `0.85` confidence. | Inspect the proposed correlation rules and explicitly approve or adjust them before compiling. |
| **CSV validation rejected secret column** | A column header matched `password`, `secret`, `token`, `apikey`, `authorization`, `jwt`, or `cookie`. | Remove credential columns from `business-data.csv`; pass secrets via APE's vault or environment variables. |
| **CSV row count insufficient** | Fewer CSV rows than the target VU count. | Add unique test data rows so row count is at least equal to the planned VUs. |
| **1-VU replay failed with `401` or `404`** | Missing auth token or unresolved dynamic variable. | Re-check `/correlation-agent` rules and `ape auth validate <appId>`, then re-compile and re-replay. |

---

## 9. Limitations

- **1-VU Replay is JMeter-only:** `executeOneUserJMeterReplay` validates compiled scripts using Apache JMeter only; there is currently **no k6 1-VU replay** implementation.
- **Unsupported protocols are flagged, not replayed:** WebSockets, SSE streams, binary payloads, and oversized bodies (`> 64 KB` request / `> 128 KB` response) are explicitly recorded as unsupported capture cases.
- **Browser engines are optional:** `ego-lite` requires `ego-browser` and `playwright` requires the optional `playwright` npm package; use `controlled-http-recorder` when no browser is available.

---

## 10. Related Capabilities

- [5.5 User Journey Discovery](USER_JOURNEY_DISCOVERY.md) — Canonical Journey IR fundamentals
- [5.8 Script Generation](SCRIPT_GENERATION.md) — Deep dive into JMeter and k6 compilation
- [5.9 Script Storage and Reuse](SCRIPT_STORAGE_AND_REUSE.md) — Promoting a replayed script into a versioned Reusable Asset
- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md) — JMeter prerequisites and troubleshooting
