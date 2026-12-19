# 10.1 Security Overview

> **Scope:** Security architecture, defense-in-depth controls, policy enforcement boundaries, secret hygiene, import quarantine, and auditability in **APE (Agentic Performance Engineering) v0.1.0** (schema `v1.0.0`).

---

## Why Security Is Built into APE's Core

Performance engineering tools send automated traffic, handle test credentials, run load-generation binaries (`jmeter`, `k6`), and store request/response artifacts. Without strict guardrails, a single misconfigured URL, leaked bearer token, or untrusted imported script can disrupt production systems, expose secrets in Git, or execute arbitrary code on the operator's workstation.

APE addresses these risks using a **local-first, fail-closed security model**:

1. **Everything routes through one policy boundary (`PolicyEngine`)** — CLI (`@ape/cli`), interactive sessions, Cursor commands, and the MCP server (`@ape/mcp`) all route through `createApeRuntime()` and `MasterOrchestratorFacade` in `@ape/runtime`, which enforces `@ape/policy` before any task dispatch or outbound HTTP request.
2. **Safe defaults everywhere** — Only `localhost` and `127.0.0.1` are allowed by default (`allowedDomains`), exploration is read-only (`readOnlyByDefault: true`), production targets are blocked by default (`blockProductionTargetsByDefault: true`), and high-risk actions pause for explicit human approval (`--approved-by <actor>`).
3. **Zero plaintext secrets in durable files** — Secrets live exclusively in the encrypted local vault (`.ape/.secrets.local.json`) or environment variables. Before any memory file, auth profile, audit entry, runtime event, or report is persisted or rendered, APE scrubs sensitive values and blocks persistence if raw secrets are detected.
4. **Checksum != Trust for imported scripts** — External `.jmx` and `.k6.js` scripts are statically inspected, quarantined in `IMPORTED` status, and never auto-executed until an operator explicitly approves the import.
5. **Tamper-evident local audit trail** — Security-relevant operations are recorded in a SHA-256 hash-chained log (`.ape/state/audit-log.ndjson`) verifiable via `ape security verify` and `ape doctor`.

---

## Security Architecture Layers

| Layer | Purpose | Key Controls | Primary Source Files |
|---|---|---|---|
| **1. Policy Engine (`@ape/policy`)** | Centralized gatekeeper for tasks, HTTP requests, auth, and load bounds | Domain allowlist, read-only default, approval gates, retry caps, timeout ceilings, delegation limits, load safety bounds | [`packages/policy/src/policy-engine.ts`](../../packages/policy/src/policy-engine.ts), [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts) |
| **2. Network & SSRF Guard** | Prevents SSRF, DNS rebinding, metadata theft, and auth downgrades | `http:`/`https:` only, embedded credential blocking, cloud metadata & link-local blocking, obfuscated IPv4 rejection, live DNS resolution (`assertNetworkRequestAllowedAsync`), cross-origin token block | [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts), [`packages/integrations/src/http-safety.ts`](../../packages/integrations/src/http-safety.ts) |
| **3. Encrypted Credential Vault** | Protects test secrets at rest | AES-256-GCM envelope (`v2.0.0`), Windows DPAPI key wrapping on `win32`, `scryptSync` + `APE_VAULT_KEY` on Linux/macOS, fail-closed without encryption, legacy plaintext migration guard | [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts) |
| **4. Secret Redaction & Persistence Guard** | Prevents credential leakage to disk, logs, events, and MCP responses | `REDACTED_PLACEHOLDER = '[REDACTED]'`, 20 sensitive headers, 39 sensitive field names, regex scanners (Bearer, Basic, JWT, AWS keys, PEM), `assertNoRawSecretsInSerializedData` | [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts), [`packages/shared/src/secret-guard.ts`](../../packages/shared/src/secret-guard.ts) |
| **5. Filesystem Containment** | Prevents path traversal (`..`) and NUL-byte injection | `SafeIdentifierSchema`, `ensureSafeSubpath`, atomic writes, file locking (`withFileLock`), backup secret exclusion | [`packages/shared/src/workspace-paths.ts`](../../packages/shared/src/workspace-paths.ts), [`packages/shared/src/fs-atomic.ts`](../../packages/shared/src/fs-atomic.ts) |
| **6. Import Quarantine & Static Inspection** | Protects workstations from malicious `.jmx` / `.k6.js` scripts | XML/JS syntax validation, SHA-256 digest, embedded secret scan, risky construct detection (XXE, BeanShell, `OSProcessSampler`, `eval`/`Function`, remote HTTP imports), explicit `approve-import` gate | [`packages/integrations/src/performance-asset-importer.ts`](../../packages/integrations/src/performance-asset-importer.ts) |
| **7. MCP Safety Boundaries (`@ape/mcp`)** | Exposes APE safely to Cursor and MCP clients | Strict Zod input schemas, zero arbitrary shell execution, zero unrestricted filesystem or HTTP access, full output redaction, read-only `/ape-github` | [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts), [`packages/mcp/src/resources.ts`](../../packages/mcp/src/resources.ts) |
| **8. Audit & Integrity Verification** | Detects tampering and storage corruption | SHA-256 hash-chained `.ape/state/audit-log.ndjson` (`GENESIS` -> `1..N`), backup SHA-256 manifests, `ape security verify`, `ape doctor` | [`packages/integrations/src/enterprise-hardening.ts`](../../packages/integrations/src/enterprise-hardening.ts) |

---

## Six Mandatory Policy Controls

Every task dispatched by `MasterSupervisor` and every outbound request made by APE integrations is evaluated against six mandatory controls defined in [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts):

1. **Allowed Target Domains (`allowedDomains`)** — Rejects any target URL whose hostname is not explicitly permitted. Default: `["localhost", "127.0.0.1"]`.
2. **Read-Only Exploration by Default (`readOnlyByDefault: true`)** — Blocks mutating actions (`POST`, `PUT`, `PATCH`, `DELETE`, `mutate_data`) unless explicitly enabled and approved.
3. **Approval-Required Actions (`approvalRequiredActions`)** — Pauses `mutate_data`, `execute_load_test`, `modify_script_baseline`, and `external_network_write` in `needs_approval` until an operator supplies an explicit identity (`--approved-by <actor>`).
4. **Maximum Task Attempts (`maxTaskAttempts: 3`)** — Bounds retries across transient failures and crash recoveries to prevent infinite retry loops.
5. **Execution Timeouts (`defaultTaskTimeoutMs: 30000`, `maxTaskTimeoutMs: 120000`, workload-aware load ceiling)** — Terminates hung tasks and external process trees cleanly via `AbortController` and OS process-tree termination.
6. **Delegation Limits (`delegationLimits`)** — Caps multi-agent fan-out (`maxDelegationDepth: 3`, `maxTasksPerPlan: 25`, `maxConcurrentTasks: 4`, `maxReplanIterations: 5`, `maxOrchestrationDurationMs: 300000`).

---

## Verifying Your Workspace Security Posture

Run these two built-in commands regularly (especially before sharing a repository or running load tests):

```bash
ape doctor
ape security verify
```

- `ape doctor` validates workspace directories, JSON schemas, checkpoints, memory checksums, `.gitignore` coverage for `.ape/.secrets*`, legacy plaintext vault detection, and the audit hash chain.
- `ape security verify` specifically verifies the SHA-256 hash chain in `.ape/state/audit-log.ndjson` from `GENESIS` through sequence `N` and reports any tampered, reordered, inserted, or deleted entry.

---

## Related Documentation

- [10.2 Target Authorization](TARGET_AUTHORIZATION.md)
- [10.3 Credential Management](CREDENTIAL_MANAGEMENT.md)
- [10.6 Operational Safety](OPERATIONAL_SAFETY.md)
- [7.6 Policy and Guardrails](../07-agentic-intelligence/POLICY_AND_GUARDRAILS.md)
- [12.2 Configuration Reference](../12-reference/CONFIGURATION_REFERENCE.md)
