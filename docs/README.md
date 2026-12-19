# Agentic Performance Engineering (APE) — Official Product Documentation

Welcome to the official enterprise product documentation for **Agentic Performance Engineering (APE)** (`v0.1.0`, schema `v1.0.0`).

APE is a **local-first, command-line-driven performance engineering platform** built with Node.js, strict TypeScript, and `pnpm`. It coordinates 16 live specialist software agents under a dynamic orchestrator and a fail-closed security policy engine to help teams discover applications, verify Application Programming Interfaces (APIs), model real user journeys, generate and validate Apache JMeter and Grafana k6 scripts, store immutable reusable performance test assets, execute approval-gated load tests, and produce self-contained performance reports.

> **Important Note on Honesty and Code-First Accuracy**
> Every capability, command, configuration field, storage path, and limitation in this handbook is derived directly from the actual APE repository implementation. Features that are partially implemented, interface-only stubs, or not yet implemented (such as Jira, CI/CD pipelines, live Datadog/BlazeMeter HTTP transports, and Large Language Model planner adapters) are explicitly marked rather than implied.

---

## Choose Your Reading Path

This handbook serves four audiences in one unified document. Advanced technical sections are clearly labeled so beginners can skip them on first reading.

### For Beginners and Non-Technical Readers
Start here if you are new to performance testing, APIs, JMeter, k6, or Command-Line Interface (CLI) tools:
1. [Introduction](01-introduction/INTRODUCTION.md)
2. [What Is APE?](01-introduction/WHAT_IS_APE.md)
3. [Key Concepts](01-introduction/KEY_CONCEPTS.md)
4. [Performance Testing Basics](06-performance-testing/PERFORMANCE_TESTING_BASICS.md)
5. [Installation](04-getting-started/INSTALLATION.md) and [Your First Performance Test](04-getting-started/FIRST_PERFORMANCE_TEST.md)

### For QA and Performance Engineers
Start here if you design workloads, record user flows, manage scripts, or analyze latency and bottlenecks:
1. [Product Overview](02-product-overview/PRODUCT_OVERVIEW.md) and [Feature Catalog](02-product-overview/FEATURE_CATALOG.md)
2. [Application Exploration](05-working-with-ape/APPLICATION_EXPLORATION.md) and [Record and Replay](05-working-with-ape/RECORD_AND_REPLAY.md)
3. [Workload Designer](05-working-with-ape/WORKLOAD_DESIGNER.md) and [Script Storage and Reuse](05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md)
4. [JMeter Guide](06-performance-testing/JMETER_GUIDE.md) and [k6 Guide](06-performance-testing/K6_GUIDE.md)
5. [Understanding Reports](09-reporting-and-analysis/UNDERSTANDING_REPORTS.md) and [Bottleneck Identification](09-reporting-and-analysis/BOTTLENECK_IDENTIFICATION.md)

### For Developers and Technical Operators
Start here if you integrate APE with applications, Cursor IDE, or Model Context Protocol (MCP) clients:
1. [System Overview](03-how-ape-works/SYSTEM_OVERVIEW.md) and [Agentic Execution](03-how-ape-works/AGENTIC_EXECUTION.md)
2. [CLI Command Reference](12-reference/CLI_COMMAND_REFERENCE.md) and [Configuration Reference](12-reference/CONFIGURATION_REFERENCE.md)
3. [Agent Catalog](07-agentic-intelligence/AGENT_CATALOG.md) and [Policy and Guardrails](07-agentic-intelligence/POLICY_AND_GUARDRAILS.md)
4. [Integration Overview](08-integrations/INTEGRATION_OVERVIEW.md) and [External Tools](08-integrations/EXTERNAL_TOOLS.md)
5. [Security Overview](10-security-and-reliability/SECURITY_OVERVIEW.md) and [Troubleshooting](11-troubleshooting/COMMON_PROBLEMS.md)

### For Engineering Managers and Stakeholders
Start here for business value, operational safety, release readiness, and known limitations:
1. [Why APE?](01-introduction/WHY_APE.md) and [Problems APE Solves](01-introduction/PROBLEMS_APE_SOLVES.md)
2. [Capabilities](02-product-overview/CAPABILITIES.md) and [Supported and Unsupported Features](02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
3. [AI Capabilities and Limitations](07-agentic-intelligence/AI_CAPABILITIES_AND_LIMITATIONS.md)
4. [Known Limitations](12-reference/KNOWN_LIMITATIONS.md) and [Release Capability Matrix](12-reference/RELEASE_CAPABILITY_MATRIX.md)

---

## Handbook Chapters

| Chapter | Title | Focus |
|---|---|---|
| **01** | [Introduction](01-introduction/INTRODUCTION.md) | What APE is, why it exists, problems solved, plain-English concepts |
| **02** | [Product Overview](02-product-overview/PRODUCT_OVERVIEW.md) | Feature catalog, capabilities, use cases, supported vs. unsupported features |
| **03** | [How APE Works](03-how-ape-works/HOW_APE_WORKS.md) | System architecture, end-to-end workflow, agentic execution, lifecycle |
| **04** | [Getting Started](04-getting-started/SYSTEM_REQUIREMENTS.md) | Requirements, installation, setup, configuration, first app, first test |
| **05** | [Working with APE](05-working-with-ape/CLI_GUIDE.md) | CLI guide, registration, exploration, discovery, recording, scripts, execution |
| **06** | [Performance Testing](06-performance-testing/PERFORMANCE_TESTING_BASICS.md) | Testing fundamentals, load/stress/spike/soak/capacity, JMeter, k6, metrics |
| **07** | [Agentic Intelligence](07-agentic-intelligence/AGENT_OVERVIEW.md) | Agent catalog, collaboration, orchestration, memory, policy, recovery, AI honesty |
| **08** | [Integrations](08-integrations/INTEGRATION_OVERVIEW.md) | MCP, Cursor, GitHub, Datadog, Jira, CI/CD, and external tools status |
| **09** | [Reporting and Analysis](09-reporting-and-analysis/REPORTING_OVERVIEW.md) | HTML/Markdown/JSON reports, analysis, bottlenecks, recommendations |
| **10** | [Security and Reliability](10-security-and-reliability/SECURITY_OVERVIEW.md) | Target authorization, credential vault, error handling, recovery, safety |
| **11** | [Troubleshooting](11-troubleshooting/COMMON_PROBLEMS.md) | Common issues, CLI/execution errors, JMeter/k6 troubleshooting, FAQ |
| **12** | [Reference](12-reference/CLI_COMMAND_REFERENCE.md) | Full CLI reference, configuration reference, glossary, limitations, matrix |

---

## Additional Documentation Resources

- **[Complete Documentation Index](DOCUMENTATION_INDEX.md)** — Full map of every chapter, diagram, and engineering archive document.
- **[Documentation Version and Maintenance](DOCUMENTATION_VERSION.md)** — Versioning rules, traceability, validation script (`scripts/validate-docs.ts`), and staleness checks.
- **[Visual Diagrams](diagrams/SYSTEM_OVERVIEW.mmd)** — 12 verified Mermaid diagrams in `docs/diagrams/`.
- **Consolidated PDF Handbook** — `docs/APE_ENTERPRISE_PRODUCT_HANDBOOK.pdf` (generated from this Markdown source with rendered diagrams).
- **Engineering Archives** — Pre-existing architecture specifications, phase release reports, and Architecture Decision Records (ADRs) remain preserved under `docs/architecture/`, `docs/decisions/`, `docs/security/`, and `docs/releases/`.
