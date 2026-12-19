# 3.4 Agentic Execution

People often hear the word "agentic" and worry that an autonomous system might run unpredictable actions behind their back. In APE, **agentic execution** means something structured, transparent, and strictly governed: a central supervisor dynamically builds a dependency graph of tasks, assigns each task to the best-matched specialist agent, checks every action against security policy before it runs, records checkpoints after every step, and pauses immediately whenever human approval is required.

---

## Before You Read the Diagram

The sequence diagram below traces a single objective from top to bottom across eight participants:

- **Operator**: You (via CLI, Interactive Shell, or Cursor/MCP).
- **Runtime Facade (`MasterOrchestratorFacade`)**: The shared entry point in `@ape/runtime`.
- **Master Supervisor (`MasterSupervisor`)**: The orchestration engine in `@ape/orchestrator`.
- **Planner Adapter (`PlannerAdapter`)**: Builds and updates the task Directed Acyclic Graph (DAG) dynamically from objective inputs and available agent capabilities.
- **Agent Registry (`AgentRegistry`)**: Tracks all 16 live agents and atomically reserves an available specialist for each ready task.
- **Policy Engine (`PolicyEngine`)**: Enforces domain allowlists, read-only rules, timeouts, and approval gates.
- **Specialist Agent**: The selected `AgentExecutor` performing the actual work.
- **Local Memory and State**: Atomic JSON/Markdown persistence under `.ape/`.

---

## Agent Lifecycle Sequence Diagram

Source diagram: [`docs/diagrams/AGENT_LIFECYCLE.mmd`](../diagrams/AGENT_LIFECYCLE.mmd)

```mermaid
sequenceDiagram
    actor User as Operator
    participant Facade as Runtime Facade
    participant Sup as Master Supervisor
    participant Planner as Planner Adapter
    participant Reg as Agent Registry
    participant Pol as Policy Engine
    participant Agent as Specialist Agent
    participant Mem as Local Memory and State

    User->>Facade: Submit CLI command, slash command, or objective
    Facade->>Sup: Start orchestration objective
    Sup->>Planner: Create dynamic task DAG from available capabilities
    Planner-->>Sup: Return validated task graph
    loop Until all tasks settle or orchestration pauses
        Sup->>Reg: Select and reserve best available agent for ready task
        Reg-->>Sup: Atomic agent reservation
        Sup->>Pol: Evaluate policy, domain safety, timeout, and approval rules
        alt Approval Required and Not Provided
            Pol-->>Sup: Status needs_approval
            Sup->>Mem: Persist task state and checkpoint
            Sup-->>Facade: Pause for operator approval
            Facade-->>User: Display approval prompt or resume command
        else Allowed by Policy
            Pol-->>Sup: Policy approved with effective timeout
            Sup->>Agent: Execute task with dependency-scoped shared context
            Agent->>Mem: Save progress checkpoints and redacted memory records
            Agent-->>Sup: Return validated AgentResult (findings, evidence, next actions)
            Sup->>Mem: Ingest evidence, resolve conflicts, save result
            opt Adaptive Replan Triggered
                Sup->>Planner: Replan based on blockers, conflicts, or recommendations
                Planner-->>Sup: Return updated DAG revision
            end
        end
    end
    Sup->>Mem: Evaluate completion gates and save execution summary
    Sup-->>Facade: Return final orchestration outcome
    Facade-->>User: Render structured summary and artifact paths
```

---

## What Happens at Each Step (Plain English)

### 1. Dynamic Planning — No Hardcoded Workflows

When you submit a command or objective, `MasterSupervisor` does not run a rigid, hardcoded script. It asks `PlannerAdapter` to build a validated task DAG by matching the objective against the capabilities registered in `AgentRegistry`.

### 2. Atomic Agent Reservation

As each task's dependencies finish, `MasterSupervisor` selects the best available specialist agent from `AgentRegistry` and reserves it atomically (respecting `delegationLimits.maxConcurrentTasks`, which defaults to `4` in `config/policies/default-policy.json`).

### 3. Pre-Execution Policy Gate (Fail-Closed)

Before the agent runs a single line of work, `PolicyEngine` checks:
- Is the target domain in `allowedDomains`?
- Is the action read-only, or does it require approval (such as `execute_load_test` or `mutate_data`)?
- What is the effective timeout (`defaultTaskTimeoutMs: 30000`, capped by `maxTaskTimeoutMs: 120000` or workload-derived budget)?

If approval is required and has not been granted, `PolicyEngine` returns `needs_approval`. APE saves the exact task state and checkpoint to `.ape/`, pauses cleanly, and shows you how to approve and resume.

### 4. Scoped Execution and Managed Memory

When approved, the specialist agent receives only the **dependency-scoped shared context** it needs. During execution, it writes progress checkpoints and secret-redacted records exclusively through `AgentContext.memory` and `AgentContext.checkpoints`. It returns a schema-validated `AgentResult` containing structured findings, evidence references, and `recommendedNextActions`.

### 5. Evidence Ingestion and Adaptive Replanning

`MasterSupervisor` ingests the returned evidence, checks for conflicts across findings, and — if a blocker, conflict, or recommended follow-up action arises — asks `PlannerAdapter` to produce an updated DAG revision (bounded by `maxReplanIterations: 5` and `maxTasksPerPlan: 25`).

### 6. Completion Gates and Durable Summary

Once all tasks settle, `MasterSupervisor` evaluates completion gates, writes a durable execution summary to `.ape/`, and hands the structured outcome back to `MasterOrchestratorFacade` for display in the CLI, Interactive Shell, or Cursor/MCP response.

---

## The 16 Live Specialist Agents

| Group | Live Runtime Agent IDs (`deterministicTestAgent: false`) |
|---|---|
| **Discovery & Verification** | `live-discovery-agent`, `live-auth-intelligence-agent`, `live-api-verification-agent` |
| **Journey & Workload Modeling** | `live-journey-modeling-agent`, `live-correlation-analysis-agent`, `live-workload-modeling-agent` |
| **Script, Execution & Reporting** | `live-script-generation-agent`, `live-load-execution-agent`, `live-performance-analysis-agent`, `live-report-generation-agent`, `live-performance-asset-execution-agent` |
| **P13 Record & Replay** | `live-p13-recording-agent`, `live-p13-test-data-agent`, `live-p13-validation-agent`, `live-p13-compiler-agent`, `live-p13-replay-agent` |

> **Note**: In addition to these 16 live agents, `packages/agents/src/` contains 26 deterministic test agent definitions (`deterministicTestAgent: true`) used strictly for automated unit/integration testing and never misrepresented as live autonomous agents.

---

> **Technical Reference**
>
> - Orchestrator implementation: [`packages/orchestrator/supervisor/master-supervisor.ts`](../../packages/orchestrator/supervisor/master-supervisor.ts) (`MasterSupervisor`, `PlannerAdapter`, `TaskGraph`, `TaskStateManager`, `CheckpointManager`).
> - Agent contracts and registry: [`packages/agents/src/`](../../packages/agents/src/) and [`docs/architecture/APE_AGENT_CONTRACTS.md`](../architecture/APE_AGENT_CONTRACTS.md).
> - Policy delegation and retry limits: [`config/policies/default-policy.json`](../../config/policies/default-policy.json) (`maxTaskAttempts: 3`, `maxDelegationDepth: 3`, `maxTasksPerPlan: 25`, `maxConcurrentTasks: 4`, `maxReplanIterations: 5`, `maxOrchestrationDurationMs: 300000`).

---

## Related Documentation

- [3.2 System Overview](SYSTEM_OVERVIEW.md)
- [3.5 Execution Lifecycle](EXECUTION_LIFECYCLE.md)
- [7.2 Agent Catalog](../07-agentic-intelligence/AGENT_CATALOG.md)
- [7.4 Orchestration](../07-agentic-intelligence/ORCHESTRATION.md)
- [7.7 Recovery and Self-Healing](../07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md)
