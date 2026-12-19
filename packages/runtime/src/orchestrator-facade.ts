import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentRegistry } from '@ape/agents';
import {
  PerformanceAssetImporter,
  TamperEvidentAuditLogger,
  detectPerformanceScriptEngine,
  type ExecutionOrchestrator,
  type PerformanceAssetExecutor,
  type PerformanceAssetRegistry,
} from '@ape/integrations';
import type { LocalMemoryManager } from '@ape/memory';
import type {
  MasterSupervisor,
  OrchestrationRunReport,
  PlanTaskBlueprint,
  ResumeOrchestrationOptions,
} from '@ape/orchestrator';
import {
  REDACTED_PLACEHOLDER,
  calculateWorkloadExecutionBudget,
  parseDurationToSeconds,
  redactSensitiveText,
  redactUnknownValue,
  resolveWorkloadScheduleDurations,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  PolicyViolationError,
  ValidationError,
  type ApplicationConfig,
  type AssetEngineType,
  type AssetWorkloadProfile,
  type CredentialProfileRecord,
  type PerformanceAssetStatus,
  type PerformanceTestType,
  type RuntimeSessionHistoryEntry,
  type SlashCommandMode,
} from '@ape/shared';
import type { ApplicationContextResolver } from './app-context-resolver.js';
import {
  ApprovalInteractionHandler,
  type NonInteractiveApprovalPolicy,
} from './approval-handler.js';
import type { CommandFlags } from './command-registry.js';
import type {
  CommandExecutionResult,
  CommandHandlerContext,
  CommandHandlerOutput,
  CommandRouter,
} from './command-router.js';
import type { RuntimeEventStream } from './event-stream.js';
import type { OutputRenderer } from './output-renderer.js';
import type { P13RecordPlayService } from './p13-record-play-service.js';
import type { ExecutionPlanPresenter } from './plan-presenter.js';
import type { SessionManager } from './session-manager.js';

export interface MasterOrchestratorFacadeDependencies {
  readonly workspaceRoot: string;
  readonly policyEngine: PolicyEngine;
  readonly memoryManager: LocalMemoryManager;
  readonly secretProvider: LocalSecretProvider;
  readonly agentRegistry: AgentRegistry;
  readonly supervisor: MasterSupervisor;
  readonly executionOrchestrator: ExecutionOrchestrator;
  readonly sessionManager: SessionManager;
  readonly appContextResolver: ApplicationContextResolver;
  readonly commandRouter: CommandRouter;
  readonly eventStream: RuntimeEventStream;
  readonly planPresenter: ExecutionPlanPresenter;
  readonly approvalHandler: ApprovalInteractionHandler;
  readonly outputRenderer: OutputRenderer;
  readonly p13Service?: P13RecordPlayService;
  readonly assetRegistry?: PerformanceAssetRegistry;
  readonly assetImporter?: PerformanceAssetImporter;
  readonly assetExecutor?: PerformanceAssetExecutor;
}

const execFileAsync = promisify(execFile);

export interface ExecuteInputOptions {
  readonly sessionId?: string;
  readonly mode?: SlashCommandMode;
  readonly applicationId?: string;
  readonly credentialProfile?: string;
  readonly approvalHandler?: ApprovalInteractionHandler;
  readonly nonInteractiveApproval?: NonInteractiveApprovalPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const SECRET_FLAG_REGEX =
  /(--(?:password|token|refresh-token|refresh_token|cookie|client-secret|client_secret|secret|api-key|api_key|value)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi;

/**
 * Redacts CLI secret flags and `/credentials rotate <profile> <key> <newValue>` arguments
 * before storing any command string in `.ape/state/sessions/` history or logs.
 */
export function redactCommandInputForHistory(
  rawInput: string,
  knownSecrets: readonly string[] = [],
): string {
  let sanitized = rawInput.replace(SECRET_FLAG_REGEX, `$1${REDACTED_PLACEHOLDER}`);

  // Redact positional `<newValue>` in `/credentials rotate <profile> <key> <newValue>`
  sanitized = sanitized.replace(
    /^(\/(?:credentials|creds|cred)\s+rotate\s+\S+\s+\S+\s+)(?:"[^"]*"|'[^']*'|\S+)/i,
    `$1${REDACTED_PLACEHOLDER}`,
  );

  return redactSensitiveText(sanitized, knownSecrets).value;
}

function getStringFlag(flags: Readonly<CommandFlags>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function getCsvFlag(flags: Readonly<CommandFlags>, key: string): string[] {
  const raw = getStringFlag(flags, key);
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function mapCommandStatusToHistoryStatus(
  status: CommandExecutionResult['status'],
): RuntimeSessionHistoryEntry['status'] {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'needs_approval':
      return 'paused_for_approval';
    case 'blocked':
      return 'blocked';
    default:
      return 'failed';
  }
}

function mapOrchestrationStatusToCommandStatus(
  status: OrchestrationRunReport['orchestration']['status'],
): CommandExecutionResult['status'] {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'paused_for_approval':
      return 'needs_approval';
    case 'cancelled':
      return 'cancelled';
    case 'blocked':
      return 'blocked';
    default:
      return 'failed';
  }
}

/**
 * Unified orchestration facade binding all 19 APE slash commands + natural language
 * intents onto `MasterSupervisor`, `PolicyEngine`, `SessionManager`, and `RuntimeEventStream`.
 */
export class MasterOrchestratorFacade {
  private readonly deps: MasterOrchestratorFacadeDependencies;
  private activeOrchestrationId: string | undefined;

  public constructor(deps: MasterOrchestratorFacadeDependencies) {
    this.deps = deps;
    this.bindAllCommandHandlers();
  }

  public getActiveOrchestrationId(): string | undefined {
    return this.activeOrchestrationId;
  }

  /**
   * Executes a slash command or natural-language instruction through `CommandRouter`,
   * updating durable session history with mandatory secret redaction.
   */
  public async executeInput(
    rawInput: string,
    options: ExecuteInputOptions = {},
  ): Promise<CommandExecutionResult> {
    const mode: SlashCommandMode = options.mode ?? 'non_interactive';
    const session = options.sessionId
      ? await this.deps.sessionManager.getOrCreateSession(options.sessionId, {
          ...(options.applicationId ? { activeApplicationId: options.applicationId } : {}),
          ...(options.credentialProfile
            ? { activeCredentialProfile: options.credentialProfile }
            : {}),
        })
      : undefined;

    const effectiveApprovalHandler =
      options.approvalHandler ??
      (options.nonInteractiveApproval
        ? new ApprovalInteractionHandler({
            mode: 'non_interactive',
            nonInteractiveApproval: options.nonInteractiveApproval,
            eventStream: this.deps.eventStream,
            sessionId: session?.sessionId,
            workspaceRoot: this.deps.workspaceRoot,
          })
        : this.deps.approvalHandler);

    const result = await this.deps.commandRouter.route(rawInput, {
      mode,
      session,
      workspaceRoot: this.deps.workspaceRoot,
      applicationId: options.applicationId,
      credentialProfile: options.credentialProfile,
      eventStream: this.deps.eventStream,
      approvalHandler: effectiveApprovalHandler,
      metadata: options.metadata,
    });

    if (session) {
      const redactedInput = redactCommandInputForHistory(rawInput);
      const redactedSummary = redactSensitiveText(result.summary).value;
      await this.deps.sessionManager.appendHistory(session.sessionId, {
        timestamp: new Date().toISOString(),
        input: redactedInput.length > 0 ? redactedInput : '[redacted]',
        resolvedCommand: result.command,
        status: mapCommandStatusToHistoryStatus(result.status),
        ...(result.orchestrationId ? { orchestrationId: result.orchestrationId } : {}),
        summary: redactedSummary.length > 0 ? redactedSummary : result.status,
      });
    }

    return result;
  }

  /**
   * Resumes a paused or interrupted orchestration via `MasterSupervisor.resumeOrchestration`
   * and bridges lifecycle updates onto `RuntimeEventStream`.
   */
  public async resumeOrchestration(
    orchestrationId: string,
    options: ResumeOrchestrationOptions = {},
    sessionId?: string,
  ): Promise<OrchestrationRunReport> {
    this.activeOrchestrationId = orchestrationId;
    this.deps.eventStream.emit({
      type: 'orchestration_started',
      sessionId,
      orchestrationId,
      message: `Resuming orchestration "${orchestrationId}"${options.approvedBy ? ` (approved by ${options.approvedBy})` : ''}`,
    });

    const auditLogger = new TamperEvidentAuditLogger(this.deps.workspaceRoot);
    await auditLogger
      .record({
        actor: options.approvedBy ?? 'runtime-operator',
        action: 'orchestration_resume_started',
        resource: `orchestration:${orchestrationId}`,
        outcome: 'allowed',
        details: {
          approvedBy: options.approvedBy ?? null,
          approveTaskIds: options.approveTaskIds ?? [],
          sessionId: sessionId ?? null,
        },
      })
      .catch(() => undefined);

    try {
      const report = await this.deps.supervisor.resumeOrchestration(orchestrationId, options);
      this.emitOrchestrationTerminalEvent(report, sessionId);
      if (sessionId) {
        await this.deps.sessionManager.updateSession(sessionId, {
          activeOrchestrationId: report.orchestration.id,
        });
      }
      await auditLogger
        .record({
          actor: options.approvedBy ?? 'runtime-operator',
          action: 'orchestration_resume_finished',
          resource: `orchestration:${orchestrationId}`,
          outcome: report.orchestration.status === 'failed' ? 'error' : 'allowed',
          details: {
            status: report.orchestration.status,
            completedTasks: report.execution.completedTaskIds.length,
            totalTasks: report.tasks.length,
          },
        })
        .catch(() => undefined);
      return report;
    } finally {
      if (this.activeOrchestrationId === orchestrationId) {
        this.activeOrchestrationId = undefined;
      }
    }
  }

  /**
   * Gracefully cancels an active orchestration via `MasterSupervisor.cancelOrchestration`,
   * preserving durable checkpoints for later resume.
   */
  public async cancelOrchestration(
    orchestrationId: string,
    reason = 'Cancelled by operator',
    sessionId?: string,
  ): Promise<{
    orchestrationId: string;
    status: string;
    reason: string;
  }> {
    const record = await this.deps.supervisor.cancelOrchestration(orchestrationId, reason);
    if (this.activeOrchestrationId === orchestrationId) {
      this.activeOrchestrationId = undefined;
    }
    this.deps.eventStream.emit({
      type: 'orchestration_cancelled',
      sessionId,
      orchestrationId: record.id,
      message: `Cancelled orchestration "${record.id}": ${reason}`,
      data: { status: record.status, reason },
    });
    await new TamperEvidentAuditLogger(this.deps.workspaceRoot)
      .record({
        actor: 'runtime-operator',
        action: 'orchestration_cancelled',
        resource: `orchestration:${record.id}`,
        outcome: 'allowed',
        details: { status: record.status, reason, sessionId: sessionId ?? null },
      })
      .catch(() => undefined);
    return {
      orchestrationId: record.id,
      status: record.status,
      reason,
    };
  }

  private bindAllCommandHandlers(): void {
    this.deps.commandRouter.registerHandlers({
      '/help': (ctx) => this.handleHelp(ctx),
      '/app': (ctx) => this.handleApp(ctx),
      '/credentials': (ctx) => this.handleCredentials(ctx),
      '/explore': (ctx) => this.handleExplore(ctx),
      '/auth-agent': (ctx) => this.handleAuthAgent(ctx),
      '/api-agent': (ctx) => this.handleApiAgent(ctx),
      '/journey-agent': (ctx) => this.handleJourneyAgent(ctx),
      '/correlation-agent': (ctx) => this.handleCorrelationAgent(ctx),
      '/workload-agent': (ctx) => this.handleWorkloadAgent(ctx),
      '/load-agent': (ctx) => this.handleLoadLifecycleCommand(ctx, 'load'),
      '/stress-agent': (ctx) => this.handleLoadLifecycleCommand(ctx, 'stress'),
      '/spike-agent': (ctx) => this.handleLoadLifecycleCommand(ctx, 'spike'),
      '/endurance-agent': (ctx) => this.handleLoadLifecycleCommand(ctx, 'endurance'),
      '/performance-agent': (ctx) => this.handlePerformanceAgent(ctx),
      '/rca-agent': (ctx) => this.handleRcaAgent(ctx),
      '/report': (ctx) => this.handleReport(ctx),
      '/status': (ctx) => this.handleStatus(ctx),
      '/cancel': (ctx) => this.handleCancel(ctx),
      '/resume': (ctx) => this.handleResume(ctx),
      '/ape': (ctx) => this.handleAutonomousApe(ctx),
      '/ape-record': (ctx) => this.handleApeRecord(ctx),
      '/ape-data': (ctx) => this.handleApeData(ctx),
      '/ape-compile': (ctx) => this.handleApeCompile(ctx),
      '/ape-replay': (ctx) => this.handleApeReplay(ctx),
      '/ape-asset': (ctx) => this.handleApeAsset(ctx),
      '/ape-asset-list': (ctx) => this.handleApeAsset(ctx, 'list'),
      '/ape-asset-show': (ctx) => this.handleApeAsset(ctx, 'show'),
      '/ape-asset-validate': (ctx) => this.handleApeAsset(ctx, 'validate'),
      '/ape-asset-versions': (ctx) => this.handleApeAsset(ctx, 'versions'),
      '/ape-asset-import': (ctx) => this.handleApeAsset(ctx, 'import'),
      '/ape-asset-run': (ctx) => this.handleApeAsset(ctx, 'run'),
      '/ape-asset-runs': (ctx) => this.handleApeAsset(ctx, 'runs'),
      '/ape-asset-report': (ctx) => this.handleApeAsset(ctx, 'report'),
      '/ape-github': (ctx) => this.handleApeGithub(ctx),
    });
  }

  private handleHelp(ctx: CommandHandlerContext): CommandHandlerOutput {
    const registry = this.deps.commandRouter.getRegistry();
    const target = ctx.intent.args[0];

    if (target) {
      const def = registry.get(target);
      if (!def) {
        return {
          status: 'validation_error',
          summary: `Unknown command "${target}".`,
          diagnostics: [`Run /help to view all ${registry.list().length} registered commands.`],
        };
      }
      return {
        status: 'completed',
        summary: `${def.name}: ${def.description}`,
        data: {
          registryVersion: registry.getVersion(),
          command: def,
        },
      };
    }

    const commands = registry.list();
    return {
      status: 'completed',
      summary: `Listed ${commands.length} APE slash commands (registry v${registry.getVersion()}).`,
      data: {
        registryVersion: registry.getVersion(),
        count: commands.length,
        commands: commands.map((c) => ({
          name: c.name,
          aliases: c.aliases,
          usage: c.usage,
          description: c.description,
          approvalRequirements: c.approvalRequirements,
          capabilityMapping: c.capabilityMapping,
        })),
      },
    };
  }

  private async handleApp(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const sub = ctx.intent.args[0];
    const flags = ctx.intent.flags;
    const appReg = this.deps.appContextResolver.getApplicationRegistry();

    if (sub === 'list') {
      const apps = await appReg.listApplications();
      return {
        status: 'completed',
        summary: `Found ${apps.length} registered application(s).`,
        data: {
          activeApplicationId: ctx.session?.activeApplicationId ?? null,
          applications: apps.map((a) => ({
            id: a.id,
            name: a.name,
            baseUrl: a.baseUrl,
            environment: a.environment,
            allowedDomains: a.allowedDomains,
            readOnlyExploration: a.readOnlyExploration,
          })),
        },
      };
    }

    if (sub === 'add') {
      const appId = ctx.intent.args[1] ?? getStringFlag(flags, 'id') ?? getStringFlag(flags, 'app');
      const baseUrl = getStringFlag(flags, 'url') ?? ctx.intent.args[2];
      if (!appId || !baseUrl) {
        return {
          status: 'validation_error',
          summary: '/app add requires <appId> and --url <baseUrl>.',
        };
      }

      const envRaw = (getStringFlag(flags, 'env') ?? 'local') as ApplicationConfig['environment'];
      const domains = [...getCsvFlag(flags, 'domains'), ...getCsvFlag(flags, 'allowed-domains')];
      const openApiPath = getStringFlag(flags, 'openapi');
      const harPaths = getCsvFlag(flags, 'har');
      const sourceRoot = getStringFlag(flags, 'source');
      const credProfile = getStringFlag(flags, 'credentials') ?? getStringFlag(flags, 'profile');

      const app = await appReg.registerApplication(
        {
          id: appId,
          name: getStringFlag(flags, 'name') ?? appId,
          baseUrl,
          environment: envRaw,
          allowedDomains: domains,
          readOnlyExploration: flags['allow-mutations'] !== true,
          ...(openApiPath ? { openApiPath } : {}),
          ...(harPaths.length > 0 ? { harPaths } : {}),
          ...(sourceRoot ? { sourceRoot } : {}),
          overwrite: flags['overwrite'] === true,
        },
        this.deps.policyEngine,
      );

      if (ctx.session) {
        await this.deps.sessionManager.updateSession(ctx.session.sessionId, {
          activeApplicationId: app.id,
          environment: app.environment,
          ...(credProfile ? { activeCredentialProfile: credProfile } : {}),
        });
      }

      return {
        status: 'completed',
        summary: `Registered and selected application "${app.id}" (${app.baseUrl}, env=${app.environment}).`,
        data: {
          application: app,
          selectedInSession: Boolean(ctx.session),
        },
      };
    }

    if (sub === 'select') {
      const appId = ctx.intent.args[1] ?? getStringFlag(flags, 'id') ?? getStringFlag(flags, 'app');
      if (!appId) {
        return {
          status: 'validation_error',
          summary: '/app select requires <appId>.',
        };
      }
      const app = await appReg.requireApplication(appId);
      if (ctx.session) {
        await this.deps.sessionManager.updateSession(ctx.session.sessionId, {
          activeApplicationId: app.id,
          environment: app.environment,
          ...(app.credentialProfileName
            ? { activeCredentialProfile: app.credentialProfileName }
            : {}),
        });
      }
      return {
        status: 'completed',
        summary: `Selected active application "${app.id}" (${app.baseUrl}).`,
        data: {
          applicationId: app.id,
          baseUrl: app.baseUrl,
          environment: app.environment,
        },
      };
    }

    if (sub === 'inspect') {
      const appId =
        ctx.intent.args[1] ??
        getStringFlag(flags, 'id') ??
        ctx.applicationId ??
        ctx.session?.activeApplicationId;
      if (!appId) {
        return {
          status: 'validation_error',
          summary: '/app inspect requires <appId> or an active selected application.',
        };
      }
      const resolved = await this.deps.appContextResolver.resolveApplicationContext({
        applicationId: appId,
        session: ctx.session,
      });
      if (!resolved.application) {
        return {
          status: 'failed',
          summary: `Application "${appId}" not found.`,
        };
      }
      const memoryRecords = await this.deps.memoryManager.search({ applicationId: appId });
      return {
        status: 'completed',
        summary: `Inspected application "${resolved.application.id}" (${memoryRecords.length} memory record(s)).`,
        data: {
          application: resolved.application,
          credentialProfile: resolved.credentialProfile,
          credentialAvailability: resolved.credentialAvailability,
          memoryRecordCount: memoryRecords.length,
        },
      };
    }

    return {
      status: 'validation_error',
      summary: `Unsupported /app subcommand "${sub ?? ''}".`,
    };
  }

  private async handleCredentials(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const sub = ctx.intent.args[0];
    const flags = ctx.intent.flags;
    const resolver = this.deps.appContextResolver;

    if (sub === 'list') {
      const profiles = await resolver.listCredentialProfiles();
      const vaultKeys = await this.deps.secretProvider.listSecretKeys();
      return {
        status: 'completed',
        summary: `Found ${profiles.length} credential profile(s) and ${vaultKeys.length} local vault key(s).`,
        data: {
          profiles: profiles.map((p) => ({
            profileName: p.profileName,
            applicationId: p.applicationId ?? null,
            authMethod: p.authMethod,
            secretRefKeys: Object.keys(p.secretRefs),
            updatedAt: p.updatedAt,
            rotatedAt: p.rotatedAt ?? null,
          })),
          vaultKeys,
        },
      };
    }

    const profileName = ctx.intent.args[1] ?? getStringFlag(flags, 'profile');
    if (!profileName) {
      return {
        status: 'validation_error',
        summary: `/credentials ${sub ?? ''} requires a <profileName>.`,
      };
    }

    if (sub === 'configure') {
      const appId = getStringFlag(flags, 'app') ?? ctx.applicationId;
      const rawMethod = getStringFlag(flags, 'method') as
        CredentialProfileRecord['authMethod'] | undefined;

      const secretFlagMappings: Array<{ flag: string; refName: string; desc: string }> = [
        { flag: 'username', refName: 'username', desc: 'Authentication username reference' },
        { flag: 'password', refName: 'password', desc: 'Authentication credential reference' },
        { flag: 'token', refName: 'token', desc: 'Access or session token reference' },
        { flag: 'client-id', refName: 'client_id', desc: 'OAuth 2.0 client identifier reference' },
        {
          flag: 'client-secret',
          refName: 'client_secret',
          desc: 'OAuth 2.0 client credential reference',
        },
        { flag: 'api-key', refName: 'api_key', desc: 'API key credential reference' },
      ];

      let configuredCount = 0;
      const configuredRefs: Array<{ refName: string; maskedPreview: string }> = [];
      let latestProfile: CredentialProfileRecord | null = null;

      for (const mapping of secretFlagMappings) {
        const val = getStringFlag(flags, mapping.flag);
        if (val !== undefined) {
          // Track secret value in event stream / output renderer so it can never leak
          this.deps.eventStream.addKnownSecret(val);
          this.deps.outputRenderer.addKnownSecret(val);
          const secretKey = `${profileName}.${mapping.refName}`;
          const saved = await resolver.setProfileSecret({
            profileName,
            refName: mapping.refName,
            secretKey,
            value: val,
            description: mapping.desc,
            ...(appId ? { applicationId: appId } : {}),
            ...(rawMethod ? { authMethod: rawMethod } : {}),
          });
          latestProfile = saved.profile;
          configuredCount += 1;
          configuredRefs.push({
            refName: mapping.refName,
            maskedPreview: saved.maskedPreview,
          });
        }
      }

      if (configuredCount === 0) {
        // Save metadata-only profile if no secret flags were provided
        const existing = await resolver.getCredentialProfile(profileName);
        latestProfile = await resolver.saveCredentialProfile({
          profileName,
          ...(appId ? { applicationId: appId } : {}),
          ...(rawMethod ? { authMethod: rawMethod } : {}),
          secretRefs: existing?.secretRefs ?? {},
        });
      }

      if (ctx.session) {
        await this.deps.sessionManager.updateSession(ctx.session.sessionId, {
          activeCredentialProfile: profileName,
        });
      }

      const availability = await resolver.checkCredentialAvailability(profileName);
      return {
        status: 'completed',
        summary: `Configured credential profile "${profileName}" (${configuredCount} secret(s) stored in local vault; raw values never persisted to memory).`,
        data: {
          profileName,
          applicationId: latestProfile?.applicationId ?? null,
          authMethod: latestProfile?.authMethod ?? 'none',
          configuredRefs,
          availability,
        },
      };
    }

    if (sub === 'check') {
      const availability = await resolver.checkCredentialAvailability(profileName);
      return {
        status: 'completed',
        summary: `Credential profile "${profileName}": available=${String(availability.available)} (${availability.checkedRefs.length} ref(s), ${availability.missingKeys.length} missing).`,
        data: { availability },
      };
    }

    if (sub === 'rotate') {
      const refName = ctx.intent.args[2] ?? getStringFlag(flags, 'key');
      const newValue = ctx.intent.args[3] ?? getStringFlag(flags, 'value');
      if (!refName || !newValue) {
        return {
          status: 'validation_error',
          summary: '/credentials rotate requires <profileName> <refName> <newValue>.',
        };
      }
      this.deps.eventStream.addKnownSecret(newValue);
      this.deps.outputRenderer.addKnownSecret(newValue);
      const rotated = await resolver.rotateProfileSecret({
        profileName,
        refName,
        newValue,
      });
      return {
        status: 'completed',
        summary: `Rotated secret "${refName}" in credential profile "${profileName}" (${rotated.maskedPreview}).`,
        data: {
          profileName,
          refName,
          maskedPreview: rotated.maskedPreview,
          rotatedAt: rotated.rotatedAt,
        },
      };
    }

    if (sub === 'delete') {
      const refName = ctx.intent.args[2] ?? getStringFlag(flags, 'key');
      const existing = await resolver.getCredentialProfile(profileName);
      if (!existing) {
        return {
          status: 'failed',
          summary: `Credential profile "${profileName}" not found.`,
        };
      }
      if (refName) {
        const ref = existing.secretRefs[refName];
        if (!ref) {
          return {
            status: 'failed',
            summary: `Secret reference "${refName}" not found in profile "${profileName}".`,
          };
        }
        if (ref.source === 'local_vault_ref') {
          await this.deps.secretProvider.deleteSecret(ref.key);
        }
        const { [refName]: _removed, ...remainingRefs } = existing.secretRefs;
        await resolver.saveCredentialProfile({
          profileName,
          applicationId: existing.applicationId,
          description: existing.description,
          authMethod: existing.authMethod,
          secretRefs: remainingRefs,
        });
        return {
          status: 'completed',
          summary: `Deleted secret "${refName}" from credential profile "${profileName}".`,
          data: { profileName, deletedRef: refName },
        };
      }

      for (const ref of Object.values(existing.secretRefs)) {
        if (ref.source === 'local_vault_ref') {
          await this.deps.secretProvider.deleteSecret(ref.key);
        }
      }
      await resolver.deleteCredentialProfile(profileName);
      return {
        status: 'completed',
        summary: `Deleted credential profile "${profileName}" and its local vault secrets.`,
        data: { profileName, deleted: true },
      };
    }

    return {
      status: 'validation_error',
      summary: `Unsupported /credentials subcommand "${sub ?? ''}".`,
    };
  }

  private async handleExplore(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const targetUrl = ctx.intent.args[0] ?? getStringFlag(flags, 'url') ?? app.baseUrl;

    const maxPagesRaw = getStringFlag(flags, 'max-pages');
    const maxDepthRaw = getStringFlag(flags, 'max-depth');

    return this.runDelegatedOrchestration(ctx, {
      objective: `Explore application "${app.id}" (${targetUrl}) in read-only mode`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl,
      maxReplans: 1,
      taskBlueprints: [
        {
          key: 'explore',
          title: `Explore ${app.id} surface & APIs`,
          description: `Bounded read-only live HTTP discovery against ${targetUrl}`,
          requiredCapability: 'application-discovery',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          targetUrl,
          input: {
            applicationId: app.id,
            environment: app.environment,
            includeLiveHttpExploration: true,
            ...(maxPagesRaw ? { maxPages: Number.parseInt(maxPagesRaw, 10) } : {}),
            ...(maxDepthRaw ? { maxDepth: Number.parseInt(maxDepthRaw, 10) } : {}),
          },
        },
      ],
    });
  }

  private async handleAuthAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const profileName =
      getStringFlag(flags, 'profile') ?? ctx.credentialProfile ?? app.credentialProfileName;

    return this.runDelegatedOrchestration(ctx, {
      objective: `Analyze authentication flows and token lifecycles for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 0,
      taskBlueprints: [
        {
          key: 'auth',
          title: `Analyze authentication intelligence for ${app.id}`,
          description: 'Discover auth mechanisms, token lifecycle, and endpoint dependencies',
          requiredCapability: 'authentication-intelligence',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          targetUrl: app.baseUrl,
          input: {
            applicationId: app.id,
            environment: app.environment,
            ...(profileName ? { profile: profileName } : {}),
            ...(getStringFlag(flags, 'openapi')
              ? { openApiPath: getStringFlag(flags, 'openapi') }
              : {}),
            ...(getStringFlag(flags, 'har') ? { harPath: getStringFlag(flags, 'har') } : {}),
          },
        },
      ],
    });
  }

  private async handleApiAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const allowMutations = flags['approve'] === true && flags['read-only'] !== true;
    const approvedBy = getStringFlag(flags, 'approved-by');

    return this.runDelegatedOrchestration(ctx, {
      objective: `Verify API inventory across 8 categories for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 0,
      taskBlueprints: [
        {
          key: 'api-verify',
          title: `Verify APIs for ${app.id}`,
          description: 'Run risk-classified 8-category API verification',
          requiredCapability: 'api-verification',
          preferredSpecialization: 'live-runtime',
          readOnly: !allowMutations,
          requiresApproval: allowMutations,
          targetUrl: app.baseUrl,
          input: {
            applicationId: app.id,
            environment: app.environment,
            allowMutations,
            ...(approvedBy ? { approvedBy } : {}),
          },
        },
      ],
    });
  }

  private async handleJourneyAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    return this.runDelegatedOrchestration(ctx, {
      objective: `Model canonical business journeys for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 1,
      taskBlueprints: [
        {
          key: 'journey',
          title: `Model business journeys for ${app.id}`,
          description: 'Synthesize and validate canonical Journey IR catalog',
          requiredCapability: 'journey-modeling',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: { applicationId: app.id, environment: app.environment },
        },
      ],
    });
  }

  private async handleCorrelationAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const journeyId = getStringFlag(ctx.intent.flags, 'journey');
    return this.runDelegatedOrchestration(ctx, {
      objective: `Run auth-aware correlation analysis for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 1,
      taskBlueprints: [
        {
          key: 'correlation',
          title: `Correlation analysis for ${app.id}`,
          description: 'Build auth-aware correlation and parameterization plans',
          requiredCapability: 'correlation-analysis',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            environment: app.environment,
            ...(journeyId ? { journeyId } : {}),
          },
        },
      ],
    });
  }

  private async handleWorkloadAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const testType = (getStringFlag(flags, 'type') ?? 'load').toLowerCase() as PerformanceTestType;
    const vus = getStringFlag(flags, 'vus');
    const maxVus = getStringFlag(flags, 'max-vus');
    const rps = getStringFlag(flags, 'rps');
    const duration = getStringFlag(flags, 'duration');
    const step = getStringFlag(flags, 'step');

    return this.runDelegatedOrchestration(ctx, {
      objective: `Design ${testType} workload profile for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 1,
      taskBlueprints: [
        {
          key: 'workload',
          title: `Design ${testType} workload model for ${app.id}`,
          description: 'Build validated workload stages, SLAs, and safety bounds',
          requiredCapability: 'workload-modeling',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            environment: app.environment,
            testType,
            designOnly: true,
            ...(vus ? { vus: Number.parseInt(vus, 10) } : {}),
            ...(maxVus ? { maxVus: Number.parseInt(maxVus, 10) } : {}),
            ...(rps ? { rps: Number(rps) } : {}),
            ...(duration ? { duration } : {}),
            ...(step ? { step: Number.parseInt(step, 10) } : {}),
          },
        },
      ],
    });
  }

  private async handleLoadLifecycleCommand(
    ctx: CommandHandlerContext,
    testType: PerformanceTestType,
  ): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const vus = getStringFlag(flags, 'vus');
    const maxVus = getStringFlag(flags, 'max-vus');
    const step = getStringFlag(flags, 'step');
    const duration = getStringFlag(flags, 'duration');
    const toolFlag = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
    const executionMode = getStringFlag(flags, 'execution-mode');
    const tool =
      toolFlag?.toLowerCase() ??
      (executionMode === 'local_jmeter' ? 'jmeter' : executionMode === 'local_k6' ? 'k6' : 'k6');

    const effectiveMaxVus =
      maxVus !== undefined
        ? Number.parseInt(maxVus, 10)
        : vus !== undefined
          ? Number.parseInt(vus, 10)
          : undefined;
    const durationSeconds = parseDurationToSeconds(duration);
    const schedule = resolveWorkloadScheduleDurations({
      testType,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(step ? { stressSteps: Number.parseInt(step, 10) } : {}),
    });
    const budgetEngine: 'k6' | 'jmeter' | 'deterministic' =
      executionMode === 'deterministic' ? 'deterministic' : tool === 'jmeter' ? 'jmeter' : 'k6';
    const workloadBudget = calculateWorkloadExecutionBudget({
      engine: budgetEngine,
      rampUpSeconds: schedule.rampUpSeconds,
      steadyStateSeconds: schedule.steadyStateSeconds,
      rampDownSeconds: schedule.rampDownSeconds,
      stagesDurationSeconds: schedule.totalWorkloadSeconds,
    });

    return this.runDelegatedOrchestration(ctx, {
      objective: `Design, generate, and execute ${testType} test for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 2,
      taskBlueprints: [
        {
          key: 'workload',
          title: `Model ${testType} workload for ${app.id}`,
          requiredCapability: 'workload-modeling',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            environment: app.environment,
            testType,
            designOnly: true,
            ...(vus ? { vus: Number.parseInt(vus, 10) } : {}),
            ...(effectiveMaxVus !== undefined ? { maxVus: effectiveMaxVus } : {}),
            ...(step ? { step: Number.parseInt(step, 10) } : {}),
            ...(duration ? { duration } : {}),
          },
        },
        {
          key: 'script',
          title: `Compile ${tool} script for ${app.id} (${testType})`,
          requiredCapability: 'script-generation',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          dependsOnKeys: ['workload'],
          input: {
            applicationId: app.id,
            environment: app.environment,
            tool,
            engine: tool,
            ...(executionMode ? { executionMode } : {}),
          },
        },
        {
          key: 'execute',
          title: `Execute ${testType} test for ${app.id}`,
          description: `Approval-gated ${testType} execution against ${app.baseUrl}`,
          requiredCapability: 'load-execution',
          preferredSpecialization: 'live-runtime',
          actionType: 'execute_load_test',
          readOnly: false,
          requiresApproval: true,
          targetUrl: app.baseUrl,
          dependsOnKeys: ['script'],
          workloadBudget,
          input: {
            applicationId: app.id,
            environment: app.environment,
            testType,
            tool,
            engine: tool,
            ...(effectiveMaxVus !== undefined ? { approvedMaxVus: effectiveMaxVus } : {}),
            ...(executionMode ? { executionMode } : {}),
          },
        },
      ],
    });
  }

  private async handlePerformanceAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    return this.runDelegatedOrchestration(ctx, {
      objective: `Analyze performance metrics and baselines for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 0,
      taskBlueprints: [
        {
          key: 'perf',
          title: `Analyze performance metrics for ${app.id}`,
          requiredCapability: 'performance-analysis',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            ...(getStringFlag(flags, 'run') ? { runId: getStringFlag(flags, 'run') } : {}),
            ...(getStringFlag(flags, 'baseline')
              ? { baselineId: getStringFlag(flags, 'baseline') }
              : {}),
          },
        },
      ],
    });
  }

  private async handleRcaAgent(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    return this.runDelegatedOrchestration(ctx, {
      objective: `Perform epistemic root-cause analysis for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 0,
      taskBlueprints: [
        {
          key: 'rca',
          title: `Epistemic RCA for ${app.id}`,
          requiredCapability: 'root-cause-analysis',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            ...(getStringFlag(flags, 'run') ? { runId: getStringFlag(flags, 'run') } : {}),
          },
        },
      ],
    });
  }

  private async handleReport(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const orchFlag = getStringFlag(ctx.intent.flags, 'orchestration');
    const runFlag =
      getStringFlag(ctx.intent.flags, 'run') ?? getStringFlag(ctx.intent.flags, 'run-id');
    return this.runDelegatedOrchestration(ctx, {
      objective: `Generate consolidated performance engineering report for "${app.id}"`,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 0,
      taskBlueprints: [
        {
          key: 'report',
          title: `Generate consolidated report for ${app.id}`,
          requiredCapability: 'report-generation',
          preferredSpecialization: 'live-runtime',
          readOnly: true,
          requiresApproval: false,
          input: {
            applicationId: app.id,
            ...(orchFlag ? { orchestration: orchFlag } : {}),
            ...(runFlag ? { runId: runFlag } : {}),
          },
        },
      ],
    });
  }

  private async handleStatus(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const orchId =
      getStringFlag(ctx.intent.flags, 'orchestration') ??
      this.activeOrchestrationId ??
      ctx.session?.activeOrchestrationId;

    const latestSession = ctx.session
      ? ((await this.deps.sessionManager.getSession(ctx.session.sessionId)) ?? ctx.session)
      : undefined;

    const resolvedCtx = await this.deps.appContextResolver.resolveApplicationContext({
      applicationId: ctx.applicationId,
      credentialProfileName: ctx.credentialProfile,
      session: latestSession,
    });

    const orchestrations = await this.deps.supervisor.listOrchestrations();
    const targetOrchId = orchId ?? orchestrations[0]?.id;
    const state = targetOrchId
      ? await this.deps.supervisor.getOrchestrationState(targetOrchId)
      : null;

    const planView = state
      ? this.deps.planPresenter.buildViewModel({
          planId: state.plan.id,
          objective: state.orchestration.objective,
          status: state.orchestration.status,
          tasks: state.tasks,
          notes: state.plan.notes,
        })
      : null;

    const taskCounts: Record<string, number> = {};
    if (state) {
      for (const t of state.tasks) {
        taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
      }
    }

    return {
      status: 'completed',
      summary: state
        ? `Status: app=${resolvedCtx.application?.id ?? '(none)'}, orchestration=${state.orchestration.id} (${state.orchestration.status}), tasks=${state.tasks.length}.`
        : `Status: app=${resolvedCtx.application?.id ?? '(none)'}, no orchestration recorded yet.`,
      ...(state ? { orchestrationId: state.orchestration.id } : {}),
      data: redactUnknownValue({
        session: latestSession
          ? {
              sessionId: latestSession.sessionId,
              environment: latestSession.environment,
              activeApplicationId: latestSession.activeApplicationId ?? null,
              activeCredentialProfile: latestSession.activeCredentialProfile ?? null,
              activeOrchestrationId: latestSession.activeOrchestrationId ?? null,
              historyCount: latestSession.history.length,
            }
          : null,
        activeApplication: resolvedCtx.application
          ? {
              id: resolvedCtx.application.id,
              name: resolvedCtx.application.name,
              baseUrl: resolvedCtx.application.baseUrl,
              environment: resolvedCtx.application.environment,
            }
          : null,
        credentialAvailability: resolvedCtx.credentialAvailability,
        orchestration: state
          ? {
              id: state.orchestration.id,
              status: state.orchestration.status,
              objective: state.orchestration.objective,
              replanCount: state.orchestration.replanCount,
              pendingApprovalTaskIds: state.orchestration.pendingApprovalTaskIds,
              taskCounts,
            }
          : null,
        planView,
        recentOrchestrationsCount: orchestrations.length,
      }).value as Record<string, unknown>,
    };
  }

  private async handleCancel(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const flags = ctx.intent.flags;
    const requestedId =
      ctx.intent.args[0] ??
      getStringFlag(flags, 'orchestration') ??
      this.activeOrchestrationId ??
      ctx.session?.activeOrchestrationId;

    if (!requestedId) {
      return {
        status: 'blocked',
        summary: 'No active or recent orchestration ID found to cancel.',
        diagnostics: ['Provide an orchestration ID: /cancel <orchestrationId>'],
      };
    }

    const reason = getStringFlag(flags, 'reason') ?? 'Cancelled via /cancel command';
    const cancelled = await this.cancelOrchestration(requestedId, reason, ctx.session?.sessionId);

    return {
      status: 'cancelled',
      orchestrationId: cancelled.orchestrationId,
      summary: `Cancelled orchestration "${cancelled.orchestrationId}" (${reason}); checkpoints preserved for resume.`,
      data: cancelled,
    };
  }

  private async handleResume(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const flags = ctx.intent.flags;
    const requestedId =
      ctx.intent.args[0] ??
      getStringFlag(flags, 'orchestration-id') ??
      getStringFlag(flags, 'orchestration') ??
      this.activeOrchestrationId ??
      ctx.session?.activeOrchestrationId;

    if (!requestedId) {
      return {
        status: 'blocked',
        summary: 'No active or recent orchestration ID found to resume.',
        diagnostics: [
          'Provide an orchestration ID: /resume <orchestrationId> [--approve --approved-by <operator>]',
        ],
      };
    }

    const state = await this.deps.supervisor.getOrchestrationState(requestedId);
    if (!state) {
      return {
        status: 'failed',
        summary: `Orchestration "${requestedId}" not found.`,
        diagnostics: [`Verify orchestration ID via /status or "ape orchestrate status <id>".`],
      };
    }

    const denyFlag = flags['deny'] === true;
    const denyReason = getStringFlag(flags, 'reason') ?? 'Denied via /resume --deny';
    const explicitApprovedBy =
      getStringFlag(flags, 'approved-by') ?? getStringFlag(flags, 'approve-by');
    const explicitApprove = flags['approve'] === true || flags['approve-all'] === true;
    const pendingTasks = state.tasks.filter((t) => t.status === 'needs_approval');

    if (denyFlag) {
      const handler = new ApprovalInteractionHandler({
        mode: 'non_interactive',
        nonInteractiveApproval: {
          approved: false,
          reason: denyReason,
        },
        eventStream: this.deps.eventStream,
        sessionId: ctx.session?.sessionId,
        workspaceRoot: this.deps.workspaceRoot,
      });
      await handler.requestApproval({
        requestId: `apr-resume-deny-${requestedId}`,
        orchestrationId: requestedId,
        taskId: pendingTasks[0]?.id,
        action: pendingTasks[0]?.actionType ?? 'execute_load_test',
        summary: `Operator denied paused orchestration "${requestedId}" via /resume --deny`,
        riskLevel: 'high',
        details: { pendingTaskIds: pendingTasks.map((t) => t.id), reason: denyReason },
      });
      const cancelled = await this.cancelOrchestration(
        requestedId,
        denyReason,
        ctx.session?.sessionId,
      );
      return {
        status: 'cancelled',
        orchestrationId: requestedId,
        summary: `Denied and cancelled orchestration "${requestedId}": ${denyReason}`,
        data: {
          orchestrationId: requestedId,
          status: cancelled.status,
          denied: true,
          reason: denyReason,
          approvalDecisions: handler.getDecisions(),
        },
      };
    }

    let approvedBy: string | undefined;
    const approvalDecisions: unknown[] = [];
    if (pendingTasks.length > 0) {
      if (explicitApprovedBy) {
        const handler = new ApprovalInteractionHandler({
          mode: 'non_interactive',
          nonInteractiveApproval: {
            approved: true,
            approvedBy: explicitApprovedBy,
            reason: explicitApprove
              ? `Explicit /resume approval by ${explicitApprovedBy}`
              : `Explicit /resume --approved-by ${explicitApprovedBy}`,
          },
          eventStream: this.deps.eventStream,
          sessionId: ctx.session?.sessionId,
          workspaceRoot: this.deps.workspaceRoot,
        });
        const decision = await handler.requestApproval({
          requestId: `apr-resume-${requestedId}`,
          orchestrationId: requestedId,
          taskId: pendingTasks[0]?.id,
          action: pendingTasks[0]?.actionType ?? 'execute_load_test',
          summary: `Approve resumed orchestration "${requestedId}" (${pendingTasks.length} pending task(s))`,
          riskLevel: 'high',
          details: { pendingTaskIds: pendingTasks.map((t) => t.id) },
        });
        approvalDecisions.push(...handler.getDecisions());
        if (decision.approved && decision.approvedBy) {
          approvedBy = decision.approvedBy;
        }
      } else {
        const handler = ctx.approvalHandler ?? this.deps.approvalHandler;
        const decision = await handler.requestApproval({
          requestId: `apr-resume-${requestedId}`,
          orchestrationId: requestedId,
          taskId: pendingTasks[0]?.id,
          action: pendingTasks[0]?.actionType ?? 'execute_load_test',
          summary: `Approve resumed orchestration "${requestedId}" (${pendingTasks.length} pending task(s))`,
          riskLevel: 'high',
          details: { pendingTaskIds: pendingTasks.map((t) => t.id) },
        });
        approvalDecisions.push(decision);
        if (decision.approved && decision.approvedBy) {
          approvedBy = decision.approvedBy;
        }
      }
    }

    const approveTaskId = getStringFlag(flags, 'task');
    const report = await this.resumeOrchestration(
      requestedId,
      {
        ...(approvedBy ? { approvedBy } : {}),
        ...(approveTaskId ? { approveTaskIds: [approveTaskId] } : {}),
      },
      ctx.session?.sessionId,
    );

    const taskOutputs: Record<string, unknown> = {};
    for (const [tid, res] of Object.entries(report.resultsByTaskId)) {
      taskOutputs[tid] = res.output;
    }

    const commandStatus = mapOrchestrationStatusToCommandStatus(report.orchestration.status);
    const diagnostics: string[] = [];
    if (report.orchestration.status === 'paused_for_approval') {
      diagnostics.push(
        `Orchestration "${report.orchestration.id}" remains paused awaiting approval for task(s): ${report.orchestration.pendingApprovalTaskIds.join(', ')}.`,
        `Supply: /resume ${report.orchestration.id} --approve --approved-by <operator>`,
      );
    }

    return {
      status: commandStatus,
      orchestrationId: report.orchestration.id,
      summary:
        report.orchestration.completionSummary ??
        `Resumed orchestration "${report.orchestration.id}": status=${report.orchestration.status} (${report.execution.completedTaskIds.length}/${report.tasks.length} tasks completed).`,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      data: redactUnknownValue({
        orchestrationId: report.orchestration.id,
        status: report.orchestration.status,
        completedTasks: report.execution.completedTaskIds.length,
        totalTasks: report.tasks.length,
        pendingApprovalTaskIds: report.orchestration.pendingApprovalTaskIds,
        approvalDecisions,
        taskOutputs,
        tasks: report.tasks.map((t) => ({
          id: t.id,
          status: t.status,
          assignedAgentId: t.assignedAgentId ?? null,
          requiredCapability: t.requiredCapability,
        })),
      }).value as Record<string, unknown>,
    };
  }

  private async handleAutonomousApe(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    const app = await this.resolveRequiredApplication(ctx);
    const flags = ctx.intent.flags;
    const objectiveText =
      ctx.intent.args.length > 0
        ? ctx.intent.args.join(' ')
        : `Autonomous end-to-end performance engineering for "${app.id}"`;

    const rawType = (getStringFlag(flags, 'type') ?? 'load').toLowerCase();
    const testType: PerformanceTestType =
      rawType === 'stress' || rawType === 'spike' || rawType === 'endurance' ? rawType : 'load';
    const vus = getStringFlag(flags, 'vus');
    const maxVus = getStringFlag(flags, 'max-vus');
    const duration = getStringFlag(flags, 'duration');
    const executionMode = getStringFlag(flags, 'execution-mode');
    const rawEngine = getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool');
    const tool =
      rawEngine?.toLowerCase() ??
      (executionMode === 'local_jmeter' ? 'jmeter' : executionMode === 'local_k6' ? 'k6' : 'k6');
    const durationSeconds = parseDurationToSeconds(duration);
    const schedule = resolveWorkloadScheduleDurations({
      testType,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    });
    const budgetEngine: 'k6' | 'jmeter' | 'deterministic' =
      executionMode === 'deterministic' ? 'deterministic' : tool === 'jmeter' ? 'jmeter' : 'k6';
    const workloadBudget = calculateWorkloadExecutionBudget({
      engine: budgetEngine,
      rampUpSeconds: schedule.rampUpSeconds,
      steadyStateSeconds: schedule.steadyStateSeconds,
      rampDownSeconds: schedule.rampDownSeconds,
      stagesDurationSeconds: schedule.totalWorkloadSeconds,
    });

    const blueprints: PlanTaskBlueprint[] = [
      {
        key: 'explore',
        title: `Discover & explore ${app.id}`,
        requiredCapability: 'application-discovery',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        targetUrl: app.baseUrl,
        input: {
          applicationId: app.id,
          environment: app.environment,
          includeLiveHttpExploration: true,
          skipRecommendations: true,
        },
      },
      {
        key: 'auth',
        title: `Analyze authentication intelligence for ${app.id}`,
        requiredCapability: 'authentication-intelligence',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        targetUrl: app.baseUrl,
        dependsOnKeys: ['explore'],
        input: {
          applicationId: app.id,
          environment: app.environment,
          ...(ctx.credentialProfile ? { profile: ctx.credentialProfile } : {}),
        },
      },
      {
        key: 'api_verify',
        title: `Verify API inventory (8 categories) for ${app.id}`,
        requiredCapability: 'api-verification',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        targetUrl: app.baseUrl,
        dependsOnKeys: ['explore'],
        input: {
          applicationId: app.id,
          environment: app.environment,
          allowMutations: false,
        },
      },
      {
        key: 'journey',
        title: `Model canonical business journeys for ${app.id}`,
        requiredCapability: 'journey-modeling',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['explore'],
        input: {
          applicationId: app.id,
          environment: app.environment,
        },
      },
      {
        key: 'correlation',
        title: `Build auth-aware correlation plans for ${app.id}`,
        requiredCapability: 'correlation-analysis',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['journey', 'auth'],
        input: {
          applicationId: app.id,
          environment: app.environment,
        },
      },
      {
        key: 'workload',
        title: `Design ${testType} workload profile for ${app.id}`,
        requiredCapability: 'workload-modeling',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['journey'],
        input: {
          applicationId: app.id,
          environment: app.environment,
          testType,
          designOnly: true,
          ...(vus ? { vus: Number.parseInt(vus, 10) } : {}),
          ...(maxVus ? { maxVus: Number.parseInt(maxVus, 10) } : {}),
          ...(duration ? { duration } : {}),
        },
      },
      {
        key: 'script',
        title: `Compile & validate ${tool} script for ${app.id}`,
        requiredCapability: 'script-generation',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['correlation', 'workload'],
        input: {
          applicationId: app.id,
          environment: app.environment,
          tool,
          engine: tool,
          ...(executionMode ? { executionMode } : {}),
        },
      },
      {
        key: 'execute',
        title: `Execute approval-gated ${testType} test for ${app.id}`,
        requiredCapability: 'load-execution',
        preferredSpecialization: 'live-runtime',
        actionType: 'execute_load_test',
        readOnly: false,
        requiresApproval: true,
        targetUrl: app.baseUrl,
        dependsOnKeys: ['script'],
        workloadBudget,
        input: {
          applicationId: app.id,
          environment: app.environment,
          testType,
          tool,
          engine: tool,
          ...(executionMode ? { executionMode } : {}),
          ...(maxVus ? { approvedMaxVus: Number.parseInt(maxVus, 10) } : {}),
        },
      },
      {
        key: 'analyze',
        title: `Run performance analysis & epistemic RCA for ${app.id}`,
        requiredCapability: 'performance-analysis',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['execute'],
        input: {
          applicationId: app.id,
        },
      },
      {
        key: 'report',
        title: `Build consolidated report for ${app.id}`,
        requiredCapability: 'report-generation',
        preferredSpecialization: 'live-runtime',
        readOnly: true,
        requiresApproval: false,
        dependsOnKeys: ['analyze'],
        input: {
          applicationId: app.id,
        },
      },
    ];

    return this.runDelegatedOrchestration(ctx, {
      objective: objectiveText,
      applicationId: app.id,
      environment: app.environment,
      targetUrl: app.baseUrl,
      maxReplans: 3,
      taskBlueprints: blueprints,
    });
  }

  private async resolveRequiredApplication(ctx: CommandHandlerContext): Promise<ApplicationConfig> {
    const appId = ctx.applicationId ?? ctx.session?.activeApplicationId;
    if (!appId) {
      throw new ValidationError(
        `Command ${ctx.definition.name} requires an active application. Run "/app add <id> --url <url>" or "/app select <id>", or pass "--app <id>".`,
      );
    }
    return this.deps.appContextResolver.getApplicationRegistry().requireApplication(appId);
  }

  private async runDelegatedOrchestration(
    ctx: CommandHandlerContext,
    params: {
      readonly objective: string;
      readonly applicationId: string;
      readonly environment: string;
      readonly targetUrl?: string;
      readonly extraAllowedDomains?: readonly string[];
      readonly maxReplans?: number;
      readonly taskBlueprints: readonly PlanTaskBlueprint[];
    },
  ): Promise<CommandHandlerOutput> {
    const orchestrationId = `orch-${randomUUID().slice(0, 8)}`;
    this.activeOrchestrationId = orchestrationId;

    if (ctx.session) {
      await this.deps.sessionManager.updateSession(ctx.session.sessionId, {
        activeOrchestrationId: orchestrationId,
      });
    }

    this.deps.eventStream.emit({
      type: 'orchestration_started',
      sessionId: ctx.session?.sessionId,
      orchestrationId,
      message: `Started orchestration "${orchestrationId}": ${params.objective}`,
      data: {
        applicationId: params.applicationId,
        environment: params.environment,
        taskCount: params.taskBlueprints.length,
      },
    });

    try {
      let report = await this.deps.supervisor.runObjective({
        orchestrationId,
        objective: params.objective,
        applicationId: params.applicationId,
        environment: params.environment,
        ...(params.targetUrl ? { targetUrl: params.targetUrl } : {}),
        ...(params.extraAllowedDomains ? { extraAllowedDomains: params.extraAllowedDomains } : {}),
        ...(params.maxReplans !== undefined ? { maxReplans: params.maxReplans } : {}),
        taskBlueprints: params.taskBlueprints,
      });

      const planView = this.deps.planPresenter.buildViewModel(report.plan);
      this.deps.eventStream.emit({
        type: 'plan_presented',
        sessionId: ctx.session?.sessionId,
        orchestrationId: report.orchestration.id,
        message: `Execution plan "${report.plan.id}" (${planView.totalTasks} task(s) across ${planView.waves.length} wave(s))`,
        data: { planView },
      });

      // Handle approval-gated pause cleanly through ApprovalInteractionHandler or explicit CLI flags
      if (report.orchestration.status === 'paused_for_approval') {
        const flagApproved =
          ctx.intent.flags['approve'] === true &&
          typeof ctx.intent.flags['approved-by'] === 'string' &&
          ctx.intent.flags['approved-by'].trim().length > 0;
        const flagApprovedBy = flagApproved
          ? (ctx.intent.flags['approved-by'] as string).trim()
          : undefined;

        const pendingTasks = report.tasks.filter((t) => t.status === 'needs_approval');
        const pendingSummary =
          pendingTasks.map((t) => `${t.id} (${t.title})`).join(', ') || 'approval-gated task';

        let approvedBy = flagApprovedBy;
        if (!approvedBy) {
          const handler = ctx.approvalHandler ?? this.deps.approvalHandler;
          const decision = await handler.requestApproval({
            requestId: `apr-${report.orchestration.id}`,
            orchestrationId: report.orchestration.id,
            taskId: pendingTasks[0]?.id,
            action: pendingTasks[0]?.actionType ?? 'execute_load_test',
            summary: `Approve paused orchestration "${report.orchestration.id}" tasks: ${pendingSummary}`,
            riskLevel: 'high',
            ...(params.targetUrl ? { targetUrl: params.targetUrl } : {}),
            details: {
              applicationId: params.applicationId,
              pendingTaskIds: pendingTasks.map((t) => t.id),
            },
          });
          if (decision.approved && decision.approvedBy) {
            approvedBy = decision.approvedBy;
          }
        }

        if (approvedBy) {
          report = await this.deps.supervisor.resumeOrchestration(report.orchestration.id, {
            approvedBy,
            ...(params.extraAllowedDomains
              ? { extraAllowedDomains: params.extraAllowedDomains }
              : {}),
            ...(params.maxReplans !== undefined ? { maxReplans: params.maxReplans } : {}),
          });
        }
      }

      this.emitOrchestrationTerminalEvent(report, ctx.session?.sessionId);

      const finalPlanView = this.deps.planPresenter.buildViewModel({
        planId: report.plan.id,
        objective: report.orchestration.objective,
        status: report.orchestration.status,
        tasks: report.tasks,
        notes: report.plan.notes,
      });

      const taskOutputs: Record<string, unknown> = {};
      for (const [tid, res] of Object.entries(report.resultsByTaskId)) {
        taskOutputs[tid] = res.output;
      }

      const commandStatus = mapOrchestrationStatusToCommandStatus(report.orchestration.status);
      const diagnostics: string[] = [];
      if (report.orchestration.status === 'paused_for_approval') {
        diagnostics.push(
          `Orchestration "${report.orchestration.id}" paused awaiting approval for task(s): ${report.orchestration.pendingApprovalTaskIds.join(', ')}.`,
          `Resume with: ape orchestrate resume ${report.orchestration.id} --approve-all --approved-by <operator>`,
        );
      }

      return {
        status: commandStatus,
        orchestrationId: report.orchestration.id,
        summary:
          report.orchestration.completionSummary ??
          `Orchestration "${report.orchestration.id}" finished with status "${report.orchestration.status}" (${report.execution.completedTaskIds.length}/${report.tasks.length} tasks completed).`,
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
        data: redactUnknownValue({
          orchestrationId: report.orchestration.id,
          status: report.orchestration.status,
          completedTasks: report.execution.completedTaskIds.length,
          totalTasks: report.tasks.length,
          replanCount: report.orchestration.replanCount,
          pendingApprovalTaskIds: report.orchestration.pendingApprovalTaskIds,
          taskOutputs,
          planView: finalPlanView,
        }).value as Record<string, unknown>,
      };
    } finally {
      if (this.activeOrchestrationId === orchestrationId) {
        this.activeOrchestrationId = undefined;
      }
    }
  }

  private async resolveP13App(ctx: CommandHandlerContext): Promise<ApplicationConfig> {
    const appIdFlag =
      getStringFlag(ctx.intent.flags, 'app') ?? getStringFlag(ctx.intent.flags, 'application');
    const resolved = await this.deps.appContextResolver.resolveApplicationContext({
      ...((appIdFlag ?? ctx.applicationId)
        ? { applicationId: appIdFlag ?? ctx.applicationId }
        : {}),
      ...(ctx.session ? { session: ctx.session } : {}),
    });
    if (!resolved.application) {
      throw new ValidationError(
        'No active application selected. Register or select an app with /app.',
      );
    }
    return resolved.application;
  }

  private async handleApeRecord(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    if (!this.deps.p13Service) {
      return {
        status: 'failed',
        summary: 'P13 Intelligent Record & Play service is not initialized in this runtime.',
      };
    }

    const app = await this.resolveP13App(ctx);
    const urlFlag =
      getStringFlag(ctx.intent.flags, 'url') ??
      ctx.intent.args.find((a) => /^https?:\/\//i.test(a));
    const startUrl = urlFlag ?? app.baseUrl;
    const workflowName =
      getStringFlag(ctx.intent.flags, 'workflow') ??
      (ctx.intent.kind === 'natural_language'
        ? ctx.intent.rawInput.slice(0, 64)
        : 'recorded-workflow');
    const engineFlag = getStringFlag(ctx.intent.flags, 'engine');
    const preferredEngine =
      engineFlag === 'playwright' || engineFlag === 'controlled-http-recorder'
        ? engineFlag
        : 'ego-lite';
    const allowStateChanges = ctx.intent.flags['allow-mutations'] === true;
    const approvedBy = getStringFlag(ctx.intent.flags, 'approved-by');

    // If natural language requests full record -> compile -> one-user replay -> prepare load pipeline
    const isFullPipelineNL =
      ctx.intent.kind === 'natural_language' &&
      /\b(?:jmeter|script|validate|replay|load\s+test)\b/i.test(ctx.intent.rawInput);

    if (isFullPipelineNL) {
      const pipelineRes = await this.deps.p13Service.runObjectivePipeline({
        objective: ctx.intent.rawInput,
        applicationId: app.id,
        workflowName,
        startUrl,
        environment: app.environment,
        allowedDomains: app.allowedDomains,
        preferredEngine,
        allowStateChanges,
        ...(approvedBy ? { recordingApprovedBy: approvedBy } : {}),
        compileK6Parity: true,
        executeLoadAfterReplay: false,
      });

      return {
        status:
          pipelineRes.status === 'paused_for_approval'
            ? 'needs_approval'
            : pipelineRes.status === 'blocked'
              ? 'blocked'
              : 'completed',
        orchestrationId: pipelineRes.orchestrationId,
        summary:
          pipelineRes.status === 'paused_for_approval'
            ? `Recorded "${workflowName}", compiled JMeter JMX, and passed one-user replay (${pipelineRes.replayReport?.passedSteps}/${pipelineRes.replayReport?.totalSteps} steps). Paused awaiting explicit load-test approval.`
            : pipelineRes.status === 'blocked'
              ? `P13 pipeline blocked: ${pipelineRes.blockedReason ?? 'validation failed'}`
              : `Completed P13 Record & Play pipeline for "${app.id}".`,
        data: redactUnknownValue({
          status: pipelineRes.status,
          planSummary: pipelineRes.planSummary,
          recordingId: pipelineRes.recordingBundle.recording.recordingId,
          journeyId: pipelineRes.journey.id,
          journeyValid: pipelineRes.journeyValidation.valid,
          correlationRuleCount: pipelineRes.correlationPlan.rules.length,
          scriptPath: pipelineRes.jmeterCompile?.scriptPath,
          scriptSha256: pipelineRes.jmeterCompile?.scriptSha256,
          replayPassed: pipelineRes.replayReport?.passed ?? false,
          blockedReason: pipelineRes.blockedReason,
        }).value as Record<string, unknown>,
      };
    }

    const bundle = await this.deps.p13Service.recordWorkflow({
      applicationId: app.id,
      workflowName,
      startUrl,
      environment: app.environment,
      allowedDomains: app.allowedDomains,
      preferredEngine,
      capturePolicy: { allowStateChanges },
      ...(approvedBy ? { approvedBy } : {}),
    });

    return {
      status: 'completed',
      summary: `Recorded workflow "${workflowName}" for "${app.id}" (${bundle.recording.engine}): ${bundle.recording.actionCount} action(s), ${bundle.recording.requestCount} request(s), completeness=${bundle.diagnostics.completenessStatus}.`,
      data: redactUnknownValue({
        recordingId: bundle.recording.recordingId,
        artifactDir: bundle.artifactDir,
        completenessStatus: bundle.diagnostics.completenessStatus,
        verifiedComplete: bundle.diagnostics.verifiedComplete,
        manifestSha256: bundle.manifest.manifestSha256,
        redactedSecretsCount: bundle.diagnostics.redactedSecretsCount,
      }).value as Record<string, unknown>,
    };
  }

  private async handleApeData(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    if (!this.deps.p13Service) {
      return { status: 'failed', summary: 'P13 service is not initialized.' };
    }
    const app = await this.resolveP13App(ctx);
    const journeyId = getStringFlag(ctx.intent.flags, 'journey') ?? ctx.intent.args[0];
    if (!journeyId) {
      return {
        status: 'validation_error',
        summary: 'Specify --journey <journeyId> to build and validate a Test-Data Plan.',
      };
    }
    const vus = Number.parseInt(getStringFlag(ctx.intent.flags, 'vus') ?? '5', 10) || 5;
    const journey = await this.deps.p13Service.loadJourney(app.id, journeyId);
    const correlationPlan = await this.deps.p13Service.loadCorrelationPlan(app.id, journeyId);
    const testDataPlan = await this.deps.p13Service.prepareTestData({
      journey,
      correlationPlan,
      virtualUsers: vus,
    });
    return {
      status:
        testDataPlan.secretsClean &&
        !testDataPlan.collisionRiskDetected &&
        testDataPlan.availabilityPassed
          ? 'completed'
          : 'blocked',
      summary: `Prepared TestDataPlan "${testDataPlan.id}" (${testDataPlan.bindings.length} bindings, ${testDataPlan.datasetArtifacts.length} dataset(s), secretsClean=${testDataPlan.secretsClean}).`,
      data: redactUnknownValue(testDataPlan).value as Record<string, unknown>,
    };
  }

  private async handleApeCompile(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    if (!this.deps.p13Service) {
      return { status: 'failed', summary: 'P13 service is not initialized.' };
    }
    const app = await this.resolveP13App(ctx);
    const journeyId = getStringFlag(ctx.intent.flags, 'journey') ?? ctx.intent.args[0];
    if (!journeyId) {
      return {
        status: 'validation_error',
        summary: 'Specify --journey <journeyId> to compile validated Canonical Journey IR.',
      };
    }
    const engineRaw = (
      getStringFlag(ctx.intent.flags, 'engine') ??
      getStringFlag(ctx.intent.flags, 'tool') ??
      'jmeter'
    ).toLowerCase();
    const engine: 'jmeter' | 'k6' = engineRaw === 'k6' ? 'k6' : 'jmeter';
    const vus = Number.parseInt(getStringFlag(ctx.intent.flags, 'vus') ?? '5', 10) || 5;
    const loops = Number.parseInt(getStringFlag(ctx.intent.flags, 'loops') ?? '1', 10) || 1;

    const journey = await this.deps.p13Service.loadJourney(app.id, journeyId);
    const correlationPlan = await this.deps.p13Service.loadCorrelationPlan(app.id, journeyId);
    const testDataPlan = await this.deps.p13Service
      .loadTestDataPlan(app.id, journeyId)
      .catch(() => undefined);

    const compiled = await this.deps.p13Service.compileJourney({
      journey,
      correlationPlan,
      ...(testDataPlan ? { testDataPlan } : {}),
      engine,
      workload: { virtualUsers: vus, rampUpSeconds: 1, loops },
    });

    return {
      status: 'completed',
      summary: `Compiled deterministic ${engine} script for "${journeyId}" (sha256=${compiled.scriptSha256.slice(0, 12)}).`,
      data: redactUnknownValue({
        engine: compiled.engine,
        journeyId: compiled.journeyId,
        scriptPath: compiled.scriptPath,
        scriptSha256: compiled.scriptSha256,
        manifestPath: compiled.manifestPath,
        diagnostics: compiled.diagnostics,
      }).value as Record<string, unknown>,
    };
  }

  private async handleApeReplay(ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    if (!this.deps.p13Service) {
      return { status: 'failed', summary: 'P13 service is not initialized.' };
    }
    const app = await this.resolveP13App(ctx);
    const journeyId = getStringFlag(ctx.intent.flags, 'journey') ?? ctx.intent.args[0];
    const scriptPath = getStringFlag(ctx.intent.flags, 'script');
    if (!journeyId || !scriptPath) {
      return {
        status: 'validation_error',
        summary:
          'Specify --journey <journeyId> and --script <jmxPath> for one-user replay validation.',
      };
    }
    const journey = await this.deps.p13Service.loadJourney(app.id, journeyId);
    const report = await this.deps.p13Service.replayOneUser({
      journey,
      scriptPath,
      allowedDomains: app.allowedDomains,
    });
    return {
      status: report.passed ? 'completed' : 'blocked',
      summary: `One-user replay "${report.replayId}" ${report.passed ? 'PASSED' : 'FAILED'} (${report.passedSteps}/${report.totalSteps} steps, auth=${report.authenticationPassed}, correlations=${report.correlationValidationPassed}, assertions=${report.assertionsPassed}).`,
      data: redactUnknownValue(report).value as Record<string, unknown>,
    };
  }

  private getAssetImporter(): PerformanceAssetImporter {
    if (this.deps.assetImporter) {
      return this.deps.assetImporter;
    }
    if (!this.deps.assetRegistry) {
      throw new ValidationError('Performance asset registry is not initialized.');
    }
    return new PerformanceAssetImporter({
      workspaceRoot: this.deps.workspaceRoot,
      registry: this.deps.assetRegistry,
      policyEngine: this.deps.policyEngine,
    });
  }

  private async handleApeAsset(
    ctx: CommandHandlerContext,
    explicitAction?: string,
  ): Promise<CommandHandlerOutput> {
    if (!this.deps.assetRegistry || !this.deps.assetExecutor) {
      return { status: 'failed', summary: 'Performance asset services are not initialized.' };
    }
    const flags = ctx.intent.flags;
    let action: string;
    let actionArgs: readonly string[];
    if (explicitAction) {
      action = explicitAction.toLowerCase();
      actionArgs =
        ctx.intent.args[0]?.toLowerCase() === action ? ctx.intent.args.slice(1) : ctx.intent.args;
    } else {
      action = (ctx.intent.args[0] ?? 'list').toLowerCase();
      actionArgs = ctx.intent.args.slice(1);
    }

    const targetId =
      actionArgs[0] ??
      getStringFlag(flags, 'asset-id') ??
      getStringFlag(flags, 'asset') ??
      getStringFlag(flags, 'run-id') ??
      getStringFlag(flags, 'run');
    const version = getStringFlag(flags, 'version');
    const sessionId = ctx.session?.sessionId;

    switch (action) {
      case 'list': {
        const appFilter = getStringFlag(flags, 'app') ?? getStringFlag(flags, 'application');
        const engineRaw = (
          getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool')
        )?.toLowerCase();
        const engine: AssetEngineType | undefined =
          engineRaw === 'jmeter' || engineRaw === 'k6' ? engineRaw : undefined;
        const statusRaw = getStringFlag(flags, 'status') as PerformanceAssetStatus | undefined;
        const tag = getStringFlag(flags, 'tag');
        const assets = await this.deps.assetRegistry.listAssets({
          ...(appFilter ? { applicationId: appFilter } : {}),
          ...(engine ? { engine } : {}),
          ...(statusRaw ? { status: statusRaw } : {}),
          ...(tag ? { tag } : {}),
        });
        return {
          status: 'completed',
          summary: `Found ${assets.length} reusable performance test asset(s).`,
          data: redactUnknownValue({ assets }).value as Record<string, unknown>,
        };
      }

      case 'show': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset show <assetId> [--version <ver>]',
          };
        }
        const loaded = await this.deps.assetRegistry.getAsset(targetId, version);
        return {
          status: 'completed',
          summary: `Asset "${loaded.manifest.assetId}@${loaded.manifest.version}" [${loaded.manifest.status}] engines=[${loaded.manifest.engines.join(', ')}]`,
          data: redactUnknownValue({
            manifest: loaded.manifest,
            profiles: Object.keys(loaded.profiles),
            entry: loaded.entry,
          }).value as Record<string, unknown>,
        };
      }

      case 'validate': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset validate <assetId> [--version <ver>]',
          };
        }
        const integrity = await this.deps.assetRegistry.validateAssetIntegrity(targetId, version);
        this.deps.eventStream.emit({
          type: 'asset_validated',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Asset "${integrity.assetId}@${integrity.version}" integrity ${integrity.valid ? 'PASSED' : 'FAILED'}`,
          data: {
            assetId: integrity.assetId,
            version: integrity.version,
            valid: integrity.valid,
            checksCount: integrity.checks.length,
            errorsCount: integrity.errors.length,
          },
        });
        return {
          status: integrity.valid ? 'completed' : 'blocked',
          summary: `Asset "${integrity.assetId}@${integrity.version}" integrity ${integrity.valid ? 'PASSED' : 'FAILED'} (${integrity.checks.length} checks, ${integrity.errors.length} error(s)).`,
          data: redactUnknownValue(integrity).value as Record<string, unknown>,
        };
      }

      case 'versions': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset versions <assetId>',
          };
        }
        const versions = await this.deps.assetRegistry.listVersions(targetId);
        return {
          status: 'completed',
          summary: `Asset "${targetId}" has ${versions.length} version(s): ${versions.join(', ')}`,
          data: { assetId: targetId, versions },
        };
      }

      case 'compare': {
        const fromVersion = getStringFlag(flags, 'from') ?? actionArgs[1];
        const toVersion = getStringFlag(flags, 'to') ?? actionArgs[2];
        if (!targetId || !fromVersion || !toVersion) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset compare <assetId> --from <v1> --to <v2>',
          };
        }
        const comparison = await this.deps.assetRegistry.compareAssetVersions(
          targetId,
          fromVersion,
          toVersion,
        );
        return {
          status: 'completed',
          summary: comparison.summary,
          data: redactUnknownValue({ comparison }).value as Record<string, unknown>,
        };
      }

      case 'import': {
        const filePath =
          actionArgs[0] ?? getStringFlag(flags, 'file') ?? getStringFlag(flags, 'path');
        const appId =
          getStringFlag(flags, 'application') ??
          getStringFlag(flags, 'app') ??
          ctx.applicationId ??
          ctx.session?.activeApplicationId;
        if (!filePath || !appId) {
          return {
            status: 'validation_error',
            summary:
              'Usage: /ape-asset import <filePath> --app <appId> [--engine <jmeter|k6>] [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <baseUrl>]',
          };
        }
        const engineRaw = (
          getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool')
        )?.toLowerCase();
        const engine: AssetEngineType =
          engineRaw === 'k6'
            ? 'k6'
            : engineRaw === 'jmeter'
              ? 'jmeter'
              : detectPerformanceScriptEngine(filePath);
        const derivedAssetId =
          (getStringFlag(flags, 'asset-id') ??
            path
              .basename(filePath)
              .replace(/\.(?:k6\.js|jmx|mjs|js)$/i, '')
              .replace(/[^a-zA-Z0-9._-]/g, '-')
              .replace(/^-+|-+$/g, '')) ||
          `imported-${appId}`;
        const importVersion = version ?? '1.0.0';
        const envName =
          getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env') ?? 'local';
        const registeredApp = await this.deps.appContextResolver
          .getApplicationRegistry()
          .getApplication(appId)
          .catch(() => null);
        const targetUrl =
          getStringFlag(flags, 'url') ?? registeredApp?.baseUrl ?? 'http://localhost:8080';
        const allowedDomains = registeredApp?.allowedDomains?.length
          ? registeredApp.allowedDomains
          : [new URL(targetUrl).hostname];
        const importer = this.getAssetImporter();

        try {
          const imported = await importer.importScriptFile({
            filePath,
            assetId: derivedAssetId,
            applicationId: appId,
            name: getStringFlag(flags, 'name') ?? derivedAssetId,
            description: getStringFlag(flags, 'description'),
            version: importVersion,
            engine,
            defaultEnvironment: envName,
            environments: {
              [envName]: {
                baseUrl: targetUrl,
                allowedDomains,
              },
            },
          });

          this.deps.eventStream.emit({
            type: 'asset_imported',
            ...(sessionId ? { sessionId } : {}),
            agentId: 'live-performance-asset-execution-agent',
            message: `Imported ${engine} script into quarantined asset "${imported.asset.manifest.assetId}@${imported.asset.manifest.version}" (status=${imported.asset.manifest.status})`,
            data: {
              assetId: imported.asset.manifest.assetId,
              version: imported.asset.manifest.version,
              applicationId: appId,
              engine,
              status: imported.asset.manifest.status,
              riskLevel: imported.inspection.riskLevel,
              requiresImportApproval: imported.inspection.requiresImportApproval,
            },
          });

          return {
            status: 'completed',
            summary: `Imported "${imported.asset.manifest.assetId}@${imported.asset.manifest.version}" (${engine}, status=${imported.asset.manifest.status}, risk=${imported.inspection.riskLevel}). Not auto-executed; approve with: /ape-asset approve-import ${imported.asset.manifest.assetId} --version ${imported.asset.manifest.version} --approved-by <operator>`,
            data: redactUnknownValue({
              manifest: imported.asset.manifest,
              inspection: imported.inspection,
              blocked: imported.blocked,
              nextStep: `/ape-asset approve-import ${imported.asset.manifest.assetId} --version ${imported.asset.manifest.version} --approved-by <operator>`,
            }).value as Record<string, unknown>,
          };
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            return {
              status: 'blocked',
              summary: err.message,
              data: redactUnknownValue({
                rule: err.rule,
                details: err.details,
              }).value as Record<string, unknown>,
            };
          }
          throw err;
        }
      }

      case 'approve-import': {
        const approvedBy = getStringFlag(flags, 'approved-by');
        if (!targetId || !approvedBy) {
          return {
            status: 'validation_error',
            summary:
              'Usage: /ape-asset approve-import <assetId> [--version <ver>] --approved-by <actor> [--reason <text>] [--activate]',
          };
        }
        const resolvedVersion =
          version ?? (await this.deps.assetRegistry.getActiveVersion(targetId));
        const reason = getStringFlag(flags, 'reason');
        const activate = flags['activate'] === true;
        const importer = this.getAssetImporter();

        try {
          const approved = await importer.approveImport(targetId, resolvedVersion, {
            approvedBy,
            ...(reason ? { reason } : {}),
            activate,
          });
          this.deps.eventStream.emit({
            type: 'asset_status_changed',
            ...(sessionId ? { sessionId } : {}),
            agentId: 'live-performance-asset-execution-agent',
            message: `Approved imported asset "${approved.manifest.assetId}@${approved.manifest.version}" -> ${approved.manifest.status} (by ${approvedBy})`,
            data: {
              assetId: approved.manifest.assetId,
              version: approved.manifest.version,
              status: approved.manifest.status,
              approvedBy,
              activated: activate,
            },
          });
          return {
            status: 'completed',
            summary: `Approved import for "${approved.manifest.assetId}@${approved.manifest.version}" (status=${approved.manifest.status}) by ${approvedBy}.`,
            data: redactUnknownValue({
              manifest: approved.manifest,
              entry: approved.entry,
            }).value as Record<string, unknown>,
          };
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            return {
              status: 'blocked',
              summary: err.message,
              data: redactUnknownValue({
                rule: err.rule,
                details: err.details,
              }).value as Record<string, unknown>,
            };
          }
          throw err;
        }
      }

      case 'register': {
        const appId =
          getStringFlag(flags, 'application') ??
          getStringFlag(flags, 'app') ??
          ctx.applicationId ??
          ctx.session?.activeApplicationId;
        const jmxPath = getStringFlag(flags, 'jmx');
        const k6Path = getStringFlag(flags, 'k6');
        if (!targetId || !appId || (!jmxPath && !k6Path)) {
          return {
            status: 'validation_error',
            summary:
              'Usage: /ape-asset register <assetId> --app <appId> [--version <ver>] [--jmx <path>] [--k6 <path>] [--environment <env>] [--url <baseUrl>]',
          };
        }
        const regVersion = version ?? '1.0.0';
        const envName =
          getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env') ?? 'local';
        const registeredApp = await this.deps.appContextResolver
          .getApplicationRegistry()
          .getApplication(appId)
          .catch(() => null);
        const targetUrl =
          getStringFlag(flags, 'url') ?? registeredApp?.baseUrl ?? 'http://localhost:8080';
        const allowedDomains = registeredApp?.allowedDomains?.length
          ? registeredApp.allowedDomains
          : [new URL(targetUrl).hostname];

        const scripts: Array<{ engine: AssetEngineType; fileName: string; content: string }> = [];
        if (jmxPath) {
          const absJmx = path.isAbsolute(jmxPath)
            ? path.resolve(jmxPath)
            : path.resolve(this.deps.workspaceRoot, jmxPath);
          const content = await readFile(absJmx, 'utf8');
          scripts.push({ engine: 'jmeter', fileName: path.basename(absJmx), content });
        }
        if (k6Path) {
          const absK6 = path.isAbsolute(k6Path)
            ? path.resolve(k6Path)
            : path.resolve(this.deps.workspaceRoot, k6Path);
          const content = await readFile(absK6, 'utf8');
          scripts.push({ engine: 'k6', fileName: path.basename(absK6), content });
        }

        const statusFlag = getStringFlag(flags, 'status') as PerformanceAssetStatus | undefined;
        const registered = await this.deps.assetRegistry.registerAsset({
          assetId: targetId,
          applicationId: appId,
          name: getStringFlag(flags, 'name') ?? targetId,
          description:
            getStringFlag(flags, 'description') ??
            `Registered reusable performance test asset "${targetId}" for "${appId}"`,
          version: regVersion,
          ...(statusFlag ? { status: statusFlag } : {}),
          source: 'compiled',
          origin: 'ape-generated',
          trusted: true,
          scripts,
          defaultEnvironment: envName,
          environments: {
            [envName]: {
              baseUrl: targetUrl,
              allowedDomains,
            },
          },
          policyEngine: this.deps.policyEngine,
        });

        this.deps.eventStream.emit({
          type: 'asset_registered',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Registered performance asset "${registered.manifest.assetId}@${registered.manifest.version}" (status=${registered.manifest.status})`,
          data: {
            assetId: registered.manifest.assetId,
            version: registered.manifest.version,
            applicationId: appId,
            engines: registered.manifest.engines,
            status: registered.manifest.status,
          },
        });

        return {
          status: 'completed',
          summary: `Registered asset "${registered.manifest.assetId}@${registered.manifest.version}" [${registered.manifest.status}] engines=[${registered.manifest.engines.join(', ')}].`,
          data: redactUnknownValue({
            manifest: registered.manifest,
            entry: registered.entry,
          }).value as Record<string, unknown>,
        };
      }

      case 'activate': {
        if (!targetId || !version) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset activate <assetId> --version <ver>',
          };
        }
        const activated = await this.deps.assetRegistry.activateAssetVersion(targetId, version);
        this.deps.eventStream.emit({
          type: 'asset_status_changed',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Activated version ${activated.manifest.version} for asset "${activated.manifest.assetId}"`,
          data: {
            assetId: activated.manifest.assetId,
            version: activated.manifest.version,
            status: activated.manifest.status,
          },
        });
        return {
          status: 'completed',
          summary: `Activated version ${activated.manifest.version} for asset "${activated.manifest.assetId}".`,
          data: redactUnknownValue({ manifest: activated.manifest }).value as Record<
            string,
            unknown
          >,
        };
      }

      case 'rollback': {
        if (!targetId || !version) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset rollback <assetId> --version <ver>',
          };
        }
        const rolledBack = await this.deps.assetRegistry.rollbackAssetVersion(targetId, version);
        this.deps.eventStream.emit({
          type: 'asset_status_changed',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Rolled back asset "${rolledBack.manifest.assetId}" to version ${rolledBack.manifest.version}`,
          data: {
            assetId: rolledBack.manifest.assetId,
            version: rolledBack.manifest.version,
            status: rolledBack.manifest.status,
          },
        });
        return {
          status: 'completed',
          summary: `Rolled back asset "${rolledBack.manifest.assetId}" to version ${rolledBack.manifest.version}.`,
          data: redactUnknownValue({
            manifest: rolledBack.manifest,
            entry: rolledBack.entry,
          }).value as Record<string, unknown>,
        };
      }

      case 'deprecate': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset deprecate <assetId> [--version <ver>] [--reason <text>]',
          };
        }
        const reason = getStringFlag(flags, 'reason');
        const deprecated = await this.deps.assetRegistry.deprecateAsset(targetId, reason, version);
        this.deps.eventStream.emit({
          type: 'asset_deprecated',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Deprecated asset "${deprecated.assetId}@${deprecated.version}"`,
          data: {
            assetId: deprecated.assetId,
            version: deprecated.version,
            status: deprecated.status,
            reason: deprecated.deprecationReason ?? reason ?? null,
          },
        });
        this.deps.eventStream.emit({
          type: 'asset_status_changed',
          ...(sessionId ? { sessionId } : {}),
          agentId: 'live-performance-asset-execution-agent',
          message: `Asset "${deprecated.assetId}@${deprecated.version}" transitioned to ${deprecated.status}`,
          data: {
            assetId: deprecated.assetId,
            version: deprecated.version,
            status: deprecated.status,
          },
        });
        return {
          status: 'completed',
          summary: `Deprecated asset "${deprecated.assetId}@${deprecated.version}".`,
          data: redactUnknownValue({ manifest: deprecated }).value as Record<string, unknown>,
        };
      }

      case 'run': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary:
              'Usage: /ape-asset run <assetId> [--version <ver>] [--engine <jmeter|k6>] [--profile <name>] [--environment <env>] [--url <baseUrl>] [--vus <n>] [--duration <dur>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <op>]',
          };
        }
        const engineRaw = (
          getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool')
        )?.toLowerCase();
        const engine: AssetEngineType | undefined =
          engineRaw === 'k6' ? 'k6' : engineRaw === 'jmeter' ? 'jmeter' : undefined;
        const profile = getStringFlag(flags, 'profile') ?? 'smoke';
        const environment = getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env');
        const targetUrlOverride = getStringFlag(flags, 'url');
        const approvedBy = getStringFlag(flags, 'approved-by');
        const approve = flags['approve'] === true;

        const vusRaw = getStringFlag(flags, 'vus');
        const durationRaw = getStringFlag(flags, 'duration');
        const iterationsRaw = getStringFlag(flags, 'iterations');
        const rampUpRaw = getStringFlag(flags, 'ramp-up');
        const customProfileOverrides: Partial<AssetWorkloadProfile> = {
          ...(vusRaw ? { vus: Number.parseInt(vusRaw, 10) } : {}),
          ...(durationRaw ? { durationSeconds: parseDurationToSeconds(durationRaw) ?? 0 } : {}),
          ...(iterationsRaw ? { iterations: Number.parseInt(iterationsRaw, 10) } : {}),
          ...(rampUpRaw ? { rampUpSeconds: Number.parseInt(rampUpRaw, 10) } : {}),
        };
        const hasCustomProfileOverrides = Object.keys(customProfileOverrides).length > 0;

        try {
          const result = await this.deps.assetExecutor.executeAsset({
            assetId: targetId,
            ...(version ? { version } : {}),
            ...(engine ? { engine } : {}),
            profile,
            ...(hasCustomProfileOverrides ? { customProfile: customProfileOverrides } : {}),
            ...(environment ? { environment } : {}),
            ...(targetUrlOverride ? { targetUrlOverride } : {}),
            approve,
            ...(approvedBy ? { approvedBy } : {}),
          });
          return {
            status: 'completed',
            summary: `Executed asset "${result.run.assetId}@${result.run.assetVersion}" (${result.run.engine}, profile=${result.run.profile.name}) -> runId=${result.run.runId}, samples=${result.run.metricsSummary?.samples ?? 0}, p95=${result.run.metricsSummary?.p95Ms ?? 0}ms.`,
            data: redactUnknownValue({
              run: result.run,
              plan: result.plan,
              executionIndependence: result.run.executionIndependence,
            }).value as Record<string, unknown>,
          };
        } catch (err) {
          if (err instanceof PolicyViolationError && err.requiresApproval) {
            const details = (err.details ?? {}) as Record<string, unknown>;
            const pausedRunId = typeof details['runId'] === 'string' ? details['runId'] : undefined;
            const approvalHandler = ctx.approvalHandler ?? this.deps.approvalHandler;

            if (pausedRunId && approvalHandler.getMode() === 'interactive') {
              const decision = await approvalHandler.requestApproval({
                requestId: `apr-asset-${pausedRunId}`,
                action: 'execute_performance_asset',
                summary: err.message,
                riskLevel: 'high',
                details: redactUnknownValue({
                  runId: pausedRunId,
                  assetId: targetId,
                  profile,
                  environment: environment ?? null,
                }).value as Record<string, unknown>,
              });
              if (decision.approved && decision.approvedBy) {
                const resumed = await this.deps.assetExecutor.resumeRun(pausedRunId, {
                  approved: true,
                  approvedBy: decision.approvedBy,
                  ...(decision.reason ? { approvalReason: decision.reason } : {}),
                });
                return {
                  status: 'completed',
                  summary: `Approved and executed asset "${resumed.run.assetId}@${resumed.run.assetVersion}" (${resumed.run.engine}, profile=${resumed.run.profile.name}) -> runId=${resumed.run.runId}, samples=${resumed.run.metricsSummary?.samples ?? 0}, p95=${resumed.run.metricsSummary?.p95Ms ?? 0}ms.`,
                  data: redactUnknownValue({
                    run: resumed.run,
                    plan: resumed.plan,
                    executionIndependence: resumed.run.executionIndependence,
                  }).value as Record<string, unknown>,
                };
              }
            }

            const resumeCommand = pausedRunId
              ? `/ape-asset resume ${pausedRunId} --approve --approved-by <operator>`
              : `/ape-asset run ${targetId} --profile ${profile} --approve --approved-by <operator>`;
            return {
              status: 'needs_approval',
              summary: err.message,
              diagnostics: [`Resume with: ${resumeCommand}`],
              data: redactUnknownValue({
                status: 'awaiting_approval',
                ...(pausedRunId ? { runId: pausedRunId } : {}),
                rule: err.rule,
                details: err.details,
                resumeCommand,
              }).value as Record<string, unknown>,
            };
          }
          if (err instanceof PolicyViolationError) {
            return {
              status: 'blocked',
              summary: err.message,
              data: redactUnknownValue({
                rule: err.rule,
                details: err.details,
              }).value as Record<string, unknown>,
            };
          }
          throw err;
        }
      }

      case 'cancel': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset cancel <runId> [--cancelled-by <actor>] [--reason <text>]',
          };
        }
        const cancelledBy = getStringFlag(flags, 'cancelled-by');
        const reason = getStringFlag(flags, 'reason');
        const cancelled = await this.deps.assetExecutor.cancelRun(targetId, {
          ...(cancelledBy ? { cancelledBy } : {}),
          ...(reason ? { reason } : {}),
        });
        return {
          status: 'cancelled',
          summary: `Cancelled asset run "${cancelled.runId}" (${cancelled.assetId}@${cancelled.assetVersion}).`,
          data: redactUnknownValue({ run: cancelled }).value as Record<string, unknown>,
        };
      }

      case 'resume': {
        const approvedBy = getStringFlag(flags, 'approved-by');
        const approve = flags['approve'] === true;
        if (!targetId) {
          return {
            status: 'validation_error',
            summary:
              'Usage: /ape-asset resume <runId> --approve --approved-by <actor> [--reason <text>]',
          };
        }
        if (!approve || !approvedBy) {
          return {
            status: 'needs_approval',
            summary: `Resuming asset run "${targetId}" requires explicit --approve --approved-by <operator>.`,
            diagnostics: [`Run: /ape-asset resume ${targetId} --approve --approved-by <operator>`],
            data: { status: 'awaiting_approval', runId: targetId },
          };
        }
        const reason = getStringFlag(flags, 'reason');
        try {
          const resumed = await this.deps.assetExecutor.resumeRun(targetId, {
            approved: true,
            approvedBy,
            ...(reason ? { approvalReason: reason } : {}),
          });
          return {
            status: 'completed',
            summary: `Resumed and completed asset run "${resumed.run.runId}" (${resumed.run.assetId}@${resumed.run.assetVersion}, samples=${resumed.run.metricsSummary?.samples ?? 0}, p95=${resumed.run.metricsSummary?.p95Ms ?? 0}ms).`,
            data: redactUnknownValue({
              run: resumed.run,
              plan: resumed.plan,
              executionIndependence: resumed.run.executionIndependence,
            }).value as Record<string, unknown>,
          };
        } catch (err) {
          if (err instanceof PolicyViolationError && err.requiresApproval) {
            return {
              status: 'needs_approval',
              summary: err.message,
              data: redactUnknownValue({
                status: 'awaiting_approval',
                runId: targetId,
                rule: err.rule,
                details: err.details,
              }).value as Record<string, unknown>,
            };
          }
          if (err instanceof PolicyViolationError) {
            return {
              status: 'blocked',
              summary: err.message,
              data: redactUnknownValue({
                rule: err.rule,
                details: err.details,
              }).value as Record<string, unknown>,
            };
          }
          throw err;
        }
      }

      case 'runs': {
        const runs = await this.deps.assetExecutor.listRuns(targetId);
        return {
          status: 'completed',
          summary: `Found ${runs.length} asset execution run(s)${targetId ? ` for "${targetId}"` : ''}.`,
          data: redactUnknownValue({ runs }).value as Record<string, unknown>,
        };
      }

      case 'report': {
        if (!targetId) {
          return {
            status: 'validation_error',
            summary: 'Usage: /ape-asset report <runId>',
          };
        }
        const rep = await this.deps.assetExecutor.getReport(targetId);
        return {
          status: 'completed',
          summary: `Loaded consolidated report for run "${rep.run.runId}" (${rep.run.assetId}@${rep.run.assetVersion}).`,
          data: redactUnknownValue({
            run: rep.run,
            report: rep.reportJson,
            reportMarkdown: rep.reportMarkdown,
          }).value as Record<string, unknown>,
        };
      }

      default:
        return {
          status: 'validation_error',
          summary: `Unknown /ape-asset action "${action}". Expected: list | show | validate | versions | compare | import | approve-import | register | run | runs | report | cancel | resume | activate | deprecate | rollback.`,
        };
    }
  }

  private async handleApeGithub(_ctx: CommandHandlerContext): Promise<CommandHandlerOutput> {
    let branch: string | null = null;
    let changedFilesCount = 0;
    let statusPreview: string[] = [];
    let gitAvailable = false;

    try {
      const [branchRes, statusRes] = await Promise.all([
        execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: this.deps.workspaceRoot,
          timeout: 3000,
        }),
        execFileAsync('git', ['status', '--short'], {
          cwd: this.deps.workspaceRoot,
          timeout: 3000,
        }),
      ]);
      gitAvailable = true;
      branch = branchRes.stdout.trim() || null;
      const lines = statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      changedFilesCount = lines.length;
      statusPreview = lines.slice(0, 20);
    } catch {
      gitAvailable = false;
    }

    const summary = gitAvailable
      ? `Read-only Git/GitHub status: branch="${branch ?? 'detached'}", ${changedFilesCount} local change(s). Write operations (commit/push/merge/PR) are strictly disabled by APE policy.`
      : 'Read-only Git/GitHub guidance: workspace is not an active git checkout or git is unavailable. Write operations (commit/push/merge/PR) are strictly disabled by APE policy.';

    return {
      status: 'completed',
      summary,
      data: redactUnknownValue({
        readOnly: true,
        writeOperationsPermitted: false,
        policy:
          'APE /ape-github is strictly informational and read-only. Never performs git commits, pushes, merges, or GitHub PR/issue writes.',
        gitAvailable,
        branch,
        changedFilesCount,
        statusPreview,
        guidance: [
          'Inspect local changes with standard read-only git commands (git status, git diff).',
          'All reusable performance assets live locally under performance-tests/<app>/<asset>/.',
          'Operators manage git commits, pushes, and pull requests manually outside APE runtime.',
        ],
      }).value as Record<string, unknown>,
    };
  }

  private emitOrchestrationTerminalEvent(report: OrchestrationRunReport, sessionId?: string): void {
    const status = report.orchestration.status;
    if (status === 'completed') {
      this.deps.eventStream.emit({
        type: 'orchestration_completed',
        sessionId,
        orchestrationId: report.orchestration.id,
        message: `Orchestration "${report.orchestration.id}" completed (${report.execution.completedTaskIds.length}/${report.tasks.length} tasks).`,
      });
    } else if (status === 'cancelled') {
      this.deps.eventStream.emit({
        type: 'orchestration_cancelled',
        sessionId,
        orchestrationId: report.orchestration.id,
        message: `Orchestration "${report.orchestration.id}" cancelled.`,
      });
    } else if (status === 'failed') {
      this.deps.eventStream.emit({
        type: 'orchestration_failed',
        sessionId,
        orchestrationId: report.orchestration.id,
        message: `Orchestration "${report.orchestration.id}" failed.`,
      });
    }
  }
}
