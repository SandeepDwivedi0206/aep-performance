# 2.5 Supported and Unsupported Features

APE prioritizes **engineering honesty**: you should know exactly what works out of the box, what requires optional external tools or custom transports, and what is intentionally not implemented in **v0.1.0 (schema v1.0.0)**.

---

## Fully Supported Features

| Area | Supported in APE v0.1.0 |
|---|---|
| **Runtime & Packaging** | Node.js `>=20.0.0`, pnpm `>=9.0.0`, local-first filesystem persistence under `.ape/`, `config/`, `performance-tests/`, and `artifacts/` |
| **User Surfaces** | Direct CLI (`pnpm ape ...`), Interactive Shell (`pnpm ape interactive` / `pnpm ape exec "..."` with 34 slash commands and deterministic zero-LLM natural-language parser), and Cursor/MCP server (`@ape/mcp` via `stdio` with 36 tools, 2 static resources, 4 resource templates, 4 prompts) |
| **Application Discovery** | OpenAPI 3.x **JSON** specifications, HAR recordings, local source-code scanning, and live HTTP crawling |
| **Authentication & Secrets** | AES-256-GCM local encrypted vault (`.ape/.secrets.local.json`), Windows DPAPI support on Windows, ephemeral secret injection for JMeter/k6, automatic secret redaction |
| **API Verification** | 8-category risk-classified API verification with policy approval enforcement |
| **Journey Modeling & P13 Record/Replay** | Journey analysis, correlation analysis, `controlled-http-recorder` (zero browser dependency), Canonical Journey IR v2, dataset parameterization, and **JMeter 1-VU replay** |
| **Workloads** | Concurrency and rate models for performance, load, stress, spike, soak (endurance), and custom profiles with SLA thresholds |
| **Script Engines** | Local **Apache JMeter** (`jmeter` / `jmeter.bat` on `PATH`, JMeter 5.6.3 `.jmx` XML format), local **Grafana k6** (`k6` on `PATH`, `.k6.js` format), and offline `deterministic` mode |
| **Reusable Assets (P14)** | Versioned asset registry (`performance-tests/`), 7-state lifecycle (`DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`), SHA-256 checksums, static import inspection, mandatory operator approval (`approve-import`), and direct repeat execution |
| **Reporting & Analytics** | Automatic post-execution `.html`, `.md`, and `.json` reports, latency percentiles (`p50`/`p90`/`p95`/`p99`/`max`), RPS, error rate, SLA verdicts, capacity estimation, anomaly/bottleneck detection, baseline comparison, and epistemic fact/inference/hypothesis separation |
| **Security & Orchestration** | `PolicyEngine`, domain allowlists, SSRF and production-target blocking by default, fail-closed human approvals, tamper-evident audit log chain, dynamic task DAG orchestration, checkpoints, and resume |

---

## Partially Supported / Conditional Features

These features exist in the codebase with explicit boundaries or external prerequisites:

| Feature | Current Status & Exact Boundary |
|---|---|
| **`ego-lite` Browser Adapter** | Implemented, but requires the external `ego-browser` binary on `PATH`. Chrome DevTools Protocol (CDP) cookie reads are blocked by default unless explicitly enabled by policy flag. |
| **Playwright Browser Adapter** | Implemented in `@ape/integrations`, but `playwright` is an **optional external npm package** not bundled in root `package.json`. Install it separately if you choose the Playwright adapter. |
| **GitHub Integration (`/ape-github`)** | Strictly **local and read-only** (`git status` and current branch name). It does **not** call the GitHub API, and it never commits, pushes, merges, or creates pull requests. |
| **Datadog Monitoring Adapter** | Typed interface and stub only. Fails closed with `INTEGRATION_UNAVAILABLE` unless a custom transport is injected programmatically. See [8.5 Datadog Integration Status](../08-integrations/DATADOG_INTEGRATION.md). |
| **BlazeMeter Cloud Execution Adapter** | Typed interface and stub only. Fails closed with `INTEGRATION_UNAVAILABLE` unless a custom transport is injected programmatically. |
| **k6 Binary Discovery** | `LocalK6ExecutionAdapter` invokes `k6` directly on `PATH`. Custom override variables such as `K6_BIN` or `APE_K6_PATH` are **not** implemented in code. |

---

## Unsupported / Not Implemented Features

The following features are **not implemented** in APE v0.1.0. Do not rely on them or assume hidden flags exist:

| Feature | Status | Notes / Workaround |
|---|---|---|
| **Web UI / React Dashboard / HTTP Control Server** | Not implemented (by architectural rule) | APE is strictly CLI, Interactive Shell, and MCP (`stdio`). Open generated `.html` reports directly in any browser. |
| **External Databases (PostgreSQL, SQLite, Redis, Vector DBs)** | Not implemented (by architectural rule) | All durable state lives in local files under `.ape/`. |
| **LLM Planner SDKs (OpenAI, Anthropic, Ollama)** | Not implemented | APE uses a deterministic planner and zero-LLM natural-language parser. `PlannerAdapter` and `AgentExecutor` remain vendor-independent. |
| **Jira Integration** | Not implemented | See [8.2 Jira Integration Status](../08-integrations/JIRA_INTEGRATION.md). |
| **CI/CD Workflow Files / Jenkins Integration** | Not implemented | No built-in GitHub Actions, GitLab CI, or Jenkins templates are bundled. See [8.4 CI/CD Integration Status](../08-integrations/CI_CD_INTEGRATION.md). |
| **OpenTelemetry / Grafana / Prometheus Exporters** | Not implemented | Use the structured `.json` report output if you need to feed metrics into external tooling. |
| **k6 1-VU Replay Verification** | Not implemented | P13 1-VU replay verification is **JMeter-only** in v0.1.0. |
| **Standalone `capacity` Workload Type** | Not implemented | Capacity is **estimated post-run** from load/stress execution results and labeled as an estimate in reports. See [6.6 Capacity Testing and Estimation](../06-performance-testing/CAPACITY_TESTING.md). |
| **OpenAPI YAML Parsing** | Not implemented | Only OpenAPI **JSON** files (`.json`) are supported. Convert YAML specs to JSON before passing `--openapi`. |
| **WebSocket, Server-Sent Events (SSE), and Binary Payload Recording** | Not implemented | Discovery, recording, and script compilation target standard HTTP/HTTPS JSON and form/text payloads. |

---

> **Technical Reference**
>
> - Architectural invariants: [`.cursor/rules/ape-architecture.mdc`](../../.cursor/rules/ape-architecture.mdc) and [`.cursor/rules/ape-assets-mcp.mdc`](../../.cursor/rules/ape-assets-mcp.mdc).
> - Detailed release limitations: [`docs/releases/APE_P13_KNOWN_LIMITATIONS.md`](../releases/APE_P13_KNOWN_LIMITATIONS.md) and [`docs/releases/APE_P14_KNOWN_LIMITATIONS.md`](../releases/APE_P14_KNOWN_LIMITATIONS.md).
> - Full handbook limitation index: [12.4 Known Limitations](../12-reference/KNOWN_LIMITATIONS.md).

---

## Related Documentation

- [2.2 Feature Catalog](FEATURE_CATALOG.md)
- [7.8 AI Capabilities and Limitations](../07-agentic-intelligence/AI_CAPABILITIES_AND_LIMITATIONS.md)
- [8.1 Integration Overview](../08-integrations/INTEGRATION_OVERVIEW.md)
- [12.4 Known Limitations](../12-reference/KNOWN_LIMITATIONS.md)
- [12.5 Release Capability Matrix and Source Traceability](../12-reference/RELEASE_CAPABILITY_MATRIX.md)
