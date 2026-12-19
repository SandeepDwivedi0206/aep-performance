import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  SafeIdentifierSchema,
  TaskActionTypeSchema,
  type TimeoutResolutionSource,
} from '@ape/shared';

export const DelegationLimitsSchema = z.object({
  maxDelegationDepth: z.number().int().nonnegative().default(3),
  maxTasksPerPlan: z.number().int().positive().default(25),
  maxConcurrentTasks: z.number().int().positive().default(4),
  maxReplanIterations: z.number().int().nonnegative().default(5),
  maxOrchestrationDurationMs: z.number().int().positive().default(300000),
});
export type DelegationLimits = z.infer<typeof DelegationLimitsSchema>;
export type DelegationLimitsInput = z.input<typeof DelegationLimitsSchema>;

export const AuthPolicySchema = z.object({
  allowedAuthOrigins: z.array(z.string().min(1)).default([]),
  failClosedOnAuthFailure: z.boolean().default(true),
  requireApprovalForInteractiveAuth: z.boolean().default(true),
  requireApprovalForCredentialExchange: z.boolean().default(true),
  allowCrossOriginTokenPropagation: z.boolean().default(false),
});
export type AuthPolicy = z.infer<typeof AuthPolicySchema>;
export type AuthPolicyInput = z.input<typeof AuthPolicySchema>;

export const LoadSafetyPolicySchema = z.object({
  maxConcurrentUsers: z.number().int().positive().default(100),
  maxRequestRateRps: z.number().positive().default(200),
  maxTestDurationSeconds: z.number().int().positive().default(3600),
  blockProductionTargetsByDefault: z.boolean().default(true),
  requireApprovalForStressTest: z.boolean().default(true),
  requireApprovalForMutatingApiVerification: z.boolean().default(true),
  allowProductionApiVerification: z.boolean().default(false),
});
export type LoadSafetyPolicy = z.infer<typeof LoadSafetyPolicySchema>;
export type LoadSafetyPolicyInput = z.input<typeof LoadSafetyPolicySchema>;

export const SecurityPolicyConfigSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema.default('default-local-policy'),
  name: z.string().min(1).default('Default Local-First Safe Exploration Policy'),
  allowedDomains: z.array(z.string().min(1)).default(['localhost', '127.0.0.1']),
  allowedPorts: z.array(z.number().int().min(1).max(65535)).optional(),
  maxResponseBytes: z
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024),
  readOnlyByDefault: z.boolean().default(true),
  approvalRequiredActions: z
    .array(TaskActionTypeSchema)
    .default([
      'mutate_data',
      'execute_load_test',
      'modify_script_baseline',
      'external_network_write',
    ]),
  maxTaskAttempts: z.number().int().positive().default(3),
  defaultTaskTimeoutMs: z.number().int().positive().default(30000),
  maxTaskTimeoutMs: z.number().int().positive().default(120000),
  maxLoadExecutionTimeoutMs: z.number().int().positive().optional(),
  maxOrchestrationDurationMs: z.number().int().positive().default(300000),
  maxReplanIterations: z.number().int().nonnegative().default(5),
  delegationLimits: DelegationLimitsSchema.default({
    maxDelegationDepth: 3,
    maxTasksPerPlan: 25,
    maxConcurrentTasks: 4,
    maxReplanIterations: 5,
    maxOrchestrationDurationMs: 300000,
  }),
  authPolicy: AuthPolicySchema.default({
    allowedAuthOrigins: [],
    failClosedOnAuthFailure: true,
    requireApprovalForInteractiveAuth: true,
    requireApprovalForCredentialExchange: true,
    allowCrossOriginTokenPropagation: false,
  }),
  loadSafetyPolicy: LoadSafetyPolicySchema.default({
    maxConcurrentUsers: 100,
    maxRequestRateRps: 200,
    maxTestDurationSeconds: 3600,
    blockProductionTargetsByDefault: true,
    requireApprovalForStressTest: true,
    requireApprovalForMutatingApiVerification: true,
    allowProductionApiVerification: false,
  }),
});
export type SecurityPolicyConfig = z.output<typeof SecurityPolicyConfigSchema>;
export type SecurityPolicyConfigInput = z.input<typeof SecurityPolicyConfigSchema>;

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly status: 'allowed' | 'denied' | 'needs_approval';
  readonly rule?:
    | 'allowed_domains'
    | 'ssrf_protection'
    | 'read_only_by_default'
    | 'approval_required'
    | 'max_task_attempts'
    | 'execution_timeout'
    | 'delegation_limits'
    | 'replan_limits'
    | 'orchestration_duration'
    | 'auth_origin_validation'
    | 'auth_fail_closed'
    | 'cross_origin_token_leak'
    | 'load_safety_bounds'
    | 'production_target_restriction'
    | 'mutating_api_verification';
  readonly reason?: string;
  readonly effectiveTimeoutMs: number;
  readonly plannedTimeoutMs?: number;
  readonly policyCeilingMs?: number;
  readonly timeoutSource?: TimeoutResolutionSource;
  readonly clampedByPolicy?: boolean;
  readonly effectiveMaxAttempts: number;
}

export const DEFAULT_SECURITY_POLICY: SecurityPolicyConfig = SecurityPolicyConfigSchema.parse({});
