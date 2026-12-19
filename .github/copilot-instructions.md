# GitHub Copilot Instructions — APE (Agentic Performance Engineering Framework)

## Project Identity

APE is a **local-first, CLI-only Agentic Performance Engineering Framework** built on **Node.js, TypeScript (strict mode), and pnpm workspaces**. Its central intelligence is a **Master Orchestrator** (`@ape/orchestrator`) that plans, delegates, coordinates, checkpoints, and evaluates specialist agents (`@ape/agents`).

APE is **not** a web dashboard or a simple AI script generator.

## Non-Negotiable Architecture Rules

1. **Local-Only Persistence**
   - Persist all application knowledge, agent memory, task state, checkpoints, and indexes exclusively in the local filesystem under `.ape/`.
   - **Never** add PostgreSQL, SQLite, Redis, vector databases, or cloud storage dependencies.
   - Keep persisted JSON (`canonicalJsonStringify`) and Markdown (`<!-- ape:memory-meta ... -->`) deterministic and Git-friendly.

2. **Strict Separation of Concerns**
   - `@ape/shared`: Contracts, Zod schemas, structured logging, typed errors, atomic file & lock primitives.
   - `@ape/policy`: Centralized security policy checks (`PolicyEngine`).
   - `@ape/memory`: Managed JSON + Markdown memory store (`LocalMemoryManager`).
   - `@ape/agents`: `AgentRegistry`, `AgentExecutor`, and specialist agents.
   - `@ape/orchestrator`: `MasterSupervisor`, `PlannerAdapter`, `TaskGraph`, `TaskStateManager`, `CheckpointManager`.
   - `@ape/integrations`: Policy-guarded integration contracts.
   - `@ape/cli` (`apps/cli`): CLI entrypoint (`ape`). Do not build any web UI.

3. **No Direct Filesystem Access from Agents**
   - Specialist agents in `packages/agents/` must **never** import `node:fs` or `node:fs/promises`.
   - Agents must read/write knowledge via `context.memory` and checkpoints via `context.checkpoints`.

4. **No Hardcoded Orchestration Workflows**
   - Never hardcode fixed agent pipelines. Resolve tasks dynamically via `AgentRegistry` capabilities and replan from `AgentResult.recommendedNextActions`.
   - Keep `PlannerAdapter` and `AgentExecutor` independent of any specific LLM provider.
   - Clearly label deterministic test/scaffold components (`DeterministicPlannerAdapter`, `deterministicTestAgent: true`) and never pretend they are LLM-powered autonomous agents.

5. **Strong Typing & Zod Validation**
   - Keep TypeScript `strict: true` and `noUncheckedIndexedAccess: true`. Never use `any`.
   - Validate all persisted and external payloads with Zod before writing and after reading.

6. **Mandatory Security Policy Enforcement**
   - Never bypass `PolicyEngine` checks for allowed domains, read-only exploration by default, approval-required actions, max task attempts, execution timeouts, or delegation depth limits.

7. **Test-First Implementation & Minimal Abstractions**
   - Write Vitest unit, integration, and architecture tests in `tests/` for all behavioral changes.
   - Avoid speculative abstractions or premature performance testing engines not in scope for the current sprint.
