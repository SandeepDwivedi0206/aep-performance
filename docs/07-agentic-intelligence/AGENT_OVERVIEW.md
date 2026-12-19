# 7.1 Agent Overview

When people hear the phrase **"AI agents"**, they often picture an unpredictable chatbot making guesses on its own. **Agentic Performance Engineering (APE)** takes a very different, engineering-first approach.

In APE, an **agent** is a focused, single-purpose TypeScript module that performs one well-defined performance engineering job — such as discovering web pages, checking how authentication works, verifying API endpoints, generating a JMeter or k6 script, or analyzing load-test latency. No agent calls a remote Large Language Model (LLM), and no agent is allowed to act outside strict security policies and explicit human approval gates.

This page introduces APE's agentic model in plain English before walking through the exact architectural building blocks.

---

## Seven Core Concepts Explained Simply

Before diving deeper into Chapter 07, it helps to separate seven terms that are often confused in modern software discussions:

| Concept | Plain-English Meaning | What It Is in APE |
|---|---|---|
| **Individual Agent** | A single specialist worker that does one job well (like a lab technician who only runs blood tests). | One registered `AgentDefinition` + executor function (e.g., `live-discovery-agent`, `live-load-execution-agent`). Never calls other agents directly. |
| **Orchestrator** | The project manager who breaks a goal into tasks, assigns each task to the right specialist, checks safety rules, and collects results. | `MasterSupervisor` in `@ape/orchestrator`, paired with a `PlannerAdapter` and `AgentRegistry`. |
| **Agent Workflow** | The dynamic sequence of tasks (a Directed Acyclic Graph, or DAG) that connects multiple specialists to achieve your goal. | A `TaskGraph` built dynamically from your objective and available agent capabilities — never a hardcoded script calling Agent A -> Agent B -> Agent C. |
| **Memory** | The team's organized filing cabinet where verified findings, application profiles, journeys, and past run histories are saved for reuse. | `LocalMemoryManager` storing checksum-verified JSON and Markdown files under `.ape/memory/`. |
| **Tools** | The concrete external engines and adapters that specialists use to interact with real applications or load generators. | Adapters in `@ape/integrations` for HTTP/API probing, Apache JMeter, Grafana k6, `ego(lite)`, and Playwright, plus `@ape/mcp` for external MCP clients. |
| **Policies** | Non-negotiable safety rules enforced before every single task runs (allowed domains, read-only defaults, timeouts, secret redaction). | `PolicyEngine` in `@ape/policy`. Neither agents nor the orchestrator can bypass it. |
| **Human Approval** | A mandatory pause where APE stops and asks an identified human operator to sign off before running anything risky or mutating. | `ApprovalInteractionHandler` + `needs_approval` / `awaiting_approval` pause states requiring explicit `approvedBy` attribution. |

---

## Why APE Uses Multiple Specialist Agents Instead of One Monolith

Performance engineering spans very different disciplines: browser inspection, authentication security, API contract testing, dynamic token correlation, workload math, JMeter/k6 scripting, process supervision, and statistical root-cause analysis.

Splitting those responsibilities across **16 live specialist agents** gives teams four practical benefits:

1. **Least-Privilege Safety**: Discovery, modeling, and analysis agents are `readOnlyByDefault: true`. Only two agents (`live-load-execution-agent` and `live-performance-asset-execution-agent`) can execute load tests, and both set `requiresApproval: true`.
2. **Independent Retries & Checkpointing**: If API verification times out, APE retries or resumes only that task without re-running application discovery.
3. **Evidence Provenance**: Every finding is stamped with the exact agent ID, timestamp, confidence score, and evidence source so you can trace *why* APE reached a conclusion.
4. **Replaceable Capabilities**: Because tasks ask for a **capability** (such as `load-execution` or `performance-analysis`) rather than a hardcoded class name, new specialist implementations can be registered cleanly in `AgentRegistry`.

---

## Agent Architecture Diagram

The diagram below shows how APE's central control plane (`MasterSupervisor`, `AgentRegistry`, `PolicyEngine`, `SharedContextService`, and `LocalMemoryManager`) coordinates the four functional groups of live specialist agents.

```mermaid
flowchart TB
    Supervisor["Master Supervisor\n(Dynamic DAG Planner and Task Coordinator)"]
    Registry["Agent Registry\n(Capability Scoring and Atomic Slot Reservation)"]
    Policy["Policy Engine\n(Allowlist, SSRF, Approvals, Timeouts)"]
    Context["Shared Context and Conflict Resolution"]
    Memory["Local Memory Manager (.ape/memory/)"]

    subgraph DiscoveryAgents["Discovery, Auth, and Verification Agents"]
        A1["Discovery Agent\n(live-discovery-agent)"]
        A2["Auth Intelligence Agent\n(live-auth-intelligence-agent)"]
        A3["API Verification Agent\n(live-api-verification-agent)"]
    end

    subgraph ModelingAgents["Journey, Record-and-Play, and Correlation Agents"]
        A4["Journey Modeling Agent\n(live-journey-modeling-agent)"]
        A5["Correlation Analysis Agent\n(live-correlation-analysis-agent)"]
        A6["P13 Record-and-Play Agents\n(Recording, Test Data, Validation, Compiler, Replay)"]
    end

    subgraph ExecutionAgents["Workload, Script, Asset, and Load Agents"]
        A7["Workload Modeling Agent\n(live-workload-modeling-agent)"]
        A8["Script Generation Agent\n(live-script-generation-agent)"]
        A9["Load Execution Agent\n(live-load-execution-agent)"]
        A10["Reusable Asset Agent\n(live-performance-asset-execution-agent)"]
    end

    subgraph InsightAgents["Analysis and Reporting Agents"]
        A11["Performance Analysis Agent\n(live-performance-analysis-agent)"]
        A12["Report Generation Agent\n(live-report-generation-agent)"]
    end

    Supervisor --> Registry
    Supervisor --> Policy
    Supervisor --> Context
    Registry --> DiscoveryAgents
    Registry --> ModelingAgents
    Registry --> ExecutionAgents
    Registry --> InsightAgents
    DiscoveryAgents --> Memory
    ModelingAgents --> Memory
    ExecutionAgents --> Memory
    InsightAgents --> Memory
```

*Diagram source: [`docs/diagrams/AGENT_ARCHITECTURE.mmd`](../diagrams/AGENT_ARCHITECTURE.mmd)*

### How to Read This Diagram

- **Top layer (Control Plane)**: `MasterSupervisor` never runs load tests or probes APIs itself. It asks `AgentRegistry` to reserve the best specialist for each ready task, checks `PolicyEngine` before dispatch, merges structured findings through `SharedContextService`, and reads/writes durable records through `LocalMemoryManager`.
- **Four specialist groups**:
  1. **Discovery, Auth, and Verification** gather read-only knowledge about an authorized target application.
  2. **Journey, Record-and-Play, and Correlation** turn raw observations or recorded browser sessions into repeatable, correlated user journeys.
  3. **Workload, Script, Asset, and Load** design traffic profiles, generate or validate JMeter/k6 scripts, manage reusable test assets, and execute approved load runs.
  4. **Analysis and Reporting** compute latency/capacity/anomaly statistics and generate self-contained HTML, Markdown, and JSON reports.
- **Zero direct agent-to-agent calls**: Notice there are no arrows directly between specialist boxes. All coordination flows through the supervisor, shared context, and local memory.

---

## Live Runtime Agents vs. Deterministic Test Agents

APE separates production-runtime agents from test-harness agents so developers can run fast, offline automated test suites without confusing simulated agents for real ones:

- **16 Live Runtime Agents** (`deterministicTestAgent: false`): Registered by `registerLiveRuntimeAgents()` and `registerP13RecordPlayAgents()`. They execute real discovery, verification, compilation, JMeter/k6 runs, and statistical analysis via deterministic TypeScript logic.
- **26 Deterministic Test Agents** (`deterministicTestAgent: true`): Located in `packages/agents/src/` and enabled only when running with `--test-mode` or `--deterministic-agents`. They exist strictly for unit, integration, and orchestration testing and are explicitly flagged in metadata so they are never misrepresented as live agents.

---

## Technical Reference

- **Unified Runtime Bootstrap**: [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts)
- **Live Agent Bindings (11 core + asset agents)**: [`packages/runtime/src/live-agent-bindings.ts`](../../packages/runtime/src/live-agent-bindings.ts)
- **P13 Record-and-Play Agents (5 agents)**: [`packages/agents/src/p13-record-play-agents.ts`](../../packages/agents/src/p13-record-play-agents.ts)
- **Agent Registry**: [`packages/agents/src/agent-registry.ts`](../../packages/agents/src/agent-registry.ts)
- **Master Supervisor**: [`packages/orchestrator/supervisor/master-supervisor.ts`](../../packages/orchestrator/supervisor/master-supervisor.ts)

---

## Related Chapters

- [7.2 Agent Catalog](AGENT_CATALOG.md)
- [7.3 Agent Collaboration](AGENT_COLLABORATION.md)
- [7.4 Orchestration](ORCHESTRATION.md)
- [7.8 AI Capabilities and Limitations](AI_CAPABILITIES_AND_LIMITATIONS.md)
