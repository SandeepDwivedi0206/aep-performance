import {
  ValidationError,
  type PerformanceTestType,
  type TimeoutResolutionSource,
  type WorkloadBudgetBreakdown,
} from '@ape/shared';
import type { SecurityPolicyConfig } from './policy-schema.js';

/**
 * Finite hard upper bounds that prevent infinite or unbounded execution
 * regardless of misconfigured policy or caller arguments.
 */
export const MIN_TASK_TIMEOUT_MS = 1;
export const HARD_MAX_STANDARD_TASK_TIMEOUT_MS = 600_000; // 10 minutes
export const HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS = 4_200_000; // 70 minutes
export const HARD_MAX_ORCHESTRATION_DURATION_MS = 7_200_000; // 2 hours
export const MAX_LOAD_EXECUTION_OVERHEAD_MS = 65_000; // 20s startup + 15s collection + 30s buffer

export const ENGINE_STARTUP_OVERHEAD_MS: Readonly<
  Record<'k6' | 'jmeter' | 'deterministic', number>
> = {
  jmeter: 20_000, // JVM cold start, plugin/script load, JMeter engine initialization
  k6: 5_000, // Go runtime init and JS script bundle parsing
  deterministic: 1_000,
};

export const ENGINE_COLLECTION_OVERHEAD_MS: Readonly<
  Record<'k6' | 'jmeter' | 'deterministic', number>
> = {
  jmeter: 15_000, // Thread graceful teardown, JTL flush, JTL parsing, SHA-256 manifest
  k6: 10_000, // Summary flush, JSON parsing, SHA-256 manifest
  deterministic: 2_000,
};

export interface WorkloadScheduleDurationInput {
  readonly testType: PerformanceTestType;
  readonly durationSeconds?: number;
  readonly rampUpSeconds?: number;
  readonly rampDownSeconds?: number;
  readonly stressSteps?: number;
  readonly spikeHoldSeconds?: number;
}

export interface ResolvedWorkloadScheduleDurations {
  readonly rampUpSeconds: number;
  readonly steadyStateSeconds: number;
  readonly rampDownSeconds: number;
  readonly totalWorkloadSeconds: number;
  readonly stepDurationSeconds?: number;
  readonly spikeHoldSeconds?: number;
}

export interface WorkloadExecutionBudgetInput {
  readonly engine: 'k6' | 'jmeter' | 'deterministic';
  readonly rampUpSeconds: number;
  readonly steadyStateSeconds: number;
  readonly rampDownSeconds: number;
  readonly stagesDurationSeconds?: number;
  readonly startupOverheadMs?: number;
  readonly resultCollectionOverheadMs?: number;
  readonly safetyBufferMs?: number;
}

export interface ResolveTaskTimeoutInput {
  readonly requiredCapability?: string;
  readonly actionType?: string;
  readonly explicitTaskTimeoutMs?: number;
  readonly workloadBudget?: WorkloadBudgetBreakdown;
  readonly agentDefaultTimeoutMs?: number;
  readonly policyConfig: Readonly<SecurityPolicyConfig>;
  readonly allowExplicitBelowBudget?: boolean;
}

export interface ResolvedTaskTimeout {
  readonly plannedTimeoutMs: number;
  readonly effectiveTimeoutMs: number;
  readonly policyCeilingMs: number;
  readonly source: TimeoutResolutionSource;
  readonly clampedByPolicy: boolean;
  readonly isLoadExecutionTask: boolean;
  readonly budgetBreakdown?: WorkloadBudgetBreakdown;
  readonly warnings: readonly string[];
}

export function isLoadExecutionTask(input: {
  readonly requiredCapability?: string;
  readonly actionType?: string;
}): boolean {
  return input.requiredCapability === 'load-execution' || input.actionType === 'execute_load_test';
}

export function assertFinitePositiveTimeoutMs(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`${label} must be a finite positive number of milliseconds`, {
      label,
      value,
    });
  }
  return Math.max(MIN_TASK_TIMEOUT_MS, Math.floor(value));
}

/**
 * Canonical duration parser shared across CLI, workload modeling, script compilation,
 * and execution timeout budgeting. Accepts positive numbers (seconds) or strings like
 * "3s", "90s", "2m", "1h", "500ms".
 */
export function parseDurationToSeconds(raw: string | number | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.round(raw));
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const match = /^(\d+)(ms|s|sec|secs|m|min|mins|h|hr|hrs)?$/i.exec(raw.trim());
  if (!match?.[1]) {
    return undefined;
  }
  const value = Number.parseInt(match[1], 10);
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const unit = (match[2] ?? 's').toLowerCase();
  if (unit === 'ms') return Math.max(1, Math.round(value / 1000));
  if (unit.startsWith('h')) return value * 3600;
  if (unit.startsWith('m')) return value * 60;
  return value;
}

/**
 * Computes consistent ramp-up, steady-state, ramp-down, and total workload durations
 * shared across CLI planning, `buildWorkloadProfile`, script compilers, and execution budgeting.
 */
export function resolveWorkloadScheduleDurations(
  input: WorkloadScheduleDurationInput,
): ResolvedWorkloadScheduleDurations {
  const requestedSteady = input.durationSeconds ?? (input.testType === 'endurance' ? 600 : 60);
  const shortScaledRamp =
    input.durationSeconds !== undefined && input.durationSeconds < 30
      ? Math.max(1, Math.min(15, Math.floor(input.durationSeconds / 3)))
      : undefined;

  if (input.testType === 'load') {
    const rampUpSeconds = Math.max(1, Math.round(input.rampUpSeconds ?? shortScaledRamp ?? 15));
    const steadyStateSeconds = Math.max(1, Math.round(requestedSteady));
    const rampDownSeconds = Math.max(1, Math.round(input.rampDownSeconds ?? shortScaledRamp ?? 15));
    return {
      rampUpSeconds,
      steadyStateSeconds,
      rampDownSeconds,
      totalWorkloadSeconds: rampUpSeconds + steadyStateSeconds + rampDownSeconds,
    };
  }

  if (input.testType === 'stress') {
    const steps = Math.max(2, Math.min(8, Math.round(input.stressSteps ?? 4)));
    const stepDurationSeconds = Math.max(10, Math.round(requestedSteady / steps));
    const rampDownSeconds = Math.max(5, Math.round(input.rampDownSeconds ?? 15));
    const rampUpSeconds = stepDurationSeconds;
    const steadyStateSeconds = stepDurationSeconds * (steps - 1);
    return {
      rampUpSeconds,
      steadyStateSeconds,
      rampDownSeconds,
      stepDurationSeconds,
      totalWorkloadSeconds: stepDurationSeconds * steps + rampDownSeconds,
    };
  }

  if (input.testType === 'spike') {
    const rampUpSeconds = Math.max(5, Math.round(input.rampUpSeconds ?? 15));
    const spikeHoldSeconds = Math.max(10, Math.round(input.spikeHoldSeconds ?? 20));
    const steadyStateSeconds = Math.max(20, Math.round(requestedSteady));
    const rampDownSeconds = Math.max(5, Math.round(input.rampDownSeconds ?? 15));
    const recoveryDuration = Math.max(5, Math.round(rampUpSeconds / 2));
    const postSpikeDuration = Math.max(10, Math.round(steadyStateSeconds * 0.5));
    return {
      rampUpSeconds,
      steadyStateSeconds,
      rampDownSeconds,
      spikeHoldSeconds,
      totalWorkloadSeconds:
        rampUpSeconds +
        5 +
        spikeHoldSeconds +
        recoveryDuration +
        postSpikeDuration +
        rampDownSeconds,
    };
  }

  // Endurance
  const rampUpSeconds = Math.max(10, Math.round(input.rampUpSeconds ?? 30));
  const steadyStateSeconds = Math.max(120, Math.round(requestedSteady));
  const rampDownSeconds = Math.max(10, Math.round(input.rampDownSeconds ?? 30));
  return {
    rampUpSeconds,
    steadyStateSeconds,
    rampDownSeconds,
    totalWorkloadSeconds: rampUpSeconds + steadyStateSeconds + rampDownSeconds,
  };
}

/**
 * Computes a realistic, finite execution timeout budget for a load workload,
 * explicitly accounting for engine startup (e.g. JMeter JVM), ramp-up, steady-state,
 * ramp-down (or multi-stage schedule), result collection/JTL parsing, and safety headroom.
 */
export function calculateWorkloadExecutionBudget(
  input: WorkloadExecutionBudgetInput,
): WorkloadBudgetBreakdown {
  const rampUpMs = Math.max(0, Math.round(input.rampUpSeconds * 1000));
  const steadyStateMs = Math.max(0, Math.round(input.steadyStateSeconds * 1000));
  const rampDownMs = Math.max(0, Math.round(input.rampDownSeconds * 1000));
  const workloadDurationMs =
    input.stagesDurationSeconds !== undefined
      ? Math.max(0, Math.round(input.stagesDurationSeconds * 1000))
      : rampUpMs + steadyStateMs + rampDownMs;

  const startupOverheadMs = Math.max(
    0,
    Math.round(input.startupOverheadMs ?? ENGINE_STARTUP_OVERHEAD_MS[input.engine]),
  );
  const resultCollectionOverheadMs = Math.max(
    0,
    Math.round(input.resultCollectionOverheadMs ?? ENGINE_COLLECTION_OVERHEAD_MS[input.engine]),
  );
  const defaultSafetyBufferMs =
    input.engine === 'deterministic'
      ? 2_000
      : Math.min(30_000, Math.max(10_000, Math.round(workloadDurationMs * 0.1)));
  const safetyBufferMs = Math.max(0, Math.round(input.safetyBufferMs ?? defaultSafetyBufferMs));

  const totalBudgetMs = Math.max(
    MIN_TASK_TIMEOUT_MS,
    workloadDurationMs + startupOverheadMs + resultCollectionOverheadMs + safetyBufferMs,
  );

  return {
    engine: input.engine,
    rampUpMs,
    steadyStateMs,
    rampDownMs,
    workloadDurationMs,
    startupOverheadMs,
    resultCollectionOverheadMs,
    safetyBufferMs,
    totalBudgetMs,
  };
}

/**
 * Computes the effective finite policy ceiling for load-execution tasks.
 * Standard tasks remain bounded by `policy.maxTaskTimeoutMs` (e.g. 120s), whereas
 * approved load-execution tasks may run up to `policy.maxLoadExecutionTimeoutMs` or
 * `policy.loadSafetyPolicy.maxTestDurationSeconds * 1000 + overhead` (always capped at
 * `HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS` to prevent infinite execution).
 */
export function getEffectiveMaxLoadExecutionTimeoutMs(
  policyConfig: Readonly<SecurityPolicyConfig>,
): number {
  if (policyConfig.maxLoadExecutionTimeoutMs !== undefined) {
    return Math.min(
      assertFinitePositiveTimeoutMs(
        policyConfig.maxLoadExecutionTimeoutMs,
        'maxLoadExecutionTimeoutMs',
      ),
      HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS,
    );
  }
  const derivedFromLoadSafety =
    policyConfig.loadSafetyPolicy.maxTestDurationSeconds * 1000 + MAX_LOAD_EXECUTION_OVERHEAD_MS;
  return Math.min(
    HARD_MAX_LOAD_EXECUTION_TIMEOUT_MS,
    Math.max(policyConfig.maxTaskTimeoutMs, derivedFromLoadSafety),
  );
}

export function getEffectiveMaxTaskTimeoutMs(
  policyConfig: Readonly<SecurityPolicyConfig>,
  taskContext: { readonly requiredCapability?: string; readonly actionType?: string },
): number {
  if (isLoadExecutionTask(taskContext)) {
    return getEffectiveMaxLoadExecutionTimeoutMs(policyConfig);
  }
  return Math.min(policyConfig.maxTaskTimeoutMs, HARD_MAX_STANDARD_TASK_TIMEOUT_MS);
}

/**
 * Canonical timeout resolution with explicit precedence:
 *
 *   1. `workload_budget` (for load-execution tasks with computed workload budget;
 *      if caller also specifies `explicitTaskTimeoutMs >= workloadBudget`, `explicit_task` wins;
 *      if `explicitTaskTimeoutMs < workloadBudget`, elevates to `workload_budget` with a warning
 *      unless `allowExplicitBelowBudget` is explicitly enabled).
 *   2. `explicit_task` (explicit blueprint or caller timeout override).
 *   3. `agent_default` (preserves agent-specific timeout requirements: fast analysis vs load).
 *   4. `policy_default` (`policyConfig.defaultTaskTimeoutMs`).
 *
 * Finally enforces the finite policy ceiling (`maxTaskTimeoutMs` for standard tasks,
 * `getEffectiveMaxLoadExecutionTimeoutMs()` for load-execution tasks) and hard upper bounds.
 */
export function resolveEffectiveTaskTimeout(input: ResolveTaskTimeoutInput): ResolvedTaskTimeout {
  const loadTask = isLoadExecutionTask(input);
  const policyCeilingMs = getEffectiveMaxTaskTimeoutMs(input.policyConfig, input);
  const warnings: string[] = [];

  const explicitMs =
    input.explicitTaskTimeoutMs !== undefined
      ? assertFinitePositiveTimeoutMs(input.explicitTaskTimeoutMs, 'explicitTaskTimeoutMs')
      : undefined;
  const agentDefaultMs =
    input.agentDefaultTimeoutMs !== undefined &&
    Number.isFinite(input.agentDefaultTimeoutMs) &&
    input.agentDefaultTimeoutMs > 0
      ? Math.floor(input.agentDefaultTimeoutMs)
      : undefined;
  const policyDefaultMs = assertFinitePositiveTimeoutMs(
    input.policyConfig.defaultTaskTimeoutMs,
    'defaultTaskTimeoutMs',
  );

  let plannedTimeoutMs: number;
  let source: TimeoutResolutionSource;

  if (loadTask && input.workloadBudget) {
    const budgetMs = assertFinitePositiveTimeoutMs(
      input.workloadBudget.totalBudgetMs,
      'workloadBudget.totalBudgetMs',
    );
    if (explicitMs !== undefined) {
      if (explicitMs >= budgetMs || input.allowExplicitBelowBudget) {
        plannedTimeoutMs = explicitMs;
        source = 'explicit_task';
        if (explicitMs < budgetMs) {
          warnings.push(
            `Explicit timeout (${explicitMs}ms) is below calculated workload budget (${budgetMs}ms).`,
          );
        }
      } else {
        plannedTimeoutMs = budgetMs;
        source = 'workload_budget';
        warnings.push(
          `Explicit task timeout (${explicitMs}ms) was shorter than calculated workload budget (${budgetMs}ms); elevated to workload budget.`,
        );
      }
    } else {
      plannedTimeoutMs = budgetMs;
      source = 'workload_budget';
    }
  } else if (explicitMs !== undefined) {
    plannedTimeoutMs = explicitMs;
    source = 'explicit_task';
  } else if (agentDefaultMs !== undefined) {
    plannedTimeoutMs = agentDefaultMs;
    source = 'agent_default';
  } else {
    plannedTimeoutMs = policyDefaultMs;
    source = 'policy_default';
  }

  const clampedByPolicy = plannedTimeoutMs > policyCeilingMs;
  const effectiveTimeoutMs = Math.max(
    MIN_TASK_TIMEOUT_MS,
    Math.min(plannedTimeoutMs, policyCeilingMs),
  );
  if (clampedByPolicy) {
    warnings.push(
      `Planned timeout (${plannedTimeoutMs}ms, source=${source}) exceeded policy ceiling (${policyCeilingMs}ms) and was capped to ${effectiveTimeoutMs}ms.`,
    );
  }

  return {
    plannedTimeoutMs,
    effectiveTimeoutMs,
    policyCeilingMs,
    source,
    clampedByPolicy,
    isLoadExecutionTask: loadTask,
    ...(input.workloadBudget ? { budgetBreakdown: input.workloadBudget } : {}),
    warnings,
  };
}
