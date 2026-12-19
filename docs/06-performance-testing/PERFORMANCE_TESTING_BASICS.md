# 6.1 Performance Testing Basics

If you have never run a performance test before, start here. This guide explains the fundamentals of performance testing in plain English and shows how every core concept maps directly to APE.

---

## What Is Performance Testing?

Functional testing asks: *"Does the checkout button work for one shopper?"*
**Performance testing** asks: *"Does the checkout button still work quickly, reliably, and without crashing when 50 shoppers click it at the same time?"*

Think of a coffee shop:
- **Functional test:** One customer orders a latte and receives a good latte.
- **Performance test:** 40 customers walk in at 8:30 AM. How long do people wait (**latency**)? How many lattes per minute can the baristas serve (**throughput**)? Do any orders get dropped or spilled (**error rate**)? Does the espresso machine overheat after two hours of nonstop orders (**soak/endurance**)?

---

## Core Building Blocks

| Term | Plain-English Meaning | How APE Represents It |
|---|---|---|
| **Virtual User (VU)** | A simulated user executing your workflow concurrently. | `--vus <n>` in `ape workload create` (concurrency model). |
| **Arrival Rate (RPS)** | Number of new requests/iterations started per second, regardless of how slow the server gets. | `--model arrival_rate --rps <n>` in `ape workload create`. |
| **Ramp-Up / Steady / Ramp-Down** | Gradually increasing traffic, holding it constant, then tapering off cleanly. | `--ramp-up <sec>`, `--duration <sec>`, `--ramp-down <sec>`. |
| **Think Time & Pacing** | Realistic pauses a human takes between clicks (`think time`) or fixed intervals between iterations (`pacing`). | `--think-time <ms>`, `--pacing <ms>`. |
| **Latency Percentiles (`p50`, `p95`, `p99`)** | `p95 = 423 ms` means 95% of requests finished in `423 ms` or less; only the slowest 5% took longer. | Parsed automatically in `result-summary.json` and HTML reports. |
| **Throughput (RPS)** | Completed Requests Per Second (`totalRequests / durationSeconds`). | `throughputRps` in analysis and reports. |
| **Error Rate (%)** | Percentage of requests that failed (`failedRequests / totalRequests * 100`). | `errorRatePct` in analysis and reports. |
| **SLA Thresholds** | Objective pass/fail rules for latency, errors, and throughput. | `--p95`, `--p99`, `--error-rate`, `--min-rps`. |

---

## Choosing the Right Performance Test Type

Different business risks require different traffic shapes:

| Test Type | Question It Answers | APE Support | Deep-Dive Guide |
|---|---|---|---|
| **Load Testing** | Can the app handle expected daily/peak traffic within SLA? | `ape workload create`, `/load-agent`, `ape asset run --profile load` | [6.2 Load Testing](LOAD_TESTING.md) |
| **Stress Testing** | Where does the app slow down or break as load climbs? | `/stress-agent` (4 steps: 25%..100%), `ape asset run --profile stress` | [6.3 Stress Testing](STRESS_TESTING.md) |
| **Spike Testing** | Can the app survive a sudden flash-sale surge and recover? | `/spike-agent` (5s surge, 20s hold, recovery), `ape asset run --profile spike` | [6.4 Spike Testing](SPIKE_TESTING.md) |
| **Soak (Endurance) Testing** | Do memory leaks or connection pools degrade the app over time? | `/endurance-agent` (`/soak`, min 120s, default 600s, latency degradation guardrail) | [6.5 Soak Testing](SOAK_TESTING.md) |
| **Capacity Estimation** | How much RPS headroom exists before hitting the knee of the curve? | Post-execution analytical estimation (`performance-intelligence.ts`) + stepped `/stress-agent` probing | [6.6 Capacity Testing](CAPACITY_TESTING.md) |

---

## Concurrency Model vs. Arrival-Rate Model

APE supports both industry-standard workload models (`--model concurrency` and `--model arrival_rate`):

- **Closed Model (`concurrency` — Virtual Users):** A fixed pool of `N` Virtual Users runs the journey, waits for the server to respond, pauses for think time, and repeats. If the server slows down, the VUs naturally slow down too. Great for simulating a known number of active employees or logged-in shoppers.
- **Open Model (`arrival_rate` — Requests Per Second):** New requests arrive at a target `RPS` whether or not earlier requests have finished. If the server slows down, queues build up just like cars entering a congested highway. Great for public APIs and e-commerce storefronts with independent visitors.

---

## Safety First: Policy Guardrails in APE

Before you run any test, APE enforces workspace safety bounds defined in `config/policies/default-policy.json`:
- `maxConcurrentUsers: 100`
- `maxRequestRateRps: 200`
- `maxTestDurationSeconds: 3600` (1 hour)
- `blockProductionTargetsByDefault: true`

Never run load tests against systems you do not own or have explicit written authorization to test.

---

## Choosing a Load Engine: JMeter vs. k6

APE compiles the same Canonical Journey IR to both **Apache JMeter** and **Grafana k6**:
- Choose **Apache JMeter** (`.jmx`) when your team already uses JMeter XML test plans, needs 1-VU replay verification (`ape replay` is JMeter-only), or imports existing `.jmx` suites. See [6.7 Apache JMeter Guide](JMETER_GUIDE.md).
- Choose **Grafana k6** (`.js` / `.k6.js`) when your team prefers lightweight JavaScript scripts, fast startup (5s overhead vs. JMeter's 20s), or imports existing `.k6.js` suites. See [6.8 Grafana k6 Guide](K6_GUIDE.md).

---

## Related Chapters

- [5.7 Workload Designer](../05-working-with-ape/WORKLOAD_DESIGNER.md)
- [5.11 Test Execution](../05-working-with-ape/TEST_EXECUTION.md)
- [6.9 Performance Metrics](PERFORMANCE_METRICS.md)
- [9.1 Reporting Overview](../09-reporting-and-analysis/REPORTING_OVERVIEW.md)
