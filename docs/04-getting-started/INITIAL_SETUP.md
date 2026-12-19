# 4.3 Initial Setup

After installing and building APE, you initialize the local `.ape/` workspace and run APE's built-in diagnostic check (`pnpm ape doctor`) to verify that every directory, policy, vault, memory store, and specialist agent is ready.

---

## Step 1: Initialize the Local Workspace

From the repository root, run:

```bash
pnpm ape init
```

### What `pnpm ape init` Creates

`ape init` safely creates (or verifies if already present) the local-first APE workspace structure:
- `.ape/config.json` — workspace configuration pointing to your policy, applications directory, artifacts directory, and log level.
- **13 managed `.ape/` directories** — holding local memory records, indexes, durable task state, checkpoints, audit logs, and session data.

Running `pnpm ape init` on an already-initialized workspace is safe and non-destructive.

---

## Step 2: Run Environment Diagnostics (`ape doctor`)

Verify your workspace health with:

```bash
pnpm ape doctor
```

### The 10 Verified `ape doctor` Checks

`pnpm ape doctor` executes 10 structured checks and reports the status of each:

| # | Check Name | What It Verifies |
|---|---|---|
| 1 | `node_runtime` | Active Node.js runtime meets `>= 20.0.0` |
| 2 | `ape_workspace_layout` | All 13 managed `.ape/` directories and `.ape/config.json` exist and are accessible |
| 3 | `security_policy` | Active policy loads cleanly (`default-local-policy`, `readOnlyByDefault=true`) |
| 4 | `secret_vault` | Encrypted local credential vault is readable/ready |
| 5 | `local_memory_store` | Managed JSON/Markdown memory store under `.ape/memory/` is healthy |
| 6 | `durable_task_store` | Task graph and state persistence store is operational |
| 7 | `agent_registry` | All **16 live specialist agents** are registered and available |
| 8 | `schema_compatibility` | Workspace schema version matches CLI (`v1.0.0`) |
| 9 | `audit_log_chain` | Tamper-evident local security audit log chain is intact |
| 10 | `checkpoint_readiness` | Checkpoint manager can persist and resume orchestration state |

> Illustrative example — not captured from a real APE execution.

```text
APE Doctor — Workspace Diagnostics
[PASS] node_runtime          Node.js runtime compatible
[PASS] ape_workspace_layout  13 managed .ape directories + config.json verified
[PASS] security_policy       default-local-policy (readOnlyByDefault=true)
[PASS] secret_vault          Local secret vault ready
[PASS] local_memory_store    Memory store accessible
[PASS] durable_task_store    Durable task store ready
[PASS] agent_registry        16 live agents registered
[PASS] schema_compatibility  Schema v1.0.0 compatible
[PASS] audit_log_chain       Audit log chain intact
[PASS] checkpoint_readiness  Checkpoint store ready
```

---

## Step 3 (Optional): Set Your Local Vault Key (Linux/macOS)

If you are on **Linux or macOS** and plan to store application credentials in APE's encrypted local vault, set `APE_VAULT_KEY` in your shell before storing secrets:

```bash
export APE_VAULT_KEY="your-strong-local-passphrase"
```

On **Windows**, APE supports Windows Data Protection API (DPAPI) out of the box, though you may also set `APE_VAULT_KEY` if you prefer an explicit passphrase.

---

## Step 4 (Optional): Try the Interactive Shell

To explore APE's 34 slash commands and deterministic natural-language parser interactively, start the shell:

```bash
pnpm ape interactive
```

Type `/help` to list available commands, or type `exit` to return to your regular terminal. You can also run a single command without staying in the shell:

```bash
pnpm ape exec "/help"
```

---

## Common Setup Issues

| Issue | Cause | Fix |
|---|---|---|
| `ape_workspace_layout` fails in `ape doctor` | `pnpm ape init` has not been run in the current workspace | Run `pnpm ape init` and re-run `pnpm ape doctor` |
| `security_policy` fails to load | Invalid JSON or missing policy file at `defaultPolicyPath` | Check `.ape/config.json` and `config/policies/default-policy.json` |
| `secret_vault` warns on Linux/macOS | `APE_VAULT_KEY` environment variable is unset | Export `APE_VAULT_KEY` in your shell environment |
| `audit_log_chain` integrity error | Manual edit or corruption in `.ape/` audit log files | Do not manually edit `.ape/` audit files; see [10.4 Error Handling](../10-security-and-reliability/ERROR_HANDLING.md) |

---

> **Technical Reference**
>
> - Workspace configuration file: [`.ape/config.json`](../../.ape/config.json).
> - Default policy file: [`config/policies/default-policy.json`](../../config/policies/default-policy.json).
> - CLI `init` and `doctor` implementation: [`apps/cli/src/`](../../apps/cli/src/) and [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts).

---

## Related Documentation

- [4.2 Installation](INSTALLATION.md)
- [4.4 Configuration](CONFIGURATION.md)
- [4.5 First Application](FIRST_APPLICATION.md)
- [5.1 CLI Guide](../05-working-with-ape/CLI_GUIDE.md)
