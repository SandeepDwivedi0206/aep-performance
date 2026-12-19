# 6.2 Load Testing

**Load Testing** is the foundation of performance engineering: it measures how your application behaves under expected normal or peak business traffic and verifies that every response meets your SLA thresholds.

---

## 1. What Is This Feature?

A **Load Test** holds a steady, realistic level of concurrency (Virtual Users) or arrival rate (RPS) after a smooth ramp-up, then ramps down cleanly. In APE, load testing is supported through `ape workload create`, interactive `/load-agent` (`/ape-load`), `ape run --mode local`, and Reusable Asset profile `ape asset run <assetId> --profile load`.

---

## 2. Why Do We Need It?

Think of a load test like testing an elevator with its normal rated passenger load before opening the building:
- **Validates daily readiness:** Confirms your application meets `p95`, `p99`, error-rate, and minimum throughput SLAs under expected traffic.
- **Establishes a baseline:** A clean steady-state load run is the ideal benchmark to save via `ape baseline set` for release-over-release regression comparisons.
- **Measures per-endpoint behavior:** Reveals which individual API endpoints consume the most latency under normal concurrency.

---

## 3. How Does It Work?

1. **Ramp-Up (`--ramp-up`):** Virtual Users or arrival rate increase smoothly from zero to the target load so caches warm up and connection pools initialize realistically.
2. **Steady State (`--duration`):** Traffic holds flat at the target VUs or RPS while APE records every request's latency and status code.
3. **Ramp-Down (`--ramp-down`):** In-flight requests finish cleanly without artificial aborts.
4. **Analysis & Report:** APE evaluates all SLA rules (`p95`, `p99`, `errorRate`, `minRps`), estimates capacity headroom, and writes `.html`, `.md`, and `.json` reports automatically.

---

## 4. How Does APE Implement It?

- **Custom Load Workloads (`ape workload create`):** Supports `--model concurrency|arrival_rate`, `--vus` (default `10`), `--rps` (default `10`), `--ramp-up` (default `15s`), `--duration` (default `60s`), `--ramp-down` (default `15s`), `--think-time` (default `1000ms`), `--pacing` (default `0ms`), and SLA thresholds (`--p95 500`, `--p99 1000`, `--error-rate 1`, `--min-rps 1`).
- **Interactive Shortcut (`/load-agent` / `/ape-load`):** Orchestrates load planning, approval, execution, and reporting through `@ape/runtime`.
- **P14 Asset Default `load` Profile:** Defaults to **5 VUs**, **2 iterations**, and requires explicit operator approval (`--approved-by`).
- **Policy Guardrails:** Enforces `maxConcurrentUsers: 100`, `maxRequestRateRps: 200`, `maxTestDurationSeconds: 3600`, and `blockProductionTargetsByDefault: true`.

### Technical Reference

- Workload & execution CLI: [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Local engine execution (`local_jmeter`, `local_k6`): [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts)
- Post-execution analytics & HTML report: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts), [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)

---

## 5. How Can a User Use It?

```bash
# Option A: Create a custom load workload, generate script, and run locally
pnpm ape workload create <appId> \
  --id wl-load-10vu --model concurrency --vus 10 \
  --ramp-up 15 --duration 60 --ramp-down 15 --think-time 1000 \
  --p95 500 --p99 1000 --error-rate 1 --min-rps 1 --journey <journeyId>

pnpm ape generate <appId> --workload wl-load-10vu --engine jmeter
pnpm ape run <appId> --script <scriptPath> --engine jmeter --mode local --workload wl-load-10vu --approved-by <actor>

# Option B: Run a saved Reusable Asset with the built-in load profile
pnpm ape asset run <assetId> --profile load --approve --approved-by <actor>

# Option C: Interactive shell
# /load-agent <appId>
```

---

## 6. Example Scenario

Running a local JMeter load test against `mock-shop` (`GET /api/products` followed by `GET /api/products/{id}`), then saving the run as a baseline:

```bash
pnpm ape run mock-shop \
  --script artifacts/mock-shop/scripts/jmeter/v1/journey-browse-catalog.wl-load-10vu.jmx \
  --engine jmeter --mode local --env local --workload wl-load-10vu --approved-by qa-lead

pnpm ape baseline set mock-shop --run run-ebd3e454 --name baseline-v1
```

---

## 7. Expected Result

From real measured JMeter load run `run-ebd3e454` (`mock-shop-jmeter`):
- **Total requests:** `106` (`0` failed, `0%` error rate)
- **Throughput:** `7.637 RPS`
- **Latency:** `min = 92 ms`, `avg = 255.15 ms`, `p50 = 249 ms`, `p90 = 405 ms`, `p95 = 423 ms`, `p99 = 456 ms`, `max = 468 ms`
- **Per-endpoint metrics:** `step-1 GET /api/products` (`56` reqs, `p95 = 435 ms`), `step-2 GET /api/products/{id}` (`50` reqs, `p95 = 375 ms`)
- **Estimated capacity:** `~18.05 RPS` max sustainable, knee `13.54 RPS`, `57.69%` headroom
- **Reports:** Automatically written as `.html`, `.md`, and `.json` under `artifacts/mock-shop/reports/`.

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Run used `deterministic_local` instead of real traffic** | `--mode local` was omitted on `ape run`. | Pass `--mode local` to invoke real JMeter or k6. |
| **SLA failed on `p95` or `minRps`** | Target server was cold, overloaded, or think time was too high for `--min-rps`. | Inspect per-endpoint latency in the HTML report and verify workload think time vs. expected RPS. |
| **Approval rejected / missing** | `--approved-by <actor>` was omitted on a load run. | Supply `--approved-by <your-name>`. |

---

## 9. Limitations

- **Does not reveal breaking points:** A steady load test only proves behavior at expected traffic; use [6.3 Stress Testing](STRESS_TESTING.md) to find saturation limits and [6.5 Soak Testing](SOAK_TESTING.md) to uncover slow memory leaks.
- **Bounded by workspace policy:** Default ceiling is `100 VUs`, `200 RPS`, and `3600 s`.

---

## 10. Related Capabilities

- [5.7 Workload Designer](../05-working-with-ape/WORKLOAD_DESIGNER.md)
- [5.12 Results Analysis](../05-working-with-ape/RESULTS_ANALYSIS.md)
- [6.3 Stress Testing](STRESS_TESTING.md)
- [6.6 Capacity Testing and Estimation](CAPACITY_TESTING.md)
