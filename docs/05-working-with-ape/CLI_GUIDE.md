# 5.1 CLI Guide

The **Command-Line Interface (CLI)** (`@ape/cli`) is the primary and sole direct user interface of Agentic Performance Engineering (APE). Every capability — from registering an application and exploring its APIs to recording user journeys, generating JMeter or k6 scripts, managing reusable assets, running load tests, and generating HTML reports — is accessible through `ape` commands or the interactive shell (`ape interactive`).

Think of the APE CLI like the cockpit of an airplane: whether you issue a single direct command (`ape discover my-app`) or speak through the interactive shell (`/explore my-app`), every control routes through the same shared flight computer (`createApeRuntime()` and `MasterOrchestratorFacade` in `@ape/runtime`) and the same safety guardrails (`@ape/policy`).

---

## How to Invoke APE

Depending on how APE is installed in your workspace, you can invoke the CLI in two ways:

```bash
# Inside the APE monorepo (recommended during development)
pnpm ape <command> [arguments] [flags]

# When installed globally or linked on PATH
ape <command> [arguments] [flags]
```

To verify your installation and workspace health before running any tests, run:

```bash
pnpm ape --version
pnpm ape --help
pnpm ape doctor
```

---

## Global and Runtime Flags

Global flags can be passed to APE commands to control workspace location, output format, or execution engine selection.

| Flag | Alias | Values / Format | Purpose |
|---|---|---|---|
| `--cwd <dir>` | `--workspace <dir>` | Directory path | Run APE against a specific workspace directory instead of the current working directory. |
| `--json` | — | Boolean flag | Emit structured machine-readable JSON instead of human-friendly formatted text. |
| `--help` | `-h` | Boolean flag | Print command usage help and exit. |
| `--version` | `-v` | Boolean flag | Print the APE CLI version (`0.1.0`) and exit. |
| `--test-mode` | `--deterministic-agents` | Boolean flag | Use deterministic test/development agents instead of live LLM/browser adapters. |
| `--execution-mode <mode>` | — | `local`, `local_k6`, `local_jmeter`, `deterministic` | Select how load execution runs across `@ape/runtime`. |
| `--engine <engine>` | `--tool <engine>` | `k6`, `jmeter` | Select the target load-testing engine. |

### Critical CLI Flag Ordering Rule (`parseArgv` Caveat)

> **Important:** Always place boolean flags such as `--json`, `--approve`, `--overwrite`, `--with-browser`, or `--allow-mutations` **after** positional arguments (for example, `pnpm ape app inspect mock-shop --json` rather than `pnpm ape app inspect --json mock-shop`).

Why? The CLI argument parser (`parseArgv` in `apps/cli/src/cli-runner.ts`) greedily treats the next non-`-` token after any flag as that flag's value. If you write `--json mock-shop`, the parser assigns `"mock-shop"` as the value of `--json` and drops `"mock-shop"` from the positional arguments list, causing a missing-argument error.

```bash
# Correct — positional arguments first, boolean flags at the end
pnpm ape app inspect mock-shop --json
pnpm ape verify-api mock-shop --approve --approved-by qa-lead --json

# Incorrect — boolean flag before positional argument
pnpm ape app inspect --json mock-shop
```

---

## Complete Command Families

APE organizes its CLI commands into logical families that follow the end-to-end performance engineering lifecycle:

| Stage | Command Family | Primary Subcommands | Where to Learn More |
|---|---|---|---|
| **Workspace & Health** | `init`, `doctor`, `config`, `policy`, `memory` | `ape init`, `ape doctor`, `ape config`, `ape policy`, `ape memory` | [4.3 Initial Setup](../04-getting-started/INITIAL_SETUP.md), [4.4 Configuration](../04-getting-started/CONFIGURATION.md) |
| **Applications** | `app` | `ape app add`, `list`, `select`, `inspect` | [5.2 Application Registration](APPLICATION_REGISTRATION.md) |
| **Exploration & API** | `discover`, `explore`, `auth`, `verify-api` | `ape discover`, `ape explore`, `ape auth <analyze\|inspect\|validate>`, `ape verify-api` | [5.3 Application Exploration](APPLICATION_EXPLORATION.md), [5.4 API Discovery](API_DISCOVERY.md) |
| **Journeys & Recording** | `journey`, `record`, `data`, `compile`, `replay` | `ape journey <analyze\|list\|inspect\|validate>`, `ape record`, `ape data`, `ape compile`, `ape replay` | [5.5 User Journey Discovery](USER_JOURNEY_DISCOVERY.md), [5.6 Record and Replay](RECORD_AND_REPLAY.md) |
| **Workloads & Scripts** | `workload`, `generate`, `validate` | `ape workload <create\|validate>`, `ape generate`, `ape validate` | [5.7 Workload Designer](WORKLOAD_DESIGNER.md), [5.8 Script Generation](SCRIPT_GENERATION.md) |
| **Reusable Assets (P14)** | `asset` | `ape asset <list\|show\|validate\|versions\|compare\|register\|import\|approve-import\|activate\|rollback\|deprecate\|run\|runs\|report\|cancel\|resume>` | [5.9 Script Storage and Reuse](SCRIPT_STORAGE_AND_REUSE.md), [5.10 Existing Script Execution](EXISTING_SCRIPT_EXECUTION.md) |
| **Execution & Monitoring** | `run`, `status`, `cancel`, `results` | `ape run`, `ape status`, `ape cancel`, `ape results [--verify]` | [5.11 Test Execution](TEST_EXECUTION.md) |
| **Analysis & Reporting** | `analyze`, `baseline`, `compare`, `report`, `consolidated-report` | `ape analyze`, `ape baseline <set\|list>`, `ape compare`, `ape report`, `ape consolidated-report` | [5.12 Results Analysis](RESULTS_ANALYSIS.md), [9.1 Reporting Overview](../09-reporting-and-analysis/REPORTING_OVERVIEW.md) |
| **Interactive Shell** | `interactive` | `ape interactive` (slash commands & natural language) | See below |

---

## Interactive Shell (`ape interactive`)

If you prefer a guided, conversational workflow instead of memorizing long flags, start the interactive shell:

```bash
pnpm ape interactive
```

Inside `ape interactive`, you can type either **slash commands** (deterministic shortcuts) or **plain-English instructions** (routed through `@ape/runtime` and `MasterOrchestratorFacade`).

### Key Interactive Slash Commands

| Slash Command | Alias / CLI Equivalent | Purpose |
|---|---|---|
| `/ape-record` | `ape record` | Record a user workflow (`ego-lite`, `playwright`, or `controlled-http-recorder`). |
| `/journey-agent` | `/ape-journey` | Build and validate Canonical Journey IR v2.0.0 from a recording. |
| `/correlation-agent` | `/ape-correlate` | Analyze dynamic correlations (cookies, CSRF tokens, JSON IDs, headers). |
| `/ape-data` | `ape data` | Build and validate parameterized CSV test data. |
| `/ape-compile` | `ape compile` | Compile a validated Journey IR into JMeter `.jmx` and/or k6 `.js`. |
| `/ape-replay` | `ape replay` | Run a 1-VU, 1-loop Apache JMeter validation replay. |
| `/load-agent` | `/ape-load` | Plan and run a steady-state load test. |
| `/stress-agent` | — | Plan and run a 4-step ramping stress test. |
| `/spike-agent` | — | Plan and run a sudden traffic spike and recovery test. |
| `/endurance-agent` | `/soak` | Plan and run an extended soak/endurance test with latency-degradation guardrails. |
| `/ape-github` | — | Read-only informational GitHub context (never mutates repositories). |

### Important Default Difference: `ape run` vs `ape interactive`

When executing load tests, keep this subtle default difference in mind:
- Direct CLI **`ape run`** defaults `--mode` to **`deterministic`** (offline synthetic samples) unless you pass `--mode local`.
- Interactive mode (**`ape interactive`**) and **`@ape/runtime`** default execution mode to **`local`** (real JMeter or k6 on your machine).

Always check the printed execution mode in the output summary so you know whether a run used real `local_jmeter` / `local_k6` or `deterministic_local`.

---

## Using `--json` for Automation and Pipelines

Every core APE command supports `--json` (placed after positional arguments) to emit structured output for scripts or CI/CD pipelines.

> Illustrative example — not captured from a real APE execution.

```bash
pnpm ape app list --json
```

```json
{
  "ok": true,
  "applications": [
    {
      "appId": "mock-shop",
      "baseUrl": "http://127.0.0.1:4100",
      "environment": "local"
    }
  ]
}
```

---

## Common CLI Tips

1. **Select an active application once:** Run `pnpm ape app select <appId>` so interactive commands know which application you are working on.
2. **Always supply `--approved-by <actor>` for gated actions:** High-risk operations (mutating API verification, approving imported scripts, non-smoke load runs) fail closed without an explicit operator identity.
3. **Never put secrets in CLI flags if avoidable:** Use APE's credential vault or environment variables so passwords and tokens never appear in shell history or logs. See [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md).

---

## Technical Reference

- CLI entry point and argument parser (`parseArgv`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Shared runtime facade (`createApeRuntime`, `MasterOrchestratorFacade`): [`packages/runtime/src/`](../../packages/runtime/src/)
- Centralized security and approval engine: [`packages/policy/src/`](../../packages/policy/src/)
- Full flag-by-flag command reference: [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)

---

## Related Chapters

- [4.3 Initial Setup](../04-getting-started/INITIAL_SETUP.md)
- [5.2 Application Registration](APPLICATION_REGISTRATION.md)
- [11.2 CLI Errors](../11-troubleshooting/CLI_ERRORS.md)
- [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)
