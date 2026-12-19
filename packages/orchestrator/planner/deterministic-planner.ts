import { randomUUID } from 'node:crypto';
import {
  CURRENT_SCHEMA_VERSION,
  OrchestrationPlanSchema,
  ValidationError,
  canonicalJsonStringify,
  computeSha256,
  type AgentCapability,
  type AgentTask,
  type OrchestrationPlan,
  type TaskDependency,
} from '@ape/shared';
import { evaluateObjectiveCompletion } from './completion-evaluator.js';
import type {
  PlanCompletionEvaluation,
  PlanCompletionEvaluationRequest,
  PlanCreationRequest,
  PlanTaskBlueprint,
  PlannerAdapter,
  ReplanRequest,
} from './planner-adapter.js';

const DEFAULT_TASK_TIMEOUT_MS = 30_000;
const DEFAULT_LOAD_EXECUTION_TIMEOUT_MS = 180_000;

function resolveDefaultTimeoutMs(capabilityId: string, actionType?: string): number {
  if (capabilityId === 'load-execution' || actionType === 'execute_load_test') {
    return DEFAULT_LOAD_EXECUTION_TIMEOUT_MS;
  }
  return DEFAULT_TASK_TIMEOUT_MS;
}

function buildPlannerDefaultTimeoutAudit(capabilityId: string, actionType?: string) {
  const defaultMs = resolveDefaultTimeoutMs(capabilityId, actionType);
  return {
    timeoutMs: defaultMs,
    timeoutAudit: {
      plannedTimeoutMs: defaultMs,
      effectiveTimeoutMs: defaultMs,
      policyCeilingMs: defaultMs,
      source: 'planner_default' as const,
      clampedByPolicy: false,
    },
  };
}

const CATEGORY_WAVE_ORDER: Record<AgentCapability['category'], number> = {
  diagnostics: 10,
  discovery: 20,
  workflow_exploration: 30,
  correlation: 40,
  journey_modeling: 50,
  script_generation: 60,
  execution: 70,
  analysis: 80,
};

const CAPABILITY_WAVE_OVERRIDE: Readonly<Record<string, number>> = {
  'authentication-intelligence': 25,
  'auth-discovery': 25,
};

const AUTH_OBJECTIVE_REGEX =
  /(?:\/auth-agent|\b(?:auth|authentication|login|signin|sign-in|token|oauth|oauth2|oidc|jwt|cookie|httponly|session|csrf|bff)\b)/i;

function resolveCapabilityWaveOrder(cap: AgentCapability): number {
  return CAPABILITY_WAVE_OVERRIDE[cap.id] ?? CATEGORY_WAVE_ORDER[cap.category] ?? 99;
}

const TRANSIENT_INPUT_KEYS = new Set([
  'objective',
  'priorMemoryCount',
  'recommendedByTaskId',
  'triggeredByTaskId',
  'parentTaskId',
  'sourceTaskId',
  'correlationId',
  'orchestrationId',
  'planId',
  'taskId',
  'requestId',
  'actionId',
  'timestamp',
  'createdAt',
  'updatedAt',
  'attempt',
]);

function normalizeValueForSignature(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValueForSignature(item));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (TRANSIENT_INPUT_KEYS.has(key)) {
      continue;
    }
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) {
      out[key] = normalizeValueForSignature(child);
    }
  }
  return out;
}

/**
 * Strips transient orchestration/objective wrapper metadata from task input while
 * preserving all meaningful task intent parameters for semantic equivalence checks.
 */
export function normalizeTaskInputForSignature(
  input: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeValueForSignature(input) as Record<string, unknown>;
}

/**
 * Canonical task intent signature used for ancestor lineage cycle detection
 * (independent of parentTaskId, generated task IDs, and transient execution metadata).
 */
export function computeCanonicalTaskIntentSignature(params: {
  requiredCapability: string;
  input: Record<string, unknown>;
}): string {
  return computeSha256(
    canonicalJsonStringify({
      requiredCapability: params.requiredCapability,
      input: normalizeTaskInputForSignature(params.input),
    }),
  );
}

export function computeTaskSemanticSignature(params: {
  parentTaskId?: string;
  requiredCapability: string;
  input: Record<string, unknown>;
}): string {
  return computeSha256(
    canonicalJsonStringify({
      parentTaskId: params.parentTaskId ?? 'root',
      requiredCapability: params.requiredCapability,
      input: normalizeTaskInputForSignature(params.input),
    }),
  );
}

/**
 * Structural, ID-independent, order-independent semantic fingerprint of a task DAG.
 * Excludes generated task IDs, timestamps, and runtime attempt state while capturing
 * objective, capability, meaningful inputs, delegation depth, and dependency topology.
 */
export function computePlanFingerprint(tasks: readonly AgentTask[], objective?: string): string {
  const byId = new Map<string, AgentTask>(tasks.map((t) => [t.id, t]));
  const intrinsicHashById = new Map<string, string>();

  for (const t of tasks) {
    intrinsicHashById.set(
      t.id,
      computeSha256(
        canonicalJsonStringify({
          requiredCapability: t.requiredCapability,
          preferredSpecialization: t.preferredSpecialization ?? null,
          actionType: t.actionType,
          readOnly: t.readOnly,
          requiresApproval: t.requiresApproval,
          targetUrl: t.targetUrl ?? null,
          delegationDepth: t.delegationDepth,
          input: normalizeTaskInputForSignature(t.input),
        }),
      ),
    );
  }

  const structuralHashById = new Map<string, string>();
  const visiting = new Set<string>();

  const resolveNodeHash = (taskId: string): string => {
    const cached = structuralHashById.get(taskId);
    if (cached) {
      return cached;
    }
    const task = byId.get(taskId);
    if (!task) {
      return `missing:${taskId}`;
    }
    const intrinsic = intrinsicHashById.get(taskId) ?? '';
    if (visiting.has(taskId)) {
      // Cycle-safe fallback so fingerprint computation never overflows before DAG validation rejects cycles
      return `cycle:${intrinsic}`;
    }

    visiting.add(taskId);
    const depSignatures = task.dependencies
      .map((dep) => `${resolveNodeHash(dep.taskId)}:${dep.type}`)
      .sort();
    visiting.delete(taskId);

    const nodeHash = computeSha256(
      canonicalJsonStringify({
        intrinsic,
        dependencies: depSignatures,
      }),
    );
    structuralHashById.set(taskId, nodeHash);
    return nodeHash;
  };

  const sortedNodeHashes = tasks.map((t) => resolveNodeHash(t.id)).sort();

  return computeSha256(
    canonicalJsonStringify({
      objective: objective ?? null,
      nodes: sortedNodeHashes,
    }),
  );
}

/**
 * Deterministic planning adapter for Sprint 0 & P1 development and automated testing.
 *
 * NOTE: This adapter is NOT an autonomous LLM reasoning engine. It decomposes objectives
 * into parallel capability waves or explicit blueprints, inserts dynamic collaboration/verification
 * tasks, revises dependencies, and evaluates plan completion deterministically.
 */
export class DeterministicPlannerAdapter implements PlannerAdapter {
  public readonly id = 'deterministic-dev-planner';
  public readonly isDeterministicTestAdapter = true;

  public async createPlan(request: PlanCreationRequest): Promise<OrchestrationPlan> {
    const planId = request.planId ?? `plan-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    let tasks: AgentTask[];
    if (request.taskBlueprints && request.taskBlueprints.length > 0) {
      tasks = this.buildFromBlueprints(planId, request, request.taskBlueprints, now);
    } else if (request.parallelCapabilities && request.parallelCapabilities.length > 0) {
      tasks = this.buildFromCapabilityWaves(planId, request, request.parallelCapabilities, now);
    } else {
      tasks = this.buildAdaptiveWaveTasks(planId, request, now);
    }

    const fingerprint = computePlanFingerprint(tasks, request.objective);

    return OrchestrationPlanSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: planId,
      orchestrationId: request.orchestrationId,
      objective: request.objective,
      applicationId: request.applicationId,
      environment: request.environment,
      completionRequirements: request.completionRequirements,
      status: 'draft',
      plannerId: this.id,
      replanCount: 0,
      revisionFingerprints: [fingerprint],
      tasks,
      notes: [
        'Generated by DeterministicPlannerAdapter (deterministic development/testing mechanism; not an LLM).',
      ],
      createdAt: now,
      updatedAt: now,
    });
  }

  public async replan(request: ReplanRequest): Promise<OrchestrationPlan> {
    const now = new Date().toISOString();
    const availableById = new Map(request.availableCapabilities.map((c) => [c.id, c]));
    const tasksById = new Map(request.currentTasks.map((t) => [t.id, { ...t }]));

    const isTriggerTaskTerminal =
      request.triggeringTask.status === 'completed' ||
      request.triggeringTask.status === 'failed' ||
      request.triggeringTask.status === 'cancelled';
    const isTriggerResultTerminal =
      request.triggeringResult.status === 'completed' ||
      request.triggeringResult.status === 'failed' ||
      request.triggeringResult.status === 'cancelled';

    // Validate blocking investigation requests against terminal task lifecycle invariants
    for (const inv of request.triggeringResult.investigationRequests ?? []) {
      if (inv.blocksCurrentTask && (isTriggerTaskTerminal || isTriggerResultTerminal)) {
        throw new ValidationError(
          `Cannot attach blocking investigation request "${inv.requestId}" to terminal task "${request.triggeringTask.id}" (taskStatus="${request.triggeringTask.status}", resultStatus="${request.triggeringResult.status}")`,
          {
            requestId: inv.requestId,
            taskId: request.triggeringTask.id,
            taskStatus: request.triggeringTask.status,
            resultStatus: request.triggeringResult.status,
          },
        );
      }
    }

    const existingSignatures = new Set<string>();
    for (const t of request.currentTasks) {
      existingSignatures.add(
        computeTaskSemanticSignature({
          parentTaskId: t.parentTaskId,
          requiredCapability: t.requiredCapability,
          input: t.input,
        }),
      );
    }

    // Collect normalized ancestor capability+intent signatures to prevent ping-pong infinite delegation (A -> B -> A)
    const ancestorSignatures = this.collectAncestorSignatures(
      request.triggeringTask,
      request.currentTasks,
    );

    const appendedTasks: AgentTask[] = [];
    const prerequisiteTaskIdsForTrigger: string[] = [];
    const nextReplanNum = request.currentPlan.replanCount + 1;
    let candidateSeq = 0;

    const tryCreateDynamicTask = (spec: {
      title: string;
      description: string;
      requiredCapability: string;
      priority: number;
      input: Record<string, unknown>;
      isPrerequisiteForTrigger: boolean;
    }): AgentTask | null => {
      const cap = availableById.get(spec.requiredCapability);
      if (!cap) {
        return null;
      }

      const sig = computeTaskSemanticSignature({
        parentTaskId: request.triggeringTask.id,
        requiredCapability: spec.requiredCapability,
        input: spec.input,
      });
      const lineageSig = computeCanonicalTaskIntentSignature({
        requiredCapability: spec.requiredCapability,
        input: spec.input,
      });

      if (existingSignatures.has(sig) || ancestorSignatures.has(lineageSig)) {
        return null;
      }

      candidateSeq += 1;
      const candidateId = `${request.currentPlan.id}-replan-${nextReplanNum}-${candidateSeq}`;
      if (tasksById.has(candidateId)) {
        return null;
      }

      const dependencies: TaskDependency[] = spec.isPrerequisiteForTrigger
        ? [...request.triggeringTask.dependencies]
        : [{ taskId: request.triggeringTask.id, type: 'must_complete' }];

      const created: AgentTask = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: candidateId,
        planId: request.currentPlan.id,
        orchestrationId: request.currentPlan.orchestrationId,
        applicationId: request.currentPlan.applicationId,
        title: spec.title,
        description: spec.description,
        requiredCapability: spec.requiredCapability,
        status: 'pending',
        actionType: cap.readOnly ? 'read_only_discovery' : 'mutate_data',
        targetUrl: request.triggeringTask.targetUrl,
        readOnly: cap.readOnly,
        requiresApproval: cap.requiresApproval,
        delegationDepth: request.triggeringTask.delegationDepth + 1,
        parentTaskId: request.triggeringTask.id,
        failedAgentIds: [],
        priority: Math.min(10, Math.max(1, spec.priority)),
        dependencies,
        input: spec.input,
        attempts: 0,
        maxAttempts: 3,
        ...buildPlannerDefaultTimeoutAudit(cap.id),
        timestamps: {
          createdAt: now,
          updatedAt: now,
        },
      };

      existingSignatures.add(sig);
      appendedTasks.push(created);
      tasksById.set(created.id, created);
      if (spec.isPrerequisiteForTrigger) {
        prerequisiteTaskIdsForTrigger.push(created.id);
      }
      return created;
    };

    // 1. Structured blockers requesting specialist capability
    const coveredMissingKeys = new Set<string>();
    for (const blocker of request.triggeringResult.blockers) {
      if (blocker.recoverable && blocker.requiredCapability) {
        for (const k of blocker.missingKeys ?? []) {
          coveredMissingKeys.add(k);
        }
        tryCreateDynamicTask({
          title: `Resolve blocker ${blocker.code} (${blocker.requiredCapability})`,
          description: blocker.reason,
          requiredCapability: blocker.requiredCapability,
          priority: Math.min(10, request.triggeringTask.priority + 2),
          input: {
            blockerCode: blocker.code,
            missingKeys: blocker.missingKeys ?? [],
            ...(blocker.investigationInput ?? {}),
          },
          isPrerequisiteForTrigger:
            !isTriggerTaskTerminal && request.triggeringResult.status === 'blocked',
        });
      }
    }

    // 2. Missing information items with suggested capability (not already covered by blocker)
    for (const missing of request.triggeringResult.missingInformation ?? []) {
      if (missing.suggestedCapability && !coveredMissingKeys.has(missing.key)) {
        tryCreateDynamicTask({
          title: `Discover missing information: ${missing.key}`,
          description: missing.description,
          requiredCapability: missing.suggestedCapability,
          priority: Math.min(10, request.triggeringTask.priority + 1),
          input: {
            missingKeys: [missing.key],
            reason: missing.description,
          },
          isPrerequisiteForTrigger:
            !isTriggerTaskTerminal &&
            missing.required &&
            request.triggeringResult.status === 'blocked',
        });
      }
    }

    // 3. Explicit investigation requests
    for (const inv of request.triggeringResult.investigationRequests ?? []) {
      const blocksTrigger =
        !isTriggerTaskTerminal &&
        !isTriggerResultTerminal &&
        (Boolean(inv.blocksCurrentTask) || request.triggeringResult.status === 'blocked');
      tryCreateDynamicTask({
        title: inv.title,
        description: inv.question,
        requiredCapability: inv.requiredCapability,
        priority: inv.priority ?? 7,
        input: inv.input ?? {},
        isPrerequisiteForTrigger: blocksTrigger,
      });
    }

    // 4. Conflict verification tasks requested by ConflictResolutionService
    for (const conflictReq of request.conflictVerificationRequests ?? []) {
      const roundTag =
        conflictReq.reverificationRound !== undefined
          ? ` (re-verification #${conflictReq.reverificationRound})`
          : '';
      tryCreateDynamicTask({
        title: `Verify conflicting finding: ${conflictReq.subject} (${conflictReq.attribute})${roundTag}`,
        description: `Resolve contradiction on "${conflictReq.subject}" attribute "${conflictReq.attribute}"`,
        requiredCapability: conflictReq.requiredCapability,
        priority: 9,
        input: {
          conflictId: conflictReq.conflictId,
          subject: conflictReq.subject,
          attribute: conflictReq.attribute,
          competingValues: conflictReq.competingValues,
          ...(conflictReq.reverificationRound !== undefined
            ? { reverificationRound: conflictReq.reverificationRound }
            : {}),
        },
        isPrerequisiteForTrigger: false,
      });
    }

    // 5. Recommended next actions & recommended specialist capabilities (when triggering task succeeded)
    if (request.triggeringResult.status === 'completed') {
      for (const rec of request.triggeringResult.recommendedNextActions) {
        tryCreateDynamicTask({
          title: rec.title,
          description: rec.rationale,
          requiredCapability: rec.requiredCapability,
          priority: rec.priority ?? 5,
          input: rec.input ?? {},
          isPrerequisiteForTrigger: false,
        });
      }

      for (const capId of request.triggeringResult.recommendedCapabilities ?? []) {
        tryCreateDynamicTask({
          title: `Recommended specialist follow-up (${capId})`,
          description: `Follow-up capability "${capId}" recommended by "${request.triggeringTask.id}"`,
          requiredCapability: capId,
          priority: request.triggeringTask.priority,
          input: { recommendedByTaskId: request.triggeringTask.id },
          isPrerequisiteForTrigger: false,
        });
      }
    }

    // Wire newly created prerequisite investigation tasks onto the non-terminal blocked/running triggering task
    if (prerequisiteTaskIdsForTrigger.length > 0 && !isTriggerTaskTerminal) {
      const triggerCopy = tasksById.get(request.triggeringTask.id);
      if (
        triggerCopy &&
        triggerCopy.status !== 'completed' &&
        triggerCopy.status !== 'failed' &&
        triggerCopy.status !== 'cancelled'
      ) {
        const depMap = new Map(triggerCopy.dependencies.map((d) => [d.taskId, d]));
        for (const prereqId of prerequisiteTaskIdsForTrigger) {
          depMap.set(prereqId, {
            taskId: prereqId,
            type: 'must_complete',
            reason: 'Prerequisite specialist investigation',
          });
        }
        triggerCopy.dependencies = [...depMap.values()];
        triggerCopy.blockedReasonType = 'awaiting_investigation';
      }
    }

    const mergedTasks = [...tasksById.values()];
    const nextFingerprint = computePlanFingerprint(mergedTasks, request.currentPlan.objective);

    if (appendedTasks.length === 0) {
      return request.currentPlan;
    }

    return OrchestrationPlanSchema.parse({
      ...request.currentPlan,
      status: 'executing',
      replanCount: nextReplanNum,
      revisionFingerprints: [...(request.currentPlan.revisionFingerprints ?? []), nextFingerprint],
      tasks: mergedTasks,
      notes: [
        ...request.currentPlan.notes,
        `Replan #${nextReplanNum} triggered by task "${request.triggeringTask.id}" adding ${appendedTasks.length} task(s).`,
      ],
      updatedAt: now,
    });
  }

  public async evaluateCompletion(
    request: PlanCompletionEvaluationRequest,
  ): Promise<PlanCompletionEvaluation> {
    return evaluateObjectiveCompletion(request);
  }

  private buildFromBlueprints(
    planId: string,
    request: PlanCreationRequest,
    blueprints: readonly PlanTaskBlueprint[],
    now: string,
  ): AgentTask[] {
    const availableById = new Map<string, AgentCapability>();
    for (const cap of request.availableCapabilities) {
      if (!availableById.has(cap.id)) {
        availableById.set(cap.id, cap);
      }
    }

    const keyToTaskId = new Map<string, string>();
    blueprints.forEach((bp, idx) => {
      const resolvedTaskId = bp.id ?? `${planId}-task-${idx + 1}`;
      if (bp.key) {
        keyToTaskId.set(bp.key, resolvedTaskId);
      }
    });

    return blueprints.map((bp, idx) => {
      const cap = availableById.get(bp.requiredCapability);
      if (!cap) {
        throw new ValidationError(
          `Blueprint capability "${bp.requiredCapability}" is not available in AgentRegistry`,
          { requiredCapability: bp.requiredCapability },
        );
      }
      const taskId = bp.id ?? `${planId}-task-${idx + 1}`;
      const readOnly = bp.readOnly ?? cap.readOnly;
      const keyDeps: TaskDependency[] = (bp.dependsOnKeys ?? []).map((depKey) => {
        const resolvedId = keyToTaskId.get(depKey);
        if (!resolvedId) {
          throw new ValidationError(`Unknown blueprint dependency key "${depKey}"`, {
            dependsOnKey: depKey,
          });
        }
        return { taskId: resolvedId, type: 'must_complete' };
      });

      const explicitTimeoutMs =
        bp.timeoutMs !== undefined && Number.isFinite(bp.timeoutMs) && bp.timeoutMs > 0
          ? Math.floor(bp.timeoutMs)
          : undefined;
      const budgetTotalMs = bp.workloadBudget?.totalBudgetMs;
      const resolvedBlueprintTimeout =
        budgetTotalMs !== undefined
          ? {
              timeoutMs:
                explicitTimeoutMs !== undefined
                  ? Math.max(explicitTimeoutMs, budgetTotalMs)
                  : budgetTotalMs,
              timeoutAudit: {
                plannedTimeoutMs:
                  explicitTimeoutMs !== undefined
                    ? Math.max(explicitTimeoutMs, budgetTotalMs)
                    : budgetTotalMs,
                effectiveTimeoutMs:
                  explicitTimeoutMs !== undefined
                    ? Math.max(explicitTimeoutMs, budgetTotalMs)
                    : budgetTotalMs,
                policyCeilingMs:
                  explicitTimeoutMs !== undefined
                    ? Math.max(explicitTimeoutMs, budgetTotalMs)
                    : budgetTotalMs,
                source:
                  explicitTimeoutMs !== undefined && explicitTimeoutMs > budgetTotalMs
                    ? ('explicit_task' as const)
                    : ('workload_budget' as const),
                clampedByPolicy: false,
                budgetBreakdown: bp.workloadBudget,
              },
            }
          : explicitTimeoutMs !== undefined
            ? {
                timeoutMs: explicitTimeoutMs,
                timeoutAudit: {
                  plannedTimeoutMs: explicitTimeoutMs,
                  effectiveTimeoutMs: explicitTimeoutMs,
                  policyCeilingMs: explicitTimeoutMs,
                  source: 'explicit_task' as const,
                  clampedByPolicy: false,
                },
              }
            : buildPlannerDefaultTimeoutAudit(bp.requiredCapability, bp.actionType);

      return {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: taskId,
        planId,
        orchestrationId: request.orchestrationId,
        applicationId: request.applicationId,
        title: bp.title,
        description:
          bp.description ??
          `Execute "${bp.requiredCapability}" for objective: ${request.objective}`,
        requiredCapability: bp.requiredCapability,
        preferredSpecialization: bp.preferredSpecialization,
        status: 'pending',
        actionType: bp.actionType ?? (readOnly ? 'read_only_discovery' : 'mutate_data'),
        targetUrl: bp.targetUrl ?? request.targetUrl,
        readOnly,
        requiresApproval: bp.requiresApproval ?? cap.requiresApproval,
        delegationDepth: 0,
        failedAgentIds: [],
        priority: bp.priority ?? 5,
        dependencies: [...(bp.dependencies ?? []), ...keyDeps],
        input: bp.input ?? { objective: request.objective },
        attempts: 0,
        maxAttempts: 3,
        ...resolvedBlueprintTimeout,
        timestamps: { createdAt: now, updatedAt: now },
      };
    });
  }

  private buildFromCapabilityWaves(
    planId: string,
    request: PlanCreationRequest,
    waves: readonly (readonly string[])[],
    now: string,
  ): AgentTask[] {
    const availableById = new Map<string, AgentCapability>();
    for (const cap of request.availableCapabilities) {
      if (!availableById.has(cap.id)) {
        availableById.set(cap.id, cap);
      }
    }

    const tasks: AgentTask[] = [];
    let prevWaveIds: string[] = [];
    let counter = 0;

    for (let waveIdx = 0; waveIdx < waves.length; waveIdx++) {
      const wave = waves[waveIdx] ?? [];
      const currentWaveIds: string[] = [];

      for (const capId of wave) {
        const cap = availableById.get(capId);
        if (!cap) {
          throw new ValidationError(
            `Requested capability "${capId}" is not available in AgentRegistry`,
            { requestedCapability: capId },
          );
        }
        counter += 1;
        const taskId = `${planId}-task-${counter}`;
        currentWaveIds.push(taskId);
        tasks.push({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: taskId,
          planId,
          orchestrationId: request.orchestrationId,
          applicationId: request.applicationId,
          title: `${cap.name} (Wave ${waveIdx + 1})`,
          description: `Execute capability "${cap.id}" toward objective: ${request.objective}`,
          requiredCapability: cap.id,
          status: 'pending',
          actionType: cap.readOnly ? 'read_only_discovery' : 'mutate_data',
          targetUrl: request.targetUrl,
          readOnly: cap.readOnly,
          requiresApproval: cap.requiresApproval,
          delegationDepth: 0,
          failedAgentIds: [],
          priority: Math.max(1, 9 - waveIdx),
          dependencies: prevWaveIds.map((id) => ({ taskId: id, type: 'must_complete' })),
          input: {
            objective: request.objective,
            priorMemoryCount: request.existingMemory.length,
          },
          attempts: 0,
          maxAttempts: 3,
          ...buildPlannerDefaultTimeoutAudit(cap.id),
          timestamps: { createdAt: now, updatedAt: now },
        });
      }

      prevWaveIds = currentWaveIds;
    }

    return tasks;
  }

  private buildAdaptiveWaveTasks(
    planId: string,
    request: PlanCreationRequest,
    now: string,
  ): AgentTask[] {
    const selectedCapabilities = this.selectCapabilities(request);
    if (selectedCapabilities.length === 0) {
      throw new ValidationError(
        'DeterministicPlannerAdapter could not find any matching registered capabilities for objective',
        { objective: request.objective },
      );
    }

    // Group selected capabilities by wave so peers in the same wave run in parallel,
    // while ensuring authentication-intelligence always runs before correlation and script-generation.
    const authFocusedObjective = AUTH_OBJECTIVE_REGEX.test(request.objective);
    const wavesMap = new Map<number, AgentCapability[]>();
    for (const cap of selectedCapabilities) {
      const order =
        authFocusedObjective && cap.id === 'authentication-intelligence'
          ? 15
          : resolveCapabilityWaveOrder(cap);
      const list = wavesMap.get(order) ?? [];
      list.push(cap);
      wavesMap.set(order, list);
    }

    const sortedOrders = [...wavesMap.keys()].sort((a, b) => a - b);
    const tasks: AgentTask[] = [];
    let previousWaveTaskIds: string[] = [];
    let taskCounter = 0;

    sortedOrders.forEach((order, waveIndex) => {
      const waveCaps = wavesMap.get(order) ?? [];
      const currentWaveTaskIds: string[] = [];

      for (const cap of waveCaps) {
        taskCounter += 1;
        const taskId = `${planId}-task-${taskCounter}`;
        currentWaveTaskIds.push(taskId);
        const computedPriority =
          authFocusedObjective &&
          (cap.id === 'authentication-intelligence' || cap.id === 'auth-discovery')
            ? 10
            : Math.max(1, 8 - waveIndex);
        tasks.push({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: taskId,
          planId,
          orchestrationId: request.orchestrationId,
          applicationId: request.applicationId,
          title: `${cap.name} (${taskCounter}/${selectedCapabilities.length})`,
          description: `Execute capability "${cap.id}" toward objective: ${request.objective}`,
          requiredCapability: cap.id,
          status: 'pending',
          actionType: cap.readOnly ? 'read_only_discovery' : 'mutate_data',
          targetUrl: request.targetUrl,
          readOnly: cap.readOnly,
          requiresApproval: cap.requiresApproval,
          delegationDepth: 0,
          failedAgentIds: [],
          priority: computedPriority,
          dependencies: previousWaveTaskIds.map((depId) => ({
            taskId: depId,
            type: 'must_complete',
          })),
          input: {
            objective: request.objective,
            priorMemoryCount: request.existingMemory.length,
          },
          attempts: 0,
          maxAttempts: 3,
          ...buildPlannerDefaultTimeoutAudit(cap.id),
          timestamps: {
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      previousWaveTaskIds = currentWaveTaskIds;
    });

    return tasks;
  }

  private selectCapabilities(request: PlanCreationRequest): AgentCapability[] {
    const uniqueByCapId = new Map<string, AgentCapability>();
    for (const cap of request.availableCapabilities) {
      if (!uniqueByCapId.has(cap.id)) {
        uniqueByCapId.set(cap.id, cap);
      }
    }

    if (request.requestedCapabilities && request.requestedCapabilities.length > 0) {
      const explicit: AgentCapability[] = [];
      for (const reqId of request.requestedCapabilities) {
        const cap = uniqueByCapId.get(reqId);
        if (!cap) {
          throw new ValidationError(
            `Requested capability "${reqId}" is not available in AgentRegistry`,
            { requestedCapability: reqId },
          );
        }
        explicit.push(cap);
      }
      return explicit;
    }

    // Default adaptive planning is read-only safe: never silently schedule mutating or
    // approval-gated capabilities (such as load execution) unless explicitly requested
    // via requestedCapabilities or explicitly called for by the objective.
    const explicitLoadIntent =
      /\b(execute\s+load|run\s+load|load\s+test\s+execution|blazemeter)\b/i.test(request.objective);
    const authFocusedObjective = AUTH_OBJECTIVE_REGEX.test(request.objective);
    const candidates = [...uniqueByCapId.values()];
    const filtered = explicitLoadIntent
      ? candidates
      : candidates.filter((cap) => cap.readOnly && !cap.requiresApproval);
    const selected = filtered.length > 0 ? filtered : candidates;

    return selected.sort((a, b) => {
      const orderA =
        authFocusedObjective && a.id === 'authentication-intelligence'
          ? 15
          : resolveCapabilityWaveOrder(a);
      const orderB =
        authFocusedObjective && b.id === 'authentication-intelligence'
          ? 15
          : resolveCapabilityWaveOrder(b);
      return orderA - orderB || a.id.localeCompare(b.id);
    });
  }

  private collectAncestorSignatures(
    triggeringTask: AgentTask,
    allTasks: readonly AgentTask[],
  ): Set<string> {
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const signatures = new Set<string>();
    let cursor: AgentTask | undefined = triggeringTask;
    const visited = new Set<string>();

    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      signatures.add(
        computeCanonicalTaskIntentSignature({
          requiredCapability: cursor.requiredCapability,
          input: cursor.input,
        }),
      );
      cursor = cursor.parentTaskId ? byId.get(cursor.parentTaskId) : undefined;
    }
    return signatures;
  }
}
