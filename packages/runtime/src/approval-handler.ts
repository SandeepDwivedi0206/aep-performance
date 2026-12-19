import { TamperEvidentAuditLogger } from '@ape/integrations';
import { redactSensitiveText } from '@ape/policy';
import {
  ApprovalPromptDecisionSchema,
  ApprovalPromptRequestSchema,
  type ApprovalPromptDecision,
  type ApprovalPromptRequest,
} from '@ape/shared';
import { type RuntimeEventStream } from './event-stream.js';

export type ApprovalInteractionMode = 'interactive' | 'non_interactive';

export interface InteractiveApprovalCallbackResponse {
  readonly approved: boolean;
  readonly approvedBy?: string;
  readonly reason?: string;
  readonly decidedAt?: string;
}

export type InteractiveApprovalPromptCallback = (
  request: ApprovalPromptRequest,
) => Promise<InteractiveApprovalCallbackResponse> | InteractiveApprovalCallbackResponse;

export interface NonInteractiveApprovalPolicy {
  readonly approved: boolean;
  readonly approvedBy?: string;
  readonly reason?: string;
  readonly allowedActions?: readonly string[];
}

export interface ApprovalLedgerEntry {
  readonly request: ApprovalPromptRequest;
  readonly decision: ApprovalPromptDecision;
  readonly mode: ApprovalInteractionMode;
}

export interface ApprovalInteractionHandlerOptions {
  readonly mode: ApprovalInteractionMode;
  readonly promptCallback?: InteractiveApprovalPromptCallback;
  readonly nonInteractiveApproval?: NonInteractiveApprovalPolicy;
  readonly eventStream?: RuntimeEventStream;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
}

/**
 * Unified approval interaction handler for interactive terminal prompts and
 * fail-closed non-interactive CLI/CI execution, maintaining an auditable decision ledger.
 */
export class ApprovalInteractionHandler {
  private readonly mode: ApprovalInteractionMode;
  private readonly promptCallback?: InteractiveApprovalPromptCallback;
  private readonly nonInteractiveApproval?: NonInteractiveApprovalPolicy;
  private readonly eventStream?: RuntimeEventStream;
  private readonly sessionId?: string;
  private readonly workspaceRoot?: string;
  private readonly ledger: ApprovalLedgerEntry[] = [];

  public constructor(options: ApprovalInteractionHandlerOptions) {
    this.mode = options.mode;
    this.promptCallback = options.promptCallback;
    this.nonInteractiveApproval = options.nonInteractiveApproval;
    this.eventStream = options.eventStream;
    this.sessionId = options.sessionId;
    this.workspaceRoot = options.workspaceRoot;
  }

  public getMode(): ApprovalInteractionMode {
    return this.mode;
  }

  public async requestApproval(rawRequest: ApprovalPromptRequest): Promise<ApprovalPromptDecision> {
    const request = ApprovalPromptRequestSchema.parse(rawRequest);

    this.eventStream?.emit({
      type: 'approval_requested',
      sessionId: this.sessionId,
      orchestrationId: request.orchestrationId,
      taskId: request.taskId,
      message: `Approval requested (${request.riskLevel}) for action "${request.action}": ${request.summary}`,
      data: {
        requestId: request.requestId,
        action: request.action,
        riskLevel: request.riskLevel,
        targetUrl: request.targetUrl,
        details: request.details,
      },
    });

    const decision =
      this.mode === 'interactive'
        ? await this.resolveInteractive(request)
        : this.resolveNonInteractive(request);

    this.ledger.push({
      request,
      decision,
      mode: this.mode,
    });

    if (this.workspaceRoot) {
      const auditLogger = new TamperEvidentAuditLogger(this.workspaceRoot);
      await auditLogger
        .record({
          actor: decision.approvedBy ?? 'unattributed-operator',
          action: decision.approved ? 'approval_granted' : 'approval_denied',
          resource: request.orchestrationId
            ? `orchestration:${request.orchestrationId}`
            : `approval:${request.requestId}`,
          outcome: decision.approved ? 'allowed' : 'denied',
          details: {
            requestId: request.requestId,
            action: request.action,
            riskLevel: request.riskLevel,
            taskId: request.taskId ?? null,
            mode: this.mode,
            reason: decision.reason ?? null,
          },
        })
        .catch(() => undefined);
    }

    this.eventStream?.emit({
      type: 'approval_resolved',
      sessionId: this.sessionId,
      orchestrationId: request.orchestrationId,
      taskId: request.taskId,
      message: decision.approved
        ? `Approval granted for "${request.action}" by ${decision.approvedBy ?? 'operator'}`
        : `Approval denied for "${request.action}": ${decision.reason ?? 'denied'}`,
      data: {
        requestId: decision.requestId,
        approved: decision.approved,
        approvedBy: decision.approvedBy,
        reason: decision.reason,
        decidedAt: decision.decidedAt,
      },
    });

    return decision;
  }

  public getDecisions(): ApprovalPromptDecision[] {
    return this.ledger.map((entry) => ({ ...entry.decision }));
  }

  public getLedger(): ApprovalLedgerEntry[] {
    return this.ledger.map((entry) => ({
      request: { ...entry.request, details: { ...entry.request.details } },
      decision: { ...entry.decision },
      mode: entry.mode,
    }));
  }

  private async resolveInteractive(
    request: ApprovalPromptRequest,
  ): Promise<ApprovalPromptDecision> {
    const now = new Date().toISOString();
    if (!this.promptCallback) {
      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: false,
        reason: 'Interactive approval callback is not configured; failing closed.',
        decidedAt: now,
      });
    }

    try {
      const response = await this.promptCallback(request);
      const operator = response.approvedBy?.trim();
      const isHighRisk = request.riskLevel === 'high' || request.riskLevel === 'critical';

      if (response.approved && isHighRisk && (!operator || operator.length === 0)) {
        return ApprovalPromptDecisionSchema.parse({
          requestId: request.requestId,
          approved: false,
          reason:
            'High/critical risk approval requires an explicit operator identity (approvedBy).',
          decidedAt: response.decidedAt ?? now,
        });
      }

      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: response.approved,
        approvedBy: operator && operator.length > 0 ? operator : undefined,
        reason: response.reason
          ? redactSensitiveText(response.reason).value
          : response.approved
            ? 'Approved via interactive prompt'
            : 'Denied via interactive prompt',
        decidedAt: response.decidedAt ?? now,
      });
    } catch (err) {
      const safeErr =
        err instanceof Error ? redactSensitiveText(err.message).value : 'Prompt callback failed';
      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: false,
        reason: `Interactive approval failed closed: ${safeErr}`,
        decidedAt: now,
      });
    }
  }

  private resolveNonInteractive(request: ApprovalPromptRequest): ApprovalPromptDecision {
    const now = new Date().toISOString();
    const policy = this.nonInteractiveApproval;

    if (!policy || !policy.approved) {
      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: false,
        reason:
          'Non-interactive mode is fail-closed; supply --approve --approved-by <operator> to authorize this action.',
        decidedAt: now,
      });
    }

    const operator = policy.approvedBy?.trim();
    if (!operator || operator.length === 0) {
      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: false,
        reason:
          'Explicit operator identity (--approved-by <operator>) is required; refusing unattributed approval.',
        decidedAt: now,
      });
    }

    if (
      policy.allowedActions &&
      policy.allowedActions.length > 0 &&
      !policy.allowedActions.includes(request.action)
    ) {
      return ApprovalPromptDecisionSchema.parse({
        requestId: request.requestId,
        approved: false,
        reason: `Action "${request.action}" is not included in explicitly authorized actions.`,
        decidedAt: now,
      });
    }

    return ApprovalPromptDecisionSchema.parse({
      requestId: request.requestId,
      approved: true,
      approvedBy: operator,
      reason: policy.reason
        ? redactSensitiveText(policy.reason).value
        : `Explicit non-interactive authorization by ${operator}`,
      decidedAt: now,
    });
  }
}
