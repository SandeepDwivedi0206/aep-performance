# 7.3 Agent Collaboration

In a multi-agent system, individual specialists are only useful if they can share what they learn without stepping on each other's toes or contradicting each other.

In APE, agents **never talk to each other directly**. Instead, they collaborate through three disciplined, supervisor-managed mechanisms:

1. **Dependency-Scoped Shared Context (`SharedContextService`)** — passing verified facts and evidence from upstream tasks to downstream tasks.
2. **Weighted Conflict Resolution (`ConflictResolutionService`)** — deciding which claim wins when two agents report contradictory findings, or spawning a verification task when the evidence is too close to call.
3. **Dynamic Handoffs (`recommendedNextActions`)** — letting an agent propose what capability should run next without hardcoding which specific agent will run it.

---

## 1. Shared Context & Collision Quarantine

Think of `SharedContextService` as a moderated whiteboard managed by `MasterSupervisor`:

- **Dependency-scoped reads**: When a task runs, it does not receive a noisy dump of every file in the workspace. It receives the shared context entries relevant to its objective and upstream dependencies.
- **Evidence ingestion**: Whenever an agent finishes, the supervisor ingests its `findings` and `evidence` into the shared context store.
- **Collision quarantine**: If two agents write conflicting values for the same fact key (for example, two different authentication schemes or conflicting endpoint latency claims), APE does **not** silently overwrite the first value. Instead, it quarantines the collision as a disputed fact and hands it to `ConflictResolutionService`.

---

## 2. How APE Resolves Conflicting Findings

Real-world applications can produce conflicting signals. For instance, a passive browser crawl might guess an endpoint is read-only (`config_reference` or `analysis_note`), while a live HTTP verification probe observes a `401 Unauthorized` response (`http_observation`).

`ConflictResolutionService` scores competing claims using a transparent, deterministic formula rather than guesswork:

### Evidence Source Weights

Each piece of supporting evidence carries a fixed authority weight based on how directly it was observed:

| Evidence Type | Weight | Meaning |
|---|---|---|
| `http_observation` | **0.35** | Direct HTTP request/response observed against the target |
| `artifact_file` | **0.32** | Generated or parsed execution artifact (e.g., JTL, NDJSON, report JSON) |
| `memory_record` | **0.22** | Previously validated, checksum-verified record from `.ape/memory/` |
| `log_excerpt` | **0.20** | Structured log line from an engine or target |
| `config_reference` | **0.14** | Static configuration file or manifest entry |
| `analysis_note` | **0.08** | Derived heuristic note or commentary |

### Scoring & Ambiguity Margin

For each competing claim, `ConflictResolutionService` combines:
- The evidence source weight above,
- The agent's reported `confidence * 0.45`,
- An **environment bonus** (preferring evidence from the exact target environment being tested), and
- A **freshness bonus** (preferring newer observations over stale historical ones).

If the winning claim beats the runner-up by at least the **ambiguity margin (`0.22`)**, APE resolves the conflict automatically and records the winning evidence trail.

If the score gap is **smaller than `0.22`** (too close to call), APE leaves the fact disputed and triggers an **adaptive verification task** so a specialist can re-verify the truth directly before the objective is allowed to complete.

---

## 3. Dynamic Handoffs via `recommendedNextActions`

A core APE architecture rule is **no hardcoded workflows inside agents**. For example, `live-discovery-agent` does not import or call `live-auth-intelligence-agent`.

Instead, when `live-discovery-agent` finishes, it includes structured entries in `AgentResult.recommendedNextActions` specifying:
- `requiredCapability` (e.g., `authentication-intelligence` or `api-verification`),
- `rationale` (why this follow-up is helpful), and
- `priority` / input hints.

`MasterSupervisor` inspects those recommendations, asks `PlannerAdapter` whether the task graph should be extended (within strict replanning and delegation budgets), and dispatches the best available agent from `AgentRegistry`.

---

## 4. Objective Completion Gates (`evaluateObjectiveCompletion`)

Even after all tasks in a plan finish, `MasterSupervisor` does not blindly declare success. It runs `evaluateObjectiveCompletion`, which verifies:

1. **Zero unresolved disputed facts**: Any quarantined conflict must be resolved above the ambiguity margin.
2. **Evidence provenance**: Key findings must link back to concrete, traceable evidence references.
3. **Evidence freshness**: Critical observations must not be stale relative to the current execution window.
4. **No blocking errors**: Required tasks must have completed without unresolved critical blockers.

If any gate fails, the supervisor either triggers a bounded replan (up to `maxReplanIterations: 5`) or marks the objective incomplete with an explicit diagnostic explaining what remains unresolved.

---

## Technical Reference

- **Shared Context Service**: [`packages/orchestrator/context/shared-context-service.ts`](../../packages/orchestrator/context/shared-context-service.ts)
- **Conflict Resolution Service**: [`packages/orchestrator/conflict/conflict-resolution-service.ts`](../../packages/orchestrator/conflict/conflict-resolution-service.ts)
- **Master Supervisor Completion Gates**: [`packages/orchestrator/supervisor/master-supervisor.ts`](../../packages/orchestrator/supervisor/master-supervisor.ts)
- **Agent Development Rules**: [`.cursor/rules/ape-agent-development.mdc`](../../.cursor/rules/ape-agent-development.mdc)

---

## Related Chapters

- [7.2 Agent Catalog](AGENT_CATALOG.md)
- [7.4 Orchestration](ORCHESTRATION.md)
- [7.5 Memory and Learning](MEMORY_AND_LEARNING.md)
