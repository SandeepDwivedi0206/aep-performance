# Performance Engineering Report — mock-shop-fresh (run-6afc464c)

- **Report ID:** `perf-96fd7c51`
- **Generated At:** 2026-12-18T19:28:09.974Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 465.21ms across 720 requests. (evidence: `ev-run-run-6afc464c`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-6afc464c`)
- **[fact-rps]** Observed aggregate throughput was 25.626 requests/sec. (evidence: `ev-run-run-6afc464c`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~55.08 rps with knee-of-curve near 41.31 rps (53.47% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-6afc464c" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **25.63 rps**
- Estimated Max Sustainable Throughput: **55.08 rps** (knee-of-curve: **41.31 rps**, headroom: **53.47%**)
- Forecast (+3 runs): p95 **465.21ms**, error rate **0%**, throughput **25.63 rps**
