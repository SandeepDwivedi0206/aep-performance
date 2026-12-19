# Performance Engineering Report — mock-shop-fresh (run-c07110e8)

- **Report ID:** `perf-fd5304b5`
- **Generated At:** 2026-12-18T19:00:59.474Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 480.94ms across 718 requests. (evidence: `ev-run-run-c07110e8`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-c07110e8`)
- **[fact-rps]** Observed aggregate throughput was 24.943 requests/sec. (evidence: `ev-run-run-c07110e8`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~51.86 rps with knee-of-curve near 38.89 rps (51.9% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-c07110e8" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **24.94 rps**
- Estimated Max Sustainable Throughput: **51.86 rps** (knee-of-curve: **38.89 rps**, headroom: **51.9%**)
- Forecast (+3 runs): p95 **480.94ms**, error rate **0%**, throughput **24.94 rps**
