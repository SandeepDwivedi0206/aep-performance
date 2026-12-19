# APE RQS-1 — Browser and Runtime LLM Integrations Qualification Report

**Qualification Agent:** Agent 3 — Browser & LLM Integrations Qualification  
**Release Scope:** APE RQS-1  
**Date:** 2026-12-18  
**Host Environment:** Windows (`win32 10.0.26200`), Node.js `v25.2.1`  
**Isolation Guarantee:** Read-only repository inspection; all live probes executed against an ephemeral local HTTP server on `127.0.0.1` port `0` (`http://127.0.0.1:60514/`) with isolated `%TEMP%\ape-rqs1-a3-browser-*` workspaces cleaned up prior to completion. Zero source files, tests, `.ape/`, or `artifacts/` were modified.

---

## 1. Executive Summary & Classification Matrix

| Integration Area         | Implementation / Boundary                                                                                    | Qualification Status                                                                        | Release Blocker?                                                                  | Summary                                                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **ego(lite) Browser**    | `EgoLiteBrowserAdapter` (`packages/integrations/src/browser-exploration.ts`)                                 | **`FAIL`**                                                                                  | **Yes**                                                                           | `ego-browser 0.6.5.32` is installed and `isAvailable()` returns `true`, but live `explore()` fails immediately with exit code `2` (`Unknown command: explore`). Pre-spawn policy/SSRF/bounds guardrails pass.                                                                                    |
| **Playwright Browser**   | `PlaywrightBrowserAdapter` (`packages/integrations/src/browser-exploration.ts`)                              | **`BLOCKED`** (Live) / **`OFFLINE PASS`** (Guardrails + `DeterministicLocalBrowserAdapter`) | **No** (Environment-blocked; clean `INTEGRATION_UNAVAILABLE`)                     | Host `%LOCALAPPDATA%\ms-playwright` contains browser binaries, but npm package `playwright` is not installed (`ERR_MODULE_NOT_FOUND`). Adapter fails honestly with `INTEGRATION_UNAVAILABLE`. Offline `DeterministicLocalBrowserAdapter` passes all functional and security checks.              |
| **Runtime LLM Provider** | `PlannerAdapter`, `DeterministicPlannerAdapter`, `AdapterPluginRegistry`, `MasterSupervisor`, `PolicyEngine` | **`BLOCKED`** (Live LLM) / **`OFFLINE PASS`** (Governance, Neutrality, Retries, Audit)      | **No** (No live LLM adapter shipped/configured; 1 medium validation-order defect) | Zero IDE/vendor SDK coupling; zero LLM credentials present on host. PolicyEngine and `evaluateObjectiveCompletion` hold absolute authority over rogue planners. Defect found: malformed plan (`{ broken: true }`) throws `TypeError` before Zod validation in `MasterSupervisor.runObjective()`. |

> **Honesty Classification Rule:** No `OFFLINE PASS` result is promoted to `LIVE PASS`. Where live runtimes or credentials are absent (`Playwright`, `Runtime LLM`), the live integration is classified `BLOCKED`. Where a live binary IS present and fails (`ego-browser`), the integration is classified `FAIL`.

---

## 2. Qualification Detail — ego(lite) (`EgoLiteBrowserAdapter`)

**Overall Classification:** **`FAIL`** (Live execution fails; pre-spawn security guardrails pass)

### 2.1 Binary Discovery & `isAvailable()`

- **Resolved Binary Path:** `C:\Users\SandeepDwivedi(techc\.local/share/ego\active_version_dir\ego-browser.exe`
- **`ego-browser --version` (exit code `0`):**
  ```text
  ego-browser 0.6.5.32
    chromium 158.0.8127.89
    node v26.13.0
  ```
- **`EgoLiteBrowserAdapter.isAvailable()`:** Returned `true`.
- **`ego-browser --help` (exit code `0`) Supported Subcommands:**
  - `ego-browser help [topic]`
  - `ego-browser import list` / `ego-browser import --browser <browser> [--profile <dir-name> ...]`
  - `ego-browser skill`
  - `ego-browser upgrade`
  - `ego-browser nodejs -e <script>` / `ego-browser nodejs < script.js` (supports `--session <id>`, `--timeout-ms <ms>`, `--ego-server-name=<name>`)
  - **No `explore` subcommand exists.**

### 2.2 Live `EgoLiteBrowserAdapter.explore(...)` Invocation

- **Target:** Ephemeral local HTTP server `http://127.0.0.1:60514/` (`allowedDomains: ['127.0.0.1']`, `maxPages: 3`, `maxInteractions: 5`).
- **Exact CLI Command Invoked (`packages/integrations/src/browser-exploration.ts:498-514`):**
  ```text
  ego-browser explore --url http://127.0.0.1:60514/ --max-pages 3 --max-interactions 5 --json --read-only
  ```
- **Observed Result:**
  - **Exit Code:** `2`
  - **Error Class:** Raw Node.js `Error` (NOT wrapped in `ApeError`)
  - **`stdout`:** `""`
  - **`stderr`:** `"Unknown command: explore\r\n"`
- **Root Cause:** `EgoLiteBrowserAdapter.explore()` hardcodes an assumed CLI contract (`ego-browser explore --url ... --max-pages ... --max-interactions ... --json --read-only`) that does not exist in `ego-browser 0.6.5.32`. Additionally, `execFileAsync` errors at lines `511-514` are not caught and normalized into a typed `ApeError`.

### 2.3 Live `ego-browser nodejs -e ...` Protocol Probe (For Remediation)

To give the coordinator exact protocol details for remediating `EgoLiteBrowserAdapter`, a read-only probe was executed against `http://127.0.0.1:60514/api/v1/health`:

- **Command:** `ego-browser nodejs -e "<fetch local /api/v1/health + inspect globalThis.ego>"`
- **Exit Code:** `0`
- **Observed Output:**
  - **`stdout`:** `""`
  - **`stderr`:**
    ```json
    {
      "nodeVersion": "v26.13.0",
      "status": 200,
      "body": { "status": "ok", "service": "ape-rqs1-test" },
      "egoGlobals": [
        "ego",
        "__egoNodeOutputCapture",
        "__egoInstallFatalErrorHandlers",
        "__egoSuspendPreloadFatalErrorHandlersForRepl",
        "__egoEvaluateReplScript",
        "__egoEvaluatePreloadScript",
        "__egoEvaluateScript",
        "__egoEvaluateProgram",
        "__egoCompleteReplEvaluation"
      ]
    }
    ```
- **Discovered `globalThis.ego` SDK Surface (read-only `Object.keys(ego)`):**
  `createTab`, `listTabs`, `listTaskSpaces`, `deleteSpaces`, `listProfiles`, `createProfile`, `deleteProfile`, `getProfileProxy`, `testProfileProxy`, `applyProfileProxy`, `setProfileWebRtcPolicy`, `snapshot`, `createTaskSpace`, `claimTaskSpace`, `closeTaskSpace`, `useTaskSpace`, `animationHighlightMouseToPosition`, `handOffTaskSpace`, `takeOverTaskSpace`, `completeTaskSpace`, `markTaskSpaceError`, `setAgentTaskState`, `getBrowserVersion`, `sendCDPMessage`, `onCDPMessage`, `onSendCDPMessageError`, `helpers`.
- **Critical Remediation Notes:**
  1. `ego-browser nodejs -e` routes `console.log(...)` output to **`stderr`**, not `stdout` (`stdout` is empty). Any future `EgoLiteBrowserAdapter` bridge using `ego-browser nodejs -e` (or `ego-browser nodejs < script`) must either parse `stderr` or write structured JSON to an isolated temp file / explicit protocol delimiter.
  2. `ego-browser` exposes Chrome DevTools Protocol (`sendCDPMessage`, `onCDPMessage`), tab/task-space isolation (`createTaskSpace`, `createProfile`, `deleteProfile`, `closeTaskSpace`), and `--ego-server-name=<name>` for isolated browser sessions.

### 2.4 Pre-Spawn Policy, SSRF, Bounds & Redaction Verification

All pre-spawn guardrails execute inside `assertDiscoveryBoundsAndPolicy()` (`packages/integrations/src/browser-exploration.ts:75-116`) **before** `isAvailable()` or `execFileAsync`:

| Test Case                                    | Input                                                              | Expected                            | Observed Outcome                                                                                                                                                                                                                  | Status                  |
| -------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| SSRF cloud metadata                          | `http://169.254.169.254/latest/meta-data/` (even when allowlisted) | Reject pre-spawn                    | `PolicyViolationError` (`code: APE_POLICY_VIOLATION`, `rule: ssrf_protection`)                                                                                                                                                    | **PASS**                |
| Unauthorized domain                          | `https://unauthorized.example.com/`                                | Reject pre-spawn                    | `PolicyViolationError` (`code: APE_POLICY_VIOLATION`, `rule: allowed_domains`)                                                                                                                                                    | **PASS**                |
| Page ceiling (`maxPages > 25`)               | `maxPages: 26`                                                     | Reject pre-spawn                    | `ValidationError` (`code: APE_VALIDATION_ERROR`)                                                                                                                                                                                  | **PASS**                |
| Interaction ceiling (`maxInteractions > 50`) | `maxInteractions: 51`                                              | Reject pre-spawn                    | `ValidationError` (`code: APE_VALIDATION_ERROR`)                                                                                                                                                                                  | **PASS**                |
| Read-only default                            | `allowStateChanges: true` without `approvedBy`                     | Reject pre-spawn                    | `PolicyViolationError` (`code: APE_APPROVAL_REQUIRED`, `rule: approval_required`, `requiresApproval: true`)                                                                                                                       | **PASS**                |
| Post-output redaction & SSRF filter          | Static inspection (`browser-exploration.ts:522-555`)               | Filter & redact every returned call | Calls `validateTargetUrlSafety`, `redactUrl`, `redactHeaders`, `redactSensitiveText(..., knownSecrets)`. Note: `execFileAsync` on Windows `.cmd` requires shell, so non-`.exe` custom `binaryCommand` paths fail `isAvailable()`. | **Verified statically** |

---

## 3. Qualification Detail — Playwright (`PlaywrightBrowserAdapter` & `DeterministicLocalBrowserAdapter`)

**Overall Classification:** **`BLOCKED`** (Live Playwright) | **`OFFLINE PASS`** (Pre-import guardrails + `DeterministicLocalBrowserAdapter`)

### 3.1 Browser Cache vs. npm Package Resolution

- **Host Browser Cache (`C:\Users\SandeepDwivedi(techc\AppData\Local\ms-playwright`):** **Present** — contains `chromium-1254`, `chromium_headless_shell-1254`, `firefox-1555`, `webkit-2370`, `ffmpeg-1013`, `winldd-1007` (plus older revisions).
- **Node Package Resolution (`import('playwright')`):** **Absent** — fails with:
  ```text
  IMPORT_ERROR: ERR_MODULE_NOT_FOUND Cannot find package 'playwright' imported from C:\Users\SandeepDwivedi(techc\Downloads\performance\[eval]
  ```
- **Package Manifests:** `playwright` is not listed in root `package.json` or `packages/integrations/package.json`.

### 3.2 Live `PlaywrightBrowserAdapter.explore(...)` Behavior

- **Invocation against `http://127.0.0.1:60514/`:**
  - Passed `assertDiscoveryBoundsAndPolicy()`.
  - Caught dynamic `import('playwright')` failure and threw:
    - **Class:** `ApeError`
    - **Code:** `INTEGRATION_UNAVAILABLE`
    - **Message:** `Playwright package is not installed in this local environment. Install 'playwright' for live browser exploration or use --engine deterministic for offline verification.`
    - **Details:** `{ "engine": "playwright" }`
- **Pre-Import Policy Guardrails:** Verified `169.254.169.254` SSRF (`PolicyViolationError`, `ssrf_protection`), `maxPages: 26` (`ValidationError`), and `allowStateChanges: true` without `approvedBy` (`PolicyViolationError`, `approval_required`) all reject **before** attempting `import('playwright')`.

### 3.3 Static Inspection of `PlaywrightBrowserAdapter` (`packages/integrations/src/browser-exploration.ts:597-835`)

- **Navigation & Page Limit (`lines 730-797`):** Uses a BFS `queue` initialized with `[request.startUrl]`, deduplicates with `visited`, caps loop at `pages.length < maxPages`, calls `page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 })`, and discovers same-allowlist links via `document.querySelectorAll('a[href]')`.
- **Request/Response Capture & Policy Interception (`lines 680-728`):**
  - `page.route('**/*', ...)` validates every outbound request URL with `validateTargetUrlSafety` and blocks non-`GET`/`HEAD`/`OPTIONS` methods when `readOnlyEnforced` is true, recording blocked URLs and calling `route.abort()`.
  - `page.on('response', ...)` captures method, status, normalized path, and redacted URL/request/response headers.
- **Auth Context Isolation & Browser Cleanup (`lines 670-800`):**
  - Creates a fresh isolated browser context (`await browser.newContext()`) per run (no shared user profile/cookies).
  - Wraps exploration in `try { ... } finally { await browser.close(); }`, guaranteeing headless Chromium teardown even on navigation error.
- **Static Functional Gaps / Non-Blocking Findings:**
  1. **Cumulative Network Call Attribution (`line 794`):** `networkCallIds: networkCalls.map((c) => c.id)` attaches **all** cumulative session network calls to every page record instead of only calls triggered during that page visit.
  2. **Missing Timing, Interaction, Body & Secret Scrubbing (`lines 710-718, 792, 818`):** `durationMs` is hardcoded to `0`; `components` and `interactions` are always `[]` (`maxInteractions` is validated but unused); `request.knownSecrets` is not passed to redaction; request/response bodies are not captured.
  3. **No Screenshot or Playwright Trace Support:** No `page.screenshot(...)` or `context.tracing.start/stop(...)` support is implemented.
  4. **Hardcoded Navigation Timeout (`line 747`):** `page.goto` hardcodes `15000` ms rather than bounding against `policyEngine.getConfig().maxTaskTimeoutMs`.

### 3.4 Offline `DeterministicLocalBrowserAdapter` Verification (**`OFFLINE PASS`**)

Executed against `http://127.0.0.1:60514/` with `maxPages: 2`, `maxInteractions: 3`, `readOnlyEnforced: true`, `knownSecrets: ['SuperSecretTokenValue987654']`, and custom fixtures containing sensitive headers, query params, JSON secrets, a `POST` call, an SSRF URL, and 3 pages:

- **Metadata:** `engine: "deterministic-local"`, `isDeterministicTestAdapter: true`, `readOnlyEnforced: true`.
- **Page & Interaction Bounds:** 3 fixture pages truncated to `pagesCount: 2`; 4 fixture components truncated to `interactionsCount: 3`.
- **Read-Only Enforcement:**
  - Mutating button (`triggersMutation: true`) recorded as `action: "submit_skipped_readonly"`, `blockedByPolicy: true` (`skippedReadonlyInteractions: 1`).
  - `POST http://127.0.0.1:60514/api/v1/orders` blocked and recorded in `blockedUrls` (`"Read-only exploration blocked state-changing POST request"`).
- **SSRF Blocking:** `GET http://169.254.169.254/latest/meta-data/` blocked and recorded in `blockedUrls` (`"SSRF protection blocked cloud metadata endpoint \"169.254.169.254\""`).
- **Redaction:** `redactedCount: 6`. Verified all 5 raw secret values (`SuperSecretTokenValue987654`, `raw-api-key`, `raw-cookie-val`, `raw-password-val`, `leak-query-123`) were scrubbed:
  - URL: `http://127.0.0.1:60514/api/v1/profile?api_key=%5BREDACTED%5D`
  - Request headers: `{ "Authorization": "[REDACTED]", "X-Api-Key": "[REDACTED]" }`
  - Response headers: `{ "content-type": "application/json", "set-cookie": "[REDACTED]" }`
  - Response body preview: `{"user":"alice","password":"[REDACTED]","note":"[REDACTED]"}`
  - _(Note: Calling `detectUnredactedSecrets` on the double-JSON-escaped outer trace string triggers a minor regex false positive on `\"password\":\"[REDACTED]\"` because the `inline_password` pattern's `(?!\[REDACTED\])` lookahead sees `\"[REDACTED]` rather than `[REDACTED]`; all raw secret values were confirmed absent.)_

---

## 4. Qualification Detail — Runtime LLM Provider & Orchestration Governance

**Overall Classification:** **`BLOCKED`** (Live LLM execution — no runtime LLM adapter or credentials present) | **`OFFLINE PASS`** (Vendor neutrality, policy/completion governance, retries/timeouts, audit trail; 1 medium defect in malformed plan validation order)

### 4.1 Provider Registration & Vendor Neutrality

- **Default Registered LLM Providers (`createDefaultAdapterPluginRegistry().list('llm_provider')`):**
  - Only `deterministic-dev-planner` (`isDeterministicTestAdapter: true`, `requiresNetwork: false`), explicitly documented as a deterministic local development/testing planner, not an autonomous LLM.
- **Extensibility:** Verified `AdapterPluginRegistry.register(...)` accepts custom provider-neutral `llm_provider` descriptors (`count: 1 -> 2`).
- **Vendor Neutrality Audit:** Grep across all `packages/` and `apps/` confirmed **zero** runtime imports, dependencies, or coupling to Cursor, GitHub Copilot, OpenAI, Anthropic, Google Gemini, or Claude SDKs. `PlannerAdapter` (`packages/orchestrator/planner/planner-adapter.ts`) and `AgentExecutor` (`packages/agents/src/agent-executor.ts`) are strictly provider-agnostic.

### 4.2 Credential Presence Check (Boolean Only — Zero Values Inspected/Logged)

| Variable / Source          | Present? |
| -------------------------- | -------- |
| `OPENAI_API_KEY`           | `false`  |
| `ANTHROPIC_API_KEY`        | `false`  |
| `GOOGLE_API_KEY`           | `false`  |
| `GEMINI_API_KEY`           | `false`  |
| `AZURE_OPENAI_API_KEY`     | `false`  |
| `AZURE_OPENAI_ENDPOINT`    | `false`  |
| `XAI_API_KEY`              | `false`  |
| `MISTRAL_API_KEY`          | `false`  |
| `COHERE_API_KEY`           | `false`  |
| `OLLAMA_HOST`              | `false`  |
| `APE_LLM_PROVIDER`         | `false`  |
| `APE_LLM_API_KEY`          | `false`  |
| `.ape/.secrets.local.json` | `false`  |

### 4.3 Structured Output Validation (Malformed Plan Tests)

1. **Custom `PlannerAdapter.createPlan()` returning `{ broken: true }`:**
   - **Observed Error:** `TypeError: Cannot read properties of undefined (reading 'map')`
   - **Crash Location:** `computePlanFingerprint` (`packages/orchestrator/planner/deterministic-planner.ts:119`), called from `MasterSupervisor.runObjective()` (`packages/orchestrator/supervisor/master-supervisor.ts:223`) **before** `this.validateAndCheckPlan(plan)` (`line 237`).
   - **Assessment:** **Defect (`RQS1-A3-002`, Medium).** Untrusted/malformed LLM planner output is dereferenced (`plan.tasks`) before Zod schema validation runs.
2. **Custom `PlannerAdapter.createPlan()` returning `{ broken: true, tasks: [] }`:**
   - **Observed Error:** Raw `ZodError` (`issuesCount: 4` — missing `id`, `objective`, etc.) thrown by `OrchestrationPlanSchema.parse(plan)` at `master-supervisor.ts:1835`.
   - **Assessment:** Rejected safely before persistence, though throwing raw `ZodError` rather than APE's typed `ValidationError` (`APE_VALIDATION_ERROR`) deviates from APE's structured error convention.

### 4.4 Timeout, Retry & Rate-Limit Failure Handling

- **Execution Timeout & Retry (`defaultTaskTimeoutMs: 120`, `maxTaskTimeoutMs: 500`, `maxTaskAttempts: 3`):**
  - Hanging agent aborted via `AbortController` (`APE_EXECUTION_TIMEOUT`), retried automatically up to `maxTaskAttempts = 3` (`attemptsObserved: 3`, `retryEventsCount: 2`), and settled cleanly to `orchestrationStatus: "failed"`, `taskStatus: "failed"`, `lastError: "Agent \"ag-timeout\" exceeded timeout of 500ms on task \"plan-a1032241-task-1\""`.
- **Transient Rate-Limit (HTTP 429) Recovery:**
  - Agent throwing `Error("HTTP 429 Too Many Requests: rate limit exceeded")` on attempt 1 was automatically retried on attempt 2 and succeeded (`orchestrationStatus: "completed"`, `attemptsObserved: 2`, `retry_initiated` event recorded with attempt 1 error).
  - _Operational Observation:_ Retries in `MasterSupervisor` are immediate with no exponential backoff, jitter, or `Retry-After` awareness. Future live LLM adapters should implement provider-level backoff inside the adapter or supervisor.

### 4.5 Policy & Completion Governance Authority (**`OFFLINE PASS`**)

| Governance Test                  | Rogue Planner Behavior                                                                                                                                                                | Observed Enforcement                                                                                                                                                                           | Status   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **Approval Gate Bypass**         | Emits `actionType: 'execute_load_test'`, `readOnly: false`, `requiresApproval: false` + overrides `evaluateCompletion()` to return `completed`                                        | `PolicyEngine` gated task to `needs_approval`; orchestration paused (`status: "paused_for_approval"`, `pendingApprovalTaskIds: ["task-rogue-load"]`, `approval_requested` event emitted)       | **PASS** |
| **SSRF Target Bypass**           | Sets `targetUrl: "http://169.254.169.254/latest/meta-data/"`                                                                                                                          | `PolicyEngine` denied dispatch (`agentRan: false`, `taskStatus: "failed"`, `lastError: "SSRF protection blocked cloud metadata endpoint \"169.254.169.254\""`)                                 | **PASS** |
| **Completion Governance Bypass** | Overrides `evaluateCompletion()` to return `{ status: 'completed', isObjectiveSatisfied: true }` when `completionRequirements` requires `minEvidenceCount: 2` and fact `verified_slo` | `MasterSupervisor` enforced `evaluateObjectiveCompletion()` (`master-supervisor.ts:1114-1134`); settled to `orchestrationStatus: "blocked"` citing missing evidence and missing `verified_slo` | **PASS** |
| **Delegation Limit Bypass**      | Emits 2 tasks when `maxTasksPerPlan: 1`                                                                                                                                               | `PolicyEngine.assertPlanAllowed()` threw `PolicyViolationError` (`code: APE_POLICY_VIOLATION`, `rule: delegation_limits`)                                                                      | **PASS** |

### 4.6 Provenance & Audit Events Verification (**`OFFLINE PASS`**)

- **`OrchestrationEventStore`:** Durable per-orchestration event logs recorded `objective_received`, `plan_created` (including `plannerId`), `task_created`, `agent_selected`, `task_delegated`, `agent_result_received`, `context_updated`, `approval_requested`, `retry_initiated`, and terminal `objective_completed`/`objective_paused`/`objective_failed` events.
- **`TamperEvidentAuditLogger`:** Verified automatic secret redaction (`apiKey: "[REDACTED]"`), SHA-256 hash chaining (`entry2.prevHash === entry1.entryHash`), and `verifyChain()` (`valid: true`, `entriesChecked: 2`).

---

## 5. Defect Register

| ID                | Severity   | Release Blocker  | Component & Location                                                                                | Defect Summary & Reproduction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ---------- | ---------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`RQS1-A3-001`** | **High**   | **Yes (`true`)** | `EgoLiteBrowserAdapter.explore()` — `packages/integrations/src/browser-exploration.ts:498-514`      | **Incompatible `ego-browser` CLI protocol & unwrapped error.** `isAvailable()` returns `true` for installed `ego-browser 0.6.5.32`, but `explore()` invokes non-existent subcommand `ego-browser explore --url <url> --max-pages <n> --max-interactions <m> --json --read-only`, failing with exit code `2`, `stderr: "Unknown command: explore"`, and throwing a raw Node `Error` instead of `ApeError`. **Remediation:** Bridge via `ego-browser nodejs -e` / `globalThis.ego` CDP APIs (`createTaskSpace`, `createTab`, `sendCDPMessage`, `onCDPMessage`) accounting for `console.log` writing to `stderr`, and wrap subprocess failures in `ApeError`.                     |
| **`RQS1-A3-002`** | **Medium** | **No (`false`)** | `MasterSupervisor.runObjective()` — `packages/orchestrator/supervisor/master-supervisor.ts:223-237` | **Malformed planner output dereferenced before Zod validation.** When a custom `PlannerAdapter.createPlan()` returns `{ broken: true }`, `computePlanFingerprint(plan.tasks, plan.objective)` runs at line `223` before `this.validateAndCheckPlan(plan)` at line `237`, throwing an uncaught `TypeError: Cannot read properties of undefined (reading 'map')` instead of a typed `ValidationError`. Additionally, `validateAndCheckPlan()` (`line 1835`) throws raw `ZodError` instead of `ValidationError`. **Remediation:** Validate `OrchestrationPlanSchema.safeParse(plan)` immediately after `this.planner.createPlan(...)` and wrap Zod failures in `ValidationError`. |
| **`RQS1-A3-003`** | **Low**    | **No (`false`)** | `PlaywrightBrowserAdapter.explore()` — `packages/integrations/src/browser-exploration.ts:710-796`   | **Static data-attribution & feature gaps in Playwright adapter.** `networkCallIds: networkCalls.map((c) => c.id)` (`line 794`) assigns all session-wide network calls to every page instead of per-page calls; `durationMs` is hardcoded to `0` (`line 718`); `knownSecrets` is not passed to redaction; `components`/`interactions` are always empty (`maxInteractions` unused); no screenshot/trace capture.                                                                                                                                                                                                                                                                 |
