# 6.9 Performance Metrics

Every APE execution summary (`result-summary.json`), analysis payload, baseline comparison, and HTML report uses a consistent, normalized set of metrics regardless of whether you ran Apache JMeter or Grafana k6. This guide explains what each metric means, how to read it, and what healthy vs. unhealthy values look like.

---

## Core Request & Throughput Metrics

| Metric Field | Plain-English Meaning | Example (`run-ebd3e454`, JMeter) |
|---|---|---|
| `totalRequests` | Total number of HTTP requests executed during the run. | `106` |
| `failedRequests` | Count of requests that failed (5xx, unexpected 4xx, assertion failure, or network timeout). | `0` |
| `errorRatePct` | Percentage of failed requests: `(failedRequests / totalRequests) * 100`. | `0%` |
| `durationSeconds` | Total measured elapsed time of the test run in seconds. | `~13.88 s` |
| `throughputRps` | Average completed Requests Per Second (`totalRequests / durationSeconds`). | `7.637 RPS` |

---

## Latency & Percentile Metrics (Milliseconds)

Why does APE report seven latency numbers instead of just one average? Because **averages lie when a few requests are very slow**. If 95 shoppers wait `200 ms` and 5 shoppers wait `4,000 ms`, the average looks calm (`390 ms`), while `p95` and `p99` expose the painful experience.

| Metric Field | Plain-English Meaning | Example (`run-ebd3e454`, JMeter) |
|---|---|---|
| `minMs` | Fastest single request recorded. | `92 ms` |
| `avgMs` | Arithmetic mean across all requests. | `255.15 ms` |
| `p50Ms` | **Median (50th percentile):** Half of all requests finished faster than this. | `249 ms` |
| `p90Ms` | **90th percentile:** 90% of requests finished faster than this. | `405 ms` |
| `p95Ms` | **95th percentile:** Primary SLA metric — 95% of requests finished faster than this. | `423 ms` |
| `p99Ms` | **99th percentile:** Captures worst-case "tail latency" (slowest 1%). | `456 ms` |
| `maxMs` | Slowest single request recorded during the run. | `468 ms` |

---

## Per-Endpoint Metrics

Overall latency can hide a single slow API endpoint inside a fast journey. APE breaks down request count, error rate, and latency percentiles **per endpoint / step**.

In real measured run `run-ebd3e454` (`mock-shop-jmeter`):
- `step-1 GET /api/products`: **56 requests**, **`p95 = 435 ms`**
- `step-2 GET /api/products/{id}`: **50 requests**, **`p95 = 375 ms`**

Comparing per-endpoint `p95` immediately shows that the catalog listing (`GET /api/products`) is the slower step and the best first target for optimization.

---

## Optional Resource Utilization Metrics (`ResourceUtilizationSummary`)

When infrastructure or APM telemetry is attached to a run, APE's bottleneck detector and capacity estimator incorporate `ResourceUtilizationSummary` (raising capacity estimation confidence from `0.65` to `0.82`):

| Metric Field | Plain-English Meaning | What High Values Signal |
|---|---|---|
| `avgCpuPct` / `peakCpuPct` | Average and peak server CPU utilization (`%`). | Compute saturation, serialization overhead, or tight loops. |
| `avgMemoryPct` / `peakMemoryPct` | Average and peak server RAM utilization (`%`). | Memory pressure, GC thrashing, or memory leaks (especially in soak tests). |
| `avgDbLatencyMs` / `peakDbLatencyMs` | Average and peak database query latency (`ms`). | Missing indexes, lock contention, or DB connection pool exhaustion. |
| `maxQueueDepth` | Maximum observed request/worker queue depth. | Incoming arrival rate exceeding backend worker capacity. |

---

## Derived Analytical Metrics (Always Labeled as Estimates)

APE's Performance Intelligence Engine (`packages/integrations/src/performance-intelligence.ts`) computes three derived capacity metrics and flags baseline regressions automatically:

- **`estimatedMaxSustainableRps`** — Estimated upper throughput limit (e.g., `~18.05 RPS` on `run-ebd3e454`).
- **`kneeOfCurveRps`** — **75%** of `estimatedMaxSustainableRps` (e.g., `~13.54 RPS` on `run-ebd3e454`), the recommended safe operating ceiling.
- **`headroomPct`** — Remaining capacity percentage above observed throughput (e.g., `57.69%` on `run-ebd3e454`).
- **Baseline Regression Thresholds (`ape compare`):**
  - `p95` or `p99` increase **> +15%** -> Regression flagged
  - `errorRatePct` increase **> +1 percentage point (`+1pp`)** -> Regression flagged
  - `throughputRps` drop **> -15%** -> Regression flagged
- **Anomaly Detection:** Z-score outlier detection on `p95` and `errorRatePct` across up to 10 historical runs.
- **Trend Forecast:** OLS linear regression projecting `+3` runs ahead and estimating SLA breach offset.

---

## Technical Reference

- Metrics schemas: [`packages/shared/src/`](../../packages/shared/src/)
- Analytics, capacity, trend, anomaly, and regression engine: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- HTML report metric visualizations & glossary: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)

---

## Related Chapters

- [5.12 Results Analysis](../05-working-with-ape/RESULTS_ANALYSIS.md)
- [6.6 Capacity Testing and Estimation](CAPACITY_TESTING.md)
- [9.2 Understanding Reports](../09-reporting-and-analysis/UNDERSTANDING_REPORTS.md)
- [9.4 Bottleneck Identification](../09-reporting-and-analysis/BOTTLENECK_IDENTIFICATION.md)
