# APE CLI Reference (`@ape/cli`)

All commands support `--help` and `--json` (structured machine-readable output).

## Foundation & Diagnostics

- `ape init [--json]` — Initialize `.ape/` workspace layout, config, and default security policy.
- `ape doctor [--json]` — Run full operational diagnostics (runtime, layout, policy, memory, tasks, agents, schema compatibility, audit chain, checkpoints).
- `ape version [--json]` — Print CLI and schema versions.

## Application Registry, Discovery & Browser Exploration (P2)

- `ape app add <appId> --name <name> --url <baseUrl> [--env <env>] [--allow-domain <d>] [--json]` — Register an application with target allowlists.
- `ape app list [--json]` — List registered applications.
- `ape app inspect <appId> [--json]` — Inspect application configuration and metadata.
- `ape discover <appId> [--openapi <path>] [--har <path>] [--source <dir>] [--json]` — Run multi-source API, auth, and topology discovery.
- `ape explore <appId> [--url <startUrl>] [--adapter <deterministic|ego-lite|playwright>] [--max-pages <n>] [--json]` — Run policy-guarded read-only browser exploration.

## Journey Intelligence (P3)

- `ape journey analyze <appId> [--json]` — Reconstruct, cluster, deduplicate, and score Canonical Journey IR from discovery evidence.
- `ape journey list <appId> [--json]` — List discovered journeys in the application's Journey Catalog.
- `ape journey inspect <appId> <journeyId> [--json]` — Inspect canonical steps, dynamic values, and business transactions.
- `ape journey validate <appId> [journeyId] [--json]` — Validate Journey IR invariants (engine independence, acyclic dependencies, secret hygiene).

## Workload Modelling, Script Generation & Validation (P5)

- `ape workload create <appId> --name <name> --journey <id> [--vus <n>] [--rps <n>] [--duration <sec>] [--json]` — Create a versioned workload model.
- `ape workload validate <appId> <workloadId> [--json]` — Validate workload distribution, ramp/steady durations, and SLA thresholds.
- `ape generate <appId> --journey <id> --workload <id> --engine <k6|jmeter> [--json]` — Compile deterministic, correlation-gated k6 or Apache JMeter scripts.
- `ape validate <scriptPath> [--json]` — Run static analysis, SHA-256 verification, secret scan, and correlation completeness checks.

## Execution Orchestration (P6)

- `ape run <appId> --script <path> --engine <k6|jmeter> --approved-by <actor> [--mode <local|deterministic>] [--timeout <ms>] [--json]` — Execute a policy-approved load test with bounded concurrency.
- `ape status [runId] [--app <appId>] [--json]` — Inspect run status and execution history.
- `ape cancel <runId> [--json]` — Cancel a queued or running load execution.
- `ape results <runId> [--verify] [--json]` — Inspect parsed execution metrics and verify SHA-256 artifact manifests.

## Performance Intelligence & Reporting (P7)

- `ape baseline set <appId> --run <runId> [--name <label>] [--json]` — Persist an immutable SHA-256 baseline from a completed run.
- `ape baseline list <appId> [--json]` — List baselines for an application.
- `ape analyze <runId> [--app <appId>] [--json]` — Analyze percentiles, bottlenecks, capacity/saturation, anomalies, trends, forecast, and structured RCA.
- `ape compare <baselineId> <candidateRunId> --app <appId> [--json]` — Compare candidate run against a baseline to detect regressions.
- `ape report <runId> [--app <appId>] [--baseline <baselineId>] [--json]` — Generate structured Markdown + JSON performance engineering reports.

## Multi-Agent Orchestration, Tasks, Agents & Memory (P0–P1)

- `ape orchestrate "<objective>" [--app <appId>] [--url <url>] [--capabilities <c1,c2>] [--json]` — Execute dynamic multi-agent orchestration.
- `ape orchestrate <status|inspect|history|resume> <orchestrationId> [--approve-all] [--approved-by <actor>] [--json]` — Inspect or resume durable orchestrations.
- `ape agent list [--json]` / `ape agent inspect <agentId> [--json]` / `ape agent capabilities <agentId> [--json]` — Inspect registered specialist agents.
- `ape task list [--json]` / `ape task inspect <taskId> [--json]` / `ape task graph <orchestrationId> [--json]` — Inspect task states and DAG topologies.
- `ape memory inspect [--app <appId>] [--category <cat>] [--json]` — Inspect local durable knowledge under `.ape/memory/`.
