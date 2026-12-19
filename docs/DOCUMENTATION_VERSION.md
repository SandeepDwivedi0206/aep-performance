# Documentation Version and Maintenance Strategy

## Version Metadata

| Field | Value |
|---|---|
| **Product Name** | Agentic Performance Engineering (APE) |
| **Product Version** | `0.1.0` (`package.json`, `apps/cli/src/cli-runner.ts`) |
| **Persistence Schema Version** | `1.0.0` (`CURRENT_SCHEMA_VERSION` in `packages/shared/src/contracts.ts`) |
| **Journey IR Versions** | `1.0.0` (P3 discovery-derived), `2.0.0` (P13 recording-derived) |
| **Secret Vault Envelope Version** | `2.0.0` (AES-256-GCM / Windows DPAPI) |
| **Handbook Version** | `1.0.0` (Enterprise Product Documentation Baseline) |
| **Generation Date** | `2026-12-19` |
| **Baseline Monorepo Packages** | 9 workspace packages (`@ape/cli`, `@ape/runtime`, `@ape/mcp`, `@ape/orchestrator`, `@ape/agents`, `@ape/integrations`, `@ape/memory`, `@ape/policy`, `@ape/shared`) |
| **Baseline Live Runtime Agents** | 16 live agents (`deterministicTestAgent: false`) + 26 deterministic test agent definitions in `packages/agents` |
| **Baseline Slash Commands** | 34 registered slash commands in `AgentCommandRegistry` |
| **Baseline MCP Tools / Resources / Prompts** | 36 tools, 2 static resources, 4 resource templates, 4 prompts |

---

## Documentation Versioning Policy

This handbook follows **Semantic Versioning** (`MAJOR.MINOR.PATCH`) aligned with APE releases:

1. **MAJOR (`X.0.0`)**: Breaking changes to CLI syntax, persistence schemas (`.ape/`), asset directory layouts (`performance-tests/`), or policy invariants.
2. **MINOR (`0.X.0`)**: New user-facing commands, agents, workload profiles, execution adapters, MCP tools, or reporting capabilities.
3. **PATCH (`0.0.X`)**: Clarifications, corrected examples, troubleshooting additions, or broken-link fixes with no product behavior change.

---

## Code-to-Documentation Traceability

Every major feature in APE is mapped to its implementing module, schema, test suite, CLI command, and handbook chapter in [Release Capability Matrix and Source Traceability](12-reference/RELEASE_CAPABILITY_MATRIX.md).

### Change Impact Mapping

When engineers modify code in the following areas, update the corresponding chapters after inspecting the actual implementation (never auto-rewrite docs solely from file names or Git diffs):

| Modified Code Area | Required Documentation Review |
|---|---|
| `apps/cli/src/**` | `05-working-with-ape/CLI_GUIDE.md`, `12-reference/CLI_COMMAND_REFERENCE.md`, `11-troubleshooting/CLI_ERRORS.md` |
| `packages/runtime/src/command-registry.ts` or `intent-parser.ts` | `05-working-with-ape/CLI_GUIDE.md`, `12-reference/CLI_COMMAND_REFERENCE.md` |
| `packages/runtime/src/live-agent-bindings.ts` or `packages/agents/src/**` | `07-agentic-intelligence/AGENT_CATALOG.md`, `07-agentic-intelligence/AGENT_OVERVIEW.md`, `diagrams/AGENT_ARCHITECTURE.mmd` |
| `packages/orchestrator/**` | `03-how-ape-works/AGENTIC_EXECUTION.md`, `07-agentic-intelligence/ORCHESTRATION.md`, `07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md` |
| `packages/policy/src/**` | `04-getting-started/CONFIGURATION.md`, `07-agentic-intelligence/POLICY_AND_GUARDRAILS.md`, `10-security-and-reliability/**`, `12-reference/CONFIGURATION_REFERENCE.md` |
| `packages/integrations/src/execution-engine.ts` or `script-generation.ts` | `05-working-with-ape/SCRIPT_GENERATION.md`, `05-working-with-ape/TEST_EXECUTION.md`, `06-performance-testing/JMETER_GUIDE.md`, `06-performance-testing/K6_GUIDE.md` |
| `packages/integrations/src/performance-asset-*.ts` | `05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md`, `05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md`, `diagrams/SCRIPT_REUSE.mmd` |
| `packages/integrations/src/performance-intelligence.ts` or `performance-html-report.ts` | `06-performance-testing/PERFORMANCE_METRICS.md`, `09-reporting-and-analysis/**` |
| `packages/mcp/src/**` | `08-integrations/INTEGRATION_OVERVIEW.md`, `08-integrations/EXTERNAL_TOOLS.md`, `12-reference/RELEASE_CAPABILITY_MATRIX.md` |

---

## Automated Documentation Validation (`scripts/validate-docs.ts`)

APE includes a non-invasive validation script at `scripts/validate-docs.ts` that does **not** alter application runtime behavior, configuration, or `.ape/` workspace data. Run it via Node.js/TypeScript tooling whenever documentation changes:

```bash
npx tsx scripts/validate-docs.ts
```

Or using Node.js native TypeScript execution (Node.js 22.6+ / 25.x):

```bash
node scripts/validate-docs.ts
```

### Checks Performed by `scripts/validate-docs.ts`

1. **Structural Completeness**: Verifies all required handbook chapters (`01-introduction/` through `12-reference/`), top-level docs (`README.md`, `DOCUMENTATION_INDEX.md`, `DOCUMENTATION_VERSION.md`), and all 12 Mermaid `.mmd` files exist and are non-empty.
2. **Internal Link Integrity**: Parses every Markdown link (`[label](target)`) across the handbook and verifies that every relative file path and repository source reference resolves to an existing file on disk.
3. **Mermaid Syntax Validation**: Verifies every `.mmd` file in `docs/diagrams/` and every fenced ` ```mermaid ` block inside handbook Markdown files starts with a valid Mermaid diagram header (`flowchart`, `sequenceDiagram`, `graph`, `stateDiagram-v2`, etc.) and has balanced subgraph/end blocks and valid node delimiters.
4. **Secret Hygiene Scan**: Scans all handbook Markdown and `.mmd` files for accidental raw secret patterns (Bearer tokens, JSON Web Tokens, PEM private keys, AWS access keys, or inline plaintext passwords).
5. **Stale Reference Detection**: Compares live repository counts (workspace packages, registered slash commands, MCP tool count) against documented version metadata in `DOCUMENTATION_VERSION.md` to flag drift when code evolves.

---

## Discrepancies Found in Pre-Existing Repository Documentation

During the code-first repository discovery for this handbook, the following discrepancies were identified in older engineering documents (preserved untouched for audit history):

1. **`README.md` (repository root)**: Lists 6 packages (`apps/cli`, `shared`, `policy`, `memory`, `agents`, `orchestrator`, `integrations`) and omits `@ape/runtime` and `@ape/mcp`.
2. **`docs/cli/APE_CLI_REFERENCE.md`**: References outdated flags (`--adapter` instead of `--engine` on `ape explore`, `--allow-domain` instead of `--allowed-domains` on `ape app add`), omits P10–P14 commands (`interactive`, `exec`, `credentials`, `auth`, `verify-api`, `consolidated-report`, `asset`), and omits HTML report output from `ape report`.
3. **`docs/agents/APE_SLASH_COMMAND_REGISTRY.md` & `docs/architecture/APE_UNIFIED_RUNTIME_ARCHITECTURE.md`**: Report 19 built-in slash commands (current code registers **34**) and omit `@ape/mcp`.
4. **`docs/operations/APE_OPERATOR_GUIDE.md`**: Reports 7 monorepo packages (current workspace contains **9** packages).
5. **`docs/releases/APE_P13_KNOWN_LIMITATIONS.md` & `APE_P14_KNOWN_LIMITATIONS.md`**: Mention `APE_K6_PATH` / `K6_BIN` environment variables, which are **not** implemented in `packages/integrations/src/execution-engine.ts` (`LocalK6ExecutionAdapter` looks for `k6` on system `PATH`).

All of these discrepancies are resolved in this handbook in favor of verified source code.
