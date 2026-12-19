# Performance Engineering Report — mock-shop-fresh (run-7c02ff62)

- **Report ID:** `perf-f4ffe215`
- **Generated At:** 2026-12-18T19:27:03.206Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 456.62ms across 56 requests. (evidence: `ev-run-run-7c02ff62`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-7c02ff62`)
- **[fact-rps]** Observed aggregate throughput was 3.865 requests/sec. (evidence: `ev-run-run-7c02ff62`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~8.46 rps with knee-of-curve near 6.35 rps (54.31% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-7c02ff62" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **3.87 rps**
- Estimated Max Sustainable Throughput: **8.46 rps** (knee-of-curve: **6.35 rps**, headroom: **54.31%**)
- Forecast (+3 runs): p95 **456.62ms**, error rate **0%**, throughput **3.87 rps**
