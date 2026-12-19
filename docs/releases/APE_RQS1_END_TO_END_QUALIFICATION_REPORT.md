# APE RQS-1 Phase 3 — Full End-to-End Product Qualification Report

**Date:** 2026-12-18  
**Sprint:** APE RQS-1 — Release Qualification Sprint  
**Phase:** Phase 3 — Full End-to-End Product Qualification  
**Test Application:** Isolated local synthetic Node.js e-commerce HTTP application (`shop-synthetic` on `http://127.0.0.1:<ephemeralPort>`) inside `%TEMP%\ape-rqs1-phase3-*` (zero production data, zero production credentials, repository `.ape/` and `artifacts/` untouched)

---

## 1. End-to-End 29-Step Workflow Verification Matrix

| Step | Workflow Capability                                   | Execution Method / Evidence                                                                                                                                       | Status                              |
| ---- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 1    | Register application                                  | `ape app add shop-synthetic --url http://127.0.0.1:<port> --allow-domain 127.0.0.1` (`exit 0`)                                                                    | **PASS**                            |
| 2    | Discover application (OpenAPI + HAR + Source)         | `ape discover shop-synthetic --openapi ... --har ... --source ...` → `4` endpoints, `10` sensitive items redacted (`exit 0`)                                      | **PASS**                            |
| 3    | Inspect API topology                                  | `topology-graph.json` (`5` nodes, `6` edges), `authStrategy: cookie_session` + `bearer_jwt` + `csrf_form` (`X-CSRF-Token`)                                        | **PASS**                            |
| 4    | Explore browser pages                                 | `ape explore shop-synthetic --adapter deterministic --max-pages 4` → `4` pages (`deterministic-local`; live `ego(lite)` failed in Phase 1)                        | **PASS (Deterministic)**            |
| 5    | Capture requests and responses                        | Real HTTP requests sent to local synthetic app (`POST /login`, `GET /catalog`, `POST /cart`, `POST /checkout`) + `5` browser calls (`2` redacted)                 | **PASS**                            |
| 6    | Discover user journeys                                | `ape journey analyze shop-synthetic` → `2` journeys discovered (`jrn-checkout-flow-f04e008c`) (`exit 0`)                                                          | **PASS**                            |
| 7    | Generate Canonical Journey IR                         | Engine-independent `JourneyIRSchema` persisted under `artifacts/shop-synthetic/journeys/`                                                                         | **PASS**                            |
| 8    | Validate journeys                                     | `ape journey validate <journeyId> --app <appId>` → `exit 0, valid: true` (see doc drift `CLI-01`)                                                                 | **PASS**                            |
| 9    | Discover dynamic values                               | Extracted `session_cookie` (`SID`), `access_token`, `csrfToken`, `cartId` across login/cart/checkout steps                                                        | **PASS**                            |
| 10   | Create correlation rules                              | `CorrelationPlan` generated & validated cleanly (`correlationCompletenessPassed: true`)                                                                           | **PASS**                            |
| 11   | Validate authentication dependencies                  | Authenticated steps linked causally to `POST /api/v1/auth/login` producer                                                                                         | **PASS**                            |
| 12   | Create & validate workload model                      | `ape workload create` (`wl-shop-synthetic-concurrency`, 5 VUs, 30s) + `ape workload validate <id> --app <appId>` (`exit 0, valid: true`)                          | **PASS**                            |
| 13   | Generate k6 script                                    | `ape generate --engine k6` compiled `jrn-checkout-flow-f04e008c.wl-shop-synthetic-concurrency.js` (`SHA-256: f5bb924a...`)                                        | **FAIL (`SCR-01`)** — see Section 3 |
| 14   | Generate JMeter script                                | `ape generate --engine jmeter` compiled `.jmx` (`SHA-256: 800aa017...`, `exit 0`, static validation `true`; live JMeter 5.6.3 blocked by `JMX-01`)                | **CONDITIONAL (`JMX-01`)**          |
| 15   | Validate generated scripts                            | `ape validate` passed JMeter (`true`) and GET-only k6 (`true`), failed POST-containing k6 (`UNREDACTED_SECRET_IN_SCRIPT: inline_password`)                        | **FAIL (`SCR-01`)**                 |
| 16   | Obtain required execution approval                    | Unapproved `ape run` failed closed (`exit 1`, `APE_APPROVAL_REQUIRED`); `--approved-by rqs1-qa-lead` authorized run (`exit 0`)                                    | **PASS**                            |
| 17   | Execute bounded load tests                            | `run-9aac6979` (`completed`, `40` reqs) + historical baseline runs + degraded candidate `run-b0603a40` (deterministic local adapter)                              | **PASS (Deterministic)**            |
| 18   | Parse engine results                                  | `ape results run-9aac6979 --verify` parsed 40 samples; `3/3` SHA-256 artifact manifests verified (`integrityValid: true`)                                         | **PASS**                            |
| 19   | Collect available monitoring metrics                  | `DeterministicLocalMonitoringAdapter` returned `2` telemetry samples (`peakCpu=92.1%`, `peakDbLatencyMs=248ms`, `maxQueueDepth=24`)                               | **PASS (Deterministic)**            |
| 20   | Analyze performance                                   | `ape analyze run-b0603a40 --app shop-synthetic` (`exit 0`) + full `analyzePerformanceRun`                                                                         | **PASS**                            |
| 21   | Evaluate SLA                                          | Detected `3` SLA breaches on degraded run (`p95=452.5ms > 300ms`, `p99=595ms > 500ms`, `err=12.5% > 2%`)                                                          | **PASS**                            |
| 22   | Detect anomalies                                      | Z-score anomaly detector flagged `p95Ms` (`z=59`, `critical`) and `errorRatePct` (`z=12.5`, `critical`) vs. 2 historical runs                                     | **PASS**                            |
| 23   | Identify bottlenecks                                  | Identified `4` bottlenecks: `cpu_saturation` (`high`), `database_contention` (`high`), `error_spike` (`critical`), `endpoint_latency_tail` (`warning`)            | **PASS**                            |
| 24   | Generate capacity analysis                            | `observedThroughputRps=4.1`, `estimatedMaxSustainableRps=3.49`, `kneeOfCurveRps=2.62`, `headroomPct=-17.56%`, `saturationDetected=true`                           | **PASS**                            |
| 25   | Produce RCA separating facts, inferences & hypotheses | `5` `measuredFacts`, `2` `statisticalInferences`, `4` `hypotheses` (`2 corroborated_hypothesis`, `2 unverified_hypothesis`, **0 confirmed**), `4` recommendations | **PASS**                            |
| 26   | Compare against baseline                              | `ape baseline set` (`base-cebf8ae6`) + `ape compare base-cebf8ae6 run-b0603a40 --app shop-synthetic` → `verdict: "regression_detected"`                           | **PASS**                            |
| 27   | Generate final performance report                     | `ape report run-b0603a40 --app shop-synthetic --baseline base-cebf8ae6` → persisted `perf-8acb8da4.json` + `perf-8acb8da4.md` (`exit 0`)                          | **PASS**                            |
| 28   | Preserve evidence and artifacts                       | Artifact manifests & SHA-256 checksums persisted cleanly under `artifacts/shop-synthetic/`                                                                        | **PASS**                            |
| 29   | Inspect memory learning and provenance                | `RegressionPatternMemoryStore` learned versioned pattern (`knowledgeVersion: 1`, `occurrences: 1`); `ape memory inspect` → `0` corrupted                          | **PASS**                            |

---

## 2. Dynamic Master Orchestrator Coordination (`MasterSupervisor`)

To verify that `MasterSupervisor` dynamically coordinates specialist agents (rather than standalone direct function calls), a full 7-wave, 20-agent orchestration covering all 16 required specialist agent families (P2–P9) was executed with approval pause and cross-instance crash-recovery resume:

- **Orchestration ID:** `orch-5bebea09`
- **Plan ID:** `plan-cb9da41d`
- **Phase A (Initial `MasterSupervisor` Instance):**
  - Executed Waves 1–4 (`12` read-only specialist tasks across P2, P3, P4, P5).
  - Automatically paused at Wave 5 (`status: "paused_for_approval"`) when reaching `plan-cb9da41d-task-13` (`load-execution` / `p6-execution-agent`), emitting `approval_requested` and `objective_paused`.
- **Phase B (Fresh `MasterSupervisor` Instance — Recovery & Approval Resume):**
  - Invoked `sup2.resumeOrchestration('orch-5bebea09', { approveAllPending: true, approvedBy: 'rqs1-qa-lead' })`.
  - **Zero repeated work:** All 12 previously completed tasks remained at `attempts: 1` (never re-executed).
  - Unblocked Wave 5 → Wave 6 → Wave 7 (`task_unblocked: 7`), completing **`20/20` tasks** (`status: "completed"`).
- **Durable Event Log:** **`114` events** persisted (`objective_received: 1`, `plan_created: 1`, `task_created: 20`, `agent_selected: 21`, `task_delegated: 20`, `agent_result_received: 20`, `context_updated: 20`, `approval_requested: 1`, `objective_paused: 1`, `approval_received: 1`, `task_unblocked: 7`, `objective_completed: 1`).
- **Memory Provenance:** **`20` checksum-verified memory records** persisted across all 5 categories (`applications`, `journeys`, `correlations`, `engineering`, `performance`), **`0` corrupted files**.

### Complete Task DAG, Dependencies & Evidence Provenance (`orch-5bebea09`)

| Task ID                 | Capability                           | Assigned Specialist Agent          | Dependencies                    | Attempts | Status    | Persisted Memory Record (SHA-256 prefix)                                                             |
| ----------------------- | ------------------------------------ | ---------------------------------- | ------------------------------- | -------- | --------- | ---------------------------------------------------------------------------------------------------- |
| `plan-cb9da41d-task-1`  | `application-discovery`              | `p2-application-discovery-agent`   | _(root)_                        | 1        | completed | `applications/app-profile-shop-synthetic` (`fdeec5c92c98`)                                           |
| `plan-cb9da41d-task-2`  | `api-intelligence`                   | `p2-api-intelligence-agent`        | _(root)_                        | 1        | completed | `applications/endpoint-inventory-shop-synthetic` (`4862d5758768`)                                    |
| `plan-cb9da41d-task-3`  | `auth-discovery`                     | `p2-auth-discovery-agent`          | _(root)_                        | 1        | completed | `applications/auth-model-shop-synthetic` (`c115aabcf8f1`)                                            |
| `plan-cb9da41d-task-4`  | `application-topology`               | `p2-application-topology-agent`    | _(root)_                        | 1        | completed | `applications/topology-shop-synthetic` (`99f9c82a977a`)                                              |
| `plan-cb9da41d-task-5`  | `browser-exploration`                | `p2-browser-exploration-agent`     | _(root)_                        | 1        | completed | `applications/browser-trace-shop-synthetic` (`49d97f58f4c4`)                                         |
| `plan-cb9da41d-task-6`  | `journey-intelligence`               | `p3-journey-intelligence-agent`    | `task-1..5`                     | 1        | completed | `journeys/journey-catalog-shop-synthetic` (`85c322938417`)                                           |
| `plan-cb9da41d-task-7`  | `correlation-analysis`               | `p4-correlation-agent`             | `task-6`                        | 1        | completed | `correlations/correlation-plan-jrn-shop-synthetic` (`279a3e0aa3df`)                                  |
| `plan-cb9da41d-task-8`  | `parameterization`                   | `p4-parameterization-agent`        | `task-6`                        | 1        | completed | `correlations/parameterization-jrn-shop-synthetic` (`1505550e0a96`)                                  |
| `plan-cb9da41d-task-9`  | `test-data-intelligence`             | `p4-test-data-intelligence-agent`  | `task-6`                        | 1        | completed | `correlations/testdata-strategy-jrn-shop-synthetic` (`093f5c003694`)                                 |
| `plan-cb9da41d-task-10` | `workload-modelling`                 | `p5-workload-modelling-agent`      | `task-7..9`                     | 1        | completed | `engineering/workload-wl-plan-cb9da41d-task-10` (`8f22ff4ef0c8`)                                     |
| `plan-cb9da41d-task-11` | `script-generation`                  | `p5-script-generation-agent`       | `task-7..9`                     | 1        | completed | `engineering/script-plan-cb9da41d-task-11` (`96c3492349b4`)                                          |
| `plan-cb9da41d-task-12` | `script-validation`                  | `p5-script-validation-agent`       | `task-7..9`                     | 1        | completed | `engineering/script-val-plan-cb9da41d-task-12` (`be2a25e8698e`)                                      |
| `plan-cb9da41d-task-13` | `load-execution`                     | `p6-execution-agent`               | `task-10..12` _(approval gate)_ | 1        | completed | `performance/exec-run-plan-cb9da41d-task-13` (`be6f7c4e2185`), `ev-exec-agent-plan-cb9da41d-task-13` |
| `plan-cb9da41d-task-14` | `performance-analysis`               | `p7-performance-analysis-agent`    | `task-13`                       | 1        | completed | `performance/p7-performance-plan-cb9da41d-task-14` (`fbc54ddf6821`), `ev-p7-performance-...`         |
| `plan-cb9da41d-task-15` | `bottleneck-analysis`                | `p7-bottleneck-agent`              | `task-13`                       | 1        | completed | `performance/p7-bottleneck-plan-cb9da41d-task-15` (`179468a7dce1`), `ev-p7-bottleneck-...`           |
| `plan-cb9da41d-task-16` | `capacity-engineering`               | `p7-capacity-engineering-agent`    | `task-13`                       | 1        | completed | `performance/p7-capacity-plan-cb9da41d-task-16` (`121e7f9e42df`), `ev-p7-capacity-...`               |
| `plan-cb9da41d-task-17` | `root-cause-analysis`                | `p7-rca-agent`                     | `task-13`                       | 1        | completed | `performance/p7-rca-plan-cb9da41d-task-17` (`ea9c5d4e72e0`), `ev-p7-rca-...`                         |
| `plan-cb9da41d-task-18` | `regression-intelligence`            | `p7-regression-intelligence-agent` | `task-13`                       | 1        | completed | `performance/p7-regression-plan-cb9da41d-task-18` (`f29199ac9450`), `ev-p7-reg-...`                  |
| `plan-cb9da41d-task-19` | `recovery-and-adaptive-intelligence` | `p8-recovery-agent`                | `task-14..18`                   | 1        | completed | `performance/p8-recovery-plan-cb9da41d-task-19` (`f9bd50626004`), `ev-p8-...`                        |
| `plan-cb9da41d-task-20` | `security-policy-verification`       | `p9-security-policy-agent`         | `task-14..18`                   | 1        | completed | `applications/p9-security-plan-cb9da41d-task-20` (`7874f5480c07`), `ev-p9-sec-...`                   |

---

## 3. Defects Discovered During End-to-End Qualification

1. **Defect `SCR-01` (Release Blocker — Generated k6 Scripts with `POST` Steps Fail APE's Own Secret Scanner):**
   - `compileK6Script()` (`packages/integrations/src/script-generation.ts`) emits `JSON.stringify({ user: __ENV.APE_TEST_USER || 'synthetic-vu', password: __ENV.APE_TEST_PASSWORD || '' })` for every `POST` step (including non-auth steps like `/api/v1/cart` and `/api/v1/checkout`).
   - Immediately afterward, `validateGeneratedScriptContent()` invokes `detectUnredactedSecrets()`, whose `inline_password` regex matches `password: __ENV.APE_TEST_PASSWORD`, failing validation with `UNREDACTED_SECRET_IN_SCRIPT: Detected potential hardcoded secrets in generated script: inline_password` (`ape generate` and `ape validate` both exit with code `1`).
   - Verified control: a `GET`-only journey passed `ape generate --engine k6` and `ape validate` with `exit 0, valid: true`.

2. **Defect `CLI-01` (Operational Follow-Up — CLI Documentation Drift):**
   - `docs/cli/APE_CLI_REFERENCE.md` lists `ape journey validate <appId> [journeyId]` and `ape workload validate <appId> <workloadId>`, whereas the implemented CLI requires `ape journey validate <journeyId> --app <appId>` and `ape workload validate <workloadId> --app <appId>`.

3. **Note on `resultsByTaskId` Evidence Accounting on Resumed Runs (`OBS-01` — Informational):**
   - When `sup2.resumeOrchestration()` resumed `orch-5bebea09`, the returned `resultsByTaskId` contained results for the newly resumed 8 tasks (`task-13..20`, 8 evidence refs) while the 12 previously completed tasks (`task-1..12`) remained persisted on disk under `.ape/state/executions/result-*.json` and `.ape/memory/` without re-execution.

---

## 4. Phase 3 Verdict

The Master Orchestrator, approval pause/resume, cross-instance recovery, multi-source discovery, Journey IR, correlation engine, workload modelling, deterministic execution, performance intelligence, epistemic RCA, baseline regression detection, reporting, and memory learning all functioned cohesively end-to-end. However, **`SCR-01`** (k6 script generator + secret-scanner self-conflict on `POST` journeys) prevents clean out-of-the-box `ape generate --engine k6` + `ape validate` for authenticated or mutating journeys. Proceeding to **Phase 4 — Security and Operational Readiness**.
