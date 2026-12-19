# `/ape-report` — Consolidated P13 Evidence & Provenance Report

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-report` (`/report`) command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-report --app <appId> [--format json|markdown]"
```

## Guardrails

- Produces JSON + Markdown consolidated reports with SHA-256 artifact checksums and explicit 4-category provenance separation: Recorded Facts, AI-Generated Inferences, Deterministic Validation Results, and Actual Execution Evidence.
