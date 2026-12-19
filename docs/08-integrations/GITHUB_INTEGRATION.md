# 8.3 GitHub Integration

**Implementation Status: `PARTIALLY IMPLEMENTED` (Local Read-Only Git Inspection Only)**

APE includes a read-only local repository inspection command (`/ape-github` in interactive/Cursor mode or `ape github` in CLI mode). It is **strictly informational and local-only** — APE does **not** connect to the GitHub REST or GraphQL API and never mutates your Git repository.

---

## What Works Today

When you invoke `ape github` or `/ape-github`, APE routes through `MasterOrchestratorFacade` (`packages/runtime/src/orchestrator-facade.ts`) and executes two read-only local Git commands inside your workspace:

1. `git rev-parse --abbrev-ref HEAD` — reads the currently checked-out local branch name.
2. `git status --short` — lists modified, staged, or untracked local files in concise format.

The output is scrubbed through `@ape/policy` secret redaction and returned as structured status information so you know which branch and working-tree state you are testing against before running a load test or recording a baseline.

---

## What Is Explicitly *Not* Implemented (and Forbidden by Policy)

Per `.cursor/rules/ape-assets-mcp.mdc` and `packages/runtime/src/orchestrator-facade.ts`, APE's GitHub integration **never** performs any of the following:

- **No GitHub REST or GraphQL API client** (no personal access tokens, OAuth apps, or outbound calls to `api.github.com`).
- **No repository mutations**: no `git add`, `git commit`, `git push`, `git merge`, `git rebase`, or branch deletion.
- **No Pull Request creation, commenting, or status checks**.
- **No GitHub Issues sync** or automatic issue filing on performance regressions.

---

## Why APE Keeps `/ape-github` Strictly Read-Only

Performance testing tools run against local workspaces that may contain uncommitted application code, generated `.jmx`/`.k6.js` scripts, and large execution artifacts under `artifacts/`. Keeping `/ape-github` strictly read-only guarantees that running APE will never accidentally commit raw artifacts, push to a protected branch, or leak local files to a remote repository.

Teams who want to version-control reusable performance test assets under `performance-tests/<application-id>/<asset-id>/` should review changes and commit/push them using standard `git` or `gh` CLI commands under their normal pull-request review process.

---

## Technical Reference

- **Facade Implementation**: [`packages/runtime/src/orchestrator-facade.ts`](../../packages/runtime/src/orchestrator-facade.ts)
- **Read-Only Safety Rule**: [`.cursor/rules/ape-assets-mcp.mdc`](../../.cursor/rules/ape-assets-mcp.mdc)
- **Cursor Slash Command**: [`.cursor/commands/ape-github.md`](../../.cursor/commands/ape-github.md)

---

## Related Chapters

- [8.1 Integration Overview](INTEGRATION_OVERVIEW.md)
- [8.4 CI/CD Integration Status](CI_CD_INTEGRATION.md)
- [8.6 External Tools and Adapters](EXTERNAL_TOOLS.md)
