# `/ape-replay` — Deterministic One-User Replay Validation

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-replay` command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-replay --app <appId> --journey <journeyId> --script <path/to/plan.jmx>"
```

## Guardrails

- Executes a real 1-VU, 1-iteration replay via Apache JMeter 5.6.3 (fails closed if JMeter binary is unavailable).
- Validates authorization, authentication, dynamic correlation extraction/substitution, step ordering, and business assertions.
- Emits signed `replay-report.json` + `replay-report.md` required by the hard load execution gate.
