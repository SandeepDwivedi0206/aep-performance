# `/ape-architecture` — APE Architecture & Package Boundary Check

> **Runtime Note:** Cursor is an optional developer interface. All architectural invariants apply to the standalone `@ape/cli` and `@ape/runtime` monorepo.

## Objective

Verify package layering, local-first storage, CLI-only product surface, and dynamic orchestration invariants.

## Verification Checklist

1. **Package Dependency Direction**:
   `@ape/shared` -> `@ape/policy` / `@ape/memory` -> `@ape/agents` / `@ape/integrations` -> `@ape/orchestrator` -> `@ape/runtime` -> `@ape/cli`
2. **Local-First Persistence**: All durable state, memory, checkpoints, and indexes reside exclusively under `.ape/` (no external DBs, SQLite, Redis, or vector stores without an approved ADR).
3. **CLI-Only Surface**: `@ape/cli` (`apps/cli`) is the sole user-facing product interface; no web UIs or HTTP control servers.
4. **Unified Runtime Contracts**: Interactive mode, non-interactive CLI commands, and Cursor commands all share `AgentCommandRegistry`, `NaturalLanguageIntentParser`, `CommandRouter`, `RuntimeEventStream`, `ApprovalInteractionHandler`, and `OutputRenderer` from `@ape/runtime`.
5. **No Vendor LLM Lock-In**: `PlannerAdapter`, `AgentExecutor`, and `NaturalLanguageIntentParser` remain vendor-independent.
