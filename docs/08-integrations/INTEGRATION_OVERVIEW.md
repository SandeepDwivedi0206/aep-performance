# 8.1 Integration Overview

Modern engineering teams rarely use a performance testing tool in isolation — they want to know how it connects with load engines, browsers, IDEs, issue trackers, Git repositories, CI/CD pipelines, and observability platforms.

This chapter gives a **completely transparent, code-verified map** of every integration in APE v0.1.0, clearly distinguishing between what is **fully implemented**, what is **partially implemented (stub or local read-only)**, and what is **not implemented**.

---

## Integration Support Matrix

| Integration / Tool | Status | What Actually Works Today | Guide |
|---|---|---|---|
| **Apache JMeter** | **`IMPLEMENTED`** | Local CLI execution (`LocalJMeterExecutionAdapter`), JMX v5.6.3 compiler, 1-VU replay, CSV/XML JTL result parser, reusable `.jmx` import & execution | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Grafana k6** | **`IMPLEMENTED`** | Local CLI execution (`LocalK6ExecutionAdapter`), `.k6.js` compiler, NDJSON result parser, reusable `.k6.js` import & execution (requires `k6` on `PATH`) | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Model Context Protocol (`@ape/mcp`)** | **`IMPLEMENTED`** | Stdio JSON-RPC `2024-11-05` server exposing 36 tools, 2 static resources, 4 resource templates, and 4 prompts — all backed by `@ape/runtime` | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Cursor IDE (`.cursor/`)** | **`IMPLEMENTED`** | 29+ slash command docs, 3 specialist Cursor agent definitions, 7 `.mdc` rules, and `.cursor/mcp.json` configuration | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **`ego(lite)` (`ego-browser`)** | **`IMPLEMENTED`** | Policy-guarded Chrome DevTools Protocol (CDP) browser exploration and P13 workflow recording (external binary) | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Playwright** | **`IMPLEMENTED` (Adapter)** | Browser exploration/recording adapter when optional external `playwright` npm package is installed | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Git / GitHub (`/ape-github`)** | **`PARTIALLY IMPLEMENTED` (Local Read-Only Only)** | Runs local `git rev-parse --abbrev-ref HEAD` and `git status --short`. Zero GitHub API calls, zero commits/pushes/PRs/Issues | [8.3 GitHub Integration](GITHUB_INTEGRATION.md) |
| **Datadog APM** | **`PARTIALLY IMPLEMENTED` (Interface Stub Only)** | `DatadogMonitoringAdapter` + `DatadogTransport` interface exist, but fail closed with `INTEGRATION_UNAVAILABLE` in offline local-only mode unless custom transport is injected programmatically | [8.5 Datadog Integration](DATADOG_INTEGRATION.md) |
| **BlazeMeter Cloud** | **`PARTIALLY IMPLEMENTED` (Interface Stub Only)** | `BlazeMeterCloudAdapter` + `BlazeMeterTransport` interface exist, but fail closed with `INTEGRATION_UNAVAILABLE` without custom programmatic transport | [8.6 External Tools](EXTERNAL_TOOLS.md) |
| **Jira** | **`NOT IMPLEMENTED`** | Zero Jira code, API client, commands, or config exist in APE. Manual report attachment workflow documented | [8.2 Jira Integration](JIRA_INTEGRATION.md) |
| **CI/CD (GitHub Actions, Jenkins, GitLab CI, Azure DevOps)** | **`NOT IMPLEMENTED` (Natively)** | No `.github/workflows/`, Jenkins plugin, or CI runner module. Teams can wrap `pnpm ape` using CLI exit codes (`0`/`1`/`2`), `--json`, and `--approve --approved-by` | [8.4 CI/CD Integration](CI_CD_INTEGRATION.md) |
| **OpenTelemetry / Grafana / Prometheus / Jenkins** | **`NOT IMPLEMENTED`** | No native exporters, collectors, or plugins exist in APE v0.1.0 | [8.6 External Tools](EXTERNAL_TOOLS.md) |

---

## Core Architectural Principles for All Integrations

Every integration boundary in `@ape/integrations` and `@ape/mcp` obeys four strict rules:

1. **Fail Closed on Unavailable Transports**: Cloud/monitoring stubs (`DatadogMonitoringAdapter`, `BlazeMeterCloudAdapter`) never fake success or return mock metrics when disabled — they explicitly return `INTEGRATION_UNAVAILABLE`.
2. **PolicyEngine Guardrails**: Every outbound HTTP probe or load engine target URL is validated against `PolicyEngine` allowlists and SSRF rules before any connection is made.
3. **Zero Unrestricted Shell or Network Exposure in MCP**: `@ape/mcp` exposes only schema-validated APE operations routed through `createApeRuntime()` and `MasterOrchestratorFacade`.
4. **Secret Redaction at Every Boundary**: All integration inputs, outputs, diagnostics, and MCP responses pass through `redactSensitiveText` / `redactUnknownValue`.

---

## Technical Reference

- **Integrations Package**: [`packages/integrations/src/`](../../packages/integrations/src/)
- **MCP Server Package**: [`packages/mcp/src/`](../../packages/mcp/src/)
- **Cursor MCP Configuration**: [`.cursor/mcp.json`](../../.cursor/mcp.json)
- **Asset & MCP Safety Rules**: [`.cursor/rules/ape-assets-mcp.mdc`](../../.cursor/rules/ape-assets-mcp.mdc)

---

## Related Chapters

- [8.2 Jira Integration Status](JIRA_INTEGRATION.md)
- [8.3 GitHub Integration](GITHUB_INTEGRATION.md)
- [8.4 CI/CD Integration Status](CI_CD_INTEGRATION.md)
- [8.5 Datadog Integration Status](DATADOG_INTEGRATION.md)
- [8.6 External Tools and Adapters](EXTERNAL_TOOLS.md)
