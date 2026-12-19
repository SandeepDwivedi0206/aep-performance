# `/ape-load` — Approval-Gated Load Execution

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-load` (`/load-agent`) command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-load --app <appId> --vus <n> --duration <dur> --tool jmeter --approve --approved-by <operator>"
```

## Guardrails

- Load execution is hard-blocked until (1) one-user replay validation passes for the exact compiled script SHA-256 AND (2) the operator grants explicit approval.
- Never executes against production or unauthorized external targets.
