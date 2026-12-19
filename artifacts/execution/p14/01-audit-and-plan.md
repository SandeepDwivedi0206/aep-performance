# P14 Execution Journal — 01: Audit & Implementation Plan

- **Date:** 2026-12-18
- **Phase:** P14 — Reusable Performance Test Asset Management, Import/Validation Governance & Direct Asset Execution
- **Workspace:** `performance` monorepo (`@ape/*`)
- **Security Posture:** Zero raw secrets recorded; all examples and diagnostics use sanitized metadata only.

---

## 1. Host Environment Prerequisites Observed

| Prerequisite | Status | Observed Version / Notes |
| --- | --- | --- |
| Node.js | Available | `v25.2.1` |
| pnpm | Available | `11.18.0` |
| Apache JMeter | Available | `5.6.3` (supports live local JMX execution & replay) |
| k6 | Absent | Not installed on host; k6 inspection, parameterization, and mocked/unit-tested execution paths remain covered, while live k6 execution gracefully reports unavailable binary |
| Playwright | Absent | Not installed on host; P14 direct asset execution is strictly independent of Playwright, browser sessions, and `ego(lite)` |

---

## 2. Existing Agent O Foundation vs. P14 Gap Matrix

| Capability Area | Existing Foundation | P14 Target & Gap Closed |
| --- | --- | --- |
| **Asset Lifecycle States** | 4 lowercase states (`draft`, `validated`, `released`, `deprecated`) | Canonical 7-state uppercase lifecycle (`DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`) with backward-compatible normalization (`normalizeAssetStatus`) and `ALLOWED_ASSET_LIFECYCLE_TRANSITIONS` guard |
| **Manifest & Provenance Metadata** | Basic provenance (`source`, `trusted`, `recordingId`, `journeyId`) and `validation` block | Extended manifest & provenance contracts (`origin`, `journeyId`, `journeyIRVersion`, `supportedEngines`, `engineVersions`, `authenticationProfile`, `replayValidation`, `requiresApproval`, `riskLevel`, `importMetadata`) while preserving backward compatibility with existing on-disk manifests |
| **Static Script Inspection** | Basic regex checks for raw secrets, JMX OS/BeanShell, k6 eval/remote import/open/exec | Structured `ScriptInspectionReport` with `syntaxValid`, `syntaxErrors`, `discoveredDependencies`, `detectedPlugins`, `discoveredTargetUrls`, `unsafePathReferences`, `riskLevel`, `riskReasons`, and `requiresImportApproval` |
| **Run Status, Cancellation & Resume** | `planned`, `awaiting_approval`, `running`, `completed`, `failed`, `blocked` | Added `cancelled` and `rejected` run statuses, cancellation/resume/baseline fields on `AssetRunRecord`, resumable `AssetRunCheckpoint` contract, and `AssetVersionComparison` contract |
| **Runtime Events** | Orchestration & task lifecycle events only | Added asset lifecycle & execution events (`asset_registered`, `asset_imported`, `asset_validated`, `asset_status_changed`, `asset_deprecated`, `asset_approval_required`, `asset_execution_started`, `asset_execution_progress`, `asset_execution_completed`, `asset_execution_failed`, `asset_execution_cancelled`, `asset_execution_resumed`) |
| **Import & Lifecycle Operations** | `registerAsset`, `saveAssetFromRecordPlay`, `deprecateAsset`, `validateAssetIntegrity` | Dedicated import workflow, inspection approval gate, lifecycle transitions, version comparison, and run cancellation/resume (Waves 2–3) |
| **CLI, Slash Commands & MCP Parity** | Core `asset list/show/validate/versions/run/runs/report` commands and 8 MCP tools | Full parity across CLI, Cursor runtime slash commands (`/ape-asset`), and MCP tools for import, approve, promote/transition, compare, cancel, and resume (Waves 3–4) |

---

## 3. Wave 1–5 Workstream Plan & Non-Overlapping File Ownership

| Wave | Workstream | Scope | Exclusive File Ownership |
| --- | --- | --- | --- |
| **Wave 1** | **WS-1: Shared Asset & Lifecycle Contracts + Journal Init** | 7-state lifecycle, extended manifest/provenance/inspection/run/checkpoint/comparison Zod schemas, runtime asset event types, P14 audit journal | `packages/shared/src/asset-contracts.ts`, `packages/shared/src/runtime-contracts.ts`, `packages/shared/src/index.ts`, `artifacts/execution/p14/01-audit-and-plan.md` |
| **Wave 2** | **WS-2: Registry, Static Inspector & Import Governance** | Deep JMX/k6 static inspection, safe import workflow, lifecycle transitions, version comparison, index recovery | `packages/integrations/src/performance-asset-registry.ts`, `packages/integrations/src/index.ts` |
| **Wave 3** | **WS-3: Direct Executor, Checkpoints, Cancel/Resume & Audit** | Approval-gated resumable checkpoints, run cancellation, baseline comparison, runtime event emission, tamper-evident audit entries | `packages/integrations/src/performance-asset-executor.ts`, `packages/runtime/src/*` |
| **Wave 4** | **WS-4: CLI, Slash Command & MCP Surface Parity** | CLI subcommands (`ape asset ...`), `/ape-asset` slash command handlers, MCP asset tools | `apps/cli/src/*`, `packages/mcp/src/*` |
| **Wave 5** | **WS-5: Verification, Unit/Integration Tests & Final Journal** | Comprehensive unit + end-to-end tests (live JMeter 5.6.3 execution, tampering, approval gates, import security, cancel/resume, AI/browser independence), full monorepo build/typecheck/test verification | `tests/unit/p14-*.test.ts`, `tests/integration/p14-*.test.ts`, `artifacts/execution/p14/*` |

---

## 4. Wave 1 Verification Checklist

- [x] Canonical 7-state `AssetLifecycleStateSchema`, `ALLOWED_ASSET_LIFECYCLE_TRANSITIONS`, `normalizeAssetStatus`, and `canTransitionAssetLifecycle` added with full backward compatibility for existing lowercase statuses.
- [x] Extended `AssetManifestBodySchema`, `AssetProvenanceSchema`, `ScriptInspectionReportSchema`, `AssetRunStatusSchema`, `AssetRunRecordSchema`, `AssetRunCheckpointSchema`, and `AssetVersionComparisonSchema` added.
- [x] Extended `RuntimeEventTypeSchema` with asset lifecycle and execution events.
- [x] `pnpm --filter @ape/shared run build` succeeds cleanly.
- [x] `pnpm run typecheck` passes with zero errors across the entire monorepo.
