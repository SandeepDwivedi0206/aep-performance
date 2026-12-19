# 6.6 Capacity Testing and Estimation

Every engineering leader eventually asks: *"How much more traffic can our application handle before we need to scale up?"* This guide explains how APE answers that question honestly and accurately.

---

## 1. What Is This Feature?

**Important code-first distinction:** **`'capacity'` is NOT a standalone workload profile enum in APE.** You will not find `--profile capacity` or `/capacity-agent` in the CLI.

Instead, APE supports capacity planning in two complementary ways:
1. **Analytical Post-Execution Capacity Estimation:** Automatically computed after **every** completed run inside `packages/integrations/src/performance-intelligence.ts` and displayed in the HTML, Markdown, and JSON reports (`estimatedMaxSustainableRps`, `kneeOfCurveRps`, `headroomPct`, plus explicit confidence score).
2. **Empirical Stepped Probing:** Running stepped load increases via `/stress-agent` (`25% -> 50% -> 75% -> 100%` of `approvedMaxVus`) to measure actual throughput saturation on the live target.

---

## 2. Why Do We Need It?

Think of capacity estimation like knowing both your car's current speed and its redline on the tachometer:
- **Prevents surprise scaling emergencies:** Seeing `headroomPct` shrink across releases warns you before customer traffic crosses the knee of the curve.
- **Avoids false precision:** APE explicitly labels analytical capacity numbers as **estimates** with a transparent confidence score (`0.82` with resource telemetry vs. `0.65` without it), so nobody mistakes a single-run extrapolation for a live saturation proof.

---

## 3. How Does It Work?

1. You run a load test (`ape run --mode local`, `/load-agent`, or `ape asset run`) — or a stepped `/stress-agent` probe.
2. APE parses the measured throughput (`throughputRps`), latency percentiles (`p95Ms`, `p99Ms`), error rate (`errorRatePct`), and optional `ResourceUtilizationSummary` (CPU, memory, DB latency, queue depth).
3. `performance-intelligence.ts` computes:
   - **`estimatedMaxSustainableRps`** — Estimated upper throughput limit before SLA breach or saturation.
   - **`kneeOfCurveRps`** — Calculated as **75% of `estimatedMaxSustainableRps`**, representing the recommended safe operating ceiling before queuing latency climbs steeply.
   - **`headroomPct`** — Remaining percentage of estimated sustainable capacity above the observed `throughputRps`.
   - **`confidence`** — **`0.82`** when resource utilization telemetry is present, or **`0.65`** when estimating from client-side load metrics alone.
4. All capacity estimates are included in the **Capacity** section of the self-contained HTML report (`performance-html-report.ts`) and clearly labeled as derived estimates.

---

## 4. How Does APE Implement It?

| Output Field | Formula / Meaning | Epistemic Label |
|---|---|---|
| `estimatedMaxSustainableRps` | Analytically derived maximum sustainable RPS from observed throughput, latency headroom, error rate, and optional CPU/memory telemetry. | **Statistical Inference (Estimate)** |
| `kneeOfCurveRps` | `0.75 * estimatedMaxSustainableRps` (75% of max sustainable RPS). | **Statistical Inference (Estimate)** |
| `headroomPct` | Remaining capacity percentage relative to `estimatedMaxSustainableRps`. | **Statistical Inference (Estimate)** |
| `confidence` | `0.82` with `ResourceUtilizationSummary` telemetry; `0.65` without resource telemetry. | **Confidence Score** |

### Technical Reference

- Capacity estimation logic: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- HTML report Capacity section: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)
- Stepped empirical probing: `/stress-agent` in [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

```bash
# 1. Run any real load or stepped stress test (capacity estimation runs automatically)
pnpm ape run <appId> --script <path> --engine jmeter --mode local --workload <wlId> --approved-by <actor>

# 2. Or re-run analysis / report generation on an existing runId
pnpm ape analyze <runId>
pnpm ape report <runId>

# 3. For empirical capacity probing, use stepped stress testing in interactive mode:
# pnpm ape interactive -> /stress-agent <appId>
```

---

## 6. Example Scenario

Inspecting the analytical capacity estimate produced automatically from real JMeter run `run-ebd3e454` (`mock-shop-jmeter`):

```bash
pnpm ape analyze run-ebd3e454
pnpm ape report run-ebd3e454
```

---

## 7. Expected Result

From real measured JMeter run `run-ebd3e454` (`mock-shop-jmeter`):
- **Observed throughput (Measured Fact):** `7.637 RPS` (`106` requests, `0%` errors, `p95 = 423 ms`)
- **Estimated max sustainable throughput (Estimate):** `~18.05 RPS`
- **Knee of curve (75% of max, Estimate):** `~13.54 RPS`
- **Estimated headroom (Estimate):** `57.69%`
- **Confidence:** `0.65` (without resource telemetry) or `0.82` (when `ResourceUtilizationSummary` is supplied)

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Unknown profile `capacity`** | Passed `--profile capacity` to `ape asset run`. | Use `load` for baseline analytical capacity estimation or `stress` / `/stress-agent` for empirical stepped probing. |
| **Lower confidence (`0.65`)** | No `ResourceUtilizationSummary` (CPU/memory/DB metrics) was attached to the run. | Attach server resource metrics if available, or validate the estimate empirically using `/stress-agent`. |

---

## 9. Limitations

- **Not a standalone workload enum:** `'capacity'` does not exist as a workload type in APE; it is an analytical output of `performance-intelligence.ts` (supplemented by `/stress-agent`).
- **Analytical extrapolation is an estimate:** Single-run math cannot predict sudden non-linear cliffs (like hitting a database `max_connections` limit). Always confirm critical capacity decisions with a stepped `/stress-agent` run.

---

## 10. Related Capabilities

- [5.12 Results Analysis](../05-working-with-ape/RESULTS_ANALYSIS.md)
- [6.3 Stress Testing](STRESS_TESTING.md) — Stepped empirical capacity probing
- [6.9 Performance Metrics](PERFORMANCE_METRICS.md) — Throughput, latency, and resource utilization metrics
