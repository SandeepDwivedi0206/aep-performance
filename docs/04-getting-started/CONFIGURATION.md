# 4.4 Configuration

APE keeps all configuration in plain, human-readable JSON files inside your workspace plus a small set of well-defined environment variables. Understanding these files gives you complete control over security guardrails, allowed domains, load limits, and workspace paths.

---

## 1. Workspace Configuration (`.ape/config.json`)

Created by `pnpm ape init`, `.ape/config.json` tells APE where to find your policy, registered applications, and output artifacts:

```json
{
  "schemaVersion": "1.0.0",
  "projectName": "ape-workspace",
  "createdAt": "2026-12-18T00:00:00.000Z",
  "updatedAt": "2026-12-18T00:00:00.000Z",
  "defaultPolicyPath": "config/policies/default-policy.json",
  "applicationsDir": "config/applications",
  "artifactsDir": "artifacts",
  "logLevel": "info"
}
```

| Field | Default Value | Description |
|---|---|---|
| `defaultPolicyPath` | `config/policies/default-policy.json` | Path to the active security and execution policy |
| `applicationsDir` | `config/applications` | Directory storing registered application profiles |
| `artifactsDir` | `artifacts` | Directory storing generated scripts, run artifacts, and reports |
| `logLevel` | `info` | Structured logging verbosity |

---

## 2. Security and Execution Policy (`config/policies/default-policy.json`)

This is the most important governance file in APE. Every CLI command, interactive shell command, and MCP tool call is checked against it by `PolicyEngine`.

### Key Policy Settings

| Setting | Schema Default / Repo Value | What It Controls |
|---|---|---|
| `id` | `default-local-policy` | Unique policy identifier |
| `allowedDomains` | Schema default: `["localhost", "127.0.0.1"]` (repository file includes 5 entries including `*.local.test` and staging examples) | Explicit host allowlist. Any request to a domain not listed here is blocked. |
| `readOnlyByDefault` | `true` | Prevents mutating or load-generating actions unless explicitly approved |
| `approvalRequiredActions` | `["mutate_data", "execute_load_test", "modify_script_baseline", "external_network_write"]` | Actions that fail closed until a human operator approves them |
| `maxTaskAttempts` | `3` | Maximum retry attempts per failed task |
| `defaultTaskTimeoutMs` | `30000` (30s) | Default timeout for non-load agent tasks |
| `maxTaskTimeoutMs` | `120000` (120s) | Upper timeout bound for standard tasks |
| `maxOrchestrationDurationMs` | `300000` (5 min) | Maximum total orchestration wall-clock budget |
| `maxReplanIterations` | `5` | Maximum dynamic replanning cycles per objective |
| `delegationLimits` | `maxDelegationDepth: 3`, `maxTasksPerPlan: 25`, `maxConcurrentTasks: 4` | Bounds on task graph depth, size, and concurrency |
| `authPolicy` | Schema defaults | Controls authentication inspection and credential handling rules |
| `loadSafetyPolicy` | `maxConcurrentUsers: 100`, `maxRequestRateRps: 200`, `maxTestDurationSeconds: 3600`, `blockProductionTargetsByDefault: true` | Hard safety caps on load tests and production-target protection |

### Adding Your Own Staging Domain

To test a staging server (for example, `staging.mycompany.internal`), add its hostname to `allowedDomains` in `config/policies/default-policy.json`. Never add production domains unless you have explicit organizational authorization and understand the operational impact.

---

## 3. Environment Variables Actually Read by APE

Only the following environment variables are read by APE's codebase:

| Environment Variable | Where Used | Purpose |
|---|---|---|
| `APE_WORKSPACE_ROOT` | CLI, Runtime, MCP server (`.cursor/mcp.json`) | Overrides the workspace root directory |
| `APE_SESSION_ID` | MCP server (`@ape/mcp`) | Associates MCP requests with a specific session ID |
| `APE_VAULT_KEY` | Encrypted local credential vault | Passphrase/key for AES-256-GCM encryption of `.ape/.secrets.local.json`. **Required on Linux/macOS**; optional on Windows (which supports DPAPI). |
| `USER` / `USERNAME` | CLI / Runtime | Fallback default operator name when recording audit/approval attribution |
| `APE_AUTH_*` (and configured secret refs) | Auth & Execution adapters | Ephemeral credential lookup via environment variables when configured |

### Environment Variables NOT Implemented

Do **not** expect the following variables to have any effect:
- `K6_BIN` or `APE_K6_PATH` — **not implemented**. `LocalK6ExecutionAdapter` always invokes `k6` directly from your system `PATH`.
- `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `OLLAMA_HOST` — **not used**. APE has zero LLM vendor SDK dependencies.

---

## 4. Application Profiles (`config/applications/`)

Each registered application is stored as a JSON file under `config/applications/<appId>.json`. You normally create and inspect these via `pnpm ape app add`, `pnpm ape app list`, and `pnpm ape app show` rather than editing them by hand.

---

## Common Configuration Pitfalls

| Pitfall | Effect | Fix |
|---|---|---|
| Target host not in `allowedDomains` | Discovery, verification, and load runs are blocked by `PolicyEngine` | Add the authorized non-production hostname to `allowedDomains` in `config/policies/default-policy.json` |
| Setting `--env prod` on a test target | Blocked by `blockProductionTargetsByDefault: true` | Tag local/staging targets accurately (`--env local`, `--env staging`, `--env qa`) |
| Putting plaintext passwords in `.ape/config.json` or scripts | Rejected by static validation and violates security policy | Store credentials in the encrypted local vault (`pnpm ape credentials`) or `APE_AUTH_*` env vars |

---

> **Technical Reference**
>
> - Workspace config: [`.ape/config.json`](../../.ape/config.json).
> - Default policy: [`config/policies/default-policy.json`](../../config/policies/default-policy.json).
> - Policy schema and enforcement: [`packages/shared/src/`](../../packages/shared/src/) and [`packages/policy/src/`](../../packages/policy/src/).

---

## Related Documentation

- [4.3 Initial Setup](INITIAL_SETUP.md)
- [4.5 First Application](FIRST_APPLICATION.md)
- [10.2 Target Authorization](../10-security-and-reliability/TARGET_AUTHORIZATION.md)
- [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md)
- [12.2 Configuration Reference](../12-reference/CONFIGURATION_REFERENCE.md)
