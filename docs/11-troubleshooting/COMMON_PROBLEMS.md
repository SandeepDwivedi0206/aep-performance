# 11.1 Common Problems

> **Scope:** Fast diagnosis and resolution for the most frequent workspace, policy, credential, and integrity issues encountered when operating APE.

---

## First Step for Any Issue: Run `ape doctor`

Before debugging individual commands, run:

```bash
ape doctor
```

`ape doctor` checks workspace directory structure, `.ape/config.json`, policy and application schemas, checkpoints, memory record checksums, `.gitignore` coverage for `.ape/.secrets*`, legacy plaintext vault detection, and the `.ape/state/audit-log.ndjson` SHA-256 hash chain.

### Illustrative `ape doctor` Diagnostic Examples

> Illustrative example — not captured from a real APE execution.

```text
[WARN] Secret vault: Legacy plaintext vault detected at .ape/.secrets.local.json (secret_vault_legacy_plaintext).
       Mutations are blocked until migrated via migrateLegacyPlaintextVault({ approvedBy }).
[WARN] Gitignore: .ape/.secrets* is not matched in .gitignore. Add ".ape/.secrets*" immediately.
[FAIL] Memory integrity: APE_STORAGE_CORRUPTION at ".ape/memory/app-demo/discovery-01.json":
       SHA-256 checksum mismatch.
       Recovery hint: Restore from verified backup or regenerate discovery via "ape discover app-demo".
```

---

## Quick Symptom-to-Fix Table

| Symptom | Most Likely Cause | Immediate Fix |
|---|---|---|
| `Target domain "<host>" is not in allowedDomains` (`APE_POLICY_VIOLATION`) | Active policy in `config/policies/default-policy.json` only allows `["localhost", "127.0.0.1"]` by default; `ape app add --allowed-domains` does not expand policy. | Add the target hostname (or `*.subdomain`) to `allowedDomains` in `config/policies/default-policy.json`. See [Target Authorization](../10-security-and-reliability/TARGET_AUTHORIZATION.md). |
| `secret_vault_encryption_unavailable` on Linux/macOS | `APE_VAULT_KEY` is not set and Windows DPAPI is unavailable on non-Windows hosts. APE fails closed rather than storing plaintext. | Export `APE_VAULT_KEY="<strong-passphrase>"` in your shell before running `ape credentials configure`. |
| `secret_vault_legacy_plaintext` when rotating or adding credentials | Workspace contains a legacy unencrypted `.ape/.secrets.local.json`. Read-only access works, but writes are blocked. | Ensure encryption backend is available (Windows DPAPI or `APE_VAULT_KEY`) and migrate the vault explicitly (`migrateLegacyPlaintextVault({ approvedBy })`). |
| `APE_APPROVAL_REQUIRED` / run stops in `needs_approval` or `awaiting_approval` | Load execution, stress/spike/soak tests, mutating exploration, or imported scripts require explicit human sign-off. | Review the target URL, VUs, and safety bounds, then resume with `--approved-by <your-name>` (e.g., `ape orchestrate resume <id> --approved-by alice` or `ape asset resume <runId> --approved-by alice`). |
| `APE_STORAGE_CORRUPTION` on memory or checkpoint file | File was manually edited, truncated during a crash, or failed Zod/SHA-256 validation. | Follow the `recoveryHint` printed by `ape doctor`: restore from a verified backup (`restoreWorkspaceBackup`) or re-run the stage that produced the artifact. |
| `APE_LOCK_TIMEOUT` (`LockAcquisitionError`) | Two APE commands wrote to the same `.ape/` file concurrently, or a crashed process left a stale lock. | Wait for any active APE process to finish, verify no background `ape` process is running, and retry. |
| `UNREDACTED_SECRET_PERSISTENCE_BLOCKED` / `RAW_SECRET_DETECTED` | A raw token, password, JWT, or PEM key was passed into memory or an auth profile instead of a secret reference. | Replace the literal value with a `secretRef` stored via `ape credentials configure` or an environment variable. |
| `Audit entry hash mismatch` from `ape security verify` | `.ape/state/audit-log.ndjson` was manually edited, truncated, or reordered. | Investigate who modified the audit log; restore `.ape/state/audit-log.ndjson` from a verified workspace backup (`verifyWorkspaceBackup`). |
| Imported `.jmx` or `.k6.js` asset will not execute | Newly imported assets start in quarantined `IMPORTED` status and never auto-execute. | Inspect findings with `ape asset show <assetId>` and `ape asset validate <assetId>`, then approve via `ape asset approve-import <assetId> --version <ver> --approved-by <actor>`. |
| `ape run` behaves differently from `ape interactive` | `ape run` defaults `--mode` to `deterministic`, whereas `ape interactive` and `createApeRuntime()` default to `local`. | Pass `--mode local` explicitly on `ape run` when you want live `k6` or `jmeter` execution. |

---

## Related Documentation

- [11.2 CLI Errors](CLI_ERRORS.md)
- [11.3 Execution Errors](EXECUTION_ERRORS.md)
- [11.4 JMeter Troubleshooting](JMETER_TROUBLESHOOTING.md)
- [11.5 k6 Troubleshooting](K6_TROUBLESHOOTING.md)
- [10.5 Recovery and Resume](../10-security-and-reliability/RECOVERY_AND_RESUME.md)
