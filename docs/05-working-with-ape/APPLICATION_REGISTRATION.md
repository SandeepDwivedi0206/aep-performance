# 5.2 Application Registration

Before APE can explore an application, verify its APIs, or run a load test against it, you must register the application in your local workspace.

---

## 1. What Is This Feature?

**Application Registration** (`ape app add`) creates a structured profile for a target web application or API service and saves it as a local JSON file under `config/applications/<appId>.json`.

Each registered profile records:
- A unique identifier (`appId`, such as `mock-shop`)
- The target base URL (`--url`, such as `http://127.0.0.1:4100`)
- The environment classification (`local`, `development`, `staging`, `testing`, or `production`)
- Allowed target domains (`--allowed-domains`), mutation permissions (`--allow-mutations`), optional tags, and optional discovery hints (`--openapi`, `--har`, `--source`).

---

## 2. Why Do We Need It?

Think of Application Registration like adding a contact to an authorized visitor list before letting them into a secure building:

- **Safety by default:** APE will never fire HTTP probes or load traffic at an arbitrary URL off the internet. Registering an application binds every subsequent command to a known base URL, environment tier, and domain allowlist.
- **No repeated typing:** Once registered, you pass a short `<appId>` (or select it once with `ape app select <appId>`) instead of re-entering URLs, OpenAPI paths, and environment flags on every command.
- **Clean artifact isolation:** Every discovery bundle, journey, generated script, run result, and report is organized neatly under `artifacts/<appId>/` and `performance-tests/<appId>/`.

---

## 3. How Does It Work?

1. You run `ape app add <appId> --url <baseUrl>` with optional metadata and discovery input paths.
2. APE validates the application ID, parses the base URL, and checks every domain in `--allowed-domains` (and the base URL's host) against your workspace security policy (`config/policies/default-policy.json`).
3. If the target is permitted by policy (and no conflicting `<appId>` exists unless `--overwrite` is supplied), APE writes the validated profile atomically to `config/applications/<appId>.json`.
4. You can then list all registered apps (`ape app list`), inspect a specific app (`ape app inspect <appId>`), or set the active app for your session (`ape app select <appId>`).

---

## 4. How Does APE Implement It?

- **Storage:** Each application profile is stored as a schema-validated JSON file at `config/applications/<appId>.json`.
- **Policy Enforcement:** Before saving, `@ape/policy` checks that any `--allowed-domains` entries are already permitted by `config/policies/default-policy.json`. Registering an app cannot expand your workspace's security boundary.
- **Environment Protection:** Marking an application as `--env production` triggers APE's production guard (`blockProductionTargetsByDefault: true` in the default policy), preventing accidental load tests against live customer systems.
- **Session Context:** `ape app select <appId> [--session <id>]` records the active application in local session state so interactive commands automatically target it.

### Technical Reference

- CLI command handler (`app add`, `app list`, `app select`, `app inspect`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Default workspace security policy: [`config/policies/default-policy.json`](../../config/policies/default-policy.json)
- Application profile storage directory: `config/applications/<appId>.json`
- Shared schema definitions: [`packages/shared/src/`](../../packages/shared/src/)

---

## 5. How Can a User Use It?

### Register a New Application

```bash
pnpm ape app add <appId> --url <baseUrl> \
  [--name <name>] \
  [--description <text>] \
  [--env local|development|staging|testing|production] \
  [--allowed-domains <d1,d2>] \
  [--allow-mutations] \
  [--tags <t1,t2>] \
  [--openapi <path>] \
  [--har <p1,p2>] \
  [--source <dir>] \
  [--overwrite] \
  [--json]
```

### Manage Registered Applications

```bash
# List all registered applications
pnpm ape app list

# Inspect a single application's saved profile
pnpm ape app inspect <appId>

# Select an application as the active target for your session
pnpm ape app select <appId> [--session <id>]
```

> **Remember the CLI flag rule:** Place boolean flags like `--allow-mutations`, `--overwrite`, and `--json` **after** positional arguments (`<appId>`).

---

## 6. Example Scenario

Suppose you are testing a local e-commerce demo running on `http://127.0.0.1:4100` that includes an OpenAPI specification at `fixtures/mock-shop/openapi.json`.

```bash
# 1. Register the application
pnpm ape app add mock-shop \
  --url http://127.0.0.1:4100 \
  --name "Mock Shop Local" \
  --description "Local e-commerce storefront for load testing" \
  --env local \
  --allowed-domains 127.0.0.1,localhost \
  --tags ecommerce,demo \
  --openapi fixtures/mock-shop/openapi.json

# 2. Verify it appears in the list
pnpm ape app list

# 3. Inspect its full configuration
pnpm ape app inspect mock-shop

# 4. Select it as the active application
pnpm ape app select mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Application registered: mock-shop
Profile saved to: config/applications/mock-shop.json
Base URL: http://127.0.0.1:4100
Environment: local
Allowed domains: 127.0.0.1, localhost
```

A new JSON file now exists at `config/applications/mock-shop.json`. All subsequent commands (`ape discover mock-shop`, `ape verify-api mock-shop`, `ape workload create mock-shop`, `ape run mock-shop`) will load this profile automatically.

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Domain not allowed by policy** | A host in `--url` or `--allowed-domains` is not permitted in `config/policies/default-policy.json`. | Add the authorized non-production domain to `config/policies/default-policy.json` first, then re-run `ape app add`. |
| **Application already exists** | `config/applications/<appId>.json` already exists. | Pass `--overwrite` to update the existing profile, or choose a new `<appId>`. |
| **Missing `<appId>` positional argument** | A boolean flag (such as `--json` or `--overwrite`) was placed before `<appId>`. | Move boolean flags to the end of the command. |
| **Invalid environment value** | `--env` was set to an unsupported string (e.g., `qa` or `uat`). | Use one of the five supported values: `local`, `development`, `staging`, `testing`, or `production`. |

---

## 9. Limitations

- **Policy ceiling cannot be overridden per app:** `--allowed-domains` can narrow or mirror domains allowed by `config/policies/default-policy.json`, but it can never authorize a domain blocked by the workspace policy.
- **No plaintext secrets in profiles:** Application profiles must never store passwords, API keys, or bearer tokens. Use APE's credential vault or environment variables instead (see [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md)).
- **OpenAPI hint must be JSON:** If you attach `--openapi <path>`, the file must be OpenAPI 3.x or Swagger 2.0 in **JSON** format (YAML is not supported).

---

## 10. Related Capabilities

- [4.4 Configuration](../04-getting-started/CONFIGURATION.md) — Editing `config/policies/default-policy.json`
- [4.5 First Application](../04-getting-started/FIRST_APPLICATION.md) — Guided walkthrough for beginners
- [5.3 Application Exploration](APPLICATION_EXPLORATION.md) — Discovering endpoints and topology from a registered app
- [10.2 Target Authorization](../10-security-and-reliability/TARGET_AUTHORIZATION.md) — How domain allowlists and SSRF checks protect targets
