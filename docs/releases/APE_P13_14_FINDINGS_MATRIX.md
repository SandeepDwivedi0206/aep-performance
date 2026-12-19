# APE Phase P13.14 — Consolidated Findings Matrix

**Date:** 2026-12-18  
**Audit Scope:** Phase P13 — Intelligent Record & Play (Independent Read-Only Multi-Agent Audit, Agents A–H)  
**Total Deduplicated Findings:** `53` (`2` Critical, `17` High, `20` Medium, `11` Low, `3` Informational)

---

## Summary Index

| Severity | Finding IDs | Count | Release Gate Impact |
| --- | --- | ---: | --- |
| **Critical** | `P13.14-F01` – `P13.14-F02` | `2` | **HARD BLOCKER (`HOLD`)** |
| **High** | `P13.14-F03` – `P13.14-F19` | `17` | **HARD BLOCKER (`HOLD`)** |
| **Medium** | `P13.14-F20` – `P13.14-F39` | `20` | Required remediation / tracked risk prior to GA |
| **Low** | `P13.14-F40` – `P13.14-F50` | `11` | Quality / hygiene remediation |
| **Informational** | `P13.14-F51` – `P13.14-F53` | `3` | Host prerequisites & operational notes |

---

## 1. Critical Findings (`2`)

### `P13.14-F01` — Self-Allowlisting of Target Hostname Bypasses Domain Allowlists and Private-IP SSRF Controls in P13 Recorder and Replay
- **Originating Agents:** Agent F (`P13.14-SEC-01`), Agent B (`B-1`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:1477-1500`, `packages/integrations/src/p13-compiler-and-replay.ts:888-908`
- **Severity:** **Critical**
- **Reproduction Steps:** Configure `PolicyEngine` and `ApplicationRegistry` with `allowedDomains: ['127.0.0.1']` (or `['only-allowed.local']`). Invoke `IntelligentBrowserRecorder.record()` with `startUrl` targeting `http://10.0.0.1/admin`, `http://172.16.0.1/admin`, `http://192.168.1.1/admin`, `http://evil.example.com/exfil`, or `http://localhost:<port>/`, and invoke `executeOneUserJMeterReplay()` with `journey.baseUrl = "http://10.0.0.50:8080"` or `"http://evil.example.com"`.
- **Expected Behavior:** Reject any host not authorized in both `PolicyEngine` and the registered application's `allowedDomains` with `PolicyViolationError` prior to any network or JMeter execution.
- **Actual Behavior:** Both methods append `parsedStart.hostname` / `baseUrlObj.hostname` (and caller-supplied `allowedDomains`) into `extraAllowedDomains`, bypassing `PolicyEngine` and `ApplicationRegistry` allowlists and reaching outbound `fetch()` / JMeter invocation.
- **Evidence:** Live probes: Agent F `probe1_recorder_ssrf` (`private_10`, `private_172`, `private_192`, `unallowlisted_external`, `unallowlisted_localhost` all returned `BYPASSED_POLICY_REACHED_FETCH`), `probe1c_replay_private_ip` & `probe1c_replay_external_host` (`BYPASSED_POLICY_REACHED_JMETER`); Agent B Probe B4 recorded `1` request on `127.0.0.1` despite both allowlists restricted to `only-allowed.local`.
- **Root Cause:** Unconditional union `new Set([...(request.allowedDomains ?? []), ...registeredAllowedDomains, parsedStart.hostname])` forwarded as `extraAllowedDomains` (regression of P12 `P11-F01`).
- **Release Impact:** Complete bypass of target authorization and RFC1918 SSRF protection in P13 recording and replay.
- **Recommended Remediation:** Remove `parsedStart.hostname` / `baseUrlObj.hostname` and untrusted caller `allowedDomains` from `extraAllowedDomains`; strictly intersect application `allowedDomains` with `policyEngine.getConfig().allowedDomains`.
- **Acceptance Criteria:** Live negative tests prove `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `localhost` (when not allowlisted), and `evil.example.com` throw `PolicyViolationError` before any browser/HTTP/JMeter call.

### `P13.14-F02` — `executeApprovedLoad()` Bypasses Application Registration, Production Protection, SSRF Checks, Replay Binding, and Policy Load Safety Bounds
- **Originating Agents:** Agent F (`P13.14-SEC-02`), Agent E (`E-1`)
- **Component:** `packages/runtime/src/p13-record-play-service.ts:308-395`
- **Severity:** **Critical**
- **Reproduction Steps:** Invoke `P13RecordPlayService.executeApprovedLoad()` with: (a) unregistered `applicationId: 'unregistered-prod-app'` and `journey.environment: 'production'`; (b) registered `local-app` with `journey.baseUrl: 'http://169.254.169.254'` and `workload.virtualUsers: 99999` (policy `maxConcurrentUsers = 50`); or (c) a passing `replayReport` belonging to a different `applicationId`/`journeyId`.
- **Expected Behavior:** Fail closed with `UNAUTHORIZED_TARGET` / `POLICY_VIOLATION` / `REPLAY_SCRIPT_MISMATCH` before spawning JMeter.
- **Actual Behavior:** All three calls bypassed validation and reached JMeter binary execution (`INTEGRATION_UNAVAILABLE` with stubbed binary; live execution succeeded for Agent E's unregistered app probe).
- **Evidence:** Agent F `probe14_load_authorization.unregisteredProd` (`BYPASSED_AUTH_REACHED_JMETER`) and `metadataAndExcessiveVus` (`BYPASSED_SSRF_AND_BOUNDS_REACHED_JMETER`); Agent E `loadApprovalBoundary.unregisteredAppLoadGate = { refused: false, code: null }`.
- **Root Cause:** `if (app?.environment === 'production')` evaluates `false` when `app === null`; `journey.environment` is unchecked; `assertNetworkRequestAllowedAsync()` and `assertLoadTestWithinSafetyBounds()` are never called; `assertLoadExecutionGateSatisfied()` does not check `replayReport.applicationId` / `journeyId`.
- **Release Impact:** Unauthorized load traffic (including DoS-scale VU counts and cloud metadata SSRF) can be launched against unregistered, production, or unallowlisted targets.
- **Recommended Remediation:** Require `app` in `ApplicationRegistry` (`UNAUTHORIZED_TARGET` if missing), reject `app.environment === 'production' || params.journey.environment === 'production'`, enforce `replayReport.applicationId === journey.applicationId && replayReport.journeyId === journey.id`, validate `journey.baseUrl` + all step URLs via `assertNetworkRequestAllowedAsync()`, and enforce `policyEngine.assertLoadTestWithinSafetyBounds()`.
- **Acceptance Criteria:** Unit & integration tests prove unregistered apps, production environments, mismatched replay reports, metadata/private/unallowlisted hosts, and excessive VUs are blocked before JMeter process spawn.

---

## 2. High Findings (`17`)

### `P13.14-F03` — `ego(lite)` Browser Recorder Follows Live `302` Redirects to Unauthorized Origins Prior to Post-Hoc Filtering
- **Originating Agent:** Agent F (`P13.14-SEC-03`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:473-795, 931-955`
- **Severity:** **High**
- **Reproduction Steps:** Serve `302 Location: http://localhost:<portB>/ssrf-redirect-canary` from allowlisted `http://127.0.0.1:<portA>` with `allowedDomains: ['127.0.0.1']` only; run `IntelligentBrowserRecorder.record({ preferredEngine: 'ego-lite' })`.
- **Expected Behavior:** Abort redirects to unauthorized origins/private/metadata IPs prior to transmitting any HTTP request.
- **Actual Behavior:** `ego(lite)` Chromium followed the `302` redirect and sent 2 live HTTP requests (`GET /ssrf-redirect-canary`, `GET /favicon.ico`) to unauthorized `localhost:<portB>` before post-hoc filtering excluded them from `networkRequests`.
- **Evidence:** Agent F `probe3_redirect_ego_lite`: `canaryServerWasActuallyHit: true`, `canaryHits.length === 2`.
- **Root Cause:** No CDP `Fetch.enable` request interception in `runEgoLiteRecorder` (and no `context.route('**/*', ...)` in `runPlaywrightRecorder`).
- **Release Impact:** Target applications can induce live browser SSRF to metadata endpoints (`169.254.169.254`) or internal RFC1918 networks via redirects.
- **Recommended Remediation:** Enable CDP `Fetch.enable` in `runEgoLiteRecorder` and `context.route('**/*', ...)` in `runPlaywrightRecorder` to validate every request/redirect hop against `PolicyEngine` + SSRF rules and fail unauthorized requests with `BlockedByClient` before transmission.
- **Acceptance Criteria:** Live `ego(lite)` redirect canary probe asserts `canaryHits.length === 0`.

### `P13.14-F04` — Plaintext Credentials Passed via JMeter `-J` Flags Are Logged Verbatim into `jmeter.log`
- **Originating Agent:** Agent F (`P13.14-SEC-04`)
- **Component:** `packages/integrations/src/p13-compiler-and-replay.ts:961-963`, `packages/runtime/src/p13-record-play-service.ts:385-387`
- **Severity:** **High**
- **Reproduction Steps:** Run real Apache JMeter `5.6.3` one-user replay or approved load with `runtimeProperties: { 'ape.auth.password': '<canary>' }`; inspect `artifacts/replays/.../jmeter.log` and `artifacts/executions/.../jmeter.log`.
- **Expected Behavior:** Zero plaintext credentials in any persisted artifact or process CLI arguments.
- **Actual Behavior:** Both replay and load `jmeter.log` files contained `INFO o.a.j.JMeter: Setting JMeter property: ape.auth.password=<canary>` verbatim.
- **Evidence:** Agent F live JMeter `5.6.3` replay (`21:45:07,729`) and load (`21:45:12,582`) `jmeter.log` captures.
- **Root Cause:** Passing credentials via `-J` CLI arguments causes JMeter startup logging to emit property values to `jmeter.log` and exposes secrets in process argument tables.
- **Release Impact:** Every authenticated P13 replay and load run writes plaintext passwords to disk.
- **Recommended Remediation:** Pass auth secrets via child process environment variables (`env`) read in compiled JMX via `${__groovy(System.getenv('APE_AUTH_PASSWORD') ?: '')}` (or ephemeral mode-0600 `-q` file deleted in `finally`), plus post-run redaction of `jmeter.log`.
- **Acceptance Criteria:** Live authenticated JMeter `5.6.3` replay + load test asserts 0 occurrences of raw credentials across ALL files in `artifacts/replays/` and `artifacts/executions/` (including `jmeter.log`).

### `P13.14-F05` — Path Traversal (`../`) Enables Out-of-Workspace Reads and Writes in P13 Artifact Stores, Service, and MCP Server
- **Originating Agents:** Agent F (`P13.14-SEC-05`), Agent B (`B-9`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:1315-1434`, `packages/integrations/src/p13-record-play-intelligence.ts:1576`, `packages/runtime/src/p13-record-play-service.ts:154-343`, `packages/mcp/src/index.ts:254-366`
- **Severity:** **High**
- **Reproduction Steps:** Pass `applicationId: '..'` and `recordingId: '../../escaped-outside-artifacts/rec-write'` to `RecordingArtifactStore.save()` or `buildP13TestDataPlan()`; pass `'..'` / `'../outside-canary'` to `RecordingArtifactStore.load()`, `loadJourney()`, or `ApeMcpServer.callTool('ape_journey', ...)`.
- **Expected Behavior:** Validate every identifier via `SafeIdentifierSchema` and resolve every path via `ensureSafeSubpath()` before any filesystem I/O.
- **Actual Behavior:** `save()` and `buildP13TestDataPlan()` created directories and wrote `recording.json` / `business-data.csv` outside the workspace root before Zod post-write validation threw; `load()`, `loadJourney()`, and MCP `ape_journey` read and parsed JSON files outside `artifacts/`.
- **Evidence:** Agent F live probes: `storeSaveWriteTraversal.fileWrittenOutsideWorkspaceBeforeZodFailed: true`, `testDataWriteTraversal.csvWrittenOutsideWorkspaceBeforeZodFailed: true`, `storeLoadTraversal.readEscapedFileBeforeFail: true`, `loadJourneyTraversal.readEscapedFileBeforeZod: true`.
- **Root Cause:** Raw `path.join(this.rootDir, 'artifacts', ...)` without `SafeIdentifierSchema.parse()` and `ensureSafeSubpath()`.
- **Release Impact:** Arbitrary out-of-workspace directory/file writes and file-read oracles through runtime APIs and `@ape/mcp`.
- **Recommended Remediation:** Apply `SafeIdentifierSchema.parse()` to all `applicationId`/`recordingId`/`journeyId` parameters and wrap all artifact & `scriptPath`/`replayReportPath` resolutions in `ensureSafeSubpath()`.
- **Acceptance Criteria:** Negative unit tests with `../` IDs/paths across store, service, and MCP throw `ValidationError` with 0 filesystem I/O outside `artifacts/`.

### `P13.14-F06` — Zero Asynchronous DNS-Rebinding Protection Across All P13 Modules
- **Originating Agent:** Agent F (`P13.14-SEC-06`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts`, `packages/integrations/src/p13-compiler-and-replay.ts`, `packages/runtime/src/p13-record-play-service.ts`
- **Severity:** **High**
- **Reproduction Steps:** Search all P13 modules for `validateTargetUrlWithDns` or `assertNetworkRequestAllowedAsync`; supply an allowlisted hostname resolving to `169.254.169.254` or `10.0.0.5`.
- **Expected Behavior:** P13 recording, redirect hops, replay, and load perform async DNS-resolution validation via `PolicyEngine.assertNetworkRequestAllowedAsync()`.
- **Actual Behavior:** 0 invocations of `validateTargetUrlWithDns` or `assertNetworkRequestAllowedAsync` exist in any P13 module.
- **Evidence:** Agent F workspace-wide `Grep` confirmed async DNS checks exist only in P10/P12 modules (`live-http-explorer.ts`, `browser-exploration.ts`, `api-verification.ts`), not P13.
- **Root Cause:** P13 used synchronous lexical checks (or none in `executeApprovedLoad`).
- **Release Impact:** DNS rebinding on allowlisted domains can reach metadata or RFC1918 endpoints during P13 record/replay/load.
- **Recommended Remediation:** Use `await this.policyEngine.assertNetworkRequestAllowedAsync(...)` across recording start/redirect hops, one-user replay, and approved load execution.
- **Acceptance Criteria:** Mock `dnsResolver` tests returning `169.254.169.254` and `10.0.0.5` block P13 record, replay, and load with `PolicyViolationError` (`rule: 'ssrf_protection'`).

### `P13.14-F07` — P13 Specialist Agents Are Passive Memory-Cataloging Shells; `runObjectivePipeline` Bypasses `MasterSupervisor` and Ignores Blocked Orchestration Status
- **Originating Agents:** Agent A (`A-2`), Agent C (`C-9`)
- **Component:** `packages/agents/src/p13-record-play-agents.ts:191-499`, `packages/runtime/src/p13-record-play-service.ts:513-789`, `packages/runtime/src/live-agent-bindings.ts:1316-1339`
- **Severity:** **High**
- **Reproduction Steps:** Inspect `packages/agents/src/p13-record-play-agents.ts` and `P13RecordPlayService.runObjectivePipeline()`, and trace `supervisor.runObjective({ taskBlueprints })` at `p13-record-play-service.ts:576-623`.
- **Expected Behavior:** Registered specialist agents genuinely execute recording, journey intelligence, correlation, test-data, validation, compilation, and one-user replay under `MasterSupervisor` with checkpoints, policy gates, and enforced orchestration status.
- **Actual Behavior:** All 5 P13 agents only persist pre-computed `task.input` to memory (3 return `completed` even with missing inputs); `runObjectivePipeline` runs Steps 1–4 and 6–8 imperatively outside `MasterSupervisor`, omits compiler and replay agents from blueprints entirely, dispatches `journey` to legacy `live-journey-modeling-agent` which blocks (`DISCOVERY_BUNDLE_MISSING`), and silently ignores `orchReport.orchestration.status`.
- **Evidence:** Direct code inspection by Agent A (`p13-record-play-agents.ts:191-499`, `p13-record-play-service.ts:533-769`, `live-agent-bindings.ts:1316-1339`) and Agent C Probe C3 (`live-p13-validation-agent` fails if given `{ journey }` without pre-computed `validationReport`).
- **Root Cause:** P13 business logic was placed directly in `P13RecordPlayService` instead of engine-backed live agent bindings executed by `MasterSupervisor`.
- **Release Impact:** Breaks APE's core multi-agent orchestration contract; orchestration audit state ends `blocked` even on passing E2E runs.
- **Recommended Remediation:** Bind real P13 execution handlers to registered specialist agents in `@ape/runtime`, run all P13 stages through `MasterSupervisor` with checkpointing and dynamic replanning, enforce `orchReport.orchestration.status`, and fail closed in every agent on missing inputs.
- **Acceptance Criteria:** E2E orchestration state shows `record`, `journey`, `correlate`, `testdata`, `validate`, `compile`, `replay` all `completed` via their specialist agents, with `load` paused at `needs_approval`.

### `P13.14-F08` — `live-p13-test-data-agent` Is Permanently Shadowed by `live-correlation-analysis-agent` in `AgentRegistry`
- **Originating Agent:** Agent A (`A-1`)
- **Component:** `packages/agents/src/p13-record-play-agents.ts:86-109`, `packages/runtime/src/live-agent-bindings.ts:1452-1460`, `packages/agents/src/agent-registry.ts:608-625`
- **Severity:** **High**
- **Reproduction Steps:** Call `registry.selectBestAgent(taskWithTestDataIntelligenceCapability)` in default `createApeRuntime()`.
- **Expected Behavior:** `live-p13-test-data-agent` is selected for `test-data-intelligence`.
- **Actual Behavior:** `live-correlation-analysis-agent` declares `test-data-intelligence` with `specializationWeight: 10` (`capWeight = 100`), outscoring `live-p13-test-data-agent` (default weight `5`, `capWeight = 50`).
- **Evidence:** Direct inspection of `live-agent-bindings.ts:1452-1460`, `p13-record-play-agents.ts:86-109`, and `agent-registry.ts:608-625`.
- **Root Cause:** Duplicate capability ID with higher specialization weight on the legacy correlation agent.
- **Release Impact:** Dynamic orchestration never dispatches `test-data-intelligence` tasks to `live-p13-test-data-agent`.
- **Recommended Remediation:** Remove `test-data-intelligence` from `live-correlation-analysis-agent` (or assign `specializationWeight: 10` to `live-p13-test-data-agent`) and verify deterministic selection.
- **Acceptance Criteria:** Unit test confirms `selectBestAgent` selects `live-p13-test-data-agent` in default `createApeRuntime()`.

### `P13.14-F09` — Split CLI vs MCP Execution Paths, Incompatible Artifact Directory Trees, and Bypassed One-User Replay Gate on `/ape-load`
- **Originating Agent:** Agent A (`A-3`)
- **Component:** `packages/runtime/src/orchestrator-facade.ts:320-346, 843-1122, 1776-1982`, `packages/runtime/src/command-registry.ts:436-715`, `packages/mcp/src/index.ts:224-385`, `.cursor/commands/ape-load.md:14`
- **Severity:** **High**
- **Reproduction Steps:** Run the documented CLI/Cursor workflow step-by-step (`/ape-record` → `/ape-journey` → `/ape-correlate` → `/ape-data` → `/ape-compile` → `/ape-replay` → `/ape-load` → `/ape-analyze` → `/ape-report`) and compare with `@ape/mcp`.
- **Expected Behavior:** Single orchestrator-backed runtime path, single consistent artifact tree, and universal enforcement of the P13 one-user replay gate on `/ape-load`.
- **Actual Behavior:** `/ape-record`, `/ape-data`, `/ape-compile`, `/ape-replay` call `p13Service` using `artifacts/<type>/<appId>/`; `/ape-journey`, `/ape-correlate`, `/ape-load`, `/ape-analyze`, `/ape-report` alias legacy P10 handlers using `artifacts/<appId>/<type>/` and `.ape/state/executions/`. Sequential CLI commands cannot read each other's artifacts, `/ape-load` does NOT enforce `assertLoadExecutionGateSatisfied()`, and CLI vs MCP execute different code paths.
- **Evidence:** Direct code trace across `command-registry.ts`, `orchestrator-facade.ts`, `p13-record-play-service.ts`, `live-agent-bindings.ts`, and `packages/mcp/src/index.ts`.
- **Root Cause:** Aliasing five P13 slash commands onto unmodified P10 handlers alongside a separate `P13RecordPlayService` directory layout.
- **Release Impact:** Documented CLI/Cursor workflow is broken end-to-end across sequential commands, and `/ape-load` allows load execution without verifying a passing one-user replay report.
- **Recommended Remediation:** Unify all P13 slash commands and MCP tools onto the same orchestrator-backed P13-aware agents and canonical artifact paths, and enforce `assertLoadExecutionGateSatisfied()` in `/ape-load` / `live-load-execution-agent`.
- **Acceptance Criteria:** Sequential CLI E2E test (`/ape-record` through `/ape-report`) succeeds end-to-end via `runtime.executeInput(...)` and proves `/ape-load` blocks without a passing replay report.

### `P13.14-F10` — Read-Only Recording Mode (`allowStateChanges: false`) Executes Live Mutating Requests in `ego(lite)`
- **Originating Agent:** Agent B (`B-2`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:463, 725-787, 1597-1606`
- **Severity:** **High**
- **Reproduction Steps:** Run `recorder.record({ preferredEngine: 'ego-lite', capturePolicy: { allowStateChanges: false }, actions: [..., { actionType: 'api_trigger', method: 'POST', url: '<base>/api/readonly-mutation', body: '{"x":1}' }] })`.
- **Expected Behavior:** Block mutating requests before wire transmission (0 `POST`/`PUT`/`PATCH`/`DELETE` requests observed by target server).
- **Actual Behavior:** Target server received and processed `POST /api/readonly-mutation`; recorder dropped it post-hoc while setting `recording.readOnlyEnforced: true`.
- **Evidence:** Agent B Live Probe B3: `serverARequests` contained `{ seq: 2, method: "POST", path: "/api/readonly-mutation" }` while `readOnlyEnforced: true`.
- **Root Cause:** `cfg.allowStateChanges` is never checked before `api_trigger`/`submit`/`click` execution, and CDP `Fetch.enable` is not enabled to abort mutating requests.
- **Release Impact:** Violates Read-Only Exploration by Default; read-only recordings can silently mutate application state.
- **Recommended Remediation:** Enforce `!cfg.allowStateChanges` pre-flight for `submit`/mutating `api_trigger` AND abort non-`GET`/`HEAD`/`OPTIONS` browser requests via CDP `Fetch.enable`.
- **Acceptance Criteria:** With `allowStateChanges: false`, target server observes `0` mutating HTTP requests.

### `P13.14-F11` — Recorder Falsely Reports `verifiedComplete: true` When Late-Arriving Async Requests Are Dropped
- **Originating Agent:** Agent B (`B-3`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:549-661, 719, 1733-1734, 1800-1814`
- **Severity:** **High**
- **Reproduction Steps:** Trigger a `fetch('/api/late-response')` with 450ms server delay from a `click` (`waitMs: 100` or default `250ms`) in `ego(lite)`. Inspect `network-requests.json` and `capture-diagnostics.json`.
- **Expected Behavior:** Wait for in-flight requests to settle (up to a bounded timeout) or detect unmatched `Network.requestWillBeSent` events and report `completenessStatus: "partial"` / `verifiedComplete: false`.
- **Actual Behavior:** `GET /api/late-response` was completely missing from `network-requests.json` (1/2 = 50% non-static capture), yet `capture-diagnostics.json` reported `completenessStatus: "complete"` and `verifiedComplete: true`.
- **Evidence:** Agent B Live Probe B6 (`lateTest`).
- **Root Cause:** Fixed sleep instead of network-idle settlement, discarding `page.events()` before next action (`line 719`), ignoring dangling `reqById` entries, and tautological `networkRequests.length === networkResponses.length` check.
- **Release Impact:** Downstream Journey IR and operators are falsely told capture was 100% complete when key API calls were dropped.
- **Recommended Remediation:** Track all in-flight `requestId`s across the session without dropping events, settle in-flight responses up to a bounded wait, log unmatched requests as high-impact diagnostics, and demote `verifiedComplete` to `false` whenever any request is incomplete or critical warnings occur.
- **Acceptance Criteria:** 450ms async fetch is either captured or explicitly reported as incomplete with `verifiedComplete: false`.

### `P13.14-F12` — `POST -> 302` Redirect Chain Destroys Original `POST` Method, Endpoint, Body, and `302 Set-Cookie`
- **Originating Agent:** Agent B (`B-4`)
- **Component:** `packages/integrations/src/intelligent-recorder.ts:563-659`
- **Severity:** **High**
- **Reproduction Steps:** Submit an HTML form (`POST /login-redirect`, `user=alice`) returning `302 Location: /after-login` + `Set-Cookie: SID=...` followed by `200 /after-login` in `ego(lite)`.
- **Expected Behavior:** Preserve both the originating `POST /login-redirect` exchange (method, redacted body, `302`, `Set-Cookie`) and the redirected `GET /after-login` hop.
- **Actual Behavior:** `network-requests.json` persisted only `GET /after-login` (`status: 200`, `body: undefined`, `setCookies: []`), losing the `POST` method, payload, and `Set-Cookie`.
- **Evidence:** Agent B Live Probe B6 (`postRedirTest`).
- **Root Cause:** CDP reuses `requestId` across redirect hops; `reqById.set(rid, ...)` at line `578` overwrites the original `POST` entry on `p.redirectResponse`.
- **Release Impact:** Breaks Journey IR reconstruction and replay for form logins, SSO/OAuth redirects, and Post-Redirect-Get workflows.
- **Recommended Remediation:** Preserve the originating request + `p.redirectResponse` (status, headers, `Set-Cookie`) as a recorded exchange (or full redirect-hop entry) before updating `reqById` for the next hop.
- **Acceptance Criteria:** `POST -> 302 -> GET` recording preserves `POST /login-redirect`, redacted form body, `302`, `Location`, and `Set-Cookie` metadata.

### `P13.14-F13` — Multi-Consumer Correlation Registration Drops Secondary `journey.dependencies` Edges, `dynamicValues` Consumers, and Per-Consumer Locations
- **Originating Agents:** Agent C (`C-1`), Agent D (`D-6`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:613-669, 1378-1404`
- **Severity:** **High**
- **Reproduction Steps:** Build Journey IR and CorrelationPlan from a multi-step recording where `accessToken` is consumed by 6 steps and `customerId`/`accountId` are consumed in both URL path and JSON body across different steps.
- **Expected Behavior:** All 19 producer-consumer edges appear in `journey.dependencies`, `dynamicValues[].consumedByStepIds` matches all consumers, and each consumer preserves its exact `location` (`path` vs `body`).
- **Actual Behavior:** `journey.dependencies` contained only `6` edges (13 dropped), `dynamicValues` had only 1 consumer per variable, and `CorrelationPlan.rules[].injections` misreported `body` consumers as `location: "path"` (and vice versa).
- **Evidence:** Agent C Live Probe C1 (`6` vs `19` edges); Agent D Live Probe `all10Categories.customerIdRuleInjections`.
- **Root Cause:** Early `return` inside `registerCandidate()` when `seenCandidateVars.has(cand.variableName)` skips `dynamicValues` and `dependencies.push(...)`, and `JourneyCorrelationCandidateSchema` stores a single scalar `consumerLocation`.
- **Release Impact:** Incomplete Journey IR dependency graph and inaccurate `CorrelationPlan` injection location metadata.
- **Recommended Remediation:** Move `dynamicValues` merging and `dependencies.push(...)` outside the dedup early return, and store per-consumer `{ stepId, location, targetName }` tuples.
- **Acceptance Criteria:** Probe C1 emits all 19 edges in `journey.dependencies`, full `consumedByStepIds`, and accurate per-step `path` vs `body` locations.

### `P13.14-F14` — Unproduced URL-Path and Query-Parameter Entity IDs Bypass Missing Prerequisite Detection
- **Originating Agent:** Agent C (`C-2`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:986-1024, 1235-1342`
- **Severity:** **High**
- **Reproduction Steps:** Build and validate a Journey IR from `POST /api/auth/login` → `DELETE /api/orders/ord-9999` where `ord-9999` is never produced upstream.
- **Expected Behavior:** `validateP13JourneyIR()` returns `valid: false` with `MISSING_CORRELATION_PRODUCER`.
- **Actual Behavior:** `validateP13JourneyIR()` returned `valid: true`, `errors: []`, `warnings: []`.
- **Evidence:** Agent C Live Probe C2c.
- **Root Cause:** Section E (`lines 986–1024`) only inspects JSON request bodies for unproduced entity IDs, ignoring `{id}`/`{uuid}` segments in URL paths and dynamic query parameter values.
- **Release Impact:** Incomplete journeys referencing hardcoded recorded path/query resource IDs pass validation and fail or collide under load.
- **Recommended Remediation:** Extend Section E to check concrete values corresponding to normalized `{id}`/`{uuid}`/`{objectId}` path segments and dynamic ID query params, emitting unproduced high-impact candidates unless parameterized via test data.
- **Acceptance Criteria:** Probe C2c fails validation with `MISSING_CORRELATION_PRODUCER`.

### `P13.14-F15` — Greedy Substring `replaceAll()` on Numeric Entity IDs Corrupts Unrelated JSON Fields
- **Originating Agent:** Agent C (`C-3`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:226-239, 953-982`
- **Severity:** **High**
- **Reproduction Steps:** Record `GET /api/accounts` returning `{"accountId":"100"}` followed by `POST /api/payments` sending `{"accountId":"100","amount":1000}`. Inspect `step.requestBodyTemplate`.
- **Expected Behavior:** `{"accountId":"${ape_corr_account_id}","amount":1000}`.
- **Actual Behavior:** `{"accountId":"${ape_corr_account_id}","amount":${ape_corr_account_id}0}` (invalid JSON and corrupted payment amount).
- **Evidence:** Agent C Live Probe C1b.
- **Root Cause:** Raw string `replaceAll(val, placeholder)` applied to 3+ digit numeric values without JSON AST / path-segment boundary awareness.
- **Release Impact:** Corrupts JSON syntax, monetary amounts, quantities, and timestamps whenever numeric IDs are substrings of other numbers.
- **Recommended Remediation:** Use recursive JSON AST value replacement (exact primitive match + key affinity for short numeric IDs) and whole `/`-segment matching for URL paths.
- **Acceptance Criteria:** Probe C1b emits valid JSON `{"accountId":"${ape_corr_account_id}","amount":1000}`.

### `P13.14-F16` — Ambiguous Multi-Producer Value Collisions Are Silently Auto-Approved at `high` Confidence (`0.93`)
- **Originating Agent:** Agent D (`D-2`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:885-983`
- **Severity:** **High**
- **Reproduction Steps:** Record `GET /api/ambiguous/list` returning `{"customerId":"1001","accountId":"1001"}` followed by `GET /api/ambiguous/accounts/1001`. Run `buildJourneyIRFromRecording` and `buildP13CorrelationPlan`.
- **Expected Behavior:** Detect multiple matching upstream producers for `"1001"`, downgrade to `medium`/`low` confidence with `approvalState: 'pending_approval'`, and block compilation until disambiguated/approved.
- **Actual Behavior:** Silently bound consumer path to `customerId` (`/api/ambiguous/accounts/${ape_corr_customer_id}`) with `confidenceLevel: "high"`, `confidence: 0.93`, `approvalState: "auto_approved"`, `blocked: false`.
- **Evidence:** Agent D Live Probe `ambiguousValueTest`.
- **Root Cause:** First-match loop mutates consumer step immediately without checking if multiple distinct upstream producer fields share the identical value.
- **Release Impact:** Silently binds dynamic parameters to the wrong producer without operator approval.
- **Recommended Remediation:** Detect competing upstream producers for the same value, emit `pending_approval` with reduced confidence and competing producer options in `rationale`, and block compilation until resolved/approved.
- **Acceptance Criteria:** Ambiguous multi-producer collisions set `blockedByUnapprovedCorrelations: true` and refuse compilation until explicitly approved or disambiguated.

### `P13.14-F17` — Explicitly `rejected` High-Confidence Correlation Candidates Are Silently Overridden to `auto_approved`
- **Originating Agent:** Agent D (`D-3`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:1420-1437`
- **Severity:** **High**
- **Reproduction Steps:** Pass a `JourneyIR` containing a `JourneyCorrelationCandidate` with `confidenceLevel: 'high'`, `confidenceScore: 0.95`, and `approvalState: 'rejected'` into `buildP13CorrelationPlan()` and `compileP13JMeterJmx()`.
- **Expected Behavior:** Preserve `approvalState: 'rejected'` and exclude from active extractors (or block if high-impact without replacement).
- **Actual Behavior:** Flipped to `approvalState: 'auto_approved'`, `blockedByUnapprovedCorrelations: false`, and compiled into both JMeter and k6 scripts.
- **Evidence:** Agent D Live Probe `confidenceGating.rejectedHighConf`.
- **Root Cause:** Ternary checks `isExplicitlyApproved ? 'approved' : isHighConfidence ? 'auto_approved' : 'pending_approval'` without checking `cand.approvalState === 'rejected'` first.
- **Release Impact:** Operator rejection of an incorrect correlation rule is silently undone.
- **Recommended Remediation:** Handle `cand.approvalState === 'rejected'` first, keeping `reviewStatus: 'rejected'` and excluding from compiled extractors.
- **Acceptance Criteria:** Rejected high-confidence candidates are never auto-approved or compiled.

### `P13.14-F18` — Heuristic / Inferred Correlations Are Mislabeled as `recorded_fact` Instead of `ai_inference`
- **Originating Agent:** Agent G (`G-1`)
- **Component:** `packages/integrations/src/p13-record-play-intelligence.ts:707, 766, 822, 857, 913, 943, 976, 1468-1469`
- **Severity:** **High**
- **Reproduction Steps:** Inspect `provenance` on correlation candidates produced by `buildJourneyIRFromRecording()` and rules produced by `buildP13CorrelationPlan()` (including JWT/CSRF/session correlations inferred purely by header/field names after pre-persistence redaction to `[REDACTED]`).
- **Expected Behavior:** Inferred producer-consumer correlations carry `provenance: 'ai_inference'`; only raw captured actions/requests/responses carry `'recorded_fact'`.
- **Actual Behavior:** All resolved heuristic correlation candidates and rules are hardcoded as `provenance: 'recorded_fact'`.
- **Evidence:** Direct code inspection by Agent G across lines `707–976` and `1468–1469` (contradicting `JourneyCorrelationCandidateSchema` default `'ai_inference'`).
- **Root Cause:** Hardcoding `provenance: 'recorded_fact'` on heuristic correlation matches.
- **Release Impact:** Violates reporting provenance integrity by presenting heuristic inferences as observed recorded facts.
- **Recommended Remediation:** Label inferred correlation candidates and rules with `provenance: 'ai_inference'`.
- **Acceptance Criteria:** Unit tests verify all inferred `JourneyCorrelationCandidate` and `CorrelationRule` entries carry `provenance: 'ai_inference'`.

### `P13.14-F19` — `buildConsolidatedP13Report` Fabricates `scriptValidationPassed: true` When No Validation Occurred
- **Originating Agent:** Agent G (`G-2`)
- **Component:** `packages/runtime/src/p13-record-play-service.ts:504`, `packages/integrations/src/consolidated-reporting.ts:651-686`, `packages/mcp/src/index.ts:363-367`
- **Severity:** **High**
- **Reproduction Steps:** Invoke `P13RecordPlayService.buildConsolidatedP13Report({ applicationId })` (or `@ape/mcp` `ape_report`) without supplying `journeyValidation`.
- **Expected Behavior:** `validationStatus: 'unknown'` with zero claims that validation passed.
- **Actual Behavior:** Line `504` defaults `scriptValidationPassed: params.journeyValidation?.valid ?? true`, emitting `"Deterministic script/compiler validation passed=true."` under `Deterministic Validation Results`.
- **Evidence:** Direct code inspection by Agent G (`p13-record-play-service.ts:504`, `consolidated-reporting.ts:683-684`, `packages/mcp/src/index.ts:363-367`).
- **Root Cause:** Unsafe `?? true` fallback and omission of `journey.provenanceSummary?.deterministicValidations` forwarding.
- **Release Impact:** Fabricates deterministic validation evidence in audit reports (violates fail-closed reporting).
- **Recommended Remediation:** Omit `scriptValidationPassed` unless actual validation results are supplied, and forward `journey.provenanceSummary?.deterministicValidations`.
- **Acceptance Criteria:** Calling `buildConsolidatedP13Report` without validation produces `validationStatus: 'unknown'` and zero `"validation passed=true"` entries.

---

## 3. Medium Findings (`20`)

| ID | Agent Ref | Component | Summary | Root Cause & Recommended Remediation |
| --- | --- | --- | --- | --- |
| `P13.14-F20` | Agent F (`SEC-07`) | `intelligent-recorder.ts:206, 380-402` | Raw JWT & `knownSecrets` leak in non-sensitive `queryParams`/URL (`?q=<jwt>&note=<pwd>`); `capturePolicy.redactSecrets: false` disables body redaction and writes plaintext passwords to disk. | Pass `knownSecrets` to `extractQueryParamsSanitized()`/`redactUrl()`, reject `redactSecrets: false` fail-closed, and run `detectUnredactedSecrets()` in `RecordingArtifactStore.save()`. |
| `P13.14-F21` | Agent F (`SEC-08`) | `p13-compiler-and-replay.ts:1174-1212`, `packages/mcp/src/index.ts:340-341` | Whitespace-only `approvedBy: " "` bypasses `assertLoadExecutionGateSatisfied()` and MCP `ape_load`. | Require `typeof approvedBy === 'string' && approvedBy.trim().length > 0` plus `replayReport.applicationId`/`journeyId` matching. |
| `P13.14-F22` | Agent F (`SEC-09`) | `p13-compiler-and-replay.ts:968-1165`, `intelligent-recorder.ts:1248, 1271-1273` | `replay-report.json` persists raw URL query secrets; `runControlledHttpRecorder` calls unbounded `await finalRes.text()`; blocked `302` taints `currentPageUrl` to `169.254.169.254`. | Scrub replay report URLs/diagnostics + `detectUnredactedSecrets`; use `readBoundedResponseText()`; preserve `lastAllowedUrl` on blocked redirect hops. |
| `P13.14-F23` | Agent B (`B-5`) | `intelligent-recorder.ts:736-745, 797-799, 1744-1756` | Filling `<input type="password">` without explicit `secretValue: true` leaks raw password into `browser-actions.json`. | Auto-detect `el.type === 'password'`, sensitive `name`/`id`/`autocomplete`, and `SENSITIVE_FIELD_REGEX` selectors, redacting and adding to `knownSecrets`. |
| `P13.14-F24` | Agent B (`B-6`) | `intelligent-recorder.ts:168-199, 625-628, 1665-1672` | Live `ego(lite)` `image/png` binary responses report `isBinary: false` and omit `binary_payload` diagnostic. | Check `BINARY_CONTENT_TYPE_REGEX` (and CDP `base64Encoded`) before the empty-body early return in `sanitizeBody()`. |
| `P13.14-F25` | Agent B (`B-7`) | `intelligent-recorder.ts:520-548, 663-698, 1800-1814` | Default `ego(lite)` CDP privacy guard yields 0/13 cookies/`Set-Cookie` captured while still reporting `verifiedComplete: true`. | Surface CDP cookie restriction as an `unsupportedCases` entry / demote `completenessStatus` to `'partial'` (`verifiedComplete: false`). |
| `P13.14-F26` | Agent B (`B-8`) | `intelligent-recorder.ts:590-598` | Page-initiated cross-origin `<script>fetch(...)` executes over the wire before post-hoc exclusion in `ego(lite)`. | Abort out-of-allowlist subrequests pre-flight via CDP `Fetch.enable`. |
| `P13.14-F27` | Agent C (`C-4`) | `p13-record-play-intelligence.ts:457` | `step.dependsOnStepIds` hardcodes linear `[steps[i-1].id]` rather than reconstructed causal dependencies. | Populate `step.dependsOnStepIds` from reconstructed `journey.dependencies`. |
| `P13.14-F28` | Agent C (`C-5`) | `p13-record-play-intelligence.ts:185-205, 313-341` | `POST /api/payments?dryRun=false` misclassified into non-critical `tx-search`; non-contiguous steps merged into single transactions/stages. | Restrict query-param `search` heuristic to `GET` after domain patterns; group transactions/stages by contiguous spans. |
| `P13.14-F29` | Agent C (`C-6`) | `p13-record-play-intelligence.ts:1027-1044` | `application/x-www-form-urlencoded` login bodies remain `"username=alice&password=[REDACTED]"` instead of `${ape_auth_*}`. | Add `URLSearchParams` templating branch for form-urlencoded login steps. |
| `P13.14-F30` | Agent D (`D-1`) | `p13-record-play-intelligence.ts:550-883` | `refresh_token` consumer correlation missing (`POST /api/auth/refresh` sends literal `"[REDACTED]"`). | Add redacted-token consumer matcher for `refresh_token`/`refreshToken` fields. |
| `P13.14-F31` | Agent D (`D-4`) | `p13-record-play-intelligence.ts:1665-1676` | CSV duplicate-value collision check uses `columns.find(...)`, inspecting only `vuIndex` and missing duplicates in `paymentReference`. | Switch to `columns.filter(...)` and validate uniqueness across every identifier/reference column. |
| `P13.14-F32` | Agent D (`D-5`) | `p13-record-play-intelligence.ts:1634-1643`, `p13-compiler-and-replay.ts:451-464, 632-798` | Generated `business-data.csv` columns are unreferenced in compiled JMX/k6 samplers (`csvColsReferencedInJmx: []`, k6 skips CSV), and `unique_per_vu` sets `recycle=true`. | Bind CSV columns into parameterized step templates, load CSV via `SharedArray` in k6, and disable recycling for `unique_per_vu`. |
| `P13.14-F33` | Agent E (`E-2`) | `p13-compiler-and-replay.ts:694-714` | `compileP13K6Script` emits invalid `http.delete(url, { headers })` (must be `http.del(url, null, { headers })`) and omits `json_field_exists`, `body_contains`, and `content_type_contains` checks. | Map `DELETE` to `http.del(url, payloadOrNull, { headers })` and emit all assertion kinds in k6 (and `content_type_contains` in JMeter). |
| `P13.14-F34` | Agent E (`E-3`) | `orchestrator-facade.ts:1957-1982` | `/ape-replay` slash command fails on authenticated/mutating journeys even with `--approved-by` because handler drops flag and runtime auth properties. | Forward `--approved-by` and ephemeral runtime auth properties (from env/vault) in `handleApeReplay`. |
| `P13.14-F35` | Agent G (`G-3`) | `p13-compiler-and-replay.ts:1159-1164`, `consolidated-reporting.ts:593-641, 837` | `replay-report.json` on disk never matches `reportSha256` (hashed compact without field, written pretty with field); `artifactChecksums` stores CSV row count and replay step count as `bytes`. | Store exact file byte sizes and compute SHA-256 on finalized disk bytes (e.g., via sibling `replay-manifest.json`), and verify in E2E tests. |
| `P13.14-F36` | Agent G (`G-4`) | `consolidated-reporting.ts:276-288` | `correlationCoverage` omits `autoApprovedRules`, `approvedRules`, `pendingApprovalRuleIds`, `unresolvedMandatoryValues`, `blockedByUnapprovedCorrelations`, and `validationErrors`. | Expand Section 7 correlation coverage with all P13 approval and unresolved diagnostics. |
| `P13.14-F37` | Agent G (`G-5`) | `consolidated-reporting.ts:577-588, 799` | Section `7a` claims to report allocation policies but omits per-binding `allocationPolicy`, `cleanupPolicy`, CSV file paths/columns/rows, and validation warnings/errors. | Emit sanitized `bindings` and `datasets` arrays in `testDataCoverage` and propagate diagnostics into `limitations`. |
| `P13.14-F38` | Agent A (`A-4`) | `runtime-bootstrap.ts:154-181`, `apps/cli/src/cli-runner.ts:159-220, 393-399` | P13 agents omitted when `includeDeterministicTestAgents === true`; `ape record|data|compile|replay` undocumented in `ape --help`. | Document P13 subcommands in `printMainHelp()` and register P13 test adapters in `--test-mode`. |
| `P13.14-F39` | Agent H (`QA-02`) | `tests/unit/p13-intelligent-record-play.test.ts`, `tests/integration/p13-e2e-record-to-load-report.test.ts` | P13 test suite passed 203/203 while all 6 Critical/High Agent F security flaws existed due to missing adversarial negative security tests. | Add dedicated negative security regression tests covering `P13.14-F01`–`F06` and `F20`–`F22`. |

---

## 4. Low Findings (`11`)

| ID | Agent Ref | Component | Summary | Recommended Remediation |
| --- | --- | --- | --- | --- |
| `P13.14-F40` | Agent A (`A-5`) | `p13-record-play-intelligence.ts:688, 747, 803, 890, 1035` | JMeter-style `${ape_corr_*}` placeholders embedded directly inside Journey IR despite engine-neutral contract comment. | Use neutral `{{ape_corr_*}}` placeholders (or formally document `${...}` as APE IR syntax). |
| `P13.14-F41` | Agent B (`B-9`) | `intelligent-recorder.ts:1315-1415, 1860-1867` | Duplicate `recordingId` non-overwrite check runs post-capture after launching Chromium and hitting target server. | Check recording directory non-existence before launching browser engine. |
| `P13.14-F42` | Agent C (`C-7`) | `packages/shared/src/journey-contracts.ts:21-313` | `JourneyIRSchema` omits `.strict()`, silently stripping unknown properties. | Add `.strict()` to Journey IR Zod schemas. |
| `P13.14-F43` | Agent C (`C-8`) | `intelligent-recorder.ts:103-129`, `p13-record-play-intelligence.ts:269-274` | `classifyRecordedApiCategory` classifies `/api/v1/authenticate` as `mutation` and headerless `GET /items` as `navigation` (dropped by default). | Expand auth regex (`authenticate|sessions|authorize|sso`) and preserve headerless JSON responses. |
| `P13.14-F44` | Agent D (`D-7`) | `p13-record-play-intelligence.ts:269-281, 593-609` | HTML hidden-form CSRF extraction is inactive under default `includeNavigationHtmlSteps: false`. | Automatically retain HTML steps that produce CSRF hidden inputs or `Set-Cookie` consumed downstream. |
| `P13.14-F45` | Agent E (`E-4`) | `p13-compiler-and-replay.ts:167-202` | `validateP13CompiledJmx()` relies on regex/tag-count heuristics instead of stack-based XML well-formedness parsing. | Add deterministic LIFO tag-stack XML well-formedness check. |
| `P13.14-F46` | Agent F (`SEC-10`) | `p13-compiler-and-replay.ts:23-44`, `.ape/.secrets.local.json` | Windows `quoteWinArg` does not reject embedded `"`, `%`, `!`, or newlines; pre-existing workspace `.ape/.secrets.local.json` remains legacy plaintext (preserved intentionally per P12.7 policy). | Harden Windows arg sanitization / eliminate `cmd.exe /c` concatenation; run operator-approved legacy vault migration outside audit. |
| `P13.14-F47` | Agent G (`G-6`) | `intelligent-recorder.ts:1386-1413` | `RecordingArtifactStore.load()` does not re-verify `capture-manifest.json` SHA-256 digests on read. | Verify file SHA-256 + `manifestSha256` inside `load()`, throwing `StorageCorruptionError` on tamper. |
| `P13.14-F48` | Agent G (`G-7`) | `p13-record-play-service.ts:479-507` | `buildConsolidatedP13Report()` does not forward compiled script details, workload schedule, or `analyzePerformanceRun()` output. | Forward compiled JMX/k6 details, workload model, and performance analysis into `ConsolidatedReportBuilder`. |
| `P13.14-F49` | Agent G (`G-8`) | `consolidated-reporting.ts:539-649`, `p13-e2e-record-to-load-report.test.ts` | Recorder `warnings`, replay `diagnostics`/`unresolvedPlaceholders`, and validation/test-data errors do not propagate into `limitations`; no test asserts unsupported-case report propagation. | Propagate all stage warnings/diagnostics into `limitations` and add report-level test assertions. |
| `P13.14-F50` | Agent H (`QA-01`) | `docs/architecture/APE_P13_*.md`, `docs/releases/APE_P13_*.md` | All `5` newly created P13 Markdown documentation files fail `prettier --check` (contradicting `APE_P13_TEST_EVIDENCE.md:15`). | Format the 5 P13 Markdown docs via Prettier without modifying protected historical `APE_P11_*`/`APE_P12_*` reports. |

---

## 5. Informational Findings (`3`)

| ID | Agent Ref | Component | Summary | Recommended Action |
| --- | --- | --- | --- | --- |
| `P13.14-F51` | Agent E (`E-5`), Agent H | Host Environment & `LocalK6ExecutionAdapter` | `k6` CLI binary is absent on this Windows host (`Get-Command k6` empty). Compiler determinism and fail-closed `INTEGRATION_UNAVAILABLE` are verified; **live `k6` runtime execution is NOT verified on this host**. | Document as host prerequisite; execute live `k6` validation on a `k6`-equipped CI/acceptance host after fixing `P13.14-F33`. |
| `P13.14-F52` | Agent B (`B-10`) | `packages/integrations/src/` | `ego-lite-browser.ts` does not exist; `ego(lite)` logic lives in `browser-exploration.ts` and `intelligent-recorder.ts`. | Align architecture/audit documentation with canonical module paths. |
| `P13.14-F53` | Agent H (`QA-03`) | `pnpm run test` stderr | Node `v25.2.1` emitted `[DEP0190] DeprecationWarning` (`shell: true` with arg array outside `packages/`). | Audit test helpers under `tests/` for `shell: true` with arg arrays. |
