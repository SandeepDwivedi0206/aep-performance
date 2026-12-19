# P14 Wave 3 — WS-4: Shared Runtime Parity, Command Registry, NL Intent Parser, Event Streaming & Live Agent O Bindings

- **Agent**: Agent D (WS-4)
- **Date**: 2026-12-18
- **Status**: Completed (`@ape/runtime` build + workspace `typecheck` exit code 0)

## Exclusive Files Modified / Created

1. `packages/runtime/src/runtime-bootstrap.ts`
2. `packages/runtime/src/command-registry.ts`
3. `packages/runtime/src/intent-parser.ts`
4. `packages/runtime/src/orchestrator-facade.ts`
5. `packages/runtime/src/live-agent-bindings.ts`
6. `artifacts/execution/p14/04-ws4-runtime-parity.md`

## Summary of Changes

### 1. `ApeRuntime` & Event Streaming (`packages/runtime/src/runtime-bootstrap.ts`)
- Instantiated `assetImporter = new PerformanceAssetImporter({ workspaceRoot, registry: assetRegistry, policyEngine: policy })` and exposed `assetImporter` on `ApeRuntime`.
- Wired `onEvent` on `PerformanceAssetExecutor` to bridge all 7 asset execution lifecycle events (`asset_execution_started`, `asset_approval_required`, `asset_execution_progress`, `asset_execution_completed`, `asset_execution_failed`, `asset_execution_cancelled`, `asset_execution_resumed`) into `RuntimeEventStream` with active `sessionId`, `orchestrationId`, `taskId` (`runId`), and `agentId` (`live-performance-asset-execution-agent`).
- Injected `assetImporter` into `MasterOrchestratorFacade` and `registerLiveRuntimeAgents`.

### 2. Command Registry (`packages/runtime/src/command-registry.ts`)
- Preserved all 25 existing slash commands intact and expanded `/ape-asset` to cover all 16 lifecycle/execution actions and all 6 Agent O capabilities.
- Added shared `validateAssetCommandFlags` validator covering `--app`/`--application`, `--format`, `--engine`/`--tool`, `--approve` + `--approved-by`, `--vus`, `--iterations`, `--ramp-up`, `--duration`, and `--url`.
- Registered 9 additional first-class P14 commands (34 total commands):
  - `/ape-asset-list` (`asset-list`)
  - `/ape-asset-show` (`asset-show`)
  - `/ape-asset-validate` (`asset-validate`)
  - `/ape-asset-versions` (`asset-versions`)
  - `/ape-asset-import` (`asset-import`)
  - `/ape-asset-run` (`asset-run`)
  - `/ape-asset-runs` (`asset-runs`)
  - `/ape-asset-report` (`asset-report`)
  - `/ape-github` (`github`) — strictly informational/read-only (never commits, pushes, merges, or creates PRs)

### 3. Natural Language Intent Parser (`packages/runtime/src/intent-parser.ts`)
- Added deterministic entity extraction for `engine` (`jmeter`/`k6`), `environment`, `assetId`, `runId`, `scriptPath`, `importAppId`, and `<profile> profile` phrases.
- Added P14 natural-language rules routing to:
  - `/ape-asset-run` (`"Run <asset-id> using JMeter/k6 with the <profile> profile against <env>"`)
  - `/ape-asset` `list` (`"List saved/reusable performance assets"`)
  - `/ape-asset-import` (`"Import JMX/k6 script <path> for <app>"`)
  - `/ape-asset` `validate` (`"Validate performance asset <asset-id>"`)
  - `/ape-asset` `versions` / `runs` & `/ape-asset-report` (`"Show versions / runs / report for <asset-id|run-id>"`)
  - `/ape-asset` `cancel` / `resume` (`"Cancel / resume asset run <run-id>"`)
- Verified zero regressions on existing NL intent parser tests.

### 4. Shared Runtime Orchestration Facade (`packages/runtime/src/orchestrator-facade.ts`)
- Routed all asset commands (`/ape-asset`, `/ape-asset-list`, `/ape-asset-show`, `/ape-asset-validate`, `/ape-asset-versions`, `/ape-asset-import`, `/ape-asset-run`, `/ape-asset-runs`, `/ape-asset-report`) through ONE unified `handleApeAsset` handler supporting all 16 actions:
  `list`, `show`, `validate`, `versions`, `compare`, `import`, `approve-import`, `register`, `run`, `runs`, `report`, `cancel`, `resume`, `activate`, `deprecate`, `rollback`.
- Emits runtime events for `asset_imported`, `asset_registered`, `asset_validated`, `asset_status_changed`, and `asset_deprecated` in addition to executor-streamed execution events.
- Supports interactive approval prompting via `ApprovalInteractionHandler` (resuming the paused `runId` upon approval) and fail-closed `awaiting_approval` checkpoint persistence with structured `runId` + `resumeCommand` in non-interactive mode.
- Added read-only `/ape-github` handler reporting local git status (when available) and enforcing the P14 no-write GitHub policy.
- All outputs are redacted via `redactUnknownValue` / `redactSensitiveText`.

### 5. Live Agent O Bindings (`packages/runtime/src/live-agent-bindings.ts`)
- Upgraded `live-performance-asset-execution-agent` to support all 6 capabilities cleanly:
  - `performance-asset-execution`
  - `performance-asset-validation`
  - `performance-asset-import`
  - `performance-asset-register`
  - `performance-asset-cancel`
  - `performance-asset-resume`
- Forwarded `context.abortSignal` into both `assetExecutor.executeAsset(...)` and `assetExecutor.resumeRun(...)`.
- Persisted redacted execution/lifecycle metadata through `context.memory.putJson(...)` and incremental progress through `context.checkpoints.save(...)` (with zero `node:fs` usage in `@ape/agents`).

## Verification Results

- `pnpm --filter @ape/runtime run build`: **PASS** (exit code 0)
- `pnpm run typecheck` (all 9 workspace packages + `tsconfig.tests.json`): **PASS** (exit code 0)
- `tests/unit/p14-asset-registry-and-security.test.ts`: **5/5 PASS**
- `tests/unit/p10-1-runtime-credentials.test.ts`: **7/7 PASS**
- `tests/unit/p10-2c-runtime-router-commands.test.ts`: **11/13 PASS** (2 expected failures solely on hardcoded legacy command count `25` vs new `34` after adding the 9 P14 commands — outside WS-4 file ownership, to be updated in Wave 5 tests)
- `tests/integration/p14-reusable-asset-management.test.ts`: Fails in Scenario A (`expected 'draft' to be 'released'` inside Wave 2's `PerformanceAssetRegistry.saveAssetFromRecordPlay` / `inspectPerformanceScript` — outside WS-4 file ownership; flagged for follow-up).
