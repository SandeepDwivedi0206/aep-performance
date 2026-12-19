# Performance Engineering Report — mock-shop-fresh (run-85350d46)

- **Report ID:** `perf-23ec3e50`
- **Generated At:** 2026-12-18T19:27:31.418Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 482.94ms across 248 requests. (evidence: `ev-run-run-85350d46`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-85350d46`)
- **[fact-rps]** Observed aggregate throughput was 10.08 requests/sec. (evidence: `ev-run-run-85350d46`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~20.87 rps with knee-of-curve near 15.65 rps (51.7% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-85350d46" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **10.08 rps**
- Estimated Max Sustainable Throughput: **20.87 rps** (knee-of-curve: **15.65 rps**, headroom: **51.7%**)
- Forecast (+3 runs): p95 **482.94ms**, error rate **0%**, throughput **10.08 rps**
