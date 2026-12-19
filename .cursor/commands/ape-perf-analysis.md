# `/ape-perf-analysis` — Performance Analysis, Epistemic RCA & Reporting

> **Runtime Note:** Cursor is an optional operator/developer interface. This workflow delegates to canonical `@ape/runtime` / `@ape/cli` analysis and reporting commands and runs identically without Cursor.

## Objective

Analyze execution metrics against SLAs and baselines, perform epistemic root-cause analysis, and generate a consolidated evidence-backed performance engineering report:

- `/performance-agent` — SLA compliance, baseline comparison, bottleneck & regression analysis
- `/rca-agent` — Epistemic RCA separating measured facts, statistical inferences, and falsifiable hypotheses
- `/report` — Consolidated JSON + Markdown `ConsolidatedPerformanceReport`

## Canonical CLI / Runtime Commands

```bash
ape exec "/performance-agent --app <appId> [--run <runId>] [--baseline <baselineId>]"
ape exec "/rca-agent --app <appId> [--run <runId>]"
ape exec "/report --app <appId> --format markdown"
```

## Guardrails

- Never present unverified hypotheses as measured facts.
- Every claim must link to durable evidence references under `.ape/memory/`.
- All rendered reports pass through `redactSensitiveText` / `redactUnknownValue`.
