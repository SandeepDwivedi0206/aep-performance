---
applyTo: '**/*.ts'
---

# APE TypeScript & Testing Instructions

- Enable and respect strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`).
- Validate external and persisted data with Zod schemas from `@ape/shared` or `@ape/policy`.
- Do not import `node:fs` or `node:fs/promises` inside `packages/agents/src/`.
- Accompany every behavioral change with unit, integration, or architecture tests in `tests/`.
