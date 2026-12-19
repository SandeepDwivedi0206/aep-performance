import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalMemoryManager } from '@ape/memory';
import type { PolicyEngine } from '@ape/policy';
import {
  AdaptiveWorkloadRecommendationSchema,
  AgentTaskSchema,
  ApeError,
  CURRENT_SCHEMA_VERSION,
  CheckpointValidationReportSchema,
  ExecutionRunRecordSchema,
  IdempotentActionRecordSchema,
  MemoryMaintenanceReportSchema,
  OrchestrationPlanSchema,
  OrchestrationRecordSchema,
  PolicyViolationError,
  RegressionPatternEntrySchema,
  RetryPolicyConfigSchema,
  RunCheckpointSchema,
  SafeIdentifierSchema,
  TaskCheckpointSchema,
  atomicWriteJson,
  canonicalJsonStringify,
  withFileLock,
  type AdaptiveWorkloadRecommendation,
  type CheckpointValidationIssue,
  type CheckpointValidationReport,
  type IdempotentActionRecord,
  type MemoryMaintenanceReport,
  type PerformanceAnalysisReport,
  type RegressionComparisonReport,
  type RegressionPatternEntry,
  type RetryPolicyConfig,
  type WorkloadModel,
} from '@ape/shared';

/**
 * Deterministic exponential backoff calculator governed by RetryPolicyConfig.
 */
export function computeRetryBackoffMs(
  attempt: number,
  config?: Partial<RetryPolicyConfig>,
): number {
  const policy = RetryPolicyConfigSchema.parse(config ?? {});
  const safeAttempt = Math.max(1, attempt);
  const raw = policy.initialDelayMs * policy.backoffMultiplier ** (safeAttempt - 1);
  return Math.min(policy.maxDelayMs, Math.round(raw));
}

export function shouldRetryFailure(
  errorCode: string,
  attempt: number,
  config?: Partial<RetryPolicyConfig>,
): boolean {
  const policy = RetryPolicyConfigSchema.parse(config ?? {});
  if (attempt >= policy.maxAttempts) {
    return false;
  }
  return policy.retryableErrorCodes.includes(errorCode);
}

/**
 * Validates orchestration checkpoints, task state records, and load execution records on disk
 * to verify crash-recovery readiness and detect corruption or orphaned in-flight states.
 */
export async function validateWorkspaceCheckpoints(
  workspaceRoot: string,
): Promise<CheckpointValidationReport> {
  const issues: CheckpointValidationIssue[] = [];
  const interruptedTaskIds: string[] = [];
  const interruptedRunIds: string[] = [];
  let checkedOrchestrationCheckpoints = 0;
  let checkedTaskRecords = 0;
  let checkedExecutionRuns = 0;

  // 1. Orchestration & task checkpoints (.ape/state/checkpoints — flat AND nested <taskId>/chk-*.json)
  const cpDir = join(workspaceRoot, '.ape', 'state', 'checkpoints');
  const collectCheckpointFiles = async (dir: string, relPrefix = ''): Promise<string[]> => {
    const out: string[] = [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(...(await collectCheckpointFiles(join(dir, entry.name), rel)));
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        out.push(rel);
      }
    }
    return out;
  };

  const checkpointFiles = await collectCheckpointFiles(cpDir);
  for (const relFile of checkpointFiles) {
    checkedOrchestrationCheckpoints += 1;
    try {
      const raw: unknown = JSON.parse(await readFile(join(cpDir, relFile), 'utf8'));
      TaskCheckpointSchema.parse(raw);
    } catch (err) {
      issues.push({
        scope: 'orchestration_checkpoint',
        entityId: relFile,
        severity: 'error',
        code: 'CORRUPTED_CHECKPOINT',
        message: `Checkpoint "${relFile}" failed schema/JSON validation: ${(err as Error).message}`,
        recoverable: false,
      });
    }
  }

  // 2. Task state records (.ape/state/tasks)
  const tasksDir = join(workspaceRoot, '.ape', 'state', 'tasks');
  try {
    const files = (await readdir(tasksDir)).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      checkedTaskRecords += 1;
      try {
        const raw: unknown = JSON.parse(await readFile(join(tasksDir, file), 'utf8'));
        const task = AgentTaskSchema.parse(raw);
        if (task.status === 'running') {
          interruptedTaskIds.push(task.id);
          issues.push({
            scope: 'task_state',
            entityId: task.id,
            severity: 'warning',
            code: 'ORPHANED_RUNNING_TASK',
            message: `Task "${task.id}" was left in "running" state and requires checkpoint recovery.`,
            recoverable: true,
          });
        }
      } catch (err) {
        issues.push({
          scope: 'task_state',
          entityId: file,
          severity: 'error',
          code: 'CORRUPTED_TASK_STATE',
          message: `Task file "${file}" failed schema/JSON validation: ${(err as Error).message}`,
          recoverable: false,
        });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  // 3. Execution & orchestration records (.ape/state/executions)
  const execDir = join(workspaceRoot, '.ape', 'state', 'executions');
  try {
    const files = (await readdir(execDir)).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      checkedExecutionRuns += 1;
      try {
        const raw: unknown = JSON.parse(await readFile(join(execDir, file), 'utf8'));
        if (file.endsWith('.checkpoint.json')) {
          RunCheckpointSchema.parse(raw);
        } else if (file.startsWith('orch-')) {
          OrchestrationRecordSchema.parse(raw);
        } else if (file.startsWith('plan-')) {
          OrchestrationPlanSchema.parse(raw);
        } else if (raw && typeof raw === 'object' && 'runId' in (raw as Record<string, unknown>)) {
          const run = ExecutionRunRecordSchema.parse(raw);
          if (run.status === 'running' || run.status === 'queued') {
            interruptedRunIds.push(run.runId);
            issues.push({
              scope: 'execution_run',
              entityId: run.runId,
              severity: 'warning',
              code: 'INTERRUPTED_EXECUTION_RUN',
              message: `Execution run "${run.runId}" is orphaned in "${run.status}" state and requires crash recovery.`,
              recoverable: true,
            });
          }
        }
      } catch (err) {
        issues.push({
          scope: 'execution_run',
          entityId: file,
          severity: 'error',
          code: 'CORRUPTED_EXECUTION_RECORD',
          message: `Execution record "${file}" failed schema/JSON validation: ${(err as Error).message}`,
          recoverable: false,
        });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const hasUnrecoverableErrors = issues.some((i) => !i.recoverable);
  return CheckpointValidationReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    validatedAt: new Date().toISOString(),
    checkedOrchestrationCheckpoints,
    checkedTaskRecords,
    checkedExecutionRuns,
    interruptedTaskIds,
    interruptedRunIds,
    issues,
    resumeSafe: !hasUnrecoverableErrors,
  });
}

/**
 * Local file-backed idempotency ledger ensuring recovery and replanning actions
 * execute at most once per idempotency key.
 */
export class IdempotencyLedger {
  private readonly dir: string;

  public constructor(workspaceRoot: string) {
    this.dir = join(workspaceRoot, '.ape', 'state', 'idempotency');
  }

  public async executeIdempotent<T>(params: {
    idempotencyKey: string;
    actionType: string;
    applicationId?: string;
    action: () => Promise<{ result: T; summary: string }>;
  }): Promise<{ executed: boolean; record: IdempotentActionRecord; result?: T }> {
    const key = SafeIdentifierSchema.parse(params.idempotencyKey);
    await mkdir(this.dir, { recursive: true });
    const filePath = join(this.dir, `${key}.json`);

    // Atomic check-and-reserve under file lock to prevent concurrent duplicate execution
    const reservation = await withFileLock(filePath, async () => {
      try {
        const existingRaw: unknown = JSON.parse(await readFile(filePath, 'utf8'));
        const existing = IdempotentActionRecordSchema.parse(existingRaw);
        if (existing.status === 'completed') {
          return { alreadyCompleted: true as const, record: existing };
        }
        if (existing.status === 'in_progress') {
          throw new ApeError({
            code: 'IDEMPOTENCY_IN_PROGRESS',
            message: `Idempotent action "${key}" is already in progress.`,
            details: { idempotencyKey: key, actionType: existing.actionType },
          });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }

      const now = new Date().toISOString();
      const inProgress = IdempotentActionRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        idempotencyKey: key,
        actionType: params.actionType,
        ...(params.applicationId
          ? { applicationId: SafeIdentifierSchema.parse(params.applicationId) }
          : {}),
        status: 'in_progress',
        createdAt: now,
        updatedAt: now,
      });
      await atomicWriteJson(filePath, inProgress);
      return { alreadyCompleted: false as const, record: inProgress };
    });

    if (reservation.alreadyCompleted) {
      return { executed: false, record: reservation.record };
    }

    const inProgress = reservation.record;
    try {
      const { result, summary } = await params.action();
      const completed = IdempotentActionRecordSchema.parse({
        ...inProgress,
        status: 'completed',
        resultSummary: summary,
        resultHash: createHash('sha256').update(canonicalJsonStringify(result)).digest('hex'),
        updatedAt: new Date().toISOString(),
      });
      await withFileLock(filePath, async () => {
        await atomicWriteJson(filePath, completed);
      });
      return { executed: true, record: completed, result };
    } catch (err) {
      const failed = IdempotentActionRecordSchema.parse({
        ...inProgress,
        status: 'failed',
        resultSummary: (err as Error).message,
        updatedAt: new Date().toISOString(),
      });
      await withFileLock(filePath, async () => {
        await atomicWriteJson(filePath, failed);
      });
      throw err;
    }
  }
}

/**
 * Generates an evidence-backed adaptive workload recommendation from performance intelligence.
 *
 * DETERMINISTIC SAFETY INVARIANT:
 * - Autonomous agents can NEVER increase load (VUs, RPS, duration) or alter production-impacting
 *   execution settings without explicit human authorization (`approvedBy`).
 * - Any proposed load increase or production-impacting change is strictly forced to
 *   `status: 'requires_explicit_approval'`.
 */
export function proposeAdaptiveWorkloadAdjustment(params: {
  workload: WorkloadModel;
  analysis: PerformanceAnalysisReport;
  affectsProductionSettings?: boolean;
}): AdaptiveWorkloadRecommendation {
  const w = params.workload;
  const a = params.analysis;
  const affectsProductionSettings = params.affectsProductionSettings ?? false;
  const now = new Date().toISOString();

  const currentVus = w.virtualUsers;
  const currentRps = w.targetRps;
  const currentDurationSeconds = w.steadyStateSeconds;
  let proposedMaxVus = currentVus;
  let proposedTargetRps = currentRps;
  const proposedDurationSeconds = currentDurationSeconds;
  let rationale: string;

  if (a.capacityEstimate.saturationDetected || !a.slaPassed) {
    // Recommend conservative step-down below knee-of-curve for stabilization
    proposedMaxVus = Math.max(1, Math.floor(currentVus * 0.75));
    proposedTargetRps = Math.max(1, Math.round(currentRps * 0.75 * 100) / 100);
    rationale = `Saturation/SLA breach detected (${a.slaBreaches.length} breaches); recommending step-down to stabilize below knee-of-curve (${a.capacityEstimate.kneeOfCurveRps} rps).`;
  } else if (a.capacityEstimate.headroomPct >= 40) {
    // Recommend step-up to probe higher capacity — REQUIRES EXPLICIT HUMAN APPROVAL
    proposedMaxVus = Math.max(currentVus + 1, Math.round(currentVus * 1.25));
    proposedTargetRps = Math.round(currentRps * 1.25 * 100) / 100;
    rationale = `Substantial capacity headroom (${a.capacityEstimate.headroomPct}%) with passing SLAs; proposing +25% load step-up pending explicit human authorization.`;
  } else {
    rationale = `Current workload operates near optimal headroom (${a.capacityEstimate.headroomPct}%); keep current parameters unchanged.`;
  }

  const increasesLoad =
    proposedMaxVus > currentVus ||
    proposedTargetRps > currentRps ||
    proposedDurationSeconds > currentDurationSeconds;

  const requiresApproval = increasesLoad || affectsProductionSettings;

  return AdaptiveWorkloadRecommendationSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    recommendationId: `adapt-${randomUUID().slice(0, 8)}`,
    applicationId: w.applicationId,
    sourceReportId: a.reportId,
    currentMaxVus: currentVus,
    proposedMaxVus,
    currentTargetRps: currentRps,
    proposedTargetRps,
    currentDurationSeconds,
    proposedDurationSeconds,
    increasesLoad,
    affectsProductionSettings,
    status: requiresApproval ? 'requires_explicit_approval' : 'safe_read_only_advice',
    rationale,
    evidenceRefs: a.evidence.map((e) => e.id),
    createdAt: now,
  });
}

/**
 * Deterministic policy-enforced gate for applying an adaptive workload recommendation.
 * Refuses any load increase or production-impacting mutation unless explicit human approval
 * is supplied AND authorized by PolicyEngine.
 */
export function applyAdaptiveWorkloadRecommendation(params: {
  workload: WorkloadModel;
  recommendation: AdaptiveWorkloadRecommendation;
  policyEngine: PolicyEngine;
  approvedBy?: string;
}): { updatedWorkload: WorkloadModel; updatedRecommendation: AdaptiveWorkloadRecommendation } {
  const rec = AdaptiveWorkloadRecommendationSchema.parse(params.recommendation);

  if (rec.increasesLoad || rec.affectsProductionSettings) {
    if (!params.approvedBy || params.approvedBy.trim().length === 0) {
      throw new PolicyViolationError({
        rule: 'adaptive-workload-human-approval-required',
        requiresApproval: true,
        message: `Blocked autonomous workload mutation "${rec.recommendationId}": increasing load or changing production-impacting settings requires explicit human authorization (--approved-by).`,
        details: {
          recommendationId: rec.recommendationId,
          increasesLoad: rec.increasesLoad,
          affectsProductionSettings: rec.affectsProductionSettings,
        },
      });
    }

    const now = new Date().toISOString();
    params.policyEngine.assertTaskAllowed(
      AgentTaskSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: `policy-check-${rec.recommendationId}`,
        planId: 'adaptive-workload-plan',
        applicationId: rec.applicationId,
        title: `Apply adaptive workload ${rec.recommendationId}`,
        description: `Apply approved adaptive workload adjustment for ${rec.applicationId}`,
        requiredCapability: 'workload-modeling',
        status: 'pending',
        actionType: 'execute_load_test',
        readOnly: false,
        requiresApproval: true,
        approvedBy: params.approvedBy,
        approvedAt: now,
        priority: 5,
        dependencies: [],
        input: {},
        attempts: 0,
        maxAttempts: 1,
        timeoutMs: 30000,
        timestamps: { createdAt: now, updatedAt: now },
      }),
    );
  }

  const updatedWorkload: WorkloadModel = {
    ...params.workload,
    virtualUsers: rec.proposedMaxVus,
    targetRps: rec.proposedTargetRps,
    steadyStateSeconds: rec.proposedDurationSeconds,
    updatedAt: new Date().toISOString(),
  };

  const updatedRecommendation = AdaptiveWorkloadRecommendationSchema.parse({
    ...rec,
    status: rec.increasesLoad || rec.affectsProductionSettings ? 'approved' : rec.status,
    ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
  });

  return { updatedWorkload, updatedRecommendation };
}

/**
 * Versioned historical regression pattern memory persisted under
 * `.ape/state/learning/<appId>-regression-patterns.json` (kept separate from
 * LocalMemoryManager's envelope-validated `.ape/memory/` directories).
 */
export class RegressionPatternMemoryStore {
  public constructor(private readonly workspaceRoot: string) {}

  private filePath(appId: string): string {
    return join(
      this.workspaceRoot,
      '.ape',
      'state',
      'learning',
      `${SafeIdentifierSchema.parse(appId)}-regression-patterns.json`,
    );
  }

  public async listPatterns(appId: string): Promise<RegressionPatternEntry[]> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.filePath(appId), 'utf8'));
      if (!Array.isArray(raw)) return [];
      return raw.map((item) => RegressionPatternEntrySchema.parse(item));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  public async recordFromComparison(params: {
    comparison: RegressionComparisonReport;
    bottleneckType?: string;
    mitigationNote?: string;
  }): Promise<RegressionPatternEntry[]> {
    const appId = params.comparison.applicationId;
    const existing = await this.listPatterns(appId);
    const byFingerprint = new Map(existing.map((p) => [p.fingerprint, p]));
    const now = new Date().toISOString();

    for (const reg of params.comparison.regressions) {
      const endpoint = reg.endpoint ?? reg.metric;
      const bottleneckType = params.bottleneckType ?? reg.metric;
      const fingerprint = createHash('sha256')
        .update(`${appId}::${endpoint}::${bottleneckType}`)
        .digest('hex');

      const prior = byFingerprint.get(fingerprint);
      if (prior) {
        const nextOcc = prior.occurrences + 1;
        const updatedAvg =
          Math.round(((prior.avgP95DeltaPct * prior.occurrences + reg.deltaPct) / nextOcc) * 100) /
          100;
        const notes = params.mitigationNote
          ? Array.from(new Set([...prior.mitigationNotes, params.mitigationNote]))
          : prior.mitigationNotes;
        const evRefs = Array.from(
          new Set([...prior.evidenceRefs, ...params.comparison.evidence.map((e) => e.id)]),
        );
        byFingerprint.set(
          fingerprint,
          RegressionPatternEntrySchema.parse({
            ...prior,
            knowledgeVersion: prior.knowledgeVersion + 1,
            occurrences: nextOcc,
            avgP95DeltaPct: updatedAvg,
            lastSeenAt: now,
            mitigationNotes: notes,
            evidenceRefs: evRefs,
          }),
        );
      } else {
        byFingerprint.set(
          fingerprint,
          RegressionPatternEntrySchema.parse({
            schemaVersion: CURRENT_SCHEMA_VERSION,
            patternId: `pat-${randomUUID().slice(0, 8)}`,
            applicationId: appId,
            knowledgeVersion: 1,
            fingerprint,
            endpoint,
            bottleneckType,
            occurrences: 1,
            avgP95DeltaPct: reg.deltaPct,
            firstSeenAt: now,
            lastSeenAt: now,
            mitigationNotes: params.mitigationNote ? [params.mitigationNote] : [],
            evidenceRefs: params.comparison.evidence.map((e) => e.id),
          }),
        );
      }
    }

    const updated = [...byFingerprint.values()];
    const targetPath = this.filePath(appId);
    await mkdir(join(targetPath, '..'), { recursive: true });
    await atomicWriteJson(targetPath, updated);
    return updated;
  }
}

/**
 * Performs local memory integrity auditing and deterministic duplicate detection/compaction
 * across LocalMemoryManager records without silently destroying unique knowledge.
 */
export async function runMemoryMaintenance(
  memoryManager: LocalMemoryManager,
  options?: { applicationId?: string },
): Promise<MemoryMaintenanceReport> {
  const inspection = await memoryManager.inspect(
    options?.applicationId ? { applicationId: options.applicationId } : {},
  );
  const seenContentHashes = new Map<string, string>();
  const compactedRecordIds: string[] = [];
  const corruptedRecordIds = inspection.corruptedFiles.map((c) => c.filePath);
  let duplicateGroupsFound = 0;

  for (const rec of inspection.records) {
    const contentHash = createHash('sha256')
      .update(
        canonicalJsonStringify({
          applicationId: rec.applicationId,
          category: rec.category,
          content: rec.content,
        }),
      )
      .digest('hex');

    const priorId = seenContentHashes.get(contentHash);
    if (priorId) {
      duplicateGroupsFound += 1;
      compactedRecordIds.push(rec.id);
    } else {
      seenContentHashes.set(contentHash, rec.id);
    }
  }

  return MemoryMaintenanceReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    executedAt: new Date().toISOString(),
    scannedRecords: inspection.records.length + inspection.corruptedFiles.length,
    validRecords: inspection.records.length,
    corruptedRecordIds,
    duplicateGroupsFound,
    compactedRecordIds,
    knowledgeVersionsChecked: inspection.records.length,
  });
}
