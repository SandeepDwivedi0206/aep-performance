# APE Performance Testing & Consolidated Reporting Guide

**Workload Modeling:** `packages/integrations/src/workload-profiles.ts`
**Script Compilation:** `packages/integrations/src/script-generation.ts`
**Execution Engine:** `packages/integrations/src/execution-engine.ts` (`ExecutionOrchestrator`, `LocalK6ExecutionAdapter`, `LocalJMeterExecutionAdapter`, `DeterministicLoadExecutionAdapter`)
**Safety Enforcement:** `PolicyEngine.assertLoadTestWithinSafetyBounds` (`packages/policy/src/policy-engine.ts`)
**Consolidated Reporting:** `ConsolidatedReportBuilder` (`packages/integrations/src/consolidated-reporting.ts`)

---

## 1. Autonomous `/ape` Dynamic Workflow

Running `/ape <objective> [--app <id>] [--approve --approved-by <op>]` delegates end-to-end performance engineering to `MasterSupervisor` and `PlannerAdapter`:

- **Non-Hardcoded TaskGraph**: `PlannerAdapter` builds a dynamic DAG (`TaskGraph`) from the objective, active application context, and available specialist capabilities in `AgentRegistry`.
- **Dynamic Replanning**: Specialist agents emit `recommendedNextActions` referencing capabilities (never hardcoded successor agent IDs). For example, when `live-discovery-agent` detects authentication signals, it recommends `authentication-intelligence`, which in turn recommends `correlation-analysis` before script compilation.
- **Human-in-the-Loop Decisions**: Approval-gated tasks (`load-execution`, mutating API verification) pause cleanly (`paused_for_approval`) until authorized via `ApprovalInteractionHandler` (interactive prompt or `--approve --approved-by <operator>`).
- **Checkpoints & Resume**: Every specialist agent saves incremental checkpoints via `AgentContext.checkpoints.save(...)` under `.ape/state/checkpoints/`. Interrupted or paused orchestrations resume cleanly via `/resume <orchestrationId> [--approve-by <operator>]`.

---

## 2. Performance Test Profiles (`workload-profiles.ts`)

`buildWorkloadProfile(input)` constructs Zod-validated `WorkloadModel` profiles across four canonical test types (`PerformanceTestType`):

| Test Type                          | Command            | Stage Schedule (`WorkloadStage[]`)                                                                           | Primary Engineering Purpose                                                             |
| ---------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| **Load** (`load`)                  | `/load-agent`      | `ramp-up` -> `steady-state` -> `ramp-down`                                                                   | Validate expected production concurrency / arrival rate against SLA thresholds.         |
| **Stress** (`stress`)              | `/stress-agent`    | `stress-step-1` .. `stress-step-N` (2–8 steps) -> `ramp-down`                                                | Identify saturation curves and breaking points within an explicit `approvedMaxVus` cap. |
| **Spike** (`spike`)                | `/spike-agent`     | `baseline` -> `spike-surge` (5s) -> `spike-hold` -> `spike-recovery` -> `post-spike-baseline` -> `ramp-down` | Evaluate burst absorption, queuing behavior, and post-spike recovery latency.           |
| **Endurance / Soak** (`endurance`) | `/endurance-agent` | `endurance-ramp-up` -> `endurance-sustained-plateau` (>=120s) -> `endurance-ramp-down`                       | Detect memory leaks, connection pool exhaustion, and latency drift over sustained load. |

### Configurable Workload Parameters

Every `WorkloadModel` (`WorkloadModelSchema`) explicitly captures:

- **Concurrency & Arrival Rate**: `modelType` (`concurrency` or `arrival_rate`), `virtualUsers`, `baselineVus`, `peakVus`, `targetRps`.
- **Timing & Realism**: `rampUpSeconds`, `steadyStateSeconds`, `rampDownSeconds`, `thinkTimeMs` (default `1000`), `pacingMs` (default `0`).
- **Journey Mix & Test Data**: `journeyDistribution` (`JourneyWeight[]` summing to 100%) and `testDataDistribution` (`per_vu_unique`, `per_iteration_sequential`, `random`, `shared_pool`).
- **SLAs, Error Budgets & Stop Conditions**: `slaThresholds`, `errorBudgetPercent`, and `stopConditions` (`WorkloadStopCondition[]` with `metric`, `operator`, `threshold`, `abortTest`).

---

## 3. Centralized Load Safety Policies

Before any workload executes, `enforceWorkloadSafetyPolicy` and `live-load-execution-agent` invoke `PolicyEngine.assertLoadTestWithinSafetyBounds`:

- **Target Domain Allowlists**: Rejects any `targetUrl` whose hostname is outside policy `allowedDomains` (plus application `allowedDomains`).
- **Production-Target Restriction**: Blocks load generation against `environment === 'production'` when `blockProductionTargets: true` (default) unless explicitly overridden by policy and operator authorization.
- **Hard Resource Ceilings (`WorkloadSafetyBoundsSchema`)**:
  - `maxConcurrentUsers` (max VUs)
  - `maxRequestRateRps` (max RPS)
  - `maxDurationSeconds` (max total duration)
  - `stopOnErrorRatePercent` & optional `stopOnP95LatencyMs`
- **Stress Escalation Cap (`approvedMaxVus`)**: Stress workloads (`buildStressStages`) are strictly capped at `approvedMaxVus` and **never** auto-escalate beyond the operator-approved ceiling.
- **Mandatory Approval**: `/stress-agent`, `/spike-agent`, and `/endurance-agent` require `approvalRequirements: 'always'`; `/load-agent` requires explicit operator approval (`--approve --approved-by <operator>` in non-interactive mode, or interactive confirmation) before execution.

---

## 4. k6 & Apache JMeter Engine Integration

`ExecutionOrchestrator` (`packages/integrations/src/execution-engine.ts`) dispatches validated scripts to pluggable `LoadExecutionAdapter` implementations:

- **`LocalK6ExecutionAdapter`**: Executes compiled `.js` k6 scripts locally with real-time stdout/stderr streaming.
- **`LocalJMeterExecutionAdapter`**: Executes compiled `.jmx` Apache JMeter test plans in non-GUI mode.
- **`DeterministicLoadExecutionAdapter`**: Deterministic offline simulation adapter for CI and integration verification (`defaultExecutionMode: 'deterministic'`).

### Ephemeral Env-Only Secret Injection

When `live-load-execution-agent` runs an authenticated load test:

1. It resolves `SecretReference` entries from the active credential profile via `LocalSecretProvider.resolveRef(ref)`.
2. It injects raw values **only** into the child process's ephemeral environment map (`ephemeralEnv` as `APE_AUTH_<REF_NAME>` alongside `BASE_URL` and `APE_TARGET_URL`).
3. It passes `knownSecrets` into `redactSensitiveText` on every streamed log line (`onStreamLine`) and into `AgentResult` output scrubbing — **never** writing raw credentials to scripts, checkpoints, artifacts, or `.ape/memory/`.

---

## 5. Consolidated Performance Report & Epistemic Standards

`ConsolidatedReportBuilder` (`packages/integrations/src/consolidated-reporting.ts`, invoked via `/report` or `ape consolidated-report <appId>`) assembles a Zod-validated, secret-free `ConsolidatedPerformanceReport` in both JSON and Markdown containing:

- Application overview, exploration coverage, API inventory summary, API verification summary, authentication summary, journey coverage, correlation coverage, workload configuration, generated script details, and execution summary.

### Strict Epistemic Separation

Every consolidated report explicitly separates five epistemic categories (`ConsolidatedPerformanceReportSchema`) so engineering decisions are grounded in verifiable evidence:

1. **`measuredFacts` (`MeasuredFactEntry[]`)**: Directly observed metrics and counts (e.g., discovered endpoint counts, HTTP status codes, measured p50/p95/p99 latency, throughput RPS, error rates) linked to `evidenceRefs`.
2. **`statisticalInferences` (`StatisticalInferenceEntry[]`)**: Derived statistical conclusions (e.g., latency tail amplification, baseline regression deltas, capacity headroom estimates) with explicit `basis`, `confidence`, and `evidenceRefs`.
3. **`rcaHypotheses` (`RcaHypothesisEntry[]`)**: Candidate root-cause explanations with explicit `confidence`, `evidenceRefs`, and `falsificationCriteria` — never presented as proven facts without direct server/APM telemetry.
4. **`recommendations` (`ConsolidatedRecommendationEntry[]`)**: Prioritized engineering actions (`p0`–`p3` / `low`–`critical`) with `title`, `action`, `rationale`, and `evidenceRefs`.
5. **`limitations` (`string[]`)**: Explicit disclosure of missing telemetry, blocked mutating endpoints, deterministic vs. live execution mode, or truncated exploration boundaries.
