# APE Phase P13.14 — Independent Verification Evidence

**Date:** 2026-12-18  
**Audit Posture:** Fresh, isolated, strictly read-only multi-agent audit (Agents A–H)  
**Host Runtime:** Windows 10 (`win32`), Node.js `v25.2.1`, Apache JMeter `5.6.3`, `ego-browser` `0.6.5.32` (Chromium `158.0.8127.89`), `k6` binary **ABSENT**, `playwright` npm package **ABSENT**

---

## 1. Mandatory Build, Static Analysis & Regression Gate Evidence (Agent H)

| Gate | Command | Exit Code | Duration | Exact Verified Output |
| --- | --- | ---: | ---: | --- |
| Build | `pnpm run build` | `0` | `18.54 s` | `9/9` workspace packages built (`shared`, `memory`, `policy`, `agents`, `integrations`, `orchestrator`, `runtime`, `mcp`, `cli`), `0` errors |
| Typecheck | `pnpm run typecheck` | `0` | `19.62 s` | `9/9` packages + `tsc -p tsconfig.tests.json --noEmit`, `0` errors |
| Lint | `pnpm run lint` | `0` | `13.86 s` | `eslint .` — `0` errors, `0` warnings |
| Prettier (P13 `.ts` files) | `pnpm exec prettier --check` (`18` P13 `.ts` files) | `0` | `<3.70 s` | `18/18` P13 TypeScript source/test files clean |
| Prettier (P13 `.md` docs) | `pnpm exec prettier --check` (`5` P13 `.md` docs) | `1` | `2.44 s` | `5/5` new P13 Markdown docs failed Prettier (`P13.14-F50`) |
| Prettier (repo-wide) | `pnpm run format:check` | `1` | `6.66 s` | `16` files flagged (`11` pre-existing preserved baseline files + `5` new P13 Markdown docs) |
| Full Test Suite | `pnpm run test` | `0` | `112.96 s` (`111.05 s` Vitest) | **`35/35` test files passed, `203/203` tests passed, `0` failed, `0` skipped** |

### Specific Test Coverage Confirmed Green Inside `pnpm run test`
- `tests/unit/p13-intelligent-record-play.test.ts` — Recording, SSRF metadata check, Journey IR, correlation, test-data, JMeter/k6 compiler determinism, approval gate unit assertions: **PASS**.
- `tests/integration/p13-e2e-record-to-load-report.test.ts` — 20-step live `ego(lite)` + Apache JMeter `5.6.3` E2E (`36,261 ms`) + Mandatory Incomplete-Journey Negative E2E (`6,316 ms`): **PASS**.
- `tests/integration/p1-dynamic-orchestrator.test.ts` — `9/9` tests passed (`26,416 ms`), including `P12.7-F01` multi-hop diamond-DAG non-oscillation regression test: **PASS**.
- `tests/architecture/architecture-boundaries.test.ts` — Package boundaries & zero `node:fs` in `packages/agents/`: **PASS**.

---

## 2. Independent Architecture & Provenance Static Audit Evidence (Agents A & G)

- **Zero `node:fs` in `packages/agents/`:** Confirmed `0` code imports or fs API calls across `packages/agents/` via `Grep`.
- **Zero banned DB/UI dependencies:** Confirmed across all `10` `package.json` files (`pg`, `sqlite3`, `better-sqlite3`, `redis`, `mongodb`, `prisma`, `chromadb`, `express`, `fastify`, `react`, `next` = `0`).
- **Capability shadowing (`P13.14-F08`):** `live-correlation-analysis-agent` (`packages/runtime/src/live-agent-bindings.ts:1452-1460`) declares `test-data-intelligence` with `specializationWeight: 10`, shadowing `live-p13-test-data-agent` (`packages/agents/src/p13-record-play-agents.ts:86-109`, default weight `5`).
- **Orchestrator bypass (`P13.14-F07`):** `P13RecordPlayService.runObjectivePipeline()` (`packages/runtime/src/p13-record-play-service.ts:533-769`) runs Steps 1–4 and 6–8 outside `MasterSupervisor`, omits compiler/replay blueprints, triggers `DISCOVERY_BUNDLE_MISSING` on task 2 (`journey`), and ignores `orchReport.orchestration.status`.
- **Split CLI/MCP paths (`P13.14-F09`):** `/ape-journey`, `/ape-correlate`, `/ape-load`, `/ape-analyze`, `/ape-report` alias P10 handlers reading `artifacts/<appId>/<type>/` and `.ape/state/executions/`, while `/ape-record`, `/ape-data`, `/ape-compile`, `/ape-replay` and `@ape/mcp` use `artifacts/<type>/<appId>/`; `/ape-load` does not call `assertLoadExecutionGateSatisfied()`.
- **Provenance & Checksum Evidence (`P13.14-F18`, `F19`, `F35`):**
  - Heuristic correlations in `packages/integrations/src/p13-record-play-intelligence.ts:707, 766, 822, 857, 913, 943, 976` hardcode `provenance: 'recorded_fact'`.
  - `packages/runtime/src/p13-record-play-service.ts:504` defaults `scriptValidationPassed: params.journeyValidation?.valid ?? true`.
  - `packages/integrations/src/consolidated-reporting.ts:597, 632, 640` assigns `ds.rowCount` and `rep.totalSteps` to `artifactChecksums[].bytes`.
  - `packages/integrations/src/p13-compiler-and-replay.ts:1159-1164` hashes compact `draftReport` without `reportSha256` and writes pretty-printed JSON including `reportSha256`.

---

## 3. Independent Live Browser Recording & Journey IR Probes (Agents B & C)

All live probes ran in ephemeral `os.tmpdir()` workspaces against local `127.0.0.1` servers, with servers closed and temp directories removed in `finally`.

- **Run B1 (`ego-browser` `0.6.5.32`, Chromium `158.0.8127.89`):**
  - Server hits: `19` total (`18` on `127.0.0.1`, `1` cross-origin `<script>fetch` on `localhost`).
  - Persisted: `13/13` eligible non-static in-scope exchanges (`100%` of eligible final exchanges; `68.4%` of raw hits after 2 excluded static assets, 2 collapsed redirect hops, 1 WS upgrade, 1 cross-origin).
  - Recomputed SHA-256 checksums: **`5/5` payload files + `manifestSha256` exact match**.
  - Raw secret scan across all `6` disk files (9 injected secrets with `secretValue: true`): **`0` leaks**.
  - Defects observed: `0/13` cookies/`Set-Cookie` captured (`P13.14-F25`), `GET /api/binary` (`image/png`) reported `isBinary: false` (`P13.14-F24`), cross-origin fetch reached `serverB` live (`P13.14-F26`).
- **Run B2 (Unflagged `<input type="password">` fill):** Raw password persisted in `browser-actions.json` (`P13.14-F23`).
- **Run B3 (Read-Only `allowStateChanges: false` in `ego(lite)`):** `serverA` received live `POST /api/readonly-mutation` while `readOnlyEnforced: true` (`P13.14-F10`).
- **Run B4 (Domain Allowlist Bypass):** Recorded `1` request on `127.0.0.1` despite both `PolicyEngine` and `ApplicationRegistry` restricted to `['only-allowed.local']` (`P13.14-F01`).
- **Run B6 (`lateTest` & `postRedirTest`):**
  - `GET /api/late-response` (`450ms`) missed completely (`1/2 = 50%` non-static capture) while `capture-diagnostics.json` reported `completenessStatus: "complete", verifiedComplete: true` (`P13.14-F11`).
  - `POST /login-redirect` (`user=alice`) -> `302` (`Set-Cookie`) -> `GET /after-login` persisted only `GET /after-login` with `body: undefined, setCookies: []` (`P13.14-F12`).
- **Journey IR Probes (`C1`, `C1b`, `C2a`–`C2d`, `C3`):**
  - `C1` (8-step payment workflow): `8/8` step traceability verified, `0` secret hits, auth/assertions generated; observed `6` vs `19` dependency edges (`P13.14-F13`), linear `dependsOnStepIds` (`P13.14-F27`), `POST /api/payments?dryRun=false` grouped into `tx-search` (`P13.14-F28`).
  - `C1b`: Form-urlencoded login remained `"username=alice&password=[REDACTED]"` (`P13.14-F29`); numeric ID `"100"` corrupted `{"accountId":"100","amount":1000}` into `{"accountId":"${ape_corr_account_id}","amount":${ape_corr_account_id}0}` (`P13.14-F15`).
  - `C2a`/`C2b`/`C2d`: Correctly blocked `MISSING_AUTH_PREREQUISITE`, `MISSING_CORRELATION_PRODUCER` (body), `NON_CAUSAL_DEPENDENCY`, `ENGINE_SPECIFIC_LEAKAGE`, `UNREDACTED_SECRET_DETECTED`, `OUT_OF_ORDER_CORRELATION`.
  - `C2c`: `POST /api/auth/login` -> `DELETE /api/orders/ord-9999` returned `valid: true, errors: []` (`P13.14-F14`).

---

## 4. Independent Correlation, Compiler & Live Apache JMeter 5.6.3 Replay Probes (Agents D & E)

- **10-Category Correlation Probe:** `9/10` discovered (`csrf_token`, `jwt_access_token`, `session_id` header + cookie, `customer_id`, `account_id`, `resource_id`, `workflow_ref` header + body, `transaction_id`, `claim_id`); `refresh_token` missing (`P13.14-F30`).
- **Negative Correlation & Test-Data Probes:**
  - `low` (`0.35`), `medium` (`0.72`), `high` (`0.80`) all blocked both compilers until explicitly approved.
  - Explicitly `rejected` `high` (`0.95`) candidate silently flipped to `auto_approved` (`P13.14-F17`).
  - Ambiguous `{"customerId":"1001","accountId":"1001"}` auto-approved `customerId` at `0.93` (`P13.14-F16`).
  - Duplicate `paymentReference` alongside unique `vuIndex` missed collision detection (`P13.14-F31`); `csvColsReferencedInJmx: []` (`P13.14-F32`).
  - Secret scan across `journeyIr`, `correlationPlan`, `testDataPlan`, `csvDataset`, `jmx`: `0` raw/detector hits.
- **Compiler Determinism & XML Validity:**
  - JMeter JMX Run 1 == Run 2 SHA-256: `e102e4a2bbbb7dbced1f7c3ce469380c916a4938bb722c118f06720e201db91d` (`byteIdentical: true`); `.NET System.Xml.XmlDocument`: **`VALID`** (`7` samplers, `4` TransactionControllers, `6` JSONPostProcessors, `1` RegexExtractor, all 17 element checks passed).
  - k6 JS Run 1 == Run 2 SHA-256: `3125bf4ebc9f4bfbb6bd734869d6f6b16d13a99627ccf84ca5fbe468a6d926d4` (`byteIdentical: true`); observed `http.delete(url, { headers })` bug and 3 dropped assertion types (`P13.14-F33`).
  - Invalid IR / unapproved correlation / dirty TestData refusal: **`8/8` refused** (`APE_VALIDATION_ERROR`).
- **Live Real Apache JMeter `5.6.3` One-User Replay & Approved Load:**
  - Passing 1-VU Replay: `7/7` steps passed, `0` failed, `0` unreplaced placeholders on wire, `jtlSha256: 54827b3d...`, `reportSha256: e8ccd0ca...`.
  - Failing 1-VU Replay (wrong password): `passed: false`, `authenticationPassed: false`, `1/7` passed.
  - Replay-to-Load Gate: Blocked missing replay (`REPLAY_VALIDATION_REQUIRED`), failed replay (`REPLAY_VALIDATION_FAILED`), unapproved (`APPROVAL_REQUIRED`), missing approver (`APPROVAL_REQUIRED`), tampered JMX SHA-256 (`REPLAY_SCRIPT_MISMATCH`).
  - Approved Load (`2 VUs × 2 loops × 7 steps`): `28/28` HTTP requests succeeded, `0%` errors, `p95Ms: 4`, `4` isolated sessions, `0` unreplaced wire placeholders.
  - `/ape-replay --approved-by` slash command failed with read-only policy denial (`P13.14-F34`).
- **Host `k6` Check:** `Get-Command k6` empty; `LocalK6ExecutionAdapter.execute()` failed closed (`INTEGRATION_UNAVAILABLE`, `P13.14-F51`).

---

## 5. Independent Security Probe Evidence (Agent F)

- **Metadata / Scheme Blocks Verified:** `169.254.169.254`, `169.254.170.2`, `metadata.google.internal`, `0xa9fea9fe`, `2130706433`, `file://`, and credentialed URLs all blocked (`POLICY_VIOLATION`) in recorder.
- **Live Security Bypasses Reproduced:**
  - Recorder SSRF (`10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `evil.example.com`, unallowlisted `localhost`): reached outbound `fetch()` (`P13.14-F01`).
  - Replay SSRF (`10.0.0.50:8080`, `evil.example.com`): reached JMeter invocation (`P13.14-F01`).
  - `executeApprovedLoad`: unregistered production app and `http://169.254.169.254` with `99999` VUs reached JMeter invocation (`P13.14-F02`).
  - `ego(lite)` `302` redirect to disallowed `localhost:<portB>`: `2` live HTTP requests received by unauthorized canary server (`P13.14-F03`).
  - JMeter `5.6.3` `-Jape.auth.password`: plaintext canary logged verbatim into both replay and load `jmeter.log` (`P13.14-F04`).
  - Path traversal `../`: out-of-workspace writes (`recording.json`, `business-data.csv`) and reads (`RecordingArtifactStore.load`, `loadJourney`, MCP `ape_journey`) (`P13.14-F05`).
  - Async DNS rebinding checks: `0` occurrences across all P13 modules (`P13.14-F06`).
  - Non-sensitive query params (`?q=<jwt>&note=<pwd>`) and `redactSecrets: false` leaked raw secrets to `network-requests.json` (`P13.14-F20`); whitespace `approvedBy: " "` passed approval gate (`P13.14-F21`); replay report persisted raw URL query secret (`P13.14-F22`).

---

## 6. Data, Artifact & Read-Only Preservation Evidence (Agent H)

- **`.ape/` Preservation (Byte-for-Byte Exact Match):**
  - Directories: `32` (baseline `32`)
  - Files: `174` (baseline `174`)
  - Total Bytes: `290,481` (baseline `290,481`)
  - Manifest SHA-256: `31E5E138C1DBF87D7D578EDF0519FA0BAF5BA83D4BFEBC603728340FE61F48BF` (**EXACT MATCH**)
  - `.ape/.secrets.local.json`: `637D3FBEA4E5A6CA2412CD47B775E754F6596B002F623B4573F3E25F46AD4FED` (**EXACT MATCH**)
  - `.ape/config.json`: `EE627F4F5C2B79D373EE620DFFF3D56E08316F7FF249D42C09010D5F2C2772B8` (**EXACT MATCH**)
  - `.ape/indexes/memory-index.json`: `1586D611668A5AA70AC516C1940A2546D37F5943AD22803B539F1BC5F73471D8` (**EXACT MATCH**)
- **Protected Historical Reports (`APE_P11_*`, `APE_P12_*`):** `20/20` files verified intact (sorted aggregate SHA-256 `6050ED83361B2DB6863576B17D7CB7EC0AC4C0FDAF0BD25A74ED1D5BB35C9CB2`; all `7` `APE_P11_*` and baseline `APE_P12_*` hashes match P12.7 published checksums byte-for-byte).
- **Workspace Hygiene:** Root `jmeter.log` absent (`False`); zero source/test/config/lockfile changes; zero dependency installs; zero Git commits, pushes, merges, or PRs.
