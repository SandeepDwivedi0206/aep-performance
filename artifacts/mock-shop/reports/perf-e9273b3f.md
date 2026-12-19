# Performance Engineering Report — mock-shop (run-64e33940)

- **Report ID:** `perf-e9273b3f`
- **Generated At:** 2026-12-18T18:37:58.734Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 462.07ms across 52 requests. (evidence: `ev-run-run-64e33940`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-64e33940`)
- **[fact-rps]** Observed aggregate throughput was 3.568 requests/sec. (evidence: `ev-run-run-64e33940`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~7.72 rps with knee-of-curve near 5.79 rps (53.78% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-64e33940" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **3.57 rps**
- Estimated Max Sustainable Throughput: **7.72 rps** (knee-of-curve: **5.79 rps**, headroom: **53.78%**)
- Forecast (+3 runs): p95 **720.86ms**, error rate **0%**, throughput **30.77 rps**
