export interface ApeErrorOptions {
  code: string;
  message: string;
  recoverable?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class ApeError extends Error {
  public readonly code: string;
  public readonly recoverable: boolean;
  public readonly details: Record<string, unknown>;

  public constructor(options: ApeErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code;
    this.recoverable = options.recoverable ?? false;
    this.details = options.details ?? {};
  }
}

export class ValidationError extends ApeError {
  public constructor(message: string, details: Record<string, unknown> = {}, cause?: unknown) {
    super({
      code: 'APE_VALIDATION_ERROR',
      message,
      recoverable: false,
      details,
      cause,
    });
  }
}

export class StorageCorruptionError extends ApeError {
  public readonly filePath: string;
  public readonly recoveryHint: string;

  public constructor(params: {
    filePath: string;
    reason: string;
    recoveryHint: string;
    cause?: unknown;
  }) {
    super({
      code: 'APE_STORAGE_CORRUPTION',
      message: `Corrupted persisted file at "${params.filePath}": ${params.reason}`,
      recoverable: true,
      details: {
        filePath: params.filePath,
        reason: params.reason,
        recoveryHint: params.recoveryHint,
      },
      cause: params.cause,
    });
    this.filePath = params.filePath;
    this.recoveryHint = params.recoveryHint;
  }
}

export class InvalidStateTransitionError extends ApeError {
  public readonly taskId: string;
  public readonly fromStatus: string;
  public readonly toStatus: string;

  public constructor(taskId: string, fromStatus: string, toStatus: string, reason?: string) {
    super({
      code: 'APE_INVALID_STATE_TRANSITION',
      message: `Invalid state transition for task "${taskId}": "${fromStatus}" -> "${toStatus}"${reason ? ` (${reason})` : ''}`,
      recoverable: false,
      details: { taskId, fromStatus, toStatus, reason },
    });
    this.taskId = taskId;
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

export class PolicyViolationError extends ApeError {
  public readonly rule: string;
  public readonly requiresApproval: boolean;

  public constructor(params: {
    rule: string;
    message: string;
    requiresApproval?: boolean;
    details?: Record<string, unknown>;
  }) {
    super({
      code: params.requiresApproval ? 'APE_APPROVAL_REQUIRED' : 'APE_POLICY_VIOLATION',
      message: params.message,
      recoverable: Boolean(params.requiresApproval),
      details: {
        rule: params.rule,
        requiresApproval: Boolean(params.requiresApproval),
        ...params.details,
      },
    });
    this.rule = params.rule;
    this.requiresApproval = Boolean(params.requiresApproval);
  }
}

export class LockAcquisitionError extends ApeError {
  public constructor(targetPath: string, timeoutMs: number, cause?: unknown) {
    super({
      code: 'APE_LOCK_TIMEOUT',
      message: `Timed out acquiring lock for "${targetPath}" after ${timeoutMs}ms`,
      recoverable: true,
      details: { targetPath, timeoutMs },
      cause,
    });
  }
}

export class EntityNotFoundError extends ApeError {
  public constructor(entityType: string, entityId: string) {
    super({
      code: 'APE_NOT_FOUND',
      message: `${entityType} "${entityId}" was not found`,
      recoverable: false,
      details: { entityType, entityId },
    });
  }
}
