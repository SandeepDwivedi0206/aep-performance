# APE Operator Guide — Installation, Operations, Recovery & Release Checklist

## 1. Prerequisites & Installation

- **Runtime:** Node.js `>=20.0.0`
- **Package Manager:** `pnpm`
- **Optional External Load Engines:** `k6` and/or Apache JMeter (`jmeter`) on `PATH` for live local load execution.
- **Optional Cloud Integrations:** BlazeMeter (cloud load execution) and Datadog (APM/infrastructure monitoring) require explicit operator configuration and credentials resolved via `LocalSecretProvider` (`process.env` or local `.ape/.secrets.local.json`, never committed to git).

```bash
pnpm install
pnpm run build
node apps/cli/dist/bin.js init
node apps/cli/dist/bin.js doctor
```

## 2. Operational Diagnostics (`ape doctor`)

Run `ape doctor --json` to inspect:

1. `node_runtime`: Node.js version >= 20
2. `ape_workspace_layout`: `.ape/` directory tree and `config.json`
3. `security_policy`: policy schema, read-only default, allowlisted domains
4. `local_memory_store`: checksum integrity and zero corrupted files
5. `durable_task_store`: task counts, interrupted running tasks, corruption check
6. `agent_registry`: all 16 specialist agent families registered
7. `schema_compatibility`: `.ape/` JSON schema major-version compatibility
8. `audit_log_chain`: SHA-256 hash-chain integrity of `.ape/state/audit-log.ndjson`
9. `checkpoint_readiness`: resume safety across orchestration checkpoints, tasks, and load execution records

## 3. Local Backup, Restore & Upgrade Workflows

- **Backup:** Use `createWorkspaceBackup(workspaceRoot, backupDir)` to create a SHA-256 manifest-verified snapshot of `.ape/` and `artifacts/` (automatically excluding `.ape/.secrets.local.json`).
- **Verify:** Use `verifyWorkspaceBackup(backupDir)` before upgrades or migrations.
- **Restore:** Use `restoreWorkspaceBackup(backupDir, targetWorkspaceRoot)` — fails closed if any file or manifest checksum mismatches or contains path traversal.
- **Schema Upgrades:** Run `validateWorkspaceSchemas(workspaceRoot)` before and after upgrading APE packages; breaking major schema changes are blocked explicitly.

## 4. Crash Recovery

- **Orchestrations:** Interrupted runs resume safely from checkpoints via `ape orchestrate resume <orchestrationId>` without repeating completed tasks.
- **Load Executions:** `ExecutionOrchestrator.recoverInterruptedRuns()` marks orphaned `running`/`queued` executions as `interrupted` while preserving run checkpoints and SHA-256 artifact manifests.
- **Idempotency:** Recovery actions guarded by `IdempotencyLedger` (`.ape/state/idempotency/`) execute at most once per idempotency key.

## 5. Release Verification Checklist

1. `pnpm run format:check` passes cleanly
2. `pnpm run lint` passes with 0 errors and 0 warnings
3. `pnpm run typecheck` passes across all workspace packages and tests
4. `pnpm run build` compiles all 7 packages without errors
5. `pnpm run test` passes 100% of unit, integration, adversarial, security, recovery, scalability, and architecture boundary suites
6. `ape doctor --json` reports `healthy: true`
7. No raw secrets present in `.ape/`, `artifacts/`, or git working tree
