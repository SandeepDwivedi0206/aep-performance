import { readdir } from 'node:fs/promises';
import {
  AgentTaskSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  InvalidStateTransitionError,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  createSilentLogger,
  ensureApeWorkspace,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AgentExecutionStatus,
  type AgentTask,
  type ApePaths,
  type StructuredLogger,
  type TaskActionType,
  type TaskCheckpoint,
  type TaskDependency,
  type TaskTimeoutAudit,
} from '@ape/shared';
import { CheckpointManager, type SaveCheckpointInput } from './checkpoint-manager.js';

const VALID_TRANSITIONS: Record<AgentExecutionStatus, ReadonlySet<AgentExecutionStatus>> = {
  pending: new Set(['running', 'blocked', 'needs_approval', 'cancelled', 'failed']),
  running: new Set(['completed', 'failed', 'blocked', 'needs_approval', 'cancelled']),
  blocked: new Set(['pending', 'cancelled', 'failed']),
  needs_approval: new Set(['pending', 'running', 'cancelled', 'failed']),
  failed: new Set(['pending', 'cancelled']),
  completed: new Set(),
  cancelled: new Set(),
};

export interface CreateTaskInput {
  id: string;
  planId?: string;
  orchestrationId?: string;
  applicationId?: string;
  title: string;
  description: string;
  requiredCapability: string;
  assignedAgentId?: string;
  preferredSpecialization?: string;
  status?: Extract<AgentExecutionStatus, 'pending' | 'blocked' | 'needs_approval'>;
  actionType?: TaskActionType;
  targetUrl?: string;
  readOnly?: boolean;
  requiresApproval?: boolean;
  approvedBy?: string;
  delegationDepth?: number;
  parentTaskId?: string;
  blockedReasonType?: AgentTask['blockedReasonType'];
  failedAgentIds?: string[];
  priority?: number;
  dependencies?: TaskDependency[];
  input?: Record<string, unknown>;
  maxAttempts?: number;
  timeoutMs?: number;
  timeoutAudit?: TaskTimeoutAudit;
}

export interface TransitionTaskOptions {
  assignedAgentId?: string;
  clearAssignedAgent?: boolean;
  recordFailedAgentId?: string;
  blockedReasonType?: AgentTask['blockedReasonType'] | null;
  lastError?: string;
  lastCheckpointId?: string;
  approvedBy?: string;
  allowInterruptedRecovery?: boolean;
  actualDurationMs?: number;
}

export interface ListTasksFilter {
  status?: AgentExecutionStatus;
  planId?: string;
  orchestrationId?: string;
  applicationId?: string;
}

export interface InterruptedRecoveryReport {
  requeuedTasks: AgentTask[];
  exhaustedTasks: AgentTask[];
  latestCheckpoints: Record<string, TaskCheckpoint | null>;
}

export class TaskStateManager {
  private readonly paths: ApePaths;
  private readonly checkpoints: CheckpointManager;
  private readonly logger: StructuredLogger;

  public constructor(workspaceRoot: string, logger?: StructuredLogger) {
    this.paths = resolveApePaths(workspaceRoot);
    this.checkpoints = new CheckpointManager(workspaceRoot);
    this.logger = logger ?? createSilentLogger({ component: 'TaskStateManager' });
  }

  public async initialize(): Promise<void> {
    await ensureApeWorkspace(this.paths.workspaceRoot);
  }

  public getCheckpointManager(): CheckpointManager {
    return this.checkpoints;
  }

  public async createTask(input: CreateTaskInput): Promise<AgentTask> {
    const validId = this.validateId(input.id, 'taskId');
    const filePath = this.resolveTaskPath(validId);

    return withFileLock(filePath, async () => {
      const existing = await safeReadText(filePath);
      if (existing !== null) {
        throw new ValidationError(`Task "${validId}" already exists`, { taskId: validId });
      }

      const now = new Date().toISOString();
      const candidate = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: validId,
        planId: input.planId,
        orchestrationId: input.orchestrationId,
        applicationId: input.applicationId,
        title: input.title,
        description: input.description,
        requiredCapability: input.requiredCapability,
        assignedAgentId: input.assignedAgentId,
        preferredSpecialization: input.preferredSpecialization,
        status: input.status ?? 'pending',
        actionType: input.actionType ?? 'read_only_discovery',
        targetUrl: input.targetUrl,
        readOnly: input.readOnly ?? true,
        requiresApproval: input.requiresApproval ?? false,
        approvedBy: input.approvedBy,
        delegationDepth: input.delegationDepth ?? 0,
        parentTaskId: input.parentTaskId,
        blockedReasonType: input.blockedReasonType,
        failedAgentIds: input.failedAgentIds ?? [],
        priority: input.priority ?? 5,
        dependencies: input.dependencies ?? [],
        input: input.input ?? {},
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        timeoutMs: input.timeoutMs ?? 30000,
        ...(input.timeoutAudit ? { timeoutAudit: input.timeoutAudit } : {}),
        timestamps: {
          createdAt: now,
          updatedAt: now,
        },
      };

      const parsed = AgentTaskSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new ValidationError('Invalid AgentTask payload during creation', {
          issues: parsed.error.issues,
        });
      }

      await atomicWriteJson(filePath, parsed.data);
      this.logger.debug('Created durable task', { taskId: validId, status: parsed.data.status });
      return parsed.data;
    });
  }

  public async getTask(taskId: string): Promise<AgentTask | null> {
    const validId = this.validateId(taskId, 'taskId');
    const filePath = this.resolveTaskPath(validId);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    return this.parseTask(raw, filePath);
  }

  public async listTasks(filter: ListTasksFilter = {}): Promise<AgentTask[]> {
    const inspection = await this.inspectTasks(filter);
    return inspection.tasks;
  }

  public async inspectTasks(filter: ListTasksFilter = {}): Promise<{
    tasks: AgentTask[];
    corruptedFiles: Array<{ filePath: string; reason: string; recoveryHint: string }>;
  }> {
    let files: string[];
    try {
      const entries = await readdir(this.paths.tasksDir, { withFileTypes: true });
      files = entries
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { tasks: [], corruptedFiles: [] };
      }
      throw err;
    }

    const tasks: AgentTask[] = [];
    const corruptedFiles: Array<{ filePath: string; reason: string; recoveryHint: string }> = [];

    for (const file of files) {
      const fullPath = ensureSafeSubpath(this.paths.tasksDir, file);
      const raw = await safeReadText(fullPath);
      if (raw === null) {
        continue;
      }

      try {
        const task = this.parseTask(raw, fullPath);
        if (filter.status && task.status !== filter.status) {
          continue;
        }
        if (filter.planId && task.planId !== filter.planId) {
          continue;
        }
        if (filter.orchestrationId && task.orchestrationId !== filter.orchestrationId) {
          continue;
        }
        if (filter.applicationId && task.applicationId !== filter.applicationId) {
          continue;
        }
        tasks.push(task);
      } catch (err) {
        if (err instanceof StorageCorruptionError) {
          corruptedFiles.push({
            filePath: err.filePath,
            reason: String(err.details['reason'] ?? err.message),
            recoveryHint: err.recoveryHint,
          });
        } else {
          throw err;
        }
      }
    }

    tasks.sort(
      (a, b) =>
        a.timestamps.createdAt.localeCompare(b.timestamps.createdAt) || a.id.localeCompare(b.id),
    );
    return { tasks, corruptedFiles };
  }

  public async transitionTask(
    taskId: string,
    toStatus: AgentExecutionStatus,
    options: TransitionTaskOptions = {},
  ): Promise<AgentTask> {
    const validId = this.validateId(taskId, 'taskId');
    const filePath = this.resolveTaskPath(validId);

    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('Task', validId);
      }
      const current = this.parseTask(raw, filePath);

      const isInterruptedRecoveryReset =
        current.status === 'running' &&
        toStatus === 'pending' &&
        Boolean(options.allowInterruptedRecovery);

      if (!isInterruptedRecoveryReset && !VALID_TRANSITIONS[current.status].has(toStatus)) {
        throw new InvalidStateTransitionError(validId, current.status, toStatus);
      }

      if (current.status === 'failed' && toStatus === 'pending') {
        if (current.attempts >= current.maxAttempts) {
          throw new InvalidStateTransitionError(
            validId,
            current.status,
            toStatus,
            `maximum attempts (${current.maxAttempts}) already reached`,
          );
        }
      }

      let nextAttempts = current.attempts;
      if (toStatus === 'running') {
        if (current.attempts >= current.maxAttempts) {
          throw new InvalidStateTransitionError(
            validId,
            current.status,
            toStatus,
            `maximum attempts (${current.maxAttempts}) reached`,
          );
        }
        nextAttempts = current.attempts + 1;
      }

      const nextFailedAgents = new Set(current.failedAgentIds ?? []);
      if (options.recordFailedAgentId) {
        nextFailedAgents.add(options.recordFailedAgentId);
      }

      const nextAssignedAgent = options.clearAssignedAgent
        ? undefined
        : (options.assignedAgentId ?? current.assignedAgentId);

      const nextBlockedReasonType =
        toStatus !== 'blocked'
          ? undefined
          : options.blockedReasonType === null
            ? undefined
            : (options.blockedReasonType ?? current.blockedReasonType);

      const now = new Date().toISOString();
      const isTerminal =
        toStatus === 'completed' || toStatus === 'failed' || toStatus === 'cancelled';

      const computedDurationMs =
        options.actualDurationMs !== undefined
          ? Math.max(0, Math.round(options.actualDurationMs))
          : isTerminal && current.timestamps.startedAt
            ? Math.max(0, Date.now() - Date.parse(current.timestamps.startedAt))
            : current.timeoutAudit?.actualDurationMs;
      const nextTimeoutAudit: TaskTimeoutAudit | undefined = current.timeoutAudit
        ? {
            ...current.timeoutAudit,
            ...(computedDurationMs !== undefined && Number.isFinite(computedDurationMs)
              ? { actualDurationMs: computedDurationMs }
              : {}),
          }
        : undefined;

      const updatedCandidate: AgentTask = {
        ...current,
        status: toStatus,
        assignedAgentId: nextAssignedAgent,
        approvedBy: options.approvedBy ?? current.approvedBy,
        blockedReasonType: nextBlockedReasonType,
        failedAgentIds: [...nextFailedAgents],
        attempts: nextAttempts,
        ...(nextTimeoutAudit ? { timeoutAudit: nextTimeoutAudit } : {}),
        lastCheckpointId: options.lastCheckpointId ?? current.lastCheckpointId,
        lastError: toStatus === 'completed' ? undefined : (options.lastError ?? current.lastError),
        timestamps: {
          ...current.timestamps,
          updatedAt: now,
          startedAt:
            toStatus === 'running'
              ? (current.timestamps.startedAt ?? now)
              : current.timestamps.startedAt,
          completedAt: isTerminal ? now : undefined,
        },
      };

      const validated = AgentTaskSchema.parse(updatedCandidate);
      await atomicWriteJson(filePath, validated);
      this.logger.debug('Transitioned task status', {
        taskId: validId,
        from: current.status,
        to: toStatus,
        attempts: validated.attempts,
      });
      return validated;
    });
  }

  public async addDependencies(
    taskId: string,
    newDependencies: readonly TaskDependency[],
    options?: { blockedReasonType?: AgentTask['blockedReasonType'] },
  ): Promise<AgentTask> {
    const validId = this.validateId(taskId, 'taskId');
    const filePath = this.resolveTaskPath(validId);

    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('Task', validId);
      }
      const current = this.parseTask(raw, filePath);

      if (
        current.status === 'completed' ||
        current.status === 'failed' ||
        current.status === 'cancelled'
      ) {
        throw new InvalidStateTransitionError(
          validId,
          current.status,
          'blocked',
          `Cannot attach blocking dependencies to terminal task "${validId}" in status "${current.status}"`,
        );
      }

      const existingById = new Map(current.dependencies.map((d) => [d.taskId, d]));

      for (const dep of newDependencies) {
        if (dep.taskId === validId) {
          throw new ValidationError(`Task "${validId}" cannot depend on itself`, {
            taskId: validId,
          });
        }
        existingById.set(dep.taskId, dep);
      }

      const needsRedispatchSlot =
        options?.blockedReasonType === 'awaiting_investigation' &&
        current.attempts >= current.maxAttempts;

      const updated: AgentTask = AgentTaskSchema.parse({
        ...current,
        dependencies: [...existingById.values()],
        blockedReasonType: options?.blockedReasonType ?? current.blockedReasonType,
        maxAttempts: needsRedispatchSlot ? current.attempts + 1 : current.maxAttempts,
        timestamps: {
          ...current.timestamps,
          updatedAt: new Date().toISOString(),
        },
      });

      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  public async approveTask(taskId: string, approvedBy: string): Promise<AgentTask> {
    const validId = this.validateId(taskId, 'taskId');
    const filePath = this.resolveTaskPath(validId);
    const current = await this.getTask(validId);
    if (!current) {
      throw new EntityNotFoundError('Task', validId);
    }
    if (current.status === 'needs_approval') {
      if (current.attempts >= current.maxAttempts) {
        await withFileLock(filePath, async () => {
          const raw = await safeReadText(filePath);
          if (raw === null) {
            throw new EntityNotFoundError('Task', validId);
          }
          const latest = this.parseTask(raw, filePath);
          await atomicWriteJson(
            filePath,
            AgentTaskSchema.parse({
              ...latest,
              maxAttempts: latest.attempts + 1,
            }),
          );
        });
      }
      return this.transitionTask(validId, 'pending', { approvedBy });
    }
    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('Task', validId);
      }
      const latest = this.parseTask(raw, filePath);
      const updated = AgentTaskSchema.parse({
        ...latest,
        approvedBy,
        timestamps: {
          ...latest.timestamps,
          updatedAt: new Date().toISOString(),
        },
      });
      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  public async recordCheckpoint(input: SaveCheckpointInput): Promise<TaskCheckpoint> {
    const validId = this.validateId(input.taskId, 'taskId');
    const checkpoint = await this.checkpoints.saveCheckpoint(input);
    const filePath = this.resolveTaskPath(validId);

    await withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('Task', validId);
      }
      const current = this.parseTask(raw, filePath);
      const updated: AgentTask = {
        ...current,
        lastCheckpointId: checkpoint.id,
        timestamps: {
          ...current.timestamps,
          updatedAt: new Date().toISOString(),
        },
      };
      await atomicWriteJson(filePath, AgentTaskSchema.parse(updated));
    });

    return checkpoint;
  }

  /**
   * Finds tasks left in `running` state after an unexpected shutdown/crash,
   * inspects their checkpoint history and retry budget, and transitions them
   * to `pending` (resumable) or `failed` (attempts exhausted).
   */
  public async recoverInterruptedTasks(
    policyMaxAttempts?: number,
    planIdFilter?: string,
  ): Promise<InterruptedRecoveryReport> {
    const runningTasks = await this.listTasks({ status: 'running', planId: planIdFilter });
    const requeuedTasks: AgentTask[] = [];
    const exhaustedTasks: AgentTask[] = [];
    const latestCheckpoints: Record<string, TaskCheckpoint | null> = {};

    for (const task of runningTasks) {
      const latestCheckpoint = await this.checkpoints.getLatestCheckpoint(task.id);
      latestCheckpoints[task.id] = latestCheckpoint;

      const effectiveMaxAttempts =
        policyMaxAttempts !== undefined
          ? Math.min(task.maxAttempts, policyMaxAttempts)
          : task.maxAttempts;

      if (task.attempts < effectiveMaxAttempts) {
        const recovered = await this.transitionTask(task.id, 'pending', {
          allowInterruptedRecovery: true,
          lastCheckpointId: latestCheckpoint?.id ?? task.lastCheckpointId,
          lastError: `Recovered from interrupted execution on attempt ${task.attempts}`,
        });
        requeuedTasks.push(recovered);
      } else {
        const failed = await this.transitionTask(task.id, 'failed', {
          lastCheckpointId: latestCheckpoint?.id ?? task.lastCheckpointId,
          lastError: `Interrupted during execution and exhausted max attempts (${task.attempts}/${effectiveMaxAttempts})`,
        });
        exhaustedTasks.push(failed);
      }
    }

    return {
      requeuedTasks,
      exhaustedTasks,
      latestCheckpoints,
    };
  }

  private resolveTaskPath(taskId: string): string {
    return ensureSafeSubpath(this.paths.tasksDir, `${taskId}.json`);
  }

  private parseTask(raw: string, filePath: string): AgentTask {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Invalid JSON in task state file',
        recoveryHint: 'Repair malformed JSON in .ape/state/tasks/ or restore from backup.',
        cause: err,
      });
    }
    const validated = AgentTaskSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Task schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Ensure task state file conforms to AgentTaskSchema.',
      });
    }
    return validated.data;
  }

  private validateId(value: string, label: string): string {
    const parsed = SafeIdentifierSchema.safeParse(value);
    if (!parsed.success) {
      throw new ValidationError(`Invalid ${label} "${value}"`, {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }
}
