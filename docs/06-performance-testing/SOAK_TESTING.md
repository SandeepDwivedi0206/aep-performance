# 6.5 Soak (Endurance) Testing

An application that passes a 60-second load test with flying colors can still crash after 20 minutes because of a memory leak, an unclosed database connection, or a slowly growing disk log. **Soak Testing** (also called **Endurance Testing**) catches slow-burn reliability defects over sustained traffic.

---

## 1. What Is This Feature?

A **Soak / Endurance Test** applies steady, moderate load over an extended duration while watching for progressive latency degradation or rising error rates. In APE, soak testing is supported via the interactive `/endurance-agent` command (alias `/soak`) and the P14 Reusable Asset `endurance` profile (`ape asset run <assetId> --profile endurance`).

---

## 2. Why Do We Need It?

Think of a soak test like driving a car at highway speed for several hours instead of around the block:
- **Catches memory leaks and GC thrashing:** Small per-request memory leaks are invisible in a 60-second test, but steadily raise `p95` latency over 10–60 minutes.
- **Exposes connection pool and file-descriptor exhaustion:** Leaked DB connections or HTTP sockets accumulate until requests stall.
- **Detects gradual latency drift:** APE's endurance profile adds an explicit **`latency_degradation_pct > 25`** stop condition to flag progressive slowdown automatically.

---

## 3. How Does It Work?

1. Traffic ramps up gently to a sustainable steady-state concurrency.
2. Steady-state load runs for an extended window (**minimum 120 seconds**, **default 600 seconds** in `/endurance-agent`, bounded by `maxTestDurationSeconds: 3600` in default policy).
3. APE monitors both standard SLA thresholds and the endurance-specific **`latency_degradation_pct > 25`** stop condition.
4. At completion, APE calculates the full timeout budget (up to the 70-minute hard ceiling), parses all samples, and generates `.html`, `.md`, and `.json` reports.

---

## 4. How Does APE Implement It?

- **Interactive `/endurance-agent` (Alias: `/soak`):**
  - **Minimum steady duration:** `120 seconds` (2 minutes).
  - **Default steady duration:** `600 seconds` (10 minutes).
  - **Added stop guardrail:** `latency_degradation_pct > 25` (flags or stops when latency degrades more than 25% over the soak window).
- **P14 Asset `endurance` Profile (`ape asset run --profile endurance`):**
  - Default **5 VUs** for **60 seconds** (fast reusable asset endurance smoke/check) with **mandatory operator approval** (`--approved-by <actor>`).
- **Policy & Timeout Ceilings:**
  - Policy `maxTestDurationSeconds`: **3600 seconds (60 minutes)**.
  - Hard execution timeout budget (`timeout-policy.ts`): **70 minutes (`4,200,000 ms`)** including startup, collection, and safety buffer.

### Technical Reference

- Endurance agent (`/endurance-agent`, `/soak`): [`packages/agents/src/`](../../packages/agents/src/)
- Timeout policy (70-minute hard ceiling): [`packages/policy/src/timeout-policy.ts`](../../packages/policy/src/timeout-policy.ts)
- Policy duration limit (`maxTestDurationSeconds: 3600`): [`config/policies/default-policy.json`](../../config/policies/default-policy.json)

---

## 5. How Can a User Use It?

```bash
# Option A: Interactive endurance agent (/endurance-agent or /soak)
pnpm ape interactive
# Inside interactive shell:
# /soak <appId>
# or
# /endurance-agent <appId>

# Option B: Custom long-duration load workload via CLI (e.g., 600s)
pnpm ape workload create <appId> \
  --id wl-soak-10m --model concurrency --vus 10 \
  --ramp-up 30 --duration 600 --ramp-down 30 --think-time 1000 \
  --journey <journeyId>

# Option C: Saved Reusable Asset endurance profile
pnpm ape asset run <assetId> --profile endurance --approve --approved-by <actor>
```

---

## 6. Example Scenario

Running a 10-minute endurance test on `mock-shop` via `/soak` (or the P14 `endurance` asset profile):

```bash
pnpm ape asset run mock-shop-browse --profile endurance --approve --approved-by qa-lead
```

Or inside `pnpm ape interactive`:

```text
/soak mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Endurance (soak) test completed for mock-shop (local_jmeter)
Steady duration: 600s
Latency degradation check (<= 25%): PASSED
Reports written:
  - artifacts/mock-shop/reports/<runId>.html
  - artifacts/mock-shop/reports/<runId>.md
  - artifacts/mock-shop/reports/<runId>.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Duration rejected by policy** | Requested duration exceeded `maxTestDurationSeconds: 3600` (1 hour). | Keep single soak runs `<= 3600 s` (or adjust policy if authorized, staying below the 70-minute hard timeout). |
| **Large raw result files (`.jtl` / `.ndjson`)** | Extended runs generate thousands of sample lines. | Ensure adequate local disk space under `artifacts/` before starting long soaks. |
| **Stopped by `latency_degradation_pct > 25`** | Response times drifted upward over time (possible memory leak or pool exhaustion). | Inspect the HTML report's bottleneck findings and profile server memory/DB connections. |

---

## 9. Limitations

- **60-minute policy duration / 70-minute hard timeout:** Multi-hour or 24-hour continuous soak tests exceed APE's built-in local 70-minute (`4,200,000 ms`) hard timeout ceiling.
- **No built-in APM agent:** APE observes latency degradation from the client side; pair with server CPU/memory monitoring (or pass `ResourceUtilizationSummary`) to confirm memory leaks directly.

---

## 10. Related Capabilities

- [6.2 Load Testing](LOAD_TESTING.md) — Short steady-state baseline testing
- [6.3 Stress Testing](STRESS_TESTING.md) — Finding maximum concurrency ceilings
- [5.11 Test Execution](../05-working-with-ape/TEST_EXECUTION.md) — Timeout budget math and cancellation (`ape cancel`)
