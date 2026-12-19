# APE P11 — Security, Target Safety & Authentication Audit

**Audit Phase:** P11 (Independent Architecture & Operational Readiness Audit)  
**Audit Date:** 2026-12-18  
**Scope:** Workstreams P11.3 (Authentication Intelligence) & P11.4 (API Verification and Safety) + Workspace Secret/Policy Controls  
**Secret Hygiene Statement:** Zero credentials, tokens, cookies, API keys, or vault contents were printed, extracted, or persisted during this audit.

---

## 1. Security Posture Summary

APE contains strong defensive primitives — including `PolicyEngine`, `validateTargetUrlSafety`, write-time secret detection (`detectUnredactedSecrets`), header/URL redaction, fail-closed approval enforcement for load tests and mutating APIs, and ephemeral env-only secret injection for load engines.

However, **two High-severity security defects currently undermine target authorization and secret-at-rest safety**:
1. **`P11-F01` [HIGH] Target Domain Allowlist & Private-IP SSRF Bypass:** `ApplicationRegistry.registerApplication()`, `LiveHttpExplorer.explore()`, and `ApiVerificationEngine.verifyEndpoints()` unconditionally inject `baseUrl`'s hostname into `extraAllowedDomains`, bypassing `PolicyEngine.config.allowedDomains` AND relaxing RFC1918/private-IP SSRF blocking in `validateTargetUrlSafety()`.
2. **`P11-F02` [HIGH] Plaintext Secret Vault Not Gitignored & Windows Permissions No-Op:** `.ape/.secrets.local.json` stores plaintext JSON secrets, is **absent from `.gitignore`**, and relies on `chmod(0o600)` which is a no-op on Windows.

---

## 2. Target Authorization, SSRF & API Safety Audit (P11.4)

### 2.1 Domain Allowlist & Private-IP SSRF Bypass (`P11-F01`)
Evidence across four source locations:
- `packages/integrations/src/application-registry.ts:141-162`: `registerApplication()` computes `effectiveAllowedDomains = [baseHost, ...(input.allowedDomains ?? [])]` and passes `extraAllowedDomains: effectiveAllowedDomains` to `policyEngine.assertNetworkRequestAllowed()`, then persists `effectiveAllowedDomains` onto `app.allowedDomains`.
- `packages/integrations/src/live-http-explorer.ts:410-416`: `LiveHttpExplorer.explore()` unconditionally adds `baseUrlObj.hostname` to `extraAllowedDomains`.
- `packages/integrations/src/api-verification.ts:251-258`: `ApiVerificationEngine.verifyEndpoints()` unconditionally adds `baseHost` to `extraAllowedDomains`.
- `packages/policy/src/security-controls.ts:394`: `validateTargetUrlSafety()` skips private/RFC1918 IP blocking whenever `matchesExplicitAllowlist` is `true`.

**Result:** Registering or passing any unauthorized public domain (e.g., an external production host) or internal RFC1918 IP (`10.x.x.x`, `192.168.x.x`) bypasses `config/policies/default-policy.json`'s `allowedDomains` restriction.

### 2.2 Controls Verified Active (Not Bypassed)
- **Cloud metadata & link-local blocking:** `169.254.169.254`, `169.254.170.2`, `metadata.google.internal`, and IPv6 link-local addresses are unconditionally blocked in `validateTargetUrlSafety()` (`security-controls.ts:360-384`).
- **Obfuscated IPv4, non-HTTP(S) schemes, and embedded URL credentials:** Unconditionally blocked in `validateTargetUrlSafety()`.
- **Redirect validation:** `LiveHttpExplorer` and `ApiVerificationEngine` use `redirect: 'manual'` and re-validate every `Location` target through `PolicyEngine` before following.
- **Read-only discovery enforcement:** `LiveHttpExplorer` restricts crawling to `GET`/`HEAD` and skips destructive/logout/mutation links.

### 2.3 Eight API Risk Categories (`ApiVerificationEngine`, `packages/integrations/src/api-verification.ts`)

| # | Risk Category | Classification & Policy Enforcement | Audit Findings | Status |
|---|---|---|---|---|
| 1 | `public_read_only` | Safe `GET`/`HEAD`; runs without approval | Verified against local synthetic target | **VERIFIED** |
| 2 | `authenticated_read_only` | Safe `GET`/`HEAD` with auth | `live-api-verification-agent` does not pass auth headers/token manager (`P11-F05`) | **PARTIALLY VERIFIED** |
| 3 | `list_to_detail` | Safe chained `GET` (extracts ID from list response into detail path) | Verified locally (`ApiVerificationEngine` dependency chaining works) | **VERIFIED** |
| 4 | `pagination_filtering` | Safe `GET` with query parameters | Verified locally | **VERIFIED** |
| 5 | `required_parameters` | Safe negative-parameter check | **Defect (`P11-F11`):** `api-verification.ts:868` marks `passed = httpStatusPassed` even when omitting a required query param was NOT rejected (`rejectedMissing === false`) | **PARTIALLY VERIFIED** |
| 6 | `mutating_write` | Classified mutating (`POST`/`PUT`/`PATCH`); blocked without explicit approval & test-data isolation | Approval gate enforced fail-closed; **no production-environment restriction** in `assertApiVerificationAllowed` (`P11-F11`) | **PARTIALLY VERIFIED** |
| 7 | `destructive` | Classified destructive (`DELETE`/purge/drop); blocked by default | Fail-closed denial verified | **VERIFIED** |
| 8 | `sensitive_operation` | Classified sensitive (admin/payment/auth-config/export); blocked without elevated policy approval | Fail-closed denial verified | **VERIFIED** |

Additional API Safety Gaps (`P11-F11`):
- Neither `LiveHttpExplorer` (`live-http-explorer.ts:675`) nor `ApiVerificationEngine` (`api-verification.ts:1074`) enforces a streaming response byte-size cap before calling `await response.text()`.
- `PolicyEngine.assertApiVerificationAllowed()` accepts no `environment` parameter and therefore enforces no production-environment restriction (unlike `assertLoadTestWithinSafetyBounds()`).

---

## 3. Authentication Intelligence Audit (P11.3)

### 3.1 Supported Authentication Patterns Matrix

| Pattern | Discovery (`AuthTrafficObserver`) | Runtime Token Acquisition (`TokenLifecycleManager`) | k6 Script Compilation | JMeter Script Compilation | Audit Status |
|---|---|---|---|---|---|
| Form-based login (`form_login`) | **VERIFIED** (HTML form + CSRF parsing) | **VERIFIED** (CSRF + `application/x-www-form-urlencoded`) | **VERIFIED** | **PARTIALLY VERIFIED** (401 refresh doesn't retry failed sampler, `P11-F08`) | **PARTIALLY VERIFIED** |
| JSON login API (`json_login`) | **VERIFIED** | **VERIFIED** | **VERIFIED** | **PARTIALLY VERIFIED** (`P11-F08`) | **PARTIALLY VERIFIED** |
| Bearer tokens (`bearer`) | **VERIFIED** | **PARTIALLY VERIFIED** (static `--token` vault ref not resolved in `resolveAllSecrets`, `P11-F10`) | **VERIFIED** | **PARTIALLY VERIFIED** (`P11-F08`) | **PARTIALLY VERIFIED** |
| JWT (`jwt`) | **VERIFIED** (`exp` claim inspection) | **VERIFIED** (proactive refresh before `exp`) | **VERIFIED** | **PARTIALLY VERIFIED** (`P11-F08`) | **PARTIALLY VERIFIED** |
| OAuth 2.0 (`client_credentials` / `password`) | **VERIFIED** | **VERIFIED** (local synthetic IdP) | **VERIFIED** | **PARTIALLY VERIFIED** (`P11-F08`) | **PARTIALLY VERIFIED** |
| OAuth 2.0 Auth Code + PKCE (`oauth2_authorization_code_pkce`) | **PARTIALLY VERIFIED** (schema/detection only) | **NOT IMPLEMENTED** — falls back to JSON `{ username, password }` POST (`token-lifecycle-manager.ts:483-522`, `P11-F10`) | **SIMULATED** | **SIMULATED** | **NOT IMPLEMENTED / SIMULATED** |
| OpenID Connect (`oidc`) | **PARTIALLY VERIFIED** (schema/detection only) | **NOT IMPLEMENTED** — no `.well-known/openid-configuration` discovery or OIDC exchange; falls back to JSON POST (`P11-F10`) | **SIMULATED** | **SIMULATED** | **NOT IMPLEMENTED / SIMULATED** |
| Session cookies (`cookie_session`) | **VERIFIED** | **VERIFIED** | **VERIFIED** | **VERIFIED** (per-thread `<CookieManager>`) | **VERIFIED** |
| HttpOnly cookies (`httponly_cookie_session`) | **VERIFIED** | **VERIFIED** | **VERIFIED** | **VERIFIED** | **VERIFIED** |
| Refresh tokens | **VERIFIED** | **VERIFIED** (single-flight coalescing + expiry handling) | **VERIFIED** | **PARTIALLY VERIFIED** (refresh runs on 401, does not replay failed request, `P11-F08`) | **PARTIALLY VERIFIED** |
| BFF session auth (`bff_session`) | **VERIFIED** | **VERIFIED** (cookie + CSRF header handling) | **VERIFIED** | **PARTIALLY VERIFIED** (`P11-F08`) | **PARTIALLY VERIFIED** |
| API keys (`api_key`) | **VERIFIED** | **VERIFIED** | **VERIFIED** | **FAILED** (emits POST login sampler instead of header injection, `P11-F08`) | **PARTIALLY VERIFIED** |
| Basic auth (`basic`) | **VERIFIED** | **VERIFIED** | **FAILED** (`buildVuAuthHeaders` ignores `basicCreds`, `P11-F07`) | **FAILED** (emits POST login sampler instead of `Authorization: Basic` header, `P11-F08`) | **FAILED** |

### 3.2 Lifecycle & Session Isolation Controls
- **Single-flight refresh coalescing:** **VERIFIED** (`TokenLifecycleManager` deduplicates concurrent refreshes per VU/session key via an in-flight `Promise` map).
- **401 retry limits & refresh-failure termination:** **VERIFIED** (`maxAuthRetriesPerRequest`, deterministic failure when refresh fails or refresh token is revoked — covered in `tests/integration/p10-auth-intelligence-e2e.test.ts`).
- **Per-VU session isolation:** **VERIFIED** in `TokenLifecycleManager` and k6 (`per_vu_login` mode). **Defect in JMeter (`P11-F08`):** `shared_setup_token` extracts into thread-local `${access_token}` rather than JMeter cross-thread `props`, so worker threads cannot read the setup token.
- **Unbounded auth fetches (`P11-F10`):** `TokenLifecycleManager` (`token-lifecycle-manager.ts:447, 517, 617, 762`) omits `redirect: 'manual'` and `AbortController` request timeouts.

---

## 4. Secret Vault, Redaction & Audit Trail Controls

| Control | Evidence | Audit Verdict |
|---|---|---|
| Vault CRUD, rotation, deletion (`LocalSecretProvider`) | `packages/policy/src/security-controls.ts:820-950` | **VERIFIED** (functional CRUD + rotation + deletion + env fallback) |
| Secret-at-rest protection & Git hygiene | `security-controls.ts:880-906` + `.gitignore:1-14` | **FAILED (`P11-F02`):** Plaintext JSON at `.ape/.secrets.local.json`, NOT listed in `.gitignore`, Windows `chmod(0o600)` is a no-op. (`createWorkspaceBackup` / `restoreWorkspaceBackup` in `enterprise-hardening.ts:188,344` DO properly exclude it.) |
| Write-time secret persistence rejection | `detectUnredactedSecrets()` enforced in `AuthProfileStore`, `auth-profile-memory.ts`, `JourneyIntelligenceEngine`, `ScriptGenerationEngine`, `ConsolidatedReportBuilder` | **VERIFIED** (blocks raw JWTs, Bearer tokens, passwords, cookies, API keys before writing durable files) |
| Ephemeral env-only secret injection | `ExecutionOrchestrator` + `live-load-execution-agent` pass resolved secrets strictly via child process `env`, never written into generated `.js`/`.jmx` files | **VERIFIED** (minor gap: `live-load-execution-agent` does not register vault secret values with `eventStream.addKnownSecret()`, `P11-F18`) |
| Command history & log redaction | `orchestrator-facade.ts:198` (`redactCommandInputForHistory`) + `RuntimeEventStream` | **PARTIALLY VERIFIED (`P11-F18`):** Masks `--password`, `--token`, `--api-key`, `--client-secret`, but misses `--cookie` and `--refresh-token` and does not receive `knownSecrets` |
| Tamper-evident audit trail (`TamperEvidentAuditLogger`) | `packages/integrations/src/enterprise-hardening.ts:35-120` | **PARTIALLY VERIFIED / UNWIRED (`P11-F13`):** Hash-chain verification exists and is checked by `ape security verify`, **but zero runtime/CLI/orchestrator paths call `.record()`**, and `.record()` lacks `withFileLock` |
