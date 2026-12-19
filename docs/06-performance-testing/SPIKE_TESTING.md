# 6.4 Spike Testing

Real-world traffic does not always grow politely over 15 minutes. A flash sale, breaking news alert, or marketing email can triple traffic in **5 seconds**. **Spike Testing** tests whether your application survives a sudden shock and recovers cleanly afterward.

---

## 1. What Is This Feature?

A **Spike Test** injects a sharp, rapid surge of Virtual Users over a few seconds, holds the peak briefly, and then drops back to baseline to verify recovery. In APE, spike testing is provided by the interactive `/spike-agent` command and the P14 Reusable Asset `spike` profile (`ape asset run <assetId> --profile spike`).

---

## 2. Why Do We Need It?

Think of spike testing like opening a fire hydrant into a drain pipe and then shutting it off:
- **Tests autoscaling & connection pools under shock:** Gradual ramp-ups give autoscalers and thread pools time to adjust; sudden spikes expose cold-start storms and connection timeouts.
- **Verifies post-spike recovery:** A healthy application returns to normal baseline latency after the surge subsides. A fragile one stays stuck in high latency or error loops even after traffic drops.

---

## 3. How Does It Work?

1. **Surge Phase (`5 s`):** Traffic jumps sharply to `max(baseVus * 3, baseVus + 20)`.
2. **Peak Hold (`20 s`):** Peak spike concurrency is sustained for 20 seconds to observe queue buildup, latency spikes, and error bursts.
3. **Recovery Phase:** Concurrency drops back down.
4. **Post-Spike Baseline Check:** Traffic holds at baseline to verify that response times and error rates recover to healthy levels.
5. **Mandatory Reporting:** APE automatically writes `.html`, `.md`, and `.json` reports with anomaly detection and per-endpoint impact.

---

## 4. How Does APE Implement It?

- **Interactive `/spike-agent` Traffic Shape:**
  - **5-second surge** to `max(baseVus * 3, baseVus + 20)` (still strictly capped by `maxConcurrentUsers: 100` in policy).
  - **20-second peak hold**.
  - **Recovery** ramp-down followed by a **post-spike baseline** phase.
- **P14 Asset `spike` Profile (`ape asset run --profile spike`):**
  - Default **20 VUs** surge profile with **mandatory operator approval** (`--approved-by <actor>`).
- **Anomaly Detection:** Post-execution analysis runs Z-score anomaly detection on `p95` latency and error rate to highlight sharp spike deviations.

### Technical Reference

- Spike workload agent: [`packages/agents/src/`](../../packages/agents/src/)
- Execution engine & timeout policy: [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts), [`packages/policy/src/timeout-policy.ts`](../../packages/policy/src/timeout-policy.ts)
- Anomaly & bottleneck analytics: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)

---

## 5. How Can a User Use It?

```bash
# Option A: Interactive spike agent
pnpm ape interactive
# Inside interactive shell:
# /spike-agent <appId>

# Option B: Run a saved Reusable Asset with the P14 spike profile
pnpm ape asset run <assetId> --profile spike --approve --approved-by <actor>
```

---

## 6. Example Scenario

You want to test how `mock-shop` handles a sudden flash-sale surge using your saved `mock-shop-browse` asset:

```bash
pnpm ape asset run mock-shop-browse --profile spike --approve --approved-by qa-lead
```

Or interactively with `/spike-agent mock-shop`.

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Spike test completed for mock-shop-browse (local_jmeter)
Phases: 5s surge -> 20s peak hold -> recovery -> post-spike baseline
Artifacts: artifacts/runs/mock-shop-browse/<runId>/
Reports written: HTML, Markdown, JSON
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Spike peak exceeds `maxConcurrentUsers: 100`** | `max(baseVus * 3, baseVus + 20)` exceeded `100`. | Lower `baseVus` so the 3x surge stays within the `100 VU` default policy limit. |
| **JMeter startup delay overlaps short surge** | JMeter JVM startup takes longer than k6 (20s vs 5s overhead). | APE's timeout budget accounts for startup overhead; for ultra-fast local spikes, consider k6 (`--engine k6`). |
| **High error rate during peak** | Target rate limiter (`429`) or connection backlog limit tripped. | Check per-endpoint status codes in the HTML report to distinguish intentional rate limiting from `5xx` crashes. |

---

## 9. Limitations

- **Single-machine surge ceiling:** Local JMeter/k6 runs are bounded by `maxConcurrentUsers: 100` by default and local OS ephemeral port limits.
- **Short duration does not catch memory leaks:** A spike test runs in under a couple of minutes; use [6.5 Soak Testing](SOAK_TESTING.md) to detect gradual resource exhaustion.

---

## 10. Related Capabilities

- [6.3 Stress Testing](STRESS_TESTING.md) — Gradual stepped ramping to find breaking points
- [6.5 Soak (Endurance) Testing](SOAK_TESTING.md) — Long-duration stability testing
- [5.12 Results Analysis](../05-working-with-ape/RESULTS_ANALYSIS.md) — Anomaly and bottleneck analysis
