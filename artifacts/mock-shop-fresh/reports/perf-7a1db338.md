# Performance Engineering Report — mock-shop-fresh (run-20052a40)

- **Report ID:** `perf-7a1db338`
- **Generated At:** 2026-12-18T19:28:27.924Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 467.87ms across 634 requests. (evidence: `ev-run-run-20052a40`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-20052a40`)
- **[fact-rps]** Observed aggregate throughput was 42.852 requests/sec. (evidence: `ev-run-run-20052a40`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~91.59 rps with knee-of-curve near 68.69 rps (53.21% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-20052a40" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **42.85 rps**
- Estimated Max Sustainable Throughput: **91.59 rps** (knee-of-curve: **68.69 rps**, headroom: **53.21%**)
- Forecast (+3 runs): p95 **467.87ms**, error rate **0%**, throughput **42.85 rps**
