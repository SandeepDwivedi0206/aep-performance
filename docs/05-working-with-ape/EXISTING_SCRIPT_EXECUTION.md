# 5.10 Existing Script Execution

Many engineering teams already have battle-tested Apache JMeter (`.jmx`) or Grafana k6 (`.k6.js`) scripts built over months or years. APE lets you import those scripts safely, inspect them for security risks, approve them explicitly, and execute them repeatedly under APE's policy guardrails and reporting pipeline.

---

## 1. What Is This Feature?

**Existing Script Execution** (`ape asset import`, `ape asset approve-import`, `ape asset run`, `ape asset resume`, `ape asset cancel`) brings external user-authored `.jmx` and `.k6.js` scripts into APE's Reusable Asset store with mandatory **static security inspection**, **quarantine (`IMPORTED`)**, and **explicit human import approval** before first execution.

Once approved and active, executing the asset via `ape asset run` invokes local JMeter or k6 directly — with **zero** browser, `ego-lite`, Playwright, Journey IR reconstruction, script compilation, or runtime AI/LLM dependency.

---

## 2. Why Do We Need It?

**Checksum != Trust.** Computing a SHA-256 hash only proves a file has not changed since it was hashed — it never proves a script downloaded from a wiki or teammate is safe to run on your machine. A malicious or sloppy `.jmx` or `.k6.js` file could execute OS commands (`Runtime.exec`, `child_process`), leak hardcoded passwords, read files outside your workspace (`../` or `file://`), or attack an unauthorized production host.

APE's import pipeline solves this by:
- Statically inspecting every imported script **without ever executing it**.
- Holding imported scripts in `IMPORTED` quarantine until a human operator inspects the report and runs `ape asset approve-import`.
- Giving existing scripts the exact same immutable run bundles, SLA analysis, baseline comparisons, and self-contained HTML reports as APE-generated scripts.

---

## 3. How Does It Work?

1. **Import (`ape asset import`):** APE reads the external `.jmx` or `.k6.js` file, computes its SHA-256 digest, and runs static security inspection (file size, binary check, secret scan, syntax parse, dangerous construct scan, path containment, plugin check, target URL policy/SSRF check).
2. **Quarantine (`IMPORTED`):** Clean imports land in `IMPORTED` status (untrusted). Scripts with hard-blocked constructs or policy violations are marked `BLOCKED`. **APE never auto-executes an imported script.**
3. **Human Approval (`ape asset approve-import`):** An operator reviews the inspection findings and approves the version with `--approved-by <actor>` (or MCP tool `ape_approve_asset_import`).
4. **Direct Execution (`ape asset run`):** APE selects a workload profile (`smoke`, `load`, `stress`, `spike`, `endurance`, or `custom`), verifies SHA-256 integrity, enforces execution approval (pausing with `checkpoint.json` if needed, resumable via `ape asset resume`), and runs local JMeter or k6 directly.

---

## 4. How Does APE Implement It?

### Static Import Security Checks

| Check | What APE Inspects | Result |
|---|---|---|
| **Size & Binary Guard** | Enforces **10 MiB** max file size and rejects NUL-byte binaries. | Reject / `BLOCKED` |
| **Secret Scan** | Scans for embedded passwords, tokens, cookies, API keys, private keys. | Reject / `BLOCKED` |
| **Parse-Only Syntax Check** | Validates XML structure for `.jmx` and parse-only `vm.Script` syntax for `.k6.js` (**never executed**). | Reject if malformed |
| **Dangerous JMX Constructs** | Detects XXE `<!ENTITY>`, `SystemSampler` / `OSProcessSampler`, `Runtime.exec` / `ProcessBuilder`, `BeanShell`; flags `JSR223` warning. | `BLOCKED` (or warning for `JSR223`) |
| **Dangerous k6 Constructs** | Detects `eval` / `Function`, remote HTTP imports, `child_process` / `k6/x/exec`. | `BLOCKED` |
| **Workspace Path Containment** | Blocks `..` traversal, `file://` URIs, UNC paths, and absolute filesystem paths. | `BLOCKED` |
| **External Plugins & Target URLs** | Flags external JMeter plugins and validates target URLs against SSRF and workspace domain allowlists. | Risk classification / `BLOCKED` |

### Default P14 Asset Execution Profiles

| Profile | Default VUs | Default Iterations / Duration | Approval Required? |
|---|---|---|---|
| `smoke` | 1 VU | 1 iteration | **No** (for approved/registered assets) |
| `load` | 5 VUs | 2 iterations | **Yes** |
| `stress` | 15 VUs | Stepped/stress load | **Yes** |
| `spike` | 20 VUs | Surge profile | **Yes** |
| `endurance` | 5 VUs | 60 seconds | **Yes** |
| `custom` | User-specified | User-specified | **Yes** (subject to policy bounds) |

### Technical Reference

- CLI handlers (`asset import`, `approve-import`, `run`, `resume`, `cancel`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Static import inspector & asset runtime: [`packages/runtime/src/`](../../packages/runtime/src/), [`packages/policy/src/`](../../packages/policy/src/)
- MCP approval tool (`ape_approve_asset_import`): [`docs/architecture/APE_P14_MCP_TOOL_SPECIFICATION.md`](../architecture/APE_P14_MCP_TOOL_SPECIFICATION.md)

---

## 5. How Can a User Use It?

```bash
# 1. Import an existing JMeter (.jmx) or k6 (.k6.js) script into quarantine
pnpm ape asset import <appId> --script <path> --asset-id <assetId> --version <semver>

# 2. Review inspection report
pnpm ape asset show <assetId>

# 3. Explicitly approve the imported script before first execution
pnpm ape asset approve-import <assetId> --version <semver> --approved-by <actor>

# 4. Run the asset directly (smoke runs immediately; non-smoke may pause for approval)
pnpm ape asset run <assetId> --profile smoke
pnpm ape asset run <assetId> --profile load --approve --approved-by <actor>

# 5. Resume a paused run or cancel an active run
pnpm ape asset resume <runId> --approve --approved-by <actor>
pnpm ape asset cancel <runId>
```

---

## 6. Example Scenario

You have an existing JMeter test plan `existing-tests/checkout.jmx` for `mock-shop`. You import it, approve it after reviewing the inspection report, run a `smoke` check, and then run the `load` profile:

```bash
pnpm ape asset import mock-shop \
  --script existing-tests/checkout.jmx \
  --asset-id mock-shop-checkout \
  --version 1.0.0

pnpm ape asset approve-import mock-shop-checkout \
  --version 1.0.0 \
  --approved-by qa-lead

pnpm ape asset run mock-shop-checkout --profile smoke
pnpm ape asset run mock-shop-checkout --profile load --approve --approved-by qa-lead
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Import inspection passed (0 secrets, 0 dangerous constructs, paths contained)
Asset quarantined: mock-shop-checkout v1.0.0 (status: IMPORTED)
Import approved by qa-lead -> status: VALIDATED
Direct execution started (local_jmeter, zero browser/AI dependencies)
Run artifacts saved: artifacts/runs/mock-shop-checkout/run-12345678/
Reports generated: HTML, Markdown, JSON
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Execution refused: asset is `IMPORTED` (untrusted)** | `ape asset run` was called before `ape asset approve-import`. | Review `ape asset show <assetId>` and run `ape asset approve-import <assetId> --version <ver> --approved-by <actor>`. |
| **Asset marked `BLOCKED` on import** | Script contained `Runtime.exec`, `BeanShell`, `<!ENTITY>`, `eval`, `child_process`, hardcoded secrets, `..` path traversal, or a disallowed URL. | Remove the unsafe construct or secret, fix relative workspace paths, and re-import as a new version. |
| **Run paused in `awaiting_approval`** | A non-smoke profile (`load`, `stress`, `spike`, `endurance`) was started without `--approved-by`. | Resume with `pnpm ape asset resume <runId> --approve --approved-by <actor>`. |

---

## 9. Limitations

- **10 MiB script size limit:** Oversized test plans or embedded binary payloads are rejected during import.
- **No external JMeter plugin auto-downloads:** External plugins are flagged during static inspection and must already be installed in your local JMeter environment if approved.
- **No remote HTTP imports in k6:** k6 scripts importing remote `https://` modules at runtime are blocked for supply-chain safety.

---

## 10. Related Capabilities

- [5.9 Script Storage and Reuse](SCRIPT_STORAGE_AND_REUSE.md) — 7-state asset lifecycle and version management
- [5.11 Test Execution](TEST_EXECUTION.md) — How local JMeter and k6 execution and timeout budgets work
- [10.1 Security Overview](../10-security-and-reliability/SECURITY_OVERVIEW.md) — APE's defense-in-depth security model
