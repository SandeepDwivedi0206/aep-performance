# P14 Wave 4 — WS-6: Complete `@ape/mcp` Server Implementation

**Workstream:** WS-6 (`@ape/mcp` Server — Tools, Resources, Prompts, Validation, Redaction, Streaming, Cancellation & Stdio Entrypoint)  
**Status:** Completed  
**Architecture Invariant:** Thin JSON-RPC 2.0 adapter over `createApeRuntime()` / `ApeRuntime` with zero duplicated orchestration, recording, correlation, compilation, or execution logic.

## Files Created / Modified
- `packages/mcp/package.json` — Added `"bin": { "ape-mcp": "./dist/bin.js" }` and `"@ape/policy": "workspace:*"` dependency for centralized redaction.
- `packages/mcp/src/index.ts` — Complete 36-tool MCP registry, strict Zod input validation, mandatory secret redaction, JSON-RPC 2.0 lifecycle (`initialize`, `ping`, `notifications/initialized`, `notifications/cancelled`, `tools/*`, `resources/*`, `prompts/*`), `RuntimeEventStream` notification forwarding (`notifications/message` & `notifications/progress`), per-request `AbortController` cancellation, and session binding to `runtime.sessionManager`.
- `packages/mcp/src/resources.ts` — Static MCP resources (`resources/list`), resource templates (`resources/templates/list`), and `resources/read` with strict `SafeIdentifierSchema` traversal rejection and mandatory redaction.
- `packages/mcp/src/prompts.ts` — Guided MCP prompts (`prompts/list`, `prompts/get`) with Zod argument validation and output redaction.
- `packages/mcp/src/bin.ts` — Line-delimited JSON-RPC 2.0 stdio transport (`ape-mcp`) logging diagnostics exclusively to `stderr`, draining in-flight requests on `stdin` EOF, and handling `SIGINT`/`SIGTERM` cleanly.

## MCP Tool Registry (36 Tools Total)

### 1. Asset Management (10 Tools)
1. `ape_list_assets`
2. `ape_get_asset`
3. `ape_get_asset_manifest` *(new)*
4. `ape_validate_asset`
5. `ape_list_asset_versions`
6. `ape_compare_asset_versions` *(new)*
7. `ape_import_asset` *(new — registers as `IMPORTED` / `BLOCKED`, never auto-executes)*
8. `ape_approve_asset_import` *(new — requires explicit `approvedBy`)*
9. `ape_register_asset` *(new)*
10. `ape_rollback_asset_version` *(new)*

### 2. Asset Execution (6 Tools)
11. `ape_execute_asset` *(upgraded — per-request `AbortSignal`, `executionIndependence` proof, structured `awaiting_approval` payload with `runId` & resume instructions)*
12. `ape_get_asset_run`
13. `ape_list_asset_runs`
14. `ape_cancel_asset_run` *(new)*
15. `ape_resume_asset_run` *(new — enforces `approved: true` & non-empty `approvedBy` + `AbortSignal`)*
16. `ape_get_asset_report`

### 3. P13 Operations — Section 9 Canonical Names (9 Tools)
17. `ape_start_recording` *(new)*
18. `ape_stop_recording` *(new)*
19. `ape_build_journey` *(new)*
20. `ape_validate_journey` *(new)*
21. `ape_analyze_correlations` *(new)*
22. `ape_compile_jmeter` *(new)*
23. `ape_compile_k6` *(new)*
24. `ape_replay_journey` *(new)*
25. `ape_execute_load_test` *(new — enforces explicit `approvedBy`)*

### 4. Backward-Compatible P13 / General Tools (11 Tools)
26. `ape_record`
27. `ape_explore`
28. `ape_journey`
29. `ape_correlate`
30. `ape_data`
31. `ape_compile`
32. `ape_replay`
33. `ape_load`
34. `ape_analyze`
35. `ape_report`
36. `ape_objective`

## MCP Resources & Resource Templates
- **Static Resources (`resources/list`):**
  - `ape://assets`
  - `ape://workspace/status`
- **Resource Templates (`resources/templates/list`):**
  - `ape://assets/{assetId}/manifest`
  - `ape://assets/{assetId}/versions`
  - `ape://assets/{assetId}/runs`
  - `ape://runs/{runId}/report`

## MCP Prompts (`prompts/list`, `prompts/get`)
1. `ape_execute_asset_workflow` (`assetId`, optional `engine`, `profile`, `environment`)
2. `ape_import_script_review` (`filePath`, `applicationId`, `engine`)
3. `ape_record_to_reusable_asset` (`applicationId`, `journeyName`)
4. `ape_analyze_asset_run` (`runId`)

## Security Controls Verified
- **Strict Zod Validation:** Every tool input, prompt argument, and resource URI segment is validated with `SafeIdentifierSchema` / `SemverStringSchema` / safe path schemas rejecting `..`, `/`, `\`, percent-encoded separators, and NUL bytes.
- **No Dangerous Primitives:** Zero shell execution, unrestricted filesystem, or unrestricted HTTP tools exposed.
- **Mandatory Redaction:** Every tool payload, resource body, prompt message, runtime event notification, and error message passes through `redactUnknownValue` and `redactSensitiveText` from `@ape/policy`.
- **Fail-Closed Approvals:** `ape_import_asset` never auto-executes; `ape_approve_asset_import`, `ape_resume_asset_run`, and `ape_execute_load_test` require explicit operator identity (`approvedBy`).
- **Cancellation & Streaming:** Active requests are tracked in `inFlightRequests` with `AbortController` propagated to `assetExecutor.executeAsset` / `resumeRun`, and cancelled via `notifications/cancelled`. `RuntimeEventStream` events forward as redacted `notifications/message` (and `notifications/progress` when `_meta.progressToken` is provided).

## Verification Results
- `pnpm --filter @ape/mcp run build`: **PASS** (exit code 0)
- `pnpm run typecheck`: **PASS** (all 9 workspace packages + `tsconfig.tests.json`, exit code 0)
- `pnpm exec vitest run tests/unit/p13-intelligent-record-play.test.ts tests/integration/p14-reusable-asset-management.test.ts`: **PASS** (2 test files, 11/11 tests passed)
- Stdio smoke test (`node packages/mcp/dist/bin.js`): **PASS** (36 tools, 2 resources, 4 templates, 4 prompts, full capabilities advertised, traversal rejected on both tool and resource calls, notifications silent on stdout, diagnostics isolated to stderr, clean EOF shutdown).
