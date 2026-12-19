# APE P14 Wave 2 — WS-3: Hardened 20-Step Asset Execution Engine, JMeter Secret Hygiene & Agent O

## Summary

Completed Wave 2 WS-3 hardening across `packages/integrations/src/execution-engine.ts`, `packages/integrations/src/performance-asset-executor.ts`, and `packages/agents/src/p14-asset-agents.ts`.

## Security Fixes Implemented

1. **Removed Hostname Self-Allowlisting Bypass (`performance-asset-executor.ts`)**
   - Eliminated `parsedTargetUrl.hostname` and untrusted manifest `envConfig.allowedDomains` from `extraAllowedDomains`.
   - Target domain authorization now strictly relies on `PolicyEngine` `allowedDomains` (plus any explicit caller-supplied authorized `extraAllowedDomains`).

2. **Added Async DNS-Rebinding SSRF Protection (`performance-asset-executor.ts`)**
   - Enforced `await this.policyEngine.assertNetworkRequestAllowedAsync({ url: targetUrl, method: 'GET', ... })` before executing any saved script (and again on `resumeRun`), blocking private/loopback/link-local/cloud-metadata DNS rebinding before execution or checkpoint creation.

3. **Eliminated Plaintext JMeter `-J` Secret Exposure & Stray `jmeter.log` (`execution-engine.ts`, `performance-asset-executor.ts`)**
   - `LocalJMeterExecutionAdapter` now separates sensitive runtime properties (`isSensitiveKey`, `ape.auth.*`, or password/secret/token/key/auth patterns) from safe `-J` flags.
   - Sensitive properties are written exclusively to an ephemeral `.properties` file (`chmod 0o600` best-effort), passed to JMeter via `-q <tmpPropsPath>`, and deleted unconditionally in a `finally` block.
   - JMeter logs are directed to `<runDir>/.raw-jmeter.log` via `-j`, redacted via `redactSensitiveText()` into `jmeter.log` / `engine.log`, and `.raw-jmeter.log` is always removed in `finally`.
   - Version preflight (`probeLocalEngineAvailability`) directs JMeter version logs to a temporary file inside the run directory and deletes it in `finally`, preventing stray `jmeter.log` files at the workspace root.
   - All persisted run artifacts (`execution-config.json`, `execution.json`, `checkpoint.json`, `engine.log`) are sanitized and checked via `assertNoRawSecretsInSerializedData`.

4. **Enforced Lifecycle & Import Approval Gates (`performance-asset-executor.ts`)**
   - Normalized lifecycle state via `normalizeAssetStatus(manifest.lifecycleState ?? manifest.status)` and blocked execution for `DEPRECATED`, `BLOCKED`, `IMPORTED`, `DRAFT`, and `VALIDATING`.
   - Blocked user-imported assets (`source === 'imported'` or `origin === 'user-imported'`) unless explicitly import-approved (`importMetadata.importApproved === true` or `provenance.importApprovedBy`), with backward-compatible support for legacy validated/active test fixtures without `importMetadata`.
   - Enforced execution approval for `load`, `stress`, `spike`, `endurance`, `production`, user-imported assets, and `manifest.requiresApproval === true`.

## 20-Step Execution Engine, Cancellation, Pause/Resume & Events

- **Event Streaming Hooks**: Added `onEvent` handler support on `PerformanceAssetExecutorDeps`, `ExecuteAssetRequest`, `CancelAssetRunOptions`, and `ResumeAssetRunOptions` emitting `asset_execution_started`, `asset_approval_required`, `asset_execution_progress`, `asset_execution_completed`, `asset_execution_failed`, `asset_execution_cancelled`, and `asset_execution_resumed`.
- **Engine Availability & Version Preflight**: Added exported `probeLocalEngineAvailability` in `execution-engine.ts` and wired preflight checks into `PerformanceAssetExecutor` to fail closed with actionable prerequisite errors and persisted failed run records when `jmeter` or `k6` binaries are missing.
- **Cancellation (`cancelRun`)**: Added `abortSignal` propagation to child processes, active runs registry (`Map<string, ActiveRunEntry>`), and `cancelRun(runId, options)` supporting active and `awaiting_approval` runs with immutable terminal run protection.
- **Approval-Gated Pause & Resume (`resumeRun`)**: Persists `awaiting_approval` `execution.json` + secret-free `checkpoint.json` (`AssetRunCheckpointSchema`) + `manifest-snapshot.json` + `selected-profile.json` + `execution-config.json`, emits `asset_approval_required`, and throws `PolicyViolationError` with `runId` and `approvalRequestId` details. `resumeRun(runId, options)` validates the checkpoint, re-runs all integrity/lifecycle/SSRF/policy checks, transitions `awaiting_approval -> running -> completed`, and records `resumedAt` / `resumedBy`.
- **Complete Run Artifact Tree**: Every completed run atomically writes `execution.json` (with `scriptChecksum`, `engineVersion`, `baselineRunId`, `artifactChecksumsPath`), `manifest-snapshot.json`, `selected-profile.json`, `execution-config.json`, `engine.log`, `results.jtl` / `results.json`, `report/summary.json`, `report/summary.md`, `report/performance-analysis.json`, `report/baseline-comparison.json`, backward-compatible `report.json` / `report.md`, and `checksums.json`.

## Agent O (`packages/agents/src/p14-asset-agents.ts`)

- Updated `PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION` (`v1.1.0`) to advertise all 6 P14 capabilities: `performance-asset-execution`, `performance-asset-validation`, `performance-asset-import`, `performance-asset-register`, `performance-asset-cancel`, and `performance-asset-resume`.
- Preserved strict architecture boundary: zero `node:fs` / `fs` imports; all persistence routed through `context.memory` and `context.checkpoints`.
