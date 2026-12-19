# 6.8 Grafana k6 Guide

**Grafana k6** is APE's lightweight, Go-based JavaScript load-testing engine. APE compiles Canonical Journey IR into clean `.js` scripts, safely imports existing `.k6.js` scripts, executes `k6` locally with ephemeral environment variables, and parses streaming NDJSON results into full performance intelligence reports.

---

## Prerequisites & Verification

1. **Grafana k6** must be installed locally and available as `k6` on your `PATH`.
2. Verify that APE detects `k6` by running:

```bash
pnpm ape doctor
```

---

## How APE Compiles k6 Scripts (`.js`)

When you run `ape generate <appId> --workload <wlId> --engine k6` (or `/ape-compile --engine k6`), APE emits a versioned JavaScript script under `artifacts/<appId>/scripts/k6/<version>/` containing:
- **Ramping VUs or Ramping Arrival-Rate stages** matching your workload profile
- **Authentication helpers** reading credentials strictly from `__ENV` (zero hardcoded secrets)
- **Dynamic correlation extractors** for approved JSON/header/cookie rules
- **k6 `check()` assertions** derived from Journey IR
- **Companion sidecars:** `.manifest.json` (SHA-256 provenance) and `.validation.json` (static validation evidence).

---

## How APE Executes Local k6 (`local_k6`)

When executing a k6 script via `ape run --engine k6 --mode local` or `ape asset run`, APE invokes:

```text
k6 run --out json=k6-results.ndjson <script>
```

### Ephemeral Environment Variables & Parsing

- **Ephemeral child-process env vars:** APE injects runtime parameters strictly into the child `k6` process environment — including `APE_BASE_URL`, `APE_VUS`, `APE_DURATION`, `APE_STAGES`, and `APE_AUTH_*` — without writing plaintext secrets into the script or manifest.
- **NDJSON parsing:** APE streams and parses `http_req_duration` and request status points from `k6-results.ndjson` into the exact same normalized `result-summary.json` schema used by JMeter.
- **Timeout budget (`timeout-policy.ts`):** Accounts for **5 s startup overhead** + **10 s collection overhead** + **10% safety buffer (clamped 10 s..30 s)**, up to a **70-minute (`4,200,000 ms`)** hard ceiling.

---

## Importing Existing `.k6.js` Scripts

You can import existing user-authored `.k6.js` scripts using `ape asset import`. Before landing in `IMPORTED` quarantine, APE's static inspector validates:
- File size `<= 10 MiB`, no NUL-byte binaries
- **Parse-only syntax check via `vm.Script`** (the script is **never executed** during inspection)
- Zero raw secrets
- Blocks dangerous constructs: `eval`, `Function`, remote HTTP imports (`https://...`), `child_process`, and `k6/x/exec`
- Enforces workspace path containment (blocks `..`, `file://`, UNC, absolute paths) and target URL policy/SSRF checks.

Approve an inspected import before its first run:

```bash
pnpm ape asset approve-import <assetId> --version <semver> --approved-by <actor>
```

---

## Key Difference vs. JMeter in APE

- **Faster startup:** k6 uses a 5 s startup overhead budget vs. JMeter's 20 s JVM startup budget, making k6 snappy for local developer iterations and short spikes.
- **No 1-VU Replay adapter yet:** P13 1-VU replay (`ape replay` / `executeOneUserJMeterReplay`) currently runs on **JMeter only**. For k6 assets, use `ape asset run <assetId> --profile smoke` (1 VU, 1 iteration) as your quick live verification step.

---

## Technical Reference

- k6 local execution & NDJSON parser: [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts)
- k6 timeout overhead (`5s` startup, `10s` collection): [`packages/integrations/src/timeout-policy.ts`](../../packages/integrations/src/timeout-policy.ts)
- Troubleshooting k6 issues: [11.5 k6 Troubleshooting](../11-troubleshooting/K6_TROUBLESHOOTING.md)

---

## Related Chapters

- [5.8 Script Generation](../05-working-with-ape/SCRIPT_GENERATION.md)
- [5.10 Existing Script Execution](../05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md)
- [6.7 Apache JMeter Guide](JMETER_GUIDE.md)
- [11.5 k6 Troubleshooting](../11-troubleshooting/K6_TROUBLESHOOTING.md)
