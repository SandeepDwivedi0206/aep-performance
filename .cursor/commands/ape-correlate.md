# `/ape-correlate` — Dynamic Value Correlation Intelligence

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-correlate` (`/correlation-agent`) command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-correlate --app <appId> --journey <journeyId>"
```

## Guardrails

- Models all 8 correlation fields (producer, location, consumer, target, extractor, replacement, scope, validation rule).
- Never auto-accepts low-confidence or unresolved high-impact correlations; flags them for explicit operator approval and blocks unsafe compilation.
