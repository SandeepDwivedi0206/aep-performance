# 7.8 AI Capabilities and Limitations

Transparency is one of APE's core engineering values. Because the word **"Agentic"** appears in the product name, teams naturally ask: *"Does APE send my application data to OpenAI or Anthropic? Does it hallucinate load scripts? Does it train ML models on my traffic?"*

This page gives a **100% honest, code-verified breakdown** of what APE's intelligence layer actually does today — and what it intentionally does **not** do.

---

## What APE *Actually* Does (Deterministic Agentic Intelligence)

In APE v0.1.0, "agentic" refers to **multi-agent software architecture** — specialized, capability-registered agents coordinated dynamically by a supervisor over a DAG with shared context, evidence-weighted conflict resolution, policy guardrails, and persistent memory.

Specifically, APE provides:

1. **Deterministic Multi-Agent Orchestration**: `MasterSupervisor` dynamically plans task graphs from registered capabilities, selects and reserves agents via quantitative scoring, resolves conflicting findings using weighted evidence rules, and replans up to 5 iterations with SHA-256 cycle detection.
2. **Deterministic Natural-Language Intent Parsing**: `NaturalLanguageIntentParser` (`@ape/runtime`) maps common plain-English CLI requests (e.g., *"explore https://staging.example.com"*) to schema-validated slash commands (`ParsedIntentSchema`) using local deterministic rules — zero network calls.
3. **Rule-Based Correlation & Journey Intelligence**: Automatically identifies dynamic tokens (JWTs, cookies, CSRF tokens, entity IDs), classifies test data, validates Canonical Journey IR, and compiles deterministic JMeter (`.jmx`) and k6 (`.k6.js`) scripts.
4. **Statistical Performance Intelligence**: Computes latency percentiles, SLA verdicts, 5 rule-based bottleneck categories, capacity/knee-of-curve estimates, Ordinary Least Squares (OLS) linear regression trends, +3-run forecasts, Z-score anomaly detection, and baseline regression comparisons.
5. **Epistemic Root-Cause Guard**: Separates **measured facts**, **statistical inferences**, **unverified hypotheses** (capped at `0.95` confidence with required verification steps), and **actionable recommendations** so APE never presents a guess as a confirmed root cause.

---

## What APE Does *Not* Do Today (Explicit Limitations)

| Capability | Current Status in APE v0.1.0 | Code-Verified Reality |
|---|---|---|
| **Remote LLM API Calls (OpenAI, Anthropic, Gemini, Ollama)** | **NOT IMPLEMENTED** | Zero LLM vendor SDKs exist in the repository. No prompts, application URLs, or telemetry are ever sent to external AI APIs. |
| **Autonomous LLM Planner** | **NOT IMPLEMENTED** | `PlannerAdapter` is a vendor-neutral interface; the only implemented adapter today is `DeterministicPlannerAdapter` (`id: 'deterministic-dev-planner'`, `isDeterministicTestAdapter: true`). |
| **Continuous ML Model Retraining** | **NOT IMPLEMENTED** | `RegressionPatternMemoryStore` stores structured JSON regression fingerprints under `.ape/state/learning/`. There is no model training, neural network inference, or online learning. |
| **Unsupervised Autonomous Execution / Self-Healing** | **NOT PERMITTED BY DESIGN** | All 16 live agents are strictly orchestrator-controlled. Load execution, mutating APIs, untrusted script imports, production targets, and adaptive workload increases all fail closed without explicit human `approvedBy` attribution. |
| **Guaranteed Root-Cause Confirmation** | **NOT CLAIMED** | Load-generator metrics alone cannot prove internal server code bugs. APE labels root-cause theories as **unverified hypotheses** and lists concrete verification steps for engineers. |

---

## Why This Design Is an Advantage for Enterprise Teams

Many organizations cannot paste internal staging URLs, API payloads, or performance reports into third-party cloud LLM APIs due to data-residency, compliance, or repeatability requirements.

Because APE runs **100% locally and deterministically**:
- **Zero data exfiltration**: Your discovery bundles, API responses, and performance reports stay strictly on your local filesystem.
- **Zero hallucinated scripts**: Compiled JMeter and k6 scripts are deterministic, reproducible, and schema-validated.
- **Zero surprise API bills or rate limits**: No AI tokens are consumed during discovery, scripting, execution, or reporting.
- **Optional Cursor/MCP Integration**: If you *want* an AI coding assistant in Cursor IDE to help interpret APE reports or drive APE workflows, Cursor can invoke APE's `@ape/mcp` server — while APE's core runtime continues enforcing every single policy, secret-redaction, and human-approval rule.

---

## Technical Reference

- **Vendor-Neutral Planner Interface & Deterministic Adapter**: [`packages/orchestrator/planner/planner-adapter.ts`](../../packages/orchestrator/planner/planner-adapter.ts)
- **Deterministic Intent Parser**: [`packages/runtime/src/intent-parser.ts`](../../packages/runtime/src/intent-parser.ts)
- **Performance Intelligence Engine**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **Architecture Rules**: [`.cursor/rules/ape-architecture.mdc`](../../.cursor/rules/ape-architecture.mdc)

---

## Related Chapters

- [7.1 Agent Overview](AGENT_OVERVIEW.md)
- [7.5 Memory and Learning](MEMORY_AND_LEARNING.md)
- [9.3 Performance Analysis](../09-reporting-and-analysis/PERFORMANCE_ANALYSIS.md)
- [9.5 Recommendations](../09-reporting-and-analysis/RECOMMENDATIONS.md)
