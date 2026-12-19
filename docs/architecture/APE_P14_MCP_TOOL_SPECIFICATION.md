# APE P14 MCP Server Tool, Resource & Prompt Specification (`@ape/mcp`)

This document specifies the exact Model Context Protocol (MCP) contract implemented by `@ape/mcp` (`packages/mcp/src/index.ts`, `packages/mcp/src/resources.ts`, `packages/mcp/src/prompts.ts`, `packages/mcp/src/bin.ts`).

---

## 1. Protocol, Transport & Core Guarantees

| Property                       | Value                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Package**                    | `@ape/mcp` (`0.1.0`)                                                                                                                                    |
| **Executable / Entry Point**   | `ape-mcp` -> `node packages/mcp/dist/bin.js`                                                                                                            |
| **Transport**                  | Newline-delimited JSON-RPC 2.0 over `stdio` (`stdin` requests / `stdout` responses & notifications; redacted diagnostic logs on `stderr`)               |
| **Protocol Version**           | `2024-11-05`                                                                                                                                            |
| **Capabilities**               | `tools: { listChanged: false }`, `resources: { subscribe: false, listChanged: false }`, `prompts: { listChanged: false }`, `logging: {}`                |
| **Runtime Backing**            | 100% routed through `createApeRuntime({ workspaceRoot, mode: 'non_interactive', sessionId?, knownSecrets? })`                                           |
| **Workspace / Session Config** | `--workspace <dir>` / `-w` (`APE_WORKSPACE_ROOT`, default `process.cwd()`); `--session <id>` / `-s` (`APE_SESSION_ID`) or `initialize.params.sessionId` |

### 1.1 JSON-RPC 2.0 Methods & Error Codes

| Method                      | Behavior                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`                | Negotiates protocol version, optionally initializes/resumes `SessionManager` session via `params.sessionId`, returns `serverInfo` & `capabilities`.                       |
| `notifications/initialized` | Acknowledged with `{}`.                                                                                                                                                   |
| `ping`                      | Health check; returns `{}`.                                                                                                                                               |
| `notifications/cancelled`   | Cancels an in-flight `tools/call` request by `params.requestId` (string or number) with optional `params.reason`.                                                         |
| `tools/list`                | Returns all **36** tool descriptors (`APE_MCP_TOOLS`).                                                                                                                    |
| `tools/call`                | Validates `name`, `arguments`, optional `_meta.progressToken`, runs tool with a per-request `AbortController`, returns `{ content: [{ type: 'text', text }], isError? }`. |
| `resources/list`            | Returns **2** static resource descriptors (`APE_MCP_RESOURCES`).                                                                                                          |
| `resources/templates/list`  | Returns **4** resource template descriptors (`APE_MCP_RESOURCE_TEMPLATES`).                                                                                               |
| `resources/read`            | Reads and returns redacted JSON for a matching `ape://` resource URI.                                                                                                     |
| `prompts/list`              | Returns **4** prompt descriptors (`APE_MCP_PROMPTS`).                                                                                                                     |
| `prompts/get`               | Validates prompt arguments and returns redacted prompt messages.                                                                                                          |

| Error Code / Mechanism     | Meaning                                                                                                                                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32700`                   | JSON parse error on incoming `stdin` line.                                                                                                                                                                                                           |
| `-32601`                   | Unknown JSON-RPC method (`Method not found`).                                                                                                                                                                                                        |
| `-32602`                   | Invalid JSON-RPC parameters, invalid resource URI/prompt arguments, or unhandled protocol-level exception.                                                                                                                                           |
| Tool-level `isError: true` | Tool input Zod validation failure, policy violation (`PolicyViolationError`), `awaiting_approval` pause, entity not found, or execution error—returned inside `result: { content: [{ type: 'text', text }], isError: true }` with all text redacted. |

### 1.2 Secret Redaction Guarantee

Every tool output, tool error message, resource body, prompt message, `notifications/message` event, `notifications/progress` message, and `stderr` log line is scrubbed through `redactUnknownValue()` and `redactSensitiveText()` from `@ape/policy` (including any runtime `knownSecrets`).

### 1.3 Cancellation Protocol (`notifications/cancelled`)

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/cancelled",
  "params": {
    "requestId": 42,
    "reason": "Operator aborted load test"
  }
}
```

- `ApeMcpServer` maps each in-flight `tools/call` `id` to an `AbortController`.
- Receiving `notifications/cancelled` calls `controller.abort(reason)`.
- For `ape_execute_asset` and `ape_resume_asset_run`, the `AbortSignal` propagates directly to `PerformanceAssetExecutor` and its underlying JMeter/k6 child process (`taskkill /T /F` on Windows, `SIGTERM` on POSIX).

### 1.4 Shared Zod Validation Primitives

All tool schemas enforce these strict input primitives:

- **`StrictSafeIdSchema`:** `^(_global|[a-zA-Z0-9][a-zA-Z0-9._-]*)$` (1–128 chars) with explicit rejection of `/`, `\`, `\0`, and `..`.
- **`StrictSemverSchema`:** Valid semver (`^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`), rejecting `/`, `\`, `\0`, and `..`.
- **`SafeFilePathSchema`:** Non-empty string (max 512 chars), rejecting `\0` and any `..` path segment.
- **`SafeActorSchema`:** Trimmed non-empty string (1–128 chars), rejecting `\0`, `\r`, and `\n`.
- **`SafeTextSchema`:** Trimmed non-empty string (1–512 chars), rejecting `\0`.
- **`SafeHttpUrlSchema`:** Valid URL restricted strictly to `http://` or `https://`.
- **`AssetEngineSchema`:** `'jmeter' | 'k6'`.
- **`RecordingEngineSchema`:** `'ego-lite' | 'playwright' | 'controlled-http-recorder'`.

---

## 2. Complete Specification of All 36 MCP Tools

All successful tool calls return `{ content: [{ type: 'text', text: "<pretty-printed redacted JSON>" }] }` (and in programmatic `callTool()` usage, `data` contains the redacted object).

### 2.1 Asset Management Tools (10 Tools)

#### 1. `ape_list_assets`

- **Purpose:** List reusable versioned performance test assets registered in the local APE registry.
- **Input Parameters:**
  - `applicationId` (optional, `StrictSafeIdSchema`): Filter by application ID.
  - `status` (optional, `PerformanceAssetStatusSchema`): Filter by canonical 7-state (`DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`) or legacy lowercase status (`draft`, `imported`, `validating`, `validated`, `released`, `active`, `deprecated`, `blocked`).
  - `engine` (optional, `'jmeter' | 'k6'`): Filter by supported engine.
  - `tag` (optional, `StrictSafeIdSchema`): Filter by tag.
- **Output Shape:** `{ assets: AssetRegistryEntry[] }`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.listAssets(filter)`

#### 2. `ape_get_asset`

- **Purpose:** Retrieve manifest, available workload profile names, and registry index entry for an asset.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `version` (optional, `StrictSemverSchema`; defaults to active version)
- **Output Shape:** `{ manifest: AssetManifest, profiles: string[], entry?: AssetRegistryEntry }`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.getAsset(assetId, version)`

#### 3. `ape_get_asset_manifest`

- **Purpose:** Retrieve the Zod-validated `manifest.json` for an asset's active or specified semver version.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `version` (optional, `StrictSemverSchema`)
- **Output Shape:** `AssetManifest`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.getAssetManifest(assetId, version)`

#### 4. `ape_validate_asset`

- **Purpose:** Verify manifest SHA-256 checksum, script and dependency SHA-256 integrity, secret hygiene, static security inspection status, trust/import approval gate, replay freshness, and engine compatibility.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `version` (optional, `StrictSemverSchema`)
- **Output Shape:** `AssetIntegrityReport` (`{ schemaVersion, assetId, version, valid, checkedAt, manifestChecksumValid, checks, errors, warnings }`)
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.validateAssetIntegrity(assetId, version)`

#### 5. `ape_list_asset_versions`

- **Purpose:** List all immutable semantic versions stored for an asset.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
- **Output Shape:** `{ assetId: string, versions: string[] }`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.listVersions(assetId)`

#### 6. `ape_compare_asset_versions`

- **Purpose:** Compare two immutable semantic versions of an asset (manifest checksum, status, engines, script digests, workload profiles, dependencies, target environments).
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `fromVersion` (**required**, `StrictSemverSchema`)
  - `toVersion` (**required**, `StrictSemverSchema`)
- **Output Shape:** `AssetVersionComparison`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetRegistry.compareAssetVersions(assetId, fromVersion, toVersion)`

#### 7. `ape_import_asset`

- **Purpose:** Statically inspect and import a user-supplied JMeter (`.jmx`) or k6 (`.k6.js` / `.js` / `.mjs`) script into quarantined `IMPORTED` status. **Never auto-executes.**
- **Input Parameters:**
  - `filePath` (**required**, `SafeFilePathSchema`)
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `name` (**required**, `SafeTextSchema`)
  - `environments` (**required**, `Record<StrictSafeIdSchema, AssetEnvironmentTarget>`, non-empty)
  - `description` (optional, `SafeTextSchema`)
  - `version` (optional, `StrictSemverSchema`, default `'1.0.0'`)
  - `engine` (optional, `'jmeter' | 'k6'`; auto-detected from extension if omitted)
  - `tags` (optional, `StrictSafeIdSchema[]`)
  - `createdBy` (optional, `SafeActorSchema`)
  - `defaultEnvironment` (optional, `StrictSafeIdSchema`)
  - `extraAllowedDomains` (optional, `string[]`, each 1–255 chars)
  - `registerBlockedOnFailure` (optional, `boolean`; if `true`, non-secret critical failures register in `BLOCKED` status instead of throwing; raw secrets are **always** rejected)
- **Output Shape:** `{ assetId, version, status, blocked, autoExecuted: false, requiresImportApproval: true, manifest: AssetManifest, inspection: ScriptInspectionReport }`
- **Policy / Approval:** Enforces static syntax, secret hygiene, path containment, plugin/dangerous-construct, and `PolicyEngine` target URL checks. Always requires subsequent explicit approval via `ape_approve_asset_import` before execution.
- **Runtime Delegation:** `runtime.assetImporter.importScriptFile(...)`

#### 8. `ape_approve_asset_import`

- **Purpose:** Re-verify script integrity and static security inspection, then record explicit operator approval for an `IMPORTED` asset version.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `version` (**required**, `StrictSemverSchema`)
  - `approvedBy` (**required**, `SafeActorSchema`)
  - `reason` (optional, `SafeTextSchema`)
  - `activate` (optional, `boolean`; `true` transitions to `ACTIVE`, default `false` transitions to `VALIDATED`)
  - `extraAllowedDomains` (optional, `string[]`)
- **Output Shape:** `{ assetId, version, status, manifest: AssetManifest, entry?: AssetRegistryEntry }`
- **Policy / Approval:** Refuses approval if asset is `BLOCKED`, tampered, or fails critical security/syntax/path checks. Requires non-empty `approvedBy`.
- **Runtime Delegation:** `runtime.assetImporter.approveImport(assetId, version, options)`

#### 9. `ape_register_asset`

- **Purpose:** Register an APE-generated reusable performance test asset with immutable semver snapshot storage and SHA-256 manifest checksum.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `name` (**required**, `SafeTextSchema`)
  - `description` (**required**, `SafeTextSchema`)
  - `scripts` (**required**, non-empty array of `{ engine: 'jmeter' | 'k6', fileName?: SafeFilePathSchema, content: string (non-empty, no NUL) }`)
  - `environments` (**required**, `Record<StrictSafeIdSchema, AssetEnvironmentTarget>`, non-empty)
  - `version` (optional, `StrictSemverSchema`, default `'1.0.0'`)
  - `status` (optional, `PerformanceAssetStatusSchema`)
  - `source` (optional, `'record_and_play' | 'compiled'`, default `'compiled'`)
  - `tags` (optional, `StrictSafeIdSchema[]`)
  - `createdBy` (optional, `SafeActorSchema`)
  - `recordingId`, `journeyId`, `correlationPlanId`, `testDataPlanId` (optional, `StrictSafeIdSchema`)
  - `defaultEnvironment` (optional, `StrictSafeIdSchema`)
  - `extraAllowedDomains` (optional, `string[]`)
- **Output Shape:** `{ assetId, version, status, manifest: AssetManifest, entry?: AssetRegistryEntry }`
- **Policy / Approval:** Refuses overwriting existing immutable (`ACTIVE`/`VALIDATED`) versions, enforces secret hygiene and static inspection via `runtime.policy`.
- **Runtime Delegation:** `runtime.assetRegistry.registerAsset(...)`

#### 10. `ape_rollback_asset_version`

- **Purpose:** Switch the active version pointer of an asset back to a previously validated immutable semver version without mutating any version snapshot.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `targetVersion` (**required**, `StrictSemverSchema`)
- **Output Shape:** `{ assetId, activeVersion, status, manifest: AssetManifest, entry?: AssetRegistryEntry }`
- **Policy / Approval:** Refuses rollback to `BLOCKED`, `IMPORTED`, `DRAFT`, `VALIDATING`, or integrity-failed versions.
- **Runtime Delegation:** `runtime.assetRegistry.rollbackAssetVersion(assetId, targetVersion)`

---

### 2.2 Asset Execution Tools (6 Tools)

#### 11. `ape_execute_asset`

- **Purpose:** Execute a validated reusable performance test asset directly via JMeter or k6 with runtime workload profile injection and zero browser, `ego(lite)`, Journey IR, or AI dependency.
- **Input Parameters:**
  - `assetId` (**required**, `StrictSafeIdSchema`)
  - `version` (optional, `StrictSemverSchema`)
  - `engine` (optional, `'jmeter' | 'k6'`)
  - `profile` (optional, `StrictSafeIdSchema`; default `'smoke'`)
  - `environment` (optional, `StrictSafeIdSchema`)
  - `approve` (optional, `boolean`)
  - `approvedBy` (optional, `SafeActorSchema`)
  - `approvalReason` (optional, `SafeTextSchema`)
  - `timeoutMs` (optional, integer `1000..3600000`)
- **Output Shape:**
  - On completion: `{ run: AssetRunRecord, plan: AssetExecutionPlan, executionIndependence: AssetExecutionIndependence }`
  - On approval gate pause (`isError: true`): `data` contains `{ status: 'awaiting_approval', rule: 'approval_required', requiresApproval: true, runId, approvalRequestId, assetId, version, profile, environment, resumeInstructions }` and `content[0].text` contains the redacted operator message.
- **Policy / Approval:** Enforces all 20 steps of `PerformanceAssetExecutor`: lifecycle gate, import approval gate, SHA-256 integrity, async DNS SSRF + allowlist check, replay freshness, fail-closed approval gate (`load`/`stress`/`spike`/`endurance`/`production`/imported), safety bounds, and `AbortSignal` cancellation.
- **Runtime Delegation:** `runtime.assetExecutor.executeAsset(...)`

#### 12. `ape_get_asset_run`

- **Purpose:** Retrieve the immutable execution record (`execution.json`) for a specific asset run.
- **Input Parameters:**
  - `runId` (**required**, `StrictSafeIdSchema`)
- **Output Shape:** `AssetRunRecord`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetExecutor.getRun(runId)`

#### 13. `ape_list_asset_runs`

- **Purpose:** List immutable execution runs for a specific asset or across the entire workspace (sorted newest first).
- **Input Parameters:**
  - `assetId` (optional, `StrictSafeIdSchema`)
- **Output Shape:** `{ runs: AssetRunRecord[] }`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetExecutor.listRuns(assetId)`

#### 14. `ape_cancel_asset_run`

- **Purpose:** Cleanly cancel an active (`running`) or approval-paused (`awaiting_approval`) asset execution run, aborting any running subprocess and updating `execution.json` and `checkpoint.json`.
- **Input Parameters:**
  - `runId` (**required**, `StrictSafeIdSchema`)
  - `cancelledBy` (optional, `SafeActorSchema`)
  - `reason` (optional, `SafeTextSchema`)
- **Output Shape:** `AssetRunRecord` (`status: 'cancelled'`)
- **Policy / Approval:** Rejects cancelling runs already in terminal states (`completed`, `failed`, `rejected`). Records cancellation in `TamperEvidentAuditLogger`.
- **Runtime Delegation:** `runtime.assetExecutor.cancelRun(runId, options)`

#### 15. `ape_resume_asset_run`

- **Purpose:** Resume an `awaiting_approval` asset execution run from its persisted sanitized `checkpoint.json` after explicit operator approval.
- **Input Parameters:**
  - `runId` (**required**, `StrictSafeIdSchema`)
  - `approved` (**required**, literal `true`)
  - `approvedBy` (**required**, `SafeActorSchema`)
  - `approvalReason` (optional, `SafeTextSchema`)
  - `timeoutMs` (optional, integer `1000..3600000`)
- **Output Shape:** `{ run: AssetRunRecord, plan: AssetExecutionPlan, executionIndependence: AssetExecutionIndependence }`
- **Policy / Approval:** Fails closed unless `approved === true` and `approvedBy` is non-empty; re-verifies asset integrity, SSRF/allowlist policy, and safety bounds before execution; propagates `AbortSignal`.
- **Runtime Delegation:** `runtime.assetExecutor.resumeRun(runId, options)`

#### 16. `ape_get_asset_report`

- **Purpose:** Retrieve the consolidated JSON and Markdown report bundle for a completed asset execution run.
- **Input Parameters:**
  - `runId` (**required**, `StrictSafeIdSchema`)
- **Output Shape:** `{ run: AssetRunRecord, reportJson: Record<string, unknown>, reportMarkdown: string }`
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.assetExecutor.getReport(runId)`

---

### 2.3 P13 Record & Play Canonical Tools (9 Section 9 Tools)

#### 17. `ape_start_recording`

- **Purpose:** Start an authorized browser & HTTP workflow recording with secret redaction, bounded bodies, and SHA-256 capture manifest.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `workflowName` (**required**, `SafeTextSchema`)
  - `startUrl` (**required**, `SafeHttpUrlSchema`)
  - `engine` (optional, `'ego-lite' | 'playwright' | 'controlled-http-recorder'`, default `'ego-lite'`)
  - `allowStateChanges` (optional, `boolean`, default `false`)
  - `approvedBy` (optional, `SafeActorSchema`; required if `allowStateChanges: true`)
  - `sessionId` (optional, `StrictSafeIdSchema`)
- **Output Shape:** `{ recordingId, artifactDir, completenessStatus, manifestSha256 }`
- **Policy / Approval:** Enforces `PolicyEngine` allowed domains and read-only default (`allowStateChanges` requires `approvedBy`). Tracks active handle for `ape_stop_recording`.
- **Runtime Delegation:** `runtime.p13.recordWorkflow(...)`

#### 18. `ape_stop_recording`

- **Purpose:** Stop and finalize an active recording session tracked by the MCP server and emit a `task_completed` runtime event.
- **Input Parameters:**
  - `recordingId` (optional, `StrictSafeIdSchema`; defaults to most recent active recording handle)
  - `sessionId` (optional, `StrictSafeIdSchema`)
  - `applicationId` (optional, `StrictSafeIdSchema`)
  - `reason` (optional, `SafeTextSchema`)
- **Output Shape:** `{ stopped: boolean, recordingId, applicationId?, workflowName?, artifactDir?, stoppedAt, message? }`
- **Policy / Approval:** Non-destructive lifecycle finalization; no approval required.
- **Runtime Delegation:** `ApeMcpServer` recording session registry + `runtime.eventStream.emit(...)`

#### 19. `ape_build_journey`

- **Purpose:** Reconstruct and deterministically validate Canonical Journey IR v2.0.0 from a captured recording.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `recordingId` (**required**, `StrictSafeIdSchema`)
  - `journeyName` (optional, `SafeTextSchema`)
- **Output Shape:** P13 reconstruction result (`{ journey, validation, ... }`)
- **Policy / Approval:** Read-only analysis over local recording artifacts; no approval required.
- **Runtime Delegation:** `runtime.p13.reconstructAndValidateJourney(...)`

#### 20. `ape_validate_journey`

- **Purpose:** Deterministically validate a Canonical Journey IR from either a `recordingId` or an existing persisted `journeyId`.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (optional, `StrictSafeIdSchema`)
  - `recordingId` (optional, `StrictSafeIdSchema`) — **at least one of `journeyId` or `recordingId` is required**
  - `journeyName` (optional, `SafeTextSchema`)
- **Output Shape:** If `recordingId` supplied: `{ valid, journeyId, validation }`. If `journeyId` supplied: `{ valid: true, journeyId, applicationId, schemaVersion, stepCount, journey }`.
- **Policy / Approval:** Read-only; no approval required.
- **Runtime Delegation:** `runtime.p13.reconstructAndValidateJourney(...)` or `runtime.p13.loadJourney(...)`

#### 21. `ape_analyze_correlations`

- **Purpose:** Discover dynamic tokens, CSRF values, session IDs, and entity IDs and build an 8-field `CorrelationPlan` with optional rule approvals.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (**required**, `StrictSafeIdSchema`)
  - `approvedRuleIds` (optional, `StrictSafeIdSchema[]`)
  - `approvedBy` (optional, `SafeActorSchema`)
- **Output Shape:** `CorrelationPlan` bundle
- **Policy / Approval:** Secret-redacted analysis; approval gating for selected correlation rules when required.
- **Runtime Delegation:** `runtime.p13.loadJourney(...)` -> `runtime.p13.correlateJourney(...)`

#### 22. `ape_compile_jmeter`

- **Purpose:** Compile validated Canonical Journey IR + `CorrelationPlan` (+ optional `TestDataPlan`) into a deterministic Apache JMeter `.jmx` script.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (**required**, `StrictSafeIdSchema`)
  - `virtualUsers` (optional, integer `1..10000`, default `5`)
  - `loops` (optional, integer `1..10000`, default `1`)
- **Output Shape:** Compiled JMeter script artifact metadata & SHA-256 checksum
- **Policy / Approval:** Secret-free deterministic compilation; no approval required.
- **Runtime Delegation:** `runtime.p13.compileJourney({ ..., engine: 'jmeter' })`

#### 23. `ape_compile_k6`

- **Purpose:** Compile validated Canonical Journey IR + `CorrelationPlan` (+ optional `TestDataPlan`) into a deterministic k6 JavaScript (`.k6.js`) script.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (**required**, `StrictSafeIdSchema`)
  - `virtualUsers` (optional, integer `1..10000`, default `5`)
  - `loops` (optional, integer `1..10000`, default `1`)
- **Output Shape:** Compiled k6 script artifact metadata & SHA-256 checksum
- **Policy / Approval:** Secret-free deterministic compilation; no approval required.
- **Runtime Delegation:** `runtime.p13.compileJourney({ ..., engine: 'k6' })`

#### 24. `ape_replay_journey`

- **Purpose:** Execute deterministic 1-VU, 1-iteration Apache JMeter replay validation for a compiled journey script prior to load approval.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (**required**, `StrictSafeIdSchema`)
  - `scriptPath` (**required**, `SafeFilePathSchema`)
- **Output Shape:** `OneUserReplayReport` bundle (JSON + Markdown paths & verification status)
- **Policy / Approval:** Enforces `PolicyEngine` allowed domains and secret redaction; 1-VU functional verification requires no load approval.
- **Runtime Delegation:** `runtime.p13.loadJourney(...)` -> `runtime.p13.replayOneUser(...)`

#### 25. `ape_execute_load_test`

- **Purpose:** Execute an explicitly approved, replay-validated load test against the target application.
- **Input Parameters:**
  - `applicationId` (**required**, `StrictSafeIdSchema`)
  - `journeyId` (**required**, `StrictSafeIdSchema`)
  - `scriptPath` (**required**, `SafeFilePathSchema`)
  - `replayReportPath` (**required**, `SafeFilePathSchema`)
  - `approvedBy` (**required**, `SafeActorSchema`)
  - `virtualUsers` (optional, integer `1..10000`, default `3`)
  - `loops` (optional, integer `1..10000`, default `1`)
- **Output Shape:** P13 approved load execution result & metrics summary
- **Policy / Approval:** Requires passing replay report, explicit `approvedBy` operator attribution, and `PolicyEngine` load safety bounds.
- **Runtime Delegation:** `runtime.p13.loadJourney(...)` + `runtime.p13.loadReplayReport(...)` -> `runtime.p13.executeApprovedLoad({ ..., explicitLoadApproval: true })`

---

### 2.4 Backward-Compatible P13 / General Tools (11 Tools)

| #   | Tool Name       | Required Parameters                                                             | Optional Parameters                                                                                  | Output Shape                                                       | Policy / Approval                                                           | Runtime Delegation                                                                                |
| --- | --------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 26  | `ape_record`    | `applicationId`, `workflowName`, `startUrl`                                     | `engine`, `allowStateChanges`, `approvedBy`, `sessionId`                                             | `{ recordingId, artifactDir, completenessStatus, manifestSha256 }` | Allowed domains; `approvedBy` for state changes                             | Alias of `ape_start_recording` -> `runtime.p13.recordWorkflow(...)`                               |
| 27  | `ape_explore`   | _(none)_                                                                        | `applicationId` (`StrictSafeIdSchema`), `url` (`SafeHttpUrlSchema`)                                  | `CommandExecutionResult`                                           | Read-only default; allowed domains                                          | `runtime.executeInput('/ape-explore ...')`                                                        |
| 28  | `ape_journey`   | `applicationId`, `recordingId`                                                  | `journeyName` (`SafeTextSchema`)                                                                     | Journey IR & validation bundle                                     | Read-only                                                                   | Alias of `ape_build_journey` -> `runtime.p13.reconstructAndValidateJourney(...)`                  |
| 29  | `ape_correlate` | `applicationId`, `journeyId`                                                    | `approvedRuleIds`, `approvedBy`                                                                      | `CorrelationPlan` bundle                                           | Secret redaction; rule approval                                             | Alias of `ape_analyze_correlations` -> `runtime.p13.correlateJourney(...)`                        |
| 30  | `ape_data`      | `applicationId`, `journeyId`                                                    | `virtualUsers` (int `1..10000`, default `5`)                                                         | `TestDataPlan` & CSV paths                                         | Secret-free test data enforcement                                           | `runtime.p13.prepareTestData(...)`                                                                |
| 31  | `ape_compile`   | `applicationId`, `journeyId`                                                    | `engine` (`'jmeter' \| 'k6'`, default `'jmeter'`), `virtualUsers` (`1..10000`), `loops` (`1..10000`) | Compiled script bundle                                             | Secret-free deterministic compilation                                       | `runtime.p13.compileJourney(...)`                                                                 |
| 32  | `ape_replay`    | `applicationId`, `journeyId`, `scriptPath`                                      | _(none)_                                                                                             | `OneUserReplayReport` bundle                                       | Allowed domains; 1-VU replay                                                | Alias of `ape_replay_journey` -> `runtime.p13.replayOneUser(...)`                                 |
| 33  | `ape_load`      | `applicationId`, `journeyId`, `scriptPath`, `replayReportPath`, `approvedBy`    | `virtualUsers` (`1..10000`), `loops` (`1..10000`)                                                    | Approved load execution result                                     | Passing replay + explicit `approvedBy` + safety bounds                      | Alias of `ape_execute_load_test` -> `runtime.p13.executeApprovedLoad(...)`                        |
| 34  | `ape_analyze`   | _(none)_                                                                        | `applicationId` (`StrictSafeIdSchema`), `runId` (`StrictSafeIdSchema`)                               | `CommandExecutionResult`                                           | Read-only analysis                                                          | `runtime.executeInput('/ape-analyze ...')`                                                        |
| 35  | `ape_report`    | `applicationId`                                                                 | `recordingId`, `journeyId`                                                                           | `ConsolidatedPerformanceReport` bundle                             | Read-only; SHA-256 & secret redaction                                       | `runtime.p13.buildConsolidatedP13Report(...)`                                                     |
| 36  | `ape_objective` | `objective` (1–2000 chars, no NUL), `applicationId`, `workflowName`, `startUrl` | `engine` (`RecordingEngineSchema`, default `'ego-lite'`)                                             | P13 pipeline bundle (paused before load approval)                  | Enforces `executeLoadAfterReplay: false` (pauses at load approval boundary) | `runtime.p13.runObjectivePipeline({ ..., compileK6Parity: true, executeLoadAfterReplay: false })` |

---

## 3. MCP Resources & Resource Templates

All resources use the `ape://` URI scheme, return `mimeType: "application/json"`, validate URI segments via `assertSafeResourceSegment()` (forbidding `\0`, `/`, `\`, `..`, `%`, and enforcing `SafeIdentifierSchema`), and pass all content through `redactUnknownValue()` + `redactSensitiveText()`.

### 3.1 Static Resources (`resources/list`)

| URI                      | Name                    | Description                                                                             | JSON Response Shape                                                                                                                                                                                                                                                                                                       | Runtime Delegation                                                                                           |
| ------------------------ | ----------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ape://assets`           | Performance Test Assets | Redacted index of all registered reusable performance test assets.                      | `{ count: number, assets: AssetRegistryEntry[] }`                                                                                                                                                                                                                                                                         | `runtime.assetRegistry.listAssets()`                                                                         |
| `ape://workspace/status` | APE Workspace Status    | Redacted session metadata, active application context, policy posture, and asset count. | `{ workspaceRoot, session: { sessionId, activeApplicationId, activeCredentialProfile?, activeOrchestrationId?, environment, updatedAt? }, policy: { readOnlyByDefault, allowedDomainsCount, allowedDomains, approvalRequiredActions, maxTaskAttempts, defaultTaskTimeoutMs, maxTaskTimeoutMs }, assets: { totalCount } }` | `runtime.assetRegistry.listAssets()`, `runtime.policy.getConfig()`, `runtime.sessionManager.getSession(...)` |

### 3.2 Resource Templates (`resources/templates/list`)

| URI Template                      | Name                          | Segment Validation                | JSON Response Shape                                   | Runtime Delegation                                                          |
| --------------------------------- | ----------------------------- | --------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------- |
| `ape://assets/{assetId}/manifest` | Asset Active Manifest         | `assetId`: `SafeIdentifierSchema` | `AssetManifest`                                       | `runtime.assetRegistry.getAssetManifest(assetId)`                           |
| `ape://assets/{assetId}/versions` | Asset Semantic Versions       | `assetId`: `SafeIdentifierSchema` | `{ assetId, activeVersion, versions: string[] }`      | `runtime.assetRegistry.getActiveVersion(assetId)` + `listVersions(assetId)` |
| `ape://assets/{assetId}/runs`     | Asset Immutable Run History   | `assetId`: `SafeIdentifierSchema` | `{ assetId, count: number, runs: AssetRunRecord[] }`  | `runtime.assetExecutor.listRuns(assetId)`                                   |
| `ape://runs/{runId}/report`       | Asset Run Consolidated Report | `runId`: `SafeIdentifierSchema`   | `{ run: AssetRunRecord, reportJson, reportMarkdown }` | `runtime.assetExecutor.getReport(runId)`                                    |

---

## 4. MCP Prompts (`prompts/list` & `prompts/get`)

All 4 prompts validate arguments with Zod and scrub rendered prompt text via `redactSensitiveText()`.

| Prompt Name                    | Description                                                                                                                                                                 | Arguments                                                                                                                                                                                 | Guided Workflow Steps                                                                                                                                                                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ape_execute_asset_workflow`   | Guides safe 20-step execution of a validated reusable performance test asset with integrity verification, runtime workload profile injection, and explicit approval gating. | `assetId` (**required**, `SafeIdentifierSchema`), `engine` (optional, `'jmeter' \| 'k6'`), `profile` (optional, `SafeIdentifierSchema`), `environment` (optional, `SafeIdentifierSchema`) | 1. `ape_get_asset_manifest` -> 2. `ape_validate_asset` -> 3. Confirm engine/profile/env -> 4. `ape_execute_asset` -> 5. Handle `awaiting_approval` via `ape_resume_asset_run` -> 6. Verify `executionIndependence` -> 7. `ape_get_asset_report`                                                       |
| `ape_import_script_review`     | Guides static security inspection, secret hygiene verification, and explicit operator import approval for an externally authored JMeter JMX or k6 JS script.                | `filePath` (**required**, `SafeFilePathSchema`), `applicationId` (**required**, `SafeIdentifierSchema`), `engine` (**required**, `'jmeter' \| 'k6'`)                                      | 1. `ape_import_asset` -> 2. Verify `IMPORTED` quarantine & inspect security findings/plugins/URLs/risk -> 3. Confirm zero secrets/unsafe paths/OS exec -> 4. Present findings to operator -> 5. `ape_approve_asset_import` -> 6. `ape_validate_asset`                                                 |
| `ape_record_to_reusable_asset` | Guides the canonical P13 -> P14 lifecycle (`Record once -> Generate once -> Save permanently -> Execute repeatedly`).                                                       | `applicationId` (**required**, `SafeIdentifierSchema`), `journeyName` (**required**, 1–128 chars, no NUL)                                                                                 | 1. `ape_start_recording` / `ape_stop_recording` -> 2. `ape_build_journey` & `ape_validate_journey` -> 3. `ape_analyze_correlations` & `ape_data` -> 4. `ape_compile_jmeter` / `ape_compile_k6` -> 5. `ape_replay_journey` -> 6. `ape_register_asset` & `ape_validate_asset` -> 7. `ape_execute_asset` |
| `ape_analyze_asset_run`        | Guides baseline comparison, SLA/regression evaluation, and consolidated RCA report review for an immutable asset execution run.                                             | `runId` (**required**, `SafeIdentifierSchema`)                                                                                                                                            | 1. `ape_get_asset_run` -> 2. `ape_get_asset_report` (or `ape://runs/{runId}/report`) -> 3. Compare percentiles, error rate, and RPS against baseline -> 4. Review historical runs via `ape_list_asset_runs` -> 5. Summarize SLA verdicts, RCA, and recommendations without exposing secrets           |
