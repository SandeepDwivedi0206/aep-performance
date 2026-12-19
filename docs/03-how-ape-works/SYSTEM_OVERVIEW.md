# 3.2 System Overview

This section explains how APE's components are organized and how data flows from the moment you enter a command to the moment an authorized target application receives test traffic and a report is written to disk.

---

## Before You Read the Diagram

Read the architecture diagram below from **top to bottom** in five horizontal layers:

1. **Operators and Interfaces**: The three ways humans or IDE tools interact with APE — the CLI, Cursor slash commands, and MCP clients.
2. **Unified APE Runtime (`@ape/runtime`)**: The single shared entry point that parses commands, manages session context, and enforces fail-closed human approvals.
3. **Orchestration, Policy, and Local Persistence**: The brain (`MasterSupervisor`), the 16 live specialist agents, the `PolicyEngine`, the local memory/state store (`.ape/`), and the encrypted local credential vault (`.ape/.secrets.local.json`).
4. **Target Observation and Load Engines (`@ape/integrations`)**: The adapters that inspect applications (OpenAPI, HAR, source scan, HTTP, browser), invoke Apache JMeter or Grafana k6 locally, manage reusable assets (`performance-tests/`), and generate reports (`artifacts/`).
5. **Authorized Target Environment**: Your allowlisted web application and APIs — never contacted unless permitted by policy.

---

## System Architecture Diagram

Source diagram: [`docs/diagrams/SYSTEM_OVERVIEW.mmd`](../diagrams/SYSTEM_OVERVIEW.mmd)

```mermaid
flowchart TB
    subgraph Users["Operators and Interfaces"]
        CLI["APE CLI (ape / interactive shell)"]
        Cursor["Cursor IDE Slash Commands (.cursor/commands)"]
        MCPClient["MCP Clients via stdio JSON-RPC (@ape/mcp)"]
    end

    subgraph Runtime["Unified APE Runtime (@ape/runtime)"]
        Facade["Master Orchestrator Facade"]
        Router["Command Router and Natural-Language Parser"]
        Approval["Human Approval Handler (Fail-Closed)"]
        Session["Session and App Context Manager"]
    end

    subgraph Core["Orchestration, Policy, and Local Persistence"]
        Orchestrator["Dynamic Master Supervisor (@ape/orchestrator)"]
        Agents["16 Live Specialist Agents (@ape/agents)"]
        Policy["Security and Execution Policy Engine (@ape/policy)"]
        Memory["Local Memory and State Store (.ape/)"]
        Vault["Encrypted Local Credential Vault (.ape/.secrets.local.json)"]
    end

    subgraph Engines["Target Observation and Load Engines (@ape/integrations)"]
        Discovery["Discovery: OpenAPI, HAR, Source Scan, Live HTTP"]
        Browser["Browser Adapters: ego-lite, Playwright, Local Fixture"]
        JMeter["Apache JMeter CLI (Local)"]
        K6["Grafana k6 CLI (Local)"]
        Assets["Reusable Asset Registry (performance-tests/)"]
        Reports["Analytics and Reports (artifacts/)"]
    end

    subgraph Target["Authorized Target Environment"]
        App["Target Web Application and APIs (Allowlisted Domains Only)"]
    end

    CLI --> Facade
    Cursor --> Facade
    MCPClient --> Facade
    Facade --> Router
    Facade --> Approval
    Facade --> Session
    Facade --> Orchestrator
    Orchestrator --> Agents
    Orchestrator --> Policy
    Agents --> Policy
    Agents --> Memory
    Agents --> Vault
    Agents --> Discovery
    Agents --> Browser
    Agents --> JMeter
    Agents --> K6
    Agents --> Assets
    Agents --> Reports
    Discovery --> App
    Browser --> App
    JMeter --> App
    K6 --> App
```

---

## Walking Through Each Layer in Plain English

### Layer 1: Three Surfaces, Zero Duplication

Whether you run `pnpm ape discover my-shop`, type `/discover` inside `pnpm ape interactive`, or invoke an MCP tool inside Cursor, every surface delegates directly to `MasterOrchestratorFacade`. This guarantees that an action blocked in the CLI is equally blocked in Cursor and MCP, and that audit logs look identical regardless of how a command was started.

### Layer 2: Unified Runtime (`@ape/runtime`)

`createApeRuntime()` wires all workspace services together at startup:
- **Command Router & Natural-Language Parser**: Maps CLI arguments, 34 interactive slash commands, and plain-English prompts (using a deterministic, zero-LLM parser) to structured runtime operations.
- **Human Approval Handler**: Ensures sensitive operations (like `execute_load_test`, `mutate_data`, `modify_script_baseline`, and `external_network_write`) never execute silently.
- **Session and App Context Manager**: Tracks the active workspace root, active application ID, and session metadata.

### Layer 3: Core Orchestration, Policy, and Local Persistence

- **`@ape/orchestrator`**: Dynamically builds and executes task graphs, manages retries and timeouts, and writes durable checkpoints.
- **`@ape/agents`**: Hosts the 16 live runtime agents (plus 26 deterministic test agent definitions used in automated test suites). Agents never import `node:fs` directly; all persistence goes through `AgentContext.memory` and `AgentContext.checkpoints`.
- **`@ape/policy`**: Evaluates domain allowlists, SSRF rules, load safety limits, and secret redaction across every boundary.
- **`@ape/memory`**: Persists structured JSON and Markdown records under `.ape/memory/` and `.ape/indexes/` using atomic file writes from `@ape/shared`.

### Layer 4: Integrations and Storage Boundaries

`@ape/integrations` isolates all external interactions behind policy-guarded adapters:
- **Discovery & Browser**: OpenAPI JSON, HAR, source scanning, live HTTP crawling, `ego-lite`, optional Playwright, and local fixture adapters.
- **Load Engines**: Local Apache JMeter CLI (`jmeter` / `jmeter.bat`), local Grafana k6 CLI (`k6`), and the offline `deterministic_local` adapter.
- **Assets & Reports**: Strict separation between versioned reusable assets (`performance-tests/<application-id>/<asset-id>/`) and immutable execution artifacts/reports (`artifacts/runs/` and `artifacts/<appId>/reports/`).

---

> **Technical Reference**
>
> | Package | Directory | Responsibility |
> |---|---|---|
> | `@ape/shared` | `packages/shared/` | Zod schemas, contracts, typed errors, structured logging, atomic file primitives |
> | `@ape/policy` | `packages/policy/` | `PolicyEngine`, domain/SSRF/load-safety checks, secret redaction |
> | `@ape/memory` | `packages/memory/` | Managed JSON/Markdown persistence under `.ape/memory/` and `.ape/indexes/` |
> | `@ape/agents` | `packages/agents/` | `AgentRegistry`, `AgentExecutor` interface, 16 live agents + 26 deterministic test agents |
> | `@ape/orchestrator` | `packages/orchestrator/` | `MasterSupervisor`, `PlannerAdapter`, `TaskGraph`, `TaskStateManager`, `CheckpointManager` |
> | `@ape/integrations` | `packages/integrations/` | Discovery, browser, JMeter/k6/deterministic engines, asset registry, HTML/MD/JSON reporting |
> | `@ape/runtime` | `packages/runtime/` | `createApeRuntime()`, `MasterOrchestratorFacade`, interactive router & NL parser |
> | `@ape/cli` | `apps/cli/` | Terminal CLI binary (`apps/cli/dist/bin.js`) |
> | `@ape/mcp` | `packages/mcp/` | Local `stdio` MCP server (`packages/mcp/dist/bin.js`) |

---

## Related Documentation

- [3.1 How APE Works](HOW_APE_WORKS.md)
- [3.3 End-to-End Workflow](END_TO_END_WORKFLOW.md)
- [3.4 Agentic Execution](AGENTIC_EXECUTION.md)
- [10.1 Security Overview](../10-security-and-reliability/SECURITY_OVERVIEW.md)
