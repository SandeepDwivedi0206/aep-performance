# `/ape-explore` — Autonomous Read-Only Application Exploration

> **Runtime Note:** Cursor is an optional operator/developer interface. This command delegates directly to the canonical APE `/explore` runtime command, which runs independently via `@ape/cli`.

## Objective

Execute policy-governed, read-only browser and HTTP exploration (`/explore`) to map pages, navigation routes, static assets, and observed API traffic within `allowedDomains`.

## Canonical CLI / Runtime Command

```bash
ape exec "/explore [url] [--app <appId>] [--max-pages <n>] [--max-depth <n>]"
# Or inside interactive runtime:
# /explore https://staging.example.com --app <appId>
```

## Guardrails

- Read-only by default (`PolicyEngine` rejects non-GET/HEAD/OPTIONS mutations unless explicitly approved).
- Target hostname must match configured `allowedDomains`.
- All captured headers, URLs, and cookies are automatically redacted before persistence under `.ape/memory/`.
- Capabilities invoked: `application-discovery`, `browser-exploration`, `application-topology`.
