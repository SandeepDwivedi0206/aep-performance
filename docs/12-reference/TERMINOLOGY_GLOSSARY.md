# 12.3 Terminology Glossary

> **Scope:** Plain-English definitions of core APE, performance engineering, security, and agentic orchestration terms used across this handbook and codebase.

---

| Term | Definition |
|---|---|
| **Agent (`AgentExecutor`)** | A specialized capability module registered in `AgentRegistry` (`@ape/agents`) that receives a typed `AgentTask`, reads/writes only through `AgentContext.memory` and `AgentContext.checkpoints`, and returns a structured `AgentResult`. |
| **Approval Gate (`needs_approval` / `awaiting_approval`)** | A fail-closed pause enforced by `PolicyEngine` or `ApprovalInteractionHandler` before high-risk actions (load tests, stress/spike/soak tests, mutating API checks, imported script execution) until an operator provides explicit attribution (`--approved-by <actor>`). |
| **Artifact Immutability** | APE's rule that completed run outputs under `artifacts/runs/<asset-id>/<run-id>/` are never overwritten or mixed with reusable test assets under `performance-tests/<application-id>/<asset-id>/`. |
| **Audit Hash Chain (`audit-log.ndjson`)** | Append-only local audit log under `.ape/state/audit-log.ndjson` where every entry includes `prevHash` (starting from `GENESIS`) and a SHA-256 `entryHash`, verified via `ape security verify`. |
| **Baseline** | A reference execution run saved via `ape baseline set` against which candidate runs are compared (`ape compare`, `ape report`) to detect latency, throughput, or error-rate regressions. |
| **Canonical Journey IR** | Structured, engine-independent intermediate representation of a multi-step business workflow (steps, dependencies, think times, assertions, dynamic correlations) compiled deterministically into JMeter `.jmx` and/or k6 `.k6.js` scripts. |
| **Checksum != Trust** | APE's import security rule: a SHA-256 digest verifies file integrity only and never authorizes executing an untrusted external `.jmx` or `.k6.js` script without static inspection and explicit `approve-import`. |
| **Checkpoint** | Durable, atomically persisted JSON snapshot of task or run progress (`.ape/state/checkpoints/` or `checkpoint.json`) enabling safe pause, crash recovery, and resume. |
| **Correlation (`${ape_corr_*}`)** | Extracting a dynamic value (CSRF token, session ID, entity ID, auth token) from one HTTP response and injecting it into subsequent requests so virtual users replay stateful workflows accurately. |
| **Deterministic Mode (`deterministic`)** | Local synthetic execution mode (default for `ape run`) that simulates metrics without spawning live `k6` or `jmeter` binaries. Reports always disclose `deterministic_local` explicitly. |
| **`ego(lite)`** | APE's primary local Chromium-based browser automation and network recording engine (`ego-browser`), used for read-only exploration and P13 browser recording. |
| **Endurance (Soak) Test** | Sustained load test over an extended duration to detect memory leaks, connection pool exhaustion, and gradual latency drift. |
| **Epistemic RCA** | Root-cause analysis that strictly separates **measured facts**, **inferences**, and **unverified hypotheses** (with falsification steps) so reports never present speculation as fact. |
| **Execution Independence** | APE's guarantee that executing a saved, validated reusable performance test asset (`ape asset run`) runs deterministically via JMeter or k6 without requiring a browser, `ego(lite)`, Playwright, Journey IR reconstruction, or any LLM provider. |
| **Fail-Closed** | Security design principle where APE halts and refuses to proceed whenever an authorization check, encryption backend, authentication step, or binary prerequisite is missing or invalid. |
| **JMeter (`.jmx` / `.jtl`)** | Apache JMeter open-source load-testing engine; `.jmx` is its XML test plan format and `.jtl` is its sample result log format. |
| **k6 (`.k6.js`)** | Grafana k6 JavaScript-based load-testing engine outputting NDJSON/JSON metrics summaries. |
| **Load Test** | Performance test exercising expected normal or peak concurrent traffic to verify SLA compliance. |
| **`LocalSecretProvider`** | APE's encrypted local credential vault managing `.ape/.secrets.local.json` with AES-256-GCM (Windows DPAPI key wrapping on `win32`; `scryptSync` + `APE_VAULT_KEY` on Linux/macOS). |
| **`MasterOrchestratorFacade`** | Single shared orchestration facade in `@ape/runtime` backing CLI, interactive mode, Cursor commands, and the MCP server. |
| **MCP (`@ape/mcp`)** | Model Context Protocol stdio JSON-RPC 2.0 server exposing APE's 36 schema-validated tools, 6 resources/templates, and 4 prompts safely to Cursor and MCP clients. |
| **1-VU Replay (`one-user-replay`)** | Functional verification pass running a compiled JMeter `.jmx` script with 1 virtual user and 1 iteration to prove correlations and assertions work before requesting load approval. |
| **`PolicyEngine`** | Centralized `@ape/policy` gatekeeper enforcing `allowedDomains`, SSRF/DNS checks, read-only defaults, approval gates, retry caps, timeouts, delegation limits, and load safety bounds. |
| **Reusable Performance Test Asset** | Versioned, schema-validated performance script package stored under `performance-tests/<application-id>/<asset-id>/` following the 7-state lifecycle: `DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`. |
| **Safe Identifier (`SafeIdentifierSchema`)** | Validated identifier (`[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}`) rejecting path separators, `..`, spaces, and NUL bytes to prevent path traversal. |
| **Spike Test** | Sudden burst of virtual users followed by recovery phase to measure elasticity and burst resilience. |
| **SSRF (Server-Side Request Forgery)** | Attack class where an application is tricked into sending requests to internal services or cloud metadata endpoints (`169.254.169.254`); blocked by APE's URL and live-DNS guards. |
| **Stress Test** | Stepped escalation of virtual users beyond normal capacity to locate saturation knees and breaking points. |
| **VU (Virtual User)** | Simulated concurrent user executing a journey or script loop inside JMeter or k6. |
| **Workload Budget** | Finite execution timeout computed by `calculateWorkloadExecutionBudget()` as `workloadDuration + engineStartupOverhead + resultCollectionOverhead + safetyBuffer`, clamped by policy ceiling. |

---

## Related Documentation

- [1.5 Key Concepts](../01-introduction/KEY_CONCEPTS.md)
- [6.9 Performance Metrics](../06-performance-testing/PERFORMANCE_METRICS.md)
- [12.1 CLI Command Reference](CLI_COMMAND_REFERENCE.md)
