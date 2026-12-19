# 5.11 Test Execution

**Test Execution** is where your validated script and workload profile turn into real load traffic (or offline deterministic verification samples), protected by policy ceilings, timeout budgets, ephemeral credential handling, and mandatory post-execution reporting.

---

## 1. What Is This Feature?

**Test Execution** (`ape run`, `ape status`, `ape cancel`, `ape results`, plus `ape asset run`) executes a JMeter (`.jmx`) or k6 (`.js`) script against an authorized target application, tracks run state with checkpoints, parses raw engine results (`.jtl` or `.ndjson`), computes SHA-256 artifact manifests, and **automatically generates HTML, Markdown, and JSON reports**.

---

## 2. Why Do We Need It?

Running `jmeter` or `k6` raw from a terminal leaves you to manage credentials, timeouts, log scrubbing, result parsing, and reporting manually. APE's execution engine wraps both tools so that:
- **Credentials never leak to disk or logs:** Sensitive JMeter properties are written to a temporary `0600` file (`-q`) deleted in `finally`, and raw JMeter logs are scrubbed into `jmeter.log`. k6 receives ephemeral environment variables only for the child process lifetime.
- **Runs cannot hang forever:** Every run gets an explicit timeout budget based on workload duration plus engine startup/collection overhead and a safety buffer.
- **Every completed run gets a report automatically:** You never have to remember to build charts or summaries after a test finishes.

---

## 3. How Does It Work?

The diagram below shows every step from run submission and policy gating through timeout budgeting, secret resolution, engine execution (`local_k6`, `local_jmeter`, or `deterministic_local`), manifest hashing, and mandatory post-execution reporting.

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

*(Diagram source: [`docs/diagrams/EXECUTION_WORKFLOW.mmd`](../diagrams/EXECUTION_WORKFLOW.mmd))*

In plain English: When you submit a run, `@ape/policy` verifies the domain allowlist, production block, VU/RPS/duration ceilings, and operator approval. Next, APE calculates a timeout budget and resolves credentials in memory. Depending on the selected engine and mode, APE launches local `k6`, launches local `jmeter`, or generates 40 deterministic synthetic samples (`deterministic_local`). Once finished, APE parses the samples, computes a SHA-256 artifact manifest, saves `result-summary.json`, and immediately generates the `.html`, `.md`, and `.json` reports under `artifacts/<appId>/reports/`.

---

## 4. How Does APE Implement It?

### Execution Modes & Important Default Difference

- **`local` (`local_jmeter` / `local_k6`)** — Spawns the real installed `jmeter` or `k6` binary on your machine.
- **`deterministic` (`deterministic_local`)** — Offline development/testing adapter that generates 40 synthetic samples parsed through the real JMeter/k6 parsers (always clearly labeled as non-real in reports).
- **Default difference to remember:** Direct CLI **`ape run`** defaults `--mode` to **`deterministic`** (so you must pass `--mode local` for real traffic), whereas **`ape interactive`** and **`@ape/runtime`** default to **`local`**.

### Exact Local Engine Commands

- **Local JMeter (`local_jmeter`):**
  ```text
  jmeter -n -t <script> -l jmeter-results.jtl -j .raw-jmeter.log [-J<nonSensitive>=<val>] [-q <temp-0600-secrets.properties>]
  ```
  Raw `.raw-jmeter.log` is scrubbed through `@ape/policy` into `jmeter.log`; the temporary `0600` `-q` file is deleted in `finally`; both CSV and XML JTL formats are supported.
- **Local k6 (`local_k6`):**
  ```text
  k6 run --out json=k6-results.ndjson <script>
  ```
  `k6` must be on `PATH`. Ephemeral env vars injected into the child process include `APE_BASE_URL`, `APE_VUS`, `APE_DURATION`, `APE_STAGES`, and `APE_AUTH_*`.

### Timeout Budget (`packages/integrations/src/timeout-policy.ts`)

| Component | JMeter | k6 | Deterministic |
|---|---|---|---|
| **Startup Overhead** | 20 s | 5 s | 1 s |
| **Collection Overhead** | 15 s | 10 s | 2 s |
| **Safety Buffer** | 10% of workload duration (clamped `10 s .. 30 s`) | 10% (clamped `10 s .. 30 s`) | 10% (clamped `10 s .. 30 s`) |
| **Hard Maximum** | **70 minutes (`4,200,000 ms`)** | **70 minutes (`4,200,000 ms`)** | **70 minutes (`4,200,000 ms`)** |

### Technical Reference

- Execution engine adapters: [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts)
- Timeout policy calculation: [`packages/integrations/src/timeout-policy.ts`](../../packages/integrations/src/timeout-policy.ts)
- HTML report generator (auto-triggered): [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)
- CLI commands (`run`, `status`, `cancel`, `results`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)

---

## 5. How Can a User Use It?

```bash
# Execute a script (pass --mode local for real JMeter/k6 traffic!)
pnpm ape run <appId> \
  --script <path> \
  [--engine k6|jmeter] \
  [--mode deterministic|local] \
  [--env local] \
  [--workload <wlId>] \
  [--approved-by <actor>] \
  [--timeout-ms <ms>]

# Check run status (all or specific runId)
pnpm ape status [runId]

# Cancel an active run
pnpm ape cancel <runId>

# Inspect run results and optionally verify SHA-256 artifact checksums
pnpm ape results <runId> [--verify]
```

---

## 6. Example Scenario

Run a real local Apache JMeter load test against `mock-shop` and verify the resulting artifacts:

```bash
pnpm ape run mock-shop \
  --script artifacts/mock-shop/scripts/jmeter/v1/journey-browse-catalog.wl-load-10vu.jmx \
  --engine jmeter \
  --mode local \
  --env local \
  --workload wl-load-10vu \
  --approved-by qa-lead

pnpm ape results run-ebd3e454 --verify
```

---

## 7. Expected Result

Using a real measured JMeter run (`run-ebd3e454` against `mock-shop-jmeter`):
- **Requests:** `106` total, `0` failed (`0%` error rate)
- **Throughput:** `7.637 RPS`
- **Latency:** `min = 92 ms`, `avg = 255.15 ms`, `p50 = 249 ms`, `p90 = 405 ms`, `p95 = 423 ms`, `p99 = 456 ms`, `max = 468 ms`
- **Per-endpoint breakdown:** `step-1 GET /api/products` (56 reqs, `p95 = 435 ms`) and `step-2 GET /api/products/{id}` (50 reqs, `p95 = 375 ms`)
- **Automatic reports written:** `.html`, `.md`, and `.json` under `artifacts/mock-shop/reports/`.

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Run used `deterministic_local` unexpectedly** | `--mode local` was omitted on `ape run`. | Pass `--mode local` explicitly when invoking `ape run`. |
| **`k6` or `jmeter` binary not found** | Load engine is not installed or not on `PATH`. | Install JMeter/k6 and verify with `pnpm ape doctor` (see [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md) and [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)). |
| **Execution timed out** | Target hung or custom `--timeout-ms` was too short. | Check target server health and allow APE's automatic timeout budget (up to 70 min hard max). |
| **Approval required** | Missing `--approved-by <actor>` for load execution. | Supply `--approved-by <your-name>` on non-production targets. |

---

## 9. Limitations

- **Hard 70-minute timeout ceiling:** No single execution can exceed `4,200,000 ms` (70 minutes).
- **Single-node local execution:** `local_jmeter` and `local_k6` execute on the local workstation/runner; distributed cloud controller orchestration is not built into the local runner.

---

## 10. Related Capabilities

- [5.10 Existing Script Execution](EXISTING_SCRIPT_EXECUTION.md) — Executing saved Reusable Assets via `ape asset run`
- [5.12 Results Analysis](RESULTS_ANALYSIS.md) — Analyzing metrics, baselines, and HTML reports
- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md) and [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)
- [11.3 Execution Errors](../11-troubleshooting/EXECUTION_ERRORS.md)
