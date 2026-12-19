# 5.7 Workload Designer

A user journey tells APE *what* a single user does. A **Workload Profile** tells APE *how many* users do it, *how fast* they arrive, *how long* the test lasts, and *what pass/fail SLA thresholds* define success.

---

## 1. What Is This Feature?

The **Workload Designer** (`ape workload create`, `ape workload validate`, plus interactive workload slash commands `/load-agent`, `/stress-agent`, `/spike-agent`, and `/endurance-agent`) builds validated traffic schedules and SLA pass/fail rules for your registered applications.

Every workload profile defines:
- **Traffic model:** `concurrency` (Virtual Users) or `arrival_rate` (Requests Per Second)
- **Shaping phases:** ramp-up, steady duration, ramp-down, think time, and pacing
- **SLA thresholds:** `p95`, `p99`, maximum error rate (`%`), and minimum throughput (`RPS`)
- **Target journey link:** Optional `--journey <journeyId>` binding

---

## 2. Why Do We Need It?

Imagine testing a bridge without deciding whether you are simulating morning commuter traffic, a holiday rush, or a sudden convoy of heavy trucks. Without an explicit workload profile:
- Tests cannot be compared fairly across releases because VU counts and durations drift.
- Pass/fail verdicts become subjective instead of grounded in objective SLA thresholds.
- Unsafe configurations (like accidentally launching 10,000 VUs against a staging server) could cause an outage.

---

## 3. How Does It Work?

1. You create a workload via `ape workload create <appId>` (or via an interactive test-type agent like `/stress-agent` or `/spike-agent`).
2. APE checks every numeric parameter against your workspace safety policy (`config/policies/default-policy.json`).
3. If within policy bounds, APE saves the workload profile JSON under `artifacts/<appId>/workloads/`.
4. You (or downstream script generation) can validate the profile at any time using `ape workload validate <workloadId> --app <appId>`.

---

## 4. How Does APE Implement It?

### Default Safety Policy Bounds (`config/policies/default-policy.json`)

| Safety Bound | Default Policy Limit | Purpose |
|---|---|---|
| `maxConcurrentUsers` | **100 VUs** | Prevents runaway concurrency from overwhelming local/staging infrastructure. |
| `maxRequestRateRps` | **200 RPS** | Caps open-model arrival rate traffic. |
| `maxTestDurationSeconds` | **3600 seconds (60 min)** | Prevents indefinite load runs. |
| `blockProductionTargetsByDefault` | **`true`** | Blocks load workloads targeting `--env production` by default. |

### Built-In Test-Type Profiles (Interactive Slash Commands)

| Slash Command | Alias | Default Traffic Shape & Stop Guardrails |
|---|---|---|
| `/load-agent` | `/ape-load` | Steady-state concurrency or arrival-rate load against expected traffic. |
| `/stress-agent` | — | **4 default steps** ramping `25% -> 50% -> 75% -> 100%` up to `approvedMaxVus`; default thresholds `p95 = 1000 ms`, `errorRate = 5%`. |
| `/spike-agent` | — | **5-second surge** to `max(baseVus * 3, baseVus + 20)`, **20-second hold**, recovery ramp-down, and post-spike baseline check. |
| `/endurance-agent` | `/soak` | Minimum **120 s** steady state (default **600 s**); adds a **`latency_degradation_pct > 25`** stop condition to detect memory leaks or slow degradation. |

> **Note on Capacity Testing:** `'capacity'` is **not** a standalone workload profile enum in APE. Instead, capacity (`estimatedMaxSustainableRps`, `kneeOfCurveRps`, `headroomPct`) is analytically estimated post-execution by the performance intelligence engine — and can be probed empirically using stepped `/stress-agent` runs. See [6.6 Capacity Testing and Estimation](../06-performance-testing/CAPACITY_TESTING.md).

### Technical Reference

- CLI handlers (`workload create`, `workload validate`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Default safety bounds: [`config/policies/default-policy.json`](../../config/policies/default-policy.json)
- Workload schemas & validators: [`packages/shared/src/`](../../packages/shared/src/)
- Workload & test-type agents: [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

### Create a Workload Profile

```bash
pnpm ape workload create <appId> \
  [--id <id>] \
  [--name <name>] \
  [--env <env>] \
  [--model concurrency|arrival_rate] \
  [--vus 10] \
  [--rps 10] \
  [--ramp-up 15] \
  [--duration 60] \
  [--ramp-down 15] \
  [--think-time 1000] \
  [--pacing 0] \
  [--p95 500] \
  [--p99 1000] \
  [--error-rate 1] \
  [--min-rps 1] \
  [--journey <journeyId>]
```

### Validate a Saved Workload Profile

```bash
pnpm ape workload validate <workloadId> --app <appId>
```

---

## 6. Example Scenario

You want to design a steady 10-VU load test for `mock-shop` with a 15-second ramp-up, 60-second steady hold, 15-second ramp-down, 1-second think time, and strict SLA thresholds (`p95 <= 500 ms`, `p99 <= 1000 ms`, `errorRate <= 1%`):

```bash
pnpm ape workload create mock-shop \
  --id wl-load-10vu \
  --name "Mock Shop 10 VU Baseline" \
  --env local \
  --model concurrency \
  --vus 10 \
  --ramp-up 15 \
  --duration 60 \
  --ramp-down 15 \
  --think-time 1000 \
  --p95 500 \
  --p99 1000 \
  --error-rate 1 \
  --min-rps 1 \
  --journey journey-browse-catalog

pnpm ape workload validate wl-load-10vu --app mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Workload created: wl-load-10vu
Model: concurrency (10 VUs, ramp-up 15s, steady 60s, ramp-down 15s, think-time 1000ms)
SLAs: p95 <= 500ms, p99 <= 1000ms, error-rate <= 1%, min-rps >= 1
Policy check: PASSED (within maxConcurrentUsers=100, maxTestDurationSeconds=3600)
Saved: artifacts/mock-shop/workloads/wl-load-10vu.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Workload exceeds policy bounds** | `--vus > 100`, `--rps > 200`, or total duration `> 3600 s`. | Reduce traffic parameters to fit `config/policies/default-policy.json` (or update policy if authorized). |
| **Production target blocked** | `--env production` used while `blockProductionTargetsByDefault` is `true`. | Target a `local`, `development`, `staging`, or `testing` environment instead. |
| **Journey ID not found** | `--journey <journeyId>` does not exist in `artifacts/<appId>/journeys/`. | Run `pnpm ape journey list --app <appId>` to copy an exact valid `<journeyId>`. |

---

## 9. Limitations

- **Single-machine local ceilings:** Default policy bounds (`100 VUs`, `200 RPS`, `3600 s`) are designed for safe single-machine execution; distributed multi-node load generation is outside the local default scope.
- **No standalone `'capacity'` enum:** Use `/stress-agent` for stepped empirical probing and [5.12 Results Analysis](RESULTS_ANALYSIS.md) for analytical capacity estimation.

---

## 10. Related Capabilities

- [5.5 User Journey Discovery](USER_JOURNEY_DISCOVERY.md) — Creating the journey bound to a workload
- [5.8 Script Generation](SCRIPT_GENERATION.md) — Compiling a journey + workload into runnable scripts
- [6.2 Load Testing](../06-performance-testing/LOAD_TESTING.md), [6.3 Stress Testing](../06-performance-testing/STRESS_TESTING.md), [6.4 Spike Testing](../06-performance-testing/SPIKE_TESTING.md), [6.5 Soak Testing](../06-performance-testing/SOAK_TESTING.md) — Choosing the right workload pattern
