# APE P12 — P11 Finding Traceability Matrix (Independent Verification)

**Verification Phase:** P12.5 / P12.6 — Independent Re-Acceptance Verification  
**Verification Date:** 2026-12-18  
**Authoritative Baseline:** `docs/releases/APE_P11_FINDINGS_AND_RISK_REGISTER.md` (23 findings: `0` Critical, `5` High, `11` Medium, `5` Low, `2` Informational)  
**Verifier Role:** Independent audit-only verifier (zero modifications to source, config, tests, lockfiles, or `.ape/`).

> **Severity Consistency Note:** Severities below strictly reflect the authoritative P11 Findings & Risk Register (`APE_P11_FINDINGS_AND_RISK_REGISTER.md`). Following the P12.6 pass, `APE_P12_IMPLEMENTATION_REPORT.md` Table 2 also aligns with the authoritative P11 severities (`P11-F01`–`P11-F05` High; `P11-F06`–`P11-F16` Medium).

---

## Closure Classification Summary

| Classification                                      | Count  | Finding IDs                                                                                                                        |
| --------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| **CLOSED — VERIFIED**                               | 12     | `P11-F01`, `P11-F02`, `P11-F03`, `P11-F04`, `P11-F05`, `P11-F06`, `P11-F08`, `P11-F11`, `P11-F12`, `P11-F13`, `P11-F15`, `P11-F16` |
| **CLOSED — PARTIALLY VERIFIED (k6 Binary BLOCKED)** | 1      | `P11-F07`                                                                                                                          |
| **PARTIALLY CLOSED**                                | 2      | `P11-F10` (Medium — OAuth2 PKCE/OIDC deferred to P13), `P11-F18` (Low — history flag redaction deferred to P13)                    |
| **DEFERRED (P13)**                                  | 7      | `P11-F09`, `P11-F14`, `P11-F17`, `P11-F19`, `P11-F20`, `P11-F21`, `P11-F23`                                                        |
| **BLOCKED (Host Prerequisite)**                     | 1      | `P11-F22`                                                                                                                          |
| **OPEN**                                            | 0      | —                                                                                                                                  |
| **Total**                                           | **23** | `P11-F01`–`P11-F23`                                                                                                                |

---

## Detailed Finding-by-Finding Traceability (`P11-F01`–`P11-F23`)

### `P11-F01` (High — P12 Scope)

1. **Original finding ID:** `P11-F01` — Target domain allowlist & private-IP SSRF bypass in `ApplicationRegistry`, `LiveHttpExplorer`, and `ApiVerificationEngine`.
2. **Root cause:** `ApplicationRegistry.registerApplication()`, `LiveHttpExplorer.explore()`, and `ApiVerificationEngine.verifyEndpoints()` injected the target `baseUrl` hostname into `extraAllowedDomains`, letting untrusted URLs self-authorize past `PolicyEngine.config.allowedDomains` and bypass RFC1918 private-IP SSRF checks; outbound requests lacked DNS-resolution IP validation and per-hop redirect revalidation.
3. **Implemented remediation:** Removed automatic `baseUrl` self-authorization across `ApplicationRegistry`, `LiveHttpExplorer`, `ApiVerificationEngine`, and `BrowserExplorationService`/`EgoLiteBrowserAdapter`. Added `validateTargetUrlWithDns()` (`node:dns/promises` `lookup(..., { all: true })` + injectable resolver) and `PolicyEngine.assertNetworkRequestAllowedAsync()`, unconditional cloud-metadata and IPv4/IPv6 link-local denial, scheme/port checks (`allowedPorts`), obfuscated IPv4 blocking, and `redirect: 'manual'` per-hop revalidation.
4. **Files changed:** `packages/policy/src/security-controls.ts`, `packages/policy/src/policy-engine.ts`, `packages/policy/src/policy-schema.ts`, `packages/integrations/src/application-registry.ts`, `packages/integrations/src/live-http-explorer.ts`, `packages/integrations/src/api-verification.ts`, `packages/integrations/src/browser-exploration.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F01` suite — 3 unit tests).
6. **Verification evidence:** Direct source audit confirmed zero `extraAllowedDomains` self-expansion. `npx vitest run tests/unit/p12-security-and-compilers.test.ts` passed `15/15` (exit `0`). Independent live isolated script confirmed rejection of `https://evil-unapproved.example.com` and `http://192.168.1.10` across registration, `LiveHttpExplorer`, `ApiVerificationEngine`, and `EgoLiteBrowserAdapter`, rejection of DNS rebinding (`10.0.0.5`), and blocking of `302 -> http://169.254.169.254/latest/meta-data/` (`blockedCount: 1`, `metadataVisited: false`), while explicitly authorized `127.0.0.1` succeeded across HTTP discovery, live `ego-browser 0.6.5.32`, and API verification.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F02` (High — P12 Scope)

1. **Original finding ID:** `P11-F02` — Plaintext secret vault (`.ape/.secrets.local.json`) not gitignored & Windows `chmod(0o600)` no-op.
2. **Root cause:** `LocalSecretProvider` wrote raw unencrypted JSON to `.ape/.secrets.local.json` relying on POSIX `chmod(0o600)` (a Windows no-op), and `.gitignore` omitted `.ape/.secrets.local.json`.
3. **Implemented remediation:** Added `.ape/.secrets.local.json`, `.ape/.secrets*.json`, and `.ape/.secrets*` to `.gitignore`. Upgraded `LocalSecretProvider` to encrypted v2 envelope (`schemaVersion: '2.0.0'`, `encrypted: true`, `algorithm: 'aes-256-gcm'`) using Windows DPAPI (`CurrentUser` scope, stdin-only PowerShell bridge, never argv) key wrapping (`.ape/.secrets.key.dpapi`) on `win32` or `APE_VAULT_KEY`/`encryptionKey` with scrypt KDF. Enforced fail-closed behavior (`secret_vault_encryption_unavailable`) when no encryption backend/key is available, preserved legacy plaintext vaults without silent overwrite, added explicit `migrateLegacyPlaintextVault({ approvedBy })`, added `ape security verify --json`, and in P12.6 updated `packages/integrations/src/enterprise-hardening.ts` (`isSecretVaultFileName()`) to exclude all `.secrets*` files (including `.secrets.key.dpapi`) from both `createWorkspaceBackup()` and `restoreWorkspaceBackup()`.
4. **Files changed:** `.gitignore`, `packages/policy/src/security-controls.ts`, `packages/policy/src/index.ts`, `packages/integrations/src/enterprise-hardening.ts`, `apps/cli/src/cli-runner.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F02` suite — 5 tests including `.secrets.key.dpapi` backup/restore exclusion); `tests/unit/p12-6-timeout-policy-and-backup.test.ts`; `tests/integration/p9-enterprise-hardening.test.ts`.
6. **Verification evidence:** `git check-ignore -v .ape/.secrets.local.json` exited `0` (`.gitignore:17:.ape/.secrets*`). Independent live isolated test confirmed `LocalSecretProvider.setSecret()` writes encrypted v2 envelope (`backend: "windows-dpapi"`, `algorithm: "aes-256-gcm"`, `zeroPlaintextOnDisk: true`), `rotateSecret()` and `deleteSecret()` work cleanly, `backend: 'aes-256-gcm'` without key fails closed (`failClosedNoKey: true`), `ape security verify --json` exited `0` (`verified: true`), `.secrets.key.dpapi` backup/restore exclusion passed in `p12-security-and-compilers.test.ts` (`16/16`) and `p12-6-timeout-policy-and-backup.test.ts` (`6/6`), and existing repo `.ape/.secrets.local.json` remained untouched (`159` bytes).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F03` (High — P12 Scope)

1. **Original finding ID:** `P11-F03` — Dual agent registry & broken `ape orchestrate resume` handoff silently falls back to deterministic stubs.
2. **Root cause:** `apps/cli/src/cli-runner.ts` maintained an independent `createDefaultRegistry()` / `createCliSupervisor()` containing only deterministic test agents, so `ape orchestrate resume` silently executed deterministic stubs rather than live runtime agents.
3. **Implemented remediation:** Removed `createDefaultRegistry()` and `createCliSupervisor()` from `apps/cli/src/cli-runner.ts`; routed `ape orchestrate`, `ape orchestrate resume`, `ape agent list/inspect/capabilities`, `ape exec`, and `ape interactive` through `createApeRuntime()`. Defaulted `includeDeterministicTestAgents: false` (explicit `--test-mode` / `--deterministic-agents` required for test stubs). Hardened `AgentRegistry.selectBestAgent()` and `getCapabilityAvailabilityStatus()` to exclude `deterministicTestAgent: true` for `live-runtime` tasks and fail closed (`undefined` / `'none_capable'`).
4. **Files changed:** `apps/cli/src/cli-runner.ts`, `packages/runtime/src/runtime-bootstrap.ts`, `packages/agents/src/agent-registry.ts`, `apps/cli/src/commands/p10-commands.ts`, `tests/integration/p1-cli.test.ts`.
5. **Regression tests:** `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F03` tests — 2 tests).
6. **Verification evidence:** Direct grep of `apps/cli/src/cli-runner.ts` confirmed zero occurrences of `createDefaultRegistry` or `createCliSupervisor`. Isolated CLI `ape agent list --json` exited `0` returning `10` agents, 100% `live-*` (`allLive: true`, `anyDeterministic: false`). `tests/integration/p12-runtime-auth-and-cli.test.ts` passed `5/5` confirming fail-closed selection and `live-*` execution across both `ape orchestrate resume` and `ape exec "/resume ..."`.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F04` (High — P12 Scope — **Closed in P12.6**)

1. **Original finding ID:** `P11-F04` — `/ape` defaults to synthetic `DeterministicLoadExecutionAdapter` and cannot forward `--execution-mode local` from CLI.
2. **Root cause:** `createApeRuntime()` defaulted `defaultExecutionMode` to `'deterministic'`, CLI entrypoints (`ape exec`, `ape interactive`) did not accept `--execution-mode` or `--engine`, and `handleAutonomousApe()` did not forward execution mode into task blueprints or checkpoints. Additionally, P12.5 independent E2E verification discovered that `DeterministicPlannerAdapter` hardcoded `timeoutMs: 30000` on `load-execution` tasks and `workload-profiles.ts` did not scale ramp-up/down for short `--duration` runs, causing `/ape --execution-mode local --engine jmeter` to time out at `task-8` after 3×30s retries.
3. **Implemented remediation:** Added `--execution-mode <local|local_k6|local_jmeter|deterministic>` and `--engine <k6|jmeter>` to `/ape`, `ape exec`, and `ape interactive`, changed operational default to `'local'`, persisted `executionMode`/`engine` in blueprints and checkpoints, and added `engineVersion` recording. In P12.6, introduced unified workload-aware timeout budgeting (`packages/policy/src/timeout-policy.ts`) with finite policy ceilings, propagated blueprint/capability `defaultTimeoutMs` (`180_000ms` default for `load-execution`, or workload-computed budget including engine startup/collection overhead) through `DeterministicPlannerAdapter` and `MasterSupervisor`, scaled short `--duration` ramp-up/down proportionally in `live-agent-bindings.ts`, and added full live `/ape --execution-mode local --engine jmeter` E2E coverage.
4. **Files changed:** `packages/policy/src/timeout-policy.ts`, `packages/policy/src/policy-engine.ts`, `packages/orchestrator/planner/planner-adapter.ts`, `packages/orchestrator/planner/deterministic-planner.ts`, `packages/orchestrator/supervisor/master-supervisor.ts`, `packages/runtime/src/runtime-bootstrap.ts`, `packages/runtime/src/command-registry.ts`, `packages/runtime/src/orchestrator-facade.ts`, `packages/runtime/src/live-agent-bindings.ts`, `apps/cli/src/commands/p10-commands.ts`, `apps/cli/src/interactive-shell.ts`.
5. **Regression tests:** `tests/integration/p12-local-jmeter-execution.test.ts` (2 tests including full `/ape --execution-mode local --engine jmeter -> pause -> /resume -> real Apache JMeter -> analysis -> report` E2E); `tests/unit/p12-6-timeout-policy-and-backup.test.ts` (6 tests); `tests/integration/p12-runtime-auth-and-cli.test.ts`.
6. **Verification evidence:** Independently executed isolated `%TEMP%` live E2E script (`/app add` -> `/ape --execution-mode local --engine jmeter --duration 3s --vus 2 --max-vus 5` -> `/resume --approve --approved-by p12-verifier`) against an ephemeral `127.0.0.1` server: exited `0` in `17.27s` (`addStatus: "completed"`, `pauseStatus: "needs_approval"`, `resumeStatus: "completed"`, `hits: 16`, `task8Status: "completed"`, `task8TimeoutMs: 50000`, `cwdJmeterLogExists: false`, `executionCategory: "real_local_engine"`, `isDeterministicTestAdapter: false`, `engineVersion: "Apache JMeter 5.6.3"`, **3/3** `artifactChecksums` SHA-256 matched disk, `0` secret leaks across `97` scanned files). `tests/integration/p12-local-jmeter-execution.test.ts` (`2/2`) passed on all 3 consecutive full `pnpm run test` runs, and `tests/unit/p12-6-timeout-policy-and-backup.test.ts` passed `6/6` (exit `0`).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F05` (High — P12 Scope)

1. **Original finding ID:** `P11-F05` — Authenticated discovery and API verification not wired in `live-discovery-agent` and `live-api-verification-agent`.
2. **Root cause:** `live-discovery-agent` and `live-api-verification-agent` invoked `ApplicationDiscoveryService` and `ApiVerificationEngine` without loading `AuthenticationProfile` or wiring `TokenLifecycleManager` (`resolveAuthHeaders` / `onAuthUnauthorized`).
3. **Implemented remediation:** Implemented `buildLiveAuthCallbacks()` in `packages/runtime/src/live-agent-bindings.ts` loading app-scoped sanitized `AuthenticationProfile` + `LocalSecretProvider` + `TokenLifecycleManager`, injecting `resolveAuthHeaders` and bounded 401 refresh (`onAuthUnauthorized`) into both `live-discovery-agent` and `live-api-verification-agent`, registering resolved secrets in `eventStream.addKnownSecret()`, and failing closed when configured credentials are invalid. Hardened `TokenLifecycleManager` with static `--token` ref resolution, `AbortController` timeouts, and `redirect: 'manual'`.
4. **Files changed:** `packages/runtime/src/live-agent-bindings.ts`, `packages/integrations/src/token-lifecycle-manager.ts`, `packages/integrations/src/discovery-service.ts`, `packages/integrations/src/live-http-explorer.ts`, `packages/integrations/src/api-verification.ts`.
5. **Regression tests:** `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F05` test — valid Bearer auth + 401 refresh + fail-closed invalid creds).
6. **Verification evidence:** `npx vitest run tests/integration/p12-runtime-auth-and-cli.test.ts` passed `5/5`. Independent isolated live test against a `127.0.0.1` server protecting `/api/private` confirmed `/explore` (`discoveryStatus: "completed"`, `hitsAfterDiscovery: 2`) and `/api-agent` (`apiVerifyStatus: "completed"`, `hitsAfterApi: 4`) authenticated cleanly, and rotating the vaulted password to an invalid value failed closed (`badCredsStatus: "failed"`, `failClosedOnInvalidCreds: true`).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F06` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F06` — `ExecutionOrchestrator.listRuns()` ascending sort causes analysis & reporting agents to select the oldest run.
2. **Root cause:** `packages/integrations/src/execution-engine.ts` sorted runs ascending (`a.createdAt.localeCompare(b.createdAt)`), causing `live-performance-analysis-agent` and `live-report-generation-agent` (`runs[0]`) to analyze and report the oldest stale run.
3. **Implemented remediation:** Updated `ExecutionOrchestrator.listRuns()` (`execution-engine.ts:1365`) to sort newest-first (`b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId)`) and verified explicit `--run-id`/`--run` override handling in `live-agent-bindings.ts:2671-2674`.
4. **Files changed:** `packages/integrations/src/execution-engine.ts`, `packages/runtime/src/live-agent-bindings.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F06` test).
6. **Verification evidence:** Direct source verification of `execution-engine.ts:1365` and `live-agent-bindings.ts:2670-2674`; `tests/unit/p12-security-and-compilers.test.ts` passed `15/15` confirming `[run-newest, run-mid, run-old]` ordering.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F07` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F07` — k6 script compiler defects: broken Basic auth header & `APE_BASE_URL` vs `BASE_URL` env mismatch.
2. **Root cause:** `compileK6Script` did not emit `Authorization: Basic` in `buildVuAuthHeaders`, diverged on `APE_BASE_URL` vs `BASE_URL` between compiler and `live-load-execution-agent`, and could emit dotted `local_vault_ref` identifiers into `__ENV.<rawRef>`.
3. **Implemented remediation:** Updated `compileK6Script` (`script-generation.ts:373, 605, 611`) to import `encoding from 'k6/encoding'`, emit `Authorization: Basic ${encoding.b64encode(authState.basicCreds)}`, standardize `__ENV.APE_BASE_URL || __ENV.BASE_URL || __ENV.APE_TARGET_URL`, and sanitize secret env names via `findEnvKeyForSecret()`. Updated `live-load-execution-agent` (`live-agent-bindings.ts:2200`) to inject `APE_BASE_URL`.
4. **Files changed:** `packages/integrations/src/script-generation.ts`, `packages/runtime/src/live-agent-bindings.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F07` test).
6. **Verification evidence:** Direct source inspection and `npx vitest run tests/unit/p12-security-and-compilers.test.ts` (`15/15` passed) confirmed valid `k6/encoding` Basic auth, `APE_BASE_URL` alignment, and zero hardcoded secrets. Live `local_k6` process execution is **BLOCKED** because `Get-Command k6` returned `ABSENT` on this host (`P11-F22`).
7. **Closure classification:** **`CLOSED — PARTIALLY VERIFIED (k6 Binary BLOCKED)`**

---

### `P11-F08` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F08` — JMeter script compiler & adapter gaps: flattened stages, missing arrival-rate/stop conditions, broken cross-thread auth & CWD `jmeter.log` pollution.
2. **Root cause:** `LocalJMeterExecutionAdapter` invoked `jmeter` without `-j <logPath>` (writing `jmeter.log` into CWD), and `compileJMeterScript` flattened multi-stage workloads into a single `<ThreadGroup>`, omitted `<ConstantThroughputTimer>` and stop conditions, stored `shared_setup_token` in thread-local `vars`, emitted bogus POST login samplers for `api_key`/`basic` auth, and did not replay samplers after 401 refresh.
3. **Implemented remediation:** Added `-j ${join(ctx.runArtifactsDir, 'jmeter.log')}` in `LocalJMeterExecutionAdapter.execute()` and `-j ${join(runArtifactsDir, 'jmeter-version.log')}` in `probeLocalEngineVersion()`. Upgraded `compileJMeterScript` with multi-stage `<ThreadGroup>` scheduling, `<ConstantThroughputTimer>` for `arrival_rate`, Groovy `<JSR223Assertion>` stop-condition enforcement, `props.put` / `${__P(ape_shared_token,)}` for `shared_setup_token`, `<HeaderManager>` env injection for `api_key`/`basic` (no bogus POST login sampler), and conditional `Replay After Auth Refresh` `<IfController>` for bounded 401 retry.
4. **Files changed:** `packages/integrations/src/execution-engine.ts`, `packages/integrations/src/script-generation.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F08` tests — 2 tests); `tests/integration/p12-local-jmeter-execution.test.ts` (1 live Apache JMeter 5.6.3 execution test).
6. **Verification evidence:** Direct source audit confirmed all XML/adapter fixes. `npx vitest run tests/integration/p12-local-jmeter-execution.test.ts` passed `1/1` (`13.13s`), independent isolated live Apache JMeter 5.6.3 execution passed (`runStatus: "completed"`, `engineVersion: "Apache JMeter 5.6.3"`, `totalRequests: 13`, `cwdJmeterLogExists: false`), and repository root `jmeter.log` remained byte-for-byte unchanged (`1,720` bytes, `2026-12-18T10:52:29.8149409Z`).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F09` (Medium — Deferred to P13)

1. **Original finding ID:** `P11-F09` — `EgoLiteBrowserAdapter` lacks pre-request network interception & SSRF parity, and `/explore` does not expose browser engines.
2. **Root cause:** `EgoLiteBrowserAdapter` filters subresource/XHR calls post-hoc rather than intercepting pre-flight via CDP `Fetch.enable`, and `/explore` does not expose `--engine <http|ego-lite|playwright>`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13. _(Entry-URL `assertNetworkRequestAllowedAsync()` SSRF parity was added under `P11-F01`, but CDP pre-request subresource interception and `/explore --engine` selection remain unimplemented.)_
4. **Files changed:** Entry-URL guard only in `packages/integrations/src/browser-exploration.ts` (via `P11-F01`).
5. **Regression tests:** None for CDP `Fetch.enable` or `/explore --engine` (deferred to P13).
6. **Verification evidence:** Direct source inspection of `packages/integrations/src/browser-exploration.ts` and `packages/runtime/src/command-registry.ts` confirmed CDP pre-request interception and `/explore --engine` remain unimplemented.
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F10` (Medium — Partially Addressed via P12.2 / Remainder Deferred to P13)

1. **Original finding ID:** `P11-F10` — `TokenLifecycleManager` lacks real OAuth2 PKCE/OIDC flows, static `--token` resolution, request timeouts & manual redirect guards.
2. **Root cause:** `TokenLifecycleManager` did not resolve static pre-provisioned `token` vault refs, omitted `AbortController` timeouts and `redirect: 'manual'` on auth fetches, and posted JSON password payloads for `oauth2_authorization_code_pkce`/`oidc`.
3. **Implemented remediation:** Partially addressed during `P11-F05` work: added static `--token` vault ref resolution (`token-lifecycle-manager.ts:515-526`), `AbortController` timeouts (`:195`), and `redirect: 'manual'` (`:210`) on all auth fetches. Real OIDC discovery (`.well-known/openid-configuration`) and OAuth2 PKCE flows remain deferred to P13.
4. **Files changed:** `packages/integrations/src/token-lifecycle-manager.ts`.
5. **Regression tests:** Covered indirectly by `tests/integration/p12-runtime-auth-and-cli.test.ts` and `tests/integration/p10-auth-intelligence-e2e.test.ts`; no dedicated OIDC/PKCE test yet.
6. **Verification evidence:** Direct inspection of `packages/integrations/src/token-lifecycle-manager.ts:195-215, 515-575` verified timeouts, manual redirects, and static token resolution are in place, while OIDC/PKCE remains deferred.
7. **Closure classification:** **`PARTIALLY CLOSED`** _(Remaining OIDC/PKCE real provider support deferred to P13.)_

---

### `P11-F11` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F11` — Missing response byte-size caps & production-environment guard in `LiveHttpExplorer`/`ApiVerificationEngine`, plus Category 5 false-pass.
2. **Root cause:** Unbounded `await response.text()` could exhaust Node.js memory; `PolicyEngine.assertApiVerificationAllowed()` lacked an `environment` guard for production; Category 5 (`required_parameters`) reported `passed` even when `rejectedMissing === false`.
3. **Implemented remediation:** Added streaming `readBoundedResponseText(response, maxBytes)` (`packages/integrations/src/http-safety.ts`, default `2 MiB` via `maxResponseBytes` in policy) and wired it into `LiveHttpExplorer` and `ApiVerificationEngine`. Extended `PolicyEngine.assertApiVerificationAllowed()` (`policy-engine.ts:642-704`) to enforce `environment === 'production'` denial by default and deny mutating/destructive/sensitive production verification without explicit policy + operator approval. Updated Category 5 (`api-verification.ts:916`) to require `httpStatusPassed && rejectedMissing ? 'passed' : 'failed'`.
4. **Files changed:** `packages/integrations/src/http-safety.ts` (new), `packages/integrations/src/live-http-explorer.ts`, `packages/integrations/src/api-verification.ts`, `packages/policy/src/policy-engine.ts`, `packages/policy/src/policy-schema.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F11` suite — 3 tests).
6. **Verification evidence:** Direct inspection of `http-safety.ts`, `policy-engine.ts:642-704`, and `api-verification.ts:910-922`; `npx vitest run tests/unit/p12-security-and-compilers.test.ts` passed `15/15`.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F12` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F12` — `/resume` unregistered in `AgentCommandRegistry` (fails in `ape exec` & bypasses audit ledger) and Cursor `--format json` flag mismatch.
2. **Root cause:** `/resume` only existed as an ad-hoc `if` branch in `apps/cli/src/interactive-shell.ts`, bypassing `AgentCommandRegistry`, `CommandRouter`, `ApprovalInteractionHandler`, and `SessionManager`, and `.cursor/commands/ape.md` documented `--format json` instead of `--json`.
3. **Implemented remediation:** Registered `/resume` as a first-class built-in command in `AgentCommandRegistry` (bringing total built-in commands from 19 to 20), implemented `MasterOrchestratorFacade.handleResume()` routing through `CommandRouter` -> `ApprovalInteractionHandler` + `TamperEvidentAuditLogger` + `SessionManager`, removed the ad-hoc branch from `interactive-shell.ts`, and updated `.cursor/commands/ape.md` (`--json`) and `.cursor/agents/ape-performance-engineer.md`.
4. **Files changed:** `packages/runtime/src/command-registry.ts`, `packages/runtime/src/orchestrator-facade.ts`, `apps/cli/src/interactive-shell.ts`, `.cursor/commands/ape.md`, `.cursor/agents/ape-performance-engineer.md`, `tests/unit/p10-2c-runtime-router-commands.test.ts`.
5. **Regression tests:** `tests/integration/p12-runtime-auth-and-cli.test.ts` (`ape exec "/resume ..." --json`), `tests/unit/p10-2c-runtime-router-commands.test.ts` (20 built-in commands).
6. **Verification evidence:** Direct source audit of `command-registry.ts:809`, `orchestrator-facade.ts:335, 1207`, `interactive-shell.ts`, and `.cursor/commands/ape.md:11`. Verified live via `ape exec "/resume --orchestration-id <id> --approve --approved-by p12-verifier" --json` and `tests/integration/p12-runtime-auth-and-cli.test.ts` (`5/5` passed).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F13` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F13` — `TamperEvidentAuditLogger` never invoked by runtime paths and lacks file locking on `record()`.
2. **Root cause:** Zero production code paths called `TamperEvidentAuditLogger.record()`, and `record()` did not acquire `withFileLock` or write atomically, risking hash-chain corruption under concurrency.
3. **Implemented remediation:** Wrapped `TamperEvidentAuditLogger.record()` (`enterprise-hardening.ts:56-103`) in `withFileLock` + `atomicWriteFile` with automatic `redactUnknownValue` scrubbing. Wired `.record()` into `ApplicationRegistry`, `LocalSecretProvider` (`onAuditEvent` metadata-only hook in `runtime-bootstrap.ts:98-114`), `MasterOrchestratorFacade` (approvals and resume), and `ExecutionOrchestrator` (run start/complete/fail/cancel).
4. **Files changed:** `packages/integrations/src/enterprise-hardening.ts`, `packages/integrations/src/application-registry.ts`, `packages/integrations/src/execution-engine.ts`, `packages/policy/src/security-controls.ts`, `packages/runtime/src/runtime-bootstrap.ts`, `packages/runtime/src/orchestrator-facade.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F13` test — 20 concurrent `record()` calls); `tests/integration/p12-runtime-auth-and-cli.test.ts` (`ape security verify --json`).
6. **Verification evidence:** `tests/unit/p12-security-and-compilers.test.ts` passed `15/15` (`entriesChecked: 20, valid: true`). Independent live CLI runs recorded `20`–`22` hash-chained runtime audit entries passing both `TamperEvidentAuditLogger.verifyChain()` (`valid: true`) and `ape security verify --json` (exit `0`, `verified: true`) with zero secret leakage.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F14` (Medium — Deferred to P13)

1. **Original finding ID:** `P11-F14` — No live HTTP transports for BlazeMeter/Datadog or live LLM `PlannerAdapter`; APM telemetry unwired in analysis.
2. **Root cause:** `BlazeMeterCloudAdapter` and `DatadogMonitoringAdapter` require caller-injected transports (fail closed with `INTEGRATION_UNAVAILABLE`), `live-performance-analysis-agent` does not attach APM `resourceSummary`, and `runtime-bootstrap.ts` wires `DeterministicPlannerAdapter`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13 (External Cloud, Telemetry & Autonomous LLM Integration).
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** Confirmed in `packages/runtime/src/runtime-bootstrap.ts:181` (`new DeterministicPlannerAdapter()`).
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F15` (Medium — P12 Scope — **Closed in P12.6**)

1. **Original finding ID:** `P11-F15` — Parallel `pnpm run test` fails intermittently (`p1-cli.test.ts` 15s timeout) and piped `ape interactive` hangs past 90s.
2. **Root cause:** `tests/integration/p1-cli.test.ts` timed out at `15000ms` under Windows parallel CPU contention and left `ENOTEMPTY` cleanup errors; `apps/cli/src/interactive-shell.ts` did not serialize async line callbacks across piped stdin EOF. Additionally, P12.5 independent 3× parallel test runs exposed a genuine race in `MasterSupervisor.drivePlanExecution` where a downstream task could launch as soon as an upstream task transitioned to `completed` in `TaskStateManager` before `Promise.race` harvested the in-flight promise and completed `sharedContextService.enrichFromTaskResult()`, causing `sawBothFacts === false` in `p1-dynamic-orchestrator.test.ts` alongside tight 80ms overlap timers.
3. **Implemented remediation:** Raised `vitest.config.ts` timeouts to `30000ms`, updated `p1-cli.test.ts` with `--test-mode`, `60_000ms` timeout, and `removeDirWithRetry`, and implemented `QueuedLineReader` + `SIGINT` cleanup in `apps/cli/src/interactive-shell.ts`. In P12.6, fixed the `MasterSupervisor.drivePlanExecution` in-flight dependency harvest race (`!t.dependencies.some((dep) => inFlight.has(dep.taskId))` at `master-supervisor.ts:902`) so downstream tasks cannot dispatch until every upstream dependency has been harvested and enriched into shared context, and widened the parallel wave timer in `p1-dynamic-orchestrator.test.ts` to `250ms`.
4. **Files changed:** `vitest.config.ts`, `packages/orchestrator/supervisor/master-supervisor.ts`, `tests/integration/p1-cli.test.ts`, `tests/integration/p1-dynamic-orchestrator.test.ts`, `apps/cli/src/interactive-shell.ts`.
5. **Regression tests:** `tests/integration/p1-dynamic-orchestrator.test.ts` (`7/7`), `tests/integration/p1-cli.test.ts`, `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F15` piped EOF test); 3 consecutive full runs of `pnpm run test`.
6. **Verification evidence:** Piped `ape interactive` EOF exited `0` in `0.62s`–`0.85s`. **3/3 consecutive full parallel `pnpm run test` runs exited `0`**: Run 1: `32/32` files, `189/189` tests (`109.15s` Vitest / `111.15s` wall); Run 2: `32/32` files, `189/189` tests (`114.91s` Vitest / `118.19s` wall); Run 3: `32/32` files, `189/189` tests (`127.62s` Vitest / `132.06s` wall).
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F16` (Medium — P12 Scope)

1. **Original finding ID:** `P11-F16` — Consolidated report missing engine version, host metadata, result artifact checksums, regression report wiring & true script validation status.
2. **Root cause:** `live-report-generation-agent` hardcoded `scriptValidationPassed: true` without reading `.validation.json`, omitted `regressionReport`, and `ConsolidatedPerformanceReport` lacked `engineVersion`, `hostEnvironment`, and `artifactChecksums`.
3. **Implemented remediation:** Added `engineVersion` to `ExecutionRunRecordSchema` and `hostEnvironment`, `artifactChecksums`, `regressionSummary`, and truthful `validationStatus` (`passed` | `failed` | `unknown`) + `executionCategory` (`real_local_engine` | `synthetic_deterministic`) to `ConsolidatedPerformanceReportSchema` and `ConsolidatedReportBuilder`. Updated `live-report-generation-agent` to read `${absScriptPath}.validation.json` via `readActualScriptValidationPassed()` (never hardcoding `true`) and load saved baseline `RegressionComparisonReport` records.
4. **Files changed:** `packages/shared/src/execution-contracts.ts`, `packages/shared/src/runtime-contracts.ts`, `packages/integrations/src/consolidated-reporting.ts`, `packages/runtime/src/live-agent-bindings.ts`.
5. **Regression tests:** `tests/unit/p12-security-and-compilers.test.ts` (`P11-F16` test), `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F16` `.validation.json` mutation test), `tests/integration/p12-local-jmeter-execution.test.ts` (live SHA-256 recomputation).
6. **Verification evidence:** Direct source audit (`live-agent-bindings.ts:395-417, 2666-2706`; `consolidated-reporting.ts:314-390, 500-544`). Independent live local JMeter 5.6.3 run + `ConsolidatedReportBuilder` produced `3` `artifactChecksums` entries (`script`, `raw_results`, `result_summary`) where independently recomputed SHA-256 hashes matched **3/3 (100%)**, with full `hostEnvironment` (`win32`, `10.0.26200`, `x64`, `v25.2.1`, `12` CPUs, `32400` MB) and `engineVersion: "Apache JMeter 5.6.3"`.
7. **Closure classification:** **`CLOSED — VERIFIED`**

---

### `P11-F17` (Low — Deferred to P13)

1. **Original finding ID:** `P11-F17` — Fixed 10-task blueprint in `handleAutonomousApe` (`skipRecommendations: true`) conflicts with dynamic replanning invariant.
2. **Root cause:** `orchestrator-facade.ts` constructs a static 10-task blueprint array with `skipRecommendations: true` on `explore`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13.
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** Confirmed `skipRecommendations: true` still present at `packages/runtime/src/orchestrator-facade.ts:1411`.
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F18` (Low — Partially Addressed / Remainder Deferred to P13)

1. **Original finding ID:** `P11-F18` — Incomplete command history & runtime event redaction (`--cookie`, `--refresh-token`, vault secrets not registered in `eventStream`).
2. **Root cause:** `redactCommandInputForHistory()` did not mask `--cookie`/`--refresh-token` or receive `knownSecrets`, and `live-load-execution-agent` did not register resolved vault secrets with `eventStream.addKnownSecret()`.
3. **Implemented remediation:** Resolved live auth secrets are now registered via `deps.eventStream.addKnownSecret()` in `packages/runtime/src/live-agent-bindings.ts`; extending `redactCommandInputForHistory()` for `--cookie`/`--refresh-token`/`knownSecrets` remains deferred to P13.
4. **Files changed:** `packages/runtime/src/live-agent-bindings.ts`.
5. **Regression tests:** Deferred to P13 for history flag redaction.
6. **Verification evidence:** Direct inspection of `packages/runtime/src/orchestrator-facade.ts:77, 199` confirmed `redactCommandInputForHistory(rawInput)` was not expanded in P12.
7. **Closure classification:** **`PARTIALLY CLOSED`** _(Remaining history flag redaction deferred to P13.)_

---

### `P11-F19` (Low — Deferred to P13)

1. **Original finding ID:** `P11-F19` — OpenAPI discovery supports JSON only (no YAML) and `LiveHttpExplorer` labels traces `engine: 'deterministic-local'`.
2. **Root cause:** `discovery-service.ts:238` uses `JSON.parse` only, and `live-http-explorer.ts:1152` sets `engine: 'deterministic-local'`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13.
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** Direct grep confirmed `JSON.parse` at `discovery-service.ts:238` and `engine: 'deterministic-local'` at `live-http-explorer.ts:1152`.
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F20` (Low — Deferred to P13)

1. **Original finding ID:** `P11-F20` — Legacy CLI subcommands bypass `createApeRuntime()` and `NaturalLanguageIntentParser` does not parse bare `<appId>` or auto-select sole app.
2. **Root cause:** Legacy `p2`–`p7` CLI commands invoke `@ape/integrations` directly, and NL intent parsing requires explicit `--app`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13.
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** Confirmed legacy `p2`–`p7` command modules were untouched in P12.
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F21` (Low — Deferred to P13)

1. **Original finding ID:** `P11-F21` — Stray untracked file `console.log('ABSENT` in repo root and `packages/orchestrator/` lacks `src/` subdir.
2. **Root cause:** Pre-existing stray root artifact and historical orchestrator directory structure.
3. **Implemented remediation:** Not in P12 scope — preserved untouched per P12 preservation rules; deferred to P13 hygiene cleanup.
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** `Test-Path "console.log('ABSENT"` confirmed `True` (preserved unmodified).
7. **Closure classification:** **`DEFERRED (P13)`**

---

### `P11-F22` (Informational — Host Prerequisite)

1. **Original finding ID:** `P11-F22` — Local host lacks `k6` binary and `playwright` npm package.
2. **Root cause:** Host workstation environment prerequisite (`k6` not on `PATH`; `playwright` not in `node_modules`).
3. **Implemented remediation:** Host prerequisite (installing tools/packages was prohibited in P12/P12.5).
4. **Files changed:** None.
5. **Regression tests:** N/A (host prerequisite).
6. **Verification evidence:** `Get-Command k6` returned `ABSENT`; `Get-Command jmeter` returned `C:\Users\SandeepDwivedi(techc\AppData\Local\Programs\JMeter\bin\jmeter.bat` (Apache JMeter 5.6.3).
7. **Closure classification:** **`BLOCKED (Host Prerequisite)`**

---

### `P11-F23` (Informational — Deferred to P13)

1. **Original finding ID:** `P11-F23` — Minor documentation discrepancy on report storage path (`.ape/memory/` vs `artifacts/<appId>/reports/`).
2. **Root cause:** Command help metadata in `packages/runtime/src/command-registry.ts` listed `.ape/memory/` without explicitly noting `artifacts/<appId>/reports/`.
3. **Implemented remediation:** Not in P12 scope — deferred to P13.
4. **Files changed:** None.
5. **Regression tests:** Deferred to P13.
6. **Verification evidence:** Verified `packages/runtime/src/command-registry.ts` was only modified for `/resume` and `--execution-mode`/`--engine` flags.
7. **Closure classification:** **`DEFERRED (P13)`**
