# 7.7 Recovery and Self-Healing

Long-running performance engineering workflows encounter real-world interruptions: transient network timeouts, crashed terminal sessions, operator pauses for approval, or target applications hitting saturation mid-run.

APE includes deterministic **fault recovery**, **checkpoint/resume**, and **policy-bounded adaptive workload controls** so interrupted work can recover cleanly without losing evidence or violating safety rules.

> **Honesty Note on "Self-Healing"**: APE does **not** perform unsupervised autonomous self-healing on your target application or silently scale load up on its own. Every recovery action obeys strict retry ceilings, finite-state-machine (FSM) transitions, checkpoint integrity checks, and mandatory human approval for any load increase or production change.

---

## Error Recovery and Interruption Lifecycle Diagram

The flowchart below shows how APE handles the four major classes of failure or interruption: transient task failures, execution timeouts/cancellations, human approval pauses, and unexpected process crashes.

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

*Diagram source: [`docs/diagrams/ERROR_RECOVERY.mmd`](../diagrams/ERROR_RECOVERY.mmd)*

### How to Read This Diagram

1. **Transient Task Failure (Top Left)**: If a retryable error occurs and `attempts < maxTaskAttempts`, APE records the failing agent in `failedAgentIds`, clears the assignment so `AgentRegistry` selects an alternative eligible agent when available, waits using exponential backoff (`computeRetryBackoffMs`), and transitions the task cleanly from `failed` back to `pending` via `TaskStateManager`. Once attempts are exhausted, the task is marked `failed` and downstream dependent tasks are cleanly blocked.
2. **Timeout or Cancellation (Middle Left)**: When a policy ceiling or calculated workload budget expires (or an operator cancels a run), APE fires `AbortSignal` and terminates the entire child process tree (`SIGTERM` on Unix/macOS, `taskkill /T /F` on Windows) so no orphaned JMeter or k6 processes keep hitting your target server.
3. **Human Approval Pause (Middle Right)**: When `PolicyEngine` returns `needs_approval` / `awaiting_approval`, APE persists the task state and checkpoint under `.ape/state/checkpoints/<taskId>/` (or `checkpoint.json` for asset runs) and exits cleanly. Later, the operator runs `ape orchestrate resume` or `ape asset resume` with explicit `approvedBy` attribution.
4. **Unexpected Process Crash (Bottom Right)**: If your laptop sleeps or the terminal is killed mid-run, running `ape doctor` or recovery routines executes `validateWorkspaceCheckpoints`, `recoverInterruptedTasks`, and `recoverInterruptedRuns`. Valid orphaned `running` tasks are safely returned to `pending`, orphaned load runs are marked `interrupted`, and any corrupted JSON file triggers `StorageCorruptionError` with the exact file path and recovery guidance.

---

## Idempotency & Strict State Transitions

Two low-level safeguards prevent duplicate side effects during retries and crash recovery:

- **Strict Task FSM (`TaskStateManager`)**: Tasks can only follow legal state transitions (for example, `pending -> running -> completed|failed|needs_approval`). Illegal transitions throw `InvalidStateTransitionError`.
- **Idempotency Ledger (`IdempotencyLedger`)**: Stored under `.ape/state/idempotency/`, this ledger tracks completed side-effecting operations so resuming after a crash never accidentally replays an already-finished action twice.

---

## Adaptive Workload Recommendations (Strictly Policy-Gated)

APE's `proposeAdaptiveWorkloadAdjustment` service (`packages/orchestrator/recovery/adaptive-recovery-service.ts`) analyzes completed run metrics to recommend safe next-step workload adjustments:

| Observed Condition | Recommended Adjustment | Approval Requirement |
|---|---|---|
| **Saturation or SLA breach detected** | **Step-down by `-25%`** virtual users / target RPS to find the sustainable knee of the curve | Safe protective step-down recommendation (production changes still require approval) |
| **Healthy run with `headroomPct >= 40%`** | **Step-up by `+25%`** virtual users / target RPS to explore higher capacity | **Forced to `requires_explicit_approval`** — throws `PolicyViolationError` without explicit `approvedBy` |

**Key Guarantee**: APE will **never** automatically increase load on a target application without an identified human operator signing off first.

---

## Technical Reference

- **Adaptive Recovery Service**: [`packages/orchestrator/recovery/adaptive-recovery-service.ts`](../../packages/orchestrator/recovery/adaptive-recovery-service.ts)
- **Checkpoint Manager**: [`packages/orchestrator/recovery/checkpoint-manager.ts`](../../packages/orchestrator/recovery/checkpoint-manager.ts)
- **Idempotency Ledger**: [`packages/orchestrator/recovery/adaptive-recovery-service.ts`](../../packages/orchestrator/recovery/adaptive-recovery-service.ts)
- **Task State Manager**: [`packages/orchestrator/recovery/task-state-manager.ts`](../../packages/orchestrator/recovery/task-state-manager.ts)
- **Workspace Checkpoint State**: `.ape/state/checkpoints/<taskId>/` and `.ape/state/idempotency/`

---

## Related Chapters

- [7.4 Orchestration](ORCHESTRATION.md)
- [7.6 Policy and Guardrails](POLICY_AND_GUARDRAILS.md)
- [10.4 Error Handling](../10-security-and-reliability/ERROR_HANDLING.md)
- [10.5 Recovery and Resume](../10-security-and-reliability/RECOVERY_AND_RESUME.md)
