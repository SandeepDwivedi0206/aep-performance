# APE P12 — Security Closure Report

> **Covered Findings:** `P11-F01`, `P11-F02`, `P11-F05`, `P11-F11`, `P11-F13`
> **Workstreams:** P12.1 (Security & Target Authorization), P12.2 (Live Auth Wiring), P12.3 (HTTP/API Safety), P12.4 (Tamper-Evident Auditability)

---

## 1. `P11-F01` — SSRF & Allowlist Enforcement Closure

### Root Cause in P11

`ApplicationRegistry.registerApplication()`, `LiveHttpExplorer.explore()`, and `ApiVerificationEngine.verifyEndpoints()` automatically appended the target `baseUrl`'s hostname to `extraAllowedDomains`, allowing an untrusted target URL to self-authorize past `PolicyEngine.config.allowedDomains`. In addition, outbound fetches did not perform DNS-resolution IP validation or per-hop redirect revalidation.

### Implemented Controls

1. **Removed Target Self-Authorization:**
   - `packages/integrations/src/application-registry.ts`: Removed automatic hostname injection into `extraAllowedDomains`. Registration now strictly validates against `PolicyEngine.config.allowedDomains` and allowed ports.
   - `packages/integrations/src/live-http-explorer.ts`: Removed `extraAllowedDomains` self-expansion and enforced `PolicyEngine.assertNetworkRequestAllowedAsync()` before every HTTP request and every redirect hop (`redirect: 'manual'`).
   - `packages/integrations/src/api-verification.ts`: Removed `extraAllowedDomains` self-expansion and enforced `PolicyEngine.assertNetworkRequestAllowedAsync()` with `redirect: 'manual'` across all verification probes.
   - `packages/integrations/src/browser-exploration.ts`: Aligned `EgoLiteBrowserAdapter` and `BrowserExplorationService` to enforce the same `PolicyEngine.assertNetworkRequestAllowedAsync()` boundary on entry URLs and redirect/navigation destinations.
2. **DNS-Resolution & Scheme/Port Validation (`packages/policy/src/security-controls.ts`, `policy-engine.ts`, `policy-schema.ts`):**
   - Implemented `validateTargetUrlWithDns()` using `node:dns/promises` `lookup(host, { all: true })` (with injectable `dnsResolver` for deterministic unit testing).
   - Unconditionally blocks cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `169.254.170.2`, `fd00:ec2::254`) and IPv4/IPv6 link-local addresses (`169.254.0.0/16`, `fe80::/10`) even if configured.
   - Blocks non-`http:`/`https:` schemes, unauthorized ports (`allowedPorts`), unauthorized private RFC1918 / ULA ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), and unauthorized loopback addresses unless explicitly listed in policy (`localhost`/`127.0.0.1` remain explicitly authorized for local synthetic targets).
   - Fails closed on DNS resolution errors, empty DNS responses, or any resolved IP violating target authorization (preventing DNS rebinding).

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F01` suite — 3 tests):
  - Confirms non-allowlisted external domains, private RFC1918 IPs, link-local, metadata, and unauthorized ports are blocked at registration and discovery.
  - Confirms DNS rebinding (hostname resolving to `10.0.0.5`, `127.0.0.1`, or `169.254.169.254`) is rejected fail-closed.
  - Confirms `LiveHttpExplorer` and `EgoLiteBrowserAdapter` block cross-domain / SSRF redirects (`302 -> http://169.254.169.254/...`).

---

## 2. `P11-F02` — Encrypted Local Credential Vault & `.gitignore` Protection Closure

### Root Cause in P11

`.ape/.secrets.local.json` stored raw credentials in plaintext JSON, relied on POSIX `chmod(0o600)` (ineffective on Windows), and was not fully covered by `.gitignore` patterns.

### Implemented Controls

1. **Git Ignore Coverage (`.gitignore`):**
   - Added `.ape/.secrets.local.json`, `.ape/.secrets*.json`, and `.ape/.secrets*` rules to `.gitignore`, verified programmatically via `checkSecretsGitignored(workspaceRoot)`.
2. **Encrypted Vault Envelope (`packages/policy/src/security-controls.ts`):**
   - Upgraded `LocalSecretProvider` to persist an authenticated v2 encrypted envelope (`schemaVersion: '2.0.0'`, `encrypted: true`, `algorithm: 'aes-256-gcm'`, `backend: 'windows-dpapi' | 'aes-256-gcm'`, random `iv`, `authTag`, `ciphertext`). Raw secret values are never written to disk.
   - **Windows DPAPI Backend (`win32`):** Generates a random 32-byte AES-256 vault data key, wraps/unwraps it via Windows `System.Security.Cryptography.ProtectedData` (`CurrentUser` scope) passing data strictly over `stdin` (never command-line arguments), persists the wrapped key to `.ape/.secrets.key.dpapi`, caches the unwrapped key in memory for sub-millisecond reads/writes, and supports injectable `dpapiBridge` for testing.
   - **Explicit `AES-256-GCM` Fallback:** Uses `APE_VAULT_KEY` or explicit `encryptionKey` option with random salt + `scryptSync` key derivation + `AES-256-GCM` authenticated encryption.
   - **Fail-Closed Guarantee:** Throws `PolicyViolationError` (`rule: 'secret_vault_encryption_unavailable'`) if neither OS DPAPI protection nor an encryption key is available; never silently downgrades to plaintext JSON.
   - **Safe Legacy Plaintext Handling:** Detects legacy plaintext `.ape/.secrets.local.json` without silently overwriting or auto-migrating (`inspectVaultSecurity()`), refuses mutations with `secret_vault_legacy_plaintext`, and supports explicit operator-approved migration via `migrateLegacyPlaintextVault({ approvedBy })`.
3. **CLI Security Verification (`apps/cli/src/cli-runner.ts`):**
   - Added `ape security verify [--json]` verifying `.gitignore` protection for `.ape/.secrets*`, encrypted vault status (rejecting legacy plaintext), and `TamperEvidentAuditLogger.verifyChain()` integrity.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F02` suite — 5 tests):
  - Confirms repo `.gitignore` covers `.ape/.secrets*`.
  - Confirms `AES-256-GCM` envelope contains zero plaintext secret values, supports `setSecret`/`rotateSecret`/`deleteSecret`, and fails closed when no key/OS backend exists.
  - Confirms legacy plaintext vault is detected without overwriting and migrates cleanly only on explicit `migrateLegacyPlaintextVault({ approvedBy })`.
  - Confirms `createWorkspaceBackup` excludes all `.secrets*` files (including `.secrets.local.json` and `.secrets.key.dpapi`) and `restoreWorkspaceBackup` rejects any backup manifest attempting to restore `.secrets*` files (`PolicyViolationError`).
  - Confirms real Windows DPAPI key wrapping on `win32` stores zero plaintext secrets on disk.
- `tests/integration/p9-enterprise-hardening.test.ts`: Confirms workspace backups continue to exclude `.secrets*` files.

---

## 3. `P11-F05` — Authenticated Live Discovery & API Verification Closure

### Root Cause in P11

`live-discovery-agent` and `live-api-verification-agent` invoked `ApplicationDiscoveryService` and `ApiVerificationEngine` without wiring `TokenLifecycleManager`, causing authenticated endpoints to fail or go unverified during live workflows.

### Implemented Controls

- **`packages/runtime/src/live-agent-bindings.ts`:**
  - Added `buildLiveAuthCallbacks()` which loads the application-scoped sanitized `AuthenticationProfile` and resolves credential profiles strictly for that application (`sessionKey = live-auth-${app.id}`).
  - Instantiates `TokenLifecycleManager` backed by `LocalSecretProvider` and injects `resolveAuthHeaders` and bounded single-retry `onAuthUnauthorized` (401 token refresh) callbacks into both `live-discovery-agent` and `live-api-verification-agent`.
  - Fails closed when credentials configured on an authenticated app are missing or rejected by the auth endpoint, while preserving unauthenticated discovery when no credentials are configured.
  - Registers resolved secrets with `deps.eventStream.addKnownSecret(...)` so streamed runtime events and artifacts maintain zero secret leakage.
- **`packages/integrations/src/token-lifecycle-manager.ts`:**
  - Added `AbortController` timeouts and `redirect: 'manual'` on all token acquisition/refresh HTTP calls.
  - Added static `--token` vault ref matching (`/(?:^|[._-])(?:token|access[_-]?token|bearer[_-]?token)$/i`) for `bearer_jwt` profiles without login endpoints, and standard JSON token field fallback extraction (`access_token`, `accessToken`, `token`, `id_token`, `jwt`, `refresh_token`, `csrfToken`).

### Verification Evidence

- `tests/integration/p12-runtime-auth-and-cli.test.ts` (`P11-F05` test):
  - Executes `live-discovery-agent` and `live-api-verification-agent` against a live authenticated HTTP server requiring valid Bearer auth + 401 refresh rotation, confirms protected endpoints are discovered and verified with `200`, and confirms fail-closed rejection when credentials are invalid.

---

## 4. `P11-F11` — Bounded HTTP Response Safety, Production Denial & Category 5 Fix Closure

### Implemented Controls

1. **Bounded Streaming Response Reader (`packages/integrations/src/http-safety.ts`):**
   - Implemented `readBoundedResponseText(response, maxBytes)` (default `2 * 1024 * 1024` bytes from `PolicyEngine` `maxResponseBytes`) using `ReadableStream` chunk accumulation and early stream cancellation (`reader.cancel()`), replacing unbounded `await response.text()` in `LiveHttpExplorer` and `ApiVerificationEngine`.
2. **Production API Verification Enforcement (`packages/policy/src/policy-engine.ts`, `policy-schema.ts`):**
   - Extended `PolicyEngine.assertApiVerificationAllowed()` to inspect `environment`.
   - Production API verification is denied by default unless `loadSafetyPolicy.allowProductionApiVerification === true`, and mutating/destructive/sensitive production verification remains denied unless explicitly authorized by policy.
3. **Category 5 (`required_parameters`) Fix (`packages/integrations/src/api-verification.ts`):**
   - Changed check status computation to `httpStatusPassed && rejectedMissing ? 'passed' : 'failed'`, eliminating false-positive passes when an endpoint erroneously returns `200` after omitting required parameters.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F11` suite — 3 tests):
  - Confirms `readBoundedResponseText` truncates at exact `maxBytes` without buffering beyond the cap.
  - Confirms `PolicyEngine.assertApiVerificationAllowed` denies unapproved and mutating production requests while permitting explicitly opted-in read-only checks.
  - Confirms Category 5 (`required_parameters`) returns `status: 'failed'` when a buggy local HTTP server returns `200` with missing required query parameter `filter`.

---

## 5. `P11-F13` — Concurrent Tamper-Evident Audit Logging Closure

### Implemented Controls

- **`packages/integrations/src/enterprise-hardening.ts`:**
  - Wrapped `TamperEvidentAuditLogger.record()` inside `withFileLock` + `atomicWriteFile` so concurrent audit writes serialize safely and preserve an unbroken SHA-256 hash chain (`previousHash -> entryHash`).
- **Runtime Audit Wiring:**
  - `packages/integrations/src/application-registry.ts`: Records target authorization / app registration decisions.
  - `packages/policy/src/security-controls.ts` + `packages/runtime/src/runtime-bootstrap.ts`: Records credential vault metadata events (`set`, `rotate`, `delete`, `migrate`) with zero raw secret values.
  - `packages/runtime/src/orchestrator-facade.ts` + `ApprovalInteractionHandler`: Records approval grant/denial decisions and orchestration resume events.
  - `packages/integrations/src/execution-engine.ts`: Records load execution `started`, `completed`, `failed`/`stopped`, and `cancelled` events.

### Verification Evidence

- `tests/unit/p12-security-and-compilers.test.ts` (`P11-F13` test): Fires 20 concurrent `record()` calls and verifies `verifyChain()` returns `{ valid: true, entriesChecked: 20, tamperedSequence: undefined }`.
- `tests/integration/p12-runtime-auth-and-cli.test.ts`: Runs full `/ape` pause/resume + `ape security verify --json` and verifies non-empty hash-chained runtime audit entries pass cryptographic verification.
