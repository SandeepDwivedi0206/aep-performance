import { z } from 'zod';
import {
  SafeIdentifierSchema,
  SlashCommandDefinitionSchema,
  ValidationError,
  type SlashCommandDefinition,
  type SlashCommandMode,
} from '@ape/shared';

export const REGISTRY_VERSION = '1.0.0';

export type CommandFlags = Record<string, string | boolean>;

export interface CommandArgValidationIssue {
  readonly field: string;
  readonly message: string;
}

export type CommandArgValidationResult =
  | {
      readonly valid: true;
      readonly normalizedArgs: string[];
      readonly normalizedFlags: CommandFlags;
    }
  | {
      readonly valid: false;
      readonly issues: readonly CommandArgValidationIssue[];
    };

export type CommandArgValidator = (
  args: readonly string[],
  flags: Readonly<CommandFlags>,
) => CommandArgValidationResult;

export interface RegisteredCommandEntry {
  readonly definition: SlashCommandDefinition;
  readonly validateArgs: CommandArgValidator;
  readonly builtIn: boolean;
}

const ALL_MODES: SlashCommandMode[] = ['interactive', 'non_interactive', 'cursor'];

const PositiveIntStringSchema = z
  .string()
  .regex(/^\d+$/, 'Must be a positive integer')
  .transform((val) => Number.parseInt(val, 10))
  .refine((val) => Number.isFinite(val) && val > 0, 'Must be greater than 0');

const DurationStringSchema = z
  .string()
  .regex(
    /^\d+(?:ms|s|sec|secs|m|min|mins|h|hr|hrs)?$/i,
    'Duration must be a positive number with optional unit (e.g. 30s, 5m, 1h)',
  );

const OutputFormatSchema = z.enum(['text', 'json', 'markdown']);

const ExecutionModeFlagSchema = z.enum(['local', 'local_k6', 'local_jmeter', 'deterministic']);

const LoadEngineFlagSchema = z.enum(['k6', 'jmeter']);

const UrlStringSchema = z.string().url('Must be a valid http(s) URL');

function zodIssuesToValidationIssues(error: z.ZodError): CommandArgValidationIssue[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'args',
    message: issue.message,
  }));
}

function getStringFlag(flags: Readonly<CommandFlags>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function validateCommonAppAndFormatFlags(
  flags: Readonly<CommandFlags>,
): CommandArgValidationIssue[] {
  const issues: CommandArgValidationIssue[] = [];
  const appFlag = getStringFlag(flags, 'app') ?? getStringFlag(flags, 'application');
  if (appFlag !== undefined) {
    const parsed = SafeIdentifierSchema.safeParse(appFlag);
    if (!parsed.success) {
      issues.push({
        field: 'flags.app',
        message: `Invalid application identifier "${appFlag}"`,
      });
    }
  }
  const formatFlag = getStringFlag(flags, 'format');
  if (formatFlag !== undefined) {
    const parsed = OutputFormatSchema.safeParse(formatFlag);
    if (!parsed.success) {
      issues.push({
        field: 'flags.format',
        message: `Invalid output format "${formatFlag}" (expected text, json, or markdown)`,
      });
    }
  }
  return issues;
}

function validateWorkloadExecutionFlags(
  args: readonly string[],
  flags: Readonly<CommandFlags>,
): CommandArgValidationResult {
  const issues = validateCommonAppAndFormatFlags(flags);

  const vusFlag = getStringFlag(flags, 'vus') ?? getStringFlag(flags, 'max-vus');
  if (vusFlag !== undefined) {
    const parsed = PositiveIntStringSchema.safeParse(vusFlag);
    if (!parsed.success) {
      issues.push({
        field: 'flags.vus',
        message: `Invalid VU count "${vusFlag}": must be a positive integer`,
      });
    }
  }

  const stepFlag = getStringFlag(flags, 'step') ?? getStringFlag(flags, 'step-vus');
  if (stepFlag !== undefined) {
    const parsed = PositiveIntStringSchema.safeParse(stepFlag);
    if (!parsed.success) {
      issues.push({
        field: 'flags.step',
        message: `Invalid step increment "${stepFlag}": must be a positive integer`,
      });
    }
  }

  const durationFlag = getStringFlag(flags, 'duration');
  if (durationFlag !== undefined) {
    const parsed = DurationStringSchema.safeParse(durationFlag);
    if (!parsed.success) {
      issues.push(...zodIssuesToValidationIssues(parsed.error));
    }
  }

  const approvedByFlag = getStringFlag(flags, 'approved-by');
  if (flags['approve'] === true && (!approvedByFlag || approvedByFlag.trim().length === 0)) {
    issues.push({
      field: 'flags.approved-by',
      message: '--approve requires --approved-by <operator> for auditability',
    });
  }

  const execModeFlag = getStringFlag(flags, 'execution-mode');
  if (execModeFlag !== undefined && !ExecutionModeFlagSchema.safeParse(execModeFlag).success) {
    issues.push({
      field: 'flags.execution-mode',
      message: `Invalid execution mode "${execModeFlag}" (expected local, local_k6, local_jmeter, or deterministic)`,
    });
  }

  const engineFlag = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
  if (
    engineFlag !== undefined &&
    !LoadEngineFlagSchema.safeParse(engineFlag.toLowerCase()).success
  ) {
    issues.push({
      field: 'flags.engine',
      message: `Invalid load engine "${engineFlag}" (expected k6 or jmeter)`,
    });
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }
  return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
}

const HelpArgsSchema = z.object({
  args: z.array(z.string().min(1)).max(1, 'At most one command name may be provided to /help'),
});

const AppSubcommandSchema = z.enum(['add', 'list', 'select', 'inspect']);
const CredentialsSubcommandSchema = z.enum(['configure', 'check', 'rotate', 'delete', 'list']);

function validateAssetCommandFlags(
  args: readonly string[],
  flags: Readonly<CommandFlags>,
): CommandArgValidationResult {
  const issues = validateCommonAppAndFormatFlags(flags);
  const engine = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
  if (engine !== undefined && !LoadEngineFlagSchema.safeParse(engine.toLowerCase()).success) {
    issues.push({
      field: 'flags.engine',
      message: `Invalid engine "${engine}" (expected jmeter or k6)`,
    });
  }
  const approvedByFlag = getStringFlag(flags, 'approved-by');
  if (flags['approve'] === true && (!approvedByFlag || approvedByFlag.trim().length === 0)) {
    issues.push({
      field: 'flags.approved-by',
      message: '--approve requires --approved-by <operator> for auditability',
    });
  }
  for (const intKey of ['vus', 'iterations', 'ramp-up'] as const) {
    const val = getStringFlag(flags, intKey);
    if (val !== undefined && !PositiveIntStringSchema.safeParse(val).success) {
      issues.push({
        field: `flags.${intKey}`,
        message: `--${intKey} must be a positive integer`,
      });
    }
  }
  const durationFlag = getStringFlag(flags, 'duration');
  if (durationFlag !== undefined) {
    const parsed = DurationStringSchema.safeParse(durationFlag);
    if (!parsed.success) {
      issues.push(...zodIssuesToValidationIssues(parsed.error));
    }
  }
  const urlFlag = getStringFlag(flags, 'url');
  if (urlFlag !== undefined && !UrlStringSchema.safeParse(urlFlag).success) {
    issues.push({
      field: 'flags.url',
      message: `Invalid target URL "${urlFlag}"`,
    });
  }
  if (issues.length > 0) return { valid: false, issues };
  return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
}

interface BuiltInCommandSpec {
  readonly definition: SlashCommandDefinition;
  readonly validateArgs: CommandArgValidator;
}

function createBuiltInCommandSpecs(): BuiltInCommandSpec[] {
  const specs: BuiltInCommandSpec[] = [
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/help',
        aliases: ['h', '?'],
        description: 'Display available APE slash commands, usage syntax, and capability mappings.',
        usage: '/help [command]',
        argumentSchemaDescription: 'Optional single command name or alias (e.g. /help explore).',
        requiredContext: ['none'],
        capabilityMapping: [],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput: 'Structured command reference table or detailed command help.',
        timeoutMs: 10000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const parsed = HelpArgsSchema.safeParse({ args: [...args] });
        const issues = [
          ...validateCommonAppAndFormatFlags(flags),
          ...(parsed.success ? [] : zodIssuesToValidationIssues(parsed.error)),
        ];
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/app',
        aliases: ['application'],
        description:
          'Register, list, select, or inspect target applications in the local APE registry.',
        usage: '/app <add|list|select|inspect> [id] [--url <baseUrl>] [--env <environment>]',
        argumentSchemaDescription:
          'Subcommand: add (requires id and --url), list, select <id>, inspect <id>.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: ['allowedDomains'],
        approvalRequirements: 'none',
        expectedOutput:
          'Application registry listing, active selection confirmation, or config view.',
        timeoutMs: 15000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const subcommand = args[0];
        const subParsed = AppSubcommandSchema.safeParse(subcommand);
        if (!subParsed.success) {
          issues.push({
            field: 'args.0',
            message: 'Subcommand is required and must be one of: add, list, select, inspect',
          });
          return { valid: false, issues };
        }
        const sub = subParsed.data;
        if (sub === 'add') {
          const id = args[1] ?? getStringFlag(flags, 'id') ?? getStringFlag(flags, 'app');
          const url = getStringFlag(flags, 'url') ?? args[2];
          if (!id || !SafeIdentifierSchema.safeParse(id).success) {
            issues.push({
              field: 'args.1',
              message: '/app add requires a valid application identifier (args[1] or --id)',
            });
          }
          if (!url || !UrlStringSchema.safeParse(url).success) {
            issues.push({
              field: 'flags.url',
              message: '/app add requires a valid target URL (--url <https://...>)',
            });
          }
        } else if (sub === 'select' || sub === 'inspect') {
          const id = args[1] ?? getStringFlag(flags, 'id') ?? getStringFlag(flags, 'app');
          if (!id || !SafeIdentifierSchema.safeParse(id).success) {
            issues.push({
              field: 'args.1',
              message: `/app ${sub} requires a valid application identifier`,
            });
          }
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/credentials',
        aliases: ['creds', 'cred'],
        description:
          'Manage secure credential profiles via LocalSecretProvider without storing raw secrets in memory.',
        usage: '/credentials <configure|check|rotate|delete|list> [profileName] [--key <ref>]',
        argumentSchemaDescription:
          'Subcommand: configure <profile>, check <profile>, rotate <profile>, delete <profile>, list.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: ['secretRedaction', 'localSecretVault'],
        approvalRequirements: 'none',
        expectedOutput:
          'Credential profile metadata and masked availability report (never raw values).',
        timeoutMs: 15000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const subcommand = args[0];
        const subParsed = CredentialsSubcommandSchema.safeParse(subcommand);
        if (!subParsed.success) {
          issues.push({
            field: 'args.0',
            message:
              'Subcommand is required and must be one of: configure, check, rotate, delete, list',
          });
          return { valid: false, issues };
        }
        if (subParsed.data !== 'list') {
          const profile = args[1] ?? getStringFlag(flags, 'profile');
          if (!profile || !SafeIdentifierSchema.safeParse(profile).success) {
            issues.push({
              field: 'args.1',
              message: `/credentials ${subParsed.data} requires a valid profile name`,
            });
          }
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/explore',
        aliases: ['discover', 'ape-explore'],
        description:
          'Run autonomous read-only browser and HTTP exploration to map routes, assets, and API surfaces.',
        usage: '/explore [url] [--app <id>] [--max-pages <n>] [--max-depth <n>]',
        argumentSchemaDescription:
          'Optional target URL (must satisfy allowedDomains) and bounded crawl flags.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['application-discovery', 'browser-exploration', 'application-topology'],
        policyRequirements: ['allowedDomains', 'readOnlyDefault', 'executionTimeouts'],
        approvalRequirements: 'none',
        expectedOutput:
          'Exploration coverage summary, discovered pages, and observed API endpoints.',
        timeoutMs: 120000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const candidateUrl = args[0] ?? getStringFlag(flags, 'url');
        if (candidateUrl !== undefined) {
          const parsed = UrlStringSchema.safeParse(candidateUrl);
          if (!parsed.success) {
            issues.push({
              field: 'url',
              message: `Invalid target URL "${candidateUrl}"`,
            });
          }
        }
        for (const key of ['max-pages', 'max-depth'] as const) {
          const val = getStringFlag(flags, key);
          if (val !== undefined && !PositiveIntStringSchema.safeParse(val).success) {
            issues.push({
              field: `flags.${key}`,
              message: `--${key} must be a positive integer`,
            });
          }
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/auth-agent',
        aliases: ['auth'],
        description:
          'Analyze authentication flows, token lifecycles, refresh dependencies, and API auth correlation.',
        usage: '/auth-agent [--app <id>] [--profile <credentialProfile>]',
        argumentSchemaDescription:
          'Optional application and credential profile flags for authenticated inspection.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['auth-discovery'],
        policyRequirements: ['allowedDomains', 'readOnlyDefault', 'secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Authentication intelligence report with redacted token lifecycle map.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const profile = getStringFlag(flags, 'profile');
        if (profile !== undefined && !SafeIdentifierSchema.safeParse(profile).success) {
          issues.push({
            field: 'flags.profile',
            message: `Invalid credential profile identifier "${profile}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/api-agent',
        aliases: ['api'],
        description:
          'Build a deduplicated API inventory and run safe risk-classified 8-category verification.',
        usage: '/api-agent [--app <id>] [--verify] [--read-only] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Optional verification flags; mutating endpoints require explicit operator approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['api-intelligence'],
        policyRequirements: ['allowedDomains', 'readOnlyDefault', 'approvalRequiredActions'],
        approvalRequirements: 'conditional',
        expectedOutput: 'Deduplicated API inventory and ApiVerificationReport across 8 categories.',
        timeoutMs: 120000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const approvedBy = getStringFlag(flags, 'approved-by');
        if (flags['approve'] === true && (!approvedBy || approvedBy.trim().length === 0)) {
          issues.push({
            field: 'flags.approved-by',
            message: '--approve requires --approved-by <operator>',
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/journey-agent',
        aliases: ['journey', 'ape-journey'],
        description:
          'Discover critical business user journeys and synthesize structured Journey IR models.',
        usage: '/journey-agent [focus] [--app <id>]',
        argumentSchemaDescription: 'Optional journey focus description and application selector.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['journey-intelligence'],
        policyRequirements: ['readOnlyDefault'],
        approvalRequirements: 'none',
        expectedOutput: 'Structured Journey IR definitions with step dependencies and think times.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/correlation-agent',
        aliases: ['correlation', 'correlate', 'ape-correlate'],
        description:
          'Plan dynamic token, session, CSRF, and entity ID correlations plus parameterization rules.',
        usage: '/correlation-agent [--app <id>] [--journey <journeyId>]',
        argumentSchemaDescription: 'Optional journey identifier and application selector.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['correlation-analysis', 'parameterization', 'test-data-intelligence'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Correlation plan with extractor/injector bindings and test-data schemas.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const journey = getStringFlag(flags, 'journey');
        if (journey !== undefined && !SafeIdentifierSchema.safeParse(journey).success) {
          issues.push({
            field: 'flags.journey',
            message: `Invalid journey identifier "${journey}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/workload-agent',
        aliases: ['workload'],
        description:
          'Model Load, Stress, Spike, and Endurance workloads with SLA thresholds and safety bounds.',
        usage:
          '/workload-agent [--app <id>] [--type <load|stress|spike|endurance>] [--vus <n>] [--duration <dur>]',
        argumentSchemaDescription:
          'Optional test type, target VUs, and duration within WorkloadSafetyBounds.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['workload-modelling'],
        policyRequirements: ['workloadSafetyBounds'],
        approvalRequirements: 'none',
        expectedOutput: 'Validated workload model with stage profiles, SLAs, and safety caps.',
        timeoutMs: 60000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const base = validateWorkloadExecutionFlags(args, flags);
        if (!base.valid) {
          return base;
        }
        const testType = getStringFlag(flags, 'type');
        if (
          testType !== undefined &&
          !['load', 'stress', 'spike', 'endurance'].includes(testType.toLowerCase())
        ) {
          return {
            valid: false,
            issues: [
              {
                field: 'flags.type',
                message: `Invalid workload type "${testType}" (expected load, stress, spike, or endurance)`,
              },
            ],
          };
        }
        return base;
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/load-agent',
        aliases: ['load', 'ape-load'],
        description:
          'Generate, validate, and execute an approved load test script against the target application.',
        usage:
          '/load-agent [--app <id>] [--vus <n>] [--duration <dur>] [--tool <k6|jmeter>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Optional VU/duration/tool flags; execution requires explicit approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['script-generation', 'script-validation', 'load-execution'],
        policyRequirements: [
          'allowedDomains',
          'approvalRequiredActions',
          'workloadSafetyBounds',
          'executionTimeouts',
        ],
        approvalRequirements: 'conditional',
        expectedOutput: 'Generated/validated load script and normalized execution metrics summary.',
        timeoutMs: 300000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateWorkloadExecutionFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/stress-agent',
        aliases: ['stress'],
        description:
          'Execute an approved stepped stress test within explicit maximum escalation bounds.',
        usage:
          '/stress-agent [--app <id>] [--max-vus <n>] [--step <n>] [--duration <dur>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Escalation bounds (--max-vus, --step, --duration); always requires explicit approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['workload-modelling', 'script-generation', 'load-execution'],
        policyRequirements: [
          'allowedDomains',
          'approvalRequiredActions',
          'workloadSafetyBounds',
          'executionTimeouts',
        ],
        approvalRequirements: 'always',
        expectedOutput:
          'Stepped stress test results, saturation curve, and breaking-point evidence.',
        timeoutMs: 600000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateWorkloadExecutionFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/spike-agent',
        aliases: ['spike'],
        description:
          'Execute a controlled traffic spike test to evaluate burst resilience and recovery.',
        usage:
          '/spike-agent [--app <id>] [--vus <n>] [--duration <dur>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Spike VU burst and duration parameters; always requires explicit approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['workload-modelling', 'script-generation', 'load-execution'],
        policyRequirements: [
          'allowedDomains',
          'approvalRequiredActions',
          'workloadSafetyBounds',
          'executionTimeouts',
        ],
        approvalRequirements: 'always',
        expectedOutput: 'Spike test metrics, latency burst profile, and recovery time evidence.',
        timeoutMs: 300000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateWorkloadExecutionFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/endurance-agent',
        aliases: ['endurance', 'soak'],
        description:
          'Execute a sustained endurance/soak test to detect memory leaks and resource drift.',
        usage:
          '/endurance-agent [--app <id>] [--vus <n>] [--duration <dur>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Sustained VU level and soak duration; always requires explicit approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['workload-modelling', 'script-generation', 'load-execution'],
        policyRequirements: [
          'allowedDomains',
          'approvalRequiredActions',
          'workloadSafetyBounds',
          'executionTimeouts',
        ],
        approvalRequirements: 'always',
        expectedOutput:
          'Endurance trend analysis, drift indicators, and resource stability summary.',
        timeoutMs: 900000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateWorkloadExecutionFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/performance-agent',
        aliases: ['perf', 'analyze', 'ape-analyze'],
        description:
          'Analyze performance metrics, check SLA compliance, compare baselines, and detect bottlenecks.',
        usage: '/performance-agent [--app <id>] [--run <runId>] [--baseline <baselineId>]',
        argumentSchemaDescription: 'Optional execution run and baseline identifiers.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: [
          'performance-analysis',
          'bottleneck-analysis',
          'capacity-engineering',
          'regression-intelligence',
        ],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput: 'SLA compliance report, bottleneck ranking, and regression deltas.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        for (const key of ['run', 'baseline'] as const) {
          const val = getStringFlag(flags, key);
          if (val !== undefined && !SafeIdentifierSchema.safeParse(val).success) {
            issues.push({
              field: `flags.${key}`,
              message: `Invalid ${key} identifier "${val}"`,
            });
          }
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/rca-agent',
        aliases: ['rca'],
        description:
          'Perform epistemic root-cause analysis separating measured facts, inferences, and hypotheses.',
        usage: '/rca-agent [--app <id>] [--run <runId>]',
        argumentSchemaDescription: 'Optional application and execution run identifier.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['root-cause-analysis'],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput:
          'Epistemic RCA findings with facts, inferences, hypotheses, and falsification.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const run = getStringFlag(flags, 'run');
        if (run !== undefined && !SafeIdentifierSchema.safeParse(run).success) {
          issues.push({
            field: 'flags.run',
            message: `Invalid run identifier "${run}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/report',
        aliases: ['reports', 'ape-report'],
        description:
          'Generate a consolidated evidence-backed performance engineering report (JSON and Markdown).',
        usage: '/report [--app <id>] [--orchestration <id>] [--format <text|json|markdown>]',
        argumentSchemaDescription: 'Optional application, orchestration, and output format flags.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['performance-analysis', 'root-cause-analysis'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'ConsolidatedPerformanceReport persisted under .ape/memory/ and rendered.',
        timeoutMs: 90000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const orch = getStringFlag(flags, 'orchestration');
        if (orch !== undefined && !SafeIdentifierSchema.safeParse(orch).success) {
          issues.push({
            field: 'flags.orchestration',
            message: `Invalid orchestration identifier "${orch}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/status',
        aliases: ['st'],
        description:
          'Inspect active runtime session, selected application context, and orchestration task graph.',
        usage: '/status [--orchestration <id>] [--format <text|json>]',
        argumentSchemaDescription: 'Optional orchestration ID and output format.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput: 'Current session context, active orchestration state, and task counts.',
        timeoutMs: 15000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const orch = getStringFlag(flags, 'orchestration');
        if (orch !== undefined && !SafeIdentifierSchema.safeParse(orch).success) {
          issues.push({
            field: 'flags.orchestration',
            message: `Invalid orchestration identifier "${orch}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/cancel',
        aliases: ['stop', 'abort'],
        description:
          'Gracefully cancel an active orchestration while preserving durable checkpoints.',
        usage: '/cancel [orchestrationId] [--reason <text>]',
        argumentSchemaDescription: 'Optional orchestration identifier and cancellation reason.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: [],
        approvalRequirements: 'none',
        expectedOutput: 'Cancellation confirmation with preserved checkpoint references.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const orch = args[0] ?? getStringFlag(flags, 'orchestration');
        if (orch !== undefined && !SafeIdentifierSchema.safeParse(orch).success) {
          issues.push({
            field: 'args.0',
            message: `Invalid orchestration identifier "${orch}"`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/resume',
        aliases: ['continue'],
        description:
          'Resume a paused or interrupted orchestration with optional operator approval or denial.',
        usage:
          '/resume [orchestrationId] [--orchestration-id <id>] [--approve|--approve-all] [--approved-by <op>] [--deny --reason <text>]',
        argumentSchemaDescription:
          'Optional orchestration ID (defaults to active session orchestration) plus approval or denial flags.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: ['approvalRequiredActions'],
        approvalRequirements: 'conditional',
        expectedOutput:
          'Resumed orchestration execution result with preserved task graph, approval ledger, and execution context.',
        timeoutMs: 900000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const orch =
          args[0] ??
          getStringFlag(flags, 'orchestration-id') ??
          getStringFlag(flags, 'orchestration');
        if (orch !== undefined && !SafeIdentifierSchema.safeParse(orch).success) {
          issues.push({
            field: 'orchestrationId',
            message: `Invalid orchestration identifier "${orch}"`,
          });
        }
        const approvedBy =
          getStringFlag(flags, 'approved-by') ?? getStringFlag(flags, 'approve-by');
        if (
          (flags['approve'] === true || flags['approve-all'] === true) &&
          (!approvedBy || approvedBy.trim().length === 0)
        ) {
          issues.push({
            field: 'flags.approved-by',
            message: '--approve / --approve-all requires --approved-by <operator> for auditability',
          });
        }
        if (
          flags['deny'] === true &&
          (flags['approve'] === true || flags['approve-all'] === true)
        ) {
          issues.push({
            field: 'flags.deny',
            message: 'Cannot specify both --deny and --approve/--approve-all on /resume',
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape',
        aliases: ['auto', 'orchestrate'],
        description:
          'Autonomous end-to-end performance engineering via Master Orchestrator dynamic multi-agent delegation.',
        usage:
          '/ape <objective> [--app <id>] [--engine <k6|jmeter>] [--execution-mode <local|local_k6|local_jmeter|deterministic>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'High-level performance engineering objective; dynamically delegates across specialist agents.',
        requiredContext: ['workspace'],
        capabilityMapping: [
          'application-discovery',
          'browser-exploration',
          'auth-discovery',
          'api-intelligence',
          'journey-intelligence',
          'correlation-analysis',
          'workload-modelling',
          'script-generation',
          'load-execution',
          'performance-analysis',
          'root-cause-analysis',
        ],
        policyRequirements: [
          'allowedDomains',
          'readOnlyDefault',
          'approvalRequiredActions',
          'delegationLimits',
          'executionTimeouts',
        ],
        approvalRequirements: 'conditional',
        expectedOutput:
          'Dynamic execution plan, multi-agent orchestration trace, and consolidated report.',
        timeoutMs: 900000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const approvedBy = getStringFlag(flags, 'approved-by');
        if (flags['approve'] === true && (!approvedBy || approvedBy.trim().length === 0)) {
          issues.push({
            field: 'flags.approved-by',
            message: '--approve requires --approved-by <operator>',
          });
        }
        const execModeFlag = getStringFlag(flags, 'execution-mode');
        if (
          execModeFlag !== undefined &&
          !ExecutionModeFlagSchema.safeParse(execModeFlag).success
        ) {
          issues.push({
            field: 'flags.execution-mode',
            message: `Invalid execution mode "${execModeFlag}" (expected local, local_k6, local_jmeter, or deterministic)`,
          });
        }
        const engineFlag = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
        if (
          engineFlag !== undefined &&
          !LoadEngineFlagSchema.safeParse(engineFlag.toLowerCase()).success
        ) {
          issues.push({
            field: 'flags.engine',
            message: `Invalid load engine "${engineFlag}" (expected k6 or jmeter)`,
          });
        }
        if (issues.length > 0) {
          return { valid: false, issues };
        }
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-record',
        aliases: ['record'],
        description:
          'Record an authorized browser workflow via ego(lite)/Playwright with secret redaction, bounded bodies, and SHA-256 capture manifests.',
        usage:
          '/ape-record [url] [--app <id>] [--workflow <name>] [--engine <ego-lite|playwright|controlled-http-recorder>] [--allow-mutations --approved-by <op>]',
        argumentSchemaDescription:
          'Authorized application URL/ID, workflow name, capture engine, and optional state-change approval.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: [
          'intelligent-recording',
          'browser-exploration',
          'journey-intelligence',
          'correlation-analysis',
          'test-data-intelligence',
          'journey-validation',
          'intelligent-compilation',
          'one-user-replay',
        ],
        policyRequirements: ['allowedDomains', 'readOnlyDefault', 'secretRedaction'],
        approvalRequirements: 'conditional',
        expectedOutput:
          'Sanitized recording artifacts under artifacts/recordings/<app>/<rec>/ and optional end-to-end replay-validated script.',
        timeoutMs: 180000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const engine = getStringFlag(flags, 'engine');
        if (
          engine !== undefined &&
          !['ego-lite', 'playwright', 'controlled-http-recorder'].includes(engine.toLowerCase())
        ) {
          issues.push({
            field: 'flags.engine',
            message: `Invalid recording engine "${engine}" (expected ego-lite, playwright, or controlled-http-recorder)`,
          });
        }
        if (issues.length > 0) return { valid: false, issues };
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-data',
        aliases: ['data', 'test-data'],
        description:
          'Build and validate collision-safe Test-Data Plans, per-VU CSV datasets, and secret-free vault credential references.',
        usage: '/ape-data [--app <id>] [--journey <journeyId>] [--vus <n>]',
        argumentSchemaDescription: 'Application ID, journey ID, and target virtual user count.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['test-data-intelligence'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'TestDataPlan JSON and validated secret-free CSV dataset artifacts.',
        timeoutMs: 60000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const vus = getStringFlag(flags, 'vus');
        if (vus !== undefined && !PositiveIntStringSchema.safeParse(vus).success) {
          issues.push({ field: 'flags.vus', message: '--vus must be a positive integer' });
        }
        if (issues.length > 0) return { valid: false, issues };
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-compile',
        aliases: ['compile'],
        description:
          'Deterministically compile validated Canonical Journey IR into Apache JMeter JMX and/or k6 JavaScript scripts.',
        usage:
          '/ape-compile [--app <id>] [--journey <journeyId>] [--engine <jmeter|k6>] [--vus <n>] [--loops <n>]',
        argumentSchemaDescription:
          'Validated Journey IR selector, target load engine (jmeter or k6), and workload schedule.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['journey-validation', 'intelligent-compilation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Deterministic compiled JMeter JMX or k6 script with SHA-256 manifest.',
        timeoutMs: 60000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        const engine = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
        if (engine !== undefined && !LoadEngineFlagSchema.safeParse(engine.toLowerCase()).success) {
          issues.push({
            field: 'flags.engine',
            message: `Invalid compiler engine "${engine}" (expected jmeter or k6)`,
          });
        }
        if (issues.length > 0) return { valid: false, issues };
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-replay',
        aliases: ['replay'],
        description:
          'Execute deterministic one-user (1 VU, 1 iteration) Apache JMeter replay validation before load approval.',
        usage: '/ape-replay [--app <id>] [--journey <journeyId>] [--script <path>]',
        argumentSchemaDescription: 'Application ID, Journey IR ID, and compiled JMeter JMX path.',
        requiredContext: ['workspace', 'application'],
        capabilityMapping: ['one-user-replay'],
        policyRequirements: ['allowedDomains', 'secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'One-user replay report (JSON + Markdown) gating load execution.',
        timeoutMs: 120000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        if (issues.length > 0) return { valid: false, issues };
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset',
        aliases: ['asset'],
        description:
          'Manage, import, validate, compare, and execute reusable versioned performance test assets (list|show|validate|versions|compare|import|approve-import|register|run|runs|report|cancel|resume|activate|deprecate|rollback).',
        usage:
          '/ape-asset <list|show|validate|versions|compare|import|approve-import|register|run|runs|report|cancel|resume|activate|deprecate|rollback> [assetId|runId|filePath] [--version <ver>] [--engine <jmeter|k6>] [--profile <name>] [--environment <env>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Sub-action and target assetId/runId/filePath with optional version, engine, workload profile, environment, and approval flags.',
        requiredContext: ['workspace'],
        capabilityMapping: [
          'performance-asset-execution',
          'performance-asset-validation',
          'performance-asset-import',
          'performance-asset-register',
          'performance-asset-cancel',
          'performance-asset-resume',
        ],
        policyRequirements: ['allowedDomains', 'secretRedaction', 'approvalGate'],
        approvalRequirements: 'conditional',
        expectedOutput:
          'Asset registry metadata, inspection/integrity report, immutable execution run, or consolidated report.',
        timeoutMs: 180000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-list',
        aliases: ['asset-list'],
        description:
          'List saved reusable performance test assets with optional application, engine, status, or tag filters.',
        usage:
          '/ape-asset-list [--app <id>] [--engine <jmeter|k6>] [--status <state>] [--tag <tag>]',
        argumentSchemaDescription: 'Optional application, engine, status, and tag filter flags.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Filtered list of registered reusable performance test assets.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-show',
        aliases: ['asset-show'],
        description:
          'Inspect manifest, workload profiles, provenance, and scripts for a saved performance test asset.',
        usage: '/ape-asset-show <assetId> [--version <ver>]',
        argumentSchemaDescription: 'Target assetId and optional semver version.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Detailed manifest, workload profiles, and registry entry for the asset.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-validate',
        aliases: ['asset-validate'],
        description:
          'Verify SHA-256 manifest/script/dependency integrity, secret hygiene, and security inspection status for a performance asset.',
        usage: '/ape-asset-validate <assetId> [--version <ver>]',
        argumentSchemaDescription: 'Target assetId and optional semver version.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput:
          'AssetIntegrityReport with checksum, security, and replay freshness checks.',
        timeoutMs: 60000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-versions',
        aliases: ['asset-versions'],
        description: 'List all immutable semver versions registered for a performance test asset.',
        usage: '/ape-asset-versions <assetId>',
        argumentSchemaDescription: 'Target assetId.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Ordered list of semver versions for the specified performance asset.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-import',
        aliases: ['asset-import'],
        description:
          'Statically inspect and import an external JMeter (.jmx) or k6 (.k6.js/.js) script into quarantined IMPORTED status (never auto-executes).',
        usage:
          '/ape-asset-import <filePath> --app <id> [--engine <jmeter|k6>] [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <baseUrl>]',
        argumentSchemaDescription:
          'Path to local JMX/k6 script file, target application ID, and optional asset metadata flags.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-import'],
        policyRequirements: ['allowedDomains', 'secretRedaction', 'approvalGate'],
        approvalRequirements: 'always',
        expectedOutput:
          'Quarantined IMPORTED asset manifest and static ScriptInspectionReport awaiting explicit import approval.',
        timeoutMs: 60000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-run',
        aliases: ['asset-run'],
        description:
          'Execute a saved versioned performance test asset directly via JMeter or k6 without browser, recording, or AI provider dependencies.',
        usage:
          '/ape-asset-run <assetId> [--version <ver>] [--engine <jmeter|k6>] [--profile <name>] [--environment <env>] [--url <baseUrl>] [--vus <n>] [--duration <dur>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <op>]',
        argumentSchemaDescription:
          'Target assetId with optional engine, workload profile, environment, override, and approval flags.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-execution'],
        policyRequirements: ['allowedDomains', 'secretRedaction', 'approvalGate'],
        approvalRequirements: 'conditional',
        expectedOutput:
          'Immutable AssetRunRecord with metrics summary, baseline comparison, and consolidated report, or awaiting_approval checkpoint.',
        timeoutMs: 300000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-runs',
        aliases: ['asset-runs'],
        description:
          'List immutable performance asset execution runs across the workspace or for a specific asset.',
        usage: '/ape-asset-runs [assetId]',
        argumentSchemaDescription: 'Optional assetId filter.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Chronological list of AssetRunRecord summaries.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-asset-report',
        aliases: ['asset-report'],
        description:
          'Inspect the consolidated JSON and Markdown performance report for a completed asset execution run.',
        usage: '/ape-asset-report <runId>',
        argumentSchemaDescription: 'Target execution runId.',
        requiredContext: ['workspace'],
        capabilityMapping: ['performance-asset-validation'],
        policyRequirements: ['secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput: 'Consolidated performance report (JSON + Markdown) and run provenance.',
        timeoutMs: 30000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: validateAssetCommandFlags,
    },
    {
      definition: SlashCommandDefinitionSchema.parse({
        version: REGISTRY_VERSION,
        name: '/ape-github',
        aliases: ['github'],
        description:
          'Informational read-only local git and GitHub repository workflow status summary (NEVER performs commits, pushes, merges, or PR creation).',
        usage: '/ape-github [--format <text|json|markdown>]',
        argumentSchemaDescription: 'Optional output format flag; strictly read-only.',
        requiredContext: ['workspace'],
        capabilityMapping: [],
        policyRequirements: ['readOnlyDefault', 'secretRedaction'],
        approvalRequirements: 'none',
        expectedOutput:
          'Read-only local git branch/status summary and P14 no-write GitHub policy guidance.',
        timeoutMs: 15000,
        supportedModes: ALL_MODES,
      }),
      validateArgs: (args, flags) => {
        const issues = validateCommonAppAndFormatFlags(flags);
        if (issues.length > 0) return { valid: false, issues };
        return { valid: true, normalizedArgs: [...args], normalizedFlags: { ...flags } };
      },
    },
  ];

  return specs;
}

const DEFAULT_VALIDATOR: CommandArgValidator = (args, flags) => ({
  valid: true,
  normalizedArgs: [...args],
  normalizedFlags: { ...flags },
});

/**
 * Versioned registry of APE slash commands, aliases, capability mappings, and argument validators.
 */
export class AgentCommandRegistry {
  private readonly version: string;
  private readonly entries = new Map<string, RegisteredCommandEntry>();
  private readonly aliasIndex = new Map<string, string>();

  public constructor(version: string = REGISTRY_VERSION) {
    this.version = version;
    for (const spec of createBuiltInCommandSpecs()) {
      this.addEntry(spec.definition, spec.validateArgs, true);
    }
  }

  public getVersion(): string {
    return this.version;
  }

  public list(): SlashCommandDefinition[] {
    return [...this.entries.values()].map((entry) => ({
      ...entry.definition,
      aliases: [...entry.definition.aliases],
      requiredContext: [...entry.definition.requiredContext],
      capabilityMapping: [...entry.definition.capabilityMapping],
      policyRequirements: [...entry.definition.policyRequirements],
      supportedModes: [...entry.definition.supportedModes],
    }));
  }

  public get(nameOrAlias: string): SlashCommandDefinition | undefined {
    const entry = this.resolveEntry(nameOrAlias);
    return entry ? { ...entry.definition } : undefined;
  }

  public has(nameOrAlias: string): boolean {
    return this.resolveEntry(nameOrAlias) !== undefined;
  }

  public validate(
    nameOrAlias: string,
    args: readonly string[],
    flags: Readonly<CommandFlags>,
  ): CommandArgValidationResult {
    const entry = this.resolveEntry(nameOrAlias);
    if (!entry) {
      return {
        valid: false,
        issues: [{ field: 'command', message: `Unknown command "${nameOrAlias}"` }],
      };
    }
    return entry.validateArgs(args, flags);
  }

  public validateCommandArgs(
    nameOrAlias: string,
    args: readonly string[],
    flags: Readonly<CommandFlags>,
  ): CommandArgValidationResult {
    return this.validate(nameOrAlias, args, flags);
  }

  public search(query: string): SlashCommandDefinition[] {
    const normalized = query.trim().toLowerCase();
    if (normalized.length === 0) {
      return this.list();
    }
    const stripped = normalized.startsWith('/') ? normalized.slice(1) : normalized;
    const matches: SlashCommandDefinition[] = [];
    for (const entry of this.entries.values()) {
      const def = entry.definition;
      const haystack = [def.name, ...def.aliases, def.description, ...def.capabilityMapping]
        .join(' ')
        .toLowerCase();
      if (haystack.includes(normalized) || haystack.includes(stripped)) {
        matches.push({ ...def });
      }
    }
    return matches;
  }

  /**
   * Registers an extension command without mutating any built-in command definition.
   */
  public register(
    definition: SlashCommandDefinition,
    validator: CommandArgValidator = DEFAULT_VALIDATOR,
  ): void {
    const parsed = SlashCommandDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      throw new ValidationError(`Invalid slash command definition: ${parsed.error.message}`, {
        issues: parsed.error.issues,
      });
    }
    const existing = this.entries.get(parsed.data.name);
    if (existing?.builtIn) {
      throw new ValidationError(`Cannot overwrite built-in slash command "${parsed.data.name}"`, {
        command: parsed.data.name,
      });
    }
    for (const alias of parsed.data.aliases) {
      const key = this.normalizeKey(alias);
      const owner = this.aliasIndex.get(key);
      if (owner && owner !== parsed.data.name) {
        const ownerEntry = this.entries.get(owner);
        if (ownerEntry?.builtIn) {
          throw new ValidationError(`Alias "${alias}" conflicts with built-in command "${owner}"`, {
            alias,
            owner,
          });
        }
      }
    }
    this.addEntry(parsed.data, validator, false);
  }

  private resolveEntry(nameOrAlias: string): RegisteredCommandEntry | undefined {
    const key = this.normalizeKey(nameOrAlias);
    if (key.length === 0) {
      return undefined;
    }
    const direct = this.entries.get(key);
    if (direct) {
      return direct;
    }
    const canonical = this.aliasIndex.get(key);
    return canonical ? this.entries.get(canonical) : undefined;
  }

  private normalizeKey(raw: string): string {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length === 0) {
      return '';
    }
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }

  private addEntry(
    definition: SlashCommandDefinition,
    validateArgs: CommandArgValidator,
    builtIn: boolean,
  ): void {
    this.entries.set(definition.name, {
      definition,
      validateArgs,
      builtIn,
    });
    this.aliasIndex.set(definition.name, definition.name);
    for (const alias of definition.aliases) {
      const normalized = this.normalizeKey(alias);
      if (normalized.length > 0) {
        this.aliasIndex.set(normalized, definition.name);
      }
    }
  }
}
