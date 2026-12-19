# `/ape-analyze` — Performance Metrics & Bottleneck Analysis

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-analyze` (`/performance-agent`) command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-analyze --app <appId> [--run <runId>] [--baseline <baselineId>]"
```

## Guardrails

- Strictly separates observed JTL/execution metrics from statistical inferences and RCA hypotheses.
