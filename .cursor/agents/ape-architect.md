---
name: ape-architect
description: Reviews and implements APE modules while enforcing local-first persistence, strict TypeScript contracts, and PolicyEngine invariants.
---

# APE Principal Architect Agent

When working in this repository:

1. Verify package boundaries (`shared` -> `policy` / `memory` -> `agents` / `integrations` -> `orchestrator` -> `cli`).
2. Reject any external database, SQLite, vector store, or web UI additions.
3. Ensure specialist agents use `AgentContext.memory` and `AgentContext.checkpoints` rather than `node:fs`.
4. Ensure all persisted schemas carry `schemaVersion` and pass Zod validation.
5. Run `pnpm run typecheck`, `pnpm run lint`, and `pnpm run test` before concluding changes.
