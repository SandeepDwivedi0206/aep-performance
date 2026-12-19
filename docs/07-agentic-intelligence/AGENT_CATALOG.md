# 7.2 Agent Catalog

This catalog documents every specialist agent registered in APE. It covers all **16 live runtime agents** (`deterministicTestAgent: false`) used during real APE CLI, Interactive, Cursor, and MCP operations, followed by a clear explanation of the **26 deterministic test agents** (`deterministicTestAgent: true`) used for automated testing.

---

## Universal Control Model (Applies to All 16 Live Agents)

Before reading individual entries, note four invariants that apply to **every single live agent** in APE:

- **Control Mode**: **100% Orchestrator-Controlled** — zero unsupervised execution. Every agent is invoked exclusively by `MasterSupervisor` through `AgentRegistry` + `RegistryAgentExecutor`, and only after `PolicyEngine` approves the task.
- **Execution Engine**: **Deterministic TypeScript** — zero remote LLM API calls (no OpenAI, Anthropic, or Ollama SDKs).
- **Result Contract**: Every agent returns a Zod-validated `AgentResult` containing `status`, `summary`, `output`, `findings`, `evidence`, `blockers`, `recommendedNextActions`, `confidence`, and `timestamps`, with all outputs scrubbed through `redactUnknownValue`.
- **Implementation Status**: All 16 live runtime agents listed below are **`IMPLEMENTED`**.

---

## Quick Summary Table (16 Live Runtime Agents)

| # | Agent ID | Version | Primary Capabilities | Read-Only Default | Requires Approval | Max Concurrency |
|---|---|---|---|---|---|---|
| 1 | `live-discovery-agent` | `1.0.0` | `application-discovery`, `live-exploration`, `browser-exploration`, `application-topology` | Yes | No | 4 |
| 2 | `live-auth-intelligence-agent` | `1.0.0` | `authentication-intelligence`, `auth-discovery` | Yes | No | 4 |
| 3 | `live-api-verification-agent` | `1.0.0` | `api-verification`, `api-intelligence` | Yes (mutations need approval) | No (unless mutating) | 4 |
| 4 | `live-journey-modeling-agent` | `1.0.0` | `journey-modeling`, `journey-intelligence` | Yes | No | 4 |
| 5 | `live-correlation-analysis-agent` | `1.0.0` | `correlation-analysis`, `parameterization`, `test-data-intelligence` | Yes | No | 4 |
| 6 | `live-workload-modeling-agent` | `1.0.0` | `workload-modeling`, `workload-modelling` | Yes | No | 4 |
| 7 | `live-script-generation-agent` | `1.0.0` | `script-generation`, `script-validation` | Yes | No | 4 |
| 8 | `live-load-execution-agent` | `1.0.0` | `load-execution` | **No** | **Yes** | 2 |
| 9 | `live-performance-analysis-agent` | `1.0.0` | `performance-analysis`, `bottleneck-analysis`, `capacity-engineering`, `regression-intelligence`, `root-cause-analysis`, `rca-analysis` | Yes | No | 4 |
| 10 | `live-report-generation-agent` | `1.0.0` | `report-generation` | Yes | No | 4 |
| 11 | `live-performance-asset-execution-agent` ("Agent O") | `1.1.0` | `performance-asset-execution`, `performance-asset-validation`, `performance-asset-import`, `performance-asset-register`, `performance-asset-cancel`, `performance-asset-resume` | **No** | **Yes** | 2 |
| 12 | `live-p13-recording-agent` | `1.0.0` | `intelligent-recording` | Yes | No | 2 |
| 13 | `live-p13-test-data-agent` | `1.0.0` | `test-data-intelligence` | Yes | No | 2 |
| 14 | `live-p13-validation-agent` | `1.0.0` | `journey-validation` | Yes | No | 2 |
| 15 | `live-p13-compiler-agent` | `1.0.0` | `intelligent-compilation` | Yes | No | 2 |
| 16 | `live-p13-replay-agent` | `1.0.0` | `one-user-replay` | Yes | No | 2 |

---

## Detailed Profiles of All 16 Live Runtime Agents

### 1. `live-discovery-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Explores an authorized web application to map routes, forms, navigation structure, and API endpoints.
- **Problem It Solves**: Eliminates manual clicking and guesswork when onboarding a new application for performance testing.
- **When It Runs**: During application exploration (`ape explore`, `/explore`, or early phases of an end-to-end orchestration objective).
- **Information It Receives**: `appId`, `targetUrl`, exploration depth/limits, optional browser adapter config (`ego(lite)` or Playwright), and read-only policy bounds.
- **Actions It Performs**: Runs `ApplicationDiscoveryService` under `PolicyEngine` allowlist and SSRF checks, crawls authorized routes, observes passive network traffic, and redacts sensitive headers/tokens.
- **What It Produces**: A schema-validated `DiscoveryBundle` saved to local memory (`.ape/memory/applications/`) plus findings, evidence references, and `recommendedNextActions` (such as auth discovery or API verification).
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Respects `AbortSignal` timeouts, returns structured `AgentBlocker` entries on unreachable targets or policy rejections, and allows supervisor retry/reassignment on transient network errors.

### 2. `live-auth-intelligence-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Identifies how an application authenticates users (cookies, Bearer JWTs, CSRF tokens, OAuth/SSO redirects, form login) without storing plaintext secrets.
- **Problem It Solves**: Prevents load scripts from failing with `401 Unauthorized` / `403 Forbidden` or accidentally leaking credentials into test artifacts.
- **When It Runs**: After discovery or when `/auth-agent` / authentication analysis is requested for an application.
- **Information It Receives**: `appId`, `targetUrl`, discovery bundle, credential profile references (never raw passwords in logs), and sanitized auth observations.
- **Actions It Performs**: Invokes `AuthorizedAuthTrafficObserver`, `analyzeAuthenticationProfile`, and `TokenLifecycleManager`, persisting only sanitized metadata via `saveSanitizedAuthProfile` and `AuthProfileStore`.
- **What It Produces**: A sanitized `AuthenticationProfile` and `SanitizedAuthObservation` records stored in `.ape/memory/`, with `recommendedNextActions` for API verification or correlation.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Fails closed if secrets cannot be resolved safely or target is out of scope; scrubs all error details through `redactSensitiveText`.

### 3. `live-api-verification-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Verifies discovered API endpoints for reachability, HTTP status codes, response schemas, latency baselines, and safe HTTP method behavior.
- **Problem It Solves**: Catches broken endpoints, missing headers, or unexpected status codes *before* generating load scripts.
- **When It Runs**: During `ape verify-api`, `/api-agent`, or following discovery/auth tasks in an orchestration plan.
- **Information It Receives**: `appId`, `targetUrl`, discovered endpoints, sanitized auth profile, and policy approval state (read-only `GET`/`HEAD`/`OPTIONS` by default; mutating methods require explicit approval).
- **Actions It Performs**: Runs `ApiVerificationEngine` against allowed endpoints, records HTTP observations as high-weight evidence (`http_observation`), and flags anomalies or auth failures.
- **What It Produces**: A schema-validated `ApiVerificationReport` stored in memory and artifacts, plus endpoint-level findings and blockers.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `90s`).
- **Failure Handling**: Rejects unapproved mutating requests via `PolicyEngine`, honors `AbortSignal` timeouts, and reports per-endpoint failures as structured findings/blockers without crashing the entire plan.

### 4. `live-journey-modeling-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Synthesizes multi-step end-to-end user journeys (Canonical Journey IR) from discovery bundles, verified APIs, and recorded sessions.
- **Problem It Solves**: Turns isolated URLs and API calls into realistic, ordered business transactions (e.g., Browse -> Search -> Cart -> Checkout).
- **When It Runs**: After discovery/API verification or during `/journey-agent` workflows.
- **Information It Receives**: `appId`, `DiscoveryBundle`, `ApiVerificationReport`, and any existing journey catalog records from memory.
- **Actions It Performs**: Runs `analyzeJourneys` and `validateJourneyIR`, classifies steps, assigns realistic think times, and persists catalog updates via `JourneyCatalogStore`.
- **What It Produces**: Validated `JourneyIR` definitions saved in `.ape/memory/journeys/` with findings and `recommendedNextActions` for correlation analysis.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Reports missing upstream discovery/API prerequisites as `blockers` / `missingInformation` so the supervisor can replan or pause cleanly.

### 5. `live-correlation-analysis-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Detects dynamic runtime values (session IDs, JWTs, CSRF tokens, entity IDs) passed between requests and builds extraction/parameterization rules.
- **Problem It Solves**: Solves the #1 reason recorded performance scripts fail on replay — hardcoded dynamic values that expire or collide across virtual users.
- **When It Runs**: After journey modeling and before script generation.
- **Information It Receives**: `appId`, `JourneyIR`, sanitized auth observations, and API verification responses.
- **Actions It Performs**: Calls `buildCorrelationPlan` and `validateCorrelationPlan`, identifies extractor rules (JSONPath, regex, header, cookie) and dataset parameterization bindings, and saves via `CorrelationPlanStore`.
- **What It Produces**: A validated `CorrelationPlan` in `.ape/memory/correlations/` with correlation findings and next-action recommendations for workload/script generation.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Flags unresolved dynamic values or secret-leakage risks as blockers rather than emitting unsafe scripts.

### 6. `live-workload-modeling-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Designs quantitative workload profiles (virtual users, ramp-up, steady-state duration, target RPS, think time, and SLA thresholds) for load, stress, spike, or soak tests.
- **Problem It Solves**: Translates business traffic goals into mathematically sound, policy-safe traffic shapes rather than arbitrary guesses.
- **When It Runs**: Before script generation or load execution (`ape plan`, `/workload-agent`).
- **Information It Receives**: `appId`, test type (`load`, `stress`, `spike`, `soak`, `capacity`), target VU/RPS hints, journey weights, and safety ceilings from `PolicyEngine`.
- **Actions It Performs**: Executes `buildWorkloadProfile`, `computeWorkloadPeakMetrics`, and `enforceWorkloadSafetyPolicy`, storing validated models via `WorkloadAndScriptStore`.
- **What It Produces**: A schema-validated `WorkloadModel` saved to `.ape/memory/performance/` with peak VU/RPS calculations and safety checks.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Rejects unsafe or out-of-policy workload ceilings via `PolicyViolationError` or structured blockers.

### 7. `live-script-generation-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Generates and validates deterministic performance test scripts for Apache JMeter (`.jmx`) or Grafana k6 (`.k6.js`).
- **Problem It Solves**: Eliminates hours of brittle manual XML/JavaScript scripting while enforcing correlation rules, assertions, and secret-free datasets.
- **When It Runs**: After journey, correlation, and workload modeling (`ape generate-script`, `/script-agent`).
- **Information It Receives**: `appId`, target engine (`jmeter` or `k6`), `JourneyIR`, `CorrelationPlan`, `WorkloadModel`, and output paths.
- **Actions It Performs**: Compiles deterministic JMX/k6 artifacts, runs static script validation checks, and stores artifact metadata via `WorkloadAndScriptStore`.
- **What It Produces**: A `GeneratedScriptArtifact` and `ScriptValidationReport` plus the actual `.jmx` or `.k6.js` script file on disk.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Fails with validation diagnostics if correlation bindings are broken, syntax validation fails, or secret scanning detects raw credentials.

### 8. `live-load-execution-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution; **requires human approval**)
- **Purpose**: Executes approved load, stress, spike, or soak tests using local Apache JMeter, local Grafana k6, or the offline deterministic simulator.
- **Problem It Solves**: Runs repeatable load tests safely with strict timeout budgets, process-tree termination on cancel/timeout, and automatic result parsing.
- **When It Runs**: During `ape run`, `/load-agent`, or execution phases of an orchestration plan — **only after** explicit operator approval (`approvedBy`) is recorded.
- **Information It Receives**: `appId`, `targetUrl`, `WorkloadModel`, script path, engine selection (`jmeter`, `k6`, `deterministic_local`), and operator approval metadata.
- **Actions It Performs**: Computes an elevated workload execution timeout budget (`calculateWorkloadExecutionBudget`), selects `LocalJMeterExecutionAdapter`, `LocalK6ExecutionAdapter`, or `DeterministicLoadExecutionAdapter`, supervises the child process through `ExecutionOrchestrator`, and parses raw JTL/NDJSON outputs.
- **What It Produces**: Structured run summary artifacts under `artifacts/<appId>/runs/<runId>/`, parsed latency/throughput/error metrics, and `recommendedNextActions` for performance analysis and reporting.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (`readOnlyByDefault: false`, `requiresApproval: true`, maxConcurrency `2`, base timeout `180s` elevated dynamically by workload budget).
- **Failure Handling**: Terminates process trees (`SIGTERM` / Windows `taskkill /T /F`) on timeout or cancellation, marks orphaned runs `interrupted`, and fails closed if `PolicyEngine` approval is missing.

### 9. `live-performance-analysis-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Analyzes completed load runs for SLA compliance, bottlenecks, capacity headroom, OLS trends, +3-run forecasts, Z-score anomalies, baseline regressions, and epistemic root-cause findings.
- **Problem It Solves**: Turns thousands of raw request timings into clear engineering verdicts while separating measured facts from unverified hypotheses.
- **When It Runs**: Automatically after every completed load run or on demand (`ape analyze`, `/analyze-agent`).
- **Information It Receives**: `appId`, `runId`, parsed execution result summary, up to 10 historical runs, and an optional saved baseline ID.
- **Actions It Performs**: Invokes `analyzePerformanceRun` and `compareAgainstBaseline`, storing validated intelligence payloads in `PerformanceIntelligenceStore`.
- **What It Produces**: A `PerformanceAnalysisReport` and optional `RegressionComparisonReport` containing measured facts, statistical inferences, capped-confidence hypotheses, and prioritized recommendations.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Gracefully degrades when optional telemetry (CPU/memory/DB) or historical runs are absent, explicitly lowering confidence scores and labeling derived estimates.

### 10. `live-report-generation-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Generates self-contained HTML, Markdown, and JSON performance reports (single-run and consolidated multi-run reports).
- **Problem It Solves**: Ensures every performance test produces an executive-ready, evidence-backed artifact without manual spreadsheet assembly.
- **When It Runs**: Automatically after every completed `ape run` or via `ape report <runId>` / `ape consolidated-report <appId>`.
- **Information It Receives**: `appId`, `runId` (or run list), `PerformanceAnalysisReport`, optional `RegressionComparisonReport`, and artifact output directories.
- **Actions It Performs**: Renders the 14-section HTML report (`performance-html-report.ts`), structured Markdown report, and schema-validated JSON payload (plus `ConsolidatedReportBuilder` for multi-run suites).
- **What It Produces**: `.html`, `.md`, and `.json` files under `artifacts/<appId>/reports/` and returns their verified filesystem paths.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (maxConcurrency `4`, timeout `60s`).
- **Failure Handling**: Validates all paths via `ensureSafeSubpath`, redacts any sensitive strings before write, and surfaces explicit `StorageCorruptionError` or `EntityNotFoundError` diagnostics if upstream run data is missing.

### 11. `live-performance-asset-execution-agent` ("Agent O", v1.1.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution; **requires human approval** for execution)
- **Purpose**: Manages the full reusable performance test asset lifecycle (import, static security inspection, registration, validation, deterministic JMeter/k6 execution, cancellation, and checkpoint resume).
- **Problem It Solves**: Allows teams to run saved or externally imported `.jmx` and `.k6.js` scripts deterministically without needing browsers, `ego(lite)`, Journey IR reconstruction, or recompilation.
- **When It Runs**: During `ape asset ...` CLI commands, `/ape-asset-*` Cursor commands, or MCP `ape_*_asset*` tool calls.
- **Information It Receives**: `assetId`, `version`, `environment`, `scriptPath` (for imports), workload overrides, baseline reference, and operator approval (`approvedBy`).
- **Actions It Performs**: Coordinates `PerformanceAssetRegistry`, `PerformanceAssetImporter`, and `PerformanceAssetExecutor` across the 7-state asset lifecycle (`DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`).
- **What It Produces**: Immutable versioned asset packages under `performance-tests/<application-id>/<asset-id>/` and immutable run artifacts under `artifacts/runs/<asset-id>/<run-id>/` (including `report.json`, `report.md`, `performance-analysis.json`, and `baseline-comparison.json`).
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (`readOnlyByDefault: false`, `requiresApproval: true`, maxConcurrency `2`).
- **Failure Handling**: Never auto-executes untrusted imported scripts (requires explicit `approve-import`), blocks scripts that fail static secret/risk inspection, terminates child processes cleanly on cancel, and supports checkpointed `resume`.

### 12. `live-p13-recording-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Coordinates policy-guarded browser workflow recording (`ego(lite)` / Playwright), verifies capture completeness and redaction, and catalogs recording metadata.
- **Problem It Solves**: Captures real user browser actions and HTTP network traffic cleanly so engineers do not have to hand-craft multi-step journeys from scratch.
- **When It Runs**: During P13 Record-and-Play workflows (`ape record ...`).
- **Information It Receives**: `appId`, `targetUrl`, recording session metadata, action timeline, and HTTP capture manifests.
- **Actions It Performs**: Validates `RecordingMetadataSchema`, verifies sensitive values are redacted, checks capture completeness, and persists metadata via `context.memory`.
- **What It Produces**: Cataloged recording records and `recommendedNextActions` for journey reconstruction and test-data classification.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (capability `intelligent-recording`, maxConcurrency `2`).
- **Failure Handling**: Reports incomplete captures or unredacted sensitive payloads as structured blockers.

### 13. `live-p13-test-data-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Classifies static, authentication, business, and runtime data in recorded journeys, enforces per-VU uniqueness/collision prevention, and verifies zero plaintext secrets in datasets.
- **Problem It Solves**: Prevents multi-user load tests from failing due to duplicate usernames, reused order IDs, or hardcoded secrets in CSV files.
- **When It Runs**: During P13 Record-and-Play workflows after recording and journey reconstruction.
- **Information It Receives**: `appId`, `JourneyIR`, and candidate `TestDataPlan` bindings.
- **Actions It Performs**: Validates `TestDataPlanSchema`, checks uniqueness and collision rules across virtual users, verifies zero plaintext secrets, and persists the plan to memory.
- **What It Produces**: A validated `TestDataPlan` and dataset binding findings.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (capability `test-data-intelligence`, maxConcurrency `2`).
- **Failure Handling**: Blocks progression if plaintext secrets are found in CSV/dataset references or if uniqueness guarantees cannot be satisfied.

### 14. `live-p13-validation-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Validates Canonical Journey IR integrity, step dependencies, correlation completeness, assertion coverage, and policy safety before script compilation.
- **Problem It Solves**: Catches structural journey defects early before compiling JMeter or k6 scripts.
- **When It Runs**: During P13 Record-and-Play workflows prior to compilation.
- **Information It Receives**: `appId`, `JourneyIR`, `TestDataPlan`, and `JourneyValidationReport` inputs.
- **Actions It Performs**: Evaluates `JourneyValidationReportSchema`, checks step ordering, dynamic variable resolution, and domain allowlist compliance.
- **What It Produces**: A validated `JourneyValidationReport` with pass/fail diagnostics and blockers.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (capability `journey-validation`, maxConcurrency `2`).
- **Failure Handling**: Returns `status: 'blocked'` with actionable remediation details when required variables or assertions are missing.

### 15. `live-p13-compiler-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Compiles validated Canonical Journey IR + `TestDataPlan` into deterministic JMeter (`.jmx`) or k6 (`.k6.js`) scripts.
- **Problem It Solves**: Guarantees reproducible, clean, correlation-aware load scripts directly from validated recorded journeys.
- **When It Runs**: During P13 Record-and-Play workflows after `live-p13-validation-agent` passes.
- **Information It Receives**: `appId`, validated `JourneyIR`, `TestDataPlan`, target engine (`jmeter` or `k6`), and compilation options.
- **Actions It Performs**: Invokes deterministic JMX/k6 compilers, verifies generated script syntax and checksums, and stores compilation evidence in memory.
- **What It Produces**: Compiled script artifacts and `recommendedNextActions` for 1-VU replay verification (`one-user-replay`).
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (capability `intelligent-compilation`, maxConcurrency `2`).
- **Failure Handling**: Returns structured compilation errors and blockers without overwriting previously validated assets.

### 16. `live-p13-replay-agent` (v1.0.0)
- **Status**: `IMPLEMENTED` | **Control**: Orchestrator-controlled (zero unsupervised execution)
- **Purpose**: Executes and validates a single-virtual-user (1-VU) replay of a compiled script to prove end-to-end functional correctness before promoting it to full load testing.
- **Problem It Solves**: Verifies that login, token extraction, dynamic correlation, and assertions actually succeed with 1 user before scaling to hundreds of users.
- **When It Runs**: During P13 Record-and-Play workflows immediately after script compilation.
- **Information It Receives**: `appId`, compiled script path, engine (`jmeter` or `k6`), and `OneUserReplayReport` configuration.
- **Actions It Performs**: Validates `OneUserReplayReportSchema`, inspects HTTP responses and correlation extraction success for the 1-VU smoke replay, and records evidence.
- **What It Produces**: A `OneUserReplayReport` confirming whether the script is ready to be promoted into a reusable performance test asset.
- **Invoked By**: `MasterSupervisor` via `AgentRegistry` + `RegistryAgentExecutor` (capability `one-user-replay`, maxConcurrency `2`).
- **Failure Handling**: Marks the replay `failed` or `blocked` with exact step-level HTTP status and extractor failure diagnostics so engineers can fix correlation before load execution.

---

## Deterministic Test Agents (26 Definitions in `packages/agents/src/`)

In addition to the 16 live runtime agents above, APE includes **26 deterministic test agent definitions** under `packages/agents/src/`.

- **How they are marked**: Every one of them sets `deterministicTestAgent: true` in its `AgentDefinition`.
- **When they are used**: Only when APE is started with `--test-mode` or `--deterministic-agents` (for example, during Vitest automated suites or offline orchestration simulations).
- **Why they exist**: They allow developers to verify DAG scheduling, conflict resolution, policy blocking, checkpoint recovery, and retry logic in milliseconds without hitting external networks or spawning JMeter/k6 binaries.
- **Honesty guarantee**: APE never silently substitutes deterministic test agents during normal live runs, and any report generated with non-real execution engines explicitly labels the engine used.

---

## Technical Reference

- **11 Core + Asset Live Agents**: [`packages/runtime/src/live-agent-bindings.ts`](../../packages/runtime/src/live-agent-bindings.ts)
- **5 P13 Record-and-Play Live Agents**: [`packages/agents/src/p13-record-play-agents.ts`](../../packages/agents/src/p13-record-play-agents.ts)
- **Agent O Definition**: [`packages/agents/src/performance-asset-agent.ts`](../../packages/agents/src/performance-asset-agent.ts)
- **Deterministic Test Agents**: [`packages/agents/src/`](../../packages/agents/src/)
- **Agent Contracts & Schemas**: [`packages/shared/src/contracts.ts`](../../packages/shared/src/contracts.ts)

---

## Related Chapters

- [7.1 Agent Overview](AGENT_OVERVIEW.md)
- [7.3 Agent Collaboration](AGENT_COLLABORATION.md)
- [7.4 Orchestration](ORCHESTRATION.md)
