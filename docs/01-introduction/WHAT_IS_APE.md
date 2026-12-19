# 1.2 What Is APE?

**Agentic Performance Engineering (APE)** is a local-first, Command-Line Interface (CLI) software framework that plans, executes, governs, and analyzes performance tests for web applications and Application Programming Interfaces (APIs).

In plain English, APE is a **structured performance engineering workbench** that runs on your computer. You tell APE which authorized application you want to evaluate, and APE coordinates specialized software components ("agents") to:

1. **Discover** what pages, forms, authentication flows, and API endpoints the application exposes.
2. **Verify** that those API endpoints behave safely and predictably before putting them under load.
3. **Model** realistic multi-step user journeys (for example, browsing products, viewing a product detail page, adding to a cart, and checking out).
4. **Correlate** dynamic values that change every session (such as login tokens, cookies, Cross-Site Request Forgery tokens, and newly created order IDs) so tests do not fail when replayed.
5. **Generate and validate** deterministic load-testing scripts for two industry-standard open-source engines: **Apache JMeter** and **Grafana k6**.
6. **Store and reuse** versioned performance test scripts — including existing `.jmx` and `.k6.js` scripts imported from your team — after static security inspection and operator approval.
7. **Execute** load, stress, spike, and endurance tests safely under explicit human approval and strict timeout budgets.
8. **Analyze and report** response times, throughput, error rates, capacity estimates, regressions against saved baselines, and evidence-backed recommendations in self-contained HTML, Markdown, and JSON reports.

---

## How Users Interact with APE

APE exposes three user-facing surfaces that all share a single core runtime (`@ape/runtime`), ensuring identical security policies and approval rules everywhere:

| Surface | Best For | How You Use It |
|---|---|---|
| **APE CLI (`ape`)** | Direct terminal commands, scripts, repeatable operations | Run `pnpm ape <command>` (e.g., `pnpm ape doctor`, `pnpm ape run`, `pnpm ape asset run`) |
| **Interactive APE Shell (`ape interactive`)** | Guided terminal sessions with slash commands (`/explore`, `/load-agent`) and natural-language input | Run `pnpm ape interactive` or single-shot `pnpm ape exec "<instruction>"` |
| **Cursor IDE & MCP Server (`@ape/mcp`)** | Operating APE from Cursor slash commands (`.cursor/commands/`) or Model Context Protocol (MCP) clients | Invokes 36 schema-validated MCP tools, 6 resources/templates, and 4 workflow prompts over stdio |

---

## What APE Is *Not*

Clear boundaries prevent surprises when adopting a new tool. Based on the actual repository implementation:

- **APE is not a cloud-hosted Software-as-a-Service (SaaS) load generator.** It runs locally on your workstation or build host using local Apache JMeter or local Grafana k6 binaries (plus an offline deterministic simulator for development and testing).
- **APE is not a web dashboard or browser GUI.** It is a CLI-first tool (`apps/cli`). Its visual output consists of self-contained HTML performance reports opened in any browser.
- **APE does not call remote Large Language Models (LLMs) at runtime.** Despite the word "Agentic" in its name, every agent, planner, and natural-language parser currently implemented in APE executes **deterministic TypeScript logic** locally — zero OpenAI, Anthropic, or external AI API keys are required or used. (See [7.8 AI Capabilities and Limitations](../07-agentic-intelligence/AI_CAPABILITIES_AND_LIMITATIONS.md).)
- **APE does not bypass security approvals.** It will not silently attack unapproved domains, run load against production systems without explicit policy override and human attribution, or auto-execute untrusted imported scripts.

---

## Technical Reference

- **CLI Entrypoint**: [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- **Unified Runtime Bootstrap**: [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts)
- **MCP Server**: [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts)
- **Architecture Decision Record (Local-First Persistence)**: [`docs/decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md`](../decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md)

---

## Related Chapters

- [1.3 Why APE?](WHY_APE.md)
- [2.1 Product Overview](../02-product-overview/PRODUCT_OVERVIEW.md)
- [3.2 System Overview](../03-how-ape-works/SYSTEM_OVERVIEW.md)
