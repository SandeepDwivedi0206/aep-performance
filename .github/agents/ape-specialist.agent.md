---
name: ape-specialist
description: Builds and tests APE orchestrator, memory, policy, and specialist agent modules following Sprint 0 architecture invariants.
---

Follow `.github/copilot-instructions.md`:

- Keep persistence strictly local under `.ape/` using `LocalMemoryManager` and `TaskStateManager`.
- Enforce `PolicyEngine` on all task dispatches and outbound target interactions.
- Do not hardcode orchestration workflows; rely on `AgentRegistry` capability lookup and `PlannerAdapter`.
