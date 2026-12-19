import {
  PolicyViolationError,
  StorageCorruptionError,
  ValidationError,
  safeReadText,
  type AgentDefinition,
  type AgentTask,
  type ApiEndpointRisk,
  type OrchestrationPlan,
  type PerformanceTestType,
  type WorkloadBudgetBreakdown,
} from '@ape/shared';
import {
  DEFAULT_SECURITY_POLICY,
  SecurityPolicyConfigSchema,
  type PolicyDecision,
  type SecurityPolicyConfig,
  type SecurityPolicyConfigInput,
} from './policy-schema.js';
import {
  isCloudMetadataHost,
  isLinkLocalAddress,
  redactUrl,
  tryParseObfuscatedIpv4,
  validateOriginSafety,
  validateTargetUrlSafety,
  validateTargetUrlWithDns,
  type DnsResolverFn,
} from './security-controls.js';
import {
  HARD_MAX_ORCHESTRATION_DURATION_MS,
  getEffectiveMaxLoadExecutionTimeoutMs,
  getEffectiveMaxTaskTimeoutMs,
  resolveEffectiveTaskTimeout,
  type ResolvedTaskTimeout,
} from './timeout-policy.js';

const READ_ONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class PolicyEngine {
  private readonly config: SecurityPolicyConfig;

  public constructor(config: SecurityPolicyConfigInput = DEFAULT_SECURITY_POLICY) {
    const parsed = SecurityPolicyConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new ValidationError('Invalid security policy configuration', {
        issues: parsed.error.issues,
      });
    }
    if (parsed.data.defaultTaskTimeoutMs > parsed.data.maxTaskTimeoutMs) {
      throw new ValidationError('defaultTaskTimeoutMs cannot exceed maxTaskTimeoutMs', {
        defaultTaskTimeoutMs: parsed.data.defaultTaskTimeoutMs,
        maxTaskTimeoutMs: parsed.data.maxTaskTimeoutMs,
      });
    }
    this.config = parsed.data;
  }

  public static async fromFile(filePath: string): Promise<PolicyEngine> {
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return new PolicyEngine(DEFAULT_SECURITY_POLICY);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Policy configuration file contains invalid JSON',
        recoveryHint: 'Fix JSON syntax in policy configuration file.',
        cause: err,
      });
    }
    const validated = SecurityPolicyConfigSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Policy configuration schema error: ${validated.error.message}`,
        recoveryHint: 'Update policy fields to match SecurityPolicyConfigSchema.',
      });
    }
    return new PolicyEngine(validated.data);
  }

  public getConfig(): Readonly<SecurityPolicyConfig> {
    return this.config;
  }

  public getEffectiveMaxReplanIterations(override?: number): number {
    const policyCeiling = Math.min(
      this.config.maxReplanIterations,
      this.config.delegationLimits.maxReplanIterations,
    );
    return override !== undefined ? Math.min(override, policyCeiling) : policyCeiling;
  }

  public getEffectiveMaxOrchestrationDurationMs(override?: number): number {
    const policyCeiling = Math.min(
      this.config.maxOrchestrationDurationMs,
      this.config.delegationLimits.maxOrchestrationDurationMs,
      HARD_MAX_ORCHESTRATION_DURATION_MS,
    );
    return override !== undefined ? Math.max(1, Math.min(override, policyCeiling)) : policyCeiling;
  }

  public getEffectiveMaxLoadExecutionTimeoutMs(): number {
    return getEffectiveMaxLoadExecutionTimeoutMs(this.config);
  }

  public getEffectiveMaxTaskTimeoutMs(taskContext: {
    readonly requiredCapability?: string;
    readonly actionType?: string;
  }): number {
    return getEffectiveMaxTaskTimeoutMs(this.config, taskContext);
  }

  public resolveTaskTimeout(params: {
    readonly requiredCapability?: string;
    readonly actionType?: string;
    readonly explicitTaskTimeoutMs?: number;
    readonly workloadBudget?: WorkloadBudgetBreakdown;
    readonly agentDefaultTimeoutMs?: number;
    readonly allowExplicitBelowBudget?: boolean;
  }): ResolvedTaskTimeout {
    return resolveEffectiveTaskTimeout({
      ...params,
      policyConfig: this.config,
    });
  }

  public isDomainAllowed(targetUrlOrHost: string, extraAllowedDomains: string[] = []): boolean {
    const trimmed = targetUrlOrHost.trim();
    if (!trimmed) {
      return false;
    }

    const candidates = [...this.config.allowedDomains, ...extraAllowedDomains];
    if (trimmed.includes('://')) {
      return validateTargetUrlSafety(trimmed, candidates).allowed;
    }

    // Reject obfuscated bare IPv4 literals (e.g. 0x7f000001, 2130706433, 0177.0.0.1, 127.1)
    const rawHost = trimmed.startsWith('[')
      ? trimmed.slice(1, trimmed.indexOf(']')).toLowerCase()
      : (trimmed.split(':')[0] ?? '').toLowerCase().replace(/\.+$/, '');
    const canonicalIpv4 = tryParseObfuscatedIpv4(rawHost);
    if (
      canonicalIpv4 !== null &&
      rawHost !== '' &&
      canonicalIpv4 !== rawHost &&
      !rawHost.startsWith('::ffff:')
    ) {
      return false;
    }

    const hostname = extractHostname(trimmed);
    if (!hostname || isCloudMetadataHost(hostname) || isLinkLocalAddress(hostname)) {
      return false;
    }

    for (const patternRaw of candidates) {
      const pattern = patternRaw.trim().toLowerCase().replace(/\.+$/, '');
      if (!pattern) {
        continue;
      }
      if (pattern.startsWith('*.')) {
        const suffix = pattern.slice(2);
        if (suffix.length > 0 && hostname.endsWith(`.${suffix}`) && hostname !== suffix) {
          return true;
        }
      } else if (hostname === pattern) {
        return true;
      }
    }
    return false;
  }

  public evaluateTask(
    task: AgentTask,
    agent?: AgentDefinition,
    extraAllowedDomains: string[] = [],
  ): PolicyDecision {
    const effectiveMaxAttempts = Math.min(task.maxAttempts, this.config.maxTaskAttempts);
    const policyCeilingMs = this.getEffectiveMaxTaskTimeoutMs(task);
    const plannedTimeoutMs =
      task.timeoutAudit?.plannedTimeoutMs ?? task.timeoutMs ?? this.config.defaultTaskTimeoutMs;
    const effectiveTimeoutMs = Math.min(
      task.timeoutMs || this.config.defaultTaskTimeoutMs,
      policyCeilingMs,
    );
    const timeoutMeta = {
      plannedTimeoutMs,
      policyCeilingMs,
      ...(task.timeoutAudit?.source ? { timeoutSource: task.timeoutAudit.source } : {}),
      clampedByPolicy: task.timeoutAudit?.clampedByPolicy ?? task.timeoutMs > policyCeilingMs,
    };

    // 1. Delegation depth limit
    if (task.delegationDepth > this.config.delegationLimits.maxDelegationDepth) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'delegation_limits',
        reason: `Task delegation depth (${task.delegationDepth}) exceeds policy limit (${this.config.delegationLimits.maxDelegationDepth})`,
        effectiveTimeoutMs,
        ...timeoutMeta,
        effectiveMaxAttempts,
      };
    }

    // 2. Execution timeout ceiling (standard ceiling vs load-execution ceiling)
    if (task.timeoutMs > policyCeilingMs) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'execution_timeout',
        reason: `Requested task timeout (${task.timeoutMs}ms) exceeds policy maximum (${policyCeilingMs}ms)`,
        effectiveTimeoutMs,
        ...timeoutMeta,
        clampedByPolicy: true,
        effectiveMaxAttempts,
      };
    }

    // 3. Maximum task attempts
    if (task.attempts >= effectiveMaxAttempts) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'max_task_attempts',
        reason: `Task "${task.id}" has reached maximum attempts (${task.attempts}/${effectiveMaxAttempts})`,
        effectiveTimeoutMs,
        ...timeoutMeta,
        effectiveMaxAttempts,
      };
    }

    // 4. Allowed target domains + SSRF protection
    if (task.targetUrl !== undefined) {
      const candidates = [...this.config.allowedDomains, ...extraAllowedDomains];
      const safety = validateTargetUrlSafety(task.targetUrl, candidates);
      if (!safety.allowed) {
        return {
          allowed: false,
          status: 'denied',
          rule: safety.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
          reason:
            safety.reason ??
            `Target URL "${task.targetUrl}" is not in the allowed domain policy list`,
          effectiveTimeoutMs,
          ...timeoutMeta,
          effectiveMaxAttempts,
        };
      }
    }

    // 5. Approval-required actions (checked before read-only rejection if explicit approval gates apply)
    const actionNeedsApproval =
      task.requiresApproval ||
      Boolean(agent?.requiresApproval) ||
      this.config.approvalRequiredActions.includes(task.actionType);

    if (actionNeedsApproval && !task.approvedBy) {
      return {
        allowed: false,
        status: 'needs_approval',
        rule: 'approval_required',
        reason: `Task "${task.id}" action "${task.actionType}" requires explicit approval before execution`,
        effectiveTimeoutMs,
        ...timeoutMeta,
        effectiveMaxAttempts,
      };
    }

    // 6. Read-only exploration by default
    const isMutating =
      !task.readOnly || (agent !== undefined && !agent.readOnlyByDefault && !task.readOnly);
    if (this.config.readOnlyByDefault && isMutating && !task.approvedBy) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'read_only_by_default',
        reason: `Task "${task.id}" attempts non-read-only execution while readOnlyByDefault is enforced`,
        effectiveTimeoutMs,
        ...timeoutMeta,
        effectiveMaxAttempts,
      };
    }

    return {
      allowed: true,
      status: 'allowed',
      effectiveTimeoutMs,
      ...timeoutMeta,
      effectiveMaxAttempts,
    };
  }

  public assertTaskAllowed(
    task: AgentTask,
    agent?: AgentDefinition,
    extraAllowedDomains: string[] = [],
  ): PolicyDecision {
    const decision = this.evaluateTask(task, agent, extraAllowedDomains);
    if (!decision.allowed) {
      throw new PolicyViolationError({
        rule: decision.rule ?? 'unknown_policy_rule',
        message: decision.reason ?? 'Task blocked by security policy',
        requiresApproval: decision.status === 'needs_approval',
        details: {
          taskId: task.id,
          agentId: agent?.id,
          status: decision.status,
        },
      });
    }
    return decision;
  }

  public evaluatePlan(plan: OrchestrationPlan): PolicyDecision {
    if (plan.tasks.length > this.config.delegationLimits.maxTasksPerPlan) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'delegation_limits',
        reason: `Plan "${plan.id}" contains ${plan.tasks.length} tasks, exceeding maxTasksPerPlan (${this.config.delegationLimits.maxTasksPerPlan})`,
        effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
        effectiveMaxAttempts: this.config.maxTaskAttempts,
      };
    }

    const maxReplans = this.getEffectiveMaxReplanIterations();
    if (plan.replanCount > maxReplans) {
      return {
        allowed: false,
        status: 'denied',
        rule: 'replan_limits',
        reason: `Plan "${plan.id}" replanCount (${plan.replanCount}) exceeds maxReplanIterations (${maxReplans})`,
        effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
        effectiveMaxAttempts: this.config.maxTaskAttempts,
      };
    }

    for (const task of plan.tasks) {
      if (task.delegationDepth > this.config.delegationLimits.maxDelegationDepth) {
        return {
          allowed: false,
          status: 'denied',
          rule: 'delegation_limits',
          reason: `Planned task "${task.id}" delegation depth (${task.delegationDepth}) exceeds maxDelegationDepth (${this.config.delegationLimits.maxDelegationDepth})`,
          effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
          effectiveMaxAttempts: this.config.maxTaskAttempts,
        };
      }
    }

    return {
      allowed: true,
      status: 'allowed',
      effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
      effectiveMaxAttempts: this.config.maxTaskAttempts,
    };
  }

  public assertPlanAllowed(plan: OrchestrationPlan): void {
    const decision = this.evaluatePlan(plan);
    if (!decision.allowed) {
      throw new PolicyViolationError({
        rule: decision.rule ?? 'delegation_limits',
        message: decision.reason ?? 'Plan violates delegation limits',
        details: { planId: plan.id },
      });
    }
  }

  public assertOrchestrationDurationAllowed(
    startedAtMs: number,
    maxOverrideMs?: number,
    nowMs: number = Date.now(),
  ): void {
    const limitMs = this.getEffectiveMaxOrchestrationDurationMs(maxOverrideMs);
    const elapsedMs = Math.max(0, nowMs - startedAtMs);
    if (elapsedMs > limitMs) {
      throw new PolicyViolationError({
        rule: 'orchestration_duration',
        message: `Orchestration duration (${elapsedMs}ms) exceeded maximum allowed duration (${limitMs}ms)`,
        details: { elapsedMs, limitMs },
      });
    }
  }

  public assertNetworkRequestAllowed(params: {
    url: string;
    method?: string;
    approvedBy?: string;
    extraAllowedDomains?: string[];
    allowedPorts?: readonly number[];
  }): void {
    const candidates = [...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])];
    const effectivePorts = params.allowedPorts ?? this.config.allowedPorts;
    const safety = validateTargetUrlSafety(params.url, candidates, effectivePorts);
    const safeUrl = redactUrl(params.url).value;
    if (!safety.allowed) {
      throw new PolicyViolationError({
        rule: safety.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message: safety.reason ?? `Network access to "${safeUrl}" is denied by domain policy`,
        details: { url: safeUrl, blockedBySsrf: Boolean(safety.blockedBySsrf) },
      });
    }

    const normalizedMethod = (params.method ?? 'GET').toUpperCase();
    if (
      this.config.readOnlyByDefault &&
      !READ_ONLY_HTTP_METHODS.has(normalizedMethod) &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'read_only_by_default',
        message: `HTTP method "${normalizedMethod}" to "${safeUrl}" is denied by read-only exploration policy`,
        requiresApproval: true,
        details: { url: safeUrl, method: normalizedMethod },
      });
    }
  }

  /**
   * Asynchronous network guard that enforces both static URL/allowlist/port rules
   * and live DNS resolution checks (preventing DNS rebinding and private/metadata IP resolution).
   */
  public async assertNetworkRequestAllowedAsync(params: {
    url: string;
    method?: string;
    approvedBy?: string;
    extraAllowedDomains?: string[];
    allowedPorts?: readonly number[];
    dnsResolver?: DnsResolverFn;
  }): Promise<{ readonly resolvedAddresses: readonly string[] }> {
    this.assertNetworkRequestAllowed(params);
    const candidates = [...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])];
    const effectivePorts = params.allowedPorts ?? this.config.allowedPorts;
    const dnsResult = await validateTargetUrlWithDns(params.url, candidates, {
      ...(params.dnsResolver ? { dnsResolver: params.dnsResolver } : {}),
      ...(effectivePorts ? { allowedPorts: effectivePorts } : {}),
    });
    const safeUrl = redactUrl(params.url).value;
    if (!dnsResult.allowed) {
      throw new PolicyViolationError({
        rule: dnsResult.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message:
          dnsResult.reason ?? `Network access to "${safeUrl}" was blocked by DNS safety validation`,
        details: {
          url: safeUrl,
          blockedBySsrf: Boolean(dnsResult.blockedBySsrf),
          resolvedAddresses: dnsResult.resolvedAddresses ?? [],
        },
      });
    }
    return { resolvedAddresses: dnsResult.resolvedAddresses ?? [] };
  }

  public assertAuthOriginAllowed(params: {
    url: string;
    appBaseUrl?: string;
    allowedAuthOrigins?: string[];
    extraAllowedDomains?: string[];
    isTokenBearingRequest?: boolean;
  }): PolicyDecision {
    const safeUrl = redactUrl(params.url).value;
    const effectiveAllowedOrigins = Array.from(
      new Set([
        ...this.config.authPolicy.allowedAuthOrigins,
        ...(params.allowedAuthOrigins ?? []),
        ...(params.appBaseUrl ? [new URL(params.appBaseUrl).origin] : []),
      ]),
    );
    const effectiveAllowedDomains = Array.from(
      new Set([...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])]),
    );

    const originResult = validateOriginSafety(
      params.url,
      effectiveAllowedOrigins,
      effectiveAllowedDomains,
    );
    if (!originResult.safe) {
      const isSsrf = (originResult.reason ?? '').toLowerCase().includes('ssrf');
      throw new PolicyViolationError({
        rule: isSsrf ? 'ssrf_protection' : 'auth_origin_validation',
        message:
          originResult.reason ?? `Authentication origin validation denied access to "${safeUrl}"`,
        details: { url: safeUrl, origin: originResult.origin },
      });
    }

    if (params.isTokenBearingRequest && params.appBaseUrl) {
      const targetOrigin = new URL(params.url).origin.toLowerCase();
      const appOrigin = new URL(params.appBaseUrl).origin.toLowerCase();
      const explicitlyPermittedAuthOrigins = new Set(
        [...this.config.authPolicy.allowedAuthOrigins, ...(params.allowedAuthOrigins ?? [])].map(
          (o) => {
            try {
              return new URL(o).origin.toLowerCase();
            } catch {
              return o.trim().toLowerCase();
            }
          },
        ),
      );

      if (
        targetOrigin !== appOrigin &&
        !this.config.authPolicy.allowCrossOriginTokenPropagation &&
        !explicitlyPermittedAuthOrigins.has(targetOrigin)
      ) {
        throw new PolicyViolationError({
          rule: 'cross_origin_token_leak',
          message: `Cross-origin token propagation blocked: target origin "${targetOrigin}" differs from application origin "${appOrigin}"`,
          details: { url: safeUrl, targetOrigin, appOrigin },
        });
      }
    }

    return {
      allowed: true,
      status: 'allowed',
      rule: 'auth_origin_validation',
      effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
      effectiveMaxAttempts: this.config.maxTaskAttempts,
    };
  }

  public assertAuthOperationAllowed(params: {
    operation: 'passive_analysis' | 'token_exchange' | 'interactive_capture';
    targetUrl: string;
    approvedBy?: string;
    extraAllowedDomains?: string[];
  }): PolicyDecision {
    const safeUrl = redactUrl(params.targetUrl).value;
    const candidates = [...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])];
    const safety = validateTargetUrlSafety(params.targetUrl, candidates);
    if (!safety.allowed) {
      throw new PolicyViolationError({
        rule: safety.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message: safety.reason ?? `Auth operation target "${safeUrl}" is not allowlisted`,
        details: { url: safeUrl, operation: params.operation },
      });
    }

    if (
      params.operation === 'token_exchange' &&
      this.config.authPolicy.requireApprovalForCredentialExchange &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        message: `Live credential/token exchange against "${safeUrl}" requires explicit approval`,
        requiresApproval: true,
        details: { url: safeUrl, operation: params.operation },
      });
    }

    if (
      params.operation === 'interactive_capture' &&
      this.config.authPolicy.requireApprovalForInteractiveAuth &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        message: `Interactive authentication capture against "${safeUrl}" requires explicit approval`,
        requiresApproval: true,
        details: { url: safeUrl, operation: params.operation },
      });
    }

    return {
      allowed: true,
      status: 'allowed',
      effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
      effectiveMaxAttempts: this.config.maxTaskAttempts,
    };
  }

  public assertLoadTestWithinSafetyBounds(params: {
    targetUrl: string;
    environment: string;
    testType: PerformanceTestType;
    peakVus: number;
    peakRps?: number;
    durationSeconds: number;
    approvedBy?: string;
    approvedMaxVus?: number;
    extraAllowedDomains?: string[];
  }): PolicyDecision {
    const safeUrl = redactUrl(params.targetUrl).value;
    const candidates = [...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])];
    const safety = validateTargetUrlSafety(params.targetUrl, candidates);
    if (!safety.allowed) {
      throw new PolicyViolationError({
        rule: safety.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message: safety.reason ?? `Load test target "${safeUrl}" is denied by domain policy`,
        details: { url: safeUrl, environment: params.environment },
      });
    }

    if (
      params.environment.trim().toLowerCase() === 'production' &&
      this.config.loadSafetyPolicy.blockProductionTargetsByDefault &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'production_target_restriction',
        message: `Load test against production target "${safeUrl}" is blocked by default without explicit approval`,
        requiresApproval: true,
        details: { url: safeUrl, environment: params.environment, testType: params.testType },
      });
    }

    if (
      params.testType === 'stress' &&
      this.config.loadSafetyPolicy.requireApprovalForStressTest &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        message: `Stress test against "${safeUrl}" requires explicit approval`,
        requiresApproval: true,
        details: { url: safeUrl, testType: params.testType, peakVus: params.peakVus },
      });
    }

    if (params.approvedMaxVus !== undefined && params.peakVus > params.approvedMaxVus) {
      throw new PolicyViolationError({
        rule: 'load_safety_bounds',
        message: `Requested peak VUs (${params.peakVus}) exceeds explicitly approved maximum (${params.approvedMaxVus}); auto-escalation is prohibited`,
        details: {
          url: safeUrl,
          testType: params.testType,
          peakVus: params.peakVus,
          approvedMaxVus: params.approvedMaxVus,
        },
      });
    }

    if (params.peakVus > this.config.loadSafetyPolicy.maxConcurrentUsers) {
      throw new PolicyViolationError({
        rule: 'load_safety_bounds',
        message: `Requested peak VUs (${params.peakVus}) exceeds policy maxConcurrentUsers (${this.config.loadSafetyPolicy.maxConcurrentUsers})`,
        details: {
          url: safeUrl,
          peakVus: params.peakVus,
          maxConcurrentUsers: this.config.loadSafetyPolicy.maxConcurrentUsers,
        },
      });
    }

    if (
      params.peakRps !== undefined &&
      params.peakRps > this.config.loadSafetyPolicy.maxRequestRateRps
    ) {
      throw new PolicyViolationError({
        rule: 'load_safety_bounds',
        message: `Requested peak RPS (${params.peakRps}) exceeds policy maxRequestRateRps (${this.config.loadSafetyPolicy.maxRequestRateRps})`,
        details: {
          url: safeUrl,
          peakRps: params.peakRps,
          maxRequestRateRps: this.config.loadSafetyPolicy.maxRequestRateRps,
        },
      });
    }

    if (params.durationSeconds > this.config.loadSafetyPolicy.maxTestDurationSeconds) {
      throw new PolicyViolationError({
        rule: 'load_safety_bounds',
        message: `Requested test duration (${params.durationSeconds}s) exceeds policy maxTestDurationSeconds (${this.config.loadSafetyPolicy.maxTestDurationSeconds}s)`,
        details: {
          url: safeUrl,
          durationSeconds: params.durationSeconds,
          maxTestDurationSeconds: this.config.loadSafetyPolicy.maxTestDurationSeconds,
        },
      });
    }

    return {
      allowed: true,
      status: 'allowed',
      rule: 'load_safety_bounds',
      effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
      effectiveMaxAttempts: this.config.maxTaskAttempts,
    };
  }

  public assertApiVerificationAllowed(params: {
    url: string;
    method: string;
    riskClass: ApiEndpointRisk;
    environment?: string;
    approvedBy?: string;
    allowProductionMutatingVerification?: boolean;
    extraAllowedDomains?: string[];
  }): PolicyDecision {
    const safeUrl = redactUrl(params.url).value;
    const candidates = [...this.config.allowedDomains, ...(params.extraAllowedDomains ?? [])];
    const safety = validateTargetUrlSafety(params.url, candidates, this.config.allowedPorts);
    if (!safety.allowed) {
      throw new PolicyViolationError({
        rule: safety.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message: safety.reason ?? `API verification target "${safeUrl}" is denied by domain policy`,
        details: { url: safeUrl, method: params.method, riskClass: params.riskClass },
      });
    }

    const normalizedMethod = params.method.toUpperCase();
    const isSafeReadOnly =
      params.riskClass === 'safe_read_only' && READ_ONLY_HTTP_METHODS.has(normalizedMethod);
    const isProduction = (params.environment ?? '').trim().toLowerCase() === 'production';

    if (isProduction) {
      if (!isSafeReadOnly) {
        const explicitlyPermitted =
          this.config.loadSafetyPolicy.allowProductionApiVerification &&
          params.allowProductionMutatingVerification === true &&
          Boolean(params.approvedBy);
        if (!explicitlyPermitted) {
          throw new PolicyViolationError({
            rule: 'production_target_restriction',
            message: `Mutating/destructive/sensitive API verification (${normalizedMethod} "${safeUrl}", risk: ${params.riskClass}) is denied against production targets unless explicitly permitted by policy and approved.`,
            requiresApproval: true,
            details: {
              url: safeUrl,
              method: normalizedMethod,
              riskClass: params.riskClass,
              environment: 'production',
            },
          });
        }
      } else if (
        this.config.loadSafetyPolicy.blockProductionTargetsByDefault &&
        !this.config.loadSafetyPolicy.allowProductionApiVerification &&
        !params.approvedBy
      ) {
        throw new PolicyViolationError({
          rule: 'production_target_restriction',
          message: `API verification against production target "${safeUrl}" is blocked by default without explicit approval`,
          requiresApproval: true,
          details: {
            url: safeUrl,
            method: normalizedMethod,
            riskClass: params.riskClass,
            environment: 'production',
          },
        });
      }
    }

    if (
      !isSafeReadOnly &&
      this.config.loadSafetyPolicy.requireApprovalForMutatingApiVerification &&
      !params.approvedBy
    ) {
      throw new PolicyViolationError({
        rule: 'mutating_api_verification',
        message: `API verification of ${normalizedMethod} "${safeUrl}" (risk: ${params.riskClass}) requires explicit approval`,
        requiresApproval: true,
        details: { url: safeUrl, method: normalizedMethod, riskClass: params.riskClass },
      });
    }

    return {
      allowed: true,
      status: 'allowed',
      rule: 'mutating_api_verification',
      effectiveTimeoutMs: this.config.defaultTaskTimeoutMs,
      effectiveMaxAttempts: this.config.maxTaskAttempts,
    };
  }
}

function extractHostname(targetUrlOrHost: string): string | null {
  const trimmed = targetUrlOrHost.trim();
  if (!trimmed) {
    return null;
  }
  try {
    if (trimmed.includes('://')) {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        return null;
      }
      return parsed.hostname.toLowerCase().replace(/\.+$/, '');
    }
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/') {
      return null;
    }
    return parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}
