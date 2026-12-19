# 9.5 Recommendations

One of the biggest traps in automated performance reporting is **overconfident guessing** — tools that see a slow HTTP response and boldly declare *"Root cause: missing index on orders table!"* without ever inspecting the database.

APE prevents that mistake with a strict **Epistemic Root-Cause Analysis (RCA) Guard** built directly into its Performance Intelligence Engine and report schemas.

---

## The Four-Tier Epistemic RCA Guard

Every APE performance report strictly separates findings into **four distinct tiers** so engineers always know what was directly measured versus what still needs human verification:

| Tier | Field Name | What Goes Here | Honesty Guarantee |
|---|---|---|---|
| **1. Measured Facts** | `measuredFacts` | Direct, indisputable numbers observed during the run (e.g., `p95 = 742 ms`, `errorRatePct = 3.4%`, `throughputRps = 118.4`, `SLA failed`). | 100% grounded in parsed execution artifacts and timestamps. |
| **2. Statistical Inferences** | `statisticalInferences` | Mathematical derivations computed from measured data (e.g., OLS slope, +3-run forecast, Z-score anomaly `z = 2.8`, capacity headroom %, baseline delta `+22%`). | Explicitly labeled as statistical derivations/estimates with confidence scores. |
| **3. Unverified Hypotheses** | `hypotheses` | Plausible engineering explanations for observed bottlenecks (e.g., *"Connection pool exhaustion or unindexed query behind `/api/orders` latency tail"*). | **Confidence is hard-capped at `0.95`**, **never** labeled as a confirmed root cause, and **every hypothesis includes `verificationStepsRequired`** telling engineers how to prove or disprove it. |
| **4. Actionable Recommendations** | `recommendations` | Concrete next engineering or testing actions prioritized by impact and risk. | Every recommendation carries an explicit **`requiresHumanApproval`** boolean flag. |

---

## How to Use `verificationStepsRequired` Effectively

When APE emits an unverified hypothesis (for example, after detecting `endpoint_latency_tail` on `POST /api/checkout`), it attaches concrete `verificationStepsRequired` such as:

- Inspect application server CPU, thread-pool, and garbage-collection telemetry during the test window.
- Profile slow SQL queries or lock waits on the backing database for the affected endpoint.
- Check downstream third-party API latency or rate-limit headers if the endpoint calls external services.
- Re-run an isolated single-endpoint load test after applying a candidate fix and compare against the saved baseline (`ape report <runId> --baseline <baselineId>`).

This turns APE's report into a **structured debugging checklist** for developers and SREs rather than a black-box guess.

---

## Human Approval on Recommendations (`requiresHumanApproval`)

Every item in `recommendations` includes a `requiresHumanApproval` flag:

- **`requiresHumanApproval: false`**: Safe, read-only follow-ups such as reviewing slow-query logs, inspecting endpoint traces, or comparing historical reports.
- **`requiresHumanApproval: true`**: Any action that changes test load upward (such as `proposeAdaptiveWorkloadAdjustment` recommending a `+25%` capacity step-up), modifies production/staging infrastructure, adjusts autoscaling, or re-executes load tests against a target environment.

Even when APE recommends a next load test, **APE never executes it automatically** — an identified human operator must review the recommendation and explicitly approve execution with `approvedBy` attribution.

---

## Turning Recommendations into Verified Improvements (Closed-Loop Workflow)

The most effective way for teams to act on APE recommendations is a repeatable 4-step engineering loop:

1. **Save a Baseline**: Record the current release's performance run as your baseline.
2. **Verify a Hypothesis**: Follow `verificationStepsRequired` in the HTML/Markdown report to confirm the real bottleneck in application/DB telemetry.
3. **Apply & Deploy the Fix**: Ship the optimization (e.g., query index, caching, connection-pool tuning) to your staging environment.
4. **Re-Run & Compare**: Re-execute the exact same validated reusable asset (`ape asset run <assetId> --version <ver> --env staging --approve --approved-by <you>`) and inspect the **Baseline Comparison** section of the new HTML report to verify measurable improvement (`p95`, `p99`, error rate, and throughput).

---

## Technical Reference

- **Epistemic RCA Builder**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **RCA & Recommendation Schemas**: [`packages/shared/src/performance-contracts.ts`](../../packages/shared/src/performance-contracts.ts)
- **Adaptive Workload Approval Policy**: [`packages/orchestrator/src/recovery/adaptive-recovery-service.ts`](../../packages/orchestrator/src/recovery/adaptive-recovery-service.ts)
- **Mandatory Reporting Rules**: [`.cursor/rules/ape-reporting.mdc`](../../.cursor/rules/ape-reporting.mdc)

---

## Related Chapters

- [9.1 Reporting Overview](REPORTING_OVERVIEW.md)
- [9.2 Understanding Reports](UNDERSTANDING_REPORTS.md)
- [9.3 Performance Analysis](PERFORMANCE_ANALYSIS.md)
- [9.4 Bottleneck Identification](BOTTLENECK_IDENTIFICATION.md)
- [7.7 Recovery and Self-Healing](../07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md)
