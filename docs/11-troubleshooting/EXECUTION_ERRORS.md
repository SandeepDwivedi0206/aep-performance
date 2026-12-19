# 11.3 Execution Errors

> **Scope:** Troubleshooting runtime execution failures, timeouts, cancellations, authentication fail-closed stops, missing pipeline artifacts, and mode mismatches during test execution.

---

## Execution Mode Mismatch (`deterministic` vs `local`)

A common surprise for new users is the difference in default execution mode:

- `ape run <appId> --script <path>` defaults `--mode` to **`deterministic`** (local synthetic simulation without spawning real `k6` or `jmeter` binaries).
- `ape interactive` and `createApeRuntime()` default to **`local`** (live local engine execution via `k6` or `jmeter`).

If your report summary indicates `deterministic_local` when you expected real HTTP load traffic, re-run with `--mode local`:

```bash
ape run demo-app --script artifacts/demo-app/scripts/load.jmx --engine jmeter --mode local --approved-by alice
```

---

## Timeout Errors (`APE_EXECUTION_TIMEOUT` / `EXECUTION_TIMEOUT`)

**What happened:** The task or load run exceeded its effective timeout (`resolveEffectiveTaskTimeout` in [`packages/policy/src/timeout-policy.ts`](../../packages/policy/src/timeout-policy.ts)). APE fired `AbortSignal`, killed the child process tree (`SIGTERM` on POSIX, `taskkill /T /F` on Windows), and marked the run `timed_out`.

**How to fix:**
1. Check whether `policy.maxLoadExecutionTimeoutMs` or `policy.loadSafetyPolicy.maxTestDurationSeconds` in `config/policies/default-policy.json` clamped your planned workload budget (check `warnings` in the run metadata).
2. Ensure `--timeout-ms` (if supplied on `ape run`) is large enough to cover **engine startup + ramp-up + steady-state + ramp-down + result collection** (JMeter adds 20s startup + 15s collection; k6 adds 5s startup + 10s collection).
3. Verify the target server is responding and not hanging connections indefinitely.

---

## Authentication Failures (`AUTH_FAIL_CLOSED`, `AUTH_UNRESOLVED_SECRETS`, `AUTH_ORIGIN_UNAUTHORIZED`)

| Error Code | Cause | Fix |
|---|---|---|
| `AUTH_FAIL_CLOSED` | Login or token exchange returned an error and `authPolicy.failClosedOnAuthFailure` is `true` (default). | Run `ape auth validate <appId>` and `ape credentials check <profileName>`; confirm login URL, credentials, and target server availability. |
| `AUTH_UNRESOLVED_SECRETS` | One or more `secretRefs` referenced by the app or script are missing from both `process.env` and `.ape/.secrets.local.json`. | Run `ape credentials configure <profileName>` or export the missing environment variable, then verify with `ape credentials check <profileName>`. |
| `AUTH_ORIGIN_UNAUTHORIZED` | Auth endpoint or redirect targeted a host not listed in `authPolicy.allowedAuthOrigins` / `allowedDomains`, or attempted an `https -> http` downgrade or cross-origin token leak. | Add the authorized identity provider origin to `allowedDomains` and `authPolicy.allowedAuthOrigins` in your policy file; ensure HTTPS is preserved across redirects. |

---

## Missing Upstream Artifacts

| Error Code | Cause | Fix |
|---|---|---|
| `DISCOVERY_BUNDLE_MISSING` | Journey or workload command ran before discovery completed. | Run `ape discover <appId>` (or `ape explore <appId>`) first. |
| `JOURNEY_CATALOG_MISSING` | Script generation or correlation ran without a journey catalog. | Run `ape journey analyze <appId>` or record a journey with `ape record`. |
| `LOAD_SCRIPT_MISSING` | `--script <path>` does not exist or has not been compiled yet. | Run `ape generate <appId> --workload <wlId>` or `ape compile`, and verify the exact file path. |
| `EXECUTION_RUN_MISSING` | `ape results`, `ape analyze`, `ape report`, or `ape asset report` could not find `<runId>`. | Run `ape status` or `ape asset runs` to list valid run IDs. |

---

## Cancellation and Orphaned Runs

- **Manual cancellation:** `ape cancel <runId>` (or `ape asset cancel <runId>` / `/cancel`) terminates the engine process tree cleanly and marks the run `cancelled` while keeping checkpoints and partial logs.
- **Idempotency conflict (`IDEMPOTENCY_IN_PROGRESS`):** An identical operation with the same idempotency key is currently executing. Wait for it to finish before retrying.
- **Host crash mid-run:** Run `ape doctor` to validate checkpoints (`validateWorkspaceCheckpoints`). Orphaned runs are marked `interrupted` and orphaned tasks are returned to `pending` so you can resume cleanly.

---

## Related Documentation

- [11.4 JMeter Troubleshooting](JMETER_TROUBLESHOOTING.md)
- [11.5 k6 Troubleshooting](K6_TROUBLESHOOTING.md)
- [10.4 Error Handling](../10-security-and-reliability/ERROR_HANDLING.md)
- [10.5 Recovery and Resume](../10-security-and-reliability/RECOVERY_AND_RESUME.md)
