# `/ape-data` — Test-Data Intelligence & Per-VU Dataset Generation

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-data` command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-data --app <appId> --journey <journeyId> --vus <n>"
```

## Guardrails

- Classifies parameters into `static_config`, `authentication`, `business_test_data`, and `runtime_generated`.
- Never writes plaintext credentials or tokens into CSV datasets or JMX plans.
- Enforces per-VU uniqueness and collision prevention checks.
