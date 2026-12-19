# 11.5 k6 Troubleshooting

> **Scope:** Fixing Grafana k6 binary discovery on `PATH`, script import syntax and security rejections, empty NDJSON sample outputs, and understanding k6 vs. JMeter 1-VU replay scope.

---

## 1. `k6` Not Found on `PATH` (`INTEGRATION_UNAVAILABLE`)

**Symptom:** Live `k6` execution fails closed with `INTEGRATION_UNAVAILABLE` even if k6 is installed on your machine (for example at `C:\Program Files\k6\k6.exe` on Windows).

> **Important Code-Verified Note:** Although older phase notes (`APE_P13_KNOWN_LIMITATIONS.md` and `APE_P14_KNOWN_LIMITATIONS.md`) mention `K6_BIN` or `APE_K6_PATH`, **neither environment variable is implemented in `packages/integrations/src/execution-engine.ts`**. APE resolves `k6` strictly from `PATH`.

**Fix:**
1. Add the directory containing `k6` (e.g., `C:\Program Files\k6` on Windows, or `/usr/local/bin` / Homebrew bin on macOS/Linux) to your `PATH`.
2. Open a **new** terminal and verify:
   ```powershell
   # Windows PowerShell
   where.exe k6
   k6 version
   ```
   ```bash
   # Linux / macOS
   which k6
   k6 version
   ```
3. Re-run your APE command with `--engine k6 --mode local` (or `ape asset run <assetId> --engine k6`).

---

## 2. Import Rejected: Missing `export default` or `k6/http` Import

**Symptom:** `ape asset import <file.k6.js> --app <appId> --engine k6` fails static validation (`validateK6ScriptSyntax`).

**Cause:** APE validates that imported k6 scripts conform to standard k6 module structure so they can be executed deterministically.

**Fix:** Ensure your script:
- Imports `http` from `'k6/http'` (e.g., `import http from 'k6/http';`)
- Exports a default VU function (`export default function () { ... }`)
- Contains valid JavaScript syntax without unbalanced braces or syntax errors.

---

## 3. Import Rejected: Dangerous Constructs or Embedded Secrets

**Symptom:** `ape asset import` flags security findings on a `.k6.js` script.

**What APE's static inspector (`packages/integrations/src/performance-asset-importer.ts`) flags:**
- Dynamic code execution: `eval(...)`, `new Function(...)`
- Remote HTTP/HTTPS ES module imports (`import ... from 'https://...'`) which could fetch untrusted code at runtime
- Embedded plaintext secrets (Bearer tokens, Basic auth, JWTs, AWS keys, PEM keys, hardcoded passwords) — use `__ENV.APE_SECRET_*` instead
- Hardcoded target URLs outside `policy.allowedDomains`
- Workspace path traversal (`..`) in dataset references.

**Fix:** Replace remote imports with local workspace modules, remove `eval`/`Function`, move secrets to `__ENV.*` backed by `LocalSecretProvider`, and re-import.

---

## 4. Empty NDJSON Samples When Target Is Unreachable

**Symptom:** `k6` completes quickly, but the parsed metrics show 0 successful samples or an empty NDJSON summary.

**Common causes & fixes:**
1. **Target server not running or wrong port:** Verify the target URL is reachable from the local host (e.g., `curl -I <url>`).
2. **TLS / self-signed certificate issue on local dev target:** Confirm whether the target uses `http://` vs `https://` and that the URL matches `config/applications/<appId>.json`.
3. **DNS or policy block:** Confirm the hostname is in `policy.allowedDomains` and does not resolve to an unauthorized private/metadata IP.
4. **Inspect redacted logs:** Check `<runDir>/engine.log` under `artifacts/` for k6's exact stderr diagnostic output.

---

## 5. No 1-VU k6 Replay Validation (JMeter-Only)

**Symptom:** Attempting to run 1-VU replay (`ape replay` / `/ape-replay` / `ape_replay_journey`) with a `.k6.js` script is not supported.

**Explanation:** In APE v0.1.0, deterministic 1-VU functional replay validation (`one-user-replay`) is implemented for **Apache JMeter `.jmx`** scripts only. For k6 scripts, validate syntax via `ape validate <scriptPath>` or `ape asset validate <assetId>`, and execute a low-VU smoke profile (e.g., `ape asset run <assetId> --engine k6 --profile smoke`).

---

## Related Documentation

- [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)
- [11.3 Execution Errors](EXECUTION_ERRORS.md)
- [10.6 Operational Safety](../10-security-and-reliability/OPERATIONAL_SAFETY.md)
- [12.4 Known Limitations](../12-reference/KNOWN_LIMITATIONS.md)
