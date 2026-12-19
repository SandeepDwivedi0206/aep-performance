# 10.6 Operational Safety

> **Scope:** Load safety caps, workload-aware execution timeouts, script import quarantine, execution independence, MCP safety boundaries, and read-only GitHub posture.

---

## Load Safety Bounds (`loadSafetyPolicy`)

To prevent accidental denial-of-service against staging or test infrastructure, `PolicyEngine` enforces hard load safety caps defined in [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts):

| Policy Setting | Default | Purpose |
|---|---|---|
| `maxConcurrentUsers` | `100` | Maximum virtual users (VUs) permitted in a workload profile. |
| `maxRequestRateRps` | `200` | Maximum target request rate (requests/second). |
| `maxTestDurationSeconds` | `3600` (1 hour) | Maximum workload duration. |
| `blockProductionTargetsByDefault` | `true` | Denies load execution against applications with `environment: "production"`. |
| `requireApprovalForStressTest` | `true` | Requires explicit operator approval before stress/spike/endurance escalation. |
| `requireApprovalForMutatingApiVerification` | `true` | Requires explicit approval before mutating API verification requests. |
| `allowProductionApiVerification` | `false` | Blocks API verification against production environments by default. |

---

## Workload-Aware Execution Timeouts

Standard tasks and load-execution tasks have separate, finite timeout budgets computed by [`packages/policy/src/timeout-policy.ts`](../../packages/policy/src/timeout-policy.ts):

### Hard Upper Bounds (Cannot Be Bypassed)

- `HARD_MAX_STANDARD_TASK_TIMEOUT_MS`: `600,000 ms` (10 minutes)
- `HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS`: `4,200,000 ms` (70 minutes)
- `HARD_MAX_ORCHESTRATION_DURATION_MS`: `7,200,000 ms` (2 hours)

### Workload Budget Calculation

For load-execution tasks, `calculateWorkloadExecutionBudget()` adds realistic startup, collection, and safety overhead to the scheduled workload duration so long tests are not killed prematurely:

| Engine | Startup Overhead | Result Collection Overhead | Safety Buffer |
|---|---|---|---|
| **JMeter** | `20,000 ms` (JVM cold start & JMX load) | `15,000 ms` (teardown, JTL flush/parse, SHA-256) | `10%` of workload (clamped `10s..30s`) |
| **k6** | `5,000 ms` (Go runtime & bundle parse) | `10,000 ms` (summary flush & SHA-256) | `10%` of workload (clamped `10s..30s`) |
| **Deterministic** | `1,000 ms` | `2,000 ms` | `2,000 ms` |

### Timeout Resolution Precedence

`resolveEffectiveTaskTimeout()` resolves timeouts in strict order:
1. `workload_budget` (for load-execution tasks; if an explicit timeout is shorter than the budget, APE elevates to the budget with a warning unless `allowExplicitBelowBudget` is set)
2. `explicit_task` (explicit caller override)
3. `agent_default` (agent's declared default timeout)
4. `policy_default` (`defaultTaskTimeoutMs`, default `30,000 ms`)

The resolved timeout is always clamped to the finite policy ceiling (`maxTaskTimeoutMs` for standard tasks; `maxLoadExecutionTimeoutMs` or `maxTestDurationSeconds * 1000 + 65,000 ms` for load tasks).

---

## Script Import Safety (Checksum != Trust)

When an operator imports an external `.jmx` or `.k6.js` file (`ape asset import` or MCP `ape_import_asset`), [`packages/integrations/src/performance-asset-importer.ts`](../../packages/integrations/src/performance-asset-importer.ts) enforces:

1. **Integrity vs. Trust:** Computing a SHA-256 digest verifies file integrity only — it **never** marks an external script as safe to execute.
2. **Mandatory Static Inspection:** Checks XML/JS syntax, embedded secrets, external JMeter plugins / risky constructs (XXE `<!DOCTYPE`/`<!ENTITY`, BeanShell, `OSProcessSampler`, `JSR223` shell execution, k6 `eval`/`Function` or remote HTTP imports), workspace path containment, and target URL policy compliance.
3. **Quarantine First:** Imported scripts enter `IMPORTED` status and **never auto-execute**.
4. **Explicit Operator Sign-Off:** First execution is blocked until an operator inspects the `ScriptInspectionReport` and runs:
   ```bash
   ape asset approve-import <assetId> --version <ver> --approved-by <actor>
   ```
   (or MCP `ape_approve_asset_import`).

---

## Execution Independence & Artifact Immutability

- **Zero browser/AI dependency on replay:** Executing a saved, validated performance test asset (`ape asset run`) runs deterministically via JMeter or k6 without requiring `ego(lite)`, Playwright, browser recording, Journey IR reconstruction, script compilation, or any LLM provider.
- **Strict directory separation:**
  - Reusable versioned test assets live under `performance-tests/<application-id>/<asset-id>/`.
  - Immutable execution run artifacts live under `artifacts/runs/<asset-id>/<run-id>/`.
  - Released or validated asset versions are never overwritten in place; publish a new semver version and use `activate` / `rollback` / `deprecate`.

---

## MCP & GitHub Safety Boundaries

- **MCP Server (`@ape/mcp`):** Exposes only 36 schema-validated tools, 2 static resources, 4 resource templates, and 4 prompts backed by `@ape/runtime`. Provides **zero** arbitrary shell execution, **zero** unrestricted filesystem access, and **zero** unrestricted outbound HTTP access. All inputs and outputs are scrubbed through `@ape/policy` redaction.
- **Read-Only `/ape-github` (`ape github`):** Strictly informational — inspects local git branch/status and prints guidance. It **never** commits, pushes, merges, creates PRs, or mutates repositories.

---

## Related Documentation

- [10.1 Security Overview](SECURITY_OVERVIEW.md)
- [10.2 Target Authorization](TARGET_AUTHORIZATION.md)
- [5.9 Script Storage and Reuse](../05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md)
- [8.3 GitHub Integration](../08-integrations/GITHUB_INTEGRATION.md)
- [12.2 Configuration Reference](../12-reference/CONFIGURATION_REFERENCE.md)
