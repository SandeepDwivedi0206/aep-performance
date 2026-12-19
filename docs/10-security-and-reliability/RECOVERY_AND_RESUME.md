# 10.5 Recovery and Resume

> **Scope:** How APE handles transient task failures, agent reassignment, timeouts, human approval pauses, process crashes, and durable checkpoint resume across orchestrations and reusable asset runs.

---

## Plain-English Overview

Long-running performance engineering workflows can be interrupted for normal reasons (pausing at a human approval gate before a load test) or unexpected reasons (a transient network hiccup, an execution timeout, or a sudden terminal crash). Because APE persists task graphs, checkpoints, and run state atomically to `.ape/state/` and `artifacts/`, you do not have to start over from scratch.

The diagram below shows how APE classifies every failure or interruption into four deterministic recovery paths: **transient retry & reassignment**, **timeout/cancel process-tree cleanup**, **human approval pause & resume**, and **crash recovery with checkpoint validation**.

---

## Error Recovery & Resume Flow

*Diagram source: [`docs/diagrams/ERROR_RECOVERY.mmd`](../diagrams/ERROR_RECOVERY.mmd)*

```mermaid
flowchart TD
    Exec["Task or Load Run Executing"]
    FailType{"Failure or Interruption Type"}

    RetryCheck{"Retryable Error and\nAttempts < Max Attempts?"}
    Reassign["Record Failed Agent ID,\nClear Assignment, Exponential Backoff,\nTransition failed -> pending"]
    Exhausted["Mark Task Failed\nPropagate Block to Dependent Tasks"]

    Timeout["Timeout Triggered\n(Policy Ceiling or Workload Budget)"]
    KillTree["Abort Signal + Terminate Process Tree\n(SIGTERM / Windows taskkill /T /F)"]
    RecordTimeout["Mark Run timed_out or Retry Task if Budget Allows"]

    ApprovalPause["Policy Approval Required\n(needs_approval / awaiting_approval)"]
    SaveChk["Persist Task State and Checkpoint\n(.ape/state/checkpoints/ or checkpoint.json)"]
    OperatorAct["Operator Runs Resume with Attribution\n(ape orchestrate resume / ape asset resume)"]

    Crash["Process Crash or Interrupted Session"]
    ValidateChk["Validate Checkpoints and State Files\n(ape doctor / validateWorkspaceCheckpoints)"]
    Recover{"State Files Valid and\nUnrecoverable Corruption Absent?"}
    ResumeSafe["Recover Orphaned running Tasks to pending\nMark Orphaned Runs interrupted"]
    CorruptAlert["Report StorageCorruptionError\nwith File Path and Recovery Hint"]

    Exec --> FailType
    FailType -- "Transient Task Failure" --> RetryCheck
    RetryCheck -- "Yes" --> Reassign --> Exec
    RetryCheck -- "No" --> Exhausted
    FailType -- "Timeout or Cancel" --> Timeout --> KillTree --> RecordTimeout
    FailType -- "Human Approval Gate" --> ApprovalPause --> SaveChk --> OperatorAct --> Exec
    FailType -- "Unexpected Crash" --> Crash --> ValidateChk --> Recover
    Recover -- "Yes" --> ResumeSafe --> Exec
    Recover -- "No" --> CorruptAlert
```

### Walking Through the Four Recovery Paths

1. **Transient Task Failure (Automatic Retry & Reassignment):**
   - If a task fails with a retryable error and its attempt count is below `policy.maxTaskAttempts` (default `3`), `AdaptiveRecoveryService` records the failed agent ID, clears the assignment, applies exponential backoff, and transitions the task from `failed` back to `pending` so another eligible agent (or a fresh retry) can pick it up.
   - Once attempts are exhausted, the task is marked `failed` and any dependent downstream tasks are marked `blocked` so downstream stages never run on missing inputs.
2. **Timeout or Cancellation (Clean Process-Tree Teardown):**
   - When a task or load test exceeds its resolved timeout budget (or the operator runs `ape cancel <runId>` / `ape asset cancel <runId>` / `/cancel`), APE fires its `AbortController` signal and terminates the entire child process tree (`SIGTERM` on POSIX, `taskkill /T /F` on Windows) so orphan JVM (`jmeter`) or `k6` processes are not left running.
   - The run is recorded as `timed_out` or `cancelled`, and durable checkpoints are preserved.
3. **Human Approval Gate (Intentional Pause & Attributed Resume):**
   - When a task or asset run requires human sign-off (`needs_approval` / `awaiting_approval`), APE writes the task state and checkpoint to disk (`.ape/state/checkpoints/` for orchestrations, `artifacts/runs/<asset-id>/<run-id>/checkpoint.json` for asset runs) and exits cleanly.
   - Once reviewed, the operator resumes with explicit attribution:
     - **Orchestrations:** `ape orchestrate resume <orchestrationId> --approved-by <actor>` (or `--approve-by <actor>`, or `--approve-all --approved-by <actor>`), or `/resume` in interactive mode.
     - **Reusable Asset Runs:** `ape asset resume <runId> --approved-by <actor>` (or MCP `ape_resume_asset_run`).
4. **Unexpected Crash (Checkpoint Validation & Orphan Recovery):**
   - After an unexpected process exit or power loss, run `ape doctor` (which invokes `validateWorkspaceCheckpoints`).
   - If all persisted state files pass Zod schema and checksum validation, orphaned `running` tasks are safely transitioned back to `pending` and orphaned load runs are marked `interrupted` so you can resume cleanly.
   - If a file was truncated or corrupted externally, APE surfaces a `StorageCorruptionError` (`APE_STORAGE_CORRUPTION`) naming the exact `filePath` and a concrete `recoveryHint`.

---

## Workspace Backup and Restore

For disaster recovery and safe upgrades, [`packages/integrations/src/enterprise-hardening.ts`](../../packages/integrations/src/enterprise-hardening.ts) provides three integrity-checked primitives:

- `createWorkspaceBackup` — Snapshots `.ape/` and `artifacts/` with a SHA-256 `BackupManifest`. **Strictly excludes any `.secrets*` path segment** so backups never contain credential vaults or DPAPI keys.
- `verifyWorkspaceBackup` — Recomputes SHA-256 hashes for every file in the backup manifest; throws `BACKUP_INTEGRITY_FAILED` if any file is missing or modified.
- `restoreWorkspaceBackup` — Verifies backup integrity first, enforces path traversal containment (`PATH_TRAVERSAL_BLOCKED`), and restores files atomically.

---

## Key Source Files

- [`packages/orchestrator/src/recovery/task-state-manager.ts`](../../packages/orchestrator/src/recovery/task-state-manager.ts) — Validated task state machine transitions
- [`packages/orchestrator/src/recovery/checkpoint-manager.ts`](../../packages/orchestrator/src/recovery/checkpoint-manager.ts) — Checkpoint persistence and `validateWorkspaceCheckpoints`
- [`packages/orchestrator/src/recovery/adaptive-recovery-service.ts`](../../packages/orchestrator/src/recovery/adaptive-recovery-service.ts) — Retry backoff and agent reassignment
- [`packages/integrations/src/enterprise-hardening.ts`](../../packages/integrations/src/enterprise-hardening.ts) — Backup, restore, and audit chain verification

---

## Related Documentation

- [10.4 Error Handling](ERROR_HANDLING.md)
- [10.6 Operational Safety](OPERATIONAL_SAFETY.md)
- [7.7 Recovery and Self-Healing](../07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md)
- [11.3 Execution Errors](../11-troubleshooting/EXECUTION_ERRORS.md)
