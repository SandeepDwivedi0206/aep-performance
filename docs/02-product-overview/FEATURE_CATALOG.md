# 2.2 Feature Catalog

This catalog lists the verified features implemented in **APE v0.1.0 (schema v1.0.0)**. Every item below corresponds directly to working code in the repository. For features that are partially implemented or not yet built, see [2.5 Supported and Unsupported Features](SUPPORTED_AND_UNSUPPORTED_FEATURES.md).

---

## 1. Workspace, Diagnostics, and Operator Surfaces

| Feature | Description | Primary Interface |
|---|---|---|
| **Workspace Initialization** | Creates the 13 managed `.ape/` directories and `.ape/config.json` in your local project | `pnpm ape init` |
| **Environment Diagnostics** | Runs 10 health checks covering Node.js runtime, `.ape/` layout, security policy, secret vault, memory store, durable task store, agent registry (16 live agents), schema compatibility, audit log chain, and checkpoint readiness | `pnpm ape doctor` |
| **Version Reporting** | Displays CLI version, schema version, and active Node.js version | `pnpm ape version` |
| **Direct CLI** | Subcommand-driven terminal interface for every lifecycle operation | `pnpm ape <command>` |
| **Interactive Shell & Single-Shot Exec** | Conversational session with 34 slash commands and a deterministic, zero-LLM natural-language parser | `pnpm ape interactive`, `pnpm ape exec "..."` |
| **MCP Server for Cursor & Clients** | Local `stdio` JSON-RPC server exposing 36 tools, 2 static resources, 4 resource templates, and 4 guided prompts | `@ape/mcp` via `.cursor/mcp.json` |

---

## 2. Application Registry and Credential Vault

| Feature | Description | Primary Interface |
|---|---|---|
| **Application Registration** | Stores application ID, base URL, display name, environment tag (`local`, `dev`, `staging`, `qa`, `prod`), and optional OpenAPI JSON path under `config/applications/` | `pnpm ape app add`, `app list`, `app show` |
| **Encrypted Local Secret Vault** | Encrypts credentials at rest in `.ape/.secrets.local.json` using AES-256-GCM (with `APE_VAULT_KEY`, or Windows DPAPI on Windows) | `pnpm ape credentials` |
| **Ephemeral Credential Injection** | Resolves secrets in memory only during execution; injects k6 secrets via child-process environment variables and JMeter secrets via temporary `0600` property files deleted in a `finally` block | Automatic during `ape run` / `ape asset run` |
| **Automatic Secret Redaction** | Scrubs passwords, tokens, cookies, API keys, and private keys from logs, memory, events, MCP responses, and reports | `@ape/policy` (`redactSensitiveText` / `redactUnknownValue`) |

---

## 3. Discovery, Exploration, Authentication, and API Verification

| Feature | Description | Primary Interface |
|---|---|---|
| **Multi-Source Discovery** | Discovers endpoints from OpenAPI 3.x JSON specifications, HTTP Archive (HAR) recordings, local source-code scans, and live HTTP crawling | `pnpm ape discover` |
| **Browser Exploration** | Explores real web flows via `ego-lite` (requires `ego-browser` on `PATH`), optional Playwright adapter (requires external `playwright` package), or local fixture mode | `pnpm ape explore` |
| **Authentication Intelligence** | Analyzes login mechanisms, token/session handoffs, and auth readiness while respecting read-only and secret-redaction rules | `pnpm ape auth` |
| **8-Category Risk-Classified API Verification** | Verifies discovered endpoints across functional, auth, error-handling, and boundary categories according to risk classification and policy approval | `pnpm ape verify-api` |

---

## 4. User Journey Modeling, P13 Record-and-Replay, and Correlation

| Feature | Description | Primary Interface |
|---|---|---|
| **User Journey Analysis** | Groups discovered endpoints into multi-step user journeys with step ordering and request metadata | `pnpm ape journey analyze` |
| **Dynamic Correlation Analysis** | Identifies runtime values (session tokens, Cross-Site Request Forgery (CSRF) tokens, entity IDs) that must be extracted from one response and passed to subsequent requests | `live-correlation-analysis-agent` |
| **P13 Intelligent Record-and-Replay** | Records user flows via `controlled-http-recorder` (no browser required) or browser adapters into **Canonical Journey Intermediate Representation (IR) v2**, manages test data datasets, validates journeys, compiles scripts, and runs 1-Virtual-User (1-VU) JMeter replay verification | P13 specialist agents (`live-p13-*`) & CLI/MCP commands |

---

## 5. Workload Modeling, Script Generation, and Validation

| Feature | Description | Primary Interface |
|---|---|---|
| **Workload Profiles** | Creates structured workload definitions supporting concurrency and arrival-rate models, ramp-up, steady-state duration, ramp-down, and Service-Level Agreement (SLA) latency targets (`--p95`, etc.) | `pnpm ape workload create` |
| **Workload Shapes** | Supports performance, load, stress, spike, soak (endurance), and custom traffic profiles | `pnpm ape workload` |
| **Apache JMeter Script Generation** | Compiles valid JMeter 5.6.3 XML `.jmx` test plans with extractors, headers, and workload thread groups | `pnpm ape generate ... --engine jmeter` |
| **Grafana k6 Script Generation** | Compiles executable JavaScript `.k6.js` scripts with stages, checks, thresholds, and environment-variable secret references | `pnpm ape generate ... --engine k6` (or `--engine both`) |
| **Static Script Validation** | Checks XML/JS syntax, structure, secret hygiene, risky constructs, and target URL policy before execution | `pnpm ape validate <scriptPath>` |

---

## 6. Reusable Performance Test Assets (P14)

| Feature | Description | Primary Interface |
|---|---|---|
| **Versioned Asset Registry** | Stores reusable scripts under `performance-tests/<application-id>/<asset-id>/` with semantic versioning (`semver`) and immutable versions | `pnpm ape asset ...` |
| **7-State Asset Lifecycle** | Governs assets across `DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, and `BLOCKED` with `activate`, `rollback`, and `deprecate` transitions | `pnpm ape asset` / MCP `ape_*_asset*` tools |
| **Safe Import Quarantine** | Computes SHA-256 checksums, runs static inspection (syntax, embedded secrets, risky constructs/plugins, path containment, target URL policy, risk classification), and blocks execution until explicit operator approval | `pnpm ape asset import`, `pnpm ape asset approve-import` |
| **Direct Execution Independence** | Executes saved, validated `.jmx` or `.k6.js` assets directly via JMeter or k6 without browser recording, `ego(lite)`, Journey IR reconstruction, recompilation, or any LLM | `pnpm ape asset run` |

---

## 7. Execution, Analysis, and Reporting

| Feature | Description | Primary Interface |
|---|---|---|
| **Local JMeter & k6 Execution** | Invokes local `jmeter` / `jmeter.bat` or `k6` binaries on `PATH`, enforces dynamic timeout budgets, parses JTL/NDJSON outputs, and writes SHA-256 artifact manifests | `pnpm ape run ... --mode local` |
| **Offline Deterministic Mode** | Generates 40 deterministic synthetic samples parsed through the real k6/JMeter parsers for offline testing without external load engines | `pnpm ape run ... --mode deterministic` |
| **Mandatory Post-Execution Reports** | Automatically creates `.html`, `.md`, and `.json` reports under `artifacts/<appId>/reports/` after every completed run | Automatic on `ape run`; on-demand via `pnpm ape report <runId>` |
| **Baseline Comparison & Analytics** | Computes latency percentiles (`p50`, `p90`, `p95`, `p99`, `max`), throughput (RPS), error rate, SLA verdicts (`PASS`/`FAIL`), capacity estimates, anomalies, bottlenecks, and baseline deltas | Built into `live-performance-analysis-agent` & `live-report-generation-agent` |
| **Durable Orchestration & Resume** | Persists task DAG state, checkpoints, and approval pauses under `.ape/` so paused or interrupted workflows can be inspected and resumed | `MasterSupervisor`, `CheckpointManager`, `TaskStateManager` |

---

> **Technical Reference**
>
> - CLI command definitions: [`apps/cli/src/`](../../apps/cli/src/)
> - Interactive shell slash commands (34) and parser: [`packages/runtime/src/`](../../packages/runtime/src/)
> - MCP tool, resource, and prompt definitions: [`packages/mcp/src/`](../../packages/mcp/src/)
> - HTML report generator: [`packages/integrations/src/performance-html-report.ts`](../../packages/integrations/src/performance-html-report.ts)
> - Built-in mock e-commerce target for learning and testing: [`examples/mock-ecommerce/server.mjs`](../../examples/mock-ecommerce/server.mjs) and [`examples/mock-ecommerce/openapi.json`](../../examples/mock-ecommerce/openapi.json)

---

## Related Documentation

- [2.1 Product Overview](PRODUCT_OVERVIEW.md)
- [2.3 Capabilities](CAPABILITIES.md)
- [2.5 Supported and Unsupported Features](SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
- [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)
- [12.5 Release Capability Matrix and Source Traceability](../12-reference/RELEASE_CAPABILITY_MATRIX.md)
