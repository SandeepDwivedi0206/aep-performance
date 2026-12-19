# 7.6 Policy and Guardrails

Performance testing tools are powerful: pointed at the wrong URL or run with the wrong concurrency, a load generator can accidentally degrade a live production service. APE treats safety as a **hard architectural invariant**, not an optional checklist.

Every single task dispatch, outbound HTTP request, script import, and load execution passes through **`PolicyEngine`** (`@ape/policy`). Neither specialist agents, nor the planner, nor CLI/Cursor/MCP adapters can bypass it.

---

## The Six Mandatory Security Controls

`PolicyEngine` enforces six non-negotiable controls across every APE operation:

| # | Control | Plain-English Meaning | What Happens on Violation |
|---|---|---|---|
| 1 | **Allowed Target Domains (`allowedDomains`)** | APE only talks to hostnames you explicitly authorized in workspace policy, plus SSRF protections blocking unauthorized internal/metadata targets. | Immediate `PolicyViolationError`; zero packets sent. |
| 2 | **Read-Only Exploration by Default** | Discovery, auth analysis, and API verification default to read-only (`GET`, `HEAD`, `OPTIONS`). Mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) are blocked unless explicitly approved. | Blocked or paused in `needs_approval`. |
| 3 | **Approval-Required Actions (`approvalRequiredActions` / `requiresApproval`)** | High-impact actions — including all load execution (`live-load-execution-agent`, `live-performance-asset-execution-agent`), production targets, and adaptive load increases — require explicit human approval with `approvedBy` attribution. | Task pauses in `needs_approval` / `awaiting_approval`; fails closed in non-interactive mode without `--approve --approved-by`. |
| 4 | **Maximum Task Attempts (`maxTaskAttempts`)** | Caps how many times any task can be retried across transient failures and crash recoveries. | Task stops retrying and transitions to `failed`. |
| 5 | **Execution Timeouts (`defaultTaskTimeoutMs` / `maxTaskTimeoutMs`)** | Enforces strict wall-clock limits via `AbortController` (and workload-calculated budgets for JMeter/k6 runs), terminating child process trees if exceeded. | Process killed cleanly (`SIGTERM` / `taskkill /T /F`); run marked `timed_out`. |
| 6 | **Delegation & Fan-Out Limits** | Enforces `maxDelegationDepth`, `maxTasksPerPlan`, `maxConcurrentTasks`, and `maxReplanIterations: 5` so orchestration can never spiral into runaway tasks. | Replan or dispatch rejected with a clear policy diagnostic. |

---

## Fail-Closed Human Approval Model

APE's `ApprovalInteractionHandler` (`@ape/runtime`) operates on a strict **fail-closed** principle:

- **Interactive mode (`ape interactive`)**: APE displays the exact action, target environment, risk level, and workload impact, then waits for explicit operator confirmation and identity attribution.
- **Non-interactive CLI & MCP mode**: If an action requires approval and the caller did not supply both explicit approval and a non-empty `approvedBy` actor string (e.g., `--approve --approved-by "qa-lead@company.com"`), APE refuses to execute and returns `needs_approval` with the exact resume command.
- **No silent auto-approval**: High-risk actions, production environments, untrusted imported scripts, and adaptive workload increases can **never** be auto-approved.

---

## Import Safety: Checksum != Trust

When importing existing team JMeter (`.jmx`) or k6 (`.k6.js`) scripts into APE's reusable asset library (`ape asset import`), APE enforces a strict separation between **integrity** and **trust**:

- Computing a **SHA-256 checksum** proves the file was not modified in transit — it **never** proves the script is safe to execute.
- Every imported script must pass static security inspection:
  - XML / JavaScript syntax validation,
  - SHA-256 digest calculation,
  - Embedded plaintext secret scan,
  - External plugin / risky construct detection (e.g., shell/Groovy/system-exec constructs),
  - Workspace path containment (`ensureSafeSubpath`),
  - Target URL allowlist policy check, and
  - Risk classification.
- Imported scripts start in `IMPORTED` status and **never auto-execute**. An operator must explicitly inspect and approve them via `ape asset approve-import <asset-id> --version <ver> --approved-by <actor>` (or MCP `ape_approve_asset_import`) before first execution.

---

## Mandatory Secret Redaction & Filesystem Containment

Two additional guardrails protect your environment and repository continuously:

1. **Secret Redaction Everywhere**: Every `RuntimeEvent`, CLI output, Markdown/HTML/JSON report, and memory record is scrubbed through `redactSensitiveText` and `redactUnknownValue` (`@ape/policy`). Raw passwords, API keys, Bearer tokens, cookies, and private keys are never persisted in `.ape/`, manifests, CSV datasets, or logs.
2. **Filesystem Containment**: All external IDs (`appId`, `assetId`, `runId`, `taskId`) are validated against `SafeIdentifierSchema`, and every filesystem path is resolved exclusively through `ensureSafeSubpath` to block `..` directory traversal attacks.

---

## Technical Reference

- **Policy Engine**: [`packages/policy/src/policy-engine.ts`](../../packages/policy/src/policy-engine.ts)
- **Secret Redaction**: [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts)
- **Approval Interaction Handler**: [`packages/runtime/src/approval-handler.ts`](../../packages/runtime/src/approval-handler.ts)
- **Security Policy Rules**: [`.cursor/rules/ape-security.mdc`](../../.cursor/rules/ape-security.mdc)
- **Asset & MCP Safety Rules**: [`.cursor/rules/ape-assets-mcp.mdc`](../../.cursor/rules/ape-assets-mcp.mdc)

---

## Related Chapters

- [7.4 Orchestration](ORCHESTRATION.md)
- [7.7 Recovery and Self-Healing](RECOVERY_AND_SELF_HEALING.md)
- [10.1 Security Overview](../10-security-and-reliability/SECURITY_OVERVIEW.md)
- [10.2 Target Authorization](../10-security-and-reliability/TARGET_AUTHORIZATION.md)
