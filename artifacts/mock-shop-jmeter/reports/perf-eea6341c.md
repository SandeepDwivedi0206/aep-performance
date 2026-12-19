# Performance Engineering Report — mock-shop-jmeter (run-ebd3e454)

- **Report ID:** `perf-eea6341c`
- **Generated At:** 2026-12-18T19:34:17.216Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 423ms across 106 requests. (evidence: `ev-run-run-ebd3e454`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-ebd3e454`)
- **[fact-rps]** Observed aggregate throughput was 7.637 requests/sec. (evidence: `ev-run-run-ebd3e454`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~18.05 rps with knee-of-curve near 13.54 rps (57.69% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-ebd3e454" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **7.64 rps**
- Estimated Max Sustainable Throughput: **18.05 rps** (knee-of-curve: **13.54 rps**, headroom: **57.69%**)
- Forecast (+3 runs): p95 **423ms**, error rate **0%**, throughput **7.64 rps**
