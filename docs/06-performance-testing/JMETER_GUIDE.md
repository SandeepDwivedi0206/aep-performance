# 6.7 Apache JMeter Guide

**Apache JMeter** is one of APE's two real local load-testing engines (alongside Grafana k6). APE compiles Canonical Journey IR into standard JMeter `.jmx` test plans, validates 1-VU replays using JMeter, imports existing user-authored `.jmx` files safely, and parses both CSV and XML `.jtl` result logs.

---

## Prerequisites & Verification

1. **Java Runtime (JDK/JRE)** and **Apache JMeter** must be installed locally and reachable as `jmeter` on your `PATH`.
2. Verify that APE detects JMeter by running:

```bash
pnpm ape doctor
```

---

## How APE Compiles JMeter Scripts (`.jmx`)

When you run `ape generate <appId> --workload <wlId> --engine jmeter` (or `/ape-compile --engine jmeter`), APE generates a deterministic `.jmx` XML test plan under `artifacts/<appId>/scripts/jmeter/<version>/` containing:
- **Thread Groups** configured for your workload model (`concurrency` / `arrival_rate`), ramp-up, duration, and ramp-down
- **HTTP Cookie Manager** for session cookies
- **Timers** for think time and pacing
- **JSON / Regex Extractors** for approved dynamic correlations
- **Response Assertions** derived from Journey IR
- **Zero hardcoded secrets:** Credentials use `System.getenv` or runtime JMeter property placeholders injected ephemerally at execution time.

---

## How APE Executes Local JMeter (`local_jmeter`)

When executing a JMeter script via `ape run --engine jmeter --mode local` or `ape asset run`, APE invokes Apache JMeter in non-GUI (`-n`) mode:

```text
jmeter -n -t <script> -l jmeter-results.jtl -j .raw-jmeter.log \
  [-J<nonSensitive>=<val>] \
  [-q <temp-0600-secrets.properties>]
```

### Built-In Security & Reliability Handling

- **Ephemeral secret properties (`-q`):** Sensitive credentials are never passed on the command line via `-J` (which could be visible in OS process listings). Instead, APE writes them to a temporary `0600`-permissioned properties file passed via `-q` and **deletes that file in a `finally` block** as soon as JMeter exits.
- **Log scrubbing:** JMeter writes raw logs to `.raw-jmeter.log`; APE scrubs all sensitive tokens/secrets through `@ape/policy` before saving the clean `jmeter.log`.
- **CSV & XML JTL support:** APE's JTL parser supports both CSV and XML `.jtl` sample formats and computes exact `min`, `avg`, `p50`, `p90`, `p95`, `p99`, `max`, throughput, error rate, and per-endpoint breakdowns.
- **Timeout budget (`timeout-policy.ts`):** Accounts for **20 s startup overhead** + **15 s collection overhead** + **10% safety buffer (clamped 10 s..30 s)**, up to a **70-minute (`4,200,000 ms`)** hard ceiling.

---

## 1-VU Replay Validation (JMeter-Only)

In APE's P13 Record & Replay workflow (`ape replay` / `/ape-replay` / `ape_replay_journey`), `executeOneUserJMeterReplay` runs real Apache JMeter with **1 VU and 1 loop** and saves replay evidence to `artifacts/replays/<appId>/<replayId>/`. Note that 1-VU replay validation is currently **JMeter-only** (not implemented for k6).

---

## Importing Existing `.jmx` Scripts

You can import existing user-authored `.jmx` files with `ape asset import`. Before entering `IMPORTED` quarantine, APE's static inspector checks:
- File size `<= 10 MiB`, no NUL-byte binaries, valid XML syntax
- Zero raw secrets
- Blocks dangerous constructs: XXE `<!ENTITY>`, `SystemSampler` / `OSProcessSampler`, `Runtime.exec` / `ProcessBuilder`, `BeanShell`
- Flags `JSR223` scripts with a review warning and detects external JMeter plugins
- Enforces workspace path containment (blocks `..`, `file://`, UNC, absolute paths) and target URL policy/SSRF checks.

After inspection, explicitly approve the import via:

```bash
pnpm ape asset approve-import <assetId> --version <semver> --approved-by <actor>
```

---

## Real Measured JMeter Example (`run-ebd3e454`)

A real local JMeter execution against `mock-shop-jmeter` (`run-ebd3e454`) measured:
- `106` requests, `0` failed (`0%` error rate), `7.637 RPS`
- `min = 92 ms`, `avg = 255.15 ms`, `p50 = 249 ms`, `p90 = 405 ms`, `p95 = 423 ms`, `p99 = 456 ms`, `max = 468 ms`
- `step-1 GET /api/products`: 56 reqs (`p95 = 435 ms`); `step-2 GET /api/products/{id}`: 50 reqs (`p95 = 375 ms`)
- Estimated capacity: `~18.05 RPS` max sustainable, `13.54 RPS` knee, `57.69%` headroom.

---

## Technical Reference

- JMeter local execution & JTL parser: [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts)
- JMeter timeout overhead (`20s` startup, `15s` collection): [`packages/integrations/src/timeout-policy.ts`](../../packages/integrations/src/timeout-policy.ts)
- Troubleshooting JMeter issues: [11.4 JMeter Troubleshooting](../11-troubleshooting/JMETER_TROUBLESHOOTING.md)

---

## Related Chapters

- [5.6 Record and Replay](../05-working-with-ape/RECORD_AND_REPLAY.md)
- [5.10 Existing Script Execution](../05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md)
- [6.8 Grafana k6 Guide](K6_GUIDE.md)
- [11.4 JMeter Troubleshooting](../11-troubleshooting/JMETER_TROUBLESHOOTING.md)
