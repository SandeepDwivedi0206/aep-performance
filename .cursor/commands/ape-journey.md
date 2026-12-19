# `/ape-journey` — Canonical Journey IR Reconstruction & Validation

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-journey` (`/journey-agent`) command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-journey --app <appId>"
```

## Guardrails

- Never compiles directly from raw HAR or raw network events.
- Emits Canonical Journey IR v2.0.0 with full source traceability (`recordingId`, `browserActionIds`, `requestIds`, `responseIds`) and explicit provenance separation.
