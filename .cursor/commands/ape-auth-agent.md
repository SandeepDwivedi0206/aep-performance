# `/ape-auth-agent` — Authentication Intelligence & Token Correlation

> **Runtime Note:** Cursor is an optional operator/developer interface. This command delegates to the canonical APE `/auth-agent` runtime command, which runs independently via `@ape/cli`.

## Objective

Inspect login flows, session cookies, OAuth/JWT token lifecycles, refresh endpoints, and protected API authentication dependencies (`/auth-agent`).

## Canonical CLI / Runtime Command

```bash
ape exec "/auth-agent --app <appId> [--profile <credentialProfile>]"
# Check credential availability first (never prints raw values):
ape exec "/credentials check <credentialProfile>"
```

## Guardrails

- Credentials are resolved exclusively via `LocalSecretProvider` (`.ape/.secrets.local.json` or environment references).
- Raw tokens, passwords, cookies, and authorization headers must never be written to `.ape/memory/`, logs, or terminal output.
- Capability invoked: `auth-discovery`.
