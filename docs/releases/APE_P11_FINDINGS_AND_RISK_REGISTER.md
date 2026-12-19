# APE P11 — Findings & Risk Register

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Total Findings:** 23 (`0` Critical, `5` High, `11` Medium, `5` Low, `2` Informational)  
**Remediation Status:** Audit-only — zero fixes applied in P11.

---

## Summary Table

| ID | Severity | Component | Title |
|---|---|---|---|
| `P11-F01` | **High** | `@ape/integrations`, `@ape/policy` | Target domain allowlist & private-IP SSRF bypass in `ApplicationRegistry`, `LiveHttpExplorer`, and `ApiVerificationEngine` |
| `P11-F02` | **High** | `@ape/policy`, `.gitignore` | Plaintext secret vault (`.ape/.secrets.local.json`) not gitignored & Windows `chmod(0o600)` no-op |
| `P11-F03` | **High** | `@ape/cli`, `@ape/runtime` | Dual agent registry & broken `ape orchestrate resume` handoff silently falls back to deterministic stubs |
| `P11-F04` | **High** | `@ape/runtime`, `@ape/cli` | `/ape` defaults to synthetic `DeterministicLoadExecutionAdapter` and cannot forward `--execution-mode local` from CLI |
| `P11-F05` | **High** | `@ape/runtime` | Authenticated discovery and API verification not wired in `live-discovery-agent` and `live-api-verification-agent` |
| `P11-F06` | **Medium** | `@ape/integrations`, `@ape/runtime` | `ExecutionOrchestrator.listRuns()` ascending sort causes analysis & reporting agents to select the oldest run |
| `P11-F07` | **Medium** | `@ape/integrations`, `@ape/runtime` | k6 script compiler defects: broken Basic auth header & `APE_BASE_URL` vs `BASE_URL` env mismatch |
| `P11-F08` | **Medium** | `@ape/integrations` | JMeter script compiler & adapter gaps: flattened stages, missing arrival-rate/stop conditions, broken cross-thread auth & CWD `jmeter.log` pollution |
| `P11-F09` | **Medium** | `@ape/integrations`, `@ape/runtime` | `EgoLiteBrowserAdapter` lacks pre-request network interception & SSRF parity, and `/explore` does not expose browser engines |
| `P11-F10` | **Medium** | `@ape/integrations` | `TokenLifecycleManager` lacks real OAuth2 PKCE/OIDC flows, static `--token` resolution, request timeouts & manual redirect guards |
| `P11-F11` | **Medium** | `@ape/integrations`, `@ape/policy` | Missing response byte-size caps & production-environment guard in `LiveHttpExplorer`/`ApiVerificationEngine`, plus Category 5 false-pass |
| `P11-F12` | **Medium** | `@ape/runtime`, `@ape/cli`, `.cursor` | `/resume` unregistered in `AgentCommandRegistry` (fails in `ape exec` & bypasses audit ledger) and Cursor `--format json` flag mismatch |
| `P11-F13` | **Medium** | `@ape/integrations`, `@ape/runtime` | `TamperEvidentAuditLogger` never invoked by runtime paths and lacks file locking on `record()` |
| `P11-F14` | **Medium** | `@ape/integrations`, `@ape/orchestrator` | No live HTTP transports for BlazeMeter/Datadog or live LLM `PlannerAdapter`; APM telemetry unwired in analysis |
| `P11-F15` | **Medium** | `tests/`, `@ape/cli` | Parallel `pnpm run test` fails intermittently (`p1-cli.test.ts` 15s timeout) and piped `ape interactive` hangs past 90s |
| `P11-F16` | **Medium** | `@ape/integrations`, `@ape/runtime` | Consolidated report missing engine version, host metadata, result artifact checksums, regression report wiring & true script validation status |
| `P11-F17` | **Low** | `@ape/runtime` | Fixed 10-task blueprint in `handleAutonomousApe` (`skipRecommendations: true`) conflicts with dynamic replanning invariant |
| `P11-F18` | **Low** | `@ape/runtime` | Incomplete command history & runtime event redaction (`--cookie`, `--refresh-token`, vault secrets not registered in `eventStream`) |
| `P11-F19` | **Low** | `@ape/integrations` | OpenAPI discovery supports JSON only (no YAML) and `LiveHttpExplorer` labels traces `engine: 'deterministic-local'` |
| `P11-F20` | **Low** | `@ape/cli`, `@ape/runtime` | Legacy CLI subcommands bypass `createApeRuntime()` and `NaturalLanguageIntentParser` does not parse bare `<appId>` or auto-select sole app |
| `P11-F21` | **Low** | Repository hygiene | Stray untracked file `console.log('ABSENT` in repo root and `packages/orchestrator/` lacks `src/` subdir |
| `P11-F22` | **Informational** | Host environment | Local host lacks `k6` binary and `playwright` npm package (despite cached Playwright browser binaries) |
| `P11-F23` | **Informational** | `@ape/runtime`, docs | Minor documentation discrepancy on report storage path (`.ape/memory/` vs `artifacts/<appId>/reports/`) |

---

## High-Severity Findings

### `P11-F01` — Target Domain Allowlist & Private-IP SSRF Bypass
- **Severity:** High
- **Affected Component:** `packages/integrations/src/application-registry.ts`, `packages/integrations/src/live-http-explorer.ts`, `packages/integrations/src/api-verification.ts`, `packages/policy/src/security-controls.ts`
- **Evidence:**
  - `packages/integrations/src/application-registry.ts:141-162` builds `effectiveAllowedDomains = [baseHost, ...(input.allowedDomains ?? [])]`, passes it as `extraAllowedDomains` to `policyEngine.assertNetworkRequestAllowed()`, and persists it onto `app.allowedDomains`.
  - `packages/integrations/src/live-http-explorer.ts:410-416` and `packages/integrations/src/api-verification.ts:251-258` independently inject `baseUrl`'s hostname into `extraAllowedDomains`.
  - `packages/policy/src/security-controls.ts:394` skips private/RFC1918 IP blocking when `matchesExplicitAllowlist` is `true`.
- **Reproduction Steps (Safe):** In an isolated temp workspace with default `config/policies/default-policy.json` (`allowedDomains: ["localhost", "127.0.0.1", "*.local.test", "staging.example-commerce.internal"]`), call `ApplicationRegistry.registerApplication({ id: 'test', name: 'Test', baseUrl: 'http://192.168.1.10', environment: 'staging' }, policyEngine)`. Registration succeeds without raising `PolicyViolationError`.
- **Impact:** Any arbitrary public domain or internal RFC1918 private network host bypasses policy-level `allowedDomains` authorization and private-IP SSRF protection.
- **Recommended Remediation:** Remove automatic `baseHost` injection into `extraAllowedDomains` in `ApplicationRegistry`, `LiveHttpExplorer`, and `ApiVerificationEngine`. Validate every registered `baseUrl` and `allowedDomains` entry strictly against `PolicyEngine.config.allowedDomains` (or require explicit policy-file authorization). Never let application-supplied `extraAllowedDomains` weaken RFC1918 SSRF rules unless explicitly allowed in the workspace policy file.
- **Regression Test Recommendation:** Add unit tests asserting that `registerApplication`, `LiveHttpExplorer.explore`, and `ApiVerificationEngine.verifyEndpoints` reject domains and RFC1918 IPs not listed in `PolicyEngine.config.allowedDomains` with `PolicyViolationError`.

### `P11-F02` — Plaintext Secret Vault Excluded from `.gitignore` & Windows Permission No-Op
- **Severity:** High
- **Affected Component:** `packages/policy/src/security-controls.ts`, `.gitignore`
- **Evidence:**
  - `packages/policy/src/security-controls.ts:880-906` writes unencrypted JSON to `.ape/.secrets.local.json` and calls `chmod(vaultPath, 0o600).catch(() => undefined)` (a no-op on Windows NTFS).
  - `.gitignore:1-14` ignores `.ape/**/*.tmp` and `.ape/**/*.lock`, omitting `.ape/.secrets.local.json`.
- **Reproduction Steps (Safe):** Inspect `.gitignore` lines 1–14; run `git check-ignore .ape/.secrets.local.json` (returns non-zero / not ignored).
- **Impact:** Operators configuring credentials via `/credentials configure` in a Git repository risk staging and committing plaintext passwords, API keys, and tokens on `git add .`; on multi-user Windows hosts, NTFS ACLs are not hardened.
- **Recommended Remediation:** Immediately add `.ape/.secrets.local.json` and `.ape/.secrets*` to `.gitignore`. Encrypt the local vault at rest (e.g., OS keychain/DPAPI or authenticated AES-256-GCM with operator/env master key) and add a pre-commit / `ape security verify` check that fails if `.secrets.local.json` is tracked or not gitignored.
- **Regression Test Recommendation:** Add a security test verifying `.gitignore` matches `.ape/.secrets.local.json` and verifying vault files never contain plaintext secret values on disk once encrypted.

### `P11-F03` — Dual Agent Registry & Broken Approval/Resume Handoff Between `@ape/runtime` and `@ape/cli`
- **Severity:** High
- **Affected Component:** `apps/cli/src/cli-runner.ts`, `packages/runtime/src/orchestrator-facade.ts`
- **Evidence:**
  - `apps/cli/src/cli-runner.ts:134-174` (`createDefaultRegistry()` / `createCliSupervisor()`) registers only deterministic P0–P10 agents (`deterministicTestAgent: true`) and never calls `createApeRuntime()` or `registerLiveRuntimeAgents()`.
  - `packages/runtime/src/orchestrator-facade.ts:1474` prints `Resume with: ape orchestrate resume <id> --approve-all --approved-by <operator>` whenever `/ape` or `/load-agent` pauses for approval.
  - `apps/cli/src/cli-runner.ts:515-538` dispatches `ape orchestrate resume` through `createCliSupervisor()`, which lacks all 10 `live-*` agents.
- **Reproduction Steps (Safe):** Run `ape exec "/ape --app <local-app>" --json` until `awaiting_approval`, then execute the printed `ape orchestrate resume <id> --approve-all --approved-by auditor --json` and inspect executed `agentId` values in the task records.
- **Impact:** Operators following APE's own resume guidance silently run deterministic stubs instead of real load execution, performance analysis, and report generation agents.
- **Recommended Remediation:** Unify `apps/cli/src/cli-runner.ts` onto `createApeRuntime()` so `ape orchestrate`, `ape orchestrate resume`, `ape agent list`, `ape exec`, and `ape interactive` share one canonical `AgentRegistry` and `MasterSupervisor`.
- **Regression Test Recommendation:** Add an end-to-end CLI test that pauses `/ape` via `ape exec`, resumes via `ape orchestrate resume`, and asserts all resumed tasks execute `live-*` agents (`deterministicTestAgent: false`).

### `P11-F04` — `/ape` Defaults to Synthetic Load Execution and Cannot Forward `--execution-mode local` via CLI
- **Severity:** High
- **Affected Component:** `packages/runtime/src/runtime-bootstrap.ts`, `packages/runtime/src/orchestrator-facade.ts`, `apps/cli/src/commands/p10-commands.ts`
- **Evidence:**
  - `packages/runtime/src/runtime-bootstrap.ts:146` sets `defaultExecutionMode: options.defaultExecutionMode ?? 'deterministic'`.
  - `apps/cli/src/commands/p10-commands.ts:47,76` (`ape interactive`, `ape exec`) do not accept or pass `--execution-mode` to `createApeRuntime()`.
  - `packages/runtime/src/orchestrator-facade.ts:1299-1305` (`handleAutonomousApe`) builds the `execute` task blueprint without forwarding `flags['execution-mode']` (unlike `handleLoadLifecycleCommand` at lines 904 & 970).
- **Reproduction Steps (Safe):** Inspect `orchestrator-facade.ts:1299-1305` and run `/ape --app <local-app> --execution-mode local` in an isolated workspace; the resulting `ExecutionRunRecord` uses `executionMode: 'deterministic'`.
- **Impact:** Operators cannot run real local k6 or JMeter load tests through the flagship `/ape` command from the CLI.
- **Recommended Remediation:** Support `--execution-mode <local|local_k6|local_jmeter|deterministic>` in `/ape`, `ape interactive`, and `ape exec`, forward it into `handleAutonomousApe`'s `execute` blueprint, and require explicit `--execution-mode deterministic` (or clear banner warning) rather than silently defaulting production CLI invocations to synthetic execution.
- **Regression Test Recommendation:** Add an integration test verifying `/ape --execution-mode local --engine jmeter` forwards `executionMode: 'local_jmeter'` into the `execute` task input and fails closed if the local engine binary is unavailable.

### `P11-F05` — Authenticated Discovery and API Verification Not Wired in Live Runtime Agents
- **Severity:** High
- **Affected Component:** `packages/runtime/src/live-agent-bindings.ts`
- **Evidence:**
  - `packages/runtime/src/live-agent-bindings.ts:477-489` (`live-discovery-agent`) calls `discoveryService.runDiscovery()` without passing `authHeaders` or `resolveAuthHeaders`.
  - `packages/runtime/src/live-agent-bindings.ts:955-965` (`live-api-verification-agent`) calls `engine.verifyEndpoints()` without passing `authHeaders`, `resolveAuthHeaders`, or `TokenLifecycleManager`.
- **Reproduction Steps (Safe):** Register a local app with protected `/api/private` endpoints requiring Bearer/Cookie auth, configure credentials and run `/auth-agent`, then run `/explore` and `/api-agent`. Requests to protected endpoints arrive without `Authorization`/`Cookie` headers and receive `401`.
- **Impact:** Authenticated web applications cannot be explored or API-verified through `/explore`, `/api-agent`, or `/ape`.
- **Recommended Remediation:** Load the application's sanitized `AuthenticationProfile` in both `live-discovery-agent` and `live-api-verification-agent`, instantiate `TokenLifecycleManager` with `LocalSecretProvider`, and supply `resolveAuthHeaders` to `ApplicationDiscoveryService` and `ApiVerificationEngine`.
- **Regression Test Recommendation:** Add an E2E test against `SyntheticTargetApp` confirming `/explore` and `/api-agent` discover and verify `authenticated_read_only` endpoints when credentials and auth profiles are configured.

---

## Medium-Severity Findings

### `P11-F06` — `ExecutionOrchestrator.listRuns()` Ascending Sort Selects Oldest Run in Analysis & Reporting
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/execution-engine.ts`, `packages/runtime/src/live-agent-bindings.ts`
- **Evidence:** `execution-engine.ts:1252` sorts `a.createdAt.localeCompare(b.createdAt)` (oldest first). `live-agent-bindings.ts:2182` (`live-performance-analysis-agent`) selects `completedRuns[0]` and `:2398` (`live-report-generation-agent`) selects `runs[0]`.
- **Reproduction Steps (Safe):** Execute two runs for the same application; run `/performance-agent` and `/report` without `--run-id`. Both analyze and report the first (stale) run instead of the latest run.
- **Impact:** Operators receive stale metrics, RCA, and reports after re-running tests or verifying performance fixes.
- **Recommended Remediation:** Sort `listRuns()` descending (`b.createdAt.localeCompare(a.createdAt)`) or select `completedRuns[completedRuns.length - 1]` / explicit `latestRunId` from the active orchestration.
- **Regression Test Recommendation:** Add a test executing 2 sequential runs with distinct latency/error metrics and asserting `/performance-agent` and `/report` select Run #2 by default.

### `P11-F07` — k6 Script Compiler Auth & Environment Variable Defects
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/script-generation.ts`, `packages/runtime/src/live-agent-bindings.ts`
- **Evidence:**
  - `script-generation.ts:394` stores `basicCreds` for Basic auth, but `buildVuAuthHeaders` (`:361-370`) never reads `basicCreds` or sets `Authorization: Basic ...`.
  - `script-generation.ts:596` reads `__ENV.APE_BASE_URL`, whereas `live-load-execution-agent` (`live-agent-bindings.ts:1951-1954`) injects `BASE_URL` and `APE_TARGET_URL` (not `APE_BASE_URL`).
- **Reproduction Steps (Safe):** Compile a k6 script for a `basic` auth profile and inspect `buildVuAuthHeaders` and `BASE_URL` initialization in the generated `.js` file.
- **Impact:** Generated k6 scripts fail Basic authentication and ignore runtime `BASE_URL` overrides during local k6 runs.
- **Recommended Remediation:** Add `Authorization: Basic <base64>` handling in `buildVuAuthHeaders` (using k6 `encoding.b64encode`) and standardize on `APE_BASE_URL` (with fallback to `BASE_URL` / `APE_TARGET_URL`) in both compiler and executor.
- **Regression Test Recommendation:** Add unit tests asserting compiled k6 scripts emit `Authorization: Basic` for `basic` profiles and honor `BASE_URL`/`APE_BASE_URL` overrides.

### `P11-F08` — JMeter Script Compiler & Local Adapter Gaps
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/script-generation.ts`, `packages/integrations/src/execution-engine.ts`
- **Evidence:**
  - `script-generation.ts:950-960, 1235-1246` flattens multi-stage Stress/Spike/Endurance profiles into a single `<ThreadGroup>` (writing stages only as an XML comment), emits no `ConstantThroughputTimer` for `arrival_rate`, and emits no automated stop conditions.
  - `script-generation.ts:1185-1204` (`shared_setup_token`) stores the extracted token in thread-local `${access_token}` instead of cross-thread JMeter `props`; 401 `<IfController>` (`:1149-1169`) refreshes tokens without re-executing the failed sampler; `api_key`/`basic` auth emits a POST login sampler instead of header injection.
  - `execution-engine.ts:580` (`LocalJMeterExecutionAdapter`) invokes `jmeter -n -t <jmx> -l <jtl>` without `-j <runArtifactsDir>/jmeter.log` — empirically verified to create `jmeter.log` in process CWD (`cwdLogCreated: true`).
- **Reproduction Steps (Safe):** Compile JMeter `.jmx` plans for a Spike profile and for `shared_setup_token` / `api_key` / `basic` auth profiles; run `LocalJMeterExecutionAdapter` in an isolated temp dir and observe `jmeter.log` written in CWD.
- **Impact:** JMeter Stress/Spike/Endurance runs do not execute true multi-stage schedules or arrival rates, cross-thread/API-key/Basic auth fails at runtime, and CWD is polluted with `jmeter.log`.
- **Recommended Remediation:** Pass `-j ${join(ctx.runArtifactsDir, 'jmeter.log')}` in `LocalJMeterExecutionAdapter`; use JMeter `props.put`/`${__P(...)}` for `shared_setup_token`, `<HeaderManager>` for `api_key`/`basic`, `<ConstantThroughputTimer>` for arrival-rate models, and multi-`ThreadGroup` (or explicit warning/plugin validation) for multi-stage schedules.
- **Regression Test Recommendation:** Add JMeter XML compilation assertions and a live local JMeter integration test verifying zero CWD `jmeter.log` creation and authenticated sampler success.

### `P11-F09` — `EgoLiteBrowserAdapter` Pre-Request Interception & SSRF Parity Gaps; `/explore` Omits Browser Engines
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/browser-exploration.ts`, `packages/runtime/src/orchestrator-facade.ts`
- **Evidence:**
  - `browser-exploration.ts:700-925, 978-1003` (`EgoLiteBrowserAdapter`) filters `raw.networkCalls` post-hoc instead of intercepting subresource/XHR requests pre-flight via CDP `Fetch.enable`, and its inline `isDomainAllowed` omits private-IP/metadata SSRF checks.
  - `orchestrator-facade.ts:690-725` (`/explore`) always executes `LiveHttpExplorer` and exposes no `--engine` / `--browser` flag to select `ego-lite` or `playwright`.
- **Reproduction Steps (Safe):** Inspect `EgoLiteBrowserAdapter` inline script (`browser-exploration.ts:680-750`) and `/explore` flag definitions in `command-registry.ts`.
- **Impact:** Pages explored with `ego-browser` could issue unauthorized third-party or internal subresource requests before post-hoc filtering, and CLI operators cannot invoke browser exploration via `/explore`.
- **Recommended Remediation:** Add CDP `Fetch.enable` pre-request domain/SSRF enforcement inside `EgoLiteBrowserAdapter` and add `--engine <http|ego-lite|playwright>` support to `/explore` and `live-discovery-agent`.
- **Regression Test Recommendation:** Add an integration test verifying `EgoLiteBrowserAdapter` blocks disallowed third-party XHR/image requests before they hit a secondary local listener.

### `P11-F10` — `TokenLifecycleManager` Missing Real OAuth2 PKCE / OIDC, Static Token Resolution, Timeouts & Manual Redirects
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/token-lifecycle-manager.ts`
- **Evidence:**
  - `token-lifecycle-manager.ts:483-522` falls back to JSON `{ username, password }` POST for `oauth2_authorization_code_pkce` and `oidc`.
  - `token-lifecycle-manager.ts:292-296` (`resolveAllSecrets`) does not resolve static pre-provisioned `token` vault refs configured via `/credentials configure ... --token`.
  - `token-lifecycle-manager.ts:447, 517, 617, 762` calls `fetchImpl(...)` without `redirect: 'manual'` or `AbortController` timeouts.
- **Reproduction Steps (Safe):** Configure an app with `authType: 'bearer'` and a static `--token` vault reference, or `authType: 'oidc'`, and inspect `TokenLifecycleManager.acquireToken()`.
- **Impact:** Real OAuth2 PKCE and OIDC providers cannot authenticate; static bearer tokens configured via `/credentials configure --token` fail resolution; hung or redirecting IdP endpoints can stall worker processes or follow unsafe redirects.
- **Recommended Remediation:** Implement real OIDC discovery (`.well-known/openid-configuration`) and documented PKCE/external-token-provider handoff (or fail closed with `UNSUPPORTED_AUTH_FLOW` instead of silently posting JSON password payloads), resolve static `token` refs in `resolveAllSecrets()`, and enforce `AbortController` timeouts + validated manual redirects on all auth fetches.
- **Regression Test Recommendation:** Add unit tests covering static `--token` resolution, auth fetch timeout enforcement, redirect rejection, and fail-closed behavior for unconfigured OIDC/PKCE.

### `P11-F11` — Missing Response Byte-Size Limits, Missing Production Guard in API Verification & Category 5 False-Pass
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/live-http-explorer.ts`, `packages/integrations/src/api-verification.ts`, `packages/policy/src/policy-engine.ts`
- **Evidence:**
  - `live-http-explorer.ts:675` and `api-verification.ts:1074` call `await response.text()` with no streaming byte-size cap.
  - `PolicyEngine.assertApiVerificationAllowed()` accepts no `environment` parameter and enforces no production-environment restriction.
  - `api-verification.ts:868` sets `passed = httpStatusPassed` for Category 5 (`required_parameters`) even when omitting a required query parameter was NOT rejected (`rejectedMissing === false`).
- **Reproduction Steps (Safe):** Verify an endpoint with a declared required query param that still returns `200 OK` when omitted — Category 5 reports `passed: true`.
- **Impact:** Large/malicious HTTP responses can exhaust Node.js memory; production targets lack environment-tier API verification restrictions; Category 5 produces false-positive passes.
- **Recommended Remediation:** Stream responses through a bounded byte reader (e.g., `maxResponseBytes` from policy), pass `environment` into `assertApiVerificationAllowed()` to enforce production read-only/denial rules, and require `rejectedMissing === true` for Category 5 pass criteria.
- **Regression Test Recommendation:** Add unit tests for oversized response truncation/rejection, production mutating-API denial, and Category 5 failure when missing required params return `200`.

### `P11-F12` — `/resume` Unregistered in `AgentCommandRegistry` & Cursor CLI Flag Mismatch
- **Severity:** Medium
- **Affected Component:** `packages/runtime/src/command-registry.ts`, `apps/cli/src/interactive-shell.ts`, `.cursor/commands/ape.md`
- **Evidence:**
  - `/resume` exists only as an ad-hoc `if` branch in `apps/cli/src/interactive-shell.ts:276-304`, absent from `AgentCommandRegistry` (19 commands), `/help`, `CommandRouter`, `SessionManager` history, and `ApprovalInteractionHandler` audit records.
  - Empirically reproduced: `ape exec "/resume --approve --approved-by auditor" --json` exited with code `2` (`status: "validation_error"`).
  - `.cursor/commands/ape.md:11` documents `ape exec "..." --format json`, whereas `apps/cli` expects `--json`.
- **Reproduction Steps (Safe):** Run `node apps/cli/dist/bin.js exec "/resume --approve --approved-by auditor" --json` in a temp directory.
- **Impact:** Non-interactive CLI, CI pipelines, and Cursor commands cannot execute `/resume`; interactive `/resume` bypasses approval audit logging; Cursor docs contain a broken CLI flag.
- **Recommended Remediation:** Register `/resume` as a first-class command in `AgentCommandRegistry` and `MasterOrchestratorFacade`, route interactive `/resume` through `CommandRouter` + `ApprovalInteractionHandler`, and update `.cursor/commands/ape.md` to use `--json`.
- **Regression Test Recommendation:** Add CLI integration tests for `ape exec "/resume ..." --json` and verify `/help` lists `/resume`.

### `P11-F13` — `TamperEvidentAuditLogger` Never Invoked by Runtime & Unprotected Against Concurrent Writes
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/enterprise-hardening.ts`, `packages/runtime/`, `packages/orchestrator/`
- **Evidence:** Static grep across `packages/` and `apps/` confirms `TamperEvidentAuditLogger` is only instantiated in `apps/cli/src/cli-runner.ts:900` (`verifyChain()`); zero production code paths call `.record()`. Additionally, `enterprise-hardening.ts:54-81` (`record()`) does not acquire `withFileLock`.
- **Reproduction Steps (Safe):** Run a full `/ape` workflow in a temp workspace, then check `.ape/audit/audit-log.jsonl` — file does not exist while `ape security verify` passes vacuously.
- **Impact:** Security-sensitive operations (app registration, credential rotation, approvals, load test execution, cancellations) leave no tamper-evident hash-chained audit trail.
- **Recommended Remediation:** Wrap `TamperEvidentAuditLogger.record()` in `withFileLock` and wire it into `PolicyEngine`/approval decisions, `LocalSecretProvider` mutations, `ApplicationRegistry` changes, and `ExecutionOrchestrator` run transitions.
- **Regression Test Recommendation:** Add concurrency tests for hash-chain integrity under parallel `.record()` calls and an E2E test confirming `.ape/audit/audit-log.jsonl` contains verified entries after `/ape`.

### `P11-F14` — Missing Live Transports for BlazeMeter, Datadog & LLM Planner; APM Telemetry Unwired
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/execution-engine.ts`, `packages/integrations/src/performance-intelligence.ts`, `packages/runtime/src/live-agent-bindings.ts`, `packages/runtime/src/runtime-bootstrap.ts`
- **Evidence:**
  - `BlazeMeterCloudAdapter` (`execution-engine.ts:669-676`) and `DatadogMonitoringAdapter` (`performance-intelligence.ts:149-155`) throw `INTEGRATION_UNAVAILABLE` unless a caller injects a mock/custom `transport`.
  - `live-performance-analysis-agent` (`live-agent-bindings.ts:2216-2222`) never supplies `resourceSummary`.
  - `runtime-bootstrap.ts:152` hardwires `new DeterministicPlannerAdapter()`; no live LLM `PlannerAdapter` exists.
- **Reproduction Steps (Safe):** Instantiate `BlazeMeterCloudAdapter` or `DatadogMonitoringAdapter` without a custom `transport` and invoke an operation; both fail closed with `INTEGRATION_UNAVAILABLE`.
- **Impact:** Cloud execution, live APM resource correlation in RCA, and autonomous LLM-driven planning are not yet operational outside synthetic/mock test setups.
- **Recommended Remediation:** Implement real HTTP transports (with timeouts, retries, redaction, and policy checks) for BlazeMeter and Datadog, wire optional `DatadogMonitoringAdapter` into `live-performance-analysis-agent`, and build a provider-neutral LLM `PlannerAdapter` behind explicit configuration.
- **Regression Test Recommendation:** Add contract tests using local mock HTTP servers verifying real HTTP transport request/response handling, timeouts, auth headers, and error redaction.

### `P11-F15` — Intermittent Parallel Test Timeout (`p1-cli.test.ts`) & Piped `ape interactive` Hang
- **Severity:** Medium
- **Affected Component:** `tests/integration/p1-cli.test.ts`, `vitest.config.ts`, `apps/cli/src/interactive-shell.ts`
- **Evidence:**
  - Full parallel `pnpm run test` exited with code `1`: `tests/integration/p1-cli.test.ts` timed out at `15000ms` under CPU contention (`28/29` files passed, `165/166` tests passed), leaving a Windows `ENOTEMPTY` `rmdir` cleanup error. Isolated re-run passed in `8.51s` (`7.48s` for test 1).
  - Piping an 18-command batch into `ape interactive --cwd <tempWs>` timed out at `90000ms` (`INTERACTIVE_EXIT=null`) after producing `9,492` bytes of stdout.
- **Reproduction Steps (Safe):** Run `pnpm run test` on Windows, or pipe multi-line slash commands into `node apps/cli/dist/bin.js interactive --cwd <tempDir>`.
- **Impact:** CI release gate (`pnpm run test`) is flaky on loaded/Windows runners, and non-TTY piped usage of `ape interactive` can hang rather than exiting cleanly on EOF or `/exit`.
- **Recommended Remediation:** Increase timeout or optimize subprocess spawning in `p1-cli.test.ts` (and retry `rm` on Windows `EBUSY`/`ENOTEMPTY`), and serialize async line processing in `interactive-shell.ts` so `readline` `close`/EOF cleanly awaits in-flight command promises before exiting.
- **Regression Test Recommendation:** Add a deterministic piped-stdin test for `ape interactive` asserting clean exit code `0` within 15s and zero leaked handles.

### `P11-F16` — Consolidated Report Missing Provenance Fields, Regression Wiring & True Validation Status
- **Severity:** Medium
- **Affected Component:** `packages/integrations/src/consolidated-reporting.ts`, `packages/runtime/src/live-agent-bindings.ts`
- **Evidence:**
  - `live-agent-bindings.ts:2414` hardcodes `scriptValidationPassed: true` whenever `generatedScript` exists without reading `.validation.json`.
  - `live-agent-bindings.ts:2404` never passes `regressionReport` into `ConsolidatedReportBuilder`.
  - `ConsolidatedPerformanceReport` omits execution engine version string, host environment metadata (OS, Node version, CPU/RAM, git commit), and raw result artifact SHA-256 checksums from `ExecutionRunRecord.artifactManifest`.
- **Reproduction Steps (Safe):** Run `/report --app <app>` after `/ape` and inspect `artifacts/<app>/reports/consolidated-report.json`.
- **Impact:** Reports lack full reproducibility metadata, can misreport script validation status, and omit baseline regression findings even when computed.
- **Recommended Remediation:** Capture engine version on execution (`k6 version` / `jmeter --version` with `-j`), attach host metadata and full `artifactManifest` checksums to `ConsolidatedPerformanceReport`, load `.validation.json` for `scriptValidationPassed`, and wire saved regression reports into `live-report-generation-agent`.
- **Regression Test Recommendation:** Add a unit test verifying `scriptValidationPassed: false` propagates when `.validation.json` fails, and verifying engine version, host metadata, checksums, and regression deltas appear in both JSON and Markdown reports.

---

## Low-Severity Findings

### `P11-F17` — Fixed 10-Task Blueprint in `handleAutonomousApe` Conflicts with Dynamic Replanning Invariant
- **Severity:** Low
- **Affected Component:** `packages/runtime/src/orchestrator-facade.ts`
- **Evidence:** `orchestrator-facade.ts:1185-1331` constructs a hardcoded 10-task `taskBlueprints` array and sets `skipRecommendations: true` on the `explore` task.
- **Reproduction Steps (Safe):** Inspect `orchestrator-facade.ts:1185-1331`.
- **Impact:** Weakens Architecture Rule 4 ("Dynamic Orchestration — No Hardcoded Workflows") by suppressing capability-driven replanning during `/ape`.
- **Recommended Remediation:** Allow `PlannerAdapter` to build plans dynamically from `AgentRegistry` capabilities and `recommendedNextActions`, keeping explicit dependency ordering driven by capability prerequisites.
- **Regression Test Recommendation:** Add an orchestration test confirming `/ape` adapts its plan dynamically when auth is not required or when discovery emits follow-up recommendations.

### `P11-F18` — Incomplete Command History & Runtime Event Secret Redaction
- **Severity:** Low
- **Affected Component:** `packages/runtime/src/orchestrator-facade.ts`, `packages/runtime/src/live-agent-bindings.ts`
- **Evidence:** `orchestrator-facade.ts:198` (`redactCommandInputForHistory`) does not receive `knownSecrets` and does not mask `--cookie` or `--refresh-token`. `live-load-execution-agent` (`live-agent-bindings.ts:1961`) does not register resolved vault secrets into `deps.eventStream.addKnownSecret()`.
- **Reproduction Steps (Safe):** Pass `--cookie secret_sess_123` or `--refresh-token rt_secret` to a command and inspect `.ape/sessions/<id>.json`.
- **Impact:** Sensitive flag values could persist in session command history or appear unmasked in custom streamed engine lines if an engine echoes a non-standard token format.
- **Recommended Remediation:** Extend flag redaction patterns to `--cookie`, `--refresh-token`, `--secret`, and `--header`, pass `knownSecrets` to history redaction, and register all resolved ephemeral secrets via `eventStream.addKnownSecret()`.
- **Regression Test Recommendation:** Add redaction unit tests for `--cookie`, `--refresh-token`, and echoed vault values in `RuntimeEventStream`.

### `P11-F19` — OpenAPI JSON-Only Parsing & Misleading `LiveHttpExplorer` Engine Label
- **Severity:** Low
- **Affected Component:** `packages/integrations/src/discovery-service.ts`, `packages/integrations/src/live-http-explorer.ts`
- **Evidence:** `discovery-service.ts:237` uses `JSON.parse` only (no YAML support); `live-http-explorer.ts:1107` sets `engine: 'deterministic-local'` even though `isDeterministicTestAdapter: false` and real HTTP requests were issued.
- **Reproduction Steps (Safe):** Supply an `openapi.yaml` file to discovery, or inspect `trace.engine` from `LiveHttpExplorer.explore()`.
- **Impact:** YAML OpenAPI specs fail discovery; trace provenance can confuse auditors because live HTTP traces carry `engine: 'deterministic-local'`.
- **Recommended Remediation:** Add YAML OpenAPI parsing and add a dedicated `live-http` engine enum value in `@ape/shared` schemas.
- **Regression Test Recommendation:** Add OpenAPI YAML fixture test and assert `LiveHttpExplorer` emits `engine: 'live-http'`.

### `P11-F20` — Legacy CLI Subcommands Bypass Runtime & NL Parser Missing Bare `<appId>` / Sole-App Auto-Selection
- **Severity:** Low
- **Affected Component:** `apps/cli/src/commands/p2-commands.ts` through `p7-commands.ts`, `packages/runtime/src/intent-parser.ts`, `packages/runtime/src/app-context-resolver.ts`
- **Evidence:** Legacy subcommands (`ape discover`, `ape explore`, `ape run`, etc.) call `@ape/integrations` directly without `createApeRuntime()`. Empirically reproduced: `ape exec "explore p11-demo" --json` returned `status: "blocked"` (`"Missing required context for /explore"`) despite `p11-demo` being the only registered application.
- **Reproduction Steps (Safe):** Run `ape exec "/app add p11-demo --url http://127.0.0.1:<port> --env local" --json` followed by `ape exec "explore p11-demo" --json`.
- **Impact:** Non-interactive NL CLI invocations require explicit `--app` even when the app ID is named in the prompt or is the sole registered app; legacy subcommands diverge from runtime events/session tracking.
- **Recommended Remediation:** Extract matching registered `appId` tokens in `NaturalLanguageIntentParser` / `AppContextResolver` (with optional sole-app fallback) and deprecate or route legacy subcommands through `createApeRuntime()`.
- **Regression Test Recommendation:** Add CLI test asserting `ape exec "explore p11-demo" --json` resolves `p11-demo` cleanly.

### `P11-F21` — Stray Root File & Minor Orchestrator Directory Layout Inconsistency
- **Severity:** Low
- **Affected Component:** Repository root (`console.log('ABSENT`), `packages/orchestrator/`
- **Evidence:** Untracked stray file `console.log('ABSENT` exists in repo root (pre-existing before P11 audit). `packages/orchestrator/` places sources in top-level subdirectories without a `src/` root.
- **Reproduction Steps (Safe):** List files in repository root and `packages/orchestrator/`.
- **Impact:** Minor repository hygiene and developer onboarding friction.
- **Recommended Remediation:** Remove the stray `console.log('ABSENT` file (and `jmeter.log` after fixing `P11-F08`) during P12 cleanup; optionally normalize `packages/orchestrator/src/` in a planned refactor.
- **Regression Test Recommendation:** Add a CI hygiene check rejecting stray root log/artifact files.

---

## Informational Findings

### `P11-F22` — Local Host Missing `k6` Binary & `playwright` npm Package
- **Severity:** Informational
- **Affected Component:** Local execution environment (`node_modules/`, host PATH)
- **Evidence:** `k6` is absent from PATH and standard Windows install paths; `node_modules/playwright` does not exist despite cached browser binaries in `%LOCALAPPDATA%\ms-playwright`.
- **Reproduction Steps (Safe):** Run `Get-Command k6` and `Test-Path node_modules/playwright`.
- **Impact:** Live k6 execution and live Playwright browser exploration cannot be verified on this host until installed.
- **Recommended Remediation:** Document an `ape doctor` prerequisite check verifying `k6`, `jmeter`, `ego-browser`, and `playwright` availability and installation instructions.
- **Regression Test Recommendation:** Add unit tests for `ape doctor` / capability probes reporting clear install guidance.

### `P11-F23` — Minor Documentation Discrepancy on Consolidated Report Storage Path
- **Severity:** Informational
- **Affected Component:** `packages/runtime/src/command-registry.ts`
- **Evidence:** `command-registry.ts:700` states `expectedOutput: 'ConsolidatedPerformanceReport persisted under .ape/memory/ and rendered.'`, while full JSON/Markdown reports are written to `artifacts/<appId>/reports/consolidated-report.{json,md}` and only a summary record is persisted under `.ape/memory/performance/<appId>/`.
- **Reproduction Steps (Safe):** Inspect `command-registry.ts:700` vs `live-agent-bindings.ts:2420-2450`.
- **Impact:** Minor operator confusion when locating full report files.
- **Recommended Remediation:** Update command metadata and help text to list both `artifacts/<appId>/reports/` and `.ape/memory/performance/`.
- **Regression Test Recommendation:** Assert `/report` output includes exact paths for both files.
