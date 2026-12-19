# P14 Wave 4 — WS-7: Cursor Native Commands, Rules, Specialist Agents & MCP Config

- **Agent**: Agent B (WS-7)
- **Date**: 2026-12-18
- **Status**: Completed (`.cursor/mcp.json` JSON verified + all 16 required `.cursor/commands/*.md` + rule + agents verified)

## Exclusive Files Modified / Created

### Commands (`.cursor/commands/`)
1. `.cursor/commands/ape.md` *(updated)* — Documented the full 16-command P14 surface including `/ape-asset-import`, `/ape-asset-run`, `/ape-asset-report`, `/ape-github`, and MCP tool parity, routing exclusively through `@ape/runtime`.
2. `.cursor/commands/ape-asset.md` *(updated)* — Documented all 16 asset actions (`list`, `show`, `validate`, `versions`, `compare`, `import`, `approve-import`, `register`, `run`, `runs`, `report`, `cancel`, `resume`, `activate`, `deprecate`, `rollback`), the 7-state lifecycle (`DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED`), and MCP tool parity.
3. `.cursor/commands/ape-asset-run.md` *(updated)* — Added natural-language example (`"Run customer-payment using JMeter with the smoke profile against QA."`), full 11-step user execution experience, cancellation (`ape asset cancel <run-id>`) and approval-gated resume (`ape asset resume <run-id> --approve --approved-by <actor>`), and the explicit execution-independence guarantee (no `ego(lite)`, Playwright, browser recording, Journey IR, compilation, or AI provider required).
4. `.cursor/commands/ape-asset-import.md` *(created)* — Documented static inspection (`XML/JS syntax`, SHA-256 checksum, embedded secret scan, external plugin/risky construct detection, dependency & path containment, target URL policy check, risk classification) and fail-closed import approval (`ape asset approve-import ...` / MCP `ape_approve_asset_import`) with zero auto-execution.
5. `.cursor/commands/ape-asset-report.md` *(updated)* — Documented `ape asset report <run-id>`, MCP `ape_get_asset_report`, baseline comparison, and immutable report paths under `artifacts/runs/<asset-id>/<run-id>/report/`.
6. `.cursor/commands/ape-github.md` *(created)* — Strictly informational / read-only command routing through `/ape-github` in `@ape/runtime`, explicitly prohibiting all git/GitHub write operations.

### Rules (`.cursor/rules/`)
7. `.cursor/rules/ape-assets-mcp.mdc` *(created)* — Always-applied rule enforcing the Shared Runtime Invariant (`createApeRuntime()` / `MasterOrchestratorFacade`), Reusable Asset Immutability & 7-State Lifecycle, Import Safety (`checksum != trust`), Execution Independence, and MCP Safety boundaries.

### Specialist Agents (`.cursor/agents/`)
8. `.cursor/agents/ape-performance-engineer.md` *(updated)* — Added `/ape-asset-import`, `/ape-asset-run`, `/ape-asset-report`, `/ape-github` (read-only), all 16 `/ape-asset` actions, MCP tools/resources/prompts parity, and cancellation/resume flows.
9. `.cursor/agents/ape-asset-operator.md` *(created)* — New specialist agent focused on Reusable Performance Test Asset lifecycle, import security review, repeatable JMeter/k6 execution, baseline comparison, and immutable run reporting via `@ape/runtime` / `@ape/mcp`.

### MCP Configuration
10. `.cursor/mcp.json` *(created)* — Local-first stdio Cursor MCP server config launching `node packages/mcp/dist/bin.js` with `APE_WORKSPACE_ROOT=${workspaceFolder}` and zero external services or secrets.

### Execution Journal
11. `artifacts/execution/p14/07-ws7-cursor.md` *(created)* — This workstream journal entry (zero secrets).

## Verification Results

- `.cursor/mcp.json` JSON syntax check: **PASS** (`mcpServers: ["ape"]`)
- All 16 required `.cursor/commands/*.md` files present (`ape`, `ape-record`, `ape-explore`, `ape-journey`, `ape-correlate`, `ape-data`, `ape-compile`, `ape-replay`, `ape-load`, `ape-analyze`, `ape-report`, `ape-asset`, `ape-asset-run`, `ape-asset-import`, `ape-asset-report`, `ape-github`): **PASS (16/16)**
- New/updated rule, agents, and MCP config present: **PASS (4/4)**
- File ownership check: Touched zero files in `packages/*`, `apps/*`, `tests/*`, `docs/*`, or `.ape/`.
