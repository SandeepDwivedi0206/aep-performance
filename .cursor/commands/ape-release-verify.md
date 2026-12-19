# `/ape-release-verify` — Full 5-Gate Release Verification

> **Runtime Note:** Cursor is an optional developer interface. Release gates run directly via `pnpm` scripts in any local or CI terminal.

## Objective

Execute all 5 mandatory quality gates before merging or releasing APE changes.

## Commands

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run test
```

## Acceptance Criteria

1. `format:check` passes with zero formatting drift.
2. `lint` passes with zero ESLint errors (including strict TypeScript, `inline-type-imports`, zero `any`, and no `node:fs` in `packages/agents/src/**`).
3. `typecheck` passes across all workspace packages (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`).
4. `build` emits clean declarations and ESM JavaScript for every package.
5. `test` passes all unit and integration suites in Vitest, including `/help`, `/app`, `/credentials`, `/explore`, `/auth-agent`, `/api-agent`, `/ape`, and security/redaction checks.
