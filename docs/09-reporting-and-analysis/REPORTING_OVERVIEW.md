# 9.1 Reporting Overview

Running a load test without clear, trustworthy analysis is like taking an X-ray and never reading the film. In APE, **mandatory post-execution reporting** is built into the core execution pipeline — every completed performance run automatically produces human-readable and machine-readable reports.

---

## Mandatory Post-Execution Reporting Rule

Whenever `ape run` completes — whether it ran a **performance**, **load**, **stress**, **spike**, **soak**, or **custom** workload — APE automatically runs `live-performance-analysis-agent` and `live-report-generation-agent` to generate **three synchronized formats**:

| Format | File Extension | Best Audience | What It Contains |
|---|---|---|---|
| **Detailed HTML Report** | `.html` | Engineers, QA leads, Engineering Managers, Stakeholders | Self-contained 14-section report with inline SVG latency charts, workflow diagram, multi-agent architecture SVG, glossary, and zero external CDN dependencies |
| **Structured Markdown Report** | `.md` | Developers, PR descriptions, Jira tickets, Git reviews | Clean text summary of measured facts, statistical inferences, bottlenecks, unverified hypotheses, baseline comparison, and prioritized recommendations |
| **Machine-Readable JSON** | `.json` | Automation scripts, audit trails, external tooling | Zod schema-validated `PerformanceAnalysisReport` (and optional `RegressionComparisonReport`) payload |

---

## Where Reports Are Stored (Two Clean Directory Trees)

APE strictly separates standard application-run reports from reusable asset (P14) run reports:

1. **Standard Application Runs (`ape run`, `ape report`, `ape consolidated-report`)**:
   - Output directory: **`artifacts/<appId>/reports/`**
   - Single-run files: `artifacts/<appId>/reports/<reportId>.html`, `.md`, and `.json`
   - Regenerate or compare against a baseline anytime with:
     ```bash
     pnpm ape report <runId> [--baseline <baselineId>]
     ```
   - Combine multiple runs (e.g., load + stress + spike suites) into one consolidated report with:
     ```bash
     pnpm ape consolidated-report <appId>
     ```
2. **Reusable Performance Test Asset Runs (`ape asset run`, P14)**:
   - Output directory: **`artifacts/runs/<assetId>/<runId>/`** (immutable execution artifacts, strictly separated from versioned scripts under `performance-tests/<application-id>/<asset-id>/`)
   - Generated files include:
     - `report.json` and `report.md`
     - `report/summary.json` and `report/summary.md`
     - `performance-analysis.json`
     - `baseline-comparison.json` (when a baseline is configured)

---

## Performance Analysis and Reporting Pipeline Diagram

The flowchart below shows how APE transforms raw parsed execution results (plus optional historical runs and a saved baseline) into verified analytics and final report files.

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

*Diagram source: [`docs/diagrams/PERFORMANCE_ANALYSIS.mmd`](../diagrams/PERFORMANCE_ANALYSIS.mmd)*

### How to Read This Pipeline

1. **Inputs**: Raw JMeter (`.jtl`) or k6 (`.ndjson`) outputs are parsed into canonical latency percentiles, throughput (RPS), error rates, and per-endpoint metrics. APE optionally loads up to **10 recent historical runs** and a **saved baseline** for trend, anomaly, and regression math.
2. **Six Parallel Analytic Modules**: The Performance Intelligence Engine evaluates SLAs, detects rule-based bottlenecks, estimates capacity/headroom, fits OLS regression trends with a +3-run forecast, runs Z-score anomaly checks, and compares against the baseline.
3. **Epistemic Guard**: Before rendering a single word, APE separates findings into four strict buckets: **Measured Facts**, **Statistical Inferences**, **Unverified Hypotheses**, and **Actionable Recommendations**.
4. **Triple-Format Output**: The exact same validated payload renders into `.html`, `.md`, and `.json` so numbers never disagree across formats.

---

## Honesty Guarantees in Every Report

Per `.cursor/rules/ape-reporting.mdc`, every APE report adheres to three strict truthfulness standards:

- **Derived values are labeled as estimates** (e.g., max sustainable RPS, knee of the curve, +3-run forecasts).
- **Hypotheses are always labeled as unverified** (never presented as confirmed root causes).
- **Non-real engines are disclosed explicitly**: If a run used `deterministic_local` instead of real Apache JMeter or Grafana k6, the report summary states this clearly.

---

## Technical Reference

- **HTML Report Generator**: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)
- **Performance Intelligence Engine**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **Mandatory Reporting Rules**: [`.cursor/rules/ape-reporting.mdc`](../../.cursor/rules/ape-reporting.mdc)

---

## Related Chapters

- [9.2 Understanding Reports](UNDERSTANDING_REPORTS.md)
- [9.3 Performance Analysis](PERFORMANCE_ANALYSIS.md)
- [9.4 Bottleneck Identification](BOTTLENECK_IDENTIFICATION.md)
- [9.5 Recommendations](RECOMMENDATIONS.md)
