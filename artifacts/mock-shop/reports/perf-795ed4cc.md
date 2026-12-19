# Performance Engineering Report — mock-shop (run-c8b5458f)

- **Report ID:** `perf-795ed4cc`
- **Generated At:** 2026-12-18T18:24:47.073Z
- **SLA Verdict:** PASS
- **Saturation Detected:** NO

## 1. Measured Facts

- **[fact-p95]** Observed p95 response latency was 181ms across 40 requests. (evidence: `ev-run-run-c8b5458f`)
- **[fact-err]** Observed HTTP error rate was 0% (0 failed requests). (evidence: `ev-run-run-c8b5458f`)
- **[fact-rps]** Observed aggregate throughput was 4.103 requests/sec. (evidence: `ev-run-run-c8b5458f`)

## 2. Statistical Inferences

- **[inf-capacity]** Estimated maximum sustainable throughput is ~16.41 rps with knee-of-curve near 12.31 rps (75% headroom). _(method: utilization-headroom-extrapolation, confidence: 0.65, facts: fact-rps, fact-p95)_

## 3. Root-Cause Hypotheses (Not Confirmed Root Causes)

> Hypotheses are inferred from observed telemetry and are NOT confirmed root causes until verified via controlled profiling or instrumentation.

- No bottleneck hypotheses raised for this run.

## 4. Evidence-Backed Recommendations

- **[LOW] Promote run as performance baseline and track longitudinal trends**: Save run "run-c8b5458f" as a versioned baseline and monitor p95/error-rate trends across subsequent releases. _(expected impact: Enable automated regression detection on future builds.; requires human approval: false)_

## 5. Capacity & Forecast

- Observed Throughput: **4.1 rps**
- Estimated Max Sustainable Throughput: **16.41 rps** (knee-of-curve: **12.31 rps**, headroom: **75%**)
- Forecast (+3 runs): p95 **181ms**, error rate **0%**, throughput **4.1 rps**
