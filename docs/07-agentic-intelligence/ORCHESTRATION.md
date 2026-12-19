# 7.4 Orchestration

If specialist agents are the musicians in an orchestra, **orchestration** is the conductor keeping everyone on the same sheet music, in time, and within the venue's safety rules.

In APE, orchestration is handled by `@ape/orchestrator` — specifically `MasterSupervisor`, `PlannerAdapter`, `TaskGraph`, `TaskStateManager`, and `CheckpointManager`. Every user surface (CLI, Interactive Shell, Cursor slash commands, and MCP server) routes through `MasterOrchestratorFacade` into this exact same orchestration engine.

---

## Step-by-Step Orchestration Lifecycle

The sequence diagram below traces what happens from the moment you submit a command or objective until APE returns a final summary and artifact paths.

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

*Diagram source: [`docs/diagrams/AGENT_LIFECYCLE.mmd`](../diagrams/AGENT_LIFECYCLE.mmd)*

### Walking Through the Lifecycle in Plain English

1. **Dynamic DAG Planning**: `MasterSupervisor` passes your objective and the list of currently registered capabilities to `PlannerAdapter`. The planner returns a validated **Directed Acyclic Graph (DAG)** (`TaskGraph`) where each node is a task and edges represent dependencies (for example, script generation waits for correlation analysis).
2. **Atomic Agent Reservation**: For each task whose dependencies are satisfied, the supervisor asks `AgentRegistry.selectAndReserveBestAgent()` to pick and atomically reserve a concurrency slot on the best matching specialist.
3. **Policy Gate Before Every Dispatch**: Before the specialist executes a single line of work, `PolicyEngine` checks target domain allowlists, read-only rules, attempt counts, delegation limits, timeouts, and human approval requirements.
4. **Pause on Approval**: If a task requires human approval (such as load execution or mutating API calls) and no `approvedBy` identity was provided, APE saves its state and checkpoint to disk and pauses cleanly (`needs_approval`).
5. **Scoped Execution & Checkpointing**: Approved tasks execute with an `AbortController` timeout and dependency-scoped shared context, saving incremental checkpoints and redacted memory records.
6. **Evidence Ingestion & Adaptive Replanning**: The supervisor validates the returned `AgentResult`, ingests evidence, resolves conflicts, and — if blockers, ambiguous conflicts, or `recommendedNextActions` warrant it — asks `PlannerAdapter` to produce an updated DAG revision.
7. **Completion & Event Persistence**: Once all tasks settle and `evaluateObjectiveCompletion` passes, APE writes the full execution event log to `.ape/state/executions/events-<id>.json` and returns the final summary.

---

## How `AgentRegistry` Picks the Best Agent

When multiple agents declare the same capability (or when concurrency slots are busy), `AgentRegistry.selectAndReserveBestAgent()` scores every eligible candidate using a deterministic formula:

- **Specialization weight**: Higher score when the agent's `specializationTags` closely match the task context.
- **Priority multiplier**: Favors higher-priority definitions for the requested capability.
- **Workload free slots**: Favors agents with more available concurrency capacity (`maxConcurrency - activeSlots`).
- **Reliability minus failures**: Rewards historically reliable agents and penalizes agents that recently failed — and explicitly excludes any agent ID listed in the task's `failedAgentIds` during retries.

Reservation is **atomic**, preventing race conditions when parallel tasks run concurrently up to `maxConcurrentTasks`.

---

## Adaptive Replanning & Cycle Protection

Dynamic orchestration must be smart enough to react to surprises (such as an unverified auth flow or an ambiguous conflict), yet strict enough never to get stuck in an infinite loop.

APE enforces two hard boundaries on replanning:

1. **Bounded Iterations (`maxReplanIterations: 5`)**: The supervisor allows at most **5** replanning cycles per objective.
2. **SHA-256 DAG Fingerprinting**: Before accepting a replanned `TaskGraph`, APE computes a deterministic SHA-256 fingerprint of the DAG topology and tasks. If a proposed replan repeats an already-seen DAG fingerprint (a cycle), APE rejects it immediately and surfaces a clear diagnostic.

---

## Planner Adapter Transparency (`DeterministicPlannerAdapter`)

APE's `PlannerAdapter` interface is intentionally **vendor-neutral** — it has zero dependency on any LLM SDK so an AI planner could be plugged in behind the boundary in the future.

In APE v0.1.0, the sole implemented planner is **`DeterministicPlannerAdapter`** (`id: 'deterministic-dev-planner'`, `isDeterministicTestAdapter: true`). It constructs repeatable, capability-driven DAGs using deterministic TypeScript rules — never calling external AI models.

---

## Technical Reference

- **Master Supervisor**: [`packages/orchestrator/supervisor/master-supervisor.ts`](../../packages/orchestrator/supervisor/master-supervisor.ts)
- **Task Graph (DAG)**: [`packages/orchestrator/task-graph/task-graph.ts`](../../packages/orchestrator/task-graph/task-graph.ts)
- **Task State Manager (FSM)**: [`packages/orchestrator/recovery/task-state-manager.ts`](../../packages/orchestrator/recovery/task-state-manager.ts)
- **Planner Adapter**: [`packages/orchestrator/planner/planner-adapter.ts`](../../packages/orchestrator/planner/planner-adapter.ts)
- **Agent Registry Scoring**: [`packages/agents/src/agent-registry.ts`](../../packages/agents/src/agent-registry.ts)
- **Execution Event Store**: `.ape/state/executions/events-<id>.json`

---

## Related Chapters

- [7.3 Agent Collaboration](AGENT_COLLABORATION.md)
- [7.5 Memory and Learning](MEMORY_AND_LEARNING.md)
- [7.6 Policy and Guardrails](POLICY_AND_GUARDRAILS.md)
- [7.7 Recovery and Self-Healing](RECOVERY_AND_SELF_HEALING.md)
