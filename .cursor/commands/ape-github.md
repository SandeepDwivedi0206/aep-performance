# `/ape-github` — Read-Only Repository & Workflow Context

> **Runtime Note:** Delegates exclusively to the canonical `@ape/runtime` `/ape-github` command.

## Strict Read-Only Policy

`/ape-github` is **strictly informational and read-only**. It explicitly prohibits ALL GitHub and git write operations:

- **NO** `git commit`
- **NO** `git push`
- **NO** `git merge` or `git rebase`
- **NO** Pull Request creation, editing, or merging
- **NO** Issue, branch, tag, or Release creation or mutation

## Objective

Inspect local repository status, branch/workflow context, and APE operational guidance without mutating repository history or remote GitHub state.

## Canonical CLI / Runtime Commands

```bash
pnpm ape exec "/ape-github [--format text|json|markdown]"
# Or inside interactive runtime:
# /ape-github
```

## Guardrails

- Runs strictly read-only inspection via `@ape/runtime` (`MasterOrchestratorFacade`).
- Never prompts for or prints GitHub tokens, SSH keys, or credentials; all outputs pass through `@ape/policy` secret redaction.
- Any git or GitHub write action must be performed explicitly by the human developer outside APE's autonomous runtime.
