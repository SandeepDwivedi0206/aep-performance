# `/ape-test-exec` — Approved Load, Stress, Spike & Endurance Execution

> **Runtime Note:** Cursor is an optional operator/developer interface. This command delegates to canonical `@ape/runtime` / `@ape/cli` execution commands and runs identically without Cursor.

## Objective

Execute policy-bounded performance tests with explicit operator approval:

- `/load-agent` — Baseline/target load execution
- `/stress-agent` — Stepped stress escalation within `--max-vus` bounds
- `/spike-agent` — Controlled burst traffic test
- `/endurance-agent` — Sustained soak test for leak/drift detection

## Canonical CLI / Runtime Commands

```bash
ape exec "/load-agent --app <appId> --vus 25 --duration 5m --approve --approved-by <operator>"
ape exec "/stress-agent --app <appId> --max-vus 50 --step 10 --duration 10m --approve --approved-by <operator>"
ape exec "/spike-agent --app <appId> --vus 60 --duration 3m --approve --approved-by <operator>"
ape exec "/endurance-agent --app <appId> --vus 20 --duration 30m --approve --approved-by <operator>"
```

## Guardrails

- Fail-closed by default: non-interactive execution without `--approve --approved-by <operator>` MUST be denied by `ApprovalInteractionHandler` and `PolicyEngine`.
- Enforce `allowedDomains`, `WorkloadSafetyBounds`, and `executionTimeouts`.
- Use `/status` to monitor task progress and `/cancel` for graceful checkpoint-preserving cancellation.
