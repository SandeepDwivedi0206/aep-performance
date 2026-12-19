# Performance Engineering Report — mock-shop-fresh (run-8d2fcc8b)

- **Report ID:** `perf-ce0f39be`
- **Generated At:** 2026-12-18T19:01:18.176Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 483.59ms across 634 requests. (evidence: `ev-run-run-8d2fcc8b`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-8d2fcc8b`)
- **[fact-rps]** Observed aggregate throughput was 42.533 requests/sec. (evidence: `ev-run-run-8d2fcc8b`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~87.95 rps with knee-of-curve near 65.96 rps (51.64% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- **[hyp-bn-ep-1]** (unverified_hypothesis, confidence=0.62): Observed endpoint_latency_tail on step-1 may indicate upstream contention, throttling, or inefficient request handling.
  - Verification required: Correlate application traces and error logs for step-1 during run run-8d2fcc8b.

## 4. Evidence-Backed Recommendations

- **[MEDIUM] Investigate endpoint_latency_tail on step-1**: Inspect traces, upstream timeouts, and resource limits for step-1. _(expected impact: Stabilize error rate and reduce tail response times.; requires human approval: true)_

## 5. Capacity & Forecast

- Observed Throughput: **42.53 rps**
- Estimated Max Sustainable Throughput: **87.95 rps** (knee-of-curve: **65.96 rps**, headroom: **51.64%**)
- Forecast (+3 runs): p95 **483.59ms**, error rate **0%**, throughput **42.53 rps**
