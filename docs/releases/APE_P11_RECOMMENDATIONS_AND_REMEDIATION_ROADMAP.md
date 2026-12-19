# APE P11 — Recommendations & Remediation Roadmap

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Current Decision:** **HOLD** (pending closure of High-severity security & runtime blockers in P12)

---

## 1. Remediation Sequencing Strategy

Remediation should be executed in **three disciplined waves** so that security and target-authorization blockers are eliminated before live load execution and external integrations are unlocked:

1. **Wave 1 — P12 Security & Runtime Blocker Closure (Mandatory to Lift HOLD):** Resolve all 5 High findings (`P11-F01` through `P11-F05`) plus the highest-impact operational reliability bugs (`P11-F06`, `P11-F12`, `P11-F15`).
2. **Wave 2 — P12.2 Engine Parity, Auth Completeness & Auditability:** Resolve remaining Medium findings (`P11-F07`, `P11-F08`, `P11-F09`, `P11-F10`, `P11-F11`, `P11-F13`, `P11-F16`) to bring local live k6, JMeter, ego(lite), Playwright, auth, and reporting to production parity.
3. **Wave 3 — P13 Real-World External Integrations & Autonomy:** Implement real HTTP transports for BlazeMeter and Datadog, add a provider-neutral LLM `PlannerAdapter`, address Low/Informational polish items (`P11-F17`–`P11-F23`), and execute an authorized staging validation campaign.

---

## 2. Detailed Remediation Roadmap

### Wave 1 — Mandatory Release Blockers (P12.1 — Required to Move from HOLD to CONDITIONALLY APPROVED / APPROVED)

| Priority | Finding ID(s) | Work Item | Exit / Acceptance Criteria |
|---|---|---|---|
| **P0** | `P11-F01` | **Enforce Strict Domain Allowlist & RFC1918 SSRF Controls** | Remove automatic `baseHost` → `extraAllowedDomains` injection in `ApplicationRegistry`, `LiveHttpExplorer`, and `ApiVerificationEngine`. Enforce `PolicyEngine.config.allowedDomains` strictly at registration and runtime. Prohibit app-level `extraAllowedDomains` from weakening private-IP SSRF rules. Negative security tests pass. |
| **P0** | `P11-F02` | **Harden Secret Vault & Git Hygiene** | Add `.ape/.secrets.local.json` and `.ape/.secrets*` to `.gitignore`. Encrypt local secret vault at rest (AES-256-GCM / OS keychain integration) and add `ape security verify` check failing if vault is unignored or plaintext. |
| **P0** | `P11-F03`, `P11-F12` | **Unify CLI Runtime & First-Class `/resume` Command** | Eliminate `createCliSupervisor()` / `createDefaultRegistry()` split in `apps/cli/src/cli-runner.ts` by routing `ape orchestrate`, `ape orchestrate resume`, and `ape agent list` through `createApeRuntime()`. Register `/resume` in `AgentCommandRegistry` + `CommandRouter` + `ApprovalInteractionHandler` audit ledger. Fix `--format json` → `--json` in `.cursor/commands/ape.md`. |
| **P0** | `P11-F04` | **Enable Local Live Execution in `/ape` & CLI** | Add `--execution-mode <local|local_k6|local_jmeter|deterministic>` to `ape interactive`, `ape exec`, and `/ape`, forwarding it into `handleAutonomousApe`'s `execute` blueprint. Fail closed if `local` is requested without an installed engine binary. |
| **P0** | `P11-F05` | **Wire Authenticated Discovery & API Verification in Live Agents** | Inject sanitized `AuthenticationProfile` + `TokenLifecycleManager` (`resolveAuthHeaders`) into `live-discovery-agent` and `live-api-verification-agent`. Verify E2E against protected synthetic endpoints. |
| **P1** | `P11-F06` | **Fix Latest-Run Selection in Analysis & Reporting** | Sort `ExecutionOrchestrator.listRuns()` newest-first (or explicitly pass `latestRunId` from active orchestration) so `/performance-agent`, `/rca-agent`, and `/report` analyze the latest run rather than the oldest. |
| **P1** | `P11-F15` | **Stabilize Full Parallel Test Suite & Piped `ape interactive`** | Eliminate 15s timeout flakiness in `tests/integration/p1-cli.test.ts` (plus Windows `rm` retry on `EBUSY`/`ENOTEMPTY`) and serialize async line execution on EOF in `apps/cli/src/interactive-shell.ts`. Achieve 3 consecutive green `pnpm run test` runs. |

### Wave 2 — Engine Fidelity, Safety Depth & Auditability (P12.2)

| Priority | Finding ID(s) | Work Item | Exit / Acceptance Criteria |
|---|---|---|---|
| **P1** | `P11-F07` | **Fix k6 Script Compiler Defects** | Implement `Authorization: Basic` in `buildVuAuthHeaders` and align `APE_BASE_URL` / `BASE_URL` env variable naming between compiler and `live-load-execution-agent`. Verify live with installed `k6` binary. |
| **P1** | `P11-F08` | **Fix JMeter Compiler & Local Adapter Isolation** | Pass `-j <runArtifactsDir>/jmeter.log` in `LocalJMeterExecutionAdapter`. Fix `shared_setup_token` cross-thread `props`, `api_key`/`basic` header injection, 401 sampler replay, `<ConstantThroughputTimer>` for arrival-rate models, and multi-stage schedule compilation (or explicit fail-closed warning). |
| **P1** | `P11-F11` | **Response Byte-Size Caps, Production API Guard & Category 5 Fix** | Enforce streaming response byte caps in `LiveHttpExplorer` and `ApiVerificationEngine`. Add `environment` check to `assertApiVerificationAllowed()` blocking mutating/destructive API verification against production. Require `rejectedMissing === true` for Category 5 pass. |
| **P1** | `P11-F13` | **Activate & Lock `TamperEvidentAuditLogger`** | Wrap `.record()` in `withFileLock` and record all policy approvals, app registrations, credential mutations, and load executions; verify chain integrity in E2E tests. |
| **P2** | `P11-F09` | **Harden `EgoLiteBrowserAdapter` & Expose Browser Engines in `/explore`** | Add CDP `Fetch.enable` pre-request domain/SSRF filtering in `EgoLiteBrowserAdapter` and add `--engine <http|ego-lite|playwright>` to `/explore`. |
| **P2** | `P11-F10` | **Complete `TokenLifecycleManager` Hardening** | Resolve static `--token` vault refs, add `AbortController` timeouts and validated `redirect: 'manual'` on all auth fetches, and either implement real OIDC/PKCE discovery or fail closed with `UNSUPPORTED_AUTH_FLOW`. |
| **P2** | `P11-F16` | **Complete Consolidated Report Provenance** | Capture engine version, host environment metadata, full `artifactManifest` SHA-256 checksums, actual `.validation.json` status, and `regressionReport` in `ConsolidatedReportBuilder`. |

### Wave 3 — Real-World External Integrations & Polish (P13)

| Priority | Finding ID(s) | Work Item | Exit / Acceptance Criteria |
|---|---|---|---|
| **P2** | `P11-F14` | **Live Transports for Datadog, BlazeMeter & Provider-Neutral LLM Planner** | Implement real HTTP transports (timeouts, redaction, policy checks) for `DatadogMonitoringAdapter` (wired into `live-performance-analysis-agent`) and `BlazeMeterCloudAdapter`, plus an opt-in vendor-neutral `LlmPlannerAdapter`. |
| **P3** | `P11-F17`–`P11-F23` | **Architecture & UX Polish** | Restore dynamic replanning in `/ape` (`P11-F17`), expand history/event redaction (`P11-F18`), add OpenAPI YAML & `live-http` trace engine label (`P11-F19`), improve NL bare-`<appId>` resolution & unify legacy CLI subcommands (`P11-F20`), clean up stray root files (`P11-F21`), add `ape doctor` binary check (`P11-F22`), and align `/report` docs (`P11-F23`). |

---

## 3. Re-Acceptance Verification Protocol (Post-P12)

Before upgrading the acceptance decision from **HOLD** to **APPROVED**, an independent P12 re-acceptance audit must confirm:
1. All 5 quality gates (`format:check`, `lint`, `typecheck`, `build`, `test`) exit `0` across 3 consecutive parallel runs.
2. All 5 High findings (`P11-F01`–`P11-F05`) are closed with dedicated automated regression tests.
3. Live local execution of **both** `k6` and `Apache JMeter` succeeds end-to-end via `/ape --execution-mode local` against a local authenticated synthetic application, with zero secret leakage, verified audit hash-chain entries, and zero CWD file pollution.
4. Any remaining external provider integrations (BlazeMeter, Datadog, live LLM, external staging targets) are either live-verified with explicit authorization or explicitly scoped as optional external prerequisites.
