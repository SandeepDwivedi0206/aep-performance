# `/ape-perf-script` — Journey, Correlation, Workload & Script Generation

> **Runtime Note:** Cursor is an optional operator/developer interface. This workflow uses canonical `@ape/runtime` and `@ape/cli` slash commands and runs identically without Cursor.

## Objective

Synthesize Journey IR, dynamic correlation plans, bounded workload models, and validated k6/JMeter performance scripts using:

- `/journey-agent` (`journey-intelligence`)
- `/correlation-agent` (`correlation-analysis`, `parameterization`, `test-data-intelligence`)
- `/workload-agent` (`workload-modelling`)
- `/load-agent` script generation & validation (`script-generation`, `script-validation`)

## Canonical CLI / Runtime Commands

```bash
ape exec "/journey-agent --app <appId>"
ape exec "/correlation-agent --app <appId>"
ape exec "/workload-agent --app <appId> --type load --vus 25 --duration 5m"
ape exec "/load-agent --app <appId> --tool k6 --vus 25 --duration 5m"
```

## Guardrails

- All dynamic tokens, CSRF values, and session IDs must be extracted at runtime—never hardcoded.
- Workload models must enforce `WorkloadSafetyBounds` and explicit SLA thresholds.
- Script generation is safe and read-only; live target execution remains gated by explicit approval.
