# 3.5 Execution Lifecycle

This section explains **exactly what happens under the hood** when you execute a performance test via `pnpm ape run` or `pnpm ape asset run` — from the initial security check to the final HTML report.

---

## Before You Read the Diagram

Follow the flowchart from top to bottom. Notice three critical guarantees built into every run:

1. **Policy and approval run first** — if a target is disallowed, tagged as production, exceeds safety caps, or lacks human approval, no engine process is ever spawned.
2. **Secrets stay ephemeral** — credentials are resolved in memory only after policy approval and are cleaned up immediately when the engine exits.
3. **Reporting is mandatory** — every completed run automatically writes a SHA-256 artifact manifest, saves `result-summary.json`, and generates `.html`, `.md`, and `.json` reports.

---

## Execution Workflow Diagram

Source diagram: [`docs/diagrams/EXECUTION_WORKFLOW.mmd`](../diagrams/EXECUTION_WORKFLOW.mmd)

```mermaid
flowchart TD
    Submit["Submit Load Run\n(ape run or ape asset run)"]
    Policy["Policy and Safety Bounds Check\n(Allowlist, Production Block, Max VUs/RPS/Duration, Approval)"]
    Denied["Reject or Pause awaiting_approval"]
    Budget["Calculate Execution Timeout Budget\n(Workload Duration + Engine Startup/Collection + Safety Buffer)"]
    Secrets["Resolve Ephemeral Credentials in Memory\n(Encrypted Local Vault or Environment Variables)"]
    Engine{"Execution Engine and Mode"}

    subgraph K6Path["Local k6 Path"]
        K6Env["Inject Ephemeral Env Vars\ninto Child Process"]
        K6Cmd["Run: k6 run --out json=k6-results.ndjson <script>"]
        K6Parse["Parse NDJSON http_req_duration Points"]
    end

    subgraph JMeterPath["Local Apache JMeter Path"]
        JMProp["Write Sensitive Properties to Temporary\n0600 File (-q), Delete in finally"]
        JMCmd["Run: jmeter -n -t <script> -l jmeter-results.jtl -j .raw-jmeter.log"]
        JMParse["Scrub Log and Parse CSV/XML JTL Samples"]
    end

    subgraph DetPath["Deterministic Local Path (Offline Dev/Test)"]
        DetSim["Generate 40 Deterministic Synthetic Samples\nParsed via Real k6/JMeter Parsers"]
    end

    Manifest["Compute SHA-256 Artifact Manifest\nSave result-summary.json and State Checkpoints"]
    AutoReport["Trigger Mandatory Post-Execution Analysis\nand HTML / Markdown / JSON Reports"]

    Submit --> Policy
    Policy -- "Blocked or Unapproved" --> Denied
    Policy -- "Allowed" --> Budget --> Secrets --> Engine
    Engine -- "local_k6" --> K6Env --> K6Cmd --> K6Parse --> Manifest
    Engine -- "local_jmeter" --> JMProp --> JMCmd --> JMParse --> Manifest
    Engine -- "deterministic_local" --> DetSim --> Manifest
    Manifest --> AutoReport
```

---

## Step-by-Step Breakdown

### 1. Policy and Load Safety Bounds Check

Before touching any load engine, `PolicyEngine` verifies:
- **Target allowlist**: Every target host matches `allowedDomains` in the active policy.
- **Production block**: Applications tagged `prod` are blocked by default (`blockProductionTargetsByDefault: true`).
- **Load safety caps**: Virtual users (`maxConcurrentUsers`, default `100`), request rate (`maxRequestRateRps`, default `200`), and duration (`maxTestDurationSeconds`, default `3600`) are within policy limits.
- **Human approval**: The `execute_load_test` action has explicit operator approval (for example, `--approved-by <your-name>`).

If any check fails, APE either rejects the run with a structured error or pauses in `awaiting_approval` without spawning a child process.

### 2. Execution Timeout Budgeting

APE computes a dedicated execution timeout budget from your workload's total duration (ramp-up + steady duration + ramp-down) plus engine startup, sample collection, and a safety buffer. This prevents long-running tests from being killed prematurely by short default task timeouts.

### 3. Ephemeral Secret Resolution

If the application or script references stored credentials, APE decrypts them in memory from `.ape/.secrets.local.json` (or reads configured `APE_AUTH_*` environment variables) just before launching the engine:
- **For Grafana k6 (`local_k6`)**: Secrets are passed strictly as ephemeral environment variables to the spawned `k6` child process.
- **For Apache JMeter (`local_jmeter`)**: Sensitive properties are written to a temporary `0600`-permission property file passed via `-q` and deleted unconditionally inside a `finally` block when JMeter exits.

### 4. Engine Execution Paths

| Mode | Command / Behavior | Raw Output Parsed |
|---|---|---|
| **Local Grafana k6 (`local_k6`)** | Spawns `k6 run --out json=k6-results.ndjson <script>` using `k6` on `PATH` | Parses Newline-Delimited JSON (`k6-results.ndjson`) `http_req_duration` data points |
| **Local Apache JMeter (`local_jmeter`)** | Spawns `jmeter -n -t <script> -l jmeter-results.jtl -j .raw-jmeter.log` using `jmeter` / `jmeter.bat` on `PATH` | Scrubs `.raw-jmeter.log` through secret redaction and parses CSV/XML `jmeter-results.jtl` samples |
| **Deterministic Local (`deterministic_local`)** | Offline development/testing mode requiring no external load binary | Generates 40 deterministic synthetic samples and parses them through the **real** k6/JMeter parsers; explicitly labeled `deterministic_local` in every summary and report |

### 5. Immutable Artifact Manifest and Checkpoints

After parsing, APE computes a **SHA-256 artifact manifest** covering the generated run files, writes `result-summary.json`, and updates durable checkpoints under `.ape/`. For reusable assets, run artifacts are stored strictly under `artifacts/runs/<asset-id>/<run-id>/` and never mixed with versioned asset sources in `performance-tests/`.

### 6. Mandatory Post-Execution Analysis and Reporting

Every completed `ape run` automatically triggers `live-performance-analysis-agent` and `live-report-generation-agent` to write three files under `artifacts/<appId>/reports/`:
- `<reportId>.html` — Detailed interactive HTML report
- `<reportId>.md` — Portable Markdown summary
- `<reportId>.json` — Structured JSON report

If a run ever completes without printing report paths, you can generate them on demand with `pnpm ape report <runId>`.

---

> **Technical Reference**
>
> - Local JMeter and k6 adapters: [`packages/integrations/src/`](../../packages/integrations/src/) (`LocalJMeterExecutionAdapter`, `LocalK6ExecutionAdapter`).
> - Detailed HTML report generator: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts).
> - Mandatory reporting rule: [`.cursor/rules/ape-reporting.mdc`](../../.cursor/rules/ape-reporting.mdc).

---

## Related Documentation

- [3.3 End-to-End Workflow](END_TO_END_WORKFLOW.md)
- [3.4 Agentic Execution](AGENTIC_EXECUTION.md)
- [4.6 First Performance Test](../04-getting-started/FIRST_PERFORMANCE_TEST.md)
- [5.11 Test Execution](../05-working-with-ape/TEST_EXECUTION.md)
- [9.2 Understanding Reports](../09-reporting-and-analysis/UNDERSTANDING_REPORTS.md)
