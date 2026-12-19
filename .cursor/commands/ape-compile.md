# `/ape-compile` — Deterministic JMeter & k6 Script Compiler

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-compile` command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-compile --app <appId> --journey <journeyId> --engine <jmeter|k6> --vus <n> --loops <n>"
```

## Guardrails

- Compiles ONLY deterministically validated Canonical Journey IR + approved `CorrelationPlan` + clean `TestDataPlan`.
- Refuses compilation if Journey IR has missing dependencies, unresolved dynamic values, or unapproved high-impact correlations.
- Produces byte-identical JMeter 5.6.3 JMX XML and k6 parity JavaScript with full traceability and SHA-256 manifests.
