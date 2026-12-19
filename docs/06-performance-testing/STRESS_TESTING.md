# 6.3 Stress Testing

**Stress Testing** intentionally pushes your application beyond normal expected load in controlled steps to discover where latency bends sharply, where errors begin, and how gracefully the system degrades under pressure.

---

## 1. What Is This Feature?

A **Stress Test** ramps traffic upward in discrete stages (for example, `25% -> 50% -> 75% -> 100%` of an approved maximum VU ceiling) until either the ceiling is reached or failure thresholds trip. In APE, stress testing is built into the interactive `/stress-agent` command and the P14 Reusable Asset `stress` profile (`ape asset run <assetId> --profile stress`).

---

## 2. Why Do We Need It?

Think of stress testing like testing a rope's tensile strength in a lab before using it on a mountain:
- **Finds the breaking point safely:** You learn your true saturation ceiling in a staging environment instead of during a live outage.
- **Exposes bottlenecks:** Under heavy concurrency, database locks, thread-pool exhaustion, and GC pauses show up clearly.
- **Validates graceful degradation:** Confirms whether the app returns clean `429` / `503` backpressure or crashes with cascading `500` errors.

---

## 3. How Does It Work?

1. You define or approve a maximum VU ceiling (`approvedMaxVus`, always capped by `maxConcurrentUsers: 100` in default policy).
2. `/stress-agent` constructs **4 default stepped stages** ramping `25% -> 50% -> 75% -> 100%` of `approvedMaxVus`.
3. APE evaluates relaxed stress SLA thresholds (`p95 = 1000 ms`, `errorRate = 5%` by default) to distinguish expected high-load slowdown from hard failure.
4. After execution, APE generates full `.html`, `.md`, and `.json` reports showing latency escalation, bottlenecks, and analytical capacity estimates.

---

## 4. How Does APE Implement It?

- **Interactive `/stress-agent` Defaults:**
  - **4 default steps:** `25%`, `50%`, `75%`, and `100%` of `approvedMaxVus`.
  - **Default thresholds:** `p95 = 1000 ms`, `errorRate = 5%`.
- **P14 Asset `stress` Profile (`ape asset run --profile stress`):**
  - Default **15 VUs** with **mandatory operator approval** (`--approved-by <actor>`).
- **Policy Guardrails:** Cannot exceed `maxConcurrentUsers: 100`, `maxRequestRateRps: 200`, or `maxTestDurationSeconds: 3600`, and blocks production targets by default.

### Technical Reference

- Stress workload & agent orchestration: [`packages/agents/src/`](../../packages/agents/src/)
- Execution & timeout budgeting: [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts), [`packages/policy/src/timeout-policy.ts`](../../packages/policy/src/timeout-policy.ts)
- Policy limits: [`config/policies/default-policy.json`](../../config/policies/default-policy.json)

---

## 5. How Can a User Use It?

```bash
# Option A: Interactive stress agent (4-step 25%..100% ramp)
pnpm ape interactive
# Then inside interactive shell:
# /stress-agent <appId>

# Option B: Run a saved Reusable Asset with the P14 stress profile
pnpm ape asset run <assetId> --profile stress --approve --approved-by <actor>
```

---

## 6. Example Scenario

You want to stress-test `mock-shop` up to 40 VUs in 4 steps (`10 -> 20 -> 30 -> 40 VUs`) to see where `GET /api/products` latency crosses 1000 ms:

```bash
# Via Reusable Asset stress profile
pnpm ape asset run mock-shop-browse --profile stress --approve --approved-by qa-lead
```

Or inside `pnpm ape interactive`:

```text
/stress-agent mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Stress test completed for mock-shop (local_jmeter)
Steps executed: 25% -> 50% -> 75% -> 100%
Thresholds: p95 <= 1000ms, error-rate <= 5%
Reports written:
  - artifacts/mock-shop/reports/<runId>.html
  - artifacts/mock-shop/reports/<runId>.md
  - artifacts/mock-shop/reports/<runId>.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Blocked by policy (`maxConcurrentUsers`)** | Requested `approvedMaxVus` exceeded `100` (default policy ceiling). | Lower the target ceiling to `<= 100` or obtain authorized policy adjustment in `config/policies/default-policy.json`. |
| **Target server becomes unresponsive mid-test** | Server exhausted connections or memory at higher steps. | Use `pnpm ape cancel <runId>` if needed, inspect server logs, and lower the step ceiling. |
| **Run paused in `awaiting_approval`** | Stress profile started without `--approved-by`. | Resume with `pnpm ape asset resume <runId> --approve --approved-by <actor>`. |

---

## 9. Limitations

- **Local generator capacity:** High-VU stress runs on a single laptop can saturate the load generator's own CPU/sockets before saturating a large remote server.
- **No automatic infrastructure scaling telemetry:** Unless `ResourceUtilizationSummary` (CPU, memory, DB latency) is supplied, infrastructure root causes remain labeled as unverified hypotheses.

---

## 10. Related Capabilities

- [6.2 Load Testing](LOAD_TESTING.md) — Establishing a normal baseline first
- [6.4 Spike Testing](SPIKE_TESTING.md) — Testing sudden surges rather than gradual steps
- [6.6 Capacity Testing and Estimation](CAPACITY_TESTING.md) — Combining stepped stress runs with analytical capacity estimation
