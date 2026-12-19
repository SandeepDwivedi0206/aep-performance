# 3.3 End-to-End Workflow

From a brand-new project folder to a completed performance report, APE follows a clear **11-stage workflow**. Once you save a validated script as a reusable performance test asset (Stage 9), you can skip directly from Stage 9 to Stage 10 for every future regression test — no browser, no re-discovery, and no recompilation required.

---

## Before You Read the Diagram

Follow the solid arrows from left to right for a **first-time performance test** on a new application. Notice the dashed return arrow at the bottom right: that represents **direct repeat execution** of a saved reusable asset in `performance-tests/`.

---

## End-to-End Workflow Diagram

Source diagram: [`docs/diagrams/END_TO_END_WORKFLOW.mmd`](../diagrams/END_TO_END_WORKFLOW.mmd)

```mermaid
flowchart LR
    S1["1. Initialize Workspace\n(ape init, ape doctor)"]
    S2["2. Register Application\n(ape app add)"]
    S3["3. Configure Credentials\n(ape credentials, Encrypted Vault)"]
    S4["4. Discover and Explore\n(OpenAPI, HAR, Source, HTTP, Browser)"]
    S5["5. Auth and API Checks\n(ape auth, ape verify-api)"]
    S6["6. Model User Journeys\n(Journey IR and Correlations)"]
    S7["7. Design Workload\n(Load, Stress, Spike, Endurance)"]
    S8["8. Compile and Validate\n(k6 JS and JMeter JMX)"]
    S9["9. Save Reusable Asset\n(performance-tests/)"]
    S10["10. Approve and Execute\n(Human Approval Gate)"]
    S11["11. Analyze and Report\n(HTML, Markdown, JSON, Baseline)"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7 --> S8 --> S9 --> S10 --> S11
    S9 -. "Direct Repeat Runs\n(No Browser or Re-Discovery)" .-> S10
```

---

## Stage-by-Stage Plain-English Guide

| Stage | What Happens | Typical Command / Artifact |
|---|---|---|
| **1. Initialize Workspace** | Creates the 13 managed `.ape/` folders and `.ape/config.json`, then runs 10 diagnostic checks to confirm Node.js, policy, vault, memory, and all 16 live agents are healthy. | `pnpm ape init`, `pnpm ape doctor` |
| **2. Register Application** | Records your target's ID, base URL, display name, environment tag (`local`, `staging`, etc.), and optional OpenAPI JSON file. | `pnpm ape app add <appId> --url <url> ...` -> `config/applications/<appId>.json` |
| **3. Configure Credentials** | Optional for public targets; required for authenticated apps. Stores login secrets encrypted in `.ape/.secrets.local.json` so passwords never appear in scripts. | `pnpm ape credentials` |
| **4. Discover and Explore** | Maps the application's endpoints using OpenAPI JSON, HAR files, local source scanning, live HTTP crawling, or browser exploration (`ego-lite` / Playwright). | `pnpm ape discover <appId>`, `pnpm ape explore <appId>` |
| **5. Auth and API Checks** | Verifies how authentication behaves and validates discovered APIs across 8 risk-classified categories before building load scripts. | `pnpm ape auth`, `pnpm ape verify-api` |
| **6. Model User Journeys** | Organizes endpoints into realistic multi-step user journeys (or records flows into P13 Canonical Journey IR v2) and detects dynamic correlation tokens (sessions, CSRF tokens, IDs). | `pnpm ape journey analyze <appId>` |
| **7. Design Workload** | Defines how many virtual users or requests per second to simulate, ramp-up/steady/ramp-down timings, and SLA thresholds (such as `p95 <= 800ms`). | `pnpm ape workload create <appId> ...` |
| **8. Compile and Validate** | Generates executable Apache JMeter 5.6.3 (`.jmx`) and/or Grafana k6 (`.k6.js`) scripts and runs static validation checks for syntax, secret hygiene, and URL policy. | `pnpm ape generate <appId> ...`, `pnpm ape validate <scriptPath>` |
| **9. Save Reusable Asset** | Optionally promotes a generated script — or imports an existing `.jmx` / `.k6.js` script — into a versioned asset under `performance-tests/<application-id>/<asset-id>/`. Imported scripts require explicit `approve-import` before execution. | `pnpm ape asset ...` |
| **10. Approve and Execute** | Evaluates policy and load safety caps, requires explicit human approval (`--approved-by`), resolves ephemeral secrets in memory, and executes via local JMeter, local k6, or offline deterministic mode. | `pnpm ape run <appId> ... --approved-by <name>` or `pnpm ape asset run ...` |
| **11. Analyze and Report** | Automatically parses raw samples, computes latency percentiles, RPS, error rate, SLA verdict, capacity estimates, anomalies, bottlenecks, and baseline comparisons, and writes `.html`, `.md`, and `.json` reports. | Automatic after `ape run`; on-demand via `pnpm ape report <runId>` -> `artifacts/<appId>/reports/` |

---

## The Fast Path: Direct Repeat Runs (Stage 9 -> Stage 10)

In day-to-day engineering, you do **not** repeat Stages 1–8 every time your team deploys a new build. Once a script is validated and activated in `performance-tests/`:

- You jump straight to **Stage 10 (`ape asset run`)** with human approval.
- Execution runs deterministically via Apache JMeter or Grafana k6 without launching a browser, without `ego(lite)`, without Playwright, without rebuilding Journey IR, and without calling any AI/LLM provider.
- Every repeat run writes immutable artifacts to a fresh `artifacts/runs/<asset-id>/<run-id>/` folder and generates a fresh report with baseline comparison.

---

> **Technical Reference**
>
> - End-to-end walkthrough using the bundled mock e-commerce target: [4.5 First Application](../04-getting-started/FIRST_APPLICATION.md) and [4.6 First Performance Test](../04-getting-started/FIRST_PERFORMANCE_TEST.md).
> - Reusable asset lifecycle specification: [`docs/architecture/APE_PERFORMANCE_TEST_ASSET_MANIFEST_SPEC.md`](../architecture/APE_PERFORMANCE_TEST_ASSET_MANIFEST_SPEC.md).

---

## Related Documentation

- [3.2 System Overview](SYSTEM_OVERVIEW.md)
- [3.4 Agentic Execution](AGENTIC_EXECUTION.md)
- [3.5 Execution Lifecycle](EXECUTION_LIFECYCLE.md)
- [5.9 Script Storage and Reuse](../05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md)
