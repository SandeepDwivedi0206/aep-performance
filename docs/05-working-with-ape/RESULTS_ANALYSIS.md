# 5.12 Results Analysis

Raw response-time numbers alone do not tell you *why* an application slowed down, whether today's release regressed compared to last week, or how much traffic headroom remains. **Results Analysis** turns parsed execution samples into clear, honest engineering verdicts and self-contained reports.

---

## 1. What Is This Feature?

**Results Analysis** (`ape analyze`, `ape baseline`, `ape compare`, `ape report`, `ape consolidated-report`) evaluates SLA thresholds, detects bottlenecks and statistical anomalies, estimates sustainable capacity, forecasts trends across historical runs, compares runs against saved baselines, and generates detailed **HTML**, **Markdown**, and **JSON** reports under `artifacts/<appId>/reports/`.

---

## 2. Why Do We Need It?

Think of Results Analysis like a medical checkup report rather than a raw blood-test spreadsheet:

- **Epistemic honesty:** APE strictly separates **Measured Facts** (exact numbers from JTL/NDJSON), **Statistical Inferences** (trends, Z-score anomalies, analytical capacity estimates), **Unverified Hypotheses** (suspected root causes requiring deeper profiling), and **Actionable Recommendations**. Estimates are always labeled as estimates, and hypotheses are always labeled as unverified.
- **Release-over-release regression detection:** Saved baselines let you compare a new build against a known-good benchmark with clear regression thresholds (`p95`/`p99` `+15%`, errors `+1pp`, throughput `-15%`).
- **Shareable self-contained HTML reports:** Every completed run gets a 14-section standalone HTML report with inline SVG charts, workflow diagram, and glossary — zero external CDN dependencies.

---

## 3. How Does It Work?

The diagram below traces how parsed execution summaries and optional historical runs/baselines flow through APE's Performance Intelligence Engine into epistemic root-cause separation and the three report formats.

```mermaid
flowchart TD
    Raw["Parsed Execution Result Summary\n(Latency Percentiles, RPS, Error Rate, Per-Endpoint Metrics)"]
    History["Optional Historical Runs (up to 10)\nand Optional Saved Baseline"]

    subgraph Analytics["Performance Intelligence Engine"]
        SLA["SLA Threshold Evaluation\n(p95, p99, Error Rate, Min RPS)"]
        Bottle["Bottleneck Detection\n(CPU, Memory, DB, Error Spike, Latency Tail)"]
        Cap["Capacity Estimation\n(Max Sustainable RPS, Knee of Curve, Headroom)"]
        Trend["Trend Regression and +3 Run Forecast\n(OLS Linear Regression and SLA Breach Offset)"]
        Anom["Anomaly Detection\n(Z-Score on p95 and Error Rate)"]
        Compare["Baseline Regression Comparison\n(p95/p99 +15%, Errors +1pp, RPS -15%)"]
    end

    RCA["Epistemic Root-Cause Separation\n1. Measured Facts\n2. Statistical Inferences\n3. Unverified Hypotheses\n4. Actionable Recommendations"]

    subgraph Outputs["Generated Reports (artifacts/<appId>/reports/)"]
        HTML["Detailed Self-Contained HTML Report\n(14 Sections, Inline SVG Charts, Workflow Diagram, Glossary)"]
        MD["Structured Markdown Report\n(Measured Facts, Inferences, Hypotheses, Recommendations)"]
        JSON["Machine-Readable JSON Report\n(Schema-Validated Analysis Payload)"]
    end

    Raw --> SLA & Bottle & Cap & Trend & Anom & Compare
    History --> Trend & Anom & Compare
    SLA & Bottle & Cap & Trend & Anom & Compare --> RCA
    RCA --> HTML & MD & JSON
```

*(Diagram source: [`docs/diagrams/PERFORMANCE_ANALYSIS.mmd`](../diagrams/PERFORMANCE_ANALYSIS.mmd))*

In plain English: APE takes the run's parsed latency percentiles, RPS, error rate, and per-endpoint metrics (plus up to 10 prior runs and an optional saved baseline) and evaluates six analytics modules: SLA evaluation, bottleneck detection, analytical capacity estimation, OLS linear trend regression (+3 run forecast), Z-score anomaly detection, and baseline comparison. It then organizes every finding into four clearly labeled epistemic buckets and renders `.html`, `.md`, and `.json` reports under `artifacts/<appId>/reports/`.

---

## 4. How Does APE Implement It?

### Core Analytics Modules (`packages/integrations/src/performance-intelligence.ts`)

- **SLA Evaluation:** Checks `p95Ms`, `p99Ms`, `errorRatePct`, and `throughputRps` against the workload's SLA thresholds.
- **Bottleneck Detection:** Flags CPU, memory, DB latency, error spikes, and tail-latency bottlenecks (incorporating optional `ResourceUtilizationSummary` metrics when provided: `avgCpuPct`, `peakCpuPct`, `avgMemoryPct`, `peakMemoryPct`, `avgDbLatencyMs`, `peakDbLatencyMs`, `maxQueueDepth`).
- **Capacity Estimation:** Analytically computes `estimatedMaxSustainableRps`, `kneeOfCurveRps` (**75%** of max sustainable RPS), and `headroomPct`, with confidence **0.82** when resource telemetry is present or **0.65** without it.
- **Trend & Anomaly Detection:** Uses Ordinary Least Squares (OLS) linear regression across up to 10 historical runs for a `+3` run forecast and Z-score anomaly detection on `p95` and error rate.
- **Baseline Regression Thresholds:** Flags regressions when `p95` or `p99` increases by `> 15%`, error rate rises by `> 1` percentage point (`+1pp`), or throughput drops by `> 15%`.

### Mandatory Post-Execution HTML Report (`packages/integrations/src/performance-html-report.ts`)

`ape run` automatically writes `.html`, `.md`, and `.json` reports for every completed run. The self-contained HTML report includes 14 structured sections: executive summary, methodology, latency distribution, per-endpoint table, capacity estimation, forecast, bottlenecks, anomalies, findings, baseline comparison (when available), evidence trail, workflow diagram, and glossary.

### Technical Reference

- Analytics & capacity intelligence: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- Detailed HTML report generator: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)
- CLI commands (`analyze`, `baseline`, `compare`, `report`, `consolidated-report`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)

---

## 5. How Can a User Use It?

```bash
# Run standalone analysis on a completed run
pnpm ape analyze <runId>

# Save a run as a named baseline for an application
pnpm ape baseline set <appId> --run <runId> [--name <label>]

# List saved baselines for an application
pnpm ape baseline list <appId>

# Compare a new run against a saved baseline
pnpm ape compare <baselineId> <runId> --app <appId>

# Generate or regenerate HTML / Markdown / JSON reports (optionally with baseline comparison)
pnpm ape report <runId> [--baseline <baselineId>]

# Generate a consolidated multi-run report for an application
pnpm ape consolidated-report <appId>
```

---

## 6. Example Scenario

After completing real JMeter run `run-ebd3e454` on `mock-shop`, you set it as your `v1-baseline`, compare a follow-up run against it, and regenerate a baseline-linked report:

```bash
pnpm ape analyze run-ebd3e454
pnpm ape baseline set mock-shop --run run-ebd3e454 --name v1-baseline
pnpm ape baseline list mock-shop
pnpm ape report run-ebd3e454
```

---

## 7. Expected Result

From real measured run `run-ebd3e454` (`mock-shop-jmeter`, local JMeter):
- **Measured summary:** `106` requests, `0%` error rate, `7.637 RPS`, `p50 = 249 ms`, `p95 = 423 ms`, `p99 = 456 ms`, `max = 468 ms`
- **Per-endpoint facts:** `step-1 GET /api/products` (`56` reqs, `p95 = 435 ms`), `step-2 GET /api/products/{id}` (`50` reqs, `p95 = 375 ms`)
- **Analytical capacity estimate (labeled as estimate):** `estimatedMaxSustainableRps ≈ 18.05 RPS`, `kneeOfCurveRps ≈ 13.54 RPS` (75% of max), `headroomPct ≈ 57.69%`
- **Report paths:** `artifacts/mock-shop/reports/run-ebd3e454.html`, `.md`, and `.json`.

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Run ID not found** | Typo in `<runId>` or run artifacts live in another workspace (`--cwd`). | Run `pnpm ape status` to list recorded run IDs and check your `--cwd` path. |
| **No baseline comparison section in HTML report** | No baseline was set or `--baseline <baselineId>` was not passed. | Save a baseline with `ape baseline set <appId> --run <runId>` and pass `--baseline <baselineId>` to `ape report`. |
| **Trend forecast unavailable** | Fewer than 2 historical runs exist for the application. | Run additional tests so OLS regression has historical data points (up to 10 runs). |

---

## 9. Limitations

- **Resource telemetry is optional:** Unless `ResourceUtilizationSummary` (CPU, memory, DB latency, queue depth) is supplied, capacity confidence is `0.65` (instead of `0.82`) and infrastructure bottlenecks remain unverified hypotheses.
- **Synthetic runs are not production benchmarks:** If a run executed with `deterministic_local`, its numbers are synthetic development samples and are explicitly labeled as non-real in the summary.

---

## 10. Related Capabilities

- [5.11 Test Execution](TEST_EXECUTION.md) — Generating runs that feed analysis
- [6.6 Capacity Testing and Estimation](../06-performance-testing/CAPACITY_TESTING.md) — Deep dive into capacity headroom and knee-of-curve math
- [6.9 Performance Metrics](../06-performance-testing/PERFORMANCE_METRICS.md) — Complete metric definitions
- [9.1 Reporting Overview](../09-reporting-and-analysis/REPORTING_OVERVIEW.md) — Detailed walkthrough of the 14-section HTML report
