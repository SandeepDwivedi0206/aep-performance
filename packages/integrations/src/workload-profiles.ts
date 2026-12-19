import { createHash } from 'node:crypto';
import {
  resolveWorkloadScheduleDurations,
  type PolicyDecision,
  type PolicyEngine,
} from '@ape/policy';
import {
  CURRENT_SCHEMA_VERSION,
  ValidationError,
  WorkloadModelSchema,
  WorkloadSafetyBoundsSchema,
  type JourneyWeight,
  type PerformanceTestType,
  type SlaThresholds,
  type WorkloadModel,
  type WorkloadModelType,
  type WorkloadSafetyBounds,
  type WorkloadStage,
  type WorkloadStopCondition,
} from '@ape/shared';

export interface BuildWorkloadProfileInput {
  readonly id?: string;
  readonly applicationId: string;
  readonly environment?: string;
  readonly name?: string;
  readonly testType: PerformanceTestType;
  readonly modelType?: WorkloadModelType;
  readonly virtualUsers?: number;
  readonly baselineVus?: number;
  readonly peakVus?: number;
  readonly approvedMaxVus?: number;
  readonly targetRps?: number;
  readonly rampUpSeconds?: number;
  readonly steadyStateSeconds?: number;
  readonly rampDownSeconds?: number;
  readonly stressSteps?: number;
  readonly spikeHoldSeconds?: number;
  readonly thinkTimeMs?: number;
  readonly pacingMs?: number;
  readonly errorBudgetPercent?: number;
  readonly journeyDistribution: readonly JourneyWeight[];
  readonly slaThresholds?: Partial<SlaThresholds>;
  readonly stopConditions?: readonly WorkloadStopCondition[];
  readonly safetyBounds?: Partial<WorkloadSafetyBounds>;
  readonly testDataDistribution?: WorkloadModel['testDataDistribution'];
}

export interface EnforceWorkloadSafetyOptions {
  readonly targetUrl: string;
  readonly environment?: string;
  readonly approvedBy?: string;
  readonly approvedMaxVus?: number;
  readonly extraAllowedDomains?: string[];
}

function buildLoadStages(params: {
  virtualUsers: number;
  targetRps: number;
  modelType: WorkloadModelType;
  rampUpSeconds: number;
  steadyStateSeconds: number;
  rampDownSeconds: number;
}): WorkloadStage[] {
  const mk = (durationSeconds: number, value: number, label: string): WorkloadStage => ({
    durationSeconds: Math.max(1, Math.round(durationSeconds)),
    ...(params.modelType === 'arrival_rate'
      ? { targetRps: Math.max(0, value) }
      : { targetVus: Math.max(0, Math.round(value)) }),
    label,
  });
  const peak = params.modelType === 'arrival_rate' ? params.targetRps : params.virtualUsers;
  return [
    mk(params.rampUpSeconds, peak, 'ramp-up'),
    mk(params.steadyStateSeconds, peak, 'steady-state'),
    mk(params.rampDownSeconds, 0, 'ramp-down'),
  ];
}

function buildStressStages(params: {
  baselineVus: number;
  cappedPeakVus: number;
  steps: number;
  stepDurationSeconds: number;
  rampDownSeconds: number;
}): WorkloadStage[] {
  const stepCount = Math.max(2, Math.min(8, Math.round(params.steps)));
  const start = Math.max(1, Math.min(params.baselineVus, params.cappedPeakVus));
  const stages: WorkloadStage[] = [];

  for (let i = 0; i < stepCount; i++) {
    const ratio = stepCount === 1 ? 1 : i / (stepCount - 1);
    const target = Math.min(
      params.cappedPeakVus,
      Math.max(1, Math.round(start + (params.cappedPeakVus - start) * ratio)),
    );
    stages.push({
      durationSeconds: Math.max(1, Math.round(params.stepDurationSeconds)),
      targetVus: target,
      label: `stress-step-${i + 1}`,
    });
  }

  stages.push({
    durationSeconds: Math.max(1, Math.round(params.rampDownSeconds)),
    targetVus: 0,
    label: 'ramp-down',
  });

  return stages;
}

function buildSpikeStages(params: {
  baselineVus: number;
  spikePeakVus: number;
  rampUpSeconds: number;
  spikeHoldSeconds: number;
  steadyStateSeconds: number;
  rampDownSeconds: number;
}): WorkloadStage[] {
  const baseline = Math.max(1, Math.min(params.baselineVus, params.spikePeakVus));
  const spike = Math.max(baseline, params.spikePeakVus);
  const recoveryDuration = Math.max(5, Math.round(params.rampUpSeconds / 2));
  return [
    { durationSeconds: Math.max(5, params.rampUpSeconds), targetVus: baseline, label: 'baseline' },
    { durationSeconds: 5, targetVus: spike, label: 'spike-surge' },
    {
      durationSeconds: Math.max(10, params.spikeHoldSeconds),
      targetVus: spike,
      label: 'spike-hold',
    },
    { durationSeconds: recoveryDuration, targetVus: baseline, label: 'spike-recovery' },
    {
      durationSeconds: Math.max(10, Math.round(params.steadyStateSeconds * 0.5)),
      targetVus: baseline,
      label: 'post-spike-baseline',
    },
    { durationSeconds: Math.max(5, params.rampDownSeconds), targetVus: 0, label: 'ramp-down' },
  ];
}

function buildEnduranceStages(params: {
  virtualUsers: number;
  rampUpSeconds: number;
  steadyStateSeconds: number;
  rampDownSeconds: number;
}): WorkloadStage[] {
  return [
    {
      durationSeconds: Math.max(10, params.rampUpSeconds),
      targetVus: params.virtualUsers,
      label: 'endurance-ramp-up',
    },
    {
      durationSeconds: Math.max(120, params.steadyStateSeconds),
      targetVus: params.virtualUsers,
      label: 'endurance-sustained-plateau',
    },
    {
      durationSeconds: Math.max(10, params.rampDownSeconds),
      targetVus: 0,
      label: 'endurance-ramp-down',
    },
  ];
}

/**
 * Builds a validated Load, Stress, Spike, or Endurance `WorkloadModel` with explicit
 * multi-stage schedules, SLA thresholds, error budgets, stop conditions, and safety bounds.
 *
 * Stress profiles are strictly capped at `approvedMaxVus` and NEVER auto-escalate past it.
 */
export function buildWorkloadProfile(input: BuildWorkloadProfileInput): WorkloadModel {
  if (input.journeyDistribution.length === 0) {
    throw new ValidationError(
      'Workload profile requires at least one journey in journeyDistribution',
    );
  }

  const now = new Date().toISOString();
  const environment = input.environment ?? 'local';
  const modelType: WorkloadModelType = input.modelType ?? 'concurrency';
  const baseVus = input.virtualUsers ?? 10;
  const targetRps = input.targetRps ?? Math.max(1, baseVus);
  const thinkTimeMs = input.thinkTimeMs ?? 1000;
  const pacingMs = input.pacingMs ?? 0;

  const schedule = resolveWorkloadScheduleDurations({
    testType: input.testType,
    ...(input.steadyStateSeconds !== undefined
      ? { durationSeconds: input.steadyStateSeconds }
      : {}),
    ...(input.rampUpSeconds !== undefined ? { rampUpSeconds: input.rampUpSeconds } : {}),
    ...(input.rampDownSeconds !== undefined ? { rampDownSeconds: input.rampDownSeconds } : {}),
    ...(input.stressSteps !== undefined ? { stressSteps: input.stressSteps } : {}),
    ...(input.spikeHoldSeconds !== undefined ? { spikeHoldSeconds: input.spikeHoldSeconds } : {}),
  });

  let stages: WorkloadStage[];
  let effectivePeakVus = baseVus;
  let rampUpSeconds = schedule.rampUpSeconds;
  let steadyStateSeconds = schedule.steadyStateSeconds;
  const rampDownSeconds = schedule.rampDownSeconds;

  if (input.testType === 'load') {
    effectivePeakVus =
      input.approvedMaxVus !== undefined ? Math.min(baseVus, input.approvedMaxVus) : baseVus;
    stages = buildLoadStages({
      virtualUsers: effectivePeakVus,
      targetRps,
      modelType,
      rampUpSeconds,
      steadyStateSeconds,
      rampDownSeconds,
    });
  } else if (input.testType === 'stress') {
    const requestedPeak = input.peakVus ?? Math.max(baseVus * 2, baseVus + 10);
    // Strict escalation cap: NEVER auto-escalate past approvedMaxVus
    const cap = input.approvedMaxVus ?? input.safetyBounds?.approvedMaxVus ?? requestedPeak;
    effectivePeakVus = Math.max(1, Math.min(requestedPeak, cap));
    const baselineVus = Math.max(
      1,
      Math.min(input.baselineVus ?? Math.ceil(effectivePeakVus * 0.25), effectivePeakVus),
    );
    const steps = input.stressSteps ?? 4;
    const stepDurationSeconds =
      schedule.stepDurationSeconds ?? Math.max(10, Math.round(steadyStateSeconds / steps));
    stages = buildStressStages({
      baselineVus,
      cappedPeakVus: effectivePeakVus,
      steps,
      stepDurationSeconds,
      rampDownSeconds,
    });
    rampUpSeconds = schedule.rampUpSeconds;
    steadyStateSeconds = schedule.steadyStateSeconds;
  } else if (input.testType === 'spike') {
    const requestedSpike = input.peakVus ?? Math.max(baseVus * 3, baseVus + 20);
    const cap = input.approvedMaxVus ?? input.safetyBounds?.approvedMaxVus;
    effectivePeakVus =
      cap !== undefined ? Math.max(1, Math.min(requestedSpike, cap)) : requestedSpike;
    const baselineVus = Math.max(
      1,
      Math.min(input.baselineVus ?? Math.ceil(baseVus * 0.5), effectivePeakVus),
    );
    const spikeHoldSeconds = schedule.spikeHoldSeconds ?? 20;
    stages = buildSpikeStages({
      baselineVus,
      spikePeakVus: effectivePeakVus,
      rampUpSeconds,
      spikeHoldSeconds,
      steadyStateSeconds,
      rampDownSeconds,
    });
  } else {
    // Endurance
    effectivePeakVus =
      input.approvedMaxVus !== undefined ? Math.min(baseVus, input.approvedMaxVus) : baseVus;
    stages = buildEnduranceStages({
      virtualUsers: effectivePeakVus,
      rampUpSeconds,
      steadyStateSeconds,
      rampDownSeconds,
    });
  }

  const totalDurationSeconds = stages.reduce((sum, s) => sum + s.durationSeconds, 0);

  const slaThresholds: SlaThresholds = {
    p95Ms: input.slaThresholds?.p95Ms ?? (input.testType === 'stress' ? 1000 : 500),
    p99Ms: input.slaThresholds?.p99Ms ?? (input.testType === 'stress' ? 2000 : 1000),
    maxErrorRatePct:
      input.slaThresholds?.maxErrorRatePct ??
      (input.testType === 'stress' || input.testType === 'spike' ? 5 : 1),
    minThroughputRps: input.slaThresholds?.minThroughputRps ?? 1,
  };

  const errorBudgetPercent = input.errorBudgetPercent ?? slaThresholds.maxErrorRatePct;

  const defaultStopConditions: WorkloadStopCondition[] = [
    {
      metric: 'http_req_failed',
      threshold: Math.min(100, Math.max(errorBudgetPercent * 2, 5)),
      operator: '>',
      abortTest: true,
    },
    {
      metric: 'http_req_duration_p95',
      threshold: slaThresholds.p95Ms * (input.testType === 'endurance' ? 1.5 : 2),
      operator: '>',
      abortTest: true,
    },
  ];
  if (input.testType === 'endurance') {
    defaultStopConditions.push({
      metric: 'latency_degradation_pct',
      threshold: 25,
      operator: '>',
      abortTest: true,
    });
  }

  const safetyBounds = WorkloadSafetyBoundsSchema.parse({
    maxConcurrentUsers: input.safetyBounds?.maxConcurrentUsers ?? Math.max(effectivePeakVus, 100),
    maxRequestRateRps: input.safetyBounds?.maxRequestRateRps ?? Math.max(targetRps, 200),
    maxDurationSeconds:
      input.safetyBounds?.maxDurationSeconds ?? Math.max(totalDurationSeconds, 600),
    stopOnErrorRatePercent:
      input.safetyBounds?.stopOnErrorRatePercent ??
      Math.min(100, Math.max(errorBudgetPercent * 2, 5)),
    stopOnP95LatencyMs: input.safetyBounds?.stopOnP95LatencyMs ?? slaThresholds.p95Ms * 2,
    blockProductionTargets: input.safetyBounds?.blockProductionTargets ?? true,
    ...(input.approvedMaxVus !== undefined
      ? { approvedMaxVus: input.approvedMaxVus }
      : input.safetyBounds?.approvedMaxVus !== undefined
        ? { approvedMaxVus: input.safetyBounds.approvedMaxVus }
        : {}),
  });

  const hashSuffix = createHash('sha256')
    .update(`${input.applicationId}:${input.testType}:${effectivePeakVus}:${totalDurationSeconds}`)
    .digest('hex')
    .slice(0, 6);
  const id = input.id ?? `wl-${input.testType}-${hashSuffix}`;

  return WorkloadModelSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id,
    applicationId: input.applicationId,
    environment,
    name:
      input.name ?? `${input.applicationId} ${input.testType} profile (${effectivePeakVus} VUs)`,
    modelType,
    testType: input.testType,
    virtualUsers: effectivePeakVus,
    targetRps,
    maxVirtualUsers: Math.max(effectivePeakVus, input.approvedMaxVus ?? effectivePeakVus),
    rampUpSeconds,
    steadyStateSeconds,
    rampDownSeconds,
    stages,
    thinkTimeMs,
    thinkTimeSeconds: Number((thinkTimeMs / 1000).toFixed(3)),
    pacingMs,
    pacingSeconds: Number((pacingMs / 1000).toFixed(3)),
    errorBudgetPercent,
    stopConditions: input.stopConditions ? [...input.stopConditions] : defaultStopConditions,
    safetyBounds,
    journeyDistribution: [...input.journeyDistribution],
    slaThresholds,
    testDataDistribution: input.testDataDistribution ?? 'per_vu_unique',
    createdAt: now,
    updatedAt: now,
  });
}

export function computeWorkloadPeakMetrics(workload: WorkloadModel): {
  peakVus: number;
  peakRps: number;
  durationSeconds: number;
} {
  const stageVus = (workload.stages ?? [])
    .map((s) => s.targetVus ?? 0)
    .filter((v) => Number.isFinite(v));
  const stageRps = (workload.stages ?? [])
    .map((s) => s.targetRps ?? 0)
    .filter((v) => Number.isFinite(v));

  const peakVus = Math.max(workload.virtualUsers, ...stageVus);
  const peakRps = Math.max(workload.targetRps, ...stageRps);
  const durationSeconds =
    workload.stages && workload.stages.length > 0
      ? workload.stages.reduce((sum, s) => sum + s.durationSeconds, 0)
      : workload.rampUpSeconds + workload.steadyStateSeconds + workload.rampDownSeconds;

  return { peakVus, peakRps, durationSeconds };
}

/**
 * Enforces centralized PolicyEngine load-test safety bounds (allowlist, max VUs, max RPS,
 * max duration, production target restrictions, stress test approval & escalation cap).
 */
export function enforceWorkloadSafetyPolicy(
  workload: WorkloadModel,
  policy: PolicyEngine,
  options: EnforceWorkloadSafetyOptions,
): PolicyDecision {
  const { peakVus, peakRps, durationSeconds } = computeWorkloadPeakMetrics(workload);
  const testType: PerformanceTestType = workload.testType ?? 'load';
  const effectiveApprovedMaxVus = options.approvedMaxVus ?? workload.safetyBounds?.approvedMaxVus;

  return policy.assertLoadTestWithinSafetyBounds({
    targetUrl: options.targetUrl,
    environment: options.environment ?? workload.environment,
    testType,
    peakVus,
    ...(workload.modelType === 'arrival_rate' ? { peakRps } : {}),
    durationSeconds,
    ...(options.approvedBy ? { approvedBy: options.approvedBy } : {}),
    ...(effectiveApprovedMaxVus !== undefined ? { approvedMaxVus: effectiveApprovedMaxVus } : {}),
    ...(options.extraAllowedDomains ? { extraAllowedDomains: options.extraAllowedDomains } : {}),
  });
}
