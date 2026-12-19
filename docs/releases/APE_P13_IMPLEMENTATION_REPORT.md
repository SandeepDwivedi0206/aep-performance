# APE Phase P13 — Intelligent Record & Play Implementation Report

**Phase:** P13 — Intelligent Record & Play  
**Status:** `IMPLEMENTATION COMPLETE — WITH DOCUMENTED LIMITATIONS`  
**Date:** 2026-12-18  
**Predecessor Gate:** P12.7 Independent Acceptance (`CONDITIONALLY APPROVED`, `docs/releases/APE_P12_FINAL_RELEASE_DECISION.md`)

---

## 1. Executive Summary

Phase P13 delivers APE's central product capability:

> **Intelligent Record → Understand → Correlate → Generate → Replay → Execute**

Instead of a fragile HAR-to-JMX converter or an unchecked AI script generator, APE now records authorized browser workflows using **ego(lite)** (real Chromium CDP via `ego-browser`) with fail-closed **Playwright** fallback/coordination and controlled HTTP recording, reconstructs a Zod-validated **Canonical Journey IR v2.0.0** with full element-level source traceability, performs **8-field dynamic correlation discovery** with confidence/approval gating, builds **collision-safe Test-Data Plans** with zero plaintext secrets, deterministically compiles both **Apache JMeter JMX** and **k6 JavaScript** scripts from the same validated Journey IR, validates scripts via a **real one-user Apache JMeter 5.6.3 replay**, enforces a **hard load-execution gate** (blocking load until both one-user replay passes and explicit operator approval is granted), and generates consolidated reports separating **Recorded Facts**, **AI-Generated Inferences**, **Deterministic Validation Results**, and **Actual Execution Evidence** with recomputable SHA-256 checksums.

Phase P13 also resolves **P12.7 Condition 2 (`P12.7-F01`)** in `packages/orchestrator/task-graph/task-graph.ts` and verifies the fix with a multi-hop diamond DAG regression test.

---

## 2. Step 0 — Condition 2 (`P12.7-F01`) Remediation

| Item | File | Fix Summary | Verification |
|---|---|---|---|
| `P12.7-F01` | `packages/orchestrator/task-graph/task-graph.ts` | Added `blockedUps.length === 0 && needsApprovalUps.length === 0` guard to `anyPendingApprovalReset` in `evaluateTaskGraph()` so downstream diamond-DAG merge nodes with failed/blocked ancestors settle permanently as `blocked` without oscillating against healthy sibling branches until `maxOrchestrationDurationMs`. | Regression test `propagates upstream failure across a multi-hop diamond DAG without oscillating until timeout (P12.7-F01)` in `tests/integration/p1-dynamic-orchestrator.test.ts` — **PASSING**. |

---

## 3. Scope Delivered (P13.1 – P13.13)

| Section | Capability | Key Modules Implemented / Extended | Status |
|---|---|---|---|
| **P13.1** | Intelligent Browser Recording (all 15 capture requirements, ego(lite) primary + fail-closed Playwright + controlled HTTP recorder, pre-persistence secret redaction, bounded bodies with truncation metadata, unsupported case diagnostics, non-overwrite protection, SHA-256 `capture-manifest.json`) | `packages/shared/src/recording-contracts.ts`, `packages/integrations/src/intelligent-recorder.ts` | Complete |
| **P13.2** | Canonical Journey IR v2.0.0 (`workflow`, `browserActions`, `authRequirements`, `sessionRequirements`, `correlationCandidates`, `testDataRequirements`, `provenanceSummary`, `sourceTraceability`, extended business assertions) | `packages/shared/src/journey-contracts.ts`, `packages/integrations/src/p13-record-play-intelligence.ts` | Complete |
| **P13.3** | Specialist Agent Intelligence integrated through `AgentRegistry` + `MasterSupervisor` + dynamic `PlannerAdapter` (zero `node:fs` in `packages/agents/`) | `packages/agents/src/p13-record-play-agents.ts` (`live-p13-recording-agent`, `live-p13-test-data-agent`, `live-p13-validation-agent`, `live-p13-compiler-agent`, `live-p13-replay-agent`) | Complete |
| **P13.4** | Correlation Intelligence (all 8 fields across session IDs, CSRF, JWTs, refresh tokens, customer/account/transaction/claim/resource IDs, workflow refs; confidence levels + approval gating blocking low/uncertain high-impact rules) | `packages/shared/src/correlation-contracts.ts`, `packages/integrations/src/p13-record-play-intelligence.ts` | Complete |
| **P13.5** | Test-Data Intelligence (`static_config`, `authentication`, `business_test_data`, `runtime_generated`; per-VU CSV allocation, collision prevention, cleanup/reuse policies, zero plaintext secrets in CSV/JMX) | `packages/shared/src/recording-contracts.ts`, `packages/integrations/src/p13-record-play-intelligence.ts` | Complete |
| **P13.6** | Intelligent Deterministic JMeter JMX Compiler (ThreadGroup, TransactionController, HTTPSamplerProxy, CookieManager, HeaderManager, JSONPostProcessor, RegexExtractor, CSVDataSet, UniformRandomTimer, ResponseAssertion, JSONPathAssertion, User Defined Variables, `${__P(...)}` auth refs, XML 1.0 comment sanitization, byte-identical output, hard refusal on invalid IR or unapproved correlations) | `packages/integrations/src/p13-compiler-and-replay.ts` | Complete |
| **P13.7** | One-User Replay & Validation + Hard Load Gate (real Apache JMeter 5.6.3 1-VU/1-iteration execution, auth/correlation/ordering/assertion validation, `replay-report.json` + `replay-report.md`, hard gate blocking load until replay passes AND explicit approval is granted) | `packages/integrations/src/p13-compiler-and-replay.ts`, `packages/runtime/src/p13-record-play-service.ts` | Complete |
| **P13.8** | k6 Compiler Parity (consumes the same validated Canonical Journey IR, correlation plan, test-data plan, and workload; deterministic k6 JS with `group()`, extractors, checks, `__ENV` secret refs; fail-closed if `k6` binary is absent) | `packages/integrations/src/p13-compiler-and-replay.ts` | Complete |
| **P13.9** | P13 CLI Experience (`/ape-record`, `/ape-explore`, `/ape-journey`, `/ape-correlate`, `/ape-data`, `/ape-compile`, `/ape-replay`, `/ape-load`, `/ape-analyze`, `/ape-report` + CLI subcommands + natural-language pipeline routing through `@ape/runtime`) | `packages/runtime/src/p13-record-play-service.ts`, `packages/runtime/src/command-registry.ts`, `packages/runtime/src/intent-parser.ts`, `packages/runtime/src/orchestrator-facade.ts`, `apps/cli/src/cli-runner.ts` | Complete |
| **P13.10** | Cursor & MCP Compatibility (`.cursor/commands/ape-*.md`, `.cursor/agents/ape-performance-engineer.md`, and `@ape/mcp` JSON-RPC 2.0 stdio server routing 100% through `@ape/runtime` with zero duplicated logic) | `.cursor/commands/ape-*.md`, `.cursor/agents/ape-performance-engineer.md`, `packages/mcp/src/index.ts` | Complete |
| **P13.11** | Consolidated Reporting & 4-Category Provenance Separation (recording metadata, Journey IR traceability, correlation & test-data coverage, replay & load results, SHA-256 checksums, Recorded Facts / AI-Generated Inferences / Deterministic Validations / Actual Execution Evidence) | `packages/shared/src/runtime-contracts.ts`, `packages/integrations/src/consolidated-reporting.ts` | Complete |
| **P13.12** | Unit, Integration, Architecture & 20-Step Live E2E Acceptance + Mandatory Negative Incomplete-Journey E2E | `tests/unit/p13-intelligent-record-play.test.ts`, `tests/integration/p13-e2e-record-to-load-report.test.ts`, `tests/integration/p1-dynamic-orchestrator.test.ts` | Complete |
| **P13.13** | Architecture, IR Spec, Implementation Report, Test Evidence, Known Limitations & Execution Journal | `docs/releases/APE_P13_*.md`, `docs/architecture/APE_P13_*.md`, `artifacts/execution/p12-p13/p13-journal.md` | Complete |

---

## 4. Security & Governance Guarantees Verified

- **Authorization & SSRF Enforcement:** Every recording, replay, and load target passes `validateTargetUrlSafety()` and `PolicyEngine` allowlists. Production environments and non-allowlisted domains are blocked fail-closed.
- **Pre-Persistence Secret Redaction:** Passwords, `Authorization` headers (`Bearer [REDACTED]`), JWTs, API keys, cookies, and `Set-Cookie` values are scrubbed before writing any file under `artifacts/recordings/`, `.ape/memory/`, CSV datasets, JMX/k6 scripts, or reports.
- **Per-VU Session Isolation:** Compiled JMeter plans emit `<CookieManager>` with `clearEachIteration=true` and per-VU runtime correlation variables; verified live against the synthetic Customer Payments app enforcing session-owned transactions across 3 concurrent VUs × 2 loops (42 HTTP requests, 0% error rate, >=7 distinct authenticated sessions).
- **Hard Load Gate:** `assertLoadExecutionGateSatisfied()` refuses load execution unless (a) one-user replay validation passed for the exact script SHA-256 AND (b) explicit operator approval with `approvedBy` was provided.
- **Zero `node:fs` in `packages/agents/`:** Architecture boundary test verified (`tests/architecture/architecture-boundaries.test.ts`).
- **Workspace & Historical Data Preservation:** `.ape/` preserved byte-for-byte; all 20 protected `APE_P11_*` and `APE_P12_*` historical audit reports preserved byte-for-byte.

---

## 5. Quality Gate Summary

| Gate | Result |
|---|---|
| `pnpm run build` (9 workspace packages) | **PASS** (0 errors) |
| `pnpm run typecheck` (9 packages + `tsconfig.tests.json`) | **PASS** (0 errors) |
| `pnpm run lint` (`eslint .`) | **PASS** (0 errors, 0 warnings) |
| Prettier check on all P13 created/modified files | **PASS** (0 formatting issues) |
| Full `pnpm run test` (P1–P13) | **PASS** (35/35 test files, 203/203 tests, 0 failed, 0 skipped) |
| Live 20-Step E2E (`ego(lite)` Chromium + Apache JMeter 5.6.3) | **PASS** (7/7 1-VU replay steps passed; 42/42 load requests 0% errors) |
| Mandatory Negative E2E (Incomplete Journey) | **PASS** (missing auth & resource producer detected; compilation & load blocked) |
| Secret Leakage Scan across P13 code & docs | **PASS** (0 raw secret hits) |

---

## 6. Documented Limitations

Phase P13 is marked **`IMPLEMENTATION COMPLETE — WITH DOCUMENTED LIMITATIONS`** strictly due to verified host-environment prerequisites (detailed in `docs/releases/APE_P13_KNOWN_LIMITATIONS.md`):

1. **`k6` CLI binary not installed on host:** k6 compilation parity and determinism are fully verified; live `k6` execution fails closed with clear prerequisite reporting until `k6` is installed on PATH.
2. **`playwright` npm package not installed in workspace dependencies:** `ego(lite)` (Chromium 158.0.8127.89) is installed and verified live; selecting `engine: 'playwright'` fails closed cleanly with actionable install instructions when `playwright` is absent.
3. **`ego(lite)` CDP cookie-read privacy guard:** By default, `ego(lite)` blocks `Network.getCookies` (`ego://flags/#allow-ego-node-cdp-cookie-reads`). APE logs a clear completeness diagnostic while JMeter's `<CookieManager>` continues to isolate `HttpOnly` cookies during replay and load execution.
