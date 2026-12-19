import { PolicyEngine } from '@ape/policy';
import {
  ApeError,
  ValidationError,
  type AgentContext,
  type AgentExecutionStatus,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type {
  AgentExecutionOutcomeKind,
  AgentRegistry,
  AgentReservation,
} from './agent-registry.js';

export interface AgentExecutionOptions {
  readonly reservation?: AgentReservation;
}

/**
 * Provider-agnostic execution interface used by the Master Orchestrator.
 * Implementations may invoke local deterministic handlers, subprocesses, or future LLM runtimes.
 */
export interface AgentExecutor {
  execute(
    agentId: string,
    task: AgentTask,
    context: AgentContext,
    options?: AgentExecutionOptions,
  ): Promise<ValidatedAgentResult>;
}

function mapStatusToOutcomeKind(status: AgentExecutionStatus): AgentExecutionOutcomeKind {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'blocked':
      return 'blocked';
    case 'needs_approval':
      return 'needs_approval';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
      return 'failed';
    case 'pending':
    case 'running':
      return 'completed';
  }
}

export class RegistryAgentExecutor implements AgentExecutor {
  private readonly registry: AgentRegistry;
  private readonly policyEngine: PolicyEngine;

  public constructor(registry: AgentRegistry, policyEngine: PolicyEngine = new PolicyEngine()) {
    this.registry = registry;
    this.policyEngine = policyEngine;
  }

  public async execute(
    agentId: string,
    taskInput: AgentTask,
    context: AgentContext,
    options?: AgentExecutionOptions,
  ): Promise<ValidatedAgentResult> {
    const preReservation = options?.reservation;
    let releaseSlot: () => void;

    if (preReservation) {
      if (
        preReservation.agentId !== agentId ||
        preReservation.isReleased() ||
        !this.registry.hasReservation(agentId, preReservation.reservationId)
      ) {
        throw new ValidationError(
          `Invalid or released reservation "${preReservation.reservationId}" for agent "${agentId}"`,
          { agentId, reservationId: preReservation.reservationId },
        );
      }
      releaseSlot = () => preReservation.release();
    } else {
      releaseSlot = () => {};
    }

    try {
      const { definition, task } = this.registry.validateTaskContract(agentId, taskInput);

      // Mandatory policy gate — no agent execution can bypass centralized policy checks.
      // When task.status === 'running', task.attempts has already been incremented for the active attempt.
      const priorAttemptsTask =
        task.status === 'running' ? { ...task, attempts: Math.max(0, task.attempts - 1) } : task;
      const policyDecision = this.policyEngine.assertTaskAllowed(priorAttemptsTask, definition);

      const handler = this.registry.getHandler(agentId);
      if (!handler) {
        throw new ValidationError(
          `Agent "${agentId}" has no registered runtime execution handler`,
          {
            agentId,
          },
        );
      }

      if (!preReservation) {
        releaseSlot = this.registry.acquireSlot(agentId);
      }

      const timeoutController = new AbortController();
      let didTimeout = false;
      let didCancel = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let onParentAbort: (() => void) | undefined;

      const makeCancelError = () =>
        new ApeError({
          code: 'APE_EXECUTION_CANCELLED',
          message: `Agent "${agentId}" execution on task "${task.id}" was cancelled`,
          recoverable: false,
          details: { agentId, taskId: task.id },
        });

      if (context.abortSignal.aborted) {
        didCancel = true;
        timeoutController.abort(context.abortSignal.reason);
        this.registry.recordExecutionOutcome(agentId, task.requiredCapability, 'cancelled');
        throw makeCancelError();
      }

      const cancelPromise = new Promise<never>((_, reject) => {
        onParentAbort = () => {
          didCancel = true;
          timeoutController.abort(context.abortSignal.reason);
          reject(makeCancelError());
        };
        context.abortSignal.addEventListener('abort', onParentAbort, { once: true });
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          didTimeout = true;
          timeoutController.abort(new Error('Task execution timed out'));
          reject(
            new ApeError({
              code: 'APE_EXECUTION_TIMEOUT',
              message: `Agent "${agentId}" exceeded timeout of ${policyDecision.effectiveTimeoutMs}ms on task "${task.id}"`,
              recoverable: true,
              details: {
                agentId,
                taskId: task.id,
                timeoutMs: policyDecision.effectiveTimeoutMs,
              },
            }),
          );
        }, policyDecision.effectiveTimeoutMs);
      });

      try {
        const scopedContext: AgentContext = {
          ...context,
          abortSignal: timeoutController.signal,
        };
        const rawResult = await Promise.race([
          handler(task, scopedContext),
          timeoutPromise,
          cancelPromise,
        ]);
        const validatedResult = this.registry.validateResultContract(agentId, task.id, rawResult);
        this.registry.recordExecutionOutcome(
          agentId,
          task.requiredCapability,
          mapStatusToOutcomeKind(validatedResult.status),
        );
        return validatedResult;
      } catch (err) {
        if (didTimeout || (err instanceof ApeError && err.code === 'APE_EXECUTION_TIMEOUT')) {
          this.registry.recordExecutionOutcome(agentId, task.requiredCapability, 'timeout');
        } else if (
          didCancel ||
          (err instanceof ApeError && err.code === 'APE_EXECUTION_CANCELLED') ||
          context.abortSignal.aborted
        ) {
          this.registry.recordExecutionOutcome(agentId, task.requiredCapability, 'cancelled');
        } else {
          this.registry.recordExecutionOutcome(agentId, task.requiredCapability, 'failed');
        }
        throw err;
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (onParentAbort) {
          context.abortSignal.removeEventListener('abort', onParentAbort);
        }
      }
    } finally {
      releaseSlot();
    }
  }
}
