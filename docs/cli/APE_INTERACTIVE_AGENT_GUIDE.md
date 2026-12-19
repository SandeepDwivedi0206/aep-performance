# APE Interactive Agent & CLI Guide

**CLI Package:** `@ape/cli` (`apps/cli/`)
**Runtime Engine:** `@ape/runtime` (`createApeRuntime`)

---

## 1. Launching the Interactive Terminal

Start an interactive APE session from any initialized workspace:

```bash
ape interactive
```

Optional startup flags:

- `--session <sessionId>`: Attach to or create a named persistent session (defaults to `interactive-<random>`).
- `--app <appId>`: Pre-select an active target application for the session.
- `--workspace <dir>` / `--cwd <dir>`: Target a specific APE workspace directory.

On startup, `runInteractiveTerminal` (`apps/cli/src/interactive-shell.ts`):

1. Initializes `@ape/runtime` in `interactive` mode with an interactive approval prompt callback.
2. Subscribes to `RuntimeEventStream` for real-time agent and orchestrator progress output.
3. Checks `MasterSupervisor.listOrchestrations()` and lists up to 3 resumable orchestrations (`paused_for_approval`, `running`, `blocked`) if any exist.

### Dynamic Prompt

The terminal prompt reflects your active session context:

- No application selected: `ape> `
- Active application selected: `ape(<appId>)> `

---

## 2. Session Context Persistence

Sessions are durably stored under `.ape/state/sessions/<sessionId>.json` by `SessionManager` (`RuntimeSessionStateSchema`):

- `activeApplicationId`: Persisted across commands so you do not need to repeat `--app <id>`.
- `activeCredentialProfile`: Active credential profile reference name (metadata only).
- `activeOrchestrationId`: Most recent orchestration ID for `/status` and `/cancel`.
- `environment`: Active target environment (`local`, `development`, `staging`, `testing`, `production`).
- `history`: Timestamped command execution log with automatic secret scrubbing (`redactCommandInputForHistory`) so passwords, tokens, and API keys passed on the command line are replaced with `[REDACTED]` before persistence.

---

## 3. Application Registration & Selection (`/app`)

Manage target applications in `config/applications/<id>.json` directly from the prompt:

```text
ape> /app add demo-shop --url http://localhost:3000 --env local
ape> /app list
ape> /app select demo-shop
ape(demo-shop)> /app inspect demo-shop
```

Once selected with `/app select <id>`, the prompt updates to `ape(demo-shop)> ` and all context-dependent commands (`/explore`, `/auth-agent`, `/api-agent`, `/journey-agent`, `/correlation-agent`, `/workload-agent`, `/load-agent`, `/report`, `/ape`) automatically target `demo-shop`.

---

## 4. Secure Credential Management (`/credentials`)

Manage credentials through `LocalSecretProvider` (`.ape/.secrets.local.json`) and metadata profiles (`.ape/state/credential-profiles/<profileName>.json`):

```text
ape(demo-shop)> /credentials configure demo-auth --app demo-shop --method bearer --token <secret>
ape(demo-shop)> /credentials check demo-auth
ape(demo-shop)> /credentials rotate demo-auth token <new-secret>
ape(demo-shop)> /credentials list
ape(demo-shop)> /credentials delete demo-auth
```

Security guarantees:

- Raw secret values are written **only** to the git-ignored local vault (`.ape/.secrets.local.json`) or read from environment variables.
- Profile files store only `SecretReference` metadata (`source: 'local_vault_ref' | 'env'`, `key`, `required`).
- `/credentials check` returns availability status and masked previews only — never raw values.
- Session history automatically redacts `--password`, `--token`, `--client-secret`, `--secret`, `--api-key`, `--value`, and positional `<newValue>` in `/credentials rotate`.

---

## 5. Slash Commands & Natural-Language Instructions

The interactive shell accepts both **explicit slash commands** and **natural-language instructions**, both parsed deterministically by `NaturalLanguageIntentParser` and dispatched by `CommandRouter`:

```text
# Explicit slash commands
ape(demo-shop)> /help
ape(demo-shop)> /explore --max-pages 15 --max-depth 2
ape(demo-shop)> /auth-agent --profile demo-auth
ape(demo-shop)> /api-agent --verify --read-only
ape(demo-shop)> /journey-agent
ape(demo-shop)> /correlation-agent
ape(demo-shop)> /workload-agent --type load --vus 10 --duration 30s
ape(demo-shop)> /load-agent --vus 10 --duration 30s --tool k6
ape(demo-shop)> /performance-agent
ape(demo-shop)> /rca-agent
ape(demo-shop)> /report

# Natural-language instructions
ape(demo-shop)> explore the application and find all APIs
ape(demo-shop)> analyze authentication and token refresh flow
ape(demo-shop)> run a load test with 20 virtual users for 2 minutes
ape(demo-shop)> diagnose why checkout is slow
ape(demo-shop)> generate a consolidated performance report
ape(demo-shop)> complete performance engineering for demo-shop
```

---

## 6. Live Event Streaming & Execution Plan Visibility

While commands and orchestrations run, `RuntimeEventStream` streams redacted live progress events directly to the terminal:

```text
  [orchestrator] Starting orchestration "orch-..."
  [plan] Execution Plan: ... (N tasks across M waves)
  [agent:live-discovery-agent] Starting discovery for task ...
  [progress:live-discovery-agent] Exploring "demo-shop" at http://localhost:3000 (read-only)
  [done:live-discovery-agent] Discovered 12 endpoint(s) across 4 page(s) for "demo-shop"
  [approval] Approval requested (medium) for action "execute_load_test": ...
  [orchestrator] Orchestration "orch-..." completed
```

Before executing multi-step plans, `ExecutionPlanPresenter` computes topological task dependency waves (`TaskGraph.topologicalSort`) and exposes:

- Task IDs, titles, required capabilities, and assigned specialist agents.
- Dependency links (`root` vs `depends on: [...]`).
- Policy badges (`READ-ONLY`, `MUTATING`, `APPROVAL REQUIRED`, `APPROVED:<operator>`).
- Missing capability warnings when no registered agent satisfies a capability.

---

## 7. Interactive Approvals

When a task requires human authorization (e.g., mutating API verification, load/stress/spike/endurance execution, or `/ape` reaching an approval-gated phase), `ApprovalInteractionHandler` invokes the interactive terminal prompt:

```text
=== Approval Required (MEDIUM) ===
  Action:  execute_load_test
  Summary: Execute load test against "demo-shop" (http://localhost:3000) with 10 VUs
  Target:  http://localhost:3000
Approve this action? [y/N] y
Operator name [your-username]: alice
```

- Answering `n` or pressing Enter denies the action safely (fail-closed).
- High-risk and critical actions require a non-empty operator identity (`approvedBy`).
- All approval requests and decisions are recorded in the `ApprovalInteractionHandler` ledger and emitted to `RuntimeEventStream`.

---

## 8. Safe Cancellation (`Ctrl+C`), `/cancel`, `/resume`, and `/exit`

- **Active orchestration running + `Ctrl+C`**: `interactive-shell.ts` traps `SIGINT`, calls `runtime.facade.cancelOrchestration(activeOrchId, 'Interrupted by operator (Ctrl+C)', sessionId)`, preserves durable task checkpoints under `.ape/state/checkpoints/`, and returns you cleanly to the prompt.
- **Idle prompt + `Ctrl+C`**: Cleanly exits the interactive session and disposes the runtime.
- **`/cancel [orchestrationId] [--reason <text>]`**: Explicitly cancels an active orchestration while preserving checkpoints.
- **`/resume <orchestrationId> [--approve-by <operator>]`**: Resumes a `paused_for_approval`, `blocked`, or interrupted orchestration from its last saved checkpoint.
- **`/exit` or `/quit`**: Closes the shell and disposes the runtime.

---

## 9. Non-Interactive CLI Parity & `--json` Output Mode

Every interactive workflow has full non-interactive CLI parity through the same `@ape/runtime` engine (`apps/cli/src/commands/p10-commands.ts`), suitable for scripts and CI/CD pipelines:

| Command                                                                                                  | Purpose                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ape exec "<slash-command-or-nl>" [--app <id>] [--session <id>] [--approve --approved-by <op>] [--json]` | Execute any slash command or natural-language instruction non-interactively via `createApeRuntime`.              |
| `ape auth analyze <appId> [--har <path>] [--openapi <path>] [--env <env>] [--profile <name>] [--json]`   | Run authentication intelligence and persist a sanitized `AuthenticationProfile`.                                 |
| `ape auth inspect <appId> [--json]`                                                                      | Inspect the persisted `AuthenticationProfile` for an application.                                                |
| `ape auth validate <appId> [--json]`                                                                     | Validate schema compliance, zero-secret cleanliness, and credential availability for an `AuthenticationProfile`. |
| `ape app add <id> --name <name> --url <baseUrl> [--env <env>] [--allowed-domain <domain>]`               | Register an application in `config/applications/`.                                                               |
| `ape app select <appId> [--session <id>] [--json]`                                                       | Set the active application for a persistent session.                                                             |
| `ape app inspect <appId> [--json]`                                                                       | Inspect registered application configuration.                                                                    |
| `ape credentials <configure\|check\|rotate\|delete\|list> [profileName] [options] [--json]`              | Manage credential profiles and `LocalSecretProvider` vault references.                                           |
| `ape verify-api <appId> [--approve --approved-by <op>] [--json]`                                         | Run risk-classified 8-category API verification (`--approve --approved-by` required for mutating endpoints).     |
| `ape consolidated-report <appId> [--orchestration <id>] [--json]`                                        | Build and persist the `ConsolidatedPerformanceReport` (JSON + Markdown).                                         |

### Fail-Closed Non-Interactive Approvals

In non-interactive mode (`ape exec`, `ape verify-api`, etc.), `ApprovalInteractionHandler` **always fails closed** unless both `--approve` and `--approved-by <operator>` are explicitly supplied.

### Structured `--json` Mode & Exit Codes

Pass `--json` to any supported command to receive strict, secret-redacted JSON rendered via `OutputRenderer`. Exit codes are standardized across `@ape/cli`:

- `0` (`EXIT_SUCCESS`): Command completed (or cancelled cleanly).
- `1` (`EXIT_OPERATIONAL_ERROR`): Runtime error, policy violation, blocked execution, or approval required.
- `2` (`EXIT_USAGE_ERROR`): Invalid arguments, missing flags, or schema validation failure (`validation_error`).
