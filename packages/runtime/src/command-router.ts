import { redactSensitiveText } from '@ape/policy';
import {
  ValidationError,
  type ParsedIntent,
  type RuntimeSessionState,
  type SlashCommandDefinition,
  type SlashCommandMode,
} from '@ape/shared';
import { type ApprovalInteractionHandler } from './approval-handler.js';
import { AgentCommandRegistry, type CommandArgValidationIssue } from './command-registry.js';
import { type RuntimeEventStream } from './event-stream.js';
import { NaturalLanguageIntentParser } from './intent-parser.js';

export type CommandExecutionStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'needs_approval'
  | 'validation_error'
  | 'not_implemented';

export interface CommandHandlerContext {
  readonly intent: ParsedIntent;
  readonly definition: SlashCommandDefinition;
  readonly mode: SlashCommandMode;
  readonly session?: RuntimeSessionState;
  readonly workspaceRoot?: string;
  readonly applicationId?: string;
  readonly credentialProfile?: string;
  readonly eventStream?: RuntimeEventStream;
  readonly approvalHandler?: ApprovalInteractionHandler;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CommandExecutionResult {
  readonly status: CommandExecutionStatus;
  readonly command: string;
  readonly summary: string;
  readonly intent?: ParsedIntent;
  readonly data?: Record<string, unknown>;
  readonly diagnostics?: readonly string[];
  readonly validationIssues?: readonly CommandArgValidationIssue[];
  readonly orchestrationId?: string;
  readonly durationMs: number;
}

export type CommandHandlerOutput = Omit<CommandExecutionResult, 'durationMs' | 'command'> & {
  readonly command?: string;
};

export type CommandHandler = (
  context: CommandHandlerContext,
) => Promise<CommandHandlerOutput> | CommandHandlerOutput;

export interface RouteCommandOptions {
  readonly mode?: SlashCommandMode;
  readonly session?: RuntimeSessionState;
  readonly workspaceRoot?: string;
  readonly applicationId?: string;
  readonly credentialProfile?: string;
  readonly eventStream?: RuntimeEventStream;
  readonly approvalHandler?: ApprovalInteractionHandler;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CommandRouterOptions {
  readonly registry?: AgentCommandRegistry;
  readonly parser?: NaturalLanguageIntentParser;
}

/**
 * Routes slash commands and natural-language instructions through registry lookup,
 * argument validation, required-context checks, and bound runtime handlers.
 */
export class CommandRouter {
  private readonly registry: AgentCommandRegistry;
  private readonly parser: NaturalLanguageIntentParser;
  private readonly handlers = new Map<string, CommandHandler>();

  public constructor(options: CommandRouterOptions = {}) {
    this.registry = options.registry ?? new AgentCommandRegistry();
    this.parser = options.parser ?? new NaturalLanguageIntentParser(this.registry);
  }

  public getRegistry(): AgentCommandRegistry {
    return this.registry;
  }

  public getParser(): NaturalLanguageIntentParser {
    return this.parser;
  }

  public registerHandler(commandName: string, handler: CommandHandler): void {
    const def = this.registry.get(commandName);
    if (!def) {
      throw new ValidationError(`Cannot register handler for unknown command "${commandName}"`, {
        commandName,
      });
    }
    this.handlers.set(def.name, handler);
  }

  public registerHandlers(handlers: Readonly<Record<string, CommandHandler>>): void {
    for (const [name, handler] of Object.entries(handlers)) {
      this.registerHandler(name, handler);
    }
  }

  public hasHandler(commandName: string): boolean {
    const def = this.registry.get(commandName);
    return def ? this.handlers.has(def.name) : false;
  }

  public listBoundCommands(): string[] {
    return [...this.handlers.keys()].sort();
  }

  public async route(
    rawInput: string,
    options: RouteCommandOptions = {},
  ): Promise<CommandExecutionResult> {
    const startedAt = Date.now();
    const mode: SlashCommandMode = options.mode ?? 'non_interactive';

    let intent: ParsedIntent;
    try {
      intent = this.parser.parse(rawInput);
    } catch (err) {
      const msg =
        err instanceof Error ? redactSensitiveText(err.message).value : 'Failed to parse input';
      return {
        status: 'validation_error',
        command: rawInput.trim().split(/\s+/)[0] ?? '',
        summary: `Invalid command input: ${msg}`,
        diagnostics: [msg],
        validationIssues: [{ field: 'input', message: msg }],
        durationMs: Date.now() - startedAt,
      };
    }

    options.eventStream?.emit({
      type: 'command_parsed',
      sessionId: options.session?.sessionId,
      message: `Parsed ${intent.kind} into ${intent.resolvedCommand}`,
      data: {
        kind: intent.kind,
        resolvedCommand: intent.resolvedCommand,
        confidence: intent.confidence,
        inferredCapabilities: intent.inferredCapabilities,
      },
    });

    const definition = this.registry.get(intent.resolvedCommand);
    if (!definition) {
      const suggestions = this.registry
        .search(intent.resolvedCommand)
        .slice(0, 5)
        .map((c) => c.name);
      const diagnostics = [
        `Unknown command "${intent.resolvedCommand}". Run /help to list all registered commands.`,
      ];
      if (suggestions.length > 0) {
        diagnostics.push(`Did you mean: ${suggestions.join(', ')}?`);
      }
      return {
        status: 'validation_error',
        command: intent.resolvedCommand,
        intent,
        summary: `Unknown command "${intent.resolvedCommand}"`,
        diagnostics,
        validationIssues: [
          { field: 'command', message: `Unknown command "${intent.resolvedCommand}"` },
        ],
        durationMs: Date.now() - startedAt,
      };
    }

    if (!definition.supportedModes.includes(mode)) {
      return {
        status: 'blocked',
        command: definition.name,
        intent,
        summary: `Command ${definition.name} is not supported in "${mode}" mode`,
        diagnostics: [
          `Supported modes for ${definition.name}: ${definition.supportedModes.join(', ')}`,
        ],
        durationMs: Date.now() - startedAt,
      };
    }

    const argValidation = this.registry.validate(definition.name, intent.args, intent.flags);
    if (!argValidation.valid) {
      return {
        status: 'validation_error',
        command: definition.name,
        intent,
        summary: `Argument validation failed for ${definition.name}`,
        diagnostics: [
          ...argValidation.issues.map((i) => `${i.field}: ${i.message}`),
          `Usage: ${definition.usage}`,
        ],
        validationIssues: argValidation.issues,
        durationMs: Date.now() - startedAt,
      };
    }

    const resolvedWorkspaceRoot = options.workspaceRoot ?? options.session?.workspaceRoot;
    const flagApp =
      typeof intent.flags['app'] === 'string'
        ? intent.flags['app']
        : typeof intent.flags['application'] === 'string'
          ? intent.flags['application']
          : undefined;
    const resolvedApplicationId =
      options.applicationId ?? flagApp ?? options.session?.activeApplicationId;

    const flagProfile =
      typeof intent.flags['profile'] === 'string' ? intent.flags['profile'] : undefined;
    const resolvedCredentialProfile =
      options.credentialProfile ?? flagProfile ?? options.session?.activeCredentialProfile;

    const missingContextDiagnostics: string[] = [];
    for (const req of definition.requiredContext) {
      if (req === 'workspace' && !resolvedWorkspaceRoot) {
        missingContextDiagnostics.push(
          `Command ${definition.name} requires an initialized workspace context.`,
        );
      }
      if (req === 'application' && !resolvedApplicationId) {
        missingContextDiagnostics.push(
          `Command ${definition.name} requires an active application. Run "/app select <id>" or pass "--app <id>".`,
        );
      }
      if (req === 'credentials' && !resolvedCredentialProfile) {
        missingContextDiagnostics.push(
          `Command ${definition.name} requires an active credential profile. Run "/credentials configure <profile>" or pass "--profile <name>".`,
        );
      }
    }

    if (missingContextDiagnostics.length > 0) {
      return {
        status: 'blocked',
        command: definition.name,
        intent,
        summary: `Missing required context for ${definition.name}`,
        diagnostics: missingContextDiagnostics,
        durationMs: Date.now() - startedAt,
      };
    }

    const handler = this.handlers.get(definition.name);
    if (!handler) {
      return {
        status: 'not_implemented',
        command: definition.name,
        intent,
        summary: `No runtime handler is bound for command ${definition.name}`,
        diagnostics: [
          `Handler for "${definition.name}" is not bound in this CommandRouter instance.`,
          `Required capabilities: ${
            definition.capabilityMapping.length > 0
              ? definition.capabilityMapping.join(', ')
              : 'none (control command)'
          }`,
        ],
        durationMs: Date.now() - startedAt,
      };
    }

    try {
      const output = await handler({
        intent,
        definition,
        mode,
        session: options.session,
        workspaceRoot: resolvedWorkspaceRoot,
        applicationId: resolvedApplicationId,
        credentialProfile: resolvedCredentialProfile,
        eventStream: options.eventStream,
        approvalHandler: options.approvalHandler,
        metadata: options.metadata,
      });

      return {
        ...output,
        command: output.command ?? definition.name,
        intent: output.intent ?? intent,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      const safeMessage =
        err instanceof Error
          ? redactSensitiveText(err.message).value
          : redactSensitiveText(String(err)).value;
      options.eventStream?.emit({
        type: 'error',
        sessionId: options.session?.sessionId,
        message: `Command ${definition.name} failed: ${safeMessage}`,
      });
      return {
        status: 'failed',
        command: definition.name,
        intent,
        summary: `Command ${definition.name} failed: ${safeMessage}`,
        diagnostics: [safeMessage],
        durationMs: Date.now() - startedAt,
      };
    }
  }
}
