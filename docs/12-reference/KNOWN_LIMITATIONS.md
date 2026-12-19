# 12.4 Known Limitations

> **Scope:** Complete, honest, code-verified inventory of APE v0.1.0 (schema `v1.0.0`) code limitations, host prerequisites, P13/P14 protocol & capture boundaries, MCP parity gaps, and pre-existing documentation discrepancies.

---

## 1. Verified Code Limitations

| Area | Limitation | Impact & Workaround | Source Reference |
|---|---|---|---|
| **k6 Binary Discovery** | Neither `K6_BIN` nor `APE_K6_PATH` is implemented in code; APE resolves `k6` exclusively from `PATH`. | Add the directory containing `k6` (e.g., `C:\Program Files\k6`) to your system `PATH` and open a new shell. | [`packages/integrations/src/execution-engine.ts`](../../packages/integrations/src/execution-engine.ts) |
| **1-VU Replay Validation** | Deterministic 1-VU functional replay (`ape replay` / `/ape-replay` / `ape_replay_journey`) supports **Apache JMeter `.jmx` only** (no 1-VU k6 replay). | For k6 scripts, validate syntax with `ape validate` / `ape asset validate` and run a low-VU `--profile smoke` execution. | [`packages/integrations/src/p13-compiler-and-replay.ts`](../../packages/integrations/src/p13-compiler-and-replay.ts) |
| **CLI Boolean Flag Parsing** | `parseArgv` treats `--flag <nextToken>` as a string value whenever `<nextToken>` does not start with `-`. | Always place boolean flags (`--json`, `--approve`, `--verify`, `--overwrite`, `--with-browser`) **after** positional arguments. | [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts) |
| **Attribution Flag Asymmetry** | `orchestrate resume`, `exec`, `verify-api`, and `/resume` accept both `--approved-by` and `--approve-by`; `run`, `discover`, `explore`, `asset run\|resume\|approve-import`, `/load-agent`, `/ape`, and `/ape-asset` accept `--approved-by` only. | Standardize on `--approved-by <actor>` across all commands. | [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts), [`apps/cli/src/commands/p14-asset-commands.ts`](../../apps/cli/src/commands/p14-asset-commands.ts) |
| **Default Execution Mode Difference** | `ape run` defaults `--mode` to `deterministic`; `ape interactive` and `createApeRuntime()` default to `local`. | Pass `--mode local` explicitly on `ape run` when real JMeter/k6 execution is desired. | [`apps/cli/src/commands/p6-commands.ts`](../../apps/cli/src/commands/p6-commands.ts), [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts) |
| **Exit Code Inconsistency (`p7-commands.ts`)** | Usage errors in `baseline`, `analyze`, `compare`, and `report` return exit code `1` instead of `2` (`EXIT_USAGE_ERROR`). | Treat non-zero exit codes (`1` or `2`) as failures in automation scripts. | [`apps/cli/src/commands/p7-commands.ts`](../../apps/cli/src/commands/p7-commands.ts) |
| **No External LLM Vendor SDK** | Planners and intent parsers (`DeterministicPlannerAdapter`, `NaturalLanguageIntentParser`) are strictly deterministic and vendor-independent; no live cloud LLM adapter is bundled. | Deterministic operation is by design for offline reproducibility and auditability. | [`packages/orchestrator/src/planner/deterministic-planner.ts`](../../packages/orchestrator/src/planner/deterministic-planner.ts), [`packages/runtime/src/intent-parser.ts`](../../packages/runtime/src/intent-parser.ts) |
| **No Web UI or Database** | APE is strictly CLI-only and local-filesystem-only (`.ape/`, `config/`, `performance-tests/`, `artifacts/`). No React dashboard, HTTP control server, PostgreSQL, SQLite, or Redis. | Open generated self-contained HTML reports (`artifacts/<appId>/reports/*.html`) directly in a browser. | [`docs/decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md`](../decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md) |
| **External Vendor Integrations** | Native Jira, Datadog, and CI/CD pipeline provider adapters are **not implemented** in v0.1.0. `/ape-github` (`ape github`) is strictly read-only (zero commits, pushes, merges, or PRs). | Use APE CLI commands inside your existing CI runner and inspect JSON/Markdown/HTML artifacts directly. | [Chapter 08 — Integrations](../08-integrations/INTEGRATION_OVERVIEW.md) |

---

## 2. MCP Parity Gaps (`@ape/mcp` vs `@ape/cli`)

- **`ape asset activate` and `ape asset deprecate` are not exposed as standalone MCP tools** in [`packages/mcp/src/index.ts`](../../packages/mcp/src/index.ts).
  - *Workaround:* Use `ape asset activate <assetId> --version <ver>` and `ape asset deprecate <assetId> --version <ver>` via CLI or `/ape-asset` in interactive mode. (Note: `ape_approve_asset_import` supports an optional `activate: true` parameter, and `ape_rollback_asset_version` is exposed via MCP.)

---

## 3. Host-Environment Prerequisites & P13/P14 Limitations

Carried forward from [`docs/releases/APE_P13_KNOWN_LIMITATIONS.md`](../releases/APE_P13_KNOWN_LIMITATIONS.md) and [`docs/releases/APE_P14_KNOWN_LIMITATIONS.md`](../releases/APE_P14_KNOWN_LIMITATIONS.md):

| ID | Limitation / Prerequisite | Observed Behavior | Operator Action |
|---|---|---|---|
| **P13-LIM-01 / P14-LIM-01** | **`k6` CLI binary absent on verification host** | k6 compilation, static syntax validation (`validateK6ScriptSyntax`), import inspection, and fail-closed `INTEGRATION_UNAVAILABLE` diagnostics are verified; live OS `k6` execution requires `k6` on `PATH`. | Install `k6` and add it to `PATH`. |
| **P13-LIM-02 / P14-LIM-02** | **`playwright` npm package absent in workspace deps** | `ego(lite)` is the verified primary browser recording engine. Selecting `engine: 'playwright'` fails closed with `PLAYWRIGHT_UNAVAILABLE`. Saved-asset execution (`ape asset run`) has zero browser dependency. | Install `playwright` and Chromium only if Playwright recording is specifically required. |
| **P13-LIM-03** | **`ego(lite)` default CDP cookie-read privacy guard** | `Network.getCookies` is restricted by default in `ego(lite)`; APE logs this warning honestly in `capture-diagnostics.json`. `HttpOnly` cookies still work per-VU in JMeter `<CookieManager>`. | Enable `ego://flags/#allow-ego-node-cdp-cookie-reads` only if raw cookie-jar inspection is needed. |
| **P14-LIM-03** | **POSIX `0o600` semantics on Windows NTFS** | Ephemeral `-q` JMeter secret property files apply `chmod(0o600)` best-effort and are deleted in `finally`. Windows relies on per-user NTFS directory ACLs. | Use Linux/macOS for strict POSIX `0o600` enforcement, or keep Windows temp/workspace directories restricted to owner ACLs. |
| **P14-LIM-04** | **No live Cursor desktop GUI automation executed** | `.cursor/commands/*`, `.cursor/rules/*`, `.cursor/mcp.json`, shared `@ape/runtime`, and live stdio JSON-RPC 2.0 round-trips against `packages/mcp/dist/bin.js` are verified programmatically rather than via desktop GUI clicks. | Open the workspace in Cursor IDE to invoke `/ape-*` commands and the `ape` MCP server. |
| **P14-LIM-05** | **Pre-existing root `jmeter.log`** | All P14 JMeter runs isolate logs under `<runDir>/.raw-jmeter.log` -> redacted `jmeter.log`. Any pre-existing `jmeter.log` at workspace root is untouched and can be removed safely. | Remove stale root `jmeter.log` if present. |
| **Linux/macOS Vault Key** | **No OS keychain fallback on non-Windows** | On Linux/macOS, `LocalSecretProvider` fails closed (`secret_vault_encryption_unavailable`) unless `APE_VAULT_KEY` is set. | Export `APE_VAULT_KEY` before writing to `.ape/.secrets.local.json`. |

---

## 4. Explicit Unsupported Protocol & Recording Boundaries (By Design)

During P13 recording, APE explicitly detects and logs the following in `capture-diagnostics.json` (`unsupportedCases`) rather than generating broken scripts:

- **WebSockets (`websocket`)** — Bidirectional WebSocket frame replay is out of scope for HTTP JMX/k6 compilation.
- **Server-Sent Events (`sse`)** — `text/event-stream` streams are excluded.
- **Binary payloads (`binary_body`)** — `application/octet-stream`, images, PDFs, and media are excluded from text capture.
- **Oversized bodies (`oversized_body`)** — Truncated cleanly to configured byte limits with `bodyTruncated: true`.
- **Cross-origin requests outside `allowedDomains` (`cross_origin`)** — Excluded by policy.
- **Low-confidence high-impact correlations** — Flagged `pending_approval` and block compilation until explicitly approved.

---

## 5. Pre-Existing Archive Documentation Discrepancies

Where older files under `docs/releases/`, `docs/cli/`, `docs/agents/`, or `docs/operations/` conflict with current source code, **this handbook and the source code take precedence**:

1. **`K6_BIN` / `APE_K6_PATH` references:** `APE_P13_KNOWN_LIMITATIONS.md` and `APE_P14_KNOWN_LIMITATIONS.md` mention `APE_K6_PATH` and `K6_BIN`, neither of which is read by `packages/integrations/src/execution-engine.ts`. Only `PATH` is used.
2. **Pre-P14 slash command counts:** Earlier P10/P13 guides list fewer slash commands; the current verified count in `packages/runtime/src/command-registry.ts` is **34 built-in slash commands**.

---

## Related Documentation

- [12.5 Release Capability Matrix and Source Traceability](RELEASE_CAPABILITY_MATRIX.md)
- [11.4 JMeter Troubleshooting](../11-troubleshooting/JMETER_TROUBLESHOOTING.md)
- [11.5 k6 Troubleshooting](../11-troubleshooting/K6_TROUBLESHOOTING.md)
- [2.5 Supported and Unsupported Features](../02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
