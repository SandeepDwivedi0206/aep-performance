# 5.9 Script Storage and Reuse

Generating a load script once is useful — being able to version, audit, share, roll back, and re-run that exact script months later without opening a browser or calling an AI model is what turns ad-hoc testing into enterprise performance engineering.

---

## 1. What Is This Feature?

**Script Storage and Reuse** (`ape asset`) is APE's **P14 Reusable Performance Test Asset** registry. It separates temporary working outputs (`artifacts/<appId>/scripts/<engine>/<version>/`) from **versioned, immutable Reusable Assets** stored under `performance-tests/<application-id>/<asset-id>/versions/<semver>/` and indexed at `.ape/registry/assets-index.json`.

Every Reusable Asset follows a strict **7-state lifecycle**:
`DRAFT` -> `IMPORTED` -> `VALIDATING` -> `VALIDATED` -> `ACTIVE` -> `DEPRECATED` -> `BLOCKED`.

---

## 2. Why Do We Need It?

Think of the difference between a chef's scratchpad and a restaurant's published recipe book:

- **Immutability prevents silent drift:** Once a version (for example `1.0.0`) is validated or active, APE never overwrites it in place. Changes must be published as a new semantic version (`1.1.0`), and you can roll back cleanly (`ape asset rollback`) if a newer version misbehaves.
- **Clean separation of assets vs. execution runs:** Reusable test definitions live strictly under `performance-tests/<application-id>/<asset-id>/`, while immutable run outputs live strictly under `artifacts/runs/<asset-id>/<run-id>/`. They are never mixed.
- **Execution independence:** A saved, validated asset runs deterministically through JMeter or k6 with **zero** browser, `ego-lite`, Playwright, Journey IR reconstruction, script compilation, or runtime AI/LLM dependency.

---

## 3. How Does It Work?

The diagram below shows both asset ingestion paths (`ape asset register` for APE-generated scripts and `ape asset import` with quarantine + approval for external scripts) and the repeatable direct execution path.

```mermaid
flowchart TD
    subgraph Ingest["Asset Creation Paths"]
        Recorded["APE-Generated Script\n(ape asset register)"]
        Imported["Existing User .jmx or .k6.js\n(ape asset import)"]
    end

    Inspect["Static Security Inspection\n(Syntax, SHA-256, Secret Scan,\nDangerous Constructs, Path Containment, URL Policy)"]
    Quarantine["Status: IMPORTED (Untrusted)\nNo Auto-Execution Permitted"]
    ApproveImport["Operator Review and Approval\n(ape asset approve-import --approved-by <actor>)"]
    Registry["Versioned Immutable Asset Store\nperformance-tests/<appId>/<assetId>/versions/<semver>/\nIndex: .ape/registry/assets-index.json"]

    subgraph DirectRun["Repeatable Execution (Zero Browser, Zero AI, Zero Re-Discovery)"]
        Select["Select Asset, Semver, Engine, Profile, Environment\n(ape asset run <assetId>)"]
        Integrity["Verify SHA-256 Checksums and Trust Status"]
        ExecGate{"Approval Required?\n(Non-Smoke Profile or Imported Asset)"}
        Await["Pause: awaiting_approval\nSave checkpoint.json"]
        Resume["Resume with Approval\n(ape asset resume <runId> --approve --approved-by)"]
        Execute["Execute Directly via Local JMeter or Local k6"]
        RunArtifacts["Write Immutable Run Bundle\nartifacts/runs/<assetId>/<runId>/"]
    end

    Recorded --> Registry
    Imported --> Inspect --> Quarantine --> ApproveImport --> Registry
    Registry --> Select --> Integrity --> ExecGate
    ExecGate -- "Not Yet Approved" --> Await --> Resume --> Execute
    ExecGate -- "Approved or Smoke" --> Execute
    Execute --> RunArtifacts
```

*(Diagram source: [`docs/diagrams/SCRIPT_REUSE.mmd`](../diagrams/SCRIPT_REUSE.mmd))*

In plain English: Scripts enter the registry either by registering an APE-generated script (`ape asset register`) or by importing an existing `.jmx` or `.k6.js` script (`ape asset import`). Imported scripts are statically inspected and quarantined as `IMPORTED` until an operator approves them (`ape asset approve-import`). Once stored under `performance-tests/<appId>/<assetId>/versions/<semver>/` (with the active version materialized at the asset root), you can run them directly via `ape asset run`, verifying SHA-256 integrity, honoring approval checkpoints, and writing immutable results to `artifacts/runs/<assetId>/<run-id>/`.

---

## 4. How Does APE Implement It?

### Two Distinct Storage Locations

| Store | Path | Purpose | Mutability |
|---|---|---|---|
| **Generated Working Scripts** | `artifacts/<appId>/scripts/<engine>/<version>/` | Build outputs from `ape generate` | Working build artifacts |
| **Reusable Asset Store** | `performance-tests/<application-id>/<asset-id>/versions/<semver>/` | Versioned reusable scripts, manifests, datasets, workload profiles | **Immutable per semver** (active version materialized at asset root) |
| **Asset Registry Index** | `.ape/registry/assets-index.json` | Fast lookup of assets, versions, and lifecycle states | Managed atomically by APE |
| **Immutable Run Bundles** | `artifacts/runs/<asset-id>/<run-id>/` | Raw logs, JTL/NDJSON, summaries, checkpoints, reports | **Immutable per run** |

### The 7-State Asset Lifecycle

1. **`DRAFT`** — Initial unregistered or incomplete asset draft.
2. **`IMPORTED`** — External script ingested and statically scanned, quarantined as **untrusted** until operator approval.
3. **`VALIDATING`** — Undergoing static/integrity/policy validation.
4. **`VALIDATED`** — Passed validation and ready for activation.
5. **`ACTIVE`** — Currently promoted default version materialized at the asset root.
6. **`DEPRECATED`** — Retired version kept for auditability and historical comparison.
7. **`BLOCKED`** — Quarantined/denied due to security policy violation, secret detection, or dangerous construct.

### Technical Reference

- Asset CLI commands (`ape asset ...`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Asset architecture & manifest specs: [`docs/architecture/APE_PERFORMANCE_TEST_ASSET_ARCHITECTURE.md`](../architecture/APE_PERFORMANCE_TEST_ASSET_ARCHITECTURE.md), [`docs/architecture/APE_PERFORMANCE_TEST_ASSET_MANIFEST_SPEC.md`](../architecture/APE_PERFORMANCE_TEST_ASSET_MANIFEST_SPEC.md)
- Asset registry & runtime facade: [`packages/runtime/src/`](../../packages/runtime/src/)

---

## 5. How Can a User Use It?

```bash
# Register an APE-generated script as a reusable asset
pnpm ape asset register <appId> ...

# List all registered assets or inspect one asset
pnpm ape asset list
pnpm ape asset show <assetId>

# Validate an asset and inspect its version history
pnpm ape asset validate <assetId>
pnpm ape asset versions <assetId>

# Lifecycle transitions (never overwrites validated/active versions in place)
pnpm ape asset activate <assetId> --version <semver>
pnpm ape asset rollback <assetId> --version <semver>
pnpm ape asset deprecate <assetId> --version <semver>

# Compare runs or inspect run history / reports for an asset
pnpm ape asset compare <assetId> ...
pnpm ape asset runs <assetId>
pnpm ape asset report <runId>
```

For importing and running existing user-authored `.jmx` / `.k6.js` scripts, see [5.10 Existing Script Execution](EXISTING_SCRIPT_EXECUTION.md).

---

## 6. Example Scenario

After generating and validating `mock-shop`'s JMeter catalog script, you register it as a reusable asset `mock-shop-browse` at version `1.0.0`, validate it, activate it, and inspect its version history:

```bash
pnpm ape asset register mock-shop \
  --asset-id mock-shop-browse \
  --script artifacts/mock-shop/scripts/jmeter/v1/journey-browse-catalog.wl-load-10vu.jmx \
  --version 1.0.0

pnpm ape asset validate mock-shop-browse
pnpm ape asset activate mock-shop-browse --version 1.0.0
pnpm ape asset versions mock-shop-browse
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Asset registered: mock-shop-browse (v1.0.0)
Location: performance-tests/mock-shop/mock-shop-browse/versions/1.0.0/
Index updated: .ape/registry/assets-index.json
Status: ACTIVE (active version materialized at performance-tests/mock-shop/mock-shop-browse/)
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Version already exists / immutable error** | Attempted to overwrite an already validated or active semver (e.g., `1.0.0`). | Publish a new semantic version (`1.0.1` or `1.1.0`) and run `ape asset activate`. |
| **Checksum mismatch before run** | A file inside `performance-tests/<appId>/<assetId>/` was manually edited after registration. | Restore the unmodified file or publish a new semver version so checksums match. |
| **Secret detected in asset or CSV** | Plaintext password, token, cookie, API key, or private key found in manifest, script, or dataset. | Remove all plaintext secrets and use vault/environment variable references instead. |

---

## 9. Limitations

- **No in-place edits on released versions:** Immutability is enforced by design; every script or dataset edit requires a new semver version.
- **Local filesystem registry:** `.ape/registry/assets-index.json` and `performance-tests/` live locally in your Git repository (no external database service).

---

## 10. Related Capabilities

- [5.8 Script Generation](SCRIPT_GENERATION.md) — Generating scripts to register as assets
- [5.10 Existing Script Execution](EXISTING_SCRIPT_EXECUTION.md) — Importing external `.jmx` / `.k6.js` scripts safely and running assets directly
- [5.11 Test Execution](TEST_EXECUTION.md) — Detailed engine execution and timeout mechanics
