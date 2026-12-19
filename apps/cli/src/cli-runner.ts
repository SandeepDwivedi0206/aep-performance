import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { TamperEvidentAuditLogger, validateWorkspaceSchemas } from '@ape/integrations';
import {
  handleAppSelectCommand,
  handleAuthCommand,
  handleConsolidatedReportCommand,
  handleCredentialsCommand,
  handleExecCommand,
  handleInteractiveCommand,
  handleVerifyApiCommand,
} from './commands/p10-commands.js';
import {
  handleAppAdd,
  handleAppInspect,
  handleDiscover,
  handleExplore,
} from './commands/p2-commands.js';
import { handleJourneyCommand } from './commands/p3-commands.js';
import {
  handleGenerate,
  handleValidateScript,
  handleWorkloadCommand,
} from './commands/p5-commands.js';
import { handleCancel, handleResults, handleRun, handleStatus } from './commands/p6-commands.js';
import {
  handleAnalyze,
  handleBaseline,
  handleCompare,
  handleReport,
} from './commands/p7-commands.js';
import { handleAssetCommand } from './commands/p14-asset-commands.js';
import { LocalMemoryManager } from '@ape/memory';
import { TaskGraph, TaskStateManager, validateWorkspaceCheckpoints } from '@ape/orchestrator';
import { LocalSecretProvider, PolicyEngine, checkSecretsGitignored } from '@ape/policy';
import { createApeRuntime, type ApeRuntime, type RuntimeExecutionMode } from '@ape/runtime';
import {
  AgentExecutionStatusSchema,
  ApeError,
  ApplicationConfigSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  MemoryCategorySchema,
  OrchestrationEventTypeSchema,
  StorageCorruptionError,
  ValidationError,
  ensureApeWorkspace,
  getRequiredApeDirectories,
  safeReadText,
  type AgentExecutionStatus,
  type ApplicationConfig,
  type MemoryCategory,
  type OrchestrationEventType,
} from '@ape/shared';

export const CLI_VERSION = '0.1.0' as const;

export const EXIT_SUCCESS = 0;
export const EXIT_OPERATIONAL_ERROR = 1;
export const EXIT_USAGE_ERROR = 2;

export interface CliIo {
  readonly cwd: string;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: readonly string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags['help'] = true;
    } else if (arg === '-v') {
      flags['version'] = true;
    } else if (arg === '--version') {
      const next = argv[i + 1];
      if (positional.length > 0 && next !== undefined && !next.startsWith('-')) {
        flags['version'] = next;
        i += 1;
      } else {
        flags['version'] = true;
      }
    } else if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function resolveCliRuntimeOptions(flags: Record<string, string | boolean>): {
  includeDeterministicTestAgents: boolean;
  defaultExecutionMode?: RuntimeExecutionMode;
  defaultEngine?: 'k6' | 'jmeter';
} {
  const includeDeterministicTestAgents =
    flags['test-mode'] === true || flags['deterministic-agents'] === true;
  const rawExecMode = getStringFlag(flags, 'execution-mode');
  const defaultExecutionMode: RuntimeExecutionMode | undefined =
    rawExecMode === 'local' ||
    rawExecMode === 'local_k6' ||
    rawExecMode === 'local_jmeter' ||
    rawExecMode === 'deterministic'
      ? rawExecMode
      : undefined;
  const rawEngine = (getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool'))?.toLowerCase();
  const defaultEngine: 'k6' | 'jmeter' | undefined =
    rawEngine === 'jmeter' ? 'jmeter' : rawEngine === 'k6' ? 'k6' : undefined;
  return {
    includeDeterministicTestAgents,
    ...(defaultExecutionMode ? { defaultExecutionMode } : {}),
    ...(defaultEngine ? { defaultEngine } : {}),
  };
}

async function withCliRuntime<T>(
  cwd: string,
  flags: Record<string, string | boolean>,
  fn: (runtime: ApeRuntime) => Promise<T>,
): Promise<T> {
  const opts = resolveCliRuntimeOptions(flags);
  const runtime = await createApeRuntime({
    workspaceRoot: cwd,
    mode: 'non_interactive',
    includeDeterministicTestAgents: opts.includeDeterministicTestAgents,
    ...(opts.defaultExecutionMode ? { defaultExecutionMode: opts.defaultExecutionMode } : {}),
    ...(opts.defaultEngine ? { defaultEngine: opts.defaultEngine } : {}),
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

function printMainHelp(io: CliIo): void {
  io.writeOut(
    [
      `APE — Agentic Performance Engineering Framework (v${CLI_VERSION})`,
      '',
      'Usage:',
      '  ape <command> [subcommand] [options]',
      '',
      'Commands:',
      '  init                                  Initialize local .ape/ workspace state and memory directories',
      '  interactive                           Start interactive APE terminal shell (slash commands & NL)',
      '  exec "<command-or-instruction>"       Execute a slash command or NL instruction via @ape/runtime',
      '  doctor                                Verify workspace health, policy, memory, tasks, and agents',
      '  version                               Print APE CLI and schema version information',
      '  orchestrate "<objective>"             Execute adaptive multi-agent orchestration for an objective',
      '  orchestrate status <orchestrationId>  Show current status of an orchestration',
      '  orchestrate inspect <orchestrationId> Inspect plan, tasks, shared context, and conflicts',
      '  orchestrate history <orchestrationId> View durable orchestration event and decision history',
      '  orchestrate resume <orchestrationId>  Resume paused or interrupted orchestration',
      '  app add <appId> --url <url>           Register an application profile under config/applications/',
      '  app list                              List configured and discovered applications',
      '  app select <appId>                    Select active application in runtime session',
      '  app inspect <appId>                   Inspect application metadata, discovery summary, and memory',
      '  credentials <subcmd> ...              Manage secure credential profiles via LocalSecretProvider',
      '  auth <analyze|inspect|validate> <app> Analyze, inspect, or validate sanitized AuthenticationProfile',
      '  verify-api <appId>                    Run risk-classified 8-category API verification',
      '  consolidated-report <appId>           Generate consolidated JSON + Markdown performance report',
      '  discover <appId>                      Run multi-source application discovery (OpenAPI/HAR/source/browser)',
      '  explore <appId>                       Run policy-guarded browser exploration (ego-lite/Playwright/local)',
      '  journey analyze <appId>               Reconstruct, cluster, and score canonical Journey IRs',
      '  journey list                          List canonical Journey IRs across applications',
      '  journey inspect <journeyId>           Inspect steps, transactions, dependencies, and dynamic values',
      '  journey validate <journeyId>          Validate Journey IR schema, causal DAG, and engine-independence',
      '  workload create <appId>               Create and validate concurrency or arrival-rate workload model',
      '  workload validate <workloadId>        Validate workload distribution, timing, and SLA thresholds',
      '  generate <appId>                      Compile deterministic k6 and/or Apache JMeter scripts from Journey IR',
      '  validate <scriptPath>                 Run static analysis, SHA-256, secret, and correlation checks on script',
      '  run <appId> --script <path>           Execute k6 or Apache JMeter load test (requires explicit approval)',
      '  status [runId]                        Show load execution status and run history',
      '  cancel <runId>                        Cancel a queued or running load execution',
      '  results <runId>                       Display parsed execution metrics and verify SHA-256 artifact integrity',
      '  baseline <set|list> ...               Save or list immutable performance baselines',
      '  analyze <runId>                       Analyze percentiles, bottlenecks, capacity, anomalies, trends, and RCA',
      '  compare <baselineId> <runId>          Compare candidate run against baseline and detect regressions',
      '  report <runId>                        Generate structured Markdown + JSON performance engineering report',
      '  asset <subcmd> [options]              Manage, import, validate, and execute reusable performance test assets',
      '  memory inspect                        Inspect local memory records and verify file integrity',
      '  agent list                            List registered specialist agents and capabilities',
      '  agent inspect <agentId>               Inspect detailed metadata and stats for an agent',
      '  agent capabilities <agentId>          List capabilities declared by an agent',
      '  task list                             List durable tasks persisted in .ape/state/tasks/',
      '  task inspect <taskId>                 Inspect detailed state and checkpoints for a task',
      '  task graph <orchestrationId>          Display DAG task dependency graph for an orchestration',
      '',
      'Global Options:',
      '  --cwd <dir>                           Override target workspace directory',
      '  --json                                Output structured JSON',
      '  -h, --help                            Show help information',
      '  -v, --version                         Show version information',
      '',
    ].join('\n'),
  );
}

function printSubcommandHelp(group: string, io: CliIo): void {
  switch (group) {
    case 'orchestrate':
      io.writeOut(
        [
          'Usage:',
          '  ape orchestrate "<objective>" [--app <appId>] [--url <targetUrl>] [--capabilities <c1,c2>] [--id <orchId>] [--json]',
          '  ape orchestrate status <orchestrationId> [--json]',
          '  ape orchestrate inspect <orchestrationId> [--json]',
          '  ape orchestrate history <orchestrationId> [--type <eventType>] [--task <taskId>] [--json]',
          '  ape orchestrate resume <orchestrationId> [--approve-by <actor>] [--task <taskId>] [--json]',
          '',
        ].join('\n'),
      );
      break;
    case 'app':
      io.writeOut(
        [
          'Usage: ape app <subcommand> [options]',
          '',
          'Subcommands:',
          '  add <appId> --url <baseUrl> Register a new application configuration',
          '  list                        List applications from config/applications and local memory',
          '  inspect <appId>             Inspect application config, discovery state, and memory',
          '',
          'Options:',
          '  --name <name>               Human-readable application name (for `add`)',
          '  --env <environment>         Target environment (local|development|staging|testing|production)',
          '  --allowed-domains <d1,d2>   Additional allowed target domains',
          '  --openapi <path>            Relative path to OpenAPI/Swagger JSON specification',
          '  --har <p1,p2>               Comma-separated paths to HAR capture files',
          '  --source <dir>              Relative path to source code root for route intelligence',
          '  --overwrite                 Update an existing application config',
          '  --json                      Output structured JSON',
          '',
        ].join('\n'),
      );
      break;
    case 'discover':
      io.writeOut(
        [
          'Usage: ape discover <appId> [options]',
          '',
          'Options:',
          '  --openapi <path>            OpenAPI/Swagger JSON specification path',
          '  --har <p1,p2>               Comma-separated HAR capture paths',
          '  --source <dir>              Source root directory for static route scanning',
          '  --env <environment>         Target environment override',
          '  --with-browser              Include policy-guarded browser exploration',
          '  --engine <engine>           Browser engine (deterministic-local|ego-lite|playwright)',
          '  --json                      Output structured JSON',
          '',
        ].join('\n'),
      );
      break;
    case 'explore':
      io.writeOut(
        [
          'Usage: ape explore <appId> [options]',
          '',
          'Options:',
          '  --engine <engine>           Browser engine (deterministic-local|ego-lite|playwright)',
          '  --url <startUrl>            Override start URL (must be in allowlist)',
          '  --max-pages <n>             Maximum pages to visit (1..25; never for load generation)',
          '  --allow-mutations           Enable state-changing interactions (requires --approved-by)',
          '  --approved-by <actor>       Explicit approver for state-changing exploration',
          '  --json                      Output structured JSON',
          '',
        ].join('\n'),
      );
      break;
    case 'memory':
      io.writeOut(
        [
          'Usage: ape memory inspect [options]',
          '',
          'Options:',
          '  --app <applicationId>      Filter records by application ID',
          '  --category <category>      Filter by category (applications|journeys|correlations|engineering|performance)',
          '  --tag <tag>                Filter records containing tag',
          '  --id <recordId>            Filter by specific record ID',
          '  --json                     Output structured JSON',
          '',
        ].join('\n'),
      );
      break;
    case 'agent':
      io.writeOut(
        [
          'Usage:',
          '  ape agent list [--capability <capId>] [--json]',
          '  ape agent inspect <agentId> [--json]',
          '  ape agent capabilities <agentId> [--json]',
          '',
        ].join('\n'),
      );
      break;
    case 'task':
      io.writeOut(
        [
          'Usage:',
          '  ape task list [--status <status>] [--app <applicationId>] [--json]',
          '  ape task inspect <taskId> [--json]',
          '  ape task graph <orchestrationId> [--json]',
          '',
          'Valid task statuses:',
          '  pending, running, completed, blocked, failed, needs_approval, cancelled',
          '',
        ].join('\n'),
      );
      break;
    case 'asset':
      io.writeOut(
        [
          'Usage: ape asset <subcommand> [options]',
          '',
          'Subcommands:',
          '  list                                          List reusable performance test assets',
          '  show <asset-id>                               Show asset manifest, provenance, and profiles',
          '  validate <asset-id>                           Verify SHA-256 integrity and script safety',
          '  versions <asset-id>                           List immutable versions for an asset',
          '  compare <asset-id> --from <v1> --to <v2>      Compare two versions of an asset',
          '  import <file-path> --application <appId>      Inspect & quarantine existing JMX/k6 script (no auto-exec)',
          '  approve-import <asset-id> --approved-by <op>  Approve quarantined imported asset for execution',
          '  register <asset-id> --application <appId>     Register an APE-generated reusable asset from scripts',
          '  run <asset-id>                                Execute asset independently without browser/recorder',
          '  runs [asset-id]                               List persisted execution runs',
          '  report <run-id>                               Display consolidated performance report for a run',
          '  cancel <run-id>                               Cancel an awaiting or active asset run',
          '  resume <run-id> --approve --approved-by <op>  Approve and resume an awaiting_approval run',
          '  activate <asset-id> --version <ver>           Set active version for an asset',
          '  deprecate <asset-id>                          Deprecate an asset or specific version',
          '  rollback <asset-id> --version <ver>           Roll back active version to an earlier version',
          '',
          'Common Options:',
          '  --application, --app <appId>   Filter or bind asset to an application ID',
          '  --version <ver>                Target semver version (e.g. 1.0.0)',
          '  --engine <jmeter|k6>           Execution or import engine',
          '  --profile <name>               Workload profile (smoke|load|stress|soak|spike|custom)',
          '  --environment <env>            Target environment key (e.g. local, staging)',
          '  --status <status>              Filter by asset lifecycle status',
          '  --url <baseUrl>                Target base URL override (must be policy-allowed)',
          '  --jmx <path> / --k6 <path>     Script file path(s) for `register`',
          '  --vus <n> --duration <sec>     Runtime workload overrides for `run`',
          '  --iterations <n> --ramp-up <s> Runtime workload overrides for `run`',
          '  --approve                      Explicitly approve load/stress execution or resume',
          '  --approved-by <actor>          Required operator identity when --approve is set',
          '  --reason <text>                Audit reason for approve-import/cancel/resume/deprecate',
          '  --activate                     Immediately activate approved import',
          '  --json                         Output sanitized structured JSON',
          '',
        ].join('\n'),
      );
      break;
    default:
      printMainHelp(io);
  }
}

export async function runCli(argv: readonly string[], customIo?: Partial<CliIo>): Promise<number> {
  const { positional, flags } = parseArgv(argv);
  const cwdFlag = getStringFlag(flags, 'cwd') ?? getStringFlag(flags, 'workspace');
  const effectiveCwd = resolve(cwdFlag ?? customIo?.cwd ?? process.cwd());

  const io: CliIo = {
    cwd: effectiveCwd,
    writeOut: customIo?.writeOut ?? ((text) => process.stdout.write(text)),
    writeErr: customIo?.writeErr ?? ((text) => process.stderr.write(text)),
  };

  const jsonOutput = Boolean(flags['json']);

  try {
    if (flags['version'] && positional.length === 0) {
      return handleVersion(io, jsonOutput);
    }

    if (positional.length === 0) {
      printMainHelp(io);
      return flags['help'] ? EXIT_SUCCESS : EXIT_USAGE_ERROR;
    }

    const [cmd, subcmd, arg3] = positional;

    if (flags['help']) {
      if (
        cmd === 'orchestrate' ||
        cmd === 'app' ||
        cmd === 'discover' ||
        cmd === 'explore' ||
        cmd === 'memory' ||
        cmd === 'agent' ||
        cmd === 'task' ||
        cmd === 'asset'
      ) {
        printSubcommandHelp(cmd, io);
      } else {
        printMainHelp(io);
      }
      return EXIT_SUCCESS;
    }

    switch (cmd) {
      case 'help':
        if (subcmd) {
          printSubcommandHelp(subcmd, io);
        } else {
          printMainHelp(io);
        }
        return EXIT_SUCCESS;

      case 'version':
        return handleVersion(io, jsonOutput);

      case 'init':
        return await handleInit(io, getStringFlag(flags, 'name'), jsonOutput);

      case 'interactive':
        return await handleInteractiveCommand(io, flags, CLI_VERSION);

      case 'exec':
        return await handleExecCommand(io, positional.slice(1), flags, jsonOutput);

      case 'record':
      case 'data':
      case 'compile':
      case 'replay':
      case 'github': {
        const slashCmd = `/ape-${cmd}`;
        return await handleExecCommand(io, [slashCmd, ...positional.slice(1)], flags, jsonOutput);
      }

      case 'auth':
        return await handleAuthCommand(io, subcmd, arg3, flags, jsonOutput);

      case 'credentials':
        return await handleCredentialsCommand(io, subcmd, positional.slice(2), flags, jsonOutput);

      case 'verify-api':
        return await handleVerifyApiCommand(io, subcmd, flags, jsonOutput);

      case 'consolidated-report':
        return await handleConsolidatedReportCommand(io, subcmd, flags, jsonOutput);

      case 'doctor':
        return await handleDoctor(io, flags, jsonOutput);

      case 'security':
        if (subcmd === 'verify') {
          return await handleSecurityVerify(io, jsonOutput);
        }
        io.writeErr(
          `Unknown security subcommand "${subcmd ?? ''}". Expected: ape security verify\n`,
        );
        return EXIT_USAGE_ERROR;

      case 'orchestrate':
        return await handleOrchestrate(io, subcmd, arg3, flags, jsonOutput);

      case 'app':
        if (subcmd === 'list') {
          return await handleAppList(io, jsonOutput);
        }
        if (subcmd === 'add') {
          return await handleAppAdd(io, arg3, flags, jsonOutput);
        }
        if (subcmd === 'select') {
          return await handleAppSelectCommand(io, arg3, flags, jsonOutput);
        }
        if (subcmd === 'inspect') {
          return await handleAppInspect(io, arg3, jsonOutput);
        }
        io.writeErr(
          `Unknown app subcommand "${subcmd ?? ''}". Expected: ape app add|list|select|inspect\n`,
        );
        return EXIT_USAGE_ERROR;

      case 'discover':
        return await handleDiscover(io, subcmd, flags, jsonOutput);

      case 'explore':
        return await handleExplore(io, subcmd, flags, jsonOutput);

      case 'journey':
        return await handleJourneyCommand(io, subcmd, arg3, flags, jsonOutput);

      case 'workload':
        return await handleWorkloadCommand(io, subcmd, arg3, flags, jsonOutput);

      case 'generate':
        return await handleGenerate(io, subcmd, flags, jsonOutput);

      case 'validate':
        return await handleValidateScript(io, subcmd, jsonOutput);

      case 'run':
        return await handleRun(io, subcmd, flags, jsonOutput);

      case 'status':
        return await handleStatus(io, subcmd, flags, jsonOutput);

      case 'cancel':
        return await handleCancel(io, subcmd, jsonOutput);

      case 'results':
        return await handleResults(io, subcmd, flags, jsonOutput);

      case 'baseline':
        return await handleBaseline(io, subcmd, positional.slice(2), flags, jsonOutput);

      case 'analyze':
        return await handleAnalyze(io, subcmd, flags, jsonOutput);

      case 'compare':
        return await handleCompare(io, subcmd, positional[2], flags, jsonOutput);

      case 'report':
        return await handleReport(io, subcmd, flags, jsonOutput);

      case 'asset':
        return await handleAssetCommand(io, subcmd, positional.slice(2), flags, jsonOutput);

      case 'memory':
        if (subcmd === 'inspect') {
          return await handleMemoryInspect(io, flags, jsonOutput);
        }
        io.writeErr(`Unknown memory subcommand "${subcmd ?? ''}". Expected: ape memory inspect\n`);
        return EXIT_USAGE_ERROR;

      case 'agent':
        if (subcmd === 'list') {
          return await handleAgentList(io, getStringFlag(flags, 'capability'), flags, jsonOutput);
        }
        if (subcmd === 'inspect') {
          if (!arg3) {
            io.writeErr(
              'Missing required argument <agentId>. Usage: ape agent inspect <agentId>\n',
            );
            return EXIT_USAGE_ERROR;
          }
          return await handleAgentInspect(io, arg3, flags, jsonOutput);
        }
        if (subcmd === 'capabilities') {
          if (!arg3) {
            io.writeErr(
              'Missing required argument <agentId>. Usage: ape agent capabilities <agentId>\n',
            );
            return EXIT_USAGE_ERROR;
          }
          return await handleAgentCapabilities(io, arg3, flags, jsonOutput);
        }
        io.writeErr(
          `Unknown agent subcommand "${subcmd ?? ''}". Expected: list | inspect <agentId> | capabilities <agentId>\n`,
        );
        return EXIT_USAGE_ERROR;

      case 'task':
        if (subcmd === 'list') {
          return await handleTaskList(io, flags, jsonOutput);
        }
        if (subcmd === 'inspect') {
          if (!arg3) {
            io.writeErr('Missing required argument <taskId>. Usage: ape task inspect <taskId>\n');
            return EXIT_USAGE_ERROR;
          }
          return await handleTaskInspect(io, arg3, jsonOutput);
        }
        if (subcmd === 'graph') {
          if (!arg3) {
            io.writeErr(
              'Missing required argument <orchestrationId>. Usage: ape task graph <orchestrationId>\n',
            );
            return EXIT_USAGE_ERROR;
          }
          return await handleTaskGraph(io, arg3, flags, jsonOutput);
        }
        io.writeErr(
          `Unknown task subcommand "${subcmd ?? ''}". Expected: list | inspect <taskId> | graph <orchestrationId>\n`,
        );
        return EXIT_USAGE_ERROR;

      default:
        io.writeErr(`Unknown command "${cmd}". Run "ape --help" for usage.\n`);
        return EXIT_USAGE_ERROR;
    }
  } catch (err) {
    if (err instanceof EntityNotFoundError || err instanceof ValidationError) {
      io.writeErr(`${err.message}\n`);
      return EXIT_USAGE_ERROR;
    }
    if (err instanceof StorageCorruptionError) {
      io.writeErr(`Storage corruption error: ${err.message}\nHint: ${err.recoveryHint}\n`);
      return EXIT_OPERATIONAL_ERROR;
    }
    if (err instanceof ApeError) {
      io.writeErr(`Error [${err.code}]: ${err.message}\n`);
      return EXIT_OPERATIONAL_ERROR;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.writeErr(`Unexpected error: ${message}\n`);
    return EXIT_OPERATIONAL_ERROR;
  }
}

function handleVersion(io: CliIo, jsonOutput: boolean): number {
  const payload = {
    name: '@ape/cli',
    version: CLI_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
  };
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.writeOut(
      `APE CLI v${payload.version} (schema v${payload.schemaVersion}, node ${payload.nodeVersion})\n`,
    );
  }
  return EXIT_SUCCESS;
}

async function handleOrchestrate(
  io: CliIo,
  subcmdOrObjective: string | undefined,
  orchestrationIdArg: string | undefined,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  if (!subcmdOrObjective) {
    io.writeErr('Missing objective or subcommand. Run "ape orchestrate --help" for usage.\n');
    return EXIT_USAGE_ERROR;
  }

  return withCliRuntime(io.cwd, flags, async (runtime) => {
    const { supervisor, facade } = runtime;

    if (
      subcmdOrObjective === 'status' ||
      subcmdOrObjective === 'inspect' ||
      subcmdOrObjective === 'history' ||
      subcmdOrObjective === 'resume'
    ) {
      if (!orchestrationIdArg) {
        io.writeErr(
          `Missing required argument <orchestrationId>. Usage: ape orchestrate ${subcmdOrObjective} <orchestrationId>\n`,
        );
        return EXIT_USAGE_ERROR;
      }

      if (subcmdOrObjective === 'status') {
        const state = await supervisor.getOrchestrationState(orchestrationIdArg);
        if (!state) {
          io.writeErr(`Orchestration "${orchestrationIdArg}" not found.\n`);
          return EXIT_USAGE_ERROR;
        }
        const counts = summarizeTaskCounts(state.tasks);
        const payload = {
          orchestrationId: state.orchestration.id,
          planId: state.orchestration.planId,
          status: state.orchestration.status,
          objective: state.orchestration.objective,
          applicationId: state.orchestration.applicationId ?? null,
          replanCount: state.orchestration.replanCount,
          contextVersion: state.orchestration.contextVersion,
          pendingApprovalTaskIds: state.orchestration.pendingApprovalTaskIds,
          taskCounts: counts,
          completionSummary: state.orchestration.completionSummary ?? null,
          startedAt: state.orchestration.startedAt,
          updatedAt: state.orchestration.updatedAt,
        };
        if (jsonOutput) {
          io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          io.writeOut(`Orchestration Status: ${payload.orchestrationId}\n`);
          io.writeOut(`  Status:          ${payload.status}\n`);
          io.writeOut(`  Plan ID:         ${payload.planId}\n`);
          io.writeOut(`  Objective:       ${payload.objective}\n`);
          io.writeOut(`  Replan Count:    ${payload.replanCount}\n`);
          io.writeOut(`  Context Version: v${payload.contextVersion}\n`);
          io.writeOut(
            `  Tasks:           total=${state.tasks.length} completed=${counts.completed} running=${counts.running} pending=${counts.pending} blocked=${counts.blocked} needs_approval=${counts.needs_approval} failed=${counts.failed}\n`,
          );
          if (payload.completionSummary) {
            io.writeOut(`  Summary:         ${payload.completionSummary}\n`);
          }
        }
        return EXIT_SUCCESS;
      }

      if (subcmdOrObjective === 'inspect') {
        const state = await supervisor.getOrchestrationState(orchestrationIdArg);
        if (!state) {
          io.writeErr(`Orchestration "${orchestrationIdArg}" not found.\n`);
          return EXIT_USAGE_ERROR;
        }
        if (jsonOutput) {
          io.writeOut(`${JSON.stringify(state, null, 2)}\n`);
        } else {
          io.writeOut(`Orchestration Inspection: ${state.orchestration.id}\n`);
          io.writeOut(`  Status:          ${state.orchestration.status}\n`);
          io.writeOut(`  Plan ID:         ${state.plan.id} (planner=${state.plan.plannerId})\n`);
          io.writeOut(`  Objective:       ${state.orchestration.objective}\n`);
          io.writeOut(`  Context Version: v${state.sharedContext?.version ?? 1}\n`);
          io.writeOut(`  Conflicts:       ${state.conflicts.length}\n`);
          io.writeOut(`  Events Recorded: ${state.events.length}\n`);
          io.writeOut(`  Tasks (${state.tasks.length}):\n`);
          for (const t of state.tasks) {
            io.writeOut(
              `    - ${t.id} [${t.status}] cap=${t.requiredCapability} agent=${t.assignedAgentId ?? '-'} depth=${t.delegationDepth} attempts=${t.attempts}/${t.maxAttempts}\n`,
            );
          }
        }
        return EXIT_SUCCESS;
      }

      if (subcmdOrObjective === 'history') {
        const state = await supervisor.getOrchestrationState(orchestrationIdArg);
        if (!state) {
          io.writeErr(`Orchestration "${orchestrationIdArg}" not found.\n`);
          return EXIT_USAGE_ERROR;
        }
        const typeFlag = getStringFlag(flags, 'type');
        let eventType: OrchestrationEventType | undefined;
        if (typeFlag) {
          const parsed = OrchestrationEventTypeSchema.safeParse(typeFlag);
          if (!parsed.success) {
            throw new ValidationError(
              `Invalid event type "${typeFlag}". Expected one of: ${OrchestrationEventTypeSchema.options.join(', ')}`,
            );
          }
          eventType = parsed.data;
        }
        const taskFilter = getStringFlag(flags, 'task');
        const events = await supervisor.getEventStore().list(state.orchestration.id, {
          type: eventType,
          taskId: taskFilter,
        });

        if (jsonOutput) {
          io.writeOut(
            `${JSON.stringify({ orchestrationId: state.orchestration.id, events }, null, 2)}\n`,
          );
        } else {
          io.writeOut(
            `Orchestration History: ${state.orchestration.id} (${events.length} event(s))\n`,
          );
          for (const evt of events) {
            const taskBadge = evt.taskId ? ` [task=${evt.taskId}]` : '';
            io.writeOut(`  ${evt.timestamp}  ${evt.eventId}  ${evt.type}${taskBadge}\n`);
          }
        }
        return EXIT_SUCCESS;
      }

      // resume through unified runtime facade (preserves live agents, audit log, and checkpoints)
      const approveBy =
        getStringFlag(flags, 'approve-by') ??
        getStringFlag(flags, 'approved-by') ??
        (flags['approve-all'] === true ? 'cli-operator' : undefined);
      const taskFilter = getStringFlag(flags, 'task');
      const report = await facade.resumeOrchestration(orchestrationIdArg, {
        approvedBy: approveBy,
        approveTaskIds: taskFilter ? [taskFilter] : undefined,
      });

      if (jsonOutput) {
        io.writeOut(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        io.writeOut(`Resumed Orchestration: ${report.orchestration.id}\n`);
        io.writeOut(`  Status:  ${report.orchestration.status}\n`);
        io.writeOut(`  Summary: ${report.orchestration.completionSummary ?? '-'}\n`);
      }
      return report.orchestration.status === 'failed' ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
    }

    // Otherwise subcmdOrObjective is "<objective>"
    const appId = getStringFlag(flags, 'app');
    const targetUrl = getStringFlag(flags, 'url');
    const customOrchId = getStringFlag(flags, 'id');
    const capsFlag = getStringFlag(flags, 'capabilities');
    const requestedCapabilities = capsFlag
      ? capsFlag
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean)
      : undefined;

    const report = await supervisor.runObjective({
      orchestrationId: customOrchId,
      objective: subcmdOrObjective,
      applicationId: appId,
      targetUrl,
      requestedCapabilities,
    });

    if (jsonOutput) {
      io.writeOut(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.writeOut(`Orchestration: ${report.orchestration.id}\n`);
      io.writeOut(`  Plan ID:         ${report.plan.id}\n`);
      io.writeOut(`  Status:          ${report.orchestration.status}\n`);
      io.writeOut(
        `  Completed Tasks: ${report.execution.completedTaskIds.length}/${report.tasks.length}\n`,
      );
      io.writeOut(`  Replan Count:    ${report.plan.replanCount}\n`);
      io.writeOut(`  Context Version: v${report.sharedContext?.version ?? 1}\n`);
      if (report.orchestration.completionSummary) {
        io.writeOut(`  Summary:         ${report.orchestration.completionSummary}\n`);
      }
    }

    return report.orchestration.status === 'failed' ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
  });
}

function summarizeTaskCounts(tasks: readonly { status: AgentExecutionStatus }[]) {
  const counts: Record<AgentExecutionStatus, number> = {
    pending: 0,
    running: 0,
    completed: 0,
    blocked: 0,
    failed: 0,
    needs_approval: 0,
    cancelled: 0,
  };
  for (const t of tasks) {
    counts[t.status] += 1;
  }
  return counts;
}

async function handleInit(
  io: CliIo,
  projectName: string | undefined,
  jsonOutput: boolean,
): Promise<number> {
  const result = await ensureApeWorkspace(io.cwd, projectName);
  const memoryManager = new LocalMemoryManager(io.cwd);
  await memoryManager.rebuildIndex();

  if (jsonOutput) {
    io.writeOut(
      `${JSON.stringify(
        {
          initialized: true,
          apeDir: result.paths.apeDir,
          configFile: result.paths.configFile,
          createdConfig: result.createdConfig,
          createdDirectoriesCount: result.createdDirectories.length,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.writeOut(`Initialized APE workspace at ${result.paths.apeDir}\n`);
    io.writeOut(`  Project: ${result.config.projectName}\n`);
    io.writeOut(`  Config:  ${result.paths.configFile}\n`);
    io.writeOut(`  Created directories: ${result.createdDirectories.length}\n`);
  }
  return EXIT_SUCCESS;
}

async function handleDoctor(
  io: CliIo,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const checks: Array<{ name: string; status: 'ok' | 'warn' | 'fail'; detail: string }> = [];

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node_runtime',
    status: nodeMajor >= 20 ? 'ok' : 'fail',
    detail: `Node.js ${process.version} (requires >=20.0.0)`,
  });

  const workspace = await ensureApeWorkspace(io.cwd);
  const requiredDirs = getRequiredApeDirectories(workspace.paths);
  checks.push({
    name: 'ape_workspace_layout',
    status: 'ok',
    detail: `Verified ${requiredDirs.length} managed .ape directories and config.json`,
  });

  const policyPath = join(io.cwd, workspace.config.defaultPolicyPath);
  try {
    const policy = await PolicyEngine.fromFile(policyPath);
    const cfg = policy.getConfig();
    checks.push({
      name: 'security_policy',
      status: 'ok',
      detail: `Loaded policy "${cfg.id}" (readOnlyByDefault=${String(cfg.readOnlyByDefault)}, allowedDomains=${cfg.allowedDomains.length})`,
    });
  } catch (err) {
    checks.push({
      name: 'security_policy',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const secretProvider = new LocalSecretProvider(io.cwd);
  const vaultInspection = await secretProvider.inspectVaultSecurity();
  checks.push({
    name: 'secret_vault',
    status: vaultInspection.legacyPlaintextDetected ? 'warn' : 'ok',
    detail: !vaultInspection.exists
      ? 'No local secret vault file present yet'
      : vaultInspection.encrypted
        ? `Encrypted v2 vault (${vaultInspection.backend ?? 'unknown'})`
        : 'Legacy plaintext .ape/.secrets.local.json detected — migrate with operator approval',
  });

  const memoryManager = new LocalMemoryManager(io.cwd);
  const memoryReport = await memoryManager.inspect();
  checks.push({
    name: 'local_memory_store',
    status: memoryReport.corruptedFiles.length === 0 ? 'ok' : 'fail',
    detail:
      memoryReport.corruptedFiles.length === 0
        ? `${memoryReport.records.length} valid memory record(s), 0 corrupted files`
        : `${memoryReport.corruptedFiles.length} corrupted memory file(s) detected`,
  });

  const taskManager = new TaskStateManager(io.cwd);
  const taskReport = await taskManager.inspectTasks();
  const interruptedCount = taskReport.tasks.filter((t) => t.status === 'running').length;
  checks.push({
    name: 'durable_task_store',
    status: taskReport.corruptedFiles.length > 0 ? 'fail' : interruptedCount > 0 ? 'warn' : 'ok',
    detail: `${taskReport.tasks.length} task(s), ${interruptedCount} interrupted (running), ${taskReport.corruptedFiles.length} corrupted`,
  });

  const agents = await withCliRuntime(io.cwd, flags, async (runtime) =>
    runtime.registry.listAgents(),
  );
  checks.push({
    name: 'agent_registry',
    status: agents.length > 0 ? 'ok' : 'warn',
    detail: `${agents.length} registered agent(s) validated via unified @ape/runtime`,
  });

  const schemaCompat = await validateWorkspaceSchemas(io.cwd);
  checks.push({
    name: 'schema_compatibility',
    status: schemaCompat.compatible ? 'ok' : 'fail',
    detail: schemaCompat.compatible
      ? `${schemaCompat.checkedFiles} JSON file(s) compatible with schema v${schemaCompat.currentSchemaVersion}`
      : `${schemaCompat.incompatibleFiles.length} incompatible file(s) detected`,
  });

  const auditVerification = await new TamperEvidentAuditLogger(io.cwd).verifyChain();
  checks.push({
    name: 'audit_log_chain',
    status: auditVerification.valid ? 'ok' : 'fail',
    detail: auditVerification.valid
      ? `${auditVerification.entriesChecked} audit entry/entries verified`
      : (auditVerification.reason ?? 'Audit hash chain verification failed'),
  });

  const cpReport = await validateWorkspaceCheckpoints(io.cwd);
  checks.push({
    name: 'checkpoint_readiness',
    status: !cpReport.resumeSafe
      ? 'fail'
      : cpReport.interruptedTaskIds.length + cpReport.interruptedRunIds.length > 0
        ? 'warn'
        : 'ok',
    detail: `resumeSafe=${String(cpReport.resumeSafe)}, checkpoints=${cpReport.checkedOrchestrationCheckpoints}, interruptedTasks=${cpReport.interruptedTaskIds.length}, interruptedRuns=${cpReport.interruptedRunIds.length}`,
  });

  const hasFailures = checks.some((c) => c.status === 'fail');

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ healthy: !hasFailures, checks }, null, 2)}\n`);
  } else {
    io.writeOut('APE Doctor Report:\n');
    for (const check of checks) {
      const tag = check.status.toUpperCase().padEnd(4, ' ');
      io.writeOut(`  [${tag}] ${check.name}: ${check.detail}\n`);
    }
  }

  return hasFailures ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
}

async function handleSecurityVerify(io: CliIo, jsonOutput: boolean): Promise<number> {
  const checks: Array<{ name: string; status: 'ok' | 'warn' | 'fail'; detail: string }> = [];

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyPath = join(io.cwd, workspace.config.defaultPolicyPath);
  try {
    const policy = await PolicyEngine.fromFile(policyPath);
    const cfg = policy.getConfig();
    checks.push({
      name: 'policy_configuration',
      status: 'ok',
      detail: `Policy "${cfg.id}" valid (readOnlyByDefault=${String(cfg.readOnlyByDefault)}, allowedDomains=${cfg.allowedDomains.length}, maxResponseBytes=${cfg.maxResponseBytes})`,
    });
  } catch (err) {
    checks.push({
      name: 'policy_configuration',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const isGitignored = await checkSecretsGitignored(io.cwd);
  checks.push({
    name: 'secrets_gitignored',
    status: isGitignored ? 'ok' : 'fail',
    detail: isGitignored
      ? '.ape/.secrets.local.json is protected by .gitignore'
      : '.gitignore is missing or does not ignore .ape/.secrets.local.json',
  });

  const vaultInspection = await new LocalSecretProvider(io.cwd).inspectVaultSecurity();
  checks.push({
    name: 'secret_vault_encryption',
    status: vaultInspection.legacyPlaintextDetected ? 'fail' : 'ok',
    detail: !vaultInspection.exists
      ? 'No local secret vault file present yet (new vaults use encrypted v2 envelope)'
      : vaultInspection.encrypted
        ? `Encrypted v2 vault verified (backend=${vaultInspection.backend ?? 'unknown'})`
        : 'FAIL: Plaintext .ape/.secrets.local.json detected; migrate with explicit operator approval',
  });

  const auditVerification = await new TamperEvidentAuditLogger(io.cwd).verifyChain();
  checks.push({
    name: 'audit_log_chain',
    status: auditVerification.valid ? 'ok' : 'fail',
    detail: auditVerification.valid
      ? `${auditVerification.entriesChecked} hash-chained audit entry/entries verified`
      : (auditVerification.reason ?? 'Audit hash chain verification failed'),
  });

  const verified = checks.every((c) => c.status !== 'fail');
  const payload = {
    verified,
    auditEntriesChecked: auditVerification.entriesChecked,
    vault: vaultInspection,
    gitignore: { gitignored: isGitignored },
    checks,
  };

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.writeOut(`APE Security Verification [${verified ? 'PASS' : 'FAIL'}]:\n`);
    for (const check of checks) {
      const tag = check.status.toUpperCase().padEnd(4, ' ');
      io.writeOut(`  [${tag}] ${check.name}: ${check.detail}\n`);
    }
  }

  return verified ? EXIT_SUCCESS : EXIT_OPERATIONAL_ERROR;
}

async function handleAppList(io: CliIo, jsonOutput: boolean): Promise<number> {
  const workspace = await ensureApeWorkspace(io.cwd);
  const appsDir = join(io.cwd, workspace.config.applicationsDir);

  const configuredApps: ApplicationConfig[] = [];
  try {
    const entries = await readdir(appsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const raw = await safeReadText(join(appsDir, entry.name));
      if (raw !== null) {
        const parsed = ApplicationConfigSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          configuredApps.push(parsed.data);
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const memoryManager = new LocalMemoryManager(io.cwd);
  const appMemory = await memoryManager.search({ category: 'applications' });
  const memoryAppIds = new Set(
    appMemory.map((r) => r.applicationId).filter((id) => id !== '_global'),
  );
  const configuredIds = new Set(configuredApps.map((a) => a.id));

  const combined = [
    ...configuredApps.map((app) => ({
      id: app.id,
      name: app.name,
      environment: app.environment,
      baseUrl: app.baseUrl,
      source: memoryAppIds.has(app.id) ? 'config+memory' : 'config',
    })),
    ...[...memoryAppIds]
      .filter((id) => !configuredIds.has(id))
      .map((id) => ({
        id,
        name: id,
        environment: 'unknown',
        baseUrl: '-',
        source: 'memory',
      })),
  ].sort((a, b) => a.id.localeCompare(b.id));

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ applications: combined }, null, 2)}\n`);
  } else if (combined.length === 0) {
    io.writeOut('No applications configured or recorded in local memory.\n');
  } else {
    io.writeOut(`Applications (${combined.length}):\n`);
    for (const app of combined) {
      io.writeOut(
        `  - ${app.id} (${app.name}) [env=${app.environment}, url=${app.baseUrl}, source=${app.source}]\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}

async function handleMemoryInspect(
  io: CliIo,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  await ensureApeWorkspace(io.cwd);
  const appFilter = getStringFlag(flags, 'app');
  const categoryFlag = getStringFlag(flags, 'category');
  const tagFlag = getStringFlag(flags, 'tag');
  const idFilter = getStringFlag(flags, 'id');

  let category: MemoryCategory | undefined;
  if (categoryFlag !== undefined) {
    const parsedCat = MemoryCategorySchema.safeParse(categoryFlag);
    if (!parsedCat.success) {
      throw new ValidationError(
        `Invalid memory category "${categoryFlag}". Expected one of: ${MemoryCategorySchema.options.join(', ')}`,
      );
    }
    category = parsedCat.data;
  }

  const memoryManager = new LocalMemoryManager(io.cwd);
  const report = await memoryManager.inspect({
    applicationId: appFilter,
    category,
    tags: tagFlag ? [tagFlag] : undefined,
  });

  const filteredRecords = idFilter
    ? report.records.filter((r) => r.id === idFilter)
    : report.records;

  if (jsonOutput) {
    io.writeOut(
      `${JSON.stringify(
        {
          records: filteredRecords,
          corruptedFiles: report.corruptedFiles,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.writeOut(`Memory Records (${filteredRecords.length}):\n`);
    if (filteredRecords.length === 0) {
      io.writeOut('  (no matching memory records)\n');
    } else {
      for (const rec of filteredRecords) {
        const tagsStr = rec.tags.length > 0 ? rec.tags.join(',') : '-';
        io.writeOut(
          `  - [${rec.category}/${rec.applicationId}] ${rec.id} (${rec.format}) — "${rec.title}" [tags: ${tagsStr}]\n`,
        );
      }
    }
    if (report.corruptedFiles.length > 0) {
      io.writeOut(`\nCorrupted Files (${report.corruptedFiles.length}):\n`);
      for (const bad of report.corruptedFiles) {
        io.writeOut(`  ! ${bad.filePath}: ${bad.reason} (Hint: ${bad.recoveryHint})\n`);
      }
    }
  }

  return report.corruptedFiles.length > 0 ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
}

async function handleAgentList(
  io: CliIo,
  capabilityFilter: string | undefined,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const agents = await withCliRuntime(io.cwd, flags, async (runtime) =>
    runtime.registry.listAgents({ capabilityId: capabilityFilter }),
  );

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ agents }, null, 2)}\n`);
  } else if (agents.length === 0) {
    io.writeOut('No matching agents registered.\n');
  } else {
    io.writeOut(`Registered Agents (${agents.length}):\n`);
    for (const entry of agents) {
      const caps = entry.definition.capabilities.map((c) => c.id).join(', ');
      const testBadge = entry.definition.deterministicTestAgent ? ' [deterministic-test]' : '';
      io.writeOut(
        `  - ${entry.definition.id} v${entry.definition.version} (${entry.availability})${testBadge}\n` +
          `      Capabilities: ${caps}\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}

async function handleAgentInspect(
  io: CliIo,
  agentId: string,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const agent = await withCliRuntime(io.cwd, flags, async (runtime) =>
    runtime.registry.getAgent(agentId),
  );
  if (!agent) {
    io.writeErr(`Agent "${agentId}" not found.\n`);
    return EXIT_USAGE_ERROR;
  }

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ agent }, null, 2)}\n`);
  } else {
    io.writeOut(`Agent: ${agent.definition.id}\n`);
    io.writeOut(`  Name:            ${agent.definition.name}\n`);
    io.writeOut(`  Version:         ${agent.definition.version}\n`);
    io.writeOut(`  Availability:    ${agent.availability}\n`);
    io.writeOut(`  Read-Only:       ${String(agent.definition.readOnlyByDefault)}\n`);
    io.writeOut(`  Max Concurrency: ${agent.definition.maxConcurrency}\n`);
    io.writeOut(`  Default Timeout: ${agent.definition.defaultTimeoutMs}ms\n`);
    io.writeOut(`  Deterministic:   ${String(agent.definition.deterministicTestAgent)}\n`);
    io.writeOut(
      `  Capabilities:    ${agent.definition.capabilities.map((c) => c.id).join(', ')}\n`,
    );
  }
  return EXIT_SUCCESS;
}

async function handleAgentCapabilities(
  io: CliIo,
  agentId: string,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const agent = await withCliRuntime(io.cwd, flags, async (runtime) =>
    runtime.registry.getAgent(agentId),
  );
  if (!agent) {
    io.writeErr(`Agent "${agentId}" not found.\n`);
    return EXIT_USAGE_ERROR;
  }

  const capabilities = agent.definition.capabilities;
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ agentId: agent.definition.id, capabilities }, null, 2)}\n`);
  } else {
    io.writeOut(`Capabilities for ${agent.definition.id} (${capabilities.length}):\n`);
    for (const cap of capabilities) {
      io.writeOut(
        `  - ${cap.id} [${cap.category}] (readOnly=${String(cap.readOnly)}, approval=${String(cap.requiresApproval)}, weight=${cap.specializationWeight ?? 5})\n` +
          `      ${cap.description}\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}

async function handleTaskList(
  io: CliIo,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  await ensureApeWorkspace(io.cwd);
  const statusFlag = getStringFlag(flags, 'status');
  const appFilter = getStringFlag(flags, 'app');

  let status: AgentExecutionStatus | undefined;
  if (statusFlag !== undefined) {
    const parsed = AgentExecutionStatusSchema.safeParse(statusFlag);
    if (!parsed.success) {
      throw new ValidationError(
        `Invalid task status "${statusFlag}". Expected one of: ${AgentExecutionStatusSchema.options.join(', ')}`,
      );
    }
    status = parsed.data;
  }

  const taskManager = new TaskStateManager(io.cwd);
  const tasks = await taskManager.listTasks({
    status,
    applicationId: appFilter,
  });

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ tasks }, null, 2)}\n`);
  } else if (tasks.length === 0) {
    io.writeOut('No tasks found.\n');
  } else {
    io.writeOut(`Tasks (${tasks.length}):\n`);
    for (const task of tasks) {
      io.writeOut(
        `  - ${task.id} [${task.status}] capability=${task.requiredCapability} attempts=${task.attempts}/${task.maxAttempts} title="${task.title}"\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}

async function handleTaskInspect(io: CliIo, taskId: string, jsonOutput: boolean): Promise<number> {
  await ensureApeWorkspace(io.cwd);
  const taskManager = new TaskStateManager(io.cwd);
  const task = await taskManager.getTask(taskId);
  if (!task) {
    io.writeErr(`Task "${taskId}" not found.\n`);
    return EXIT_USAGE_ERROR;
  }

  const checkpoints = await taskManager.getCheckpointManager().listCheckpoints(task.id);

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ task, checkpoints }, null, 2)}\n`);
  } else {
    io.writeOut(`Task: ${task.id}\n`);
    io.writeOut(`  Title:        ${task.title}\n`);
    io.writeOut(`  Status:       ${task.status}\n`);
    io.writeOut(`  Capability:   ${task.requiredCapability}\n`);
    io.writeOut(`  Agent:        ${task.assignedAgentId ?? '(unassigned)'}\n`);
    io.writeOut(`  Application:  ${task.applicationId ?? '_global'}\n`);
    io.writeOut(`  Attempts:     ${task.attempts}/${task.maxAttempts}\n`);
    io.writeOut(
      `  Dependencies: ${task.dependencies.length > 0 ? task.dependencies.map((d) => `${d.taskId}(${d.type})`).join(', ') : '(none)'}\n`,
    );
    io.writeOut(`  Created At:   ${task.timestamps.createdAt}\n`);
    io.writeOut(`  Updated At:   ${task.timestamps.updatedAt}\n`);
    if (task.lastError) {
      io.writeOut(`  Last Error:   ${task.lastError}\n`);
    }
    io.writeOut(`  Checkpoints (${checkpoints.length}):\n`);
    for (const chk of checkpoints) {
      io.writeOut(
        `    - ${chk.id} [attempt ${chk.attempt}] ${chk.stepName} (${chk.progressPercent}%) at ${chk.createdAt}\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}

async function handleTaskGraph(
  io: CliIo,
  orchestrationId: string,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const state = await withCliRuntime(io.cwd, flags, async (runtime) =>
    runtime.supervisor.getOrchestrationState(orchestrationId),
  );
  if (!state) {
    io.writeErr(`Orchestration "${orchestrationId}" not found.\n`);
    return EXIT_USAGE_ERROR;
  }

  const ordered = TaskGraph.topologicalSort(state.tasks);
  const evaluation = TaskGraph.evaluate(state.tasks);

  const dependentsMap = new Map<string, string[]>();
  for (const t of ordered) {
    for (const dep of t.dependencies) {
      const list = dependentsMap.get(dep.taskId) ?? [];
      list.push(t.id);
      dependentsMap.set(dep.taskId, list);
    }
  }

  const nodes = ordered.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    requiredCapability: t.requiredCapability,
    assignedAgentId: t.assignedAgentId ?? null,
    delegationDepth: t.delegationDepth,
    priority: t.priority,
    dependsOn: t.dependencies.map((d) => ({ taskId: d.taskId, type: d.type })),
    dependents: dependentsMap.get(t.id) ?? [],
  }));

  const edges = ordered.flatMap((t) =>
    t.dependencies.map((d) => ({
      from: d.taskId,
      to: t.id,
      type: d.type,
    })),
  );

  if (jsonOutput) {
    io.writeOut(
      `${JSON.stringify(
        {
          orchestrationId: state.orchestration.id,
          planId: state.plan.id,
          isSettled: evaluation.isSettled,
          allCompleted: evaluation.allCompleted,
          topologicalOrder: ordered.map((t) => t.id),
          nodes,
          edges,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.writeOut(
      `Task Dependency Graph — Orchestration ${state.orchestration.id} (${nodes.length} node(s), ${edges.length} edge(s)):\n`,
    );
    for (const node of nodes) {
      const depsStr =
        node.dependsOn.length > 0
          ? node.dependsOn.map((d) => `${d.taskId}(${d.type})`).join(', ')
          : '(root)';
      const childrenStr = node.dependents.length > 0 ? node.dependents.join(', ') : '(leaf)';
      io.writeOut(
        `  [${node.status.padEnd(14, ' ')}] ${node.id} (cap=${node.requiredCapability}, depth=${node.delegationDepth})\n` +
          `      dependsOn:  ${depsStr}\n` +
          `      dependents: ${childrenStr}\n`,
      );
    }
  }
  return EXIT_SUCCESS;
}
