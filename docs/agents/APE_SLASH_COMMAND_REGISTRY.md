# APE Slash Command Registry Reference

**Registry Implementation:** `AgentCommandRegistry` (`packages/runtime/src/command-registry.ts`)
**Schema Contract:** `SlashCommandDefinitionSchema` (`packages/shared/src/runtime-contracts.ts`)
**Registry Version:** `REGISTRY_VERSION = '1.0.0'`
**Total Built-In Commands:** 19

---

## 1. Registry Architecture & Validation

`AgentCommandRegistry` is the single versioned source of truth for all APE slash commands across `interactive`, `non_interactive`, and `cursor` modes:

- Every command definition is validated against `SlashCommandDefinitionSchema` (`version`, `name`, `aliases`, `description`, `usage`, `argumentSchemaDescription`, `requiredContext`, `capabilityMapping`, `policyRequirements`, `approvalRequirements`, `expectedOutput`, `timeoutMs`, `supportedModes`).
- Every built-in command registers a dedicated Zod-backed `CommandArgValidator` validating application identifiers (`SafeIdentifierSchema`), URLs, positive integer VU/step counts, duration strings (`^\d+(?:ms|s|sec|secs|m|min|mins|h|hr|hrs)?$`), output formats (`text`, `json`, `markdown`), subcommands, and approval attribution (`--approve` requires `--approved-by <operator>`).
- Extension commands may be registered via `registry.register(definition, validator)` without overwriting built-in commands or colliding with built-in aliases.
- Note: In `ape interactive`, `/resume <orchestrationId> [--approve-by <operator>]` and `/exit` / `/quit` are handled directly as shell control commands by `interactive-shell.ts`.

---

## 2. Complete Reference Table (All 19 Built-In Commands)

| Command              | Aliases                    | Required Context           | Capability Mapping                                                                                                                                                                                                                               | Policy Requirements                                                                                     | Approval      | Timeout | Modes |
| -------------------- | -------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ------------- | ------- | ----- |
| `/help`              | `h`, `?`                   | `none`                     | _(control)_                                                                                                                                                                                                                                      | _(none)_                                                                                                | `none`        | 10s     | all   |
| `/app`               | `application`              | `workspace`                | _(control)_                                                                                                                                                                                                                                      | `allowedDomains`                                                                                        | `none`        | 15s     | all   |
| `/credentials`       | `creds`, `cred`            | `workspace`                | _(control)_                                                                                                                                                                                                                                      | `secretRedaction`, `localSecretVault`                                                                   | `none`        | 15s     | all   |
| `/explore`           | `discover`                 | `workspace`, `application` | `application-discovery`, `browser-exploration`, `application-topology`                                                                                                                                                                           | `allowedDomains`, `readOnlyDefault`, `executionTimeouts`                                                | `none`        | 120s    | all   |
| `/auth-agent`        | `auth`                     | `workspace`, `application` | `auth-discovery`                                                                                                                                                                                                                                 | `allowedDomains`, `readOnlyDefault`, `secretRedaction`                                                  | `none`        | 90s     | all   |
| `/api-agent`         | `api`                      | `workspace`, `application` | `api-intelligence`                                                                                                                                                                                                                               | `allowedDomains`, `readOnlyDefault`, `approvalRequiredActions`                                          | `conditional` | 120s    | all   |
| `/journey-agent`     | `journey`                  | `workspace`, `application` | `journey-intelligence`                                                                                                                                                                                                                           | `readOnlyDefault`                                                                                       | `none`        | 90s     | all   |
| `/correlation-agent` | `correlation`, `correlate` | `workspace`, `application` | `correlation-analysis`, `parameterization`, `test-data-intelligence`                                                                                                                                                                             | `secretRedaction`                                                                                       | `none`        | 90s     | all   |
| `/workload-agent`    | `workload`                 | `workspace`, `application` | `workload-modelling`                                                                                                                                                                                                                             | `workloadSafetyBounds`                                                                                  | `none`        | 60s     | all   |
| `/load-agent`        | `load`                     | `workspace`, `application` | `script-generation`, `script-validation`, `load-execution`                                                                                                                                                                                       | `allowedDomains`, `approvalRequiredActions`, `workloadSafetyBounds`, `executionTimeouts`                | `conditional` | 300s    | all   |
| `/stress-agent`      | `stress`                   | `workspace`, `application` | `workload-modelling`, `script-generation`, `load-execution`                                                                                                                                                                                      | `allowedDomains`, `approvalRequiredActions`, `workloadSafetyBounds`, `executionTimeouts`                | `always`      | 600s    | all   |
| `/spike-agent`       | `spike`                    | `workspace`, `application` | `workload-modelling`, `script-generation`, `load-execution`                                                                                                                                                                                      | `allowedDomains`, `approvalRequiredActions`, `workloadSafetyBounds`, `executionTimeouts`                | `always`      | 300s    | all   |
| `/endurance-agent`   | `endurance`, `soak`        | `workspace`, `application` | `workload-modelling`, `script-generation`, `load-execution`                                                                                                                                                                                      | `allowedDomains`, `approvalRequiredActions`, `workloadSafetyBounds`, `executionTimeouts`                | `always`      | 900s    | all   |
| `/performance-agent` | `perf`, `analyze`          | `workspace`, `application` | `performance-analysis`, `bottleneck-analysis`, `capacity-engineering`, `regression-intelligence`                                                                                                                                                 | _(none)_                                                                                                | `none`        | 90s     | all   |
| `/rca-agent`         | `rca`                      | `workspace`, `application` | `root-cause-analysis`                                                                                                                                                                                                                            | _(none)_                                                                                                | `none`        | 90s     | all   |
| `/report`            | `reports`                  | `workspace`, `application` | `performance-analysis`, `root-cause-analysis`                                                                                                                                                                                                    | `secretRedaction`                                                                                       | `none`        | 90s     | all   |
| `/status`            | `st`                       | `workspace`                | _(control)_                                                                                                                                                                                                                                      | _(none)_                                                                                                | `none`        | 15s     | all   |
| `/cancel`            | `stop`, `abort`            | `workspace`                | _(control)_                                                                                                                                                                                                                                      | _(none)_                                                                                                | `none`        | 30s     | all   |
| `/ape`               | `auto`, `orchestrate`      | `workspace`                | `application-discovery`, `browser-exploration`, `auth-discovery`, `api-intelligence`, `journey-intelligence`, `correlation-analysis`, `workload-modelling`, `script-generation`, `load-execution`, `performance-analysis`, `root-cause-analysis` | `allowedDomains`, `readOnlyDefault`, `approvalRequiredActions`, `delegationLimits`, `executionTimeouts` | `conditional` | 900s    | all   |

_Supported modes (`all`): `['interactive', 'non_interactive', 'cursor']`._

---

## 3. Detailed Command Specifications

### 1. `/help` (`h`, `?`)

- **Description:** Display available APE slash commands, usage syntax, and capability mappings.
- **Usage:** `/help [command]`
- **Argument Schema:** Optional single command name or alias (max 1 positional arg); optional `--format <text|json|markdown>`.
- **Expected Output:** Structured command reference table or detailed help for one command.

### 2. `/app` (`application`)

- **Description:** Register, list, select, or inspect target applications in the local APE registry.
- **Usage:** `/app <add|list|select|inspect> [id] [--url <baseUrl>] [--env <environment>]`
- **Argument Schema:** Subcommand `add` (requires `SafeIdentifier` id and valid `http(s)` `--url`), `list`, `select <id>`, or `inspect <id>`.
- **Expected Output:** Application registry listing, active selection confirmation, or configuration view.

### 3. `/credentials` (`creds`, `cred`)

- **Description:** Manage secure credential profiles via `LocalSecretProvider` without storing raw secrets in memory.
- **Usage:** `/credentials <configure|check|rotate|delete|list> [profileName] [--key <ref>]`
- **Argument Schema:** Subcommand `configure <profile>`, `check <profile>`, `rotate <profile>`, `delete <profile>`, or `list`. Profile name validated by `SafeIdentifierSchema`.
- **Expected Output:** Credential profile metadata and masked availability report (never raw values).

### 4. `/explore` (`discover`)

- **Description:** Run autonomous read-only browser and HTTP exploration to map routes, assets, and API surfaces.
- **Usage:** `/explore [url] [--app <id>] [--max-pages <n>] [--max-depth <n>]`
- **Argument Schema:** Optional valid `http(s)` URL; positive integer `--max-pages` and `--max-depth`.
- **Expected Output:** Exploration coverage summary, discovered pages, and observed API endpoints.

### 5. `/auth-agent` (`auth`)

- **Description:** Analyze authentication flows, token lifecycles, refresh dependencies, and API auth correlation.
- **Usage:** `/auth-agent [--app <id>] [--profile <credentialProfile>]`
- **Argument Schema:** Optional `--app <id>` and `--profile <credentialProfile>` (`SafeIdentifierSchema`).
- **Expected Output:** Authentication intelligence report with redacted token lifecycle map and persisted `AuthenticationProfile`.

### 6. `/api-agent` (`api`)

- **Description:** Build a deduplicated API inventory and run safe risk-classified 8-category verification.
- **Usage:** `/api-agent [--app <id>] [--verify] [--read-only] [--approve --approved-by <op>]`
- **Argument Schema:** Optional `--app`, `--verify`, `--read-only`; `--approve` requires `--approved-by <operator>`.
- **Expected Output:** Deduplicated API inventory and `ApiVerificationReport` across 8 categories.

### 7. `/journey-agent` (`journey`)

- **Description:** Discover critical business user journeys and synthesize structured Journey IR models.
- **Usage:** `/journey-agent [focus] [--app <id>]`
- **Argument Schema:** Optional journey focus text and `--app <id>`.
- **Expected Output:** Structured Journey IR definitions with step dependencies and think times.

### 8. `/correlation-agent` (`correlation`, `correlate`)

- **Description:** Plan dynamic token, session, CSRF, and entity ID correlations plus parameterization rules.
- **Usage:** `/correlation-agent [--app <id>] [--journey <journeyId>]`
- **Argument Schema:** Optional `--app <id>` and `--journey <journeyId>` (`SafeIdentifierSchema`).
- **Expected Output:** Correlation plan with extractor/injector bindings and test-data schemas.

### 9. `/workload-agent` (`workload`)

- **Description:** Model Load, Stress, Spike, and Endurance workloads with SLA thresholds and safety bounds.
- **Usage:** `/workload-agent [--app <id>] [--type <load|stress|spike|endurance>] [--vus <n>] [--duration <dur>]`
- **Argument Schema:** Optional `--type` (`load`, `stress`, `spike`, `endurance`), positive integer `--vus`/`--max-vus`/`--step`, and duration string `--duration`.
- **Expected Output:** Validated workload model with stage profiles, SLAs, and safety caps.

### 10. `/load-agent` (`load`)

- **Description:** Generate, validate, and execute an approved load test script against the target application.
- **Usage:** `/load-agent [--app <id>] [--vus <n>] [--duration <dur>] [--tool <k6|jmeter>] [--approve --approved-by <op>]`
- **Argument Schema:** Positive integer `--vus`, duration `--duration`, `--tool`, and `--approve --approved-by <operator>` for execution.
- **Expected Output:** Generated/validated load script and normalized execution metrics summary.

### 11. `/stress-agent` (`stress`)

- **Description:** Execute an approved stepped stress test within explicit maximum escalation bounds.
- **Usage:** `/stress-agent [--app <id>] [--max-vus <n>] [--step <n>] [--duration <dur>] [--approve --approved-by <op>]`
- **Argument Schema:** Positive integer `--max-vus`, `--step`, duration `--duration`; **always** requires explicit approval.
- **Expected Output:** Stepped stress test results, saturation curve, and breaking-point evidence.

### 12. `/spike-agent` (`spike`)

- **Description:** Execute a controlled traffic spike test to evaluate burst resilience and recovery.
- **Usage:** `/spike-agent [--app <id>] [--vus <n>] [--duration <dur>] [--approve --approved-by <op>]`
- **Argument Schema:** Positive integer `--vus`, duration `--duration`; **always** requires explicit approval.
- **Expected Output:** Spike test metrics, latency burst profile, and recovery time evidence.

### 13. `/endurance-agent` (`endurance`, `soak`)

- **Description:** Execute a sustained endurance/soak test to detect memory leaks and resource drift.
- **Usage:** `/endurance-agent [--app <id>] [--vus <n>] [--duration <dur>] [--approve --approved-by <op>]`
- **Argument Schema:** Positive integer `--vus`, duration `--duration`; **always** requires explicit approval.
- **Expected Output:** Endurance trend analysis, drift indicators, and resource stability summary.

### 14. `/performance-agent` (`perf`, `analyze`)

- **Description:** Analyze performance metrics, check SLA compliance, compare baselines, and detect bottlenecks.
- **Usage:** `/performance-agent [--app <id>] [--run <runId>] [--baseline <baselineId>]`
- **Argument Schema:** Optional `--app`, `--run <runId>`, and `--baseline <baselineId>` (`SafeIdentifierSchema`).
- **Expected Output:** SLA compliance report, bottleneck ranking, and regression deltas.

### 15. `/rca-agent` (`rca`)

- **Description:** Perform epistemic root-cause analysis separating measured facts, inferences, and hypotheses.
- **Usage:** `/rca-agent [--app <id>] [--run <runId>]`
- **Argument Schema:** Optional `--app` and `--run <runId>` (`SafeIdentifierSchema`).
- **Expected Output:** Epistemic RCA findings with measured facts, statistical inferences, falsifiable hypotheses, and falsification criteria.

### 16. `/report` (`reports`)

- **Description:** Generate a consolidated evidence-backed performance engineering report (JSON and Markdown).
- **Usage:** `/report [--app <id>] [--orchestration <id>] [--format <text|json|markdown>]`
- **Argument Schema:** Optional `--app`, `--orchestration <id>`, and `--format`.
- **Expected Output:** `ConsolidatedPerformanceReport` persisted and rendered with strict secret redaction.

### 17. `/status` (`st`)

- **Description:** Inspect active runtime session, selected application context, and orchestration task graph.
- **Usage:** `/status [--orchestration <id>] [--format <text|json>]`
- **Argument Schema:** Optional `--orchestration <id>` and `--format`.
- **Expected Output:** Current session context, active orchestration state, and task counts.

### 18. `/cancel` (`stop`, `abort`)

- **Description:** Gracefully cancel an active orchestration while preserving durable checkpoints.
- **Usage:** `/cancel [orchestrationId] [--reason <text>]`
- **Argument Schema:** Optional orchestration ID (`SafeIdentifierSchema`) and `--reason`.
- **Expected Output:** Cancellation confirmation with preserved checkpoint references.

### 19. `/ape` (`auto`, `orchestrate`)

- **Description:** Autonomous end-to-end performance engineering via Master Orchestrator dynamic multi-agent delegation.
- **Usage:** `/ape <objective> [--app <id>] [--approve --approved-by <op>]`
- **Argument Schema:** High-level performance engineering objective; optional `--app` and `--approve --approved-by <operator>` for approval-gated execution phases.
- **Expected Output:** Dynamic execution plan, multi-agent orchestration trace, and consolidated report.

---

## 4. Cursor Command Mapping (`.cursor/commands/ape*.md`)

Cursor operator commands map directly onto the canonical `@ape/runtime` / `@ape/cli` workflows:

| Cursor Command File                       | Canonical Runtime / CLI Mapping                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `.cursor/commands/ape.md`                 | `/ape` — autonomous end-to-end performance engineering (`ape exec "/ape ..."` / `ape interactive`)        |
| `.cursor/commands/ape-explore.md`         | `/explore` — bounded read-only application & HTTP exploration                                             |
| `.cursor/commands/ape-auth-agent.md`      | `/auth-agent` / `ape auth <analyze\|inspect\|validate>` — authentication intelligence & token correlation |
| `.cursor/commands/ape-api-agent.md`       | `/api-agent` / `ape verify-api` — deduplicated API inventory & 8-category verification                    |
| `.cursor/commands/ape-perf-script.md`     | `/journey-agent`, `/correlation-agent`, `/workload-agent`, script generation (`k6` / `jmeter`)            |
| `.cursor/commands/ape-test-exec.md`       | `/load-agent`, `/stress-agent`, `/spike-agent`, `/endurance-agent` — approval-gated execution             |
| `.cursor/commands/ape-perf-analysis.md`   | `/performance-agent`, `/rca-agent`, `/report` — epistemic analysis & consolidated reporting               |
| `.cursor/commands/ape-security-review.md` | Policy, secret redaction, and security invariant audit                                                    |
| `.cursor/commands/ape-architecture.md`    | Monorepo package DAG and architectural boundary review                                                    |
| `.cursor/commands/ape-agent-dev.md`       | Specialist agent development under `packages/agents/` contracts                                           |
| `.cursor/commands/ape-release-verify.md`  | Full build, typecheck, lint, format, and Vitest release verification                                      |
