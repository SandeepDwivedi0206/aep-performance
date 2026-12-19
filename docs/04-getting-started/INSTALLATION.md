# 4.2 Installation

This guide walks you step by step through installing dependencies, building all 9 APE workspace packages, and confirming that the CLI binary works on your machine.

---

## Step 1: Open the APE Repository Folder

Open a terminal (PowerShell on Windows, Terminal on macOS/Linux) and navigate to your local copy of the APE repository:

```bash
cd /path/to/performance
```

Confirm you are in the repository root by checking that `package.json` and `pnpm-workspace.yaml` exist in the current directory.

---

## Step 2: Install Workspace Dependencies

Install all monorepo dependencies using `pnpm`:

```bash
pnpm install
```

This resolves dependencies across all 9 workspace packages (`apps/cli`, `packages/runtime`, `packages/mcp`, `packages/orchestrator`, `packages/agents`, `packages/integrations`, `packages/memory`, `packages/policy`, and `packages/shared`).

---

## Step 3: Build All Packages

Compile the TypeScript source code across the entire monorepo:

```bash
pnpm run build
```

This runs `pnpm -r run build` and compiles every package's `dist/` output, including:
- `apps/cli/dist/bin.js` — the CLI binary invoked by `pnpm ape`
- `packages/mcp/dist/bin.js` — the MCP server binary configured in `.cursor/mcp.json`

---

## Step 4: Verify the CLI Version

Run `pnpm ape version` to confirm that the compiled CLI starts cleanly:

```bash
pnpm ape version
```

Real captured output (on Node.js v25.2.1):

```text
APE CLI v0.1.0 (schema v1.0.0, node v25.2.1)
```

Your Node.js version at the end of the line will reflect whichever Node.js `>= 20.0.0` release is installed on your machine.

---

## Step 5 (Optional): Run the Automated Test Suite

If you want to verify that the local build and type definitions are completely healthy before proceeding, you can run:

```bash
pnpm run typecheck
pnpm run test
```

This executes TypeScript typechecking across all packages and tests (`tsconfig.tests.json`) and runs the Vitest (`3.0.9`) test suite.

---

## Step 6 (Optional): Connect APE to Cursor IDE via MCP

If you use Cursor IDE, the repository already includes `.cursor/mcp.json` pointing to the built MCP server:

```json
{
  "mcpServers": {
    "ape": {
      "command": "node",
      "args": ["packages/mcp/dist/bin.js"],
      "env": {
        "APE_WORKSPACE_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

Make sure you have completed **Step 3 (`pnpm run build`)** so `packages/mcp/dist/bin.js` exists before enabling the `ape` MCP server in Cursor.

---

## Common Installation Errors

| Error | Likely Cause | Resolution |
|---|---|---|
| `Cannot find module '.../apps/cli/dist/bin.js'` | `pnpm run build` has not been run yet | Run `pnpm run build` from the repository root |
| `ERR_PNPM_UNSUPPORTED_ENGINE` | Node.js `< 20.0.0` or pnpm `< 9.0.0` | Upgrade Node.js and/or pnpm to meet [4.1 System Requirements](SYSTEM_REQUIREMENTS.md) |
| MCP server fails to start in Cursor | `packages/mcp/dist/bin.js` missing | Run `pnpm run build` and reload Cursor's MCP servers |

---

> **Technical Reference**
>
> - Root scripts (`build`, `typecheck`, `test`, `lint`, `ape`): [`package.json`](../../package.json).
> - Cursor MCP server definition: [`.cursor/mcp.json`](../../.cursor/mcp.json).

---

## Related Documentation

- [4.1 System Requirements](SYSTEM_REQUIREMENTS.md)
- [4.3 Initial Setup](INITIAL_SETUP.md)
- [4.4 Configuration](CONFIGURATION.md)
- [11.2 CLI Errors](../11-troubleshooting/CLI_ERRORS.md)
