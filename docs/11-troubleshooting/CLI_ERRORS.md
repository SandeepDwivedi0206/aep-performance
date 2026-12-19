# 11.2 CLI Errors

> **Scope:** Diagnosing argument parsing caveats, exit codes, flag naming asymmetries, and interactive slash-command validation errors in `@ape/cli` and `@ape/runtime`.

---

## Understanding CLI Exit Codes

Defined in [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts):

- **`0` (`EXIT_SUCCESS`):** Command completed successfully.
- **`1` (`EXIT_OPERATIONAL_ERROR`):** Operational, policy, validation, storage, or execution error. *(Note: usage errors inside [`apps/cli/src/commands/p7-commands.ts`](../../apps/cli/src/commands/p7-commands.ts) — `baseline`, `analyze`, `compare`, `report` — also return exit code `1`.)*
- **`2` (`EXIT_USAGE_ERROR`):** Missing/invalid subcommand or required flag across `cli-runner.ts`, `p2`, `p3`, `p5`, `p6`, `p10`, and `p14` command handlers.

---

## Pitfall 1: Greedy Boolean Flag Parsing (`parseArgv`)

In [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts), `parseArgv` treats `--flag value` as a key-value pair whenever the next token does **not** start with `-`. If you place a boolean flag (`--json`, `--approve`, `--verify`, `--overwrite`, `--with-browser`, `--allow-mutations`) **before** a positional argument, the boolean flag will greedily consume the positional argument as its string value!

### Wrong (positional argument gets consumed)

```bash
# BAD: --verify consumes "run-123" as flags["verify"] = "run-123", leaving positional empty!
ape results --verify run-123

# BAD: --overwrite consumes "my-app"
ape app add --overwrite my-app --url http://localhost:3000
```

### Right (put boolean flags AFTER positional arguments)

```bash
# GOOD: positional argument comes first
ape results run-123 --verify

# GOOD: positional argument comes first
ape app add my-app --url http://localhost:3000 --overwrite
```

---

## Pitfall 2: `--approved-by` vs `--approve-by` Flag Asymmetry

Not all commands accept both spellings of the operator attribution flag:

| Commands | Accepted Flag(s) |
|---|---|
| `ape orchestrate resume`, `ape exec`, `ape verify-api`, `/resume` | Both `--approved-by <actor>` **and** `--approve-by <actor>` |
| `ape run`, `ape discover`, `ape explore`, `ape asset run`, `ape asset resume`, `ape asset approve-import`, `/load-agent`, `/ape`, `/ape-asset` | **`--approved-by <actor>` ONLY** |

**Best practice:** Always use `--approved-by <actor>` everywhere — it is accepted by every command that requires operator attribution.

---

## Pitfall 3: `--approve` Without `--approved-by`

In [`packages/runtime/src/command-registry.ts`](../../packages/runtime/src/command-registry.ts), slash commands and `ape exec` enforce auditability:

```text
--approve requires --approved-by <operator> for auditability
```

Always supply both flags together when approving high-risk actions:

```bash
ape exec "/load-agent --app demo-app --vus 10 --duration 30s --approve --approved-by alice"
```

---

## Pitfall 4: Invalid `SafeIdentifierSchema` Names

Application IDs, asset IDs, profile names, journey IDs, and run IDs are validated against `SafeIdentifierSchema` (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$` without `/`, `\`, `..`, or NUL bytes).

- **Error:** `Invalid application identifier "..."` or `PATH_TRAVERSAL_BLOCKED`.
- **Fix:** Use only letters, digits, hyphens (`-`), underscores (`_`), and dots (`.`), starting with an alphanumeric character, and never include path separators or spaces.

---

## Pitfall 5: Unknown Slash Command or Validation Error in Interactive Mode

`CommandRouter` never silently ignores unknown slash commands. If you receive `validation_error` or `Unknown command "/foo"`:

1. Run `/help` inside `ape interactive` (or `ape help` from the shell) to list all 34 registered slash commands and their aliases.
2. Run `/help <command>` (for example `/help ape-asset-run`) to check exact usage and required flags.

---

## Related Documentation

- [11.1 Common Problems](COMMON_PROBLEMS.md)
- [12.1 CLI Command Reference](../12-reference/CLI_COMMAND_REFERENCE.md)
- [10.4 Error Handling](../10-security-and-reliability/ERROR_HANDLING.md)
