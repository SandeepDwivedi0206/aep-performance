# Performance Engineering Report — mock-shop-fresh (run-68339d2d)

- **Report ID:** `perf-c9306f0d`
- **Generated At:** 2026-12-18T19:00:16.981Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 493.31ms across 106 requests. (evidence: `ev-run-run-68339d2d`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-68339d2d`)
- **[fact-rps]** Observed aggregate throughput was 6.78 requests/sec. (evidence: `ev-run-run-68339d2d`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~13.74 rps with knee-of-curve near 10.31 rps (50.66% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- **[hyp-bn-ep-1]** (unverified_hypothesis, confidence=0.62): Observed endpoint_latency_tail on step-1 may indicate upstream contention, throttling, or inefficient request handling.
  - Verification required: Correlate application traces and error logs for step-1 during run run-68339d2d.

## 4. Evidence-Backed Recommendations

- **[MEDIUM] Investigate endpoint_latency_tail on step-1**: Inspect traces, upstream timeouts, and resource limits for step-1. _(expected impact: Stabilize error rate and reduce tail response times.; requires human approval: true)_

## 5. Capacity & Forecast

- Observed Throughput: **6.78 rps**
- Estimated Max Sustainable Throughput: **13.74 rps** (knee-of-curve: **10.31 rps**, headroom: **50.66%**)
- Forecast (+3 runs): p95 **493.31ms**, error rate **0%**, throughput **6.78 rps**
