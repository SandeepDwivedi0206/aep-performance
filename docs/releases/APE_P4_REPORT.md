# APE P4 — Correlation and Dynamic Parameterization Implementation Report

**Date**: 2026-12-18  
**Phase**: P4 (Correlation and Dynamic Parameterization)  
**Decision**: **APPROVED**

---

## 1. Scope

Implement evidence-backed correlation rules (auth tokens, session cookies, CSRF tokens, entity IDs, JSONPath & regex extractors, header & cookie extraction), runtime sample extraction verification, false-positive detection, data dependency graph construction, parameterization bindings, test data strategies, 3 specialist agents (`p4-correlation-agent`, `p4-parameterization-agent`, `p4-test-data-intelligence-agent`), and full contract/adversarial verification.

---

## 2. Design Decisions

- **Hard Mandatory Correlation Gate Readiness**: Unresolved mandatory dynamic values (including missing auth credentials producers for authenticated steps) are explicitly recorded in `unresolvedMandatoryValues` and set `validated: false`, preventing P5 script compilers from silently producing broken load scripts.
- **CSRF vs Auth Token Separation**: Fixed token classification so `csrfToken`/`xsrfToken` responses never masquerade as primary auth tokens (`access_token`).
- **False-Positive Guard**: Static protocol constants (`status`, `ok`, `content-type`, `<3` char values, booleans) are filtered and surfaced in `filteredFalsePositives` for human/agent review.
- **Zero Hardcoded Credentials**: Login credential parameterization binds exclusively to `secret_ref` entries.

---

## 3. Files Changed

- `packages/shared/src/correlation-contracts.ts` (new), `packages/shared/src/index.ts`
- `packages/integrations/src/correlation-engine.ts` (new), `packages/integrations/src/index.ts`
- `packages/integrations/src/journey-intelligence.ts` (CSRF vs auth token classification refinement)
- `packages/agents/src/p4-correlation-agents.ts` (new), `packages/agents/src/index.ts`
- `apps/cli/src/cli-runner.ts`
- `tests/integration/p4-correlation-parameterization.test.ts` (new)

---

## 4. Verification Results

| Gate                    | Result                                              |
| ----------------------- | --------------------------------------------------- |
| `pnpm run format:check` | PASS                                                |
| `pnpm run lint`         | PASS                                                |
| `pnpm run typecheck`    | PASS                                                |
| `pnpm run build`        | PASS                                                |
| `pnpm run test`         | PASS — **16 test files, 75 tests passed, 0 failed** |

---

## 5. Final Decision

**APPROVED** — P4 gate closed. Proceeding to **P5 — Workload Intelligence and Script Generation**.
