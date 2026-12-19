import { redactSensitiveText, redactUnknownValue } from '@ape/policy';
import {
  type AgentTask,
  type ApiVerificationReport,
  type RuntimeSessionState,
  type SlashCommandDefinition,
} from '@ape/shared';
import { type CommandExecutionResult } from './command-router.js';

export type OutputRenderMode = 'text' | 'json';

export interface SessionStatusView {
  readonly session: RuntimeSessionState;
  readonly activeOrchestrationStatus?: string;
  readonly taskCounts?: Readonly<Record<string, number>>;
}

export interface AuthSummaryView {
  readonly applicationId: string;
  readonly authMethod: string;
  readonly loginDetected: boolean;
  readonly tokenTypes: readonly string[];
  readonly refreshDetected: boolean;
  readonly protectedEndpointCount: number;
  readonly notes?: readonly string[];
}

export interface OutputRendererOptions {
  readonly defaultMode?: OutputRenderMode;
  readonly knownSecrets?: readonly string[];
}

/**
 * Renders APE runtime outputs in clean human-readable CLI format or strict JSON,
 * guaranteeing that all rendered output passes through secret redaction.
 */
export class OutputRenderer {
  private readonly defaultMode: OutputRenderMode;
  private readonly knownSecrets: string[];

  public constructor(options: OutputRendererOptions = {}) {
    this.defaultMode = options.defaultMode ?? 'text';
    this.knownSecrets = [...(options.knownSecrets ?? [])];
  }

  public addKnownSecret(secret: string): void {
    if (secret.length >= 4 && !this.knownSecrets.includes(secret)) {
      this.knownSecrets.push(secret);
    }
  }

  public renderCommandResult(
    result: CommandExecutionResult,
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson(result);
    }

    const lines: string[] = [
      `[${result.status.toUpperCase()}] ${result.command} (${result.durationMs}ms)`,
      `Summary: ${result.summary}`,
    ];

    if (result.orchestrationId) {
      lines.push(`Orchestration: ${result.orchestrationId}`);
    }

    if (result.validationIssues && result.validationIssues.length > 0) {
      lines.push('Validation Issues:');
      for (const issue of result.validationIssues) {
        lines.push(`  - ${issue.field}: ${issue.message}`);
      }
    }

    if (result.diagnostics && result.diagnostics.length > 0) {
      lines.push('Diagnostics:');
      for (const diag of result.diagnostics) {
        lines.push(`  - ${diag}`);
      }
    }

    if (result.data && Object.keys(result.data).length > 0) {
      lines.push('Data:');
      lines.push(this.toSafeJson(result.data));
    }

    return this.scrubText(lines.join('\n'));
  }

  public renderHelpTable(
    commands: readonly SlashCommandDefinition[],
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson({ count: commands.length, commands });
    }

    const lines: string[] = [`APE Slash Commands (${commands.length}):`, ''];
    const maxNameLen = commands.reduce((max, c) => Math.max(max, c.name.length), 12);
    for (const cmd of commands) {
      const padded = cmd.name.padEnd(maxNameLen + 2, ' ');
      const approvalTag =
        cmd.approvalRequirements === 'always'
          ? ' [approval:always]'
          : cmd.approvalRequirements === 'conditional'
            ? ' [approval:conditional]'
            : '';
      lines.push(`  ${padded}${cmd.description}${approvalTag}`);
    }
    return this.scrubText(lines.join('\n'));
  }

  public renderSessionStatus(
    status: SessionStatusView,
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson(status);
    }

    const { session } = status;
    const lines: string[] = [
      `Session: ${session.sessionId}`,
      `Workspace: ${session.workspaceRoot}`,
      `Environment: ${session.environment}`,
      `Active Application: ${session.activeApplicationId ?? '(none)'}`,
      `Credential Profile: ${session.activeCredentialProfile ?? '(none)'}`,
      `Active Orchestration: ${session.activeOrchestrationId ?? '(none)'}`,
      `History Entries: ${session.history.length}`,
    ];

    if (status.activeOrchestrationStatus) {
      lines.push(`Orchestration Status: ${status.activeOrchestrationStatus}`);
    }

    if (status.taskCounts && Object.keys(status.taskCounts).length > 0) {
      const breakdown = Object.entries(status.taskCounts)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      lines.push(`Task Counts: ${breakdown}`);
    }

    return this.scrubText(lines.join('\n'));
  }

  public renderTaskProgress(
    tasks: readonly AgentTask[],
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson({
        total: tasks.length,
        tasks: tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          capability: t.requiredCapability,
          agentId: t.assignedAgentId,
          attempts: t.attempts,
        })),
      });
    }

    const lines: string[] = [`Task Progress (${tasks.length}):`];
    for (const task of tasks) {
      const agent = task.assignedAgentId ?? 'unassigned';
      lines.push(
        `  - [${task.status}] ${task.id}: ${task.title} (${task.requiredCapability} -> ${agent}, attempts=${task.attempts})`,
      );
    }
    return this.scrubText(lines.join('\n'));
  }

  public renderApiSummary(
    report: ApiVerificationReport,
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson(report);
    }

    const s = report.summary;
    const lines: string[] = [
      `API Verification Summary (${report.applicationId})`,
      `Target: ${report.targetBaseUrl} | Mode: ${report.readOnlyMode ? 'read-only' : 'approved-mutating'}`,
      `Totals: total=${s.totalEndpoints}, verified=${s.verified}, failed=${s.failed}, blocked=${s.blocked}, review=${s.requiresReview}`,
    ];
    for (const ep of report.results) {
      lines.push(
        `  - [${ep.verificationStatus}] ${ep.method} ${ep.normalizedPath} (risk=${ep.riskClass}, checks=${ep.checks.length})`,
      );
    }
    return this.scrubText(lines.join('\n'));
  }

  public renderAuthSummary(
    summary: AuthSummaryView,
    mode: OutputRenderMode = this.defaultMode,
  ): string {
    if (mode === 'json') {
      return this.toSafeJson(summary);
    }

    const lines: string[] = [
      `Authentication Summary (${summary.applicationId})`,
      `Method: ${summary.authMethod} | Login Detected: ${summary.loginDetected ? 'yes' : 'no'} | Refresh: ${summary.refreshDetected ? 'yes' : 'no'}`,
      `Token Types: ${summary.tokenTypes.length > 0 ? summary.tokenTypes.join(', ') : 'none'}`,
      `Protected Endpoints: ${summary.protectedEndpointCount}`,
    ];
    if (summary.notes && summary.notes.length > 0) {
      lines.push('Notes:');
      for (const note of summary.notes) {
        lines.push(`  - ${note}`);
      }
    }
    return this.scrubText(lines.join('\n'));
  }

  public renderError(error: unknown, mode: OutputRenderMode = this.defaultMode): string {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const code =
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'RUNTIME_ERROR';

    if (mode === 'json') {
      return this.toSafeJson({
        error: {
          code,
          message: rawMessage,
        },
      });
    }

    return this.scrubText(`[ERROR:${code}] ${rawMessage}`);
  }

  private scrubText(text: string): string {
    return redactSensitiveText(text, this.knownSecrets).value;
  }

  private toSafeJson(value: unknown): string {
    const redacted = redactUnknownValue(value, this.knownSecrets).value;
    return JSON.stringify(redacted, null, 2);
  }
}
