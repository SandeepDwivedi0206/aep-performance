# `/ape-api-agent` — API Discovery & 8-Category Safe Verification

> **Runtime Note:** Cursor is an optional operator/developer interface. This command delegates to the canonical APE `/api-agent` runtime command, which runs independently via `@ape/cli`.

## Objective

Construct a deduplicated API inventory and run risk-classified verification (`/api-agent`) across all 8 categories:

1. `authentication`
2. `reachability`
3. `http_status`
4. `response_schema`
5. `required_parameters`
6. `dependency`
7. `error_handling`
8. `read_only_functional`

## Canonical CLI / Runtime Command

```bash
ape exec "/api-agent --app <appId> --verify --read-only"
# For approved mutating endpoint verification:
ape exec "/api-agent --app <appId> --verify --approve --approved-by <operator>"
```

## Guardrails

- Read-only endpoints are verified safely within `allowedDomains`.
- Mutating endpoints (`POST`, `PUT`, `PATCH`, `DELETE`) remain `blocked` or `needs_approval` until explicitly authorized with `--approve --approved-by <operator>`.
- Capability invoked: `api-intelligence`.
