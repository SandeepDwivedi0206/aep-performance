import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { AgentExecutor, AgentRegistry, AgentReservation } from '@ape/agents';
import type { LocalMemoryManager } from '@ape/memory';
import type { PolicyEngine } from '@ape/policy';
import {
  AgentResultSchema,
  ApeError,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  ExecutionSummarySchema,
  InvalidStateTransitionError,
  ObjectiveCompletionRequirementsSchema,
  OrchestrationPlanSchema,
  OrchestrationRecordSchema,
  PolicyViolationError,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  canonicalJsonStringify,
  createSilentLogger,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AgentCapability,
  type AgentContext,
  type AgentTask,
  type ApePaths,
  type ConflictRecord,
  type ExecutionSummary,
  type ObjectiveCompletionRequirements,
  type OrchestrationEvent,
  type OrchestrationPlan,
  type OrchestrationRecord,
  type SharedContextDocument,
  type StructuredLogger,
  type TaskTimeoutAudit,
  type ValidatedAgentResult,
} from '@ape/shared';
import {
  ConflictResolutionService,
  type ConflictVerificationRequest,
} from '../conflict/conflict-resolution-service.js';
import { SharedContextService } from '../context/shared-context-service.js';
import { OrchestrationEventStore } from '../events/event-store.js';
import { evaluateObjectiveCompletion } from '../planner/completion-evaluator.js';
import { computePlanFingerprint } from '../planner/deterministic-planner.js';
import type { PlanTaskBlueprint, PlannerAdapter } from '../planner/planner-adapter.js';
import type {
  InterruptedRecoveryReport,
  TaskStateManager,
} from '../recovery/task-state-manager.js';
import { TaskGraph } from '../task-graph/task-graph.js';

export interface RunObjectiveRequest {
  readonly orchestrationId?: string;
  readonly objective: string;
  readonly applicationId?: string;
  readonly environment?: string;
  readonly targetUrl?: string;
  readonly initialFacts?: Record<string, unknown>;
  readonly completionRequirements?: ObjectiveCompletionRequirements;
  readonly requestedCapabilities?: readonly string[];
  readonly parallelCapabilities?: readonly (readonly string[])[];
  readonly taskBlueprints?: readonly PlanTaskBlueprint[];
  readonly extraAllowedDomains?: readonly string[];
  readonly maxReplans?: number;
  readonly maxDurationMs?: number;
  readonly recoverInterruptedFirst?: boolean;
}

export interface ResumeOrchestrationOptions {
  readonly approvedBy?: string;
  readonly approveTaskIds?: readonly string[];
  readonly extraAllowedDomains?: readonly string[];
  readonly maxReplans?: number;
  readonly maxDurationMs?: number;
}

export interface OrchestrationRunReport {
  readonly orchestration: OrchestrationRecord;
  readonly execution: ExecutionSummary;
  readonly plan: OrchestrationPlan;
  readonly tasks: AgentTask[];
  readonly resultsByTaskId: Record<string, ValidatedAgentResult>;
  readonly sharedContext: SharedContextDocument | null;
  readonly conflicts: ConflictRecord[];
  readonly events: OrchestrationEvent[];
}

export interface OrchestrationInspection {
  readonly orchestration: OrchestrationRecord;
  readonly plan: OrchestrationPlan;
  readonly tasks: AgentTask[];
  readonly sharedContext: SharedContextDocument | null;
  readonly conflicts: ConflictRecord[];
  readonly events: OrchestrationEvent[];
}

export interface MasterSupervisorDependencies {
  readonly workspaceRoot: string;
  readonly planner: PlannerAdapter;
  readonly agentRegistry: AgentRegistry;
  readonly agentExecutor: AgentExecutor;
  readonly taskStateManager: TaskStateManager;
  readonly memoryManager: LocalMemoryManager;
  readonly policyEngine: PolicyEngine;
  readonly eventStore?: OrchestrationEventStore;
  readonly sharedContextService?: SharedContextService;
  readonly conflictService?: ConflictResolutionService;
  readonly logger?: StructuredLogger;
}

export class MasterSupervisor {
  private readonly paths: ApePaths;
  private readonly planner: PlannerAdapter;
  private readonly agentRegistry: AgentRegistry;
  private readonly agentExecutor: AgentExecutor;
  private readonly taskStateManager: TaskStateManager;
  private readonly memoryManager: LocalMemoryManager;
  private readonly policyEngine: PolicyEngine;
  private readonly eventStore: OrchestrationEventStore;
  private readonly sharedContextService: SharedContextService;
  private readonly conflictService: ConflictResolutionService;
  private readonly logger: StructuredLogger;
  private readonly activeAbortControllers = new Map<string, Set<AbortController>>();
  private readonly activeInFlightPromises = new Map<string, Set<Promise<unknown>>>();
  private readonly cancelledOrchestrations = new Set<string>();
  private readonly cancelEventClaimed = new Set<string>();
  private readonly activeCancelPromises = new Map<string, Promise<OrchestrationRecord>>();

  public constructor(deps: MasterSupervisorDependencies) {
    this.paths = resolveApePaths(deps.workspaceRoot);
    this.planner = deps.planner;
    this.agentRegistry = deps.agentRegistry;
    this.agentExecutor = deps.agentExecutor;
    this.taskStateManager = deps.taskStateManager;
    this.memoryManager = deps.memoryManager;
    this.policyEngine = deps.policyEngine;
    this.eventStore = deps.eventStore ?? new OrchestrationEventStore(deps.workspaceRoot);
    this.sharedContextService =
      deps.sharedContextService ?? new SharedContextService(deps.workspaceRoot);
    this.conflictService =
      deps.conflictService ?? new ConflictResolutionService(deps.workspaceRoot);
    this.logger = deps.logger ?? createSilentLogger({ component: 'MasterSupervisor' });
  }

  public getEventStore(): OrchestrationEventStore {
    return this.eventStore;
  }

  public getSharedContextService(): SharedContextService {
    return this.sharedContextService;
  }

  public getConflictService(): ConflictResolutionService {
    return this.conflictService;
  }

  public async runObjective(request: RunObjectiveRequest): Promise<OrchestrationRunReport> {
    const orchestrationId = request.orchestrationId
      ? this.validateId(request.orchestrationId, 'orchestrationId')
      : `orch-${randomUUID().slice(0, 8)}`;
    const applicationId = request.applicationId
      ? this.validateId(request.applicationId, 'applicationId')
      : undefined;

    await this.taskStateManager.initialize();
    await this.memoryManager.initialize();

    const now = new Date().toISOString();

    await this.eventStore.record({
      orchestrationId,
      type: 'objective_received',
      details: {
        objective: request.objective,
        applicationId: applicationId ?? null,
        targetUrl: request.targetUrl ?? null,
      },
    });

    if (request.recoverInterruptedFirst) {
      const recovery = await this.taskStateManager.recoverInterruptedTasks(
        this.policyEngine.getConfig().maxTaskAttempts,
      );
      await this.recordRecoveryEvents(orchestrationId, recovery, request.environment);
    }

    const availableCapabilities = this.collectAvailableCapabilities();
    const existingMemory = await this.memoryManager.search({
      applicationId,
    });

    const contextDoc = await this.sharedContextService.createContext({
      orchestrationId,
      parentObjective: request.objective,
      applicationId,
      environment: request.environment,
      initialFacts: request.initialFacts,
      seedMemoryRecords: existingMemory,
    });

    let plan = await this.planner.createPlan({
      orchestrationId,
      objective: request.objective,
      applicationId,
      environment: request.environment,
      targetUrl: request.targetUrl,
      completionRequirements: request.completionRequirements,
      requestedCapabilities: request.requestedCapabilities,
      parallelCapabilities: request.parallelCapabilities,
      taskBlueprints: request.taskBlueprints,
      availableCapabilities,
      existingMemory,
    });

    const parsedCompletionRequirements = request.completionRequirements
      ? ObjectiveCompletionRequirementsSchema.parse(request.completionRequirements)
      : undefined;

    // Validate planner output BEFORE computing plan fingerprint or accessing plan.tasks
    this.validateAndCheckPlan(plan);

    const initialFingerprint = computePlanFingerprint(plan.tasks, plan.objective);
    plan = {
      ...plan,
      orchestrationId,
      environment: plan.environment ?? request.environment,
      completionRequirements: plan.completionRequirements ?? parsedCompletionRequirements,
      status: 'executing',
      revisionFingerprints:
        (plan.revisionFingerprints?.length ?? 0) > 0
          ? plan.revisionFingerprints
          : [initialFingerprint],
      updatedAt: now,
    };

    this.validateAndCheckPlan(plan);
    await this.persistPlan(plan);

    await this.eventStore.record({
      orchestrationId,
      type: 'plan_created',
      details: {
        planId: plan.id,
        plannerId: plan.plannerId,
        taskCount: plan.tasks.length,
      },
    });

    const orchRecord: OrchestrationRecord = OrchestrationRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: orchestrationId,
      planId: plan.id,
      objective: request.objective,
      applicationId: request.applicationId,
      environment: request.environment,
      targetUrl: request.targetUrl,
      completionRequirements: plan.completionRequirements,
      status: 'running',
      contextVersion: contextDoc.version,
      replanCount: 0,
      conflictIds: [],
      pendingApprovalTaskIds: [],
      extraAllowedDomains: [...(request.extraAllowedDomains ?? [])],
      startedAt: now,
      updatedAt: now,
    });
    await this.persistOrchestrationRecord(orchRecord);

    for (const plannedTask of plan.tasks) {
      const resolvedTimeout = this.resolvePlannedTaskTimeout(plannedTask);
      const created = await this.taskStateManager.createTask({
        id: plannedTask.id,
        planId: plan.id,
        orchestrationId,
        applicationId: plannedTask.applicationId ?? request.applicationId,
        title: plannedTask.title,
        description: plannedTask.description,
        requiredCapability: plannedTask.requiredCapability,
        assignedAgentId: plannedTask.assignedAgentId,
        preferredSpecialization: plannedTask.preferredSpecialization,
        actionType: plannedTask.actionType,
        targetUrl: plannedTask.targetUrl,
        readOnly: plannedTask.readOnly,
        requiresApproval: plannedTask.requiresApproval,
        approvedBy: plannedTask.approvedBy,
        delegationDepth: plannedTask.delegationDepth,
        parentTaskId: plannedTask.parentTaskId,
        priority: plannedTask.priority,
        dependencies: plannedTask.dependencies,
        input: plannedTask.input,
        maxAttempts: Math.min(
          plannedTask.maxAttempts,
          this.policyEngine.getConfig().maxTaskAttempts,
        ),
        timeoutMs: resolvedTimeout.timeoutMs,
        timeoutAudit: resolvedTimeout.timeoutAudit,
      });

      await this.eventStore.record({
        orchestrationId,
        taskId: created.id,
        type: 'task_created',
        details: {
          requiredCapability: created.requiredCapability,
          priority: created.priority,
          dependencies: created.dependencies.map((d) => d.taskId),
          delegationDepth: created.delegationDepth,
          plannedTimeoutMs: resolvedTimeout.timeoutAudit.plannedTimeoutMs,
          effectiveTimeoutMs: resolvedTimeout.timeoutAudit.effectiveTimeoutMs,
          policyCeilingMs: resolvedTimeout.timeoutAudit.policyCeilingMs,
          timeoutSource: resolvedTimeout.timeoutAudit.source,
          clampedByPolicy: resolvedTimeout.timeoutAudit.clampedByPolicy,
        },
      });
    }

    return this.drivePlanExecution(orchRecord, plan, {
      environment: request.environment,
      extraAllowedDomains: [...(request.extraAllowedDomains ?? [])],
      maxReplans: this.policyEngine.getEffectiveMaxReplanIterations(request.maxReplans),
      maxDurationMs: this.policyEngine.getEffectiveMaxOrchestrationDurationMs(
        request.maxDurationMs,
      ),
    });
  }

  /**
   * Backward-compatible plan resume API from Sprint 0, enhanced with P1 orchestration tracking.
   */
  public async resumePlan(
    plan: OrchestrationPlan,
    options: { extraAllowedDomains?: string[]; maxReplans?: number; maxDurationMs?: number } = {},
  ): Promise<OrchestrationRunReport> {
    const validPlanId = this.validateId(plan.id, 'planId');
    const orchestrationId = plan.orchestrationId
      ? this.validateId(plan.orchestrationId, 'orchestrationId')
      : `orch-${validPlanId}`;

    await this.taskStateManager.initialize();
    await this.memoryManager.initialize();

    const recovery = await this.taskStateManager.recoverInterruptedTasks(
      this.policyEngine.getConfig().maxTaskAttempts,
      validPlanId,
    );

    const existingContext = await this.sharedContextService.getContext(orchestrationId);
    if (!existingContext) {
      await this.sharedContextService.createContext({
        orchestrationId,
        parentObjective: plan.objective,
        applicationId: plan.applicationId,
        environment: plan.environment,
      });
    }

    const existingRecord = await this.loadOrchestrationRecord(orchestrationId);
    const restoredEnvironment = existingRecord?.environment ?? plan.environment;
    await this.recordRecoveryEvents(orchestrationId, recovery, restoredEnvironment);

    const now = new Date().toISOString();
    const orchRecord: OrchestrationRecord =
      existingRecord ??
      OrchestrationRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: orchestrationId,
        planId: plan.id,
        objective: plan.objective,
        applicationId: plan.applicationId,
        environment: restoredEnvironment,
        completionRequirements: plan.completionRequirements,
        status: 'running',
        contextVersion: existingContext?.version ?? 1,
        replanCount: plan.replanCount,
        conflictIds: [],
        pendingApprovalTaskIds: [],
        extraAllowedDomains: options.extraAllowedDomains ?? [],
        startedAt: plan.createdAt,
        updatedAt: now,
      });

    await this.persistOrchestrationRecord({ ...orchRecord, status: 'running', updatedAt: now });
    await this.persistPlan({ ...plan, orchestrationId, status: 'executing', updatedAt: now });

    return this.drivePlanExecution(
      orchRecord,
      { ...plan, orchestrationId, environment: restoredEnvironment },
      {
        environment: restoredEnvironment,
        extraAllowedDomains: options.extraAllowedDomains ?? orchRecord.extraAllowedDomains,
        maxReplans: this.policyEngine.getEffectiveMaxReplanIterations(options.maxReplans),
        maxDurationMs: this.policyEngine.getEffectiveMaxOrchestrationDurationMs(
          options.maxDurationMs,
        ),
      },
    );
  }

  /**
   * Resumes a paused or interrupted orchestration by ID, optionally recording human approval.
   */
  public async resumeOrchestration(
    orchestrationId: string,
    options: ResumeOrchestrationOptions = {},
  ): Promise<OrchestrationRunReport> {
    const validId = this.validateId(orchestrationId, 'orchestrationId');
    if (options.approveTaskIds) {
      for (const tid of options.approveTaskIds) {
        this.validateId(tid, 'taskId');
      }
    }

    await this.taskStateManager.initialize();
    await this.memoryManager.initialize();

    const record = await this.resolveOrchestrationOrPlanRecord(validId);
    if (!record) {
      throw new EntityNotFoundError('Orchestration', validId);
    }

    const plan = await this.loadPlan(record.planId);
    if (!plan) {
      throw new EntityNotFoundError('OrchestrationPlan', record.planId);
    }

    const restoredEnvironment = record.environment ?? plan.environment;
    const recovery = await this.taskStateManager.recoverInterruptedTasks(
      this.policyEngine.getConfig().maxTaskAttempts,
      plan.id,
    );
    await this.recordRecoveryEvents(record.id, recovery, restoredEnvironment);

    if (options.approvedBy) {
      const planTasks = await this.taskStateManager.listTasks({ planId: plan.id });
      const targetFilter = options.approveTaskIds ? new Set(options.approveTaskIds) : undefined;

      for (const t of planTasks) {
        if (t.status === 'needs_approval' && (!targetFilter || targetFilter.has(t.id))) {
          await this.taskStateManager.approveTask(t.id, options.approvedBy);
          await this.eventStore.record({
            orchestrationId: record.id,
            taskId: t.id,
            type: 'approval_received',
            details: { approvedBy: options.approvedBy },
          });
        }
      }
    }

    const updatedRecord: OrchestrationRecord = {
      ...record,
      environment: restoredEnvironment,
      status: 'running',
      updatedAt: new Date().toISOString(),
    };
    await this.persistOrchestrationRecord(updatedRecord);

    const restoredPlan: OrchestrationPlan = {
      ...plan,
      environment: restoredEnvironment,
      completionRequirements: plan.completionRequirements ?? record.completionRequirements,
    };

    return this.drivePlanExecution(updatedRecord, restoredPlan, {
      environment: restoredEnvironment,
      extraAllowedDomains: [
        ...new Set([...record.extraAllowedDomains, ...(options.extraAllowedDomains ?? [])]),
      ],
      maxReplans: this.policyEngine.getEffectiveMaxReplanIterations(options.maxReplans),
      maxDurationMs: this.policyEngine.getEffectiveMaxOrchestrationDurationMs(
        options.maxDurationMs,
      ),
    });
  }

  public async cancelOrchestration(
    orchestrationId: string,
    reason = 'Cancelled by operator',
  ): Promise<OrchestrationRecord> {
    const validId = this.validateId(orchestrationId, 'orchestrationId');
    const record = await this.resolveOrchestrationOrPlanRecord(validId);
    if (!record) {
      throw new EntityNotFoundError('Orchestration', validId);
    }

    const existingCancel = this.activeCancelPromises.get(record.id);
    if (existingCancel) {
      return existingCancel;
    }

    const cancelPromise = (async (): Promise<OrchestrationRecord> => {
      // Mark cancelled immediately so drivePlanExecution launches no further tasks
      this.cancelledOrchestrations.add(record.id);

      // Abort any in-flight tasks belonging to this orchestration so reservations release immediately
      const controllers = this.activeAbortControllers.get(record.id);
      if (controllers) {
        for (const ctrl of controllers) {
          ctrl.abort(new Error(reason));
        }
      }

      // Wait for all active in-flight task promises to settle and release their agent reservations
      const inFlightSet = this.activeInFlightPromises.get(record.id);
      if (inFlightSet && inFlightSet.size > 0) {
        await Promise.allSettled([...inFlightSet]);
      }

      await this.cancelRemainingTasksIdempotently(record.planId, reason);

      const latestRecord = (await this.loadOrchestrationRecord(record.id)) ?? record;
      if (latestRecord.status === 'cancelled') {
        await this.recordObjectiveCancelledOnce(record.id, { reason });
        return latestRecord;
      }

      const now = new Date().toISOString();
      const updated: OrchestrationRecord = {
        ...latestRecord,
        status: 'cancelled',
        completionSummary: latestRecord.completionSummary ?? reason,
        updatedAt: now,
        completedAt: latestRecord.completedAt ?? now,
      };
      await this.persistOrchestrationRecord(updated);
      await this.recordObjectiveCancelledOnce(record.id, { reason });

      return updated;
    })();

    this.activeCancelPromises.set(record.id, cancelPromise);
    try {
      return await cancelPromise;
    } finally {
      if (this.activeCancelPromises.get(record.id) === cancelPromise) {
        this.activeCancelPromises.delete(record.id);
      }
    }
  }

  private async cancelRemainingTasksIdempotently(planId: string, reason: string): Promise<void> {
    const tasks = await this.taskStateManager.listTasks({ planId });
    for (const task of tasks) {
      const latest = await this.taskStateManager.getTask(task.id);
      if (
        latest &&
        (latest.status === 'pending' ||
          latest.status === 'running' ||
          latest.status === 'blocked' ||
          latest.status === 'needs_approval')
      ) {
        try {
          await this.taskStateManager.transitionTask(latest.id, 'cancelled', {
            lastError: reason,
          });
        } catch (err) {
          // Idempotent tolerance when a concurrent cancellation handler already transitioned the task
          if (!(err instanceof InvalidStateTransitionError)) {
            throw err;
          }
        }
      }
    }
  }

  private async recordObjectiveCancelledOnce(
    orchestrationId: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    if (this.cancelEventClaimed.has(orchestrationId)) {
      return;
    }
    this.cancelEventClaimed.add(orchestrationId);
    const existingCancelEvents = await this.eventStore.list(orchestrationId, {
      type: 'objective_cancelled',
    });
    if (existingCancelEvents.length > 0) {
      return;
    }
    await this.eventStore.record({
      orchestrationId,
      type: 'objective_cancelled',
      details,
    });
  }

  /**
   * Explicitly opens a new re-verification round for an existing conflict, spawns a brand-new
   * verification task ID, preserves prior resolution history, and drives execution to completion.
   */
  public async requestConflictReverification(params: {
    orchestrationId: string;
    conflictId: string;
    reason: string;
    extraAllowedDomains?: readonly string[];
    maxReplans?: number;
    maxDurationMs?: number;
  }): Promise<OrchestrationRunReport> {
    const validOrchId = this.validateId(params.orchestrationId, 'orchestrationId');
    const validConflictId = this.validateId(params.conflictId, 'conflictId');

    await this.taskStateManager.initialize();
    await this.memoryManager.initialize();

    const record = await this.resolveOrchestrationOrPlanRecord(validOrchId);
    if (!record) {
      throw new EntityNotFoundError('Orchestration', validOrchId);
    }

    const plan = await this.loadPlan(record.planId);
    if (!plan) {
      throw new EntityNotFoundError('OrchestrationPlan', record.planId);
    }

    const verificationCapability = this.findAvailableVerificationCapability();
    if (!verificationCapability) {
      throw new ValidationError(
        `Cannot initiate explicit re-verification for conflict "${validConflictId}": no verification capability is available`,
        { orchestrationId: record.id, conflictId: validConflictId },
      );
    }

    const { conflict, verificationRequest } = await this.conflictService.requestReverification({
      orchestrationId: record.id,
      conflictId: validConflictId,
      reason: params.reason,
      verificationCapability,
    });

    const round = verificationRequest.reverificationRound ?? 1;
    const newTaskId = `${plan.id}-reverify-${round}-${randomUUID().slice(0, 6)}`;
    const cap = this.collectAvailableCapabilities().find((c) => c.id === verificationCapability);

    const created = await this.taskStateManager.createTask({
      id: newTaskId,
      planId: plan.id,
      orchestrationId: record.id,
      applicationId: plan.applicationId,
      title: `Re-verify conflicting finding: ${conflict.subject} (${conflict.attribute}) [round ${round}]`,
      description: `Explicit re-verification for conflict "${conflict.id}": ${params.reason}`,
      requiredCapability: verificationCapability,
      actionType: cap?.readOnly === false ? 'mutate_data' : 'read_only_discovery',
      targetUrl: record.targetUrl,
      readOnly: cap?.readOnly ?? true,
      requiresApproval: cap?.requiresApproval ?? false,
      delegationDepth: 1,
      priority: 10,
      dependencies: [],
      input: {
        conflictId: conflict.id,
        subject: conflict.subject,
        attribute: conflict.attribute,
        competingValues: verificationRequest.competingValues,
        reverificationRound: round,
        reverificationReason: params.reason,
      },
      maxAttempts: Math.min(3, this.policyEngine.getConfig().maxTaskAttempts),
      ...this.resolveTaskTimeoutForCapability(
        verificationCapability,
        'read_only_discovery',
        this.agentRegistry
          .listAgents()
          .find((a) => a.definition.capabilities.some((c) => c.id === verificationCapability))
          ?.definition.defaultTimeoutMs,
      ),
    });

    await this.conflictService.attachVerificationTask(record.id, conflict.id, created.id);

    await this.eventStore.record({
      orchestrationId: record.id,
      taskId: created.id,
      type: 'task_created',
      details: {
        conflictId: conflict.id,
        reverificationRound: round,
        requiredCapability: created.requiredCapability,
        reason: params.reason,
      },
    });

    const allTasks = await this.taskStateManager.listTasks({ planId: plan.id });
    const now = new Date().toISOString();
    const updatedPlan: OrchestrationPlan = OrchestrationPlanSchema.parse({
      ...plan,
      status: 'executing',
      tasks: allTasks,
      replanCount: plan.replanCount + 1,
      revisionFingerprints: [
        ...(plan.revisionFingerprints ?? []),
        computePlanFingerprint(allTasks, plan.objective),
      ],
      notes: [
        ...plan.notes,
        `Explicit re-verification round #${round} opened for conflict "${conflict.id}" (task="${created.id}"): ${params.reason}`,
      ],
      updatedAt: now,
    });
    await this.persistPlan(updatedPlan);

    await this.eventStore.record({
      orchestrationId: record.id,
      taskId: created.id,
      type: 'plan_revised',
      details: {
        accepted: true,
        replanCount: updatedPlan.replanCount,
        addedTaskIds: [created.id],
        reverificationForConflictId: conflict.id,
      },
    });

    const restoredEnvironment = record.environment ?? plan.environment;
    const runningRecord: OrchestrationRecord = {
      ...record,
      environment: restoredEnvironment,
      status: 'running',
      updatedAt: now,
    };
    await this.persistOrchestrationRecord(runningRecord);

    return this.drivePlanExecution(runningRecord, updatedPlan, {
      environment: restoredEnvironment,
      extraAllowedDomains: [
        ...new Set([...record.extraAllowedDomains, ...(params.extraAllowedDomains ?? [])]),
      ],
      maxReplans: this.policyEngine.getEffectiveMaxReplanIterations(params.maxReplans),
      maxDurationMs: this.policyEngine.getEffectiveMaxOrchestrationDurationMs(params.maxDurationMs),
    });
  }

  public async getOrchestrationState(
    orchestrationIdOrPlanId: string,
  ): Promise<OrchestrationInspection | null> {
    const validId = this.validateId(orchestrationIdOrPlanId, 'orchestrationId');
    const record = await this.resolveOrchestrationOrPlanRecord(validId);
    if (!record) {
      return null;
    }
    const plan = await this.loadPlan(record.planId);
    if (!plan) {
      return null;
    }
    const tasks = await this.taskStateManager.listTasks({ planId: plan.id });
    const sharedContext = await this.sharedContextService.getContext(record.id);
    const conflicts = await this.conflictService.listConflicts(record.id);
    const events = await this.eventStore.list(record.id);

    return {
      orchestration: record,
      plan: { ...plan, tasks },
      tasks,
      sharedContext,
      conflicts,
      events,
    };
  }

  public async listOrchestrations(): Promise<OrchestrationRecord[]> {
    let files: string[];
    try {
      const entries = await readdir(this.paths.executionsDir, { withFileTypes: true });
      files = entries
        .filter((e) => e.isFile() && e.name.startsWith('orch-') && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const records: OrchestrationRecord[] = [];
    for (const file of files) {
      const fullPath = ensureSafeSubpath(this.paths.executionsDir, file);
      const raw = await safeReadText(fullPath);
      if (raw !== null) {
        const parsed = OrchestrationRecordSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          records.push(parsed.data);
        }
      }
    }
    return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  private async drivePlanExecution(
    initialRecord: OrchestrationRecord,
    initialPlan: OrchestrationPlan,
    options: {
      environment?: string;
      extraAllowedDomains: string[];
      maxReplans: number;
      maxDurationMs: number;
    },
  ): Promise<OrchestrationRunReport> {
    let plan = initialPlan;
    const orchestrationId = initialRecord.id;
    const executionId = `exec-${plan.id}-${randomUUID().slice(0, 6)}`;
    const runStartedMs = Date.now();
    const runStartedIso = new Date().toISOString();
    const resultsByTaskId: Record<string, ValidatedAgentResult> = {};
    const maxConcurrent = this.policyEngine.getConfig().delegationLimits.maxConcurrentTasks;
    let durationExceededError: string | undefined;

    type InFlightEntry = {
      readonly taskId: string;
      readonly outcome: { task: AgentTask; result: ValidatedAgentResult } | null;
    };
    const inFlight = new Map<string, Promise<InFlightEntry>>();
    let trackedInFlight = this.activeInFlightPromises.get(orchestrationId);
    if (!trackedInFlight) {
      trackedInFlight = new Set();
      this.activeInFlightPromises.set(orchestrationId, trackedInFlight);
    }

    try {
      while (true) {
        if (this.cancelledOrchestrations.has(orchestrationId)) {
          if (inFlight.size > 0) {
            await Promise.allSettled(inFlight.values());
            inFlight.clear();
          }
          break;
        }

        try {
          this.policyEngine.assertOrchestrationDurationAllowed(runStartedMs, options.maxDurationMs);
        } catch (err) {
          durationExceededError = err instanceof Error ? err.message : String(err);
          const activeCtrls = this.activeAbortControllers.get(orchestrationId);
          if (activeCtrls) {
            for (const ctrl of activeCtrls) {
              ctrl.abort(new Error(durationExceededError));
            }
          }
          if (inFlight.size > 0) {
            await Promise.allSettled(inFlight.values());
            inFlight.clear();
          }
          const remaining = await this.taskStateManager.listTasks({ planId: plan.id });
          for (const t of remaining) {
            if (t.status === 'pending' || t.status === 'blocked' || t.status === 'running') {
              await this.taskStateManager.transitionTask(t.id, 'failed', {
                lastError: durationExceededError,
              });
            }
          }
          break;
        }

        const currentTasks = await this.taskStateManager.listTasks({ planId: plan.id });
        const evaluation = TaskGraph.evaluate(currentTasks);

        // 1. Unblock tasks whose prerequisite investigations or approvals are now satisfied
        for (const unblocked of evaluation.unblockableTasks) {
          await this.taskStateManager.transitionTask(unblocked.task.id, 'pending', {
            blockedReasonType: null,
            lastError: undefined,
          });
          await this.eventStore.record({
            orchestrationId,
            taskId: unblocked.task.id,
            type: 'task_unblocked',
            details: { resolvedDependencyIds: unblocked.resolvedDependencyIds },
          });
        }

        // 2. Fail tasks whose prerequisite recovery investigation failed
        for (const failedInv of evaluation.failedInvestigationTasks) {
          await this.taskStateManager.transitionTask(failedInv.task.id, 'failed', {
            lastError: failedInv.reason,
          });
        }

        // 3. Propagate upstream cancellations
        for (const cancelled of evaluation.newlyCancelled) {
          await this.taskStateManager.transitionTask(cancelled.task.id, 'cancelled', {
            lastError: cancelled.reason,
          });
        }

        // 4. Transition pending tasks whose upstream must_complete dependencies failed or blocked
        for (const blocked of evaluation.newlyBlocked) {
          await this.taskStateManager.transitionTask(blocked.task.id, 'blocked', {
            blockedReasonType: 'upstream_dependency',
            lastError: blocked.reason,
          });
          this.logger.warn('Marked downstream task as blocked', {
            taskId: blocked.task.id,
            blockingTaskIds: blocked.blockingTaskIds,
          });
        }

        if (
          evaluation.unblockableTasks.length > 0 ||
          evaluation.failedInvestigationTasks.length > 0 ||
          evaluation.newlyCancelled.length > 0 ||
          evaluation.newlyBlocked.length > 0
        ) {
          continue;
        }

        const candidateEligible = evaluation.eligibleTasks.filter(
          (t) => !inFlight.has(t.id) && !t.dependencies.some((dep) => inFlight.has(dep.taskId)),
        );
        const availableConcurrencySlots = Math.max(0, maxConcurrent - inFlight.size);

        // Atomically select & reserve slots synchronously across all eligible tasks up to maxConcurrent
        const deferredBusyTasks: AgentTask[] = [];
        const blockedNoAgentTasks: AgentTask[] = [];
        let launchedNow = 0;

        for (const task of candidateEligible) {
          if (launchedNow >= availableConcurrencySlots) {
            break;
          }
          const reservation = this.agentRegistry.selectAndReserveBestAgent(task);
          if (reservation) {
            launchedNow += 1;
            const runPromise: Promise<InFlightEntry> = this.dispatchSingleTask(
              orchestrationId,
              task,
              reservation,
              plan,
              currentTasks,
              options.extraAllowedDomains,
              options.environment,
            ).then((outcome) => ({ taskId: task.id, outcome }));
            trackedInFlight.add(runPromise);
            const cleanupTracked = (): void => {
              trackedInFlight?.delete(runPromise);
            };
            runPromise.then(cleanupTracked, cleanupTracked);
            inFlight.set(task.id, runPromise);
          } else {
            const capStatus = this.agentRegistry.getCapabilityAvailabilityStatus(task);
            if (capStatus === 'all_busy') {
              deferredBusyTasks.push(task);
            } else {
              blockedNoAgentTasks.push(task);
            }
          }
        }

        for (const task of blockedNoAgentTasks) {
          await this.taskStateManager.transitionTask(task.id, 'blocked', {
            blockedReasonType: 'no_capable_agent',
            lastError: `No available registered agent supports capability "${task.requiredCapability}"`,
          });
          await this.eventStore.record({
            orchestrationId,
            taskId: task.id,
            type: 'blocker_detected',
            details: {
              reason: `No available agent for capability "${task.requiredCapability}"`,
            },
          });
        }

        if (inFlight.size === 0) {
          if (deferredBusyTasks.length > 0) {
            // No in-flight tasks in this orchestration will release slots -> agents are externally busy
            for (const task of deferredBusyTasks) {
              await this.taskStateManager.transitionTask(task.id, 'blocked', {
                blockedReasonType: 'no_capable_agent',
                lastError: `All registered agents supporting capability "${task.requiredCapability}" are currently busy`,
              });
              await this.eventStore.record({
                orchestrationId,
                taskId: task.id,
                type: 'blocker_detected',
                details: {
                  reason: `All agents for capability "${task.requiredCapability}" are busy`,
                },
              });
            }
            continue;
          }
          if (blockedNoAgentTasks.length > 0) {
            continue;
          }
          break;
        }

        const settled = await Promise.race(inFlight.values());
        inFlight.delete(settled.taskId);

        if (!settled.outcome) {
          continue;
        }

        const { task: finishedTask, result } = settled.outcome;
        resultsByTaskId[finishedTask.id] = result;

        // 1. Validate evidence uniqueness & quarantine collisions BEFORE conflict evaluation
        //    so quarantined/forged evidence payloads can never contribute to conflict scoring.
        const evidenceIngestion = await this.sharedContextService.ingestTaskEvidence({
          orchestrationId,
          task: finishedTask,
          result,
        });

        for (const collision of evidenceIngestion.quarantinedCollisions) {
          await this.eventStore.record({
            orchestrationId,
            taskId: finishedTask.id,
            type: 'evidence_collision',
            details: {
              existingEvidenceId: collision.existingEvidenceId,
              incomingTaskId: collision.incomingTaskId,
              incomingAgentId: collision.incomingAgentId,
              reason: collision.reason,
            },
          });
        }

        // 2. Evaluate findings for contradictions using ONLY accepted evidence & authoritative fact guards
        const verificationCapability = this.findAvailableVerificationCapability();
        const conflictOutcome = await this.conflictService.evaluateResultFindings({
          orchestrationId,
          task: finishedTask,
          result,
          targetEnvironment: options.environment,
          verificationCapability,
          acceptedEvidence: evidenceIngestion.acceptedEvidence,
          authoritativeFacts: evidenceIngestion.authoritativeFacts,
        });

        // 3. Enrich controlled shared context with conflict awareness (disputed/authoritative lifecycle)
        const updatedContext = await this.sharedContextService.enrichFromTaskResult({
          orchestrationId,
          task: finishedTask,
          result,
          unresolvedConflicts: conflictOutcome.unresolvedConflicts,
          resolvedConflicts: conflictOutcome.resolvedConflicts,
        });
        await this.eventStore.record({
          orchestrationId,
          taskId: finishedTask.id,
          type: 'context_updated',
          details: {
            contextVersion: updatedContext.version,
            findingsAdded: result.findings.length,
            evidenceAdded: evidenceIngestion.acceptedEvidence.length,
            quarantinedEvidenceCount: updatedContext.quarantinedEvidence.length,
          },
        });

        for (const detected of conflictOutcome.detectedConflicts) {
          await this.eventStore.record({
            orchestrationId,
            taskId: finishedTask.id,
            type: 'conflict_detected',
            details: {
              conflictId: detected.id,
              subject: detected.subject,
              attribute: detected.attribute,
              status: detected.status,
              candidateCount: detected.competingCandidates.length,
            },
          });
        }

        for (const resolved of conflictOutcome.resolvedConflicts) {
          await this.sharedContextService.applyConflictResolution(orchestrationId, resolved);
          await this.eventStore.record({
            orchestrationId,
            taskId: finishedTask.id,
            type: 'conflict_resolved',
            details: {
              conflictId: resolved.id,
              subject: resolved.subject,
              attribute: resolved.attribute,
              method: resolved.resolution?.method ?? null,
              winningFindingId: resolved.resolution?.winningFindingId ?? null,
            },
          });
        }

        // 4. Check whether adaptive replanning is warranted (next actions, blockers/investigations, or conflict verification)
        const hasCollaborationTriggers =
          (result.status === 'completed' &&
            (result.recommendedNextActions.length > 0 ||
              (result.recommendedCapabilities?.length ?? 0) > 0 ||
              (result.investigationRequests?.length ?? 0) > 0)) ||
          (result.status === 'blocked' &&
            (result.blockers.some((b) => b.recoverable && Boolean(b.requiredCapability)) ||
              (result.missingInformation?.some((m) => Boolean(m.suggestedCapability)) ?? false) ||
              (result.investigationRequests?.length ?? 0) > 0)) ||
          (result.status === 'failed' && (result.investigationRequests?.length ?? 0) > 0) ||
          conflictOutcome.verificationRequests.length > 0;

        if (hasCollaborationTriggers) {
          plan = await this.tryApplyAdaptiveReplan({
            orchestrationId,
            currentPlan: plan,
            finishedTask,
            result,
            conflictVerificationRequests: conflictOutcome.verificationRequests,
            maxReplans: options.maxReplans,
          });
        }
      }
    } finally {
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
        inFlight.clear();
      }
      if (trackedInFlight.size === 0) {
        this.activeInFlightPromises.delete(orchestrationId);
      }
    }

    const wasCancelled = this.cancelledOrchestrations.has(orchestrationId);
    this.cancelledOrchestrations.delete(orchestrationId);

    if (wasCancelled) {
      await this.cancelRemainingTasksIdempotently(plan.id, 'Orchestration was cancelled.');
    }

    const finalTasks = await this.taskStateManager.listTasks({ planId: plan.id });
    const sharedContext = await this.sharedContextService.getContext(orchestrationId);
    const conflicts = await this.conflictService.listConflicts(orchestrationId);

    // Centralized objective completion governance: enforced even when custom PlannerAdapter omits
    // evaluateCompletion or attempts to mark an objective completed while mandatory criteria are unmet.
    const governanceDecision = evaluateObjectiveCompletion({
      plan,
      tasks: finalTasks,
      conflicts,
      sharedContext,
    });
    const plannerDecision = this.planner.evaluateCompletion
      ? await this.planner.evaluateCompletion({
          plan,
          tasks: finalTasks,
          conflicts,
          sharedContext,
        })
      : governanceDecision;

    const plannerClaimsCompleted =
      plannerDecision.isObjectiveSatisfied || plannerDecision.status === 'completed';
    const completionDecision =
      plannerClaimsCompleted && !governanceDecision.isObjectiveSatisfied
        ? governanceDecision
        : plannerDecision;

    const completedTaskIds = finalTasks.filter((t) => t.status === 'completed').map((t) => t.id);
    const pendingApprovalTaskIds = finalTasks
      .filter((t) => t.status === 'needs_approval')
      .map((t) => t.id);
    const blockedTaskIds = finalTasks
      .filter((t) => t.status === 'blocked' || t.status === 'needs_approval')
      .map((t) => t.id);
    const failedTaskIds = finalTasks.filter((t) => t.status === 'failed').map((t) => t.id);

    const orchStatus: OrchestrationRecord['status'] = durationExceededError
      ? 'failed'
      : wasCancelled
        ? 'cancelled'
        : completionDecision.status === 'continue'
          ? 'blocked'
          : completionDecision.status;

    const legacyExecutionStatus: ExecutionSummary['status'] =
      orchStatus === 'paused_for_approval' ? 'blocked' : orchStatus;

    const completedIso = new Date().toISOString();
    plan = {
      ...plan,
      tasks: finalTasks,
      status: orchStatus,
      updatedAt: completedIso,
    };
    await this.persistPlan(plan);

    const finalRecord: OrchestrationRecord = OrchestrationRecordSchema.parse({
      ...initialRecord,
      status: orchStatus,
      contextVersion: sharedContext?.version ?? 1,
      replanCount: plan.replanCount,
      conflictIds: conflicts.map((c) => c.id),
      pendingApprovalTaskIds,
      completionSummary:
        durationExceededError ??
        (wasCancelled ? 'Orchestration was cancelled.' : completionDecision.summary),
      updatedAt: completedIso,
      completedAt: orchStatus === 'paused_for_approval' ? undefined : completedIso,
    });
    await this.persistOrchestrationRecord(finalRecord);

    if (orchStatus === 'completed') {
      await this.eventStore.record({
        orchestrationId,
        type: 'objective_completed',
        details: {
          completedTaskCount: completedTaskIds.length,
          replanCount: plan.replanCount,
          summary: finalRecord.completionSummary,
        },
      });
    } else if (orchStatus === 'paused_for_approval') {
      await this.eventStore.record({
        orchestrationId,
        type: 'objective_paused',
        details: {
          pendingApprovalTaskIds,
          summary: finalRecord.completionSummary,
        },
      });
    } else if (orchStatus === 'cancelled') {
      await this.recordObjectiveCancelledOnce(orchestrationId, {
        summary: finalRecord.completionSummary,
      });
    } else {
      await this.eventStore.record({
        orchestrationId,
        type: 'objective_failed',
        details: {
          status: orchStatus,
          failedTaskIds,
          blockedTaskIds,
          summary: finalRecord.completionSummary,
        },
      });
    }

    const execution = ExecutionSummarySchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: executionId,
      orchestrationId,
      planId: plan.id,
      objective: plan.objective,
      applicationId: plan.applicationId,
      status: legacyExecutionStatus,
      completedTaskIds,
      blockedTaskIds,
      failedTaskIds,
      replanCount: plan.replanCount,
      startedAt: runStartedIso,
      completedAt: completedIso,
    });
    await this.persistExecutionSummary(execution);

    const events = await this.eventStore.list(orchestrationId);

    return {
      orchestration: finalRecord,
      execution,
      plan,
      tasks: finalTasks,
      resultsByTaskId,
      sharedContext,
      conflicts,
      events,
    };
  }

  private async tryApplyAdaptiveReplan(params: {
    orchestrationId: string;
    currentPlan: OrchestrationPlan;
    finishedTask: AgentTask;
    result: ValidatedAgentResult;
    conflictVerificationRequests: readonly ConflictVerificationRequest[];
    maxReplans: number;
  }): Promise<OrchestrationPlan> {
    if (params.currentPlan.replanCount >= params.maxReplans) {
      const note = `Skipped replan from "${params.finishedTask.id}": maxReplanIterations (${params.maxReplans}) reached.`;
      return {
        ...params.currentPlan,
        notes: [...params.currentPlan.notes, note],
      };
    }

    const refreshedTasks = await this.taskStateManager.listTasks({
      planId: params.currentPlan.id,
    });
    const existingById = new Map(refreshedTasks.map((t) => [t.id, t]));

    let candidatePlan: OrchestrationPlan;
    try {
      candidatePlan = await this.planner.replan({
        currentPlan: params.currentPlan,
        currentTasks: refreshedTasks,
        triggeringTask: params.finishedTask,
        triggeringResult: params.result,
        availableCapabilities: this.collectAvailableCapabilities(),
        conflictVerificationRequests: params.conflictVerificationRequests,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn('Rejected adaptive replan during planner revision', {
        taskId: params.finishedTask.id,
        reason,
      });
      await this.eventStore.record({
        orchestrationId: params.orchestrationId,
        taskId: params.finishedTask.id,
        type: 'plan_revised',
        details: {
          accepted: false,
          reason,
        },
      });
      return {
        ...params.currentPlan,
        notes: [...params.currentPlan.notes, `Rejected replan: ${reason}`],
      };
    }

    if (candidatePlan === params.currentPlan) {
      return params.currentPlan;
    }

    // Validate DAG and PolicyEngine governance limits FIRST (including cycle detection & terminal mutation guard)
    const canonicalDepsKey = (deps: readonly AgentTask['dependencies'][number][]) =>
      canonicalJsonStringify(
        [...deps]
          .map((d) => ({ taskId: d.taskId, type: d.type }))
          .sort((a, b) => a.taskId.localeCompare(b.taskId) || a.type.localeCompare(b.type)),
      );

    try {
      this.validateAndCheckPlan(candidatePlan);
      for (const plannedTask of candidatePlan.tasks) {
        const prior = existingById.get(plannedTask.id);
        if (
          prior &&
          (prior.status === 'completed' ||
            prior.status === 'failed' ||
            prior.status === 'cancelled') &&
          canonicalDepsKey(plannedTask.dependencies) !== canonicalDepsKey(prior.dependencies)
        ) {
          throw new ValidationError(
            `Replan attempted to mutate dependencies of terminal task "${prior.id}" (status="${prior.status}")`,
            { taskId: prior.id, status: prior.status },
          );
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn('Rejected adaptive replan due to governance/DAG policy', {
        taskId: params.finishedTask.id,
        reason,
      });
      await this.eventStore.record({
        orchestrationId: params.orchestrationId,
        taskId: params.finishedTask.id,
        type: 'plan_revised',
        details: {
          accepted: false,
          reason,
        },
      });
      return {
        ...params.currentPlan,
        notes: [...params.currentPlan.notes, `Rejected replan: ${reason}`],
      };
    }

    const nextFingerprint = computePlanFingerprint(candidatePlan.tasks, candidatePlan.objective);
    const knownFingerprints = new Set(params.currentPlan.revisionFingerprints ?? []);
    if (knownFingerprints.has(nextFingerprint)) {
      const dupNote = `Prevented duplicate/cyclic plan revision fingerprint (${nextFingerprint.slice(0, 12)}) from task "${params.finishedTask.id}".`;
      await this.eventStore.record({
        orchestrationId: params.orchestrationId,
        taskId: params.finishedTask.id,
        type: 'plan_revised',
        details: {
          accepted: false,
          reason: dupNote,
          fingerprint: nextFingerprint,
        },
      });
      return {
        ...params.currentPlan,
        notes: [...params.currentPlan.notes, dupNote],
      };
    }

    const addedTaskIds: string[] = [];
    for (const plannedTask of candidatePlan.tasks) {
      if (!existingById.has(plannedTask.id)) {
        const resolvedTimeout = this.resolvePlannedTaskTimeout(plannedTask);
        const created = await this.taskStateManager.createTask({
          id: plannedTask.id,
          planId: candidatePlan.id,
          orchestrationId: params.orchestrationId,
          applicationId: plannedTask.applicationId ?? candidatePlan.applicationId,
          title: plannedTask.title,
          description: plannedTask.description,
          requiredCapability: plannedTask.requiredCapability,
          assignedAgentId: plannedTask.assignedAgentId,
          preferredSpecialization: plannedTask.preferredSpecialization,
          actionType: plannedTask.actionType,
          targetUrl: plannedTask.targetUrl,
          readOnly: plannedTask.readOnly,
          requiresApproval: plannedTask.requiresApproval,
          delegationDepth: plannedTask.delegationDepth,
          parentTaskId: plannedTask.parentTaskId,
          priority: plannedTask.priority,
          dependencies: plannedTask.dependencies,
          input: plannedTask.input,
          maxAttempts: Math.min(
            plannedTask.maxAttempts,
            this.policyEngine.getConfig().maxTaskAttempts,
          ),
          timeoutMs: resolvedTimeout.timeoutMs,
          timeoutAudit: resolvedTimeout.timeoutAudit,
        });
        addedTaskIds.push(created.id);

        await this.eventStore.record({
          orchestrationId: params.orchestrationId,
          taskId: created.id,
          type: 'task_created',
          details: {
            parentTaskId: created.parentTaskId ?? null,
            requiredCapability: created.requiredCapability,
            delegationDepth: created.delegationDepth,
            plannedTimeoutMs: resolvedTimeout.timeoutAudit.plannedTimeoutMs,
            effectiveTimeoutMs: resolvedTimeout.timeoutAudit.effectiveTimeoutMs,
            policyCeilingMs: resolvedTimeout.timeoutAudit.policyCeilingMs,
            timeoutSource: resolvedTimeout.timeoutAudit.source,
            clampedByPolicy: resolvedTimeout.timeoutAudit.clampedByPolicy,
          },
        });

        const conflictId =
          typeof created.input['conflictId'] === 'string' ? created.input['conflictId'] : undefined;
        if (conflictId) {
          await this.conflictService.attachVerificationTask(
            params.orchestrationId,
            conflictId,
            created.id,
          );
        }
      } else {
        // Check if existing non-terminal task gained new prerequisite investigation dependencies
        const prior = existingById.get(plannedTask.id);
        if (prior && plannedTask.dependencies.length > prior.dependencies.length) {
          await this.taskStateManager.addDependencies(plannedTask.id, plannedTask.dependencies, {
            blockedReasonType: plannedTask.blockedReasonType ?? 'awaiting_investigation',
          });
        }
      }
    }

    const updatedWithFingerprint: OrchestrationPlan = {
      ...candidatePlan,
      revisionFingerprints: [...knownFingerprints, nextFingerprint],
    };

    await this.persistPlan(updatedWithFingerprint);
    await this.eventStore.record({
      orchestrationId: params.orchestrationId,
      taskId: params.finishedTask.id,
      type: 'plan_revised',
      details: {
        accepted: true,
        replanCount: updatedWithFingerprint.replanCount,
        addedTaskIds,
      },
    });

    return updatedWithFingerprint;
  }

  private async dispatchSingleTask(
    orchestrationId: string,
    task: AgentTask,
    reservation: AgentReservation,
    plan: OrchestrationPlan,
    allCurrentTasks: readonly AgentTask[],
    extraAllowedDomains: string[],
    environment?: string,
  ): Promise<{ task: AgentTask; result: ValidatedAgentResult } | null> {
    const selection = reservation.decision;
    const agentMeta = selection.agent;
    const abortController = new AbortController();
    let controllers = this.activeAbortControllers.get(orchestrationId);
    if (!controllers) {
      controllers = new Set();
      this.activeAbortControllers.set(orchestrationId, controllers);
    }
    controllers.add(abortController);

    try {
      await this.eventStore.record({
        orchestrationId,
        taskId: task.id,
        type: 'agent_selected',
        details: {
          agentId: agentMeta.definition.id,
          score: selection.score,
          reassignedFrom: selection.reassignedFrom,
          reservationId: reservation.reservationId,
        },
      });

      const policyDecision = this.policyEngine.evaluateTask(
        task,
        agentMeta.definition,
        extraAllowedDomains,
      );

      if (!policyDecision.allowed) {
        if (policyDecision.status === 'needs_approval') {
          await this.taskStateManager.transitionTask(task.id, 'needs_approval', {
            assignedAgentId: agentMeta.definition.id,
            lastError: policyDecision.reason,
          });
          await this.eventStore.record({
            orchestrationId,
            taskId: task.id,
            type: 'approval_requested',
            details: {
              agentId: agentMeta.definition.id,
              actionType: task.actionType,
              reason: policyDecision.reason,
            },
          });
        } else {
          await this.taskStateManager.transitionTask(task.id, 'failed', {
            assignedAgentId: agentMeta.definition.id,
            lastError: policyDecision.reason,
          });
        }
        return null;
      }

      const runningTask = await this.taskStateManager.transitionTask(task.id, 'running', {
        assignedAgentId: agentMeta.definition.id,
      });

      await this.eventStore.record({
        orchestrationId,
        taskId: runningTask.id,
        type: 'task_delegated',
        details: {
          agentId: agentMeta.definition.id,
          attempt: runningTask.attempts,
          delegationDepth: runningTask.delegationDepth,
          plannedTimeoutMs:
            runningTask.timeoutAudit?.plannedTimeoutMs ??
            policyDecision.plannedTimeoutMs ??
            runningTask.timeoutMs,
          effectiveTimeoutMs: policyDecision.effectiveTimeoutMs,
          timeoutSource: runningTask.timeoutAudit?.source ?? 'policy_default',
        },
      });

      const resumeCheckpoint = await this.taskStateManager
        .getCheckpointManager()
        .getLatestCheckpoint(task.id);

      const sharedContextView = await this.sharedContextService.buildControlledViewForTask(
        orchestrationId,
        runningTask,
        allCurrentTasks,
      );

      const context: AgentContext = {
        correlationId: `${plan.id}:${runningTask.id}:attempt-${runningTask.attempts}`,
        orchestrationId,
        planId: plan.id,
        applicationId: runningTask.applicationId ?? plan.applicationId,
        environment,
        readOnly: runningTask.readOnly,
        delegationDepth: runningTask.delegationDepth,
        attempt: runningTask.attempts,
        resumeCheckpoint: resumeCheckpoint ?? undefined,
        sharedContext: sharedContextView,
        memory: this.memoryManager.createAgentFacade({
          agentId: agentMeta.definition.id,
          taskId: runningTask.id,
          applicationId: runningTask.applicationId ?? plan.applicationId,
        }),
        checkpoints: {
          save: (stepName, state, progressPercent) =>
            this.taskStateManager.recordCheckpoint({
              taskId: runningTask.id,
              agentId: agentMeta.definition.id,
              attempt: runningTask.attempts,
              stepName,
              state,
              progressPercent,
            }),
        },
        logger: this.logger.child({
          orchestrationId,
          planId: plan.id,
          taskId: runningTask.id,
          agentId: agentMeta.definition.id,
          attempt: runningTask.attempts,
        }),
        abortSignal: abortController.signal,
      };

      const attemptStartedMs = Date.now();
      try {
        const rawResult = await this.agentExecutor.execute(
          agentMeta.definition.id,
          runningTask,
          context,
          { reservation },
        );
        const attemptActualDurationMs = Math.max(0, Date.now() - attemptStartedMs);

        // If orchestration was cancelled while the agent was finishing (e.g., agent ignored abortSignal),
        // transition idempotently to cancelled rather than mutating a cancelled task to completed.
        if (abortController.signal.aborted || this.cancelledOrchestrations.has(orchestrationId)) {
          const latest = await this.taskStateManager.getTask(runningTask.id);
          if (latest && latest.status === 'running') {
            try {
              await this.taskStateManager.transitionTask(runningTask.id, 'cancelled', {
                lastError: 'Cancelled while task was in flight',
                actualDurationMs: attemptActualDurationMs,
              });
            } catch (transitionErr) {
              if (!(transitionErr instanceof InvalidStateTransitionError)) {
                throw transitionErr;
              }
            }
          }
          return null;
        }

        const result = AgentResultSchema.parse(rawResult);
        const measuredDurationMs = Math.max(attemptActualDurationMs, result.timestamps.durationMs);
        await this.persistTaskResult(runningTask.id, runningTask.attempts, result);

        await this.eventStore.record({
          orchestrationId,
          taskId: runningTask.id,
          type: 'agent_result_received',
          details: {
            agentId: agentMeta.definition.id,
            status: result.status,
            findingsCount: result.findings.length,
            blockersCount: result.blockers.length,
            confidence: result.confidence,
            plannedTimeoutMs:
              runningTask.timeoutAudit?.plannedTimeoutMs ??
              policyDecision.plannedTimeoutMs ??
              runningTask.timeoutMs,
            effectiveTimeoutMs: policyDecision.effectiveTimeoutMs,
            actualDurationMs: measuredDurationMs,
          },
        });

        const targetStatus =
          result.status === 'running' || result.status === 'pending' ? 'completed' : result.status;
        const blockerSummary =
          result.blockers.length > 0
            ? result.blockers.map((b) => `${b.code}: ${b.reason}`).join('; ')
            : undefined;

        if (targetStatus === 'blocked') {
          await this.eventStore.record({
            orchestrationId,
            taskId: runningTask.id,
            type: 'blocker_detected',
            details: {
              agentId: agentMeta.definition.id,
              blockers: result.blockers,
              missingInformation: result.missingInformation,
              investigationRequests: result.investigationRequests,
            },
          });
        }

        if (targetStatus === 'needs_approval') {
          await this.eventStore.record({
            orchestrationId,
            taskId: runningTask.id,
            type: 'approval_requested',
            details: {
              agentId: agentMeta.definition.id,
              reason: blockerSummary ?? 'Agent requested operator approval',
            },
          });
        }

        // Handle retryable agent-reported failure with reassignment
        if (targetStatus === 'failed') {
          const isPermanentFailure = result.blockers.some((b) => !b.recoverable);
          const failedTask = await this.taskStateManager.transitionTask(runningTask.id, 'failed', {
            recordFailedAgentId: agentMeta.definition.id,
            clearAssignedAgent: !runningTask.input['pinAssignedAgent'],
            lastError: blockerSummary ?? 'Agent returned failed status',
            actualDurationMs: measuredDurationMs,
          });

          const effectiveMax = Math.min(
            failedTask.maxAttempts,
            this.policyEngine.getConfig().maxTaskAttempts,
          );
          if (!isPermanentFailure && failedTask.attempts < effectiveMax) {
            await this.taskStateManager.transitionTask(failedTask.id, 'pending', {
              clearAssignedAgent: !runningTask.input['pinAssignedAgent'],
            });
            await this.eventStore.record({
              orchestrationId,
              taskId: failedTask.id,
              type: 'retry_initiated',
              details: {
                failedAgentId: agentMeta.definition.id,
                attempt: failedTask.attempts,
                maxAttempts: effectiveMax,
              },
            });
            return null;
          }
          return { task: failedTask, result };
        }

        const updatedTask = await this.taskStateManager.transitionTask(
          runningTask.id,
          targetStatus,
          {
            assignedAgentId: targetStatus === 'blocked' ? undefined : agentMeta.definition.id,
            clearAssignedAgent: targetStatus === 'blocked',
            blockedReasonType: targetStatus === 'blocked' ? 'manual' : undefined,
            lastError: blockerSummary,
            actualDurationMs: measuredDurationMs,
          },
        );

        return { task: updatedTask, result };
      } catch (err) {
        const attemptActualDurationMs = Math.max(0, Date.now() - attemptStartedMs);
        const message = err instanceof Error ? err.message : String(err);

        if (err instanceof ApeError && err.code === 'APE_EXECUTION_CANCELLED') {
          const latest = await this.taskStateManager.getTask(runningTask.id);
          if (latest && latest.status === 'running') {
            try {
              await this.taskStateManager.transitionTask(runningTask.id, 'cancelled', {
                lastError: message,
                actualDurationMs: attemptActualDurationMs,
              });
            } catch (transitionErr) {
              if (!(transitionErr instanceof InvalidStateTransitionError)) {
                throw transitionErr;
              }
            }
          }
          return null;
        }

        if (err instanceof PolicyViolationError && err.requiresApproval) {
          await this.taskStateManager.transitionTask(runningTask.id, 'needs_approval', {
            lastError: message,
            actualDurationMs: attemptActualDurationMs,
          });
          await this.eventStore.record({
            orchestrationId,
            taskId: runningTask.id,
            type: 'approval_requested',
            details: { agentId: agentMeta.definition.id, reason: message },
          });
          return null;
        }

        const isPermanentlyInvalid =
          err instanceof ValidationError || err instanceof PolicyViolationError;

        const failedTask = await this.taskStateManager.transitionTask(runningTask.id, 'failed', {
          recordFailedAgentId: agentMeta.definition.id,
          clearAssignedAgent: !runningTask.input['pinAssignedAgent'],
          lastError: message,
          actualDurationMs: attemptActualDurationMs,
        });

        const effectiveMax = Math.min(
          failedTask.maxAttempts,
          this.policyEngine.getConfig().maxTaskAttempts,
        );

        if (!isPermanentlyInvalid && failedTask.attempts < effectiveMax) {
          await this.taskStateManager.transitionTask(failedTask.id, 'pending', {
            clearAssignedAgent: !runningTask.input['pinAssignedAgent'],
          });
          await this.eventStore.record({
            orchestrationId,
            taskId: failedTask.id,
            type: 'retry_initiated',
            details: {
              failedAgentId: agentMeta.definition.id,
              attempt: failedTask.attempts,
              maxAttempts: effectiveMax,
              error: message,
            },
          });
        }

        return null;
      }
    } finally {
      reservation.release();
      controllers.delete(abortController);
      if (controllers.size === 0) {
        this.activeAbortControllers.delete(orchestrationId);
      }
    }
  }

  private async recordRecoveryEvents(
    orchestrationId: string,
    recovery: InterruptedRecoveryReport,
    restoredEnvironment?: string,
  ): Promise<void> {
    for (const task of recovery.requeuedTasks) {
      const cp = recovery.latestCheckpoints[task.id] ?? null;
      await this.eventStore.record({
        orchestrationId,
        taskId: task.id,
        type: 'task_recovered',
        details: {
          outcome: 'requeued',
          attempts: task.attempts,
          lastCheckpointId: task.lastCheckpointId ?? cp?.id ?? null,
          checkpointStepName: cp?.stepName ?? null,
          restoredEnvironment: restoredEnvironment ?? null,
        },
      });
    }
    for (const task of recovery.exhaustedTasks) {
      const cp = recovery.latestCheckpoints[task.id] ?? null;
      await this.eventStore.record({
        orchestrationId,
        taskId: task.id,
        type: 'task_recovered',
        details: {
          outcome: 'exhausted',
          attempts: task.attempts,
          lastCheckpointId: task.lastCheckpointId ?? cp?.id ?? null,
          checkpointStepName: cp?.stepName ?? null,
          restoredEnvironment: restoredEnvironment ?? null,
        },
      });
    }
  }

  private resolvePlannedTaskTimeout(plannedTask: AgentTask): {
    timeoutMs: number;
    timeoutAudit: TaskTimeoutAudit;
  } {
    const matchedAgentTimeoutMs =
      this.agentRegistry.selectBestAgent(plannedTask)?.agent.definition.defaultTimeoutMs;
    const isPlannerDefault = plannedTask.timeoutAudit?.source === 'planner_default';
    const workloadBudget = plannedTask.timeoutAudit?.budgetBreakdown;
    const explicitTaskTimeoutMs =
      !isPlannerDefault &&
      plannedTask.timeoutAudit?.source !== 'workload_budget' &&
      plannedTask.timeoutMs > 0
        ? plannedTask.timeoutMs
        : undefined;

    const resolved = this.policyEngine.resolveTaskTimeout({
      requiredCapability: plannedTask.requiredCapability,
      actionType: plannedTask.actionType,
      ...(explicitTaskTimeoutMs !== undefined ? { explicitTaskTimeoutMs } : {}),
      ...(workloadBudget ? { workloadBudget } : {}),
      ...(matchedAgentTimeoutMs !== undefined
        ? { agentDefaultTimeoutMs: matchedAgentTimeoutMs }
        : {}),
    });

    return {
      timeoutMs: resolved.effectiveTimeoutMs,
      timeoutAudit: {
        plannedTimeoutMs: resolved.plannedTimeoutMs,
        effectiveTimeoutMs: resolved.effectiveTimeoutMs,
        policyCeilingMs: resolved.policyCeilingMs,
        source: resolved.source,
        clampedByPolicy: resolved.clampedByPolicy,
        ...(resolved.budgetBreakdown ? { budgetBreakdown: resolved.budgetBreakdown } : {}),
      },
    };
  }

  private resolveTaskTimeoutForCapability(
    requiredCapability: string,
    actionType: AgentTask['actionType'],
    agentDefaultTimeoutMs?: number,
  ): { timeoutMs: number; timeoutAudit: TaskTimeoutAudit } {
    const resolved = this.policyEngine.resolveTaskTimeout({
      requiredCapability,
      actionType,
      ...(agentDefaultTimeoutMs !== undefined ? { agentDefaultTimeoutMs } : {}),
    });
    return {
      timeoutMs: resolved.effectiveTimeoutMs,
      timeoutAudit: {
        plannedTimeoutMs: resolved.plannedTimeoutMs,
        effectiveTimeoutMs: resolved.effectiveTimeoutMs,
        policyCeilingMs: resolved.policyCeilingMs,
        source: resolved.source,
        clampedByPolicy: resolved.clampedByPolicy,
      },
    };
  }

  private findAvailableVerificationCapability(): string | undefined {
    const agents = this.agentRegistry
      .listAgents()
      .filter((agent) => agent.availability !== 'unavailable');
    for (const agent of agents) {
      for (const cap of agent.definition.capabilities) {
        if (cap.id === 'finding-verification' || cap.id.includes('verif')) {
          return cap.id;
        }
      }
    }
    return undefined;
  }

  private collectAvailableCapabilities(): AgentCapability[] {
    const caps: AgentCapability[] = [];
    for (const agent of this.agentRegistry
      .listAgents()
      .filter((a) => a.availability !== 'unavailable')) {
      for (const cap of agent.definition.capabilities) {
        caps.push(cap);
      }
    }
    return caps;
  }

  private validateAndCheckPlan(plan: OrchestrationPlan): void {
    const parsed = OrchestrationPlanSchema.safeParse(plan);
    if (!parsed.success) {
      throw new ValidationError('Invalid OrchestrationPlan returned by planner', {
        issues: parsed.error.issues,
      });
    }
    TaskGraph.validateDag(parsed.data.tasks);
    this.policyEngine.assertPlanAllowed(parsed.data);
  }

  private validateId(value: string, label: string): string {
    const parsed = SafeIdentifierSchema.safeParse(value);
    if (!parsed.success) {
      throw new ValidationError(`Invalid ${label} "${value}"`, {
        label,
        value,
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private async persistPlan(plan: OrchestrationPlan): Promise<void> {
    const validPlanId = this.validateId(plan.id, 'planId');
    const filePath = ensureSafeSubpath(this.paths.executionsDir, `plan-${validPlanId}.json`);
    await withFileLock(filePath, () => atomicWriteJson(filePath, plan));
  }

  private async loadPlan(planId: string): Promise<OrchestrationPlan | null> {
    const validPlanId = this.validateId(planId, 'planId');
    const filePath = ensureSafeSubpath(this.paths.executionsDir, `plan-${validPlanId}.json`);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    try {
      return OrchestrationPlanSchema.parse(JSON.parse(raw));
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Corrupted OrchestrationPlan file',
        recoveryHint: 'Repair malformed JSON in plan file.',
        cause: err,
      });
    }
  }

  private async persistOrchestrationRecord(record: OrchestrationRecord): Promise<void> {
    const validId = this.validateId(record.id, 'orchestrationId');
    const filePath = ensureSafeSubpath(this.paths.executionsDir, `orch-${validId}.json`);
    await withFileLock(filePath, () => atomicWriteJson(filePath, record));
  }

  private async loadOrchestrationRecord(
    orchestrationId: string,
  ): Promise<OrchestrationRecord | null> {
    const validId = this.validateId(orchestrationId, 'orchestrationId');
    const filePath = ensureSafeSubpath(this.paths.executionsDir, `orch-${validId}.json`);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    try {
      return OrchestrationRecordSchema.parse(JSON.parse(raw));
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Corrupted OrchestrationRecord file',
        recoveryHint: 'Repair malformed JSON in orchestration state file.',
        cause: err,
      });
    }
  }

  private async resolveOrchestrationOrPlanRecord(
    idOrPlanId: string,
  ): Promise<OrchestrationRecord | null> {
    const validId = this.validateId(idOrPlanId, 'orchestrationId');
    const direct = await this.loadOrchestrationRecord(validId);
    if (direct) {
      return direct;
    }
    const all = await this.listOrchestrations();
    return all.find((r) => r.planId === validId) ?? null;
  }

  private async persistExecutionSummary(summary: ExecutionSummary): Promise<void> {
    const validExecId = this.validateId(summary.id, 'executionId');
    const filePath = ensureSafeSubpath(this.paths.executionsDir, `${validExecId}.json`);
    await withFileLock(filePath, () => atomicWriteJson(filePath, summary));
  }

  private async persistTaskResult(
    taskId: string,
    attempt: number,
    result: ValidatedAgentResult,
  ): Promise<void> {
    const validTaskId = this.validateId(taskId, 'taskId');
    const filePath = ensureSafeSubpath(
      this.paths.executionsDir,
      `result-${validTaskId}-attempt-${attempt}.json`,
    );
    await withFileLock(filePath, () => atomicWriteJson(filePath, result));
  }
}
