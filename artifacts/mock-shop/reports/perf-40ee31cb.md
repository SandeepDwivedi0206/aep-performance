# Performance Engineering Report — mock-shop (run-9930bd1c)

- **Report ID:** `perf-40ee31cb`
- **Generated At:** 2026-12-18T18:38:01.268Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 473.84ms across 250 requests. (evidence: `ev-run-run-9930bd1c`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-9930bd1c`)
- **[fact-rps]** Observed aggregate throughput was 9.937 requests/sec. (evidence: `ev-run-run-9930bd1c`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~20.97 rps with knee-of-curve near 15.73 rps (52.61% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-9930bd1c" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **9.94 rps**
- Estimated Max Sustainable Throughput: **20.97 rps** (knee-of-curve: **15.73 rps**, headroom: **52.61%**)
- Forecast (+3 runs): p95 **473.84ms**, error rate **0%**, throughput **9.94 rps**
