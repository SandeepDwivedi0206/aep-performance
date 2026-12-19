# Performance Engineering Report — mock-shop-fresh (run-694d5c44)

- **Report ID:** `perf-5d353ba0`
- **Generated At:** 2026-12-18T18:56:43.395Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 455.03ms across 108 requests. (evidence: `ev-run-run-694d5c44`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-694d5c44`)
- **[fact-rps]** Observed aggregate throughput was 7.261 requests/sec. (evidence: `ev-run-run-694d5c44`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~15.96 rps with knee-of-curve near 11.97 rps (54.51% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-694d5c44" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **7.26 rps**
- Estimated Max Sustainable Throughput: **15.96 rps** (knee-of-curve: **11.97 rps**, headroom: **54.51%**)
- Forecast (+3 runs): p95 **455.03ms**, error rate **0%**, throughput **7.26 rps**
