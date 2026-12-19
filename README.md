# APE — Agentic Performance Engineering Framework

APE is a **local-first, CLI-driven Agentic Performance Engineering Framework** built with Node.js, strict TypeScript, and `pnpm`.

Its central intelligence is a **Dynamic Master Orchestrator** (`@ape/orchestrator`) that decomposes objectives, scores and selects specialist agents (`@ape/agents`), coordinates multi-agent collaboration, manages controlled versioned shared context, resolves conflicting findings with evidence, enforces governance & approval boundaries (`@ape/policy`), and persists all durable state, events, and memory locally (`@ape/memory`).

## Quick Start

```bash
pnpm install
pnpm run build

# Workspace & health commands
pnpm ape init
pnpm ape doctor
pnpm ape version

# P1 Dynamic Orchestration commands
pnpm ape orchestrate "Explore checkout APIs and model user journey" --app commerce-web
pnpm ape orchestrate status <orchestrationId>
pnpm ape orchestrate inspect <orchestrationId>
pnpm ape orchestrate history <orchestrationId>
pnpm ape orchestrate resume <orchestrationId> --approve-by operator

# Agent, Task DAG & Memory inspection commands
pnpm ape agent list
pnpm ape agent inspect <agentId>
pnpm ape agent capabilities <agentId>
pnpm ape task list
pnpm ape task inspect <taskId>
pnpm ape task graph <orchestrationId>
pnpm ape app list
pnpm ape memory inspect
```

Add `--json` to any CLI command for structured machine-readable JSON output.

## Monorepo Layout

- `apps/cli` (`@ape/cli`): Primary CLI entrypoint (`ape`).
- `packages/shared` (`@ape/shared`): Contracts, Zod schemas, structured logging, typed errors, atomic file & lock utilities.
- `packages/policy` (`@ape/policy`): Centralized `PolicyEngine` & orchestration governance limits.
- `packages/memory` (`@ape/memory`): Local JSON & Markdown `LocalMemoryManager`.
- `packages/agents` (`@ape/agents`): `AgentRegistry` (with deterministic capability/workload/failure/specialization selection), `RegistryAgentExecutor`, and deterministic test agents.
- `packages/orchestrator` (`@ape/orchestrator`): `MasterSupervisor`, `PlannerAdapter`, `DeterministicPlannerAdapter`, `SharedContextService`, `ConflictResolutionService`, `OrchestrationEventStore`, `TaskGraph`, `TaskStateManager`, and `CheckpointManager`.
- `packages/integrations` (`@ape/integrations`): Policy-guarded external observation contracts.
- `tests/`: Unit, integration, and architecture test suites (`vitest`).
- `docs/`: Architecture, agent contracts, local memory design, security model, and ADRs.
