# 11.4 JMeter Troubleshooting

> **Scope:** Fixing Apache JMeter binary discovery, Windows `.bat` / Java runtime issues, ephemeral secret property files, JTL parsing failures, 1-VU replay correlation errors, and JMX import security rejections.

---

## 1. `jmeter` / `jmeter.bat` Not Found on `PATH` (`INTEGRATION_UNAVAILABLE`)

**Symptom:** Live JMeter execution or 1-VU replay fails closed with `INTEGRATION_UNAVAILABLE` stating that `jmeter` could not be launched.

**Cause:** APE launches `jmeter` (on Windows, `jmeter.bat` resolved via `ComSpec` / `cmd.exe`) from the system `PATH`.

**Fix:**
1. Verify JMeter is installed and its `bin/` directory is on `PATH`:
   ```powershell
   # Windows PowerShell
   where.exe jmeter
   jmeter --version
   ```
   ```bash
   # Linux / macOS
   which jmeter
   jmeter --version
   ```
2. Add `<JMETER_HOME>/bin` to your system or user `PATH`, open a **new** terminal, and re-run `jmeter --version`.

---

## 2. Java Runtime Missing or Incompatible

**Symptom:** `jmeter.bat` or `jmeter` exits immediately with `JAVA_HOME is not defined` or `java: command not found`.

**Fix:**
1. Install a supported JDK/JRE (Java 11+ or Java 17+ recommended for modern Apache JMeter).
2. Set `JAVA_HOME` and add `$JAVA_HOME/bin` (`%JAVA_HOME%\bin` on Windows) to `PATH`.
3. Confirm `java -version` succeeds in the same shell where you invoke `ape`.

---

## 3. Ephemeral `-q` Secret Properties & Windows NTFS Permissions

**How APE handles JMeter secrets:** During authenticated runs, APE writes resolved secrets to a temporary `-q` properties file inside the run directory, invokes `chmod(0o600)` best-effort, passes it to JMeter, and **unconditionally deletes the file in a `finally` block** when JMeter exits.

**Windows note (`P14-LIM-03`):** POSIX `0o600` mode bits do not have exact 1:1 enforcement on Windows NTFS; security on Windows relies on per-user directory ACLs. Ensure your workspace and temp directories restrict access to your user account. If you see a permission warning on Linux/macOS, confirm your user owns the run directory under `artifacts/`.

---

## 4. JTL CSV / XML Parse Errors

**Symptom:** JMeter exits with status `0` or non-zero, and APE reports a JTL parse error or zero samples.

**Common causes & fixes:**
- **JMeter failed during startup (before writing samples):** Inspect the redacted `<runDir>/jmeter.log` (or `<runDir>/engine.log`). Common causes are missing third-party plugins referenced in an imported `.jmx` or insufficient JVM heap memory (`HEAP="-Xms512m -Xmx2g"`).
- **Non-standard JTL format in imported `.jmx`:** Ensure the test plan does not override JMeter's output format in a way that strips standard CSV columns (`timeStamp,elapsed,label,responseCode,success,...`).
- **Pre-existing root `jmeter.log`:** APE routes `-j` into isolated run directories (`<runDir>/.raw-jmeter.log` -> redacted `jmeter.log`), so any stale `jmeter.log` at the repository root is from an external invocation and can be safely ignored or removed.

---

## 5. Unresolved `${ape_corr_*}` Variables During 1-VU Replay

**Symptom:** `ape replay` (or `/ape-replay`) fails with HTTP 400/401/403/404 and the replay report flags unresolved `${ape_corr_*}` placeholders in outgoing requests.

**Cause:** An upstream response did not return the expected dynamic token, CSRF value, or entity ID (or the JSONPath/regex extractor did not match the live response shape).

**Fix:**
1. Open the 1-VU replay report (`JSON` and `Markdown`) under `artifacts/` to see which step failed to extract `${ape_corr_*}`.
2. Re-run correlation analysis (`ape exec "/ape-correlate --app <appId>"`) and review any `pending_approval` correlation rules — APE never auto-accepts uncertain high-impact correlations.
3. Recompile (`ape compile`) and re-run `ape replay` until 1-VU replay passes before requesting load execution approval.

---

## 6. JMX Import Rejected by Static Security Inspection

**Symptom:** `ape asset import <file.jmx> --app <appId> --engine jmeter` reports high/critical security findings or blocks import/approval.

**What APE's static inspector (`packages/integrations/src/performance-asset-importer.ts`) flags:**
- **XML External Entities (XXE):** `<!DOCTYPE` or `<!ENTITY` declarations in `.jmx` files.
- **Dangerous execution samplers/preprocessors:** `OSProcessSampler`, `BeanShellSampler` / `BeanShellPreProcessor` / `BeanShellPostProcessor`, or `JSR223` scripts invoking OS/shell execution (`Runtime.getRuntime().exec`, `ProcessBuilder`).
- **Embedded plaintext secrets:** Hardcoded `Authorization: Bearer ...`, passwords, API keys, JWTs, or PEM keys inside the `.jmx`.
- **Unauthorized target hosts:** Hardcoded hosts outside `policy.allowedDomains`.
- **Path traversal:** CSV dataset paths containing `..` or escaping the workspace root.

**Fix:** Remove XXE declarations and OS/BeanShell execution elements, replace hardcoded secrets with `${__P(ape_secret_*,)}` properties, ensure CSV paths stay within the workspace, and re-import.

---

## Related Documentation

- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md)
- [11.3 Execution Errors](EXECUTION_ERRORS.md)
- [10.6 Operational Safety](../10-security-and-reliability/OPERATIONAL_SAFETY.md)
- [12.4 Known Limitations](../12-reference/KNOWN_LIMITATIONS.md)
