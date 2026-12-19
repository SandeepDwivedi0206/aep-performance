# 8.6 External Tools and Adapters

This page catalogs every external tool, protocol, browser engine, load generator, and adapter boundary referenced in the APE codebase — with exact implementation status and prerequisites.

---

## 1. Model Context Protocol Server (`@ape/mcp`) — **`IMPLEMENTED`**

APE ships a full local **Model Context Protocol (MCP)** server (`packages/mcp/`) speaking **stdio JSON-RPC `2024-11-05`**, pre-configured for Cursor IDE in `.cursor/mcp.json`.

- **Surface Area**:
  - **36 schema-validated MCP tools** (covering discovery, auth, API verification, journeys, workloads, script generation, load runs, reporting, and full P14 reusable asset lifecycle management),
  - **2 static resources** and **4 resource templates** (read-only access to workspace status, assets, runs, and reports),
  - **4 workflow prompts** guiding structured performance engineering tasks.
- **Safety Boundaries**:
  - Routes 100% through `createApeRuntime()` and `MasterOrchestratorFacade` — identical `PolicyEngine` and `ApprovalInteractionHandler` enforcement as the CLI.
  - **Zero** arbitrary shell execution, **zero** unrestricted filesystem access, and **zero** unrestricted outbound HTTP exposure.
  - All inputs, outputs, events, and diagnostics are scrubbed via `redactSensitiveText` / `redactUnknownValue`.

---

## 2. Cursor IDE Commands, Agents & Rules (`.cursor/`) — **`IMPLEMENTED`**

APE provides first-class optional Cursor IDE integration while keeping `@ape/cli` 100% independent:

- **29+ Slash Command Docs** under `.cursor/commands/` (e.g., `/explore`, `/load-agent`, `/ape-asset-run`, `/ape-github`).
- **3 Specialist Cursor Agent Definitions** under `.cursor/agents/` (`ape-architect`, `ape-asset-operator`, `ape-performance-engineer`).
- **7 `.mdc` Workspace Rules** under `.cursor/rules/` enforcing architecture, runtime, agent development, TypeScript, security, reporting, and asset/MCP invariants.

---

## 3. Apache JMeter — **`IMPLEMENTED`**

APE natively integrates with locally installed **Apache JMeter**:

- **Adapter**: `LocalJMeterExecutionAdapter` (`packages/integrations/`).
- **Script Compiler**: Deterministic **JMX v5.6.3** XML compiler with correlation extractors, HTTP headers, assertions, and CSV dataset configs.
- **1-VU Replay & Full Load Execution**: Runs local `jmeter -n -t <script.jmx> -l <results.jtl>` in non-GUI mode with strict timeout budgets and process-tree termination.
- **Result Parser**: Parses both **CSV** and **XML** JTL files into APE's canonical execution summary schema.
- **Reusable Assets**: Supports importing, statically inspecting, approving, validating, and re-executing existing team `.jmx` files.

---

## 4. Grafana k6 — **`IMPLEMENTED`**

APE natively integrates with locally installed **Grafana k6**:

- **Adapter**: `LocalK6ExecutionAdapter` (`packages/integrations/`).
- **Script Compiler**: Deterministic `.k6.js` JavaScript compiler supporting stages, thresholds, dynamic correlation, and checks.
- **Result Parser**: Parses k6 **NDJSON** output streams into APE's canonical execution summary schema.
- **Prerequisite**: Requires the `k6` binary installed and available on your system `PATH`.
- **Reusable Assets**: Supports importing, statically inspecting, approving, validating, and re-executing existing team `.k6.js` scripts.

---

## 5. `ego(lite)` (`ego-browser`) — **`IMPLEMENTED`**

APE integrates with the external **`ego(lite)` (`ego-browser`)** binary for policy-guarded Chrome DevTools Protocol (CDP) browser exploration and P13 workflow recording:

- Captures real DOM navigation, user actions, and sanitized HTTP network traffic for `live-discovery-agent` and `live-p13-recording-agent`.
- **Execution Independence Guarantee**: Saved, validated performance test assets under `performance-tests/` execute deterministically via JMeter or k6 **without** needing `ego(lite)` or any browser at runtime.

---

## 6. Playwright — **`IMPLEMENTED` (Adapter)**

APE includes a Playwright browser adapter for policy-guarded exploration and P13 recording:

- **Prerequisite**: Requires the optional external `playwright` npm package (and browser binaries) to be installed in your environment.
- **Execution Independence Guarantee**: Just like `ego(lite)`, Playwright is never required when executing saved, validated JMeter/k6 performance test assets.

---

## 7. BlazeMeter Cloud — **`PARTIALLY IMPLEMENTED` (Interface Stub Only)**

APE defines `BlazeMeterCloudAdapter` and `BlazeMeterTransport` in `packages/integrations/`, but **no live cloud HTTP transport is enabled**:

- Fails closed with **`INTEGRATION_UNAVAILABLE`** unless a developer programmatically injects a custom `BlazeMeterTransport`.
- Never silently fakes cloud execution or bypasses local policy controls.

---

## 8. OpenTelemetry, Grafana, Prometheus, and Jenkins — **`NOT IMPLEMENTED`**

APE v0.1.0 does **not** include native adapters, exporters, or plugins for:

- **OpenTelemetry (OTLP)** traces/metrics export,
- **Grafana** dashboard provisioning or datasource plugins,
- **Prometheus** remote-write or scrape endpoints, or
- **Jenkins** native build plugins.

Teams needing to inspect APE metrics externally can consume the schema-validated JSON reports generated under `artifacts/<appId>/reports/<reportId>.json` and `artifacts/runs/<assetId>/<runId>/report.json`.

---

## Technical Reference

- **MCP Server**: [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts)
- **MCP Tool Specification**: [`docs/architecture/APE_P14_MCP_TOOL_SPECIFICATION.md`](../architecture/APE_P14_MCP_TOOL_SPECIFICATION.md)
- **Cursor MCP Config**: [`.cursor/mcp.json`](../../.cursor/mcp.json)
- **Load Engine & Cloud Adapters**: [`packages/integrations/src/`](../../packages/integrations/src/)

---

## Related Chapters

- [8.1 Integration Overview](INTEGRATION_OVERVIEW.md)
- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md)
- [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)
