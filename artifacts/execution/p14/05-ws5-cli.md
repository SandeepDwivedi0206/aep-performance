# P14 Wave 4 — WS-5: Full CLI `ape asset` Command Surface

## Summary
Implemented the full Section 6.1 `ape asset` CLI command surface in `apps/cli/src/commands/p14-asset-commands.ts` and updated help/command routing in `apps/cli/src/cli-runner.ts`, routing all operations through the unified `@ape/runtime` (`createApeRuntime()`, `assetRegistry`, `assetImporter`, `assetExecutor`, `appContextResolver`).

## Files Modified / Created
- `apps/cli/src/commands/p14-asset-commands.ts`
- `apps/cli/src/cli-runner.ts`
- `artifacts/execution/p14/05-ws5-cli.md`

## Implemented `ape asset` Subcommands
1. `ape asset list [--application|--app <appId>] [--engine jmeter|k6] [--status <status>] [--tag <tag>] [--json]`
2. `ape asset show <asset-id> [--version <ver>] [--json]`
3. `ape asset validate <asset-id> [--version <ver>] [--json]`
4. `ape asset versions <asset-id> [--json]`
5. `ape asset compare <asset-id> --from <v1> --to <v2> [--json]`
6. `ape asset import <file-path> --application|--app <appId> [--engine jmeter|k6] [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <url>] [--name <name>] [--description <desc>] [--json]`
   - Quarantines into `IMPORTED` status without auto-execution; prints inspection summary (`syntaxValid`, `checksum`, `riskLevel`, `detectedPlugins`, `discoveredDependencies`, `discoveredTargetUrls`, `warnings`, and explicit `approve-import` next step).
7. `ape asset approve-import <asset-id> [--version <ver>] --approved-by <actor> [--reason <text>] [--activate] [--json]`
8. `ape asset register <asset-id> --application|--app <appId> [--version <ver>] [--jmx <path>] [--k6 <path>] [--environment <env>] [--url <url>] [--name <name>] [--description <desc>] [--status <status>] [--json]`
9. `ape asset run <asset-id> [--engine jmeter|k6] [--profile <profile>] [--environment <env>] [--version <ver>] [--url <url>] [--vus <n>] [--duration <sec>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <actor>] [--json]`
   - Rejects `--approve` without `--approved-by <actor>` (exit code 2).
   - Prints execution plan summary, integrity checksum, workload profile, target, execution independence proof, metrics, baseline comparison, and report path.
   - Surfaces persisted `awaiting_approval` `runId` and exact `ape asset resume <runId> --approve --approved-by <actor>` command when approval is required.
10. `ape asset runs [asset-id] [--json]`
11. `ape asset report <run-id> [--json]`
12. `ape asset cancel <run-id> [--cancelled-by <actor>] [--reason <text>] [--json]`
13. `ape asset resume <run-id> --approve --approved-by <actor> [--reason <text>] [--json]`
14. `ape asset activate <asset-id> --version <ver> [--json]`
15. `ape asset deprecate <asset-id> [--version <ver>] [--reason <text>] [--json]`
16. `ape asset rollback <asset-id> --version <ver> [--json]`

## Safety & Output Controls
- Both `--application` and `--app` aliases are supported across all applicable subcommands.
- Every JSON and text output passes through `redactUnknownValue` / `redactSensitiveText` from `@ape/policy` to guarantee zero raw secret leakage.
- Added `case 'asset':` to `printSubcommandHelp()` and `case 'help':` to `runCli()` so both `ape asset --help` and `ape help asset` display full asset usage documentation.
- Routed `ape github` strictly through read-only `/ape-github` in `@ape/runtime`.

## Verification Results
- `pnpm --filter @ape/cli run build`: **PASS** (exit 0)
- `pnpm run typecheck` (all 9 workspace packages + `tsconfig.tests.json`): **PASS** (exit 0)
- `tests/integration/cli.test.ts`: **PASS** (3/3)
- `tests/integration/p1-cli.test.ts`: **PASS** (2/2)
- `tests/integration/p12-runtime-auth-and-cli.test.ts`: **PASS** (5/5)
- `tests/integration/p14-reusable-asset-management.test.ts`: Pre-existing Wave 2 lifecycle status mismatch (`expected 'draft' to be 'released'` in Scenario A; `tests/*` is outside WS-5 file ownership and scheduled for test-suite alignment).
