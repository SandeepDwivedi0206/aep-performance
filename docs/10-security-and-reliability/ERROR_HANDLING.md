# 10.4 Error Handling

> **Scope:** APE's typed error class hierarchy (`ApeError`), structured error codes, recoverability semantics, and CLI exit codes.

---

## Design Philosophy

APE never swallows errors silently or fakes success when a prerequisite, policy check, or engine execution fails. Every failure across `@ape/shared`, `@ape/policy`, `@ape/memory`, `@ape/orchestrator`, `@ape/integrations`, `@ape/runtime`, `@ape/cli`, and `@ape/mcp` is surfaced as a structured error with:

- A machine-readable `code`
- A plain-English `message` (redacted of any secrets)
- A boolean `recoverable` flag indicating whether retry, approval, or operator remediation can continue the workflow
- Structured `details` (such as `filePath`, `recoveryHint`, `rule`, or `taskId`)

---

## Core `ApeError` Class Hierarchy

Defined in [`packages/shared/src/errors.ts`](../../packages/shared/src/errors.ts):

| Error Class | Code | `recoverable` | Key Fields | Typical Cause |
|---|---|---|---|---|
| `ApeError` | *(caller-defined)* | `false` (default) | `code`, `recoverable`, `details`, `cause` | Base class for all structured APE errors. |
| `ValidationError` | `APE_VALIDATION_ERROR` | `false` | `details` | Zod schema validation failure, invalid CLI/MCP arguments, or blocked unredacted secret persistence. |
| `StorageCorruptionError` | `APE_STORAGE_CORRUPTION` | `true` | `filePath`, `recoveryHint` | Corrupted JSON, truncated file, invalid schema, or SHA-256 checksum mismatch in `.ape/memory/` or `.ape/state/`. |
| `InvalidStateTransitionError` | `APE_INVALID_STATE_TRANSITION` | `false` | `taskId`, `fromStatus`, `toStatus` | Attempted illegal task state machine transition (e.g., `completed -> running`). |
| `PolicyViolationError` | `APE_POLICY_VIOLATION` or `APE_APPROVAL_REQUIRED` | `true` when `requiresApproval`, else `false` | `rule`, `requiresApproval` | Denied by `PolicyEngine` (domain, SSRF, load cap, vault encryption) or paused awaiting explicit human approval. |
| `LockAcquisitionError` | `APE_LOCK_TIMEOUT` | `true` | `targetPath`, `timeoutMs` | Concurrent writer held a `.ape/` file lock beyond the acquisition timeout. |
| `EntityNotFoundError` | `APE_NOT_FOUND` | `false` | `entityType`, `entityId` | Requested application, task, orchestration, run, asset, or memory record does not exist. |

---

## Domain & Runtime Error Codes

In addition to the core error classes, APE components emit specific error codes for operational, authentication, and integrity failures:

| Error Code | Category | Meaning |
|---|---|---|
| `APE_EXECUTION_TIMEOUT` / `EXECUTION_TIMEOUT` | Execution | Task or load run exceeded its resolved timeout budget or policy ceiling; process tree terminated. |
| `APE_EXECUTION_CANCELLED` / `EXECUTION_CANCELLED` | Execution | Operator cancelled the run (`ape cancel`, `ape asset cancel`, `/cancel`) or triggered `AbortSignal`. |
| `INTEGRATION_UNAVAILABLE` | Integration | Required external binary or package (`jmeter`, `k6`, `playwright`, `ego-browser`) is missing or unlaunchable on the host. |
| `AUTH_FAIL_CLOSED` | Authentication | Authentication failed and `failClosedOnAuthFailure: true` halted execution safely. |
| `AUTH_ORIGIN_UNAUTHORIZED` | Authentication | Auth request targeted an origin outside `allowedAuthOrigins` or `allowedDomains`. |
| `AUTH_UNREDACTED_SECRET_BLOCKED` | Security | Raw secret detected in an auth profile before persistence. |
| `AUTH_UNRESOLVED_SECRETS` | Authentication | One or more required secret references could not be resolved from env or `LocalSecretProvider`. |
| `UNREDACTED_SECRET_PERSISTENCE_BLOCKED` / `RAW_SECRET_DETECTED` | Security | `assertNoRawSecretsInSerializedData` blocked a write containing unredacted credentials. |
| `DISCOVERY_BUNDLE_MISSING` | Pipeline | Downstream stage requested discovery artifacts that have not been generated yet. |
| `JOURNEY_CATALOG_MISSING` | Pipeline | Downstream stage requested a journey catalog that does not exist for the application. |
| `LOAD_SCRIPT_MISSING` | Pipeline | Specified script path or compiled script artifact was not found. |
| `EXECUTION_RUN_MISSING` | Pipeline | Referenced `runId` does not exist under `artifacts/`. |
| `IDEMPOTENCY_IN_PROGRESS` | Concurrency | Duplicate operation with the same idempotency key is currently executing. |
| `BACKUP_INTEGRITY_FAILED` | Backup | `verifyWorkspaceBackup` or `restoreWorkspaceBackup` detected a SHA-256 mismatch or missing manifest file. |
| `PATH_TRAVERSAL_BLOCKED` | Security | `ensureSafeSubpath` or MCP input validation rejected `..`, absolute escape, or NUL bytes. |

---

## CLI Exit Codes

Defined in [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts):

| Exit Code | Constant | Meaning |
|---|---|---|
| `0` | `EXIT_SUCCESS` | Command succeeded cleanly. |
| `1` | `EXIT_OPERATIONAL_ERROR` | Runtime, policy, validation, storage, or execution failure. *(Note: `p7-commands.ts` usage errors such as missing flags on `baseline`/`analyze`/`compare`/`report` also return `1`.)* |
| `2` | `EXIT_USAGE_ERROR` | CLI argument or usage error across `cli-runner.ts`, `p2`, `p3`, `p5`, `p6`, `p10`, and `p14` commands. |

---

## Related Documentation

- [10.5 Recovery and Resume](RECOVERY_AND_RESUME.md)
- [11.2 CLI Errors](../11-troubleshooting/CLI_ERRORS.md)
- [11.3 Execution Errors](../11-troubleshooting/EXECUTION_ERRORS.md)
- [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)
