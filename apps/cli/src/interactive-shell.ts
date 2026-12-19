import { randomUUID } from 'node:crypto';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { redactSensitiveText } from '@ape/policy';
import {
  createApeRuntime,
  type ApeRuntime,
  type InteractiveApprovalCallbackResponse,
  type RuntimeExecutionMode,
} from '@ape/runtime';
import type { ApprovalPromptRequest, RuntimeEvent } from '@ape/shared';

export interface InteractiveTerminalOptions {
  readonly workspaceRoot: string;
  readonly sessionId?: string;
  readonly applicationId?: string;
  readonly defaultOperator?: string;
  readonly defaultExecutionMode?: RuntimeExecutionMode;
  readonly defaultEngine?: 'k6' | 'jmeter';
  readonly input?: Readable;
  readonly output?: Writable;
  readonly runtime?: ApeRuntime;
  readonly cliVersion?: string;
}

export interface InteractiveTerminalResult {
  readonly sessionId: string;
  readonly commandsExecuted: number;
  readonly exitReason: 'user_exit' | 'eof' | 'sigint';
}

class QueuedLineReader {
  private readonly rl: readline.Interface;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly isTty: boolean;
  private readonly lineQueue: string[] = [];
  private readonly waiters: Array<(line: string | null) => void> = [];
  private closed = false;

  public constructor(input: Readable, output: Writable) {
    this.input = input;
    this.output = output;
    this.isTty = Boolean(
      (input as { isTTY?: boolean }).isTTY && (output as { isTTY?: boolean }).isTTY,
    );
    this.rl = readline.createInterface({
      input,
      ...(this.isTty ? { output } : {}),
      terminal: this.isTty,
      crlfDelay: Infinity,
    });

    this.rl.on('line', (line: string) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(line);
      } else {
        this.lineQueue.push(line);
      }
    });

    const handleClose = (): void => {
      this.closed = true;
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        waiter?.(null);
      }
    };

    this.rl.on('close', handleClose);
    this.input.once('end', handleClose);
    this.input.once('close', handleClose);
  }

  public onSigint(handler: () => void): void {
    this.rl.on('SIGINT', handler);
  }

  public async nextLine(promptText: string): Promise<string | null> {
    this.output.write(promptText);
    if (this.lineQueue.length > 0) {
      return this.lineQueue.shift() ?? null;
    }
    if (this.closed || this.input.readableEnded || this.input.destroyed) {
      this.closed = true;
      return null;
    }
    return new Promise<string | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        waiter?.(null);
      }
    }
    this.rl.close();
    if (!this.isTty) {
      this.input.pause();
      if (this.input === process.stdin) {
        (process.stdin as unknown as { unref?: () => void }).unref?.();
      }
    }
  }
}

function formatLiveEvent(event: RuntimeEvent): string | null {
  switch (event.type) {
    case 'orchestration_started':
      return `  [orchestrator] ${event.message}`;
    case 'plan_presented':
      return `  [plan] ${event.message}`;
    case 'task_started':
      return `  [agent:${event.agentId ?? 'worker'}] ${event.message}`;
    case 'task_progress':
      return `  [progress:${event.agentId ?? 'worker'}] ${event.message}`;
    case 'task_completed':
      return `  [done:${event.agentId ?? 'worker'}] ${event.message}`;
    case 'task_failed':
      return `  [failed:${event.agentId ?? 'worker'}] ${event.message}`;
    case 'approval_requested':
      return `  [approval] ${event.message}`;
    case 'approval_resolved':
      return `  [approval] ${event.message}`;
    case 'orchestration_completed':
      return `  [orchestrator] ${event.message}`;
    case 'orchestration_cancelled':
      return `  [orchestrator] ${event.message}`;
    case 'orchestration_failed':
      return `  [orchestrator] ${event.message}`;
    case 'warning':
      return `  [warn] ${event.message}`;
    case 'error':
      return `  [error] ${event.message}`;
    default:
      return null;
  }
}

/**
 * Runs the interactive APE terminal shell (`ape interactive`) backed by the canonical
 * `@ape/runtime` entry point (`createApeRuntime`). Supports custom `input`/`output` streams
 * for deterministic integration testing as well as TTY operation.
 */
export async function runInteractiveTerminal(
  options: InteractiveTerminalOptions,
): Promise<InteractiveTerminalResult> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const sessionId = options.sessionId ?? `interactive-${randomUUID().slice(0, 8)}`;
  const defaultOperator =
    options.defaultOperator ??
    process.env['USER'] ??
    process.env['USERNAME'] ??
    'interactive-operator';

  const reader = new QueuedLineReader(input, output);
  const writeLine = (text = ''): void => {
    output.write(`${text}\n`);
  };

  let sigintRequestedExit = false;

  const promptApproval = async (
    request: ApprovalPromptRequest,
  ): Promise<InteractiveApprovalCallbackResponse> => {
    writeLine('');
    writeLine(`=== Approval Required (${request.riskLevel.toUpperCase()}) ===`);
    writeLine(`  Action:  ${request.action}`);
    writeLine(`  Summary: ${request.summary}`);
    if (request.targetUrl) {
      writeLine(`  Target:  ${request.targetUrl}`);
    }
    const answer = await reader.nextLine('Approve this action? [y/N] ');
    if (!answer) {
      return { approved: false, reason: 'Input stream closed before approval response.' };
    }
    const normalized = answer.trim().toLowerCase();
    const approved = normalized === 'y' || normalized === 'yes';
    if (!approved) {
      return { approved: false, reason: 'Denied by operator at interactive prompt.' };
    }
    const operatorAnswer = await reader.nextLine(`Operator name [${defaultOperator}]: `);
    const operator = operatorAnswer?.trim() || defaultOperator;
    return {
      approved: true,
      approvedBy: operator,
      reason: `Approved interactively by ${operator}`,
    };
  };

  const ownsRuntime = !options.runtime;
  const runtime =
    options.runtime ??
    (await createApeRuntime({
      workspaceRoot: options.workspaceRoot,
      mode: 'interactive',
      sessionId,
      defaultOutputMode: 'text',
      defaultExecutionMode: options.defaultExecutionMode ?? 'local',
      ...(options.defaultEngine ? { defaultEngine: options.defaultEngine } : {}),
      promptCallback: promptApproval,
    }));

  if (options.applicationId) {
    await runtime.sessionManager.getOrCreateSession(sessionId);
    await runtime.sessionManager.updateSession(sessionId, {
      activeApplicationId: options.applicationId,
    });
  } else {
    await runtime.sessionManager.getOrCreateSession(sessionId);
  }

  const unsubscribe = runtime.eventStream.subscribe((event) => {
    const formatted = formatLiveEvent(event);
    if (formatted) {
      writeLine(redactSensitiveText(formatted).value);
    }
  });

  // Safe Ctrl+C handling: cancel active orchestration cleanly if busy, else exit cleanly
  const handleSigint = (): void => {
    const activeOrchId = runtime.facade.getActiveOrchestrationId();
    if (activeOrchId) {
      writeLine('');
      writeLine(
        `Interrupt received — cancelling active orchestration "${activeOrchId}" and saving checkpoints...`,
      );
      void runtime.facade
        .cancelOrchestration(activeOrchId, 'Interrupted by operator (Ctrl+C)', sessionId)
        .catch(() => undefined);
    } else {
      sigintRequestedExit = true;
      writeLine('');
      writeLine('Exiting APE interactive session.');
      reader.close();
    }
  };
  reader.onSigint(handleSigint);
  const attachProcessSigint = input === process.stdin;
  if (attachProcessSigint) {
    process.on('SIGINT', handleSigint);
  }

  // Startup banner & resumable orchestration check
  const session = await runtime.sessionManager.getOrCreateSession(sessionId);
  writeLine(`APE Interactive Terminal (v${options.cliVersion ?? '0.1.0'})`);
  writeLine(`  Workspace: ${runtime.workspaceRoot}`);
  writeLine(`  Session:   ${session.sessionId}`);
  if (session.activeApplicationId) {
    writeLine(`  Active App: ${session.activeApplicationId}`);
  }
  writeLine(
    '  Type /help for slash commands, natural-language instructions, /resume <id>, or /exit to quit.',
  );

  const allOrchestrations = await runtime.supervisor.listOrchestrations();
  const resumable = allOrchestrations.filter(
    (o) => o.status === 'paused_for_approval' || o.status === 'running' || o.status === 'blocked',
  );
  if (resumable.length > 0) {
    writeLine(
      `  Resumable orchestration(s): ${resumable
        .slice(0, 3)
        .map((o) => `${o.id} (${o.status})`)
        .join(', ')}. Use "/resume <orchestrationId>" to continue.`,
    );
  }
  writeLine('');

  let commandsExecuted = 0;
  let exitReason: InteractiveTerminalResult['exitReason'] = 'eof';

  try {
    while (!sigintRequestedExit) {
      const currentSession = await runtime.sessionManager.getSession(sessionId);
      const prompt = currentSession?.activeApplicationId
        ? `ape(${currentSession.activeApplicationId})> `
        : 'ape> ';

      const line = await reader.nextLine(prompt);
      if (line === null) {
        exitReason = sigintRequestedExit ? 'sigint' : 'eof';
        break;
      }

      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }

      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === 'exit' || trimmed === 'quit') {
        exitReason = 'user_exit';
        writeLine('Goodbye.');
        break;
      }

      // Route ALL commands (including /resume) through the canonical CommandRouter + facade
      commandsExecuted += 1;
      try {
        const result = await runtime.executeInput(trimmed, {
          sessionId,
          mode: 'interactive',
        });

        if (
          result.command === '/help' &&
          result.status === 'completed' &&
          !result.data?.['command']
        ) {
          writeLine(runtime.outputRenderer.renderHelpTable(runtime.commandRegistry.list(), 'text'));
        } else {
          writeLine(runtime.outputRenderer.renderCommandResult(result, 'text'));
        }
      } catch (err) {
        writeLine(runtime.outputRenderer.renderError(err, 'text'));
      }
    }
  } finally {
    if (attachProcessSigint) {
      process.off('SIGINT', handleSigint);
    }
    unsubscribe();
    reader.close();
    if (ownsRuntime) {
      await runtime.dispose();
    }
  }

  return {
    sessionId,
    commandsExecuted,
    exitReason,
  };
}
