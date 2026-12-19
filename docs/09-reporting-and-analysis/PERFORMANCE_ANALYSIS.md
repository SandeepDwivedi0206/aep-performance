# 9.3 Performance Analysis

Beginners often look at a single "average response time" number and assume their application is fast. In real production systems, averages hide severe pain: if 95 users wait 100 ms and 5 users wait 6,000 ms, the average looks okay (~395 ms) while 1 in 20 customers experiences a 6-second freeze.

APE's Performance Intelligence Engine (`analyzePerformanceRun` and `compareAgainstBaseline` in `packages/integrations/src/performance-intelligence.ts`) uses **deterministic statistics** across five analytic pillars so you get accurate, reproducible verdicts every time.

---

## 1. SLA Threshold Evaluation

Every run is checked against explicit Service Level Agreement (SLA) targets covering:
- **Tail Latency**: `p95` and `p99` response times (in milliseconds),
- **Reliability**: maximum allowable `errorRatePct`, and
- **Throughput**: minimum sustained `throughputRps` (requests per second).

If any threshold is violated, APE marks the SLA verdict as failed, records the exact measured value versus target threshold as a **Measured Fact**, and propagates the failure to CLI exit code `1`.

---

## 2. Capacity Estimation & Knee of the Curve

Capacity estimation answers a practical business question: *"How much more traffic can this application handle before latency explodes?"*

APE calculates four capacity indicators and explicitly labels them as **derived estimates**:

- **`saturationDetected`**: Boolean flag set when error spikes, severe tail latency, or server telemetry saturation is observed.
- **`estimatedMaxSustainableRps`**: Projected ceiling of requests per second the target can sustain before breaching SLA or saturating.
- **`kneeOfCurveRps`**: Calculated strictly as **`0.75 * estimatedMaxSustainableRps`** — the practical operating sweet spot where latency stays predictable before queueing delays climb sharply.
- **`headroomPct`**: Remaining percentage of safe capacity between current observed RPS and the estimated ceiling.

### Transparent Confidence Scoring

APE adjusts capacity confidence honestly based on what data was actually available:
- **`0.82` confidence** when server-side telemetry (CPU, memory, DB latency) was supplied alongside load-generator metrics.
- **`0.65` confidence (fallback)** when estimating purely from client-side load-generator latency and throughput without server-side telemetry.

---

## 3. OLS Linear Regression Trends & +3-Run Forecast

When historical runs exist in `.ape/memory/performance/<appId>/` (APE considers up to **10 recent runs**), APE fits an **Ordinary Least Squares (OLS) linear regression** line to track whether latency or error rates are creeping upward release over release:

- **Slope & Direction**: Quantifies whether `p95` latency or error rate is improving, flat, or degrading across runs.
- **+3-Run Forecast**: Projects expected metric values **3 runs into the future** (`+1`, `+2`, `+3`) along the fitted OLS trend line, clearly labeled as a statistical projection.
- **Projected SLA Breach Offset**: If latency is trending upward toward an SLA ceiling, APE calculates how many runs away the projected SLA breach is — giving teams early warning *before* customers feel the slowdown.

---

## 4. Z-Score Anomaly Detection

Sometimes a single run behaves strangely compared to recent history (for example, a background database backup or a bad deploy). APE runs **Z-score anomaly detection** on `p95` latency and `errorRatePct`:

- **Prerequisite**: Requires at least **`>= 2` prior historical runs** to establish a baseline mean and standard deviation.
- **Severity Thresholds**:

| Z-Score (`|z|`) | Severity | Plain-English Meaning |
|---|---|---|
| **`>= 2.0`** | `warning` | Statistically unusual deviation (~2 standard deviations from recent mean) |
| **`>= 2.5`** | `high` | Strong anomaly likely caused by a real environment or code change |
| **`>= 3.5`** | `critical` | Extreme outlier demanding immediate investigation |

---

## 5. Baseline Regression Comparison

When you compare a run against a saved baseline (`ape report <runId> --baseline <baselineId>` or asset baseline comparison), `compareAgainstBaseline` flags a regression automatically whenever any of these **exact code-enforced thresholds** are exceeded:

| Metric | Regression Threshold | Verdict Triggered |
|---|---|---|
| **Overall `p95` Latency** | **> `+15%`** slower than baseline | Latency regression |
| **Overall `p99` Latency** | **> `+15%`** slower than baseline | Tail-latency regression |
| **Per-Endpoint `p95` Latency** | **> `+15%`** slower than baseline | Endpoint-specific regression |
| **Error Rate** | **> `+1.0` percentage point (`+1.0pp`)** higher than baseline | Reliability regression |
| **Throughput (RPS)** | **< `-15%`** lower than baseline | Throughput regression |

---

## Technical Reference

- **Performance Intelligence Engine**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **Performance Contracts & Threshold Schemas**: [`packages/shared/src/performance-contracts.ts`](../../packages/shared/src/performance-contracts.ts)
- **Performance Analysis Agent**: `live-performance-analysis-agent` in [`packages/runtime/src/live-agent-bindings.ts`](../../packages/runtime/src/live-agent-bindings.ts)

---

## Related Chapters

- [9.2 Understanding Reports](UNDERSTANDING_REPORTS.md)
- [9.4 Bottleneck Identification](BOTTLENECK_IDENTIFICATION.md)
- [9.5 Recommendations](RECOMMENDATIONS.md)
- [6.9 Performance Metrics](../06-performance-testing/PERFORMANCE_METRICS.md)
