# 4.6 First Performance Test

Continuing directly from [4.5 First Application](FIRST_APPLICATION.md) (with `node examples/mock-ecommerce/server.mjs` still running on `http://127.0.0.1:4100`), you will now create a workload profile, generate and validate a load-testing script, execute an approved performance test, and inspect the automatically generated HTML report.

---

## Step 1: Create a Workload Profile

Define a gentle starter load profile (`wl-my-shop-load`) with 5 virtual users, a 5-second ramp-up, 15 seconds of steady load, a 5-second ramp-down, and an SLA target of `p95 <= 800ms`:

```bash
pnpm ape workload create my-shop --id wl-my-shop-load --model concurrency --vus 5 --ramp-up 5 --duration 15 --ramp-down 5 --p95 800
```

### What Each Flag Means

- `--id wl-my-shop-load`: A clear, reusable name for this workload profile.
- `--model concurrency`: Simulates concurrent virtual users (VUs).
- `--vus 5`: Peaks at 5 concurrent users (well within the default policy cap of `100`).
- `--ramp-up 5 --duration 15 --ramp-down 5`: Total active traffic window of 25 seconds.
- `--p95 800`: Sets a Service-Level Agreement (SLA) threshold requiring 95% of requests to finish in `800ms` or faster.

---

## Step 2: Generate a Load-Testing Script

Compile the modeled journey and workload into an Apache JMeter (`.jmx`) script:

```bash
pnpm ape generate my-shop --workload wl-my-shop-load --engine jmeter
```

> **Prefer Grafana k6 or both engines?** Replace `--engine jmeter` with `--engine k6` or `--engine both`.

APE saves the compiled script under:
- JMeter: `artifacts/my-shop/scripts/jmeter/v1/<journeyId>.wl-my-shop-load.jmx`
- k6: `artifacts/my-shop/scripts/k6/v1/<journeyId>.wl-my-shop-load.k6.js`

Note the exact script path printed in your terminal output.

---

## Step 3: Validate the Script Statically

Before sending any load, run APE's static validator on the generated script (substitute your actual `<journeyId>`):

```bash
pnpm ape validate artifacts/my-shop/scripts/jmeter/v1/<journeyId>.wl-my-shop-load.jmx
```

`ape validate` verifies XML/JS syntax, checks that no plaintext secrets were embedded, checks for risky constructs, and confirms that target URLs comply with `config/policies/default-policy.json`.

---

## Step 4: Approve and Execute the Performance Test

Load testing requires explicit human approval (`--approved-by <your-name>`).

### Option A: Real Local Execution (Recommended when JMeter or k6 is installed on `PATH`)

```bash
pnpm ape run my-shop --script artifacts/my-shop/scripts/jmeter/v1/<journeyId>.wl-my-shop-load.jmx --engine jmeter --mode local --workload wl-my-shop-load --approved-by your-name
```

### Option B: Offline Deterministic Mode (No JMeter or k6 Installed)

If you have not installed Apache JMeter or Grafana k6 yet, run the exact same pipeline offline with `--mode deterministic`:

```bash
pnpm ape run my-shop --script artifacts/my-shop/scripts/jmeter/v1/<journeyId>.wl-my-shop-load.jmx --engine jmeter --mode deterministic --workload wl-my-shop-load --approved-by your-name
```

> **Honesty notice**: `--mode deterministic` generates 40 synthetic samples parsed through the real JMeter/k6 parsers and explicitly labels the execution engine as `deterministic_local` in the summary and reports. Use `--mode local` whenever you need real measurements from your target application.

---

## Step 5: Inspect the Automatically Generated Report

Every completed `ape run` automatically runs post-execution analysis and writes three files under `artifacts/my-shop/reports/`:

1. `artifacts/my-shop/reports/<reportId>.html` — **Open this in any web browser** for the complete, self-explanatory visual report (executive summary, methodology, latency percentiles, per-endpoint breakdown, capacity estimates, bottlenecks, anomalies, findings, baseline comparison when available, evidence trail, workflow diagram, and glossary).
2. `artifacts/my-shop/reports/<reportId>.md` — Portable Markdown summary.
3. `artifacts/my-shop/reports/<reportId>.json` — Machine-readable JSON report.

If a run ever completes without printing report paths, generate them explicitly with:

```bash
pnpm ape report <runId>
```

---

## Real Measured Example Output

Below is a real measured local JMeter execution captured in this repository against the bundled mock e-commerce target (`mock-shop-jmeter`, run ID `run-ebd3e454`):

| Metric | Measured Value |
|---|---|
| **Run ID** | `run-ebd3e454` |
| **Total Requests** | `106` |
| **Failures / Error Rate** | `0` (`0%`) |
| **Throughput** | `7.637 RPS` |
| **p50 (Median) Latency** | `249 ms` |
| **p90 Latency** | `405 ms` |
| **p95 Latency** | `423 ms` |
| **p99 Latency** | `456 ms` |
| **Max Latency** | `468 ms` |
| **SLA Verdict** | `PASS` |
| **Generated HTML Report** | `artifacts/mock-shop-jmeter/reports/perf-e63d6259.html` (report ID `perf-e63d6259`) |

---

## Common Errors and How to Fix Them

| Error | Cause | Fix |
|---|---|---|
| Run pauses with `needs_approval` / `awaiting_approval` | `--approved-by <your-name>` was omitted | Re-run with `--approved-by <your-name>` or follow the printed resume command |
| `jmeter` or `k6` spawn error (`ENOENT`) | Engine binary is not on `PATH` | Install Apache JMeter or Grafana k6 and add it to `PATH`, or test offline with `--mode deterministic` |
| Load safety limit exceeded | Workload VUs, RPS, or duration exceeds `loadSafetyPolicy` | Keep starter runs within `maxConcurrentUsers: 100`, `maxRequestRateRps: 200`, `maxTestDurationSeconds: 3600` |
| 100% connection failures | `examples/mock-ecommerce/server.mjs` was stopped | Restart `node examples/mock-ecommerce/server.mjs` in another terminal and re-run |

---

> **Technical Reference**
>
> - Execution agents: `live-workload-modeling-agent`, `live-script-generation-agent`, `live-load-execution-agent`, `live-performance-analysis-agent`, `live-report-generation-agent`.
> - HTML report renderer: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts).
> - Mandatory reporting rule: [`.cursor/rules/ape-reporting.mdc`](../../.cursor/rules/ape-reporting.mdc).

---

## Where to Go Next

- **Promote your script to a reusable asset**: Learn how to version, approve, and re-run scripts without re-discovering in [5.9 Script Storage and Reuse](../05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md).
- **Explore different traffic patterns**: Read [6.2 Load Testing](../06-performance-testing/LOAD_TESTING.md), [6.3 Stress Testing](../06-performance-testing/STRESS_TESTING.md), [6.4 Spike Testing](../06-performance-testing/SPIKE_TESTING.md), and [6.5 Soak (Endurance) Testing](../06-performance-testing/SOAK_TESTING.md).
- **Interpret every report section**: Read [9.2 Understanding Reports](../09-reporting-and-analysis/UNDERSTANDING_REPORTS.md).
