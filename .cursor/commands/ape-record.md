# `/ape-record` — Intelligent Browser Workflow Recording

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-record` command (`@ape/cli`).

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-record [url] --app <appId> --workflow <name> [--engine ego-lite|playwright|controlled-http-recorder]"
```

## Guardrails

- Target must be authorized in `ApplicationRegistry` and `PolicyEngine` (`allowedDomains`, non-production, SSRF-safe).
- Secrets (passwords, Bearer/JWT tokens, cookies, API keys) are redacted BEFORE persistence.
- Artifacts are stored non-destructively under `artifacts/recordings/<appId>/<recordingId>/` with SHA-256 `capture-manifest.json` and `capture-diagnostics.json`.
