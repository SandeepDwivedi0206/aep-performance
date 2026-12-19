# APE RQS-1 — Security and Operations Qualification Report

- **Qualification Track:** Agent 5 — Security, Recovery, and Operations Qualification (RQS-1)
- **Date:** 2026-12-18
- **Runtime Environment:** Windows (`win32`), Node.js `v25.2.1`, compiled workspace packages (`packages/*/dist/` and `apps/cli/dist/bin.js`, CLI `v0.1.0`, schema `v1.0.0`)
- **Isolation Guarantee:** All empirical tests ran exclusively in ephemeral `%TEMP%\ape-rqs1-a5-secops-*` workspaces against compiled `dist/` outputs and were cleaned up upon completion. Zero repository source files, `.ape/` state, or `artifacts/` were modified.
- **Overall Qualification Status:** **FAIL (4 Release-Blocking Defects Found)**

---

## 1. Executive Summary & Scorecard

Classification legend:

- `LIVE PASS`: Verified against a live external target/binary/service.
- `OFFLINE PASS`: Verified empirically offline against compiled `dist/` packages and CLI in isolated temp workspaces.
- `BLOCKED`: Could not execute due to missing prerequisite/environment.
- `FAIL`: Empirical reproduction demonstrated broken security invariant, recovery failure, or operational defect.
- `NOT APPLICABLE`: Out of scope for the runtime configuration.

| Pillar                           | Total Checks | OFFLINE PASS | LIVE PASS |   FAIL | BLOCKED |                                   Release Blockers |
| -------------------------------- | -----------: | -----------: | --------: | -----: | ------: | -------------------------------------------------: |
| **Security**                     |           18 |           14 |         0 |      4 |       0 |                     2 (`DEF-A5-002`, `DEF-A5-003`) |
| **Recovery**                     |           10 |            6 |         0 |      4 |       0 |                     2 (`DEF-A5-001`, `DEF-A5-004`) |
| **CLI Diagnostics & Operations** |            7 |            4 |         0 |      3 |       0 |         0 _(shares `DEF-A5-001` via `ape doctor`)_ |
| **Total**                        |       **35** |       **24** |     **0** | **11** |   **0** | **4 distinct release blockers (10 total defects)** |

### Key Findings

- **Strong Core Controls:** Standard SSRF rules (14 cloud metadata encodings, 15 private/loopback/IPv6 ranges, 6 non-HTTP schemes, embedded URL credentials), wildcard domain allowlists, `SafeIdentifierSchema`, `ensureSafeSubpath`, `TamperEvidentAuditLogger` hash chaining & single-byte tamper detection, SHA-256 artifact verification, approval gates (load execution, mutating browser, adaptive workload step-up), `MAX_BROWSER_DISCOVERY_PAGES=25`, `maxConcurrentExecutions` (`1..8`), cross-instance orchestration checkpoint resume, cancellation races (`cancelRun` / `cancelOrchestration`), partial `.tmp` file resilience, and a full 19-step pure-offline CLI workflow all achieved `OFFLINE PASS`.
- **Release-Blocking Gaps:** Four high-severity defects were empirically reproduced:
  1. `validateWorkspaceCheckpoints()` only scans flat `.json` files in `.ape/state/checkpoints/`, completely missing nested `<taskId>/chk-*.json` checkpoints written by `CheckpointManager` — causing `ape doctor --json` to report `healthy: true` (exit `0`) even when a real checkpoint is corrupted and crashes resume (`DEF-A5-001`).
  2. Trailing-dot FQDNs (e.g., `http://metadata.google.internal./computeMetadata/v1/`) bypass `isCloudMetadataHost()` when allowlisted (`DEF-A5-002`).
  3. `restoreWorkspaceBackup()` does not exclude `.ape/.secrets.local.json` and does not restrict restored entries to `.ape/` and `artifacts/`, allowing a crafted valid-SHA-256 backup to overwrite local secrets or arbitrary workspace files (`DEF-A5-003`).
  4. `ExecutionRunRecord.artifactManifest[].filePath` (and script manifests) persist machine-specific absolute paths, causing `verifyRunArtifactIntegrity()` and `ape results <runId> --verify` to fail after backup/restore into a moved or disaster-recovery workspace (`DEF-A5-004`).

---

## 2. Security Qualification Matrix

| Check ID  | Qualification Area                                                                                           | Classification              | Empirical Evidence                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SEC-01`  | Cloud metadata SSRF protection even when allowlisted                                                         | `OFFLINE PASS`              | All 14 targets blocked (`allowed: false, blockedBySsrf: true`): `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`, `metadata.goog`, `metadata`, `[fd00:ec2::254]`, `instance-data`, `[::ffff:169.254.169.254]`, `[::ffff:a9fe:a9fe]`, `2852039166`, `0xa9fea9fe`, `0251.0376.0251.0376`, `169.254.43518`.                                                 |
| `SEC-01b` | Trailing-dot FQDN cloud metadata bypass probe                                                                | `FAIL`                      | `validateTargetUrlSafety('http://metadata.google.internal./computeMetadata/v1/', ['metadata.google.internal.'])`, `http://metadata.goog./`, and `http://instance-data./` returned `allowed: true, blockedBySsrf: false`. See `DEF-A5-002`.                                                                                                                                                |
| `SEC-01c` | Expanded IPv6-mapped IPv4 & alternate IPv6 IMDS forms                                                        | `OFFLINE PASS`              | Blocked `[0:0:0:0:0:ffff:169.254.169.254]`, `[0000:...:ffff:a9fe:a9fe]`, `[fd00:0ec2:0000:...:0254]`, and unallowlisted `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, `[::ffff:10.0.0.1]`, `[::ffff:192.168.1.1]`.                                                                                                                                                                             |
| `SEC-02a` | Obfuscated IPv4 URLs (hex, decimal, octal, shorthand) via `validateTargetUrlSafety`                          | `OFFLINE PASS`              | All 9 obfuscated URLs (`0x7f000001`, `0x7f.0x0.0x0.0x1`, `2130706433`, `0177.0.0.1`, `017700000001`, `127.1`, `127.0.1`, `10.1`, `0xc0a80101`) blocked with `blockedBySsrf: true` even when canonical IP is allowlisted.                                                                                                                                                                  |
| `SEC-02b` | Bare-host obfuscated IPv4 via `PolicyEngine.isDomainAllowed`                                                 | `FAIL`                      | `PolicyEngine.isDomainAllowed('0x7f000001')`, `isDomainAllowed('2130706433')`, and `isDomainAllowed('0177.0.0.1')` all returned `true` when `127.0.0.1` is in `allowedDomains`. See `DEF-A5-005`.                                                                                                                                                                                         |
| `SEC-03`  | Private networks, non-HTTP schemes, embedded credentials                                                     | `OFFLINE PASS`              | All 15 private/loopback/IPv6 ranges (`127.0.0.1`, `localhost`, `sub.localhost`, `0.0.0.0`, `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`, `::1`, `::`, `fe80::1`, `fc00::1`, `fd12::1`), 6 non-HTTP schemes (`file:`, `ftp:`, `gopher:`, `javascript:`, `data:`, `ws:`), and 3 embedded-credential URL forms blocked (`blockedBySsrf: true`), with clean `reason` strings. |
| `SEC-04`  | Target authorization & wildcard domain allowlists                                                            | `OFFLINE PASS`              | `*.staging.acme.test` allowed `sub.staging.acme.test` and `a.b.staging.acme.test`; rejected apex `staging.acme.test`, `evilstaging.acme.test`, `staging.acme.test.evil.org`, and bare `*` / `*.`. `PolicyEngine.assertNetworkRequestAllowed` blocked unauthorized hosts (`allowed_domains`) and unapproved `POST` (`read_only_by_default`), permitting `POST` with `approvedBy`.          |
| `SEC-05a` | Secret redaction (headers, URLs, nested JSON, Bearer/Basic/JWT/AWS/PEM, known secrets)                       | `OFFLINE PASS`              | `redactHeaders` (7 redacted), `redactUrl` (4 redacted: user/pass + sensitive query keys while preserving `page=2`), `redactUnknownValue` (6 redacted across nested objects/arrays), and `redactSensitiveText` (7 redacted: Bearer, Basic, JWT, `AKIA...`, PEM private key, inline `password=`, known secret) all yielded `detectUnredactedSecrets(...) === []`.                           |
| `SEC-05b` | URL query-value/fragment redaction & error `details` credential hygiene                                      | `FAIL`                      | `redactUrl` left JWT/AWS values in non-sensitive query keys and `#access_token=...` fragments unredacted; `PolicyViolationError.details` in `PolicyEngine.assertNetworkRequestAllowed` and `ApplicationRegistry.registerApplication` retained raw embedded URL credentials. See `DEF-A5-006`.                                                                                             |
| `SEC-06a` | Local `.ape/.secrets.local.json` excluded from `createWorkspaceBackup`                                       | `OFFLINE PASS`              | Verified `.ape/.secrets.local.json` omitted from `backup-manifest.json`, absent from `backup/files/.ape/`, and absent after clean restore.                                                                                                                                                                                                                                                |
| `SEC-06b` | `restoreWorkspaceBackup` exclusion of `.secrets.local.json` & directory scope                                | `FAIL`                      | Crafted valid-SHA-256 backup containing `.ape/.secrets.local.json` and `outside-escape.js` was accepted and written into target workspace (`restoredFiles: 2`). See `DEF-A5-003`.                                                                                                                                                                                                         |
| `SEC-07`  | Safe filesystem paths (`ensureSafeSubpath`, source scan, backup traversal)                                   | `OFFLINE PASS`              | `ensureSafeSubpath` rejected all 5 traversal/absolute/sibling-prefix vectors (`ValidationError`); `scanSourceCodeIntelligence` rejected `../outside` and sibling-prefix traversal (`ValidationError`); `verifyWorkspaceBackup` rejected all 4 manifest traversal paths (`../escape.txt`, `a/../../escape.txt`, `/etc/passwd`, `C:/Windows/win.ini`) with `PATH_TRAVERSAL_BLOCKED`.        |
| `SEC-08`  | Identifier validation (`SafeIdentifierSchema`)                                                               | `OFFLINE PASS`              | Accepted all 5 valid forms (`_global`, `app-1`, `my.app_01`, `A`, 128-char ID); rejected all 13 invalid forms (empty, `..`, `../etc`, `a/b`, `a\b`, `a..b`, `-bad`, `.hidden`, `_other`, spaces, 129 chars, null byte, colon).                                                                                                                                                            |
| `SEC-09`  | Plugin registration security (`AdapterPluginRegistry`)                                                       | `OFFLINE PASS` _(advisory)_ | 7 default adapters loaded (`deterministic-dev-planner` flagged `isDeterministicTestAdapter: true`); rejected path-traversal `id: "../evil-plugin"` and invalid `kind: "shell_exec"`. **Hardening note:** `register()` does not enforce the JSDoc prohibition on IDE-assistant LLM providers (`cursor-ide` accepted) nor prevent silent overwrite of existing plugin IDs.                  |
| `SEC-10`  | Browser authorization & resource limits (`MAX_BROWSER_DISCOVERY_PAGES=25`, `maxConcurrentExecutions` `1..8`) | `OFFLINE PASS`              | Verified `MAX_BROWSER_DISCOVERY_PAGES === 25`, `MAX_BROWSER_DISCOVERY_INTERACTIONS === 50`; `maxPages: 26`, `maxPages: 0`, `maxInteractions: 51` threw `ValidationError`; unauthorized `startUrl` threw `PolicyViolationError`; `maxConcurrentExecutions` rejected `0, -1, 9, 1.5, NaN` and accepted `1..8`; 4 parallel runs under cap `2` measured `peakConcurrentObserved === 2`.       |
| `SEC-11`  | Approval gates (load execution, mutating browser, adaptive workload increase)                                | `OFFLINE PASS`              | Unapproved `submitRun`, `allowStateChanges: true` browser exploration, adaptive load step-up (`headroomPct: 60`), and `affectsProductionSettings: true` all threw `PolicyViolationError` with `requiresApproval: true`; supplying `approvedBy` authorized execution and updated recommendation status to `approved`.                                                                      |
| `SEC-12`  | Audit log hash chain (`TamperEvidentAuditLogger`), redaction & single-byte tamper detection                  | `OFFLINE PASS`              | Redacted raw `password` and `Bearer` token before writing; valid 3-entry chain verified (`entriesChecked: 3`); single-byte edit on entry 2 detected (`tamperedSequence: 2`); deletion of entry 1 detected (`tamperedSequence: 1`); reordering entries 2 & 3 detected (`tamperedSequence: 2`).                                                                                             |
| `SEC-13`  | Artifact SHA-256 verification & tamper detection                                                             | `OFFLINE PASS`              | `verifyRunArtifactIntegrity` passed on all 3 artifacts (`checked: 3, mismatches: []`); 1-byte append to `result-summary.json` flagged SHA-256 mismatch (`valid: false, mismatches: 1`); deleting `k6-results.ndjson` flagged missing file (`valid: false, mismatches: 2`).                                                                                                                |

---

## 3. Recovery Qualification Matrix

| Check ID  | Qualification Area                                                                | Classification | Empirical Evidence                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | --------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REC-01`  | Orchestration interruption & cross-instance checkpoint recovery                   | `OFFLINE PASS` | Fresh `MasterSupervisor` + `TaskStateManager` resumed `orch-crash-1`: completed `task-done-1` was NOT re-executed (`t1ReExecutedCount: 0`); interrupted `task-crashed-2` received `resumeCheckpoint` (`chk-1797584545093-0001`, `state.cursor === 42`), emitted `task_recovered`, and completed. Attempt-exhausted running task transitioned to `failed`.                                                 |
| `REC-02`  | Execution interruption (`recoverInterruptedRuns`)                                 | `FAIL`         | Orphaned `running` run (`run-orphan-run1`) transitioned to `interrupted`, **but** orphaned `queued` run (`run-orphan-que1`) was skipped and remained stuck in `queued`, even though `validateWorkspaceCheckpoints` flagged both and `APE_OPERATOR_GUIDE.md:41` claims both `running`/`queued` are recovered. See `DEF-A5-007`.                                                                            |
| `REC-03a` | Checkpoint validation — flat `.json` layout                                       | `OFFLINE PASS` | Flat `.ape/state/checkpoints/chk-flat-1.json` counted (`checkedOrchestrationCheckpoints: 1`) and corruption flagged (`resumeSafe: false`, `CORRUPTED_CHECKPOINT`).                                                                                                                                                                                                                                        |
| `REC-03b` | Checkpoint validation — nested `<taskId>/chk-*.json` layout (`CheckpointManager`) | `FAIL`         | Real checkpoint written by `CheckpointManager.saveCheckpoint()` under `.ape/state/checkpoints/task-nested-1/chk-*.json` was completely missed (`checkedOrchestrationCheckpoints: 0`); after corrupting the file, `validateWorkspaceCheckpoints()` still reported `resumeSafe: true, issues: []`, while `CheckpointManager.getLatestCheckpoint()` threw `StorageCorruptionError`. See `DEF-A5-001`.        |
| `REC-04a` | `IdempotencyLedger` sequential duplicate suppression, failure retry, invalid key  | `OFFLINE PASS` | Duplicate sequential call suppressed (`executed: false`, `count: 1`); failed action allowed subsequent retry to succeed (`count: 2`); traversal key `../evil` rejected.                                                                                                                                                                                                                                   |
| `REC-04b` | `IdempotencyLedger` concurrent duplicate request race                             | `FAIL`         | Two simultaneous `executeIdempotent()` calls with identical key `action-concurrent-1` both executed `action()` (`concurrentExecs: 2`, `executed: [true, true]`). See `DEF-A5-008`.                                                                                                                                                                                                                        |
| `REC-05`  | Cancellation races (`cancelRun`, `cancelOrchestration`)                           | `OFFLINE PASS` | Dual concurrent `cancelRun()` during in-flight deterministic run settled cleanly to persisted `status: 'cancelled'`. Dual concurrent `cancelOrchestration()` during active agent execution settled to `status: 'cancelled'`, recorded exactly 1 `objective_cancelled` event, and released agent reservation (`availability: 'available'`).                                                                |
| `REC-06a` | Backup creation, verification, tampered backup rejection, & clean restore         | `OFFLINE PASS` | Clean backup verified (`fileCount: 4`); 1-byte file tamper and 1-byte manifest tamper both rejected by `verifyWorkspaceBackup` (`valid: false`) and `restoreWorkspaceBackup` (`BACKUP_INTEGRITY_FAILED`); clean restore into isolated workspace preserved memory records and audit log.                                                                                                                   |
| `REC-06b` | Restored `artifactManifest` paths in moved/DR workspace                           | `FAIL`         | After backup+restore from `wsA` to `wsB` and deleting `wsA`, `verifyRunArtifactIntegrity(runId)` in `wsB` failed (`valid: false`) with 3 `file missing` errors pointing to deleted `wsA` absolute paths. See `DEF-A5-004`.                                                                                                                                                                                |
| `REC-07`  | Recovery after partial `.tmp` artifact writes                                     | `OFFLINE PASS` | Planted 4 truncated `*.tmp` files across `.ape/memory/`, `.ape/state/tasks/`, `.ape/state/checkpoints/<taskId>/`, and `.ape/state/executions/`. All readers (`LocalMemoryManager.inspect`, `TaskStateManager.inspectTasks`, `CheckpointManager.listCheckpoints`, `ExecutionOrchestrator.listRuns`, `validateWorkspaceCheckpoints`, `validateWorkspaceSchemas`) ignored `.tmp` files and remained healthy. |

---

## 4. CLI Diagnostics & Offline Operation Matrix

| Check ID  | Qualification Area                                                             | Classification                      | Empirical Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPS-01a` | `ape doctor --json` on clean isolated workspace                                | `OFFLINE PASS`                      | Exit `0`, `healthy: true`, all 9 checks `ok` (`agent_registry`: `"25 registered agent(s) validated"`).                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `OPS-01b` | `ape doctor --json` on corrupted workspaces                                    | `FAIL`                              | Correctly returned exit `1` (`healthy: false`) for corrupted memory, corrupted task, tampered audit log, schema `99.0.0`, and corrupted policy JSON. **However**, for a schema-invalid nested checkpoint (`{"schemaVersion":"1.0.0","corrupted":true}` written under `.ape/state/checkpoints/<taskId>/`), `ape doctor --json` returned **exit `0`, `healthy: true`** (`checkpoint_readiness: ok, checkpoints=0`; `schema_compatibility: ok`) even though `CheckpointManager` throws `StorageCorruptionError`. Linked to `DEF-A5-001`. |
| `OPS-02`  | CLI `--help`, unknown command, missing argument exit codes                     | `FAIL`                              | `--help` (`0`), `--version` (`0`), no-args (`2`), unknown command (`2`), and P2/P3/P5/P6 missing args (`2`) passed. All 4 P7 commands (`baseline set`, `analyze`, `compare`, `report`) returned exit `1` instead of `EXIT_USAGE_ERROR` (`2`) on missing arguments. See `DEF-A5-010`.                                                                                                                                                                                                                                                  |
| `OPS-03`  | Missing binary & missing credential diagnostics                                | `OFFLINE PASS` _(see `DEF-A5-009`)_ | Missing `k6`/`jmeter` binaries failed cleanly with `"not found in PATH"`; missing `ego-lite` & `playwright` threw `INTEGRATION_UNAVAILABLE`; missing BlazeMeter/Datadog credentials returned actionable errors (`INTEGRATION_UNAVAILABLE` / `MISSING_CREDENTIALS`) with zero secret leakage; offline BlazeMeter & Datadog failed closed without network calls. _(Note: `ego-lite` & `playwright` error hints suggest invalid `--engine deterministic` — tracked in `DEF-A5-009`.)_                                                    |
| `OPS-04`  | Schema version compatibility (`1.0.0` vs `1.2.0` vs `99.0.0` vs invalid JSON)  | `OFFLINE PASS`                      | `1.0.0` compatible (`true`); minor bump `1.2.0` compatible (`true`); major bump `99.0.0` rejected (`compatible: false`, `foundVersion: "99.0.0"`); broken JSON rejected (`compatible: false`, `foundVersion: "invalid-json"`).                                                                                                                                                                                                                                                                                                        |
| `OPS-05`  | Pure offline end-to-end CLI workflow                                           | `OFFLINE PASS`                      | All 19 CLI steps (`init` -> `doctor` -> `app add` -> `discover` -> `explore` -> `journey analyze/inspect/validate` -> `workload create/validate` -> `generate` -> `validate` -> `run --mode deterministic --approved-by qa-op` -> `results --verify` -> `baseline set` -> `analyze` -> `report` -> `orchestrate` -> `doctor`) succeeded with exit `0` and broken proxy vars (`HTTP_PROXY=http://127.0.0.1:1`), ending `healthy: true`.                                                                                                |
| `OPS-06`  | CLI flags cross-check against `APE_CLI_REFERENCE.md` & `APE_OPERATOR_GUIDE.md` | `FAIL`                              | 6 empirical CLI doc/hint mismatches reproduced across `app add`, `explore`, `journey inspect/validate`, `workload validate`, `run`, and browser error hints. See `DEF-A5-009`.                                                                                                                                                                                                                                                                                                                                                        |

---

## 5. Defect Register & Exact Reproductions

### `DEF-A5-001` — `validateWorkspaceCheckpoints()` Blind to Nested `<taskId>/chk-*.json` Checkpoints Written by `CheckpointManager`

- **Severity:** High | **Release Blocker:** `true`
- **Location:** `packages/orchestrator/recovery/adaptive-recovery-service.ts:76-97` vs `packages/orchestrator/recovery/checkpoint-manager.ts:44`
- **Details:** `CheckpointManager.saveCheckpoint()` persists checkpoints at `.ape/state/checkpoints/<taskId>/<checkpointId>.json`. `validateWorkspaceCheckpoints()` executes `(await readdir(cpDir)).filter((f) => f.endsWith('.json'))` without recursing into `<taskId>` directories.
- **Empirical Reproduction:**
  1. Initialize isolated workspace (`ape init`) and save a checkpoint via `CheckpointManager.saveCheckpoint({ taskId: 'task-doc-2', attempt: 1, stepName: 's1', state: { a: 1 } })`.
  2. Overwrite `.ape/state/checkpoints/task-doc-2/chk-*.json` with `{"schemaVersion":"1.0.0","corrupted":true}`.
  3. Run `validateWorkspaceCheckpoints(ws)` -> returns `{ checkedOrchestrationCheckpoints: 0, issues: [], resumeSafe: true }`.
  4. Run `ape doctor --json` -> exits `0` with `"healthy": true`, `checkpoint_readiness: "resumeSafe=true, checkpoints=0"`.
  5. Run `CheckpointManager.getLatestCheckpoint('task-doc-2')` -> throws `StorageCorruptionError` (`APE_STORAGE_CORRUPTION`).
- **Remediation:** Recursively walk `.ape/state/checkpoints/` (both flat legacy `.json` and nested `<taskId>/*.json`) in `validateWorkspaceCheckpoints()`.

### `DEF-A5-002` — Trailing-Dot FQDN Bypass of Cloud Metadata SSRF Blocklist

- **Severity:** High | **Release Blocker:** `true`
- **Location:** `packages/policy/src/security-controls.ts:176-205`
- **Details:** `isCloudMetadataHost()` and `isPrivateOrReservedHost()` do not strip trailing DNS root dots (`.`) before checking `CLOUD_METADATA_HOSTS` or `localhost`.
- **Empirical Reproduction:**
  - `validateTargetUrlSafety('http://metadata.google.internal./computeMetadata/v1/', ['metadata.google.internal.'])` -> `{ allowed: true, hostname: 'metadata.google.internal.', blockedBySsrf: false }`.
  - Same bypass reproduced for `http://metadata.goog./` and `http://instance-data./` (and `*.google.internal.`).
- **Remediation:** Normalize hostnames via `.replace(/\.+$/, '')` in `isCloudMetadataHost()`, `isPrivateOrReservedHost()`, and `validateTargetUrlSafety()` prior to blocklist and allowlist evaluation.

### `DEF-A5-003` — `restoreWorkspaceBackup()` Restores Crafted `.secrets.local.json` and Arbitrary Files Outside `.ape/` & `artifacts/`

- **Severity:** High | **Release Blocker:** `true`
- **Location:** `packages/integrations/src/enterprise-hardening.ts:315-339` (compare line `187` in `collectFilesRecursive`)
- **Details:** `createWorkspaceBackup()` only collects `.ape/` and `artifacts/` and excludes `.secrets.local.json`. However, `restoreWorkspaceBackup()` copies every manifest entry that stays inside `targetWorkspaceRoot` without rejecting `.secrets.local.json` or enforcing a `.ape/` / `artifacts/` path prefix.
- **Empirical Reproduction:**
  1. Craft a backup directory containing `files/.ape/.secrets.local.json` and `files/outside-escape.js` with matching SHA-256 digests and manifest hash.
  2. Call `restoreWorkspaceBackup(backupDir, targetWs)` -> succeeds (`restoredFiles: 2`), writing both `.ape/.secrets.local.json` and `outside-escape.js` into `targetWs`.
- **Remediation:** In both `verifyWorkspaceBackup()` and `restoreWorkspaceBackup()`, reject any entry whose basename is `.secrets.local.json` or whose normalized POSIX path does not start with `.ape/` or `artifacts/`.

### `DEF-A5-004` — Absolute Path Pinning Breaks Restored `artifactManifest` & Script Verification in Moved/DR Workspaces

- **Severity:** High | **Release Blocker:** `true`
- **Location:** `packages/integrations/src/execution-engine.ts:794,809,898,900,1039-1050`; `packages/integrations/src/script-generation.ts:749`; `apps/cli/src/commands/p5-commands.ts:299`
- **Details:** `ExecutionRunRecord.artifactManifest[].filePath`, `scriptPath`, `rawResultFile`, and `GeneratedScriptArtifact.filePath` store absolute paths from the originating workspace. Restoring a backup into a new workspace path breaks verification once the source workspace is moved/deleted — and silently hashes the old workspace's files if it still exists on disk.
- **Empirical Reproduction:**
  1. Run a deterministic k6 execution in `wsA` using a script under `wsA/artifacts/app1/scripts/k6/v1/j1.wl1.js`.
  2. Call `createWorkspaceBackup(wsA, bkpDir)` and `restoreWorkspaceBackup(bkpDir, wsB)`.
  3. Delete `wsA` (simulating DR restore on another host/path).
  4. Call `new ExecutionOrchestrator({ workspaceRoot: wsB, policyEngine }).verifyRunArtifactIntegrity(runId)` -> returns `{ valid: false, checked: 3, mismatches: ["script: file missing at <wsA>/...", "raw_results: file missing at <wsA>/...", "result_summary: file missing at <wsA>/..."] }`.
- **Remediation:** Persist workspace-relative POSIX paths (or resolve relative to `this.workspaceRoot` via `ensureSafeSubpath` during verification/validation, with backward-compatible fallback only within `workspaceRoot`).

### `DEF-A5-005` — `PolicyEngine.isDomainAllowed()` Bare-Host Obfuscated IPv4 Bypass

- **Severity:** Medium | **Release Blocker:** `false`
- **Location:** `packages/policy/src/policy-engine.ts:87-118,349-370`
- **Details:** For inputs without `://`, `isDomainAllowed()` calls `extractHostname()`, which parses `new URL('https://' + trimmed)` — letting WHATWG URL normalize hex/decimal/octal IPv4 into `127.0.0.1` before allowlist comparison, bypassing `validateTargetUrlSafety()`'s obfuscated-IP rejection.
- **Empirical Reproduction:** With default `PolicyEngine({ allowedDomains: ['127.0.0.1', 'example.com'] })`, `isDomainAllowed('0x7f000001')`, `isDomainAllowed('2130706433')`, and `isDomainAllowed('0177.0.0.1')` all return `true`.
- **Remediation:** Delegate bare-host checks in `isDomainAllowed()` through `validateTargetUrlSafety(\`https://${trimmed}\`, candidates)` (after rejecting any scheme/path) so raw-authority obfuscation checks always execute.

### `DEF-A5-006` — `redactUrl()` Misses Query-Value/Fragment Secrets & `PolicyViolationError.details` Retains Raw Embedded URL Credentials

- **Severity:** Medium | **Release Blocker:** `false`
- **Location:** `packages/policy/src/security-controls.ts:395-419`; `packages/policy/src/policy-engine.ts:329`; `packages/integrations/src/application-registry.ts:152`
- **Details:** `redactUrl()` scrubs `username`, `password`, and sensitive query keys, but does not run `redactSensitiveText()` over non-sensitive query values or URL fragments (`#...`). Separately, `PolicyEngine.assertNetworkRequestAllowed()` and `ApplicationRegistry.registerApplication()` put raw unredacted URLs into `PolicyViolationError.details`.
- **Empirical Reproduction:**
  - `redactUrl('https://api.example.com/cb?state=<JWT>&q=AKIAIOSFODNN7EXAMPLE#access_token=fragSecret999')` returns the JWT, AWS key, and `#access_token=fragSecret999` intact.
  - `PolicyEngine.assertNetworkRequestAllowed({ url: 'https://admin:LeakedPass99@example.com/api' })` throws `PolicyViolationError` whose `details.url` contains `LeakedPass99`.
- **Remediation:** Run `redactSensitiveText()` on query values and redact/scrub URL fragments in `redactUrl()`; pass `redactUrl(url).value` into `PolicyViolationError.details`.

### `DEF-A5-007` — `ExecutionOrchestrator.recoverInterruptedRuns()` Leaves Orphaned `queued` Runs Unrecovered

- **Severity:** Medium | **Release Blocker:** `false`
- **Location:** `packages/integrations/src/execution-engine.ts:1062` (vs `packages/orchestrator/recovery/adaptive-recovery-service.ts:150` and `docs/operations/APE_OPERATOR_GUIDE.md:41`)
- **Details:** `recoverInterruptedRuns()` checks `if (run.status === 'running' && !this.abortControllers.has(run.runId))`, omitting `run.status === 'queued'`.
- **Empirical Reproduction:** Create orphaned `run-orphan-run1` (`status: 'running'`) and `run-orphan-que1` (`status: 'queued'`). `validateWorkspaceCheckpoints()` reports `interruptedRunIds: ['run-orphan-que1', 'run-orphan-run1']`. `recoverInterruptedRuns()` transitions only `run-orphan-run1`; `run-orphan-que1` stays `'queued'` and remains flagged in `validateWorkspaceCheckpoints()` and `ape doctor`.
- **Remediation:** Include `run.status === 'queued'` alongside `run.status === 'running'` when `!this.abortControllers.has(run.runId)`.

### `DEF-A5-008` — `IdempotencyLedger.executeIdempotent()` Concurrent Duplicate Race Condition

- **Severity:** Medium | **Release Blocker:** `false`
- **Location:** `packages/orchestrator/recovery/adaptive-recovery-service.ts:202-258`
- **Details:** `executeIdempotent()` does not wrap check-and-execute in `withFileLock(filePath, ...)` and does not handle `existing.status === 'in_progress'`.
- **Empirical Reproduction:** Invoke `Promise.all([ledger.executeIdempotent({ idempotencyKey: 'action-concurrent-1', ... }), ledger.executeIdempotent({ idempotencyKey: 'action-concurrent-1', ... })])` with a 40ms async action -> `concurrentExecs === 2`, both return `executed: true`.
- **Remediation:** Guard `executeIdempotent()` per key file with `withFileLock(filePath, ...)` and handle `in_progress` records explicitly.

### `DEF-A5-009` — CLI Documentation & Runtime Error-Hint Drift (6 Empirical Mismatches)

- **Severity:** Medium | **Release Blocker:** `false`
- **Location:** `docs/cli/APE_CLI_REFERENCE.md:13,17,22-24,29,35`; `packages/integrations/src/browser-exploration.ts:494,655`; `docs/operations/APE_OPERATOR_GUIDE.md:25`
- **Empirical Reproductions:**
  1. `ape app add ... --allow-domain extra.example.test` (doc line 13) -> silently ignored; actual flag is `--allowed-domains <d1,d2>`.
  2. `ape explore <appId> --adapter ego-lite` (doc line 17) -> silently ignored (ran `deterministic-local`); actual flag is `--engine`.
  3. `ape explore <appId> --engine deterministic` (doc line 17 & `browser-exploration.ts:494,655` error hints) -> fails exit `2` (`Invalid browser engine "deterministic". Expected: deterministic-local, ego-lite, playwright`).
  4. `ape journey inspect <appId> <journeyId>` / `ape journey validate <appId> [journeyId]` (doc lines 23–24) -> fails exit `2` (`JourneyIR "<appId>" was not found`); actual syntax is `ape journey inspect|validate <journeyId> [--app <appId>]`. (Similarly `ape journey list` uses `--app <appId>`.)
  5. `ape workload validate <appId> <workloadId>` (doc line 29) -> fails exit `2`; actual syntax is `ape workload validate <workloadId> --app <appId>`.
  6. `ape run ... --timeout 1234` (doc line 35) -> silently ignored (`timeoutMs` remained `30000`); actual flag is `--timeout-ms <ms>`.
  - _Doc clarity note:_ `APE_OPERATOR_GUIDE.md:25` describes `agent_registry` as "all 16 specialist agent families", while `ape doctor --json` reports `"25 registered agent(s) validated"` (combining bootstrap + P1–P9 agents).
- **Remediation:** Align `docs/cli/APE_CLI_REFERENCE.md`, `browser-exploration.ts:494,655` error messages, and `docs/operations/APE_OPERATOR_GUIDE.md` with actual CLI flag names and positional syntax (or add backward-compatible flag aliases).

### `DEF-A5-010` — P7 CLI Commands Return Exit Code `1` Instead of `EXIT_USAGE_ERROR` (`2`) on Missing Arguments

- **Severity:** Low | **Release Blocker:** `false`
- **Location:** `apps/cli/src/commands/p7-commands.ts:44,69,83,94,144,180`
- **Empirical Reproduction:** Invoking `ape baseline set`, `ape analyze`, `ape compare`, and `ape report` with missing arguments all exited with code `1` instead of `2` (`EXIT_USAGE_ERROR`).
- **Remediation:** Return `2` (`EXIT_USAGE_ERROR`) on missing/invalid CLI arguments in `p7-commands.ts` to match `cli-runner.ts` and all P2/P3/P5/P6 handlers.

---

## 6. Release Readiness Verdict

**Verdict: NO-GO (FAIL) for RQS-1 Release until `DEF-A5-001`, `DEF-A5-002`, `DEF-A5-003`, and `DEF-A5-004` are remediated and re-qualified.**

Non-blocking defects `DEF-A5-005` through `DEF-A5-010` should be scheduled for immediate follow-up hardening and doc synchronization prior to operator rollout.
