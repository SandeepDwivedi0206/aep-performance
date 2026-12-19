# Performance Engineering Report — mock-shop (run-cd42d1eb)

- **Report ID:** `perf-b834cef9`
- **Generated At:** 2026-12-18T18:38:03.062Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 487.98ms across 716 requests. (evidence: `ev-run-run-cd42d1eb`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-cd42d1eb`)
- **[fact-rps]** Observed aggregate throughput was 25.912 requests/sec. (evidence: `ev-run-run-cd42d1eb`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~53.1 rps with knee-of-curve near 39.83 rps (51.2% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- **[hyp-bn-ep-1]** (unverified_hypothesis, confidence=0.62): Observed endpoint_latency_tail on step-1 may indicate upstream contention, throttling, or inefficient request handling.
  - Verification required: Correlate application traces and error logs for step-1 during run run-cd42d1eb.

## 4. Evidence-Backed Recommendations

- **[MEDIUM] Investigate endpoint_latency_tail on step-1**: Inspect traces, upstream timeouts, and resource limits for step-1. _(expected impact: Stabilize error rate and reduce tail response times.; requires human approval: true)_

## 5. Capacity & Forecast

- Observed Throughput: **25.91 rps**
- Estimated Max Sustainable Throughput: **53.1 rps** (knee-of-curve: **39.83 rps**, headroom: **51.2%**)
- Forecast (+3 runs): p95 **487.98ms**, error rate **0%**, throughput **25.91 rps**
