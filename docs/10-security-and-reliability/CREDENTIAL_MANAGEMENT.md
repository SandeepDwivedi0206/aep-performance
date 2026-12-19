# 10.3 Credential Management

> **Scope:** How APE stores, encrypts, resolves, injects, and redacts credentials using `LocalSecretProvider`, environment variables, and ephemeral runtime injection — without ever writing raw secrets to memory, scripts, or Git.

---

## Core Principle: Secret References, Never Raw Secrets

APE strictly separates **credential metadata** (which can live in `.ape/` or `config/applications/*.json`) from **actual secret values** (passwords, API keys, bearer tokens, session cookies, client secrets).

- Application configs, test assets, CSV datasets, manifests, workload profiles, and memory records store **secret references** (for example `usernameSecretRef`, `passwordSecretRef`, `tokenSecretRef`, or `secretRefs[]` entries).
- Actual secret values are stored either in **environment variables** or in APE's **encrypted local vault** (`.ape/.secrets.local.json`).

---

## Encrypted Local Credential Vault (`LocalSecretProvider`)

Implemented in [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts), `LocalSecretProvider` manages `.ape/.secrets.local.json` using the `EncryptedSecretVaultEnvelope` (`v2.0.0`) format with **AES-256-GCM** authenticated encryption.

### Platform Encryption Backends

| Platform / Configuration | Selected Backend | How Key Material Is Protected |
|---|---|---|
| **Windows (`win32`)** without `APE_VAULT_KEY` | `windows-dpapi` (default) | Random 32-byte data key wrapped via Windows DPAPI (`System.Security.Cryptography.ProtectedData`) and saved to `.ape/.secrets.key.dpapi` (scoped to current Windows user). |
| **Linux / macOS** (or Windows when `APE_VAULT_KEY` is set) | `aes-256-gcm` | Key derived from `APE_VAULT_KEY` using `scryptSync`; vault file written with `chmod 0o600` (POSIX). |
| **Linux / macOS without `APE_VAULT_KEY`** | **Fail Closed** | Throws `PolicyViolationError` (`rule: 'secret_vault_encryption_unavailable'`). APE **refuses** to write plaintext secrets. |

### Legacy Plaintext Vault Detection and Migration

If a workspace contains an older unencrypted `.ape/.secrets.local.json` file:

- `LocalSecretProvider` detects it (`secret_vault_legacy_plaintext`).
- By default, **read-only access** is permitted so existing workflows can inspect or migrate secrets, while **all mutations (`set`/`delete`/`rotate`) are blocked** until explicitly migrated.
- `ape doctor` flags a warning when a legacy plaintext vault is detected or when `.ape/.secrets*` is not covered by `.gitignore`.
- Explicit migration requires calling `migrateLegacyPlaintextVault({ approvedBy })` (with an available encryption backend), which re-encrypts the vault into `v2.0.0` AES-256-GCM format and records an audit event.

---

## Managing Credentials via CLI and Interactive Mode

APE exposes five credential subcommands in both CLI (`ape credentials ...`) and interactive slash commands (`/credentials ...`), implemented in [`apps/cli/src/commands/p10-commands.ts`](../../apps/cli/src/commands/p10-commands.ts):

| Command | Purpose |
|---|---|
| `ape credentials list` | Lists configured credential profile metadata (never prints raw secret values). |
| `ape credentials configure <profileName>` | Configures a credential profile and stores references/secrets via `LocalSecretProvider`. |
| `ape credentials check <profileName>` | Verifies whether all required secret references resolve cleanly (masked status only). |
| `ape credentials rotate <profileName>` | Rotates secret values in the encrypted vault for the named profile. |
| `ape credentials delete <profileName>` | Removes a credential profile and its vault entries. |

---

## How Secrets Reach Load Engines Safely

When executing an authenticated JMeter or k6 test:

1. **Compiled scripts never contain hardcoded passwords or tokens.**
   - k6 scripts reference `__ENV.APE_SECRET_*` or `__ENV.*`.
   - JMeter `.jmx` scripts reference `${__P(ape_secret_*,)}` properties.
2. **Ephemeral injection at execution time:**
   - **k6:** Secrets are passed only in the child process environment map (never on command-line arguments).
   - **JMeter:** Secrets are written to an ephemeral `-q` properties file inside the run directory, `chmod 0o600` is applied best-effort, and the file is **unconditionally deleted in a `finally` block** as soon as the JMeter process exits.
3. **Log scrubbing:** Raw JMeter logs (`<runDir>/.raw-jmeter.log`) are scrubbed through `redactSensitiveText()` into `jmeter.log` / `engine.log`, and `.raw-jmeter.log` is deleted in `finally`.

---

## Automatic Secret Redaction & Persistence Guard

APE enforces two layers of redaction defined in [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts) and [`packages/shared/src/secret-guard.ts`](../../packages/shared/src/secret-guard.ts):

- **Placeholder:** `REDACTED_PLACEHOLDER = '[REDACTED]'`
- **Sensitive headers (20):** Includes `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, `x-csrf-token`, `x-xsrf-token`, and related auth headers.
- **Sensitive field names (39):** Includes `password`, `passwd`, `secret`, `token`, `access_token`, `refresh_token`, `id_token`, `apiKey`, `api_key`, `client_secret`, `privateKey`, `sessionId`, `cookie`, `authorization`, etc.
- **Pattern scanners:** Detects and redacts `Bearer ...`, `Basic ...`, JWTs (`eyJ...`), AWS access keys (`AKIA...` / `ASIA...`), and PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`).
- **Hard persistence gate (`assertNoRawSecretsInSerializedData`):** Before writing memory records (`LocalMemoryManager`) or auth profiles (`AuthProfileMemory`), APE scans the serialized payload. If any unredacted secret survives, it throws `ValidationError` (`UNREDACTED_SECRET_PERSISTENCE_BLOCKED`) and aborts the write.

---

## `.gitignore` Hygiene

Ensure your repository `.gitignore` always excludes local secret files:

```gitignore
.ape/.secrets.local.json
.ape/.secrets.key.dpapi
.ape/.secrets*
```

`ape doctor` checks `.gitignore` coverage automatically via `checkSecretsGitignored()` and warns if secret files could be committed accidentally.

---

## Related Documentation

- [10.1 Security Overview](SECURITY_OVERVIEW.md)
- [10.2 Target Authorization](TARGET_AUTHORIZATION.md)
- [10.6 Operational Safety](OPERATIONAL_SAFETY.md)
- [11.4 JMeter Troubleshooting](../11-troubleshooting/JMETER_TROUBLESHOOTING.md)
- [12.2 Configuration Reference](../12-reference/CONFIGURATION_REFERENCE.md)
