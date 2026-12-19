# 11.6 Frequently Asked Questions (FAQ)

> **Scope:** Plain-English answers to common questions about APE's architecture, offline execution, LLM independence, Cursor/MCP integration, security posture, and engine support.

---

### 1. Does APE require an LLM API key or internet access to run performance tests?

**No.** APE is **local-first and vendor-independent**. All core workflows — discovery, journey modeling, workload generation, script compilation, reusable asset validation, JMeter/k6 execution, analytics, and HTML/Markdown/JSON reporting — run locally with zero runtime LLM provider dependency. Executing a saved reusable performance test asset (`ape asset run`) is 100% deterministic and never requires an AI provider, browser, or recording session.

---

### 2. Do I need Cursor IDE to use APE?

**No.** `@ape/cli` (`ape`) is APE's primary and complete user interface. Cursor IDE (`.cursor/commands/*`, `.cursor/agents/*`) and the MCP server (`@ape/mcp`) are optional operator surfaces that route through the exact same `@ape/runtime` (`createApeRuntime()` and `MasterOrchestratorFacade`) as the CLI.

---

### 3. Why does APE block my staging URL even after I ran `ape app add ... --allowed-domains staging.example.com`?

By design, **`ApplicationRegistry` never self-authorizes domains outside your active security policy**. You must also add `staging.example.com` (or `*.example.com`) to `allowedDomains` in `config/policies/default-policy.json`. Remember that `*.example.com` permits subdomains like `staging.example.com` and explicitly excludes the bare apex `example.com`.

---

### 4. Where are my passwords and API tokens stored? Are they safe to commit?

Secrets are **never** stored in `config/applications/*.json`, `.ape/memory/`, manifests, CSV datasets, or generated scripts. They live either in environment variables or in APE's AES-256-GCM encrypted local vault (`.ape/.secrets.local.json`, protected by Windows DPAPI on `win32` or `APE_VAULT_KEY` via `scryptSync` on Linux/macOS). **Never commit `.ape/.secrets*` to Git** — add `.ape/.secrets*` to `.gitignore` and verify with `ape doctor`.

---

### 5. What is the difference between `ape run` and `ape asset run`?

- `ape run <appId> --script <path>` executes an ad-hoc generated or local script under the P6 execution pipeline (default `--mode deterministic`; pass `--mode local` for live JMeter/k6).
- `ape asset run <assetId>` executes a **versioned, integrity-verified reusable performance test asset** registered under `performance-tests/<appId>/<assetId>/`, writes immutable run artifacts under `artifacts/runs/<assetId>/<runId>/`, supports runtime workload profile overrides (`--profile`, `--vus`, `--duration`), and compares against baselines automatically.

---

### 6. Why didn't my imported `.jmx` or `.k6.js` script run immediately after `ape asset import`?

Because **checksum != trust**. Every externally authored script is statically inspected and quarantined in `IMPORTED` status. It will not execute until you review the security findings and explicitly approve it with:

```bash
ape asset approve-import <assetId> --version <ver> --approved-by <your-name>
```

---

### 7. Where do I find the HTML report after a test finishes?

`ape run` automatically generates `.md`, `.html`, and `.json` reports under `artifacts/<appId>/reports/` and prints the paths when the run completes. If a report was not generated for an existing run ID, run `ape report <runId>` to generate it. For reusable asset runs, inspect reports via `ape asset report <runId>` (artifacts live under `artifacts/runs/<assetId>/<runId>/`).

---

### 8. Can APE push commits, open PRs, or create Jira tickets automatically?

**No.**
- `/ape-github` (`ape github`) is strictly read-only and informational — it never commits, pushes, merges, or creates PRs.
- Native Jira, Datadog, and CI/CD vendor adapters are **not implemented** in APE v0.1.0 (see [Chapter 08 — Integrations](../08-integrations/INTEGRATION_OVERVIEW.md) and [Known Limitations](../12-reference/KNOWN_LIMITATIONS.md)).

---

### 9. Does APE use a database like PostgreSQL, SQLite, or Redis?

**No.** All durable state, memory, task graphs, checkpoints, and audit logs are stored locally as schema-validated JSON, Markdown, and NDJSON files under `.ape/`, `config/`, `performance-tests/`, and `artifacts/`.

---

### 10. How do I recover if a terminal crashes in the middle of an orchestration or load test?

Run `ape doctor` to validate all checkpoints and state files. Valid orphaned `running` tasks are returned to `pending` and orphaned runs are marked `interrupted`. You can then resume cleanly with `ape orchestrate resume <id> --approved-by <actor>` or `ape asset resume <runId> --approve --approved-by <actor>`.

---

## Related Documentation

- [11.1 Common Problems](COMMON_PROBLEMS.md)
- [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)
- [12.3 Terminology Glossary](../12-reference/TERMINOLOGY_GLOSSARY.md)
- [12.4 Known Limitations](../12-reference/KNOWN_LIMITATIONS.md)
