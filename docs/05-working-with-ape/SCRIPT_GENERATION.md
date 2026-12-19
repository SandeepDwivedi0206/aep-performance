# 5.8 Script Generation

Once you have a validated **Journey IR** and a **Workload Profile**, APE compiles them into clean, deterministic, versioned load-test scripts for **Grafana k6** (`.js`), **Apache JMeter** (`.jmx`), or **both** — complete with SHA-256 manifests and static security validation.

---

## 1. What Is This Feature?

**Script Generation** (`ape generate` and `ape validate`) transforms engine-independent Journey IR + Workload Profile + Correlation Plan + Sanitized Auth Profile into executable load scripts stored under `artifacts/<appId>/scripts/<engine>/<version>/`.

Each generated script is accompanied by two sidecar files:
- `.manifest.json` — Records engine, version, journey/workload provenance, and SHA-256 checksum.
- `.validation.json` — Records static validation results (syntax structure, zero raw secrets, correlation variable resolution).

---

## 2. Why Do We Need It?

Hand-writing JMeter XML (`.jmx`) or k6 JavaScript (`.js`) scripts for every new release is slow and error-prone: one forgotten extractor or hardcoded password can ruin a test or leak credentials into Git.

Script Generation gives you:
- **Fail-closed correlation safety:** A hard correlation gate blocks generation if mandatory dynamic variables are still unresolved.
- **Zero hardcoded secrets:** Credentials are referenced only via runtime environment variables (`__ENV` in k6, `System.getenv` / ephemeral properties in JMeter).
- **Dual-engine portability:** Pass `--engine both` to generate matching k6 and JMeter scripts from the exact same journey and workload.

---

## 3. How Does It Work?

The diagram below illustrates how APE enforces the correlation gate, compiles engine-specific scripts, runs static validation, and persists versioned artifacts.

```mermaid
flowchart TD
    Inputs["Inputs:\nJourney IR + Workload Profile +\nValidated Correlation Plan + Sanitized Auth Profile"]
    CorrGate{"Correlation Complete and\nAuth Rules Validated?"}
    BlockGen["Block Script Generation\n(Fail Closed)"]
    EngineChoice{"Target Engine"}
    K6Comp["Compile k6 Script (.js)\nRamping VUs/Arrival Rate, Auth Helpers,\nChecks, Extractors, __ENV Secret Refs"]
    JMXComp["Compile Apache JMeter Script (.jmx)\nThread Groups, CookieManager, Timers,\nJSON/Regex Extractors, Assertions, System.getenv"]
    Validate["Static Script Validation\n(SHA-256 Checksum, Zero Raw Secrets,\nSyntax Structure, Correlation Variables)"]
    Store["Persist Versioned Artifacts\nartifacts/<appId>/scripts/<engine>/<version>/\n(.js/.jmx + .manifest.json + .validation.json)"]

    Inputs --> CorrGate
    CorrGate -- "No" --> BlockGen
    CorrGate -- "Yes" --> EngineChoice
    EngineChoice -- "k6" --> K6Comp --> Validate
    EngineChoice -- "JMeter" --> JMXComp --> Validate
    Validate --> Store
```

*(Diagram source: [`docs/diagrams/SCRIPT_GENERATION.mmd`](../diagrams/SCRIPT_GENERATION.mmd))*

In plain English: APE checks that all required dynamic correlations and auth rules are resolved; if anything mandatory is missing, generation fails closed immediately. Otherwise, the compiler emits either a k6 `.js` script (with ramping stages, `checks`, extractors, and `__ENV` secret references), an Apache JMeter `.jmx` test plan (with Thread Groups, `CookieManager`, timers, JSON/Regex extractors, assertions, and `System.getenv` / property placeholders), or both. Finally, APE statically validates the output, computes its SHA-256 checksum, and writes the script alongside `.manifest.json` and `.validation.json`.

---

## 4. How Does APE Implement It?

- **Output Path Convention:**
  `artifacts/<appId>/scripts/<engine>/<version>/<journeyId>.<workloadId>.<js|jmx>`
  plus `<journeyId>.<workloadId>.<js|jmx>.manifest.json` and `.validation.json`.
- **Hard Correlation Gate:** If a journey step consumes a dynamic variable whose extractor is missing or still `pending_approval`, generation is blocked rather than emitting a broken script.
- **Static Script Validation (`ape validate`):** Verifies structural XML/JS syntax, checks that zero raw secrets exist in the file, validates correlation variable bindings, and verifies the SHA-256 digest.

### Technical Reference

- CLI handlers (`generate`, `validate`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Script compilers & static validators: [`packages/integrations/src/`](../../packages/integrations/src/)
- Script generation specialist agents: [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

### Generate Scripts (`ape generate`)

```bash
pnpm ape generate <appId> \
  --workload <workloadId> \
  [--engine k6|jmeter|both] \
  [--journey <journeyId>] \
  [--version v1]
```

### Validate a Script or Manifest (`ape validate`)

```bash
pnpm ape validate <scriptPathOrManifestPath>
```

---

## 6. Example Scenario

Generate both k6 and JMeter scripts for `mock-shop` using workload `wl-load-10vu` and journey `journey-browse-catalog`, then validate the JMeter script:

```bash
pnpm ape generate mock-shop \
  --workload wl-load-10vu \
  --journey journey-browse-catalog \
  --engine both \
  --version v1

pnpm ape validate artifacts/mock-shop/scripts/jmeter/v1/journey-browse-catalog.wl-load-10vu.jmx
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Scripts generated for mock-shop (version v1):
  k6:     artifacts/mock-shop/scripts/k6/v1/journey-browse-catalog.wl-load-10vu.js
          + .manifest.json + .validation.json
  jmeter: artifacts/mock-shop/scripts/jmeter/v1/journey-browse-catalog.wl-load-10vu.jmx
          + .manifest.json + .validation.json
Static validation: PASSED (zero secrets, valid syntax, correlations resolved)
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Blocked by correlation gate** | A mandatory dynamic variable has no approved extractor. | Resolve or approve the correlation rule (see [5.6 Record and Replay](RECORD_AND_REPLAY.md)), then re-run `ape generate`. |
| **Workload or journey not found** | Typo in `--workload` or `--journey`, or file missing from `artifacts/<appId>/`. | List valid IDs with `ape journey list --app <appId>` and check `artifacts/<appId>/workloads/`. |
| **Validation fails on raw secret** | A hardcoded token or password was manually inserted into a script. | Replace it with `__ENV.<VAR>` (k6) or a JMeter property/env reference, then re-validate. |

---

## 9. Limitations

- **Working artifacts vs. Reusable Assets:** Scripts under `artifacts/<appId>/scripts/` are working build outputs. For long-term semantic versioning, lifecycle promotion (`ACTIVE` / `DEPRECATED`), rollback, and repeatable direct runs without re-discovery, register them as Reusable Assets (see [5.9 Script Storage and Reuse](SCRIPT_STORAGE_AND_REUSE.md)).
- **Static validation does not hit the live server:** `ape validate` verifies syntax, checksums, and secret hygiene offline. Always run a 1-VU replay or smoke run to confirm live server compatibility.

---

## 10. Related Capabilities

- [5.7 Workload Designer](WORKLOAD_DESIGNER.md) — Defining the workload profile consumed by `ape generate`
- [5.9 Script Storage and Reuse](SCRIPT_STORAGE_AND_REUSE.md) — Promoting generated scripts into versioned immutable assets
- [5.11 Test Execution](TEST_EXECUTION.md) — Running generated scripts via `ape run`
- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md) and [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)
