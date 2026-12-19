# APE P5 — Workload Intelligence and Script Generation Implementation Report

**Date**: 2026-12-18  
**Phase**: P5 (Workload Intelligence and Script Generation)  
**Decision**: **APPROVED**

---

## 1. Scope

Implement concurrency and arrival-rate workload modelling with SLA thresholds and validation, deterministic k6 (`.js`) and Apache JMeter (`.jmx`) script compilers driven exclusively by Canonical Journey IR + CorrelationPlan + WorkloadModel, a hard correlation completeness gate, static analysis/linting/SHA-256/secret-scan validation, 3 specialist agents (`p5-workload-modelling-agent`, `p5-script-generation-agent`, `p5-script-validation-agent`), and CLI commands (`ape workload create|validate`, `ape generate`, `ape validate`).

---

## 2. Design Decisions

- **Hard Correlation Completeness Gate**: `assertCorrelationCompleteForGeneration` refuses to emit either k6 or JMeter scripts whenever `unresolvedMandatoryValues` is non-empty, `CorrelationPlan.validated` is false, or authenticated steps lack an active auth correlation rule.
- **Byte-Deterministic Compilation**: Identical Journey IR + CorrelationPlan + WorkloadModel inputs compile to byte-identical scripts and identical SHA-256 hashes under `artifacts/<appId>/scripts/<engine>/<version>/`.
- **Tamper & Secret Detection**: `validateGeneratedScriptContent` checks SHA-256 integrity against the persisted manifest, verifies syntax/required engine constructs, validates mandatory correlation variable presence, and runs `detectUnredactedSecrets`.

---

## 3. Files Changed

- `packages/shared/src/workload-script-contracts.ts` (new), `packages/shared/src/index.ts`
- `packages/integrations/src/script-generation.ts` (new), `packages/integrations/src/index.ts`
- `packages/agents/src/p5-workload-script-agents.ts` (new), `packages/agents/src/index.ts`
- `apps/cli/src/commands/p5-commands.ts` (new), `apps/cli/src/cli-runner.ts`
- `tests/integration/p5-workload-and-scripts.test.ts` (new)

---

## 4. Verification Results

| Gate                    | Result                                              |
| ----------------------- | --------------------------------------------------- |
| `pnpm run format:check` | PASS                                                |
| `pnpm run lint`         | PASS                                                |
| `pnpm run typecheck`    | PASS                                                |
| `pnpm run build`        | PASS                                                |
| `pnpm run test`         | PASS — **17 test files, 77 tests passed, 0 failed** |

---

## 5. Final Decision

**APPROVED** — P5 gate closed. Proceeding to **P6 — Execution Orchestration**.
