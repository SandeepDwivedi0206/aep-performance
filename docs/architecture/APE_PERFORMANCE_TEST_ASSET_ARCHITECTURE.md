# APE Reusable Performance Test Asset Management Architecture (P14 / Agent O)

## 1. Architectural Goals & Principles

P14 introduces **Reusable Performance Test Asset Management (Agent O)** to the APE monorepo following the canonical workflow:

> **Record once -> Generate once -> Save permanently -> Execute repeatedly -> Analyze and compare**

All P14 modules uphold APE's core local-first, CLI-first, and security invariants:

1. **Local-First Filesystem Persistence:** Versioned reusable assets live strictly under `performance-tests/<application-id>/<asset-id>/`, the central registry index lives under `.ape/registry/assets-index.json`, and immutable execution runs live strictly under `artifacts/runs/<asset-id>/<run-id>/`. Reusable asset definitions and immutable execution outputs are **never mixed**. Zero external databases, SQLite, vector stores, or web UIs are introduced.
2. **Execution Independence:** Executing a saved, validated performance test asset runs deterministically on Apache JMeter or k6 with **zero** browser sessions, **zero** `ego(lite)` or Playwright invocations, **zero** active recording sessions, **zero** Canonical Journey IR reconstruction, **zero** script compilation, and **zero** runtime AI/LLM provider availability.
3. **Single Unified Runtime Surface:** CLI (`ape asset ...`), Cursor (`.cursor/commands/ape-asset*.md`, `.cursor/agents/ape-asset-operator.md`), and MCP (`@ape/mcp` -> `ape_*_asset*`) all route through `createApeRuntime()` and share the exact same `PerformanceAssetRegistry`, `PerformanceAssetImporter`, and `PerformanceAssetExecutor` instances.
4. **Strict Package Separation of Concerns:** Agent O (`packages/agents/src/p14-asset-agents.ts` -> `live-performance-asset-execution-agent`) has **zero** `node:fs` imports and interacts solely through `AgentContext.memory` and `AgentContext.checkpoints`.

---

## 2. Package Responsibilities

| Package             | P14 Module(s)                                                                                                                  | Responsibility                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ape/shared`       | `packages/shared/src/asset-contracts.ts`, `packages/shared/src/runtime-contracts.ts`, `packages/shared/src/workspace-paths.ts` | Canonical Zod schemas for the 7-state lifecycle, manifests, provenance, import metadata, workload profiles, script inspection reports, integrity reports, run records, checkpoints, version comparisons, registry index, and P14 runtime events.                                                                                                          |
| `@ape/integrations` | `packages/integrations/src/performance-asset-registry.ts`                                                                      | Immutable versioned asset storage, semver management (`activateAssetVersion`, `rollbackAssetVersion`, `compareAssetVersions`, `deprecateAsset`), manifest checksum calculation (`computeManifestChecksum`), integrity validation (`validateAssetIntegrity`), and automatic index recovery (`rebuildIndexFromManifests` / `rebuildRegistryFromManifests`). |
| `@ape/integrations` | `packages/integrations/src/performance-asset-importer.ts`                                                                      | Static security, syntax, secret-hygiene, dependency/path-containment, plugin/construct, and target-URL inspection (`inspectPerformanceScript`) with **zero code execution**, plus fail-closed script import (`PerformanceAssetImporter.importScriptFile`) and explicit import approval (`approveImport`).                                                 |
| `@ape/integrations` | `packages/integrations/src/performance-asset-executor.ts`                                                                      | Hardened 20-step deterministic execution pipeline (`PerformanceAssetExecutor`), fail-closed approval pause/resume (`checkpoint.json`, `resumeRun`), active/paused cancellation (`cancelRun`), ephemeral vault credential resolution, baseline comparison, and immutable artifact generation.                                                              |
| `@ape/integrations` | `packages/integrations/src/execution-engine.ts`                                                                                | Direct `LocalJMeterExecutionAdapter` (with `-J` non-secret properties, ephemeral `0600` `-q` secret properties, and redacted `-j` raw-log cleanup) and `LocalK6ExecutionAdapter` (`__ENV` overrides), plus `probeLocalEngineAvailability`, JTL/NDJSON parsers, and subprocess tree termination.                                                           |
| `@ape/agents`       | `packages/agents/src/p14-asset-agents.ts`                                                                                      | Zero-`fs` Agent O (`live-performance-asset-execution-agent`) definition & registration covering 6 capabilities (`performance-asset-execution`, `performance-asset-validation`, `performance-asset-import`, `performance-asset-register`, `performance-asset-cancel`, `performance-asset-resume`).                                                         |
| `@ape/runtime`      | `runtime-bootstrap.ts`, `command-registry.ts`, `intent-parser.ts`, `orchestrator-facade.ts`, `live-agent-bindings.ts`          | Wires `assetRegistry`, `assetImporter`, `assetExecutor`, P14 runtime events, `/ape-asset*` slash commands, natural-language asset routing, and read-only `/ape-github`.                                                                                                                                                                                   |
| `@ape/cli`          | `apps/cli/src/commands/p14-asset-commands.ts`                                                                                  | 16 `ape asset` CLI subcommands with secret-redacted text and `--json` output.                                                                                                                                                                                                                                                                             |
| `@ape/mcp`          | `packages/mcp/src/index.ts`, `resources.ts`, `prompts.ts`, `bin.ts`                                                            | 36 schema-validated MCP tools, 2 static resources, 4 resource templates, 4 guided prompts, `RuntimeEventStream` notification forwarding, and `notifications/cancelled` propagation.                                                                                                                                                                       |

---

## 3. Repository Storage Layout

Reusable test assets and immutable run artifacts are strictly separated on disk:

```text
performance-tests/                               # Reusable, versioned performance test assets
└── <application-id>/
    └── <asset-id>/
        ├── manifest.json                        # Materialized active version manifest (+ manifestChecksum)
        ├── README.md                            # Auto-generated redacted human-readable summary
        ├── journey/
        │   ├── journey-ir.json                  # Canonical Journey IR snapshot (APE-generated assets)
        │   └── correlation-rules.json           # CorrelationPlan snapshot (APE-generated assets)
        ├── scripts/
        │   ├── <asset-id>.jmx                   # Parameterized Apache JMeter JMX (${__P(...)})
        │   └── <asset-id>.k6.js                 # Parameterized k6 JS (__ENV.*)
        ├── profiles/
        │   ├── smoke.json                       # 1-VU sanity profile (requiresApproval: false)
        │   ├── load.json                        # Steady-state load profile (requiresApproval: true)
        │   ├── stress.json                      # High-concurrency stress profile (requiresApproval: true)
        │   ├── spike.json                       # Burst traffic spike profile (requiresApproval: true)
        │   └── endurance.json                   # Sustained soak profile (requiresApproval: true)
        ├── data/
        │   └── *.template.csv                   # Secret-free CSV data templates
        ├── validation/
        │   ├── script-inspection.json           # Static security, syntax, dependency & secret inspection report
        │   └── replay-evidence.json             # Passing 1-user replay verification evidence
        └── versions/
            └── <semver>/                        # Immutable version snapshot (NEVER overwritten once validated/active)
                ├── manifest.json
                ├── README.md
                ├── journey/
                ├── scripts/
                ├── profiles/
                ├── data/
                └── validation/

.ape/registry/
└── assets-index.json                            # Atomic, lock-protected index (auto-rebuilt from manifests if corrupt/missing)

artifacts/runs/                                  # Immutable execution artifacts (strictly separated from assets)
└── <asset-id>/
    └── <run-id>/
        ├── manifest-snapshot.json               # Exact AssetManifest used for the run
        ├── selected-profile.json                # Exact resolved AssetWorkloadProfile
        ├── execution-config.json                # Redacted sanitizedExecutionConfig (zero raw secrets)
        ├── checkpoint.json                      # Persisted when paused in awaiting_approval (secret-free)
        ├── execution.json                       # Immutable AssetRunRecord (metrics, baseline, executionIndependence)
        ├── results.jtl | results.json           # Raw engine telemetry (JMeter JTL or k6 NDJSON)
        ├── engine.log                           # Secret-redacted engine execution log
        ├── report.json                          # Top-level ConsolidatedPerformanceReport JSON
        ├── report.md                            # Top-level ConsolidatedPerformanceReport Markdown
        ├── report/
        │   ├── summary.json                     # Canonical consolidated report JSON
        │   ├── summary.md                       # Canonical consolidated report Markdown
        │   ├── performance-analysis.json        # Per-endpoint metrics, SLA verdict & recommendations
        │   └── baseline-comparison.json         # Baseline delta & regression flags
        └── checksums.json                       # SHA-256 digests of every run artifact + execution.json
```

---

## 4. 7-State Asset Lifecycle & Index Recovery

### 4.1 Canonical Lifecycle State Machine

Every asset version participates in the canonical 7-state lifecycle defined in `AssetLifecycleStateSchema`:

- **`DRAFT`**: Newly authored or compiled APE-generated asset prior to full validation.
- **`IMPORTED`**: User-supplied `.jmx` or `.k6.js` script staged under quarantine after passing static non-blocking checks; **hard-blocked from execution** until explicitly approved (`approve-import`).
- **`VALIDATING`**: Active static inspection, integrity verification, or replay validation in progress.
- **`VALIDATED`**: Passed manifest/script integrity, secret hygiene, security inspection, and (for imports) explicit operator approval; eligible for execution and promotion to `ACTIVE`.
- **`ACTIVE`**: Current immutable production-ready version materialized at the asset root for default execution.
- **`DEPRECATED`**: Superseded version retained immutably on disk for auditability and rollback; blocked from execution.
- **`BLOCKED`**: Failed critical security, syntax, path-containment, or policy checks; hard-blocked from execution and direct import approval.

```mermaid
stateDiagram-v2
  [*] --> DRAFT : APE-generated (unvalidated)
  [*] --> IMPORTED : User-imported (clean static check)
  [*] --> BLOCKED : User-imported (registerBlockedOnFailure)

  DRAFT --> VALIDATING
  DRAFT --> VALIDATED
  DRAFT --> ACTIVE
  DRAFT --> DEPRECATED
  DRAFT --> BLOCKED

  IMPORTED --> VALIDATING
  IMPORTED --> VALIDATED : approve-import (activate=false)
  IMPORTED --> ACTIVE : approve-import (activate=true)
  IMPORTED --> BLOCKED
  IMPORTED --> DEPRECATED

  VALIDATING --> VALIDATED
  VALIDATING --> BLOCKED
  VALIDATING --> DRAFT
  VALIDATING --> IMPORTED

  VALIDATED --> ACTIVE
  VALIDATED --> DEPRECATED
  VALIDATED --> BLOCKED
  VALIDATED --> VALIDATING

  ACTIVE --> DEPRECATED
  ACTIVE --> BLOCKED

  DEPRECATED --> ACTIVE : activate / rollback
  DEPRECATED --> BLOCKED

  BLOCKED --> VALIDATING
  BLOCKED --> DEPRECATED
```

### 4.2 Allowed Transitions (`ALLOWED_ASSET_LIFECYCLE_TRANSITIONS`)

Transitions enforced by `canTransitionAssetLifecycle()` (self-transitions `X -> X` are idempotently permitted):

| From State   | Permitted Target States (`transitionAssetStatus`)                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DRAFT`      | `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`                                                                                      |
| `IMPORTED`   | `VALIDATING`, `BLOCKED`, `DEPRECATED` _(note: `approveAssetImport()` transitions directly to `VALIDATED` or `ACTIVE` after full re-verification)_ |
| `VALIDATING` | `VALIDATED`, `BLOCKED`, `DRAFT`, `IMPORTED`                                                                                                       |
| `VALIDATED`  | `ACTIVE`, `DEPRECATED`, `BLOCKED`, `VALIDATING`                                                                                                   |
| `ACTIVE`     | `DEPRECATED`, `BLOCKED`                                                                                                                           |
| `DEPRECATED` | `ACTIVE`, `BLOCKED`                                                                                                                               |
| `BLOCKED`    | `VALIDATING`, `DEPRECATED`                                                                                                                        |

### 4.3 Backward-Compatible Status Normalization

`normalizeAssetStatus()` accepts both canonical uppercase P14 states and legacy lowercase statuses:

| Input Status                   | Canonical `AssetLifecycleState` |
| ------------------------------ | ------------------------------- |
| `DRAFT`, `draft`               | `DRAFT`                         |
| `IMPORTED`, `imported`         | `IMPORTED`                      |
| `VALIDATING`, `validating`     | `VALIDATING`                    |
| `VALIDATED`, `validated`       | `VALIDATED`                     |
| `ACTIVE`, `active`, `released` | `ACTIVE`                        |
| `DEPRECATED`, `deprecated`     | `DEPRECATED`                    |
| `BLOCKED`, `blocked`           | `BLOCKED`                       |

### 4.4 Automatic Index Reconstruction (`rebuildIndexFromManifests`)

The central index at `.ape/registry/assets-index.json` is strictly a derived cache backed by file locking (`withFileLock`) and atomic JSON writes (`atomicWriteJson`). Whenever `readOrRecoverIndex()` encounters a missing or corrupted index file—or when `rebuildIndexFromManifests()` / `rebuildRegistryFromManifests()` is invoked directly—`PerformanceAssetRegistry` scans `performance-tests/<application-id>/<asset-id>/` and every `versions/<semver>/manifest.json`, validates each manifest with `AssetManifestSchema`, orders versions using semver comparison, and atomically rebuilds `.ape/registry/assets-index.json` from source-of-truth manifests on disk.

---

## 5. Semantic Versioning, Comparison, Activation & Rollback

1. **Immutability Enforcement:** When registering `<assetId>@<version>`, if `versions/<version>/manifest.json` already exists and has `immutable: true` or normalized status `ACTIVE` or `VALIDATED`, `registerAsset()` fails closed with `PolicyViolationError('asset_version_immutability')`. Operators must publish a new semver version (e.g., `1.1.0`) instead of mutating a released snapshot.
2. **Version Comparison (`compareAssetVersions`):** Loads two immutable semver snapshots (`fromVersion`, `toVersion`) and computes a structured `AssetVersionComparison` reporting `manifestChecksumChanged`, `statusChanged`, `enginesAdded`/`enginesRemoved`, `scriptsChanged` (SHA-256 diffs), `profilesChanged` (canonical JSON diffs), `dependenciesChanged`, target environment diffs (URLs redacted via `redactUrl()`), and a human-readable summary.
3. **Active Selection (`activateAssetVersion`):** Verifies the version is in `ACTIVE`, `VALIDATED`, or `DEPRECATED` state, runs full `validateAssetIntegrity()` (blocking activation on any checksum mismatch or inspection failure), transitions status to `ACTIVE` if needed, materializes `versions/<semver>/` into the asset root under file lock, and updates `.ape/registry/assets-index.json`.
4. **Deprecation (`deprecateAsset`):** Transitions the active or specified version to `DEPRECATED` with `deprecationReason` and `deprecatedAt` while preserving the immutable version directory on disk (verifying scripts on disk are unmodified before updating the manifest).
5. **Rollback (`rollbackAssetVersion`):** Verifies the target version exists, is NOT in `BLOCKED`, `IMPORTED`, `DRAFT`, or `VALIDATING` state, and passes full `validateAssetIntegrity()`. Switches the materialized asset root and index `activeVersion` pointer back to `targetVersion` without mutating any immutable version directory.

---

## 6. Two Asset Origins & Script Import / Validation Guide

APE supports two distinct asset origins (`AssetOriginSchema`):

| Dimension                                | `ape-generated`                                                                             | `user-imported`                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Creation Path**                        | `saveAssetFromRecordPlay()` or `registerAsset({ source: 'record_and_play' \| 'compiled' })` | `PerformanceAssetImporter.importScriptFile()` (`source: 'imported'`)                        |
| **Initial Trust (`provenance.trusted`)** | `true`                                                                                      | `false`                                                                                     |
| **Initial Lifecycle State**              | `released` (`ACTIVE`) if replay-verified, else `draft` (`DRAFT`)                            | `IMPORTED` (or `BLOCKED` if `registerBlockedOnFailure: true` on non-secret critical issues) |
| **Auto-Execution**                       | Never                                                                                       | **Never** (`autoExecuted: false`)                                                           |
| **Import Approval Required**             | No                                                                                          | **Yes** — explicit `approve-import` (`approvedBy`) required before first execution          |

### 6.1 Static Inspection Pipeline (`inspectPerformanceScript`)

`PerformanceAssetImporter` inspects user-supplied scripts with **zero code execution** before staging them:

1. **File & Engine Pre-Checks (`inspectScriptFile`):**
   - Path validation (`resolveSafeScriptPath`, optional `allowedBaseDir` containment via `ensureSafeSubpath`, rejects NUL bytes).
   - Extension detection (`detectPerformanceScriptEngine`): `.jmx` -> `jmeter`; `.k6.js`, `.js`, `.mjs` -> `k6`.
   - Regular file check, maximum file size cap (**10 MiB** default `DEFAULT_MAX_SCRIPT_SIZE_BYTES`), and binary NUL-byte rejection.
   - SHA-256 checksum computation (**integrity only — never trust**).
2. **Embedded Secret Detection (Hard Reject):**
   - Runs `detectRawSecretsInText()`, `detectUnredactedSecrets()`, and `detectEngineSpecificSecrets()` (scans JMX `<stringProp name="HTTPSampler.password|Authorization.password|AuthManager.password|password">`, JMX `HeaderManager` `Authorization` headers, and k6 literal `Authorization: Bearer|Basic|Token ...` headers while allowing safe placeholders like `${var}`, `{{var}}`, `__ENV.*`, `process.env.*`, and `[REDACTED]`).
   - Any `RAW_SECRET_DETECTED` finding sets `riskLevel = 'critical'` and is **unconditionally rejected**—never persisted even when `registerBlockedOnFailure: true`.
3. **Syntax Validation (Zero Execution):**
   - **JMeter (`validateJmxXmlSyntax`):** Pure static XML tag-stack parser handling XML declarations, comments, CDATA, DOCTYPE, self-closing tags, quoted attributes, and mismatched/unclosed tags. Requires a single `<jmeterTestPlan>` root element plus `<TestPlan>` and `<hashTree>`.
   - **k6 (`validateK6ScriptSyntax`):** Rewrites top-level ESM `import`/`export` statements into classic JS syntax and parses via `new vm.Script(...)` (**compile-only — never calls `runInContext` / `runInThisContext` / `runInNewContext`**). Requires `export default` and emits a warning (`K6_MISSING_K6_IMPORT`) if no `k6` / `k6/*` import is present.
4. **Dangerous Construct & External Plugin Detection:**
   - **JMeter Errors (Blocked):**
     - `JMX_XML_ENTITY_INJECTION` (`<!ENTITY>` / XXE) — `critical`
     - `JMX_OS_PROCESS_SAMPLER` (`<SystemSampler>` / `OSProcessSampler`) — `critical`
     - `JMX_SHELL_EXEC` (`Runtime.getRuntime().exec` / `ProcessBuilder`) — `critical`
     - `JMX_BEANSHELL_EXEC` (`BeanShellSampler|PreProcessor|PostProcessor`) — `high`
   - **JMeter Warnings (Review Required):**
     - `JMX_JSR223_SCRIPTING` (`JSR223Sampler|PreProcessor|PostProcessor`) — `high`
     - `JMX_EXTERNAL_PLUGIN_DETECTED` (`kg.apc.jmeter.*`, `com.blazemeter.*`, `bzm-*`, `jp@gc`, `com.ubikingenierie.*`) — `high`
   - **k6 Errors (Blocked):**
     - `K6_DYNAMIC_EVAL` (`eval()`, `new Function()`, `Function()`) — `critical`
     - `K6_UNTRUSTED_REMOTE_IMPORT` (`import ... from 'http(s)://...'`) — `critical`
     - `K6_SENSITIVE_FILE_ACCESS` (`open('/etc/... | /proc/... | C:\Windows | ../')`) — `critical`
     - `K6_CHILD_PROCESS` (`child_process`, `k6/x/exec`, `exec.command()`) — `critical`
   - **k6 Warnings (Review Required):**
     - `K6_XK6_EXTENSION_DETECTED` (`k6/x/*` extensions other than `k6/x/exec`) — `high`
5. **Dependency Discovery & Path Containment:**
   - Discovers JMX `<CSVDataSet>` `filename`, `<IncludeController>` `includepath`, `<FileToSend>`/`File.path`, and k6 `open(...)` & relative `import` paths.
   - Rejects NUL/control chars, `file://` URIs, UNC paths (`\\...`), upward traversal (`..`), and absolute POSIX/Windows paths (`UNSAFE_DEPENDENCY_PATH`, `critical`). _(Exception: APE-generated `${__P(ape.csv.file,...)}` defaults strictly contained under `<workspaceRoot>/artifacts/` or `<workspaceRoot>/performance-tests/` are permitted for non-imported scripts.)_
   - Safe relative external dependencies in imported scripts raise a `high`-risk `EXTERNAL_DEPENDENCIES_DETECTED` warning for operator review.
6. **Target URL Extraction & Policy Inspection:**
   - Extracts URLs from JMX `HTTPSamplerProxy`/`ConfigTestElement` fields and literal `http(s)://` strings (ignoring XML namespace hosts like `www.w3.org` and k6 remote imports).
   - Blocks embedded URL credentials, cloud metadata hosts (`isCloudMetadataHost`), link-local addresses (`isLinkLocalAddress`), and SSRF-blocked URLs (`SSRF_TARGET_URL_BLOCKED`, `critical`).
   - When `PolicyEngine` is provided, flags hosts outside `allowedDomains` + `extraAllowedDomains` with `UNALLOWLISTED_TARGET_DOMAIN` (`warning`, `high` risk).
7. **Risk Classification & Quarantine:**
   - Assigns the highest observed risk level across `low | medium | high | critical` (imported scripts start at minimum `medium`).
   - Clean imports are registered in `IMPORTED` status (`trusted: false`, `requiresApproval: true`, `autoExecuted: false`).
8. **Explicit Import Approval (`approve-import`):**
   - `PerformanceAssetImporter.approveImport()` -> `PerformanceAssetRegistry.approveAssetImport()` refuses `BLOCKED` assets, verifies scripts on disk match manifest SHA-256 digests, re-runs full static inspection (blocking any `critical`, syntax, or unsafe path findings), records `importMetadata.importApproved = true`, `importApprovedBy`, `importApprovedAt`, and optional `importApprovalReason`, recomputes `manifestChecksum`, and transitions the version to `VALIDATED` (or `ACTIVE` when `activate: true`).

---

## 7. Reusable Workload Profiles & Runtime Parameterization

Default workload profiles generated by `buildDefaultWorkloadProfiles()` are saved as JSON files under `profiles/*.json` and applied at runtime **without mutating saved scripts**:

| Profile     | VUs    | Ramp-Up | Duration | Iterations    | Think Time / Jitter | Stages                      | `requiresApproval` |
| ----------- | ------ | ------- | -------- | ------------- | ------------------- | --------------------------- | ------------------ |
| `smoke`     | `1`    | `1s`    | `0s`     | `1`           | `50ms` / `10ms`     | _(none)_                    | `false`            |
| `load`      | `5`    | `2s`    | `0s`     | `2`           | `100ms` / `25ms`    | `2s->5`, `10s->5`, `2s->0`  | `true`             |
| `stress`    | `15`   | `3s`    | `0s`     | `2`           | `50ms` / `15ms`     | `3s->8`, `5s->15`, `2s->0`  | `true`             |
| `spike`     | `20`   | `1s`    | `0s`     | `1`           | `25ms` / `10ms`     | `1s->20`, `5s->20`, `1s->0` | `true`             |
| `endurance` | `5`    | `5s`    | `60s`    | _(scheduler)_ | `250ms` / `50ms`    | `5s->5`, `50s->5`, `5s->0`  | `true`             |
| `custom`    | caller | caller  | caller   | caller        | caller              | caller                      | `true` (default)   |

### Runtime Parameter Mapping (Zero Script Mutation)

- **JMeter (`-J` safe props / `-q 0o600` secret props):**
  - `ape.vu`, `ape.rampUpSeconds`, `ape.loops` (`-1` when scheduler active), `ape.scheduler`, `ape.durationSeconds`, `ape.thinkTimeMs`, `ape.thinkTimeJitterMs`, `ape.base.protocol`, `ape.base.host`, `ape.base.port`, plus ephemeral `ape.auth.username` / `ape.auth.password` / `ape.auth.token` (always routed via `-q` `0600` ephemeral properties file).
- **k6 (`__ENV` ephemeral process environment):**
  - `APE_BASE_URL`, `APE_VUS`, `APE_THINK_TIME_MS`, `APE_ITERATIONS`, `APE_DURATION`, `APE_RAMP_UP`, `APE_STAGES`, plus ephemeral `APE_AUTH_USERNAME` / `APE_AUTH_PASSWORD` / `APE_AUTH_TOKEN`.

---

## 8. Execution Guide: 20-Step Deterministic Pipeline (`PerformanceAssetExecutor` / Agent O)

`PerformanceAssetExecutor` (`packages/integrations/src/performance-asset-executor.ts`) executes saved assets through a hardened, deterministic **20-step pipeline** (surfaced to operators in Cursor/CLI as the 11-step user experience):

1. **Resolve Asset & Version:** Load `<assetId>` and optional `<version>` (defaulting to active version) via `PerformanceAssetRegistry.getAsset()`.
2. **Read Manifest:** Parse and Zod-validate `manifest.json` from the active root or immutable version directory.
3. **Enforce 7-State Lifecycle Gate:** Reject `DEPRECATED` (`asset_deprecated`), `BLOCKED` (`asset_blocked`), `IMPORTED` (`asset_import_approval_required`), and `DRAFT`/`VALIDATING` (`asset_not_executable_lifecycle`). Only `VALIDATED` and `ACTIVE` assets may proceed.
4. **Enforce Import Approval Gate:** For `user-imported` assets, require `importMetadata.importApproved === true` or `provenance.importApprovedBy` (fail-closed `asset_import_approval_required`).
5. **Verify Cryptographic Integrity & Inspection:** Run `validateAssetIntegrity()`—verifies `manifestChecksum`, every script SHA-256, every dependency SHA-256, secret hygiene, static inspection, and engine compatibility. Fails closed on any tampering.
6. **Verify Engine Compatibility:** Resolve target engine (`jmeter` or `k6`) and confirm the manifest contains a matching script entry within `versionDir`.
7. **Resolve Workload Profile:** Load the named profile (`smoke`, `load`, `stress`, `spike`, `endurance`, or `custom`) and merge any caller `customProfile` overrides validated via `AssetWorkloadProfileSchema`.
8. **Resolve Target Environment & URL:** Look up `environment` (or `defaultEnvironment`), apply optional `targetUrlOverride`, and sanitize the URL via `redactUrl()`.
9. **Authorize Target URL + Async DNS SSRF Check:** Call `PolicyEngine.assertNetworkRequestAllowedAsync()`—validates allowlist, ports, cloud metadata, link-local, and live DNS resolution to block DNS rebinding with **zero hostname self-allowlisting**.
10. **Validate Replay Evidence & Freshness:** For non-smoke workloads (`profile !== 'smoke'`, `vus > 1`, or `environment === 'production'`), verify `validation.replayVerified === true` and `ageHours <= maxReplayAgeHours`.
11. **Resolve Ephemeral Vault Credentials:** If `envConfig.authVaultRef` is configured, resolve `.username`, `.password`, and token refs via `LocalSecretProvider` (local vault first, env fallback) strictly into ephemeral in-memory maps—never persisted to disk.
12. **Build Sanitized Execution Plan:** Construct `AssetExecutionPlan` and `sanitizedExecutionConfig` with all sensitive keys redacted (`[REDACTED]`) and verified via `assertNoRawSecretsInSerializedData()`.
13. **Enforce Fail-Closed Approval Gate & Checkpoint:** If `requiresApproval` (`load`, `stress`, `spike`, `endurance`, `production`, user-imported, or `profile.requiresApproval`/`manifest.requiresApproval`) and caller did not supply both `approve: true` and non-empty `approvedBy`:
    - Create `artifacts/runs/<asset-id>/<run-id>/`, write `manifest-snapshot.json`, `selected-profile.json`, `execution-config.json`, secret-free `checkpoint.json` (`status: 'awaiting_approval'`), `execution.json` (`status: 'awaiting_approval'`), and `checksums.json`.
    - Log `asset.execute.blocked_approval` to `TamperEvidentAuditLogger`, emit `asset_approval_required`, and throw `PolicyViolationError('approval_required', { requiresApproval: true, runId, approvalRequestId })`.
14. **Validate Load Safety Bounds & Record Approval Audit:** Call `PolicyEngine.assertLoadTestWithinSafetyBounds()` and record `asset.execute.approved` in `TamperEvidentAuditLogger` (capturing `auditEntryId`).
15. **Initialize Run Directory & Active Tracking:** Persist pre-execution snapshots and `running` `execution.json`, register an `AbortController` in `activeRuns` (wired to external `abortSignal`), and emit `asset_execution_started`.
16. **Engine Availability & Version Preflight:** Probe local JMeter or k6 binary via `probeLocalEngineAvailability()` (recording exact `engineVersion` and emitting `asset_execution_progress`).
17. **Execute Saved Script Directly & Collect Telemetry:**
    - Run `LocalJMeterExecutionAdapter` (`-n -t <script> -l <jtl> -j .raw-jmeter.log -J... -q .ephemeral-secrets-*.properties`) or `LocalK6ExecutionAdapter` (`k6 run --out json=... <script>` with `ephemeralEnv`).
    - Stream redacted logs and progress events; clean up ephemeral `-q` secret properties and `.raw-jmeter.log` in `finally`; parse JTL/NDJSON into `ExecutionResultSummary`.
    - On failure or cancellation, persist redacted `engine.log`, terminal `failed`/`cancelled` `execution.json`, and `checksums.json`.
18. **Baseline Comparison:** Compare metrics against the most recent completed run for `<assetId>` (`computeBaselineComparison` -> `compareAgainstBaseline`), yielding `status: 'no_baseline' | 'improved' | 'stable' | 'regressed'`, percentage deltas (`p95DeltaPct`, `p99DeltaPct`, `errorRateDeltaPct`, `rpsDeltaPct`), and `regressionFlags`.
19. **Generate Consolidated Reports:** Build `ConsolidatedPerformanceReport` (`buildConsolidatedPerformanceReport`) and Markdown (`renderConsolidatedReportMarkdown`) plus `report/performance-analysis.json` and `report/baseline-comparison.json`.
20. **Seal Immutable Artifacts & Checksums:** Compute SHA-256 digests for every run file, validate `AssetRunRecord` via `assertNoRawSecretsInSerializedData()`, persist immutable `execution.json` and `checksums.json`, and emit `asset_execution_completed`.

### 8.1 Execution Independence Guarantee

Every `AssetRunRecord` permanently attests execution independence via literal-false Zod fields:

```json
"executionIndependence": {
  "browserSessionUsed": false,
  "recordingActive": false,
  "egoLiteInvoked": false,
  "journeyReconstructed": false,
  "aiProviderRequired": false
}
```

### 8.2 Pause / Resume & Cancellation Flows

- **Resume (`resumeRun`):** Loads `execution.json` (must be `awaiting_approval`) and `checkpoint.json` (must be `awaiting_approval` and match `runId`), requires `approved: true` and non-empty `approvedBy`, marks the checkpoint `resumed`, emits `asset_execution_resumed`, and re-enters the full 20-step pipeline (`executeAssetInternal`) preserving `runId`, `approvalRequestId`, `resumedAt`, and `resumedBy` while re-verifying all integrity, SSRF, and safety-bound checks.
- **Cancel (`cancelRun`):** Aborts the active `AbortController` if the run is currently executing (terminating the JMeter/k6 subprocess tree), refuses cancelling terminal states (`completed`, `failed`, `rejected`), updates `execution.json` and `checkpoint.json` to `cancelled` with `cancelledAt`/`cancelledBy`/`cancellationReason`, logs `asset.execute.cancelled` in `TamperEvidentAuditLogger`, and emits `asset_execution_cancelled`.
