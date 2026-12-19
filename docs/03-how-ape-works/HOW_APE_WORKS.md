# 3.1 How APE Works

If you have never used an agent-based testing tool before, the easiest way to understand **Agentic Performance Engineering (APE)** is to compare it to a well-organized engineering team working in a single secure workshop.

Instead of one giant script trying to do everything at once, APE splits performance engineering into clear, specialized roles — discovery, authentication, API verification, journey modeling, correlation, workload design, script generation, load execution, analysis, and reporting — and coordinates them through one central supervisor, one security rulebook, and one local filing cabinet.

---

## The Five Building Blocks of APE

1. **One Unified Front Door (`@ape/runtime`)**
   Whether you type a CLI command (`pnpm ape run ...`), use the interactive shell (`pnpm ape interactive`), or call a tool from Cursor via Model Context Protocol (`@ape/mcp`), your request enters the exact same runtime facade (`MasterOrchestratorFacade`). Nothing bypasses safety rules.

2. **A Dynamic Supervisor (`@ape/orchestrator`)**
   When an objective starts, the `MasterSupervisor` asks a planner (`PlannerAdapter`) to build a **Directed Acyclic Graph (DAG)** of tasks based on what needs to happen and which specialist agents are available. Tasks run in dependency order, checkpoints are saved after every step, and the plan can adapt if a blocker or new recommendation appears.

3. **16 Live Specialist Agents (`@ape/agents`)**
   Each specialist agent focuses on one domain (for example, `live-discovery-agent` discovers endpoints, `live-script-generation-agent` builds JMeter/k6 scripts, and `live-report-generation-agent` creates HTML/Markdown/JSON reports). Agents never touch the raw filesystem directly — they read and write exclusively through managed memory and checkpoint facades so every record is validated and redacted.

4. **A Strict Security Rulebook (`@ape/policy`)**
   Before any task executes, the `PolicyEngine` checks domain allowlists, read-only rules, production-target blocks, load safety caps (virtual users, requests per second, duration), timeout limits, and human approval requirements. If approval is missing, APE **fails closed** — it pauses cleanly, saves a checkpoint, and waits for explicit operator sign-off.

5. **Local-First Persistence (`.ape/`, `config/`, `performance-tests/`, `artifacts/`)**
   Every piece of knowledge, state, credential (encrypted), reusable script, raw sample file, and finished report stays right inside your workspace folder. You can inspect, version, audit, or archive your work with standard tools.

---

## How the Four Deep-Dive Sections Fit Together

Chapter 03 walks through APE from the outside in:

| Section | What You Will Learn |
|---|---|
| [3.2 System Overview](SYSTEM_OVERVIEW.md) | The complete architecture: how the 3 user surfaces, 9 packages, local storage, and external load engines connect |
| [3.3 End-to-End Workflow](END_TO_END_WORKFLOW.md) | The 11-stage journey from `ape init` to finished HTML reports, plus the shortcut for direct asset re-runs |
| [3.4 Agentic Execution](AGENTIC_EXECUTION.md) | How the `MasterSupervisor` plans tasks, reserves agents, enforces approvals, ingests evidence, and replans dynamically |
| [3.5 Execution Lifecycle](EXECUTION_LIFECYCLE.md) | Exactly what happens inside `ape run` / `ape asset run`: policy checks, timeout budgeting, ephemeral secrets, JMeter/k6/deterministic execution, and mandatory reporting |

---

> **Technical Reference**
>
> - Runtime bootstrap and facade: [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts), [`packages/runtime/src/orchestrator-facade.ts`](../../packages/runtime/src/orchestrator-facade.ts).
> - Orchestrator core: [`packages/orchestrator/supervisor/master-supervisor.ts`](../../packages/orchestrator/supervisor/master-supervisor.ts).
> - Unified architecture specification: [`docs/architecture/APE_UNIFIED_RUNTIME_ARCHITECTURE.md`](../architecture/APE_UNIFIED_RUNTIME_ARCHITECTURE.md).

---

## Related Documentation

- [3.2 System Overview](SYSTEM_OVERVIEW.md)
- [3.3 End-to-End Workflow](END_TO_END_WORKFLOW.md)
- [3.4 Agentic Execution](AGENTIC_EXECUTION.md)
- [3.5 Execution Lifecycle](EXECUTION_LIFECYCLE.md)
- [7.1 Agent Overview](../07-agentic-intelligence/AGENT_OVERVIEW.md)
