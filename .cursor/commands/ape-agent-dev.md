# `/ape-agent-dev` — Specialist Agent Development Workflow

> **Runtime Note:** Cursor is an optional developer interface. Specialist agents run inside `@ape/agents` and `@ape/orchestrator` via `@ape/cli` without Cursor.

## Objective

Implement or update an APE specialist agent while maintaining strict contract compliance and package boundaries.

## Mandatory Rules

1. **Zero Direct Filesystem Imports**: Never import `node:fs`, `node:fs/promises`, or `fs` in `packages/agents/src/**`. Persist knowledge through `context.memory` (`AgentMemoryFacade`) and progress through `context.checkpoints` (`AgentCheckpointWriter`).
2. **Registry Registration**: Register a valid `AgentDefinition` with explicit `AgentCapability` descriptors in `AgentRegistry` and map any slash command in `AgentCommandRegistry` (`@ape/runtime`).
3. **Dynamic Orchestration**: Never hardcode successor agent IDs. Emit `recommendedNextActions` referencing `requiredCapability` so `MasterSupervisor` and `PlannerAdapter` replan dynamically.
4. **Strict Validation**: Validate inputs and `AgentResult` with Zod; use `NodeNext` `.js` relative imports and zero `any`.
5. **Verification**: Add Vitest unit tests under `tests/unit/` and verify with `pnpm run lint`, `pnpm run typecheck`, and `pnpm run test`.
