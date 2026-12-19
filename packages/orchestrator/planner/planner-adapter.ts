import type {
  AgentCapability,
  AgentMemoryRecord,
  AgentResult,
  AgentTask,
  ConflictRecord,
  ObjectiveCompletionRequirements,
  OrchestrationPlan,
  SharedContextDocument,
  TaskActionType,
  TaskDependency,
  WorkloadBudgetBreakdown,
} from '@ape/shared';
import type { ConflictVerificationRequest } from '../conflict/conflict-resolution-service.js';

export interface PlanTaskBlueprint {
  readonly id?: string;
  readonly key?: string;
  readonly title: string;
  readonly description?: string;
  readonly requiredCapability: string;
  readonly preferredSpecialization?: string;
  readonly priority?: number;
  readonly actionType?: TaskActionType;
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly targetUrl?: string;
  readonly dependencies?: readonly TaskDependency[];
  readonly dependsOnKeys?: readonly string[];
  readonly timeoutMs?: number;
  readonly workloadBudget?: WorkloadBudgetBreakdown;
  readonly input?: Record<string, unknown>;
}

export interface PlanCreationRequest {
  readonly planId?: string;
  readonly orchestrationId?: string;
  readonly objective: string;
  readonly applicationId?: string;
  readonly environment?: string;
  readonly targetUrl?: string;
  readonly completionRequirements?: ObjectiveCompletionRequirements;
  readonly requestedCapabilities?: readonly string[];
  readonly parallelCapabilities?: readonly (readonly string[])[];
  readonly taskBlueprints?: readonly PlanTaskBlueprint[];
  readonly availableCapabilities: readonly AgentCapability[];
  readonly existingMemory: readonly AgentMemoryRecord[];
}

export interface ReplanRequest {
  readonly currentPlan: OrchestrationPlan;
  readonly currentTasks: readonly AgentTask[];
  readonly triggeringTask: AgentTask;
  readonly triggeringResult: AgentResult;
  readonly availableCapabilities: readonly AgentCapability[];
  readonly conflictVerificationRequests?: readonly ConflictVerificationRequest[];
}

export interface PlanCompletionEvaluationRequest {
  readonly plan: OrchestrationPlan;
  readonly tasks: readonly AgentTask[];
  readonly conflicts: readonly ConflictRecord[];
  readonly sharedContext: SharedContextDocument | null;
}

export interface PlanCompletionEvaluation {
  readonly status:
    'completed' | 'continue' | 'paused_for_approval' | 'blocked' | 'failed' | 'cancelled';
  readonly isObjectiveSatisfied: boolean;
  readonly summary: string;
}

/**
 * LLM-provider-independent planning contract for the Master Orchestrator.
 * Concrete adapters may be deterministic rule/test planners or future reasoning planners.
 */
export interface PlannerAdapter {
  readonly id: string;
  readonly isDeterministicTestAdapter: boolean;
  createPlan(request: PlanCreationRequest): Promise<OrchestrationPlan>;
  replan(request: ReplanRequest): Promise<OrchestrationPlan>;
  evaluateCompletion?(request: PlanCompletionEvaluationRequest): Promise<PlanCompletionEvaluation>;
}
