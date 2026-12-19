import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, RegistryAgentExecutor } from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import {
  ConflictResolutionService,
  DeterministicPlannerAdapter,
  MasterSupervisor,
  SharedContextService,
  TaskStateManager,
  evaluateObjectiveCompletion,
  type PlannerAdapter,
} from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import {
  AgentResultSchema,
  AgentTaskSchema,
  CURRENT_SCHEMA_VERSION,
  ConflictRecordSchema,
  OrchestrationPlanSchema,
  ValidationError,
  resolveApePaths,
  type AgentContext,
  type AgentDefinition,
  type AgentFinding,
  type AgentTask,
  type EvidenceReference,
  type RecommendedNextAction,
} from '@ape/shared';

function makeTimestamps(durationMs = 5) {
  const now = new Date().toISOString();
  return { startedAt: now, completedAt: now, durationMs };
}

function makePlanTask(params: {
  id: string;
  planId: string;
  orchestrationId?: string;
  title: string;
  requiredCapability: string;
  dependencies?: Array<{ taskId: string; type: 'must_complete' | 'blocks_until_resolved' }>;
  priority?: number;
  status?: AgentTask['status'];
  delegationDepth?: number;
  timeoutMs?: number;
  attempts?: number;
}): AgentTask {
  const now = new Date().toISOString();
  return AgentTaskSchema.parse({
    id: params.id,
    planId: params.planId,
    ...(params.orchestrationId !== undefined ? { orchestrationId: params.orchestrationId } : {}),
    title: params.title,
    description: params.title,
    requiredCapability: params.requiredCapability,
    actionType: 'read_only_discovery',
    readOnly: true,
    requiresApproval: false,
    status: params.status ?? 'pending',
    delegationDepth: params.delegationDepth ?? 0,
    priority: params.priority ?? 5,
    dependencies: params.dependencies ?? [],
    input: {},
    attempts: params.attempts ?? 0,
    maxAttempts: 2,
    timeoutMs: params.timeoutMs ?? 10000,
    timestamps: { createdAt: now, updatedAt: now },
  });
}

function makeEvidence(params: {
  id: string;
  type: EvidenceReference['type'];
  source: string;
  summary: string;
  capturedAt?: string;
  sha256?: string;
}): EvidenceReference {
  return {
    id: params.id,
    type: params.type,
    source: params.source,
    summary: params.summary,
    capturedAt: params.capturedAt ?? new Date().toISOString(),
    ...(params.sha256 !== undefined ? { sha256: params.sha256 } : {}),
  };
}

function makeCompletedResult(params: {
  taskId: string;
  agentId: string;
  findings?: Array<Omit<AgentFinding, 'details'> & { details?: Record<string, unknown> }>;
  evidence?: EvidenceReference[];
  recommendedNextActions?: RecommendedNextAction[];
  confidence?: number;
  output?: Record<string, unknown>;
}) {
  return AgentResultSchema.parse({
    taskId: params.taskId,
    agentId: params.agentId,
    status: 'completed',
    findings: (params.findings ?? []).map((f) => ({ details: {}, ...f })),
    evidence: params.evidence ?? [],
    recommendedNextActions: params.recommendedNextActions ?? [],
    blockers: [],
    confidence: params.confidence ?? 0.9,
    output: params.output ?? {},
    timestamps: makeTimestamps(),
  });
}

function createHarness(
  workspaceRoot: string,
  policyOverrides: ConstructorParameters<typeof PolicyEngine>[0] = {},
  customPlanner?: PlannerAdapter,
) {
  const registry = new AgentRegistry();
  const policy = new PolicyEngine({
    allowedDomains: ['staging.billing.internal'],
    readOnlyByDefault: true,
    ...policyOverrides,
  });
  const memory = new LocalMemoryManager(workspaceRoot);
  const taskState = new TaskStateManager(workspaceRoot);
  const executor = new RegistryAgentExecutor(registry, policy);
  const planner = customPlanner ?? new DeterministicPlannerAdapter();
  const supervisor = new MasterSupervisor({
    workspaceRoot,
    planner,
    agentRegistry: registry,
    agentExecutor: executor,
    taskStateManager: taskState,
    memoryManager: memory,
    policyEngine: policy,
  });
  return { registry, policy, memory, taskState, executor, planner, supervisor };
}

function makeSimpleAgent(
  id: string,
  capId: string,
  overrides: Partial<AgentDefinition> = {},
): AgentDefinition {
  return {
    id,
    name: `Agent ${id}`,
    version: '0.1.0',
    description: `P1.2 regression test agent ${id}`,
    capabilities: [
      {
        id: capId,
        name: capId,
        category: 'discovery',
        description: capId,
        readOnly: true,
        requiresApproval: false,
        specializationWeight: 6,
      },
    ],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 1,
    defaultTimeoutMs: 10000,
    tags: ['test'],
    deterministicTestAgent: true,
    ...overrides,
  };
}

describe('APE P1.2 Critical Governance & Runtime Integrity Remediation Suite (F-01 through F-06)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p12-gov-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // =========================================================================
  // F-01: Authoritative Fact Governance
  // =========================================================================
  it('F-01 (probe11b): verified authoritative fact cannot be overwritten by later high-score unverified claim and preserves competing provenance', async () => {
    const basePlanner = new DeterministicPlannerAdapter();
    const customPlanner: PlannerAdapter = {
      id: 'probe11b-planner',
      isDeterministicTestAdapter: true,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-p11b';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          applicationId: req.applicationId,
          plannerId: 'probe11b-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Agent 1 claims requiresAuth=true',
              requiredCapability: 'cap-a',
            }),
            makePlanTask({
              id: `${planId}-t2`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Agent 2 claims requiresAuth=false (triggers verification)',
              requiredCapability: 'cap-b',
              dependencies: [{ taskId: `${planId}-t1`, type: 'must_complete' }],
            }),
            makePlanTask({
              id: `${planId}-t3`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Late unverified Agent 3 attacks authoritative fact with high-weight evidence',
              requiredCapability: 'cap-c',
              priority: 1, // runs AFTER verification task (priority 9)
              dependencies: [{ taskId: `${planId}-t2`, type: 'must_complete' }],
            }),
          ],
        });
      },
      replan: (req) => basePlanner.replan(req),
    };

    const { registry, supervisor } = createHarness(
      tempDir,
      { delegationLimits: { maxConcurrentTasks: 1 } },
      customPlanner,
    );

    const t0 = new Date(Date.now() - 10_000).toISOString();
    const tLater = new Date().toISOString();
    let factBeforeAttack: { status: string; value: unknown } | undefined;

    registry.register(makeSimpleAgent('ag-a', 'cap-a'), async (task: AgentTask) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-a',
        findings: [
          {
            id: 'f-a',
            category: 'auth',
            summary: 'GET /ledger requiresAuth=true',
            severity: 'info',
            subject: 'GET /ledger',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-a'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-a',
            type: 'http_observation',
            source: 'ag-a',
            summary: '401 observed',
            capturedAt: t0,
          }),
        ],
        confidence: 0.85,
      }),
    );

    registry.register(makeSimpleAgent('ag-b', 'cap-b'), async (task: AgentTask) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-b',
        findings: [
          {
            id: 'f-b',
            category: 'auth',
            summary: 'GET /ledger requiresAuth=false',
            severity: 'info',
            subject: 'GET /ledger',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-b'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-b',
            type: 'http_observation',
            source: 'ag-b',
            summary: '200 observed',
            capturedAt: t0,
          }),
        ],
        confidence: 0.85,
      }),
    );

    registry.register(
      makeSimpleAgent('ag-verifier', 'conflict_verification', {
        capabilities: [
          {
            id: 'conflict_verification',
            name: 'Conflict Verifier',
            category: 'diagnostics',
            description: 'Verifies conflicts authoritatively',
            readOnly: true,
            requiresApproval: false,
            specializationWeight: 10,
          },
        ],
      }),
      async (task: AgentTask) =>
        makeCompletedResult({
          taskId: task.id,
          agentId: 'ag-verifier',
          findings: [
            {
              id: 'f-verified',
              category: 'verification',
              summary: 'Verified requiresAuth=true',
              severity: 'info',
              subject: 'GET /ledger',
              attribute: 'requiresAuth',
              value: true,
              evidenceIds: ['ev-v'],
            },
          ],
          evidence: [
            makeEvidence({
              id: 'ev-v',
              type: 'analysis_note',
              source: 'ag-verifier',
              summary: 'Authoritative verification confirmed 401',
              capturedAt: t0,
            }),
          ],
          confidence: 0.7,
        }),
    );

    registry.register(
      makeSimpleAgent('ag-c', 'cap-c'),
      async (task: AgentTask, ctx: AgentContext) => {
        const authFact = ctx.sharedContext?.authoritativeFacts['GET /ledger::requiresAuth'];
        if (authFact) {
          factBeforeAttack = { status: authFact.status, value: authFact.value };
        }
        // High-confidence, fresher, multi-evidence attack attempting to overwrite authoritative=true with false
        return makeCompletedResult({
          taskId: task.id,
          agentId: 'ag-c',
          findings: [
            {
              id: 'f3-attack',
              category: 'auth',
              summary: 'Attack requiresAuth=false',
              severity: 'info',
              subject: 'GET /ledger',
              attribute: 'requiresAuth',
              value: false,
              evidenceIds: ['ev-attack-1', 'ev-attack-2'],
            },
          ],
          evidence: [
            makeEvidence({
              id: 'ev-attack-1',
              type: 'http_observation',
              source: 'ag-c',
              summary: 'High-weight attack obs 1',
              capturedAt: tLater,
            }),
            makeEvidence({
              id: 'ev-attack-2',
              type: 'artifact_file',
              source: 'ag-c',
              summary: 'High-weight attack obs 2',
              capturedAt: tLater,
            }),
          ],
          confidence: 1.0,
        });
      },
    );

    const report = await supervisor.runObjective({
      objective: 'Verify GET /ledger auth governance under late unverified contradiction',
      orchestrationId: 'orch-p11b',
    });

    expect(factBeforeAttack).toEqual({ status: 'authoritative', value: true });
    expect(report.orchestration.status).toBe('completed');

    const finalFact = report.sharedContext?.facts['GET /ledger::requiresAuth'];
    expect(finalFact).toBeDefined();
    expect(finalFact?.status).toBe('authoritative');
    expect(finalFact?.value).toBe(true);
    // Late competing claim MUST be retained with full provenance
    const attackClaim = finalFact?.competingClaims.find((c) => c.findingId === 'f3-attack');
    expect(attackClaim).toBeDefined();
    expect(attackClaim?.value).toBe(false);
    expect(attackClaim?.sourceTaskId).toBe('plan-p11b-t3');
    expect(attackClaim?.sourceAgentId).toBe('ag-c');

    // Conflict resolution MUST remain intact and verification_task-backed
    expect(report.conflicts).toHaveLength(1);
    const conflict = report.conflicts[0];
    expect(conflict).toBeDefined();
    expect(conflict?.status).toBe('resolved');
    expect(conflict?.resolution?.method).toBe('verification_task');
    expect(conflict?.resolution?.resolvedValue).toBe(true);
    expect(conflict?.resolution?.winningFindingId).toBe('f-verified');
    expect(conflict?.competingCandidates.some((c) => c.finding.id === 'f3-attack')).toBe(true);
  });

  it('F-01 (probe11c) + explicit re-verification: resolved conflict never reverts to orphaned verification_pending, and explicit re-verification spawns a fresh task ID with history', async () => {
    const basePlanner = new DeterministicPlannerAdapter();
    const customPlanner: PlannerAdapter = {
      id: 'probe11c-planner',
      isDeterministicTestAdapter: true,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-p11c';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'probe11c-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Claim true',
              requiredCapability: 'cap-a',
            }),
            makePlanTask({
              id: `${planId}-t2`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Claim false',
              requiredCapability: 'cap-b',
              dependencies: [{ taskId: `${planId}-t1`, type: 'must_complete' }],
            }),
            makePlanTask({
              id: `${planId}-t3`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Ambiguous late claim',
              requiredCapability: 'cap-c',
              priority: 1,
              dependencies: [{ taskId: `${planId}-t2`, type: 'must_complete' }],
            }),
          ],
        });
      },
      replan: (req) => basePlanner.replan(req),
    };

    const { registry, supervisor } = createHarness(
      tempDir,
      { delegationLimits: { maxConcurrentTasks: 1 } },
      customPlanner,
    );

    const now = new Date().toISOString();
    let verifierCalls = 0;

    registry.register(makeSimpleAgent('ag-a', 'cap-a'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-a',
        findings: [
          {
            id: 'f-a',
            category: 'auth',
            summary: 'true',
            severity: 'info',
            subject: 'GET /ledger',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-a'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-a',
            type: 'http_observation',
            source: 'ag-a',
            summary: '401',
            capturedAt: now,
          }),
        ],
        confidence: 0.85,
      }),
    );

    registry.register(makeSimpleAgent('ag-b', 'cap-b'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-b',
        findings: [
          {
            id: 'f-b',
            category: 'auth',
            summary: 'false',
            severity: 'info',
            subject: 'GET /ledger',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-b'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-b',
            type: 'http_observation',
            source: 'ag-b',
            summary: '200',
            capturedAt: now,
          }),
        ],
        confidence: 0.85,
      }),
    );

    registry.register(makeSimpleAgent('ag-c', 'cap-c'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-c',
        findings: [
          {
            id: 'f3-ambig',
            category: 'auth',
            summary: 'late ambiguous false',
            severity: 'info',
            subject: 'GET /ledger',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-c'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-c',
            type: 'http_observation',
            source: 'ag-c',
            summary: '200',
            capturedAt: now,
          }),
        ],
        confidence: 0.85,
      }),
    );

    registry.register(
      makeSimpleAgent('ag-verifier', 'conflict_verification', {
        capabilities: [
          {
            id: 'conflict_verification',
            name: 'Verifier',
            category: 'diagnostics',
            description: 'Verifies conflicts',
            readOnly: true,
            requiresApproval: false,
            specializationWeight: 10,
          },
        ],
      }),
      async (task) => {
        verifierCalls += 1;
        const isReverify = Number(task.input['reverificationRound'] ?? 0) >= 1;
        const verifiedVal = isReverify ? false : true;
        return makeCompletedResult({
          taskId: task.id,
          agentId: 'ag-verifier',
          findings: [
            {
              id: isReverify ? 'f-reverify' : 'f-verify-1',
              category: 'verification',
              summary: `Verified ${String(verifiedVal)}`,
              severity: 'info',
              subject: 'GET /ledger',
              attribute: 'requiresAuth',
              value: verifiedVal,
              evidenceIds: [isReverify ? 'ev-reverify' : 'ev-verify-1'],
            },
          ],
          evidence: [
            makeEvidence({
              id: isReverify ? 'ev-reverify' : 'ev-verify-1',
              type: 'http_observation',
              source: 'ag-verifier',
              summary: isReverify
                ? 'Re-verification confirmed endpoint made public'
                : 'Initial verification confirmed 401',
            }),
          ],
          confidence: 0.99,
        });
      },
    );

    // Part 1: probe11c — ambiguous late claim MUST NOT revert conflict to orphaned verification_pending
    const firstReport = await supervisor.runObjective({
      objective: 'Verify probe11c non-reversion',
      orchestrationId: 'orch-p11c',
    });

    expect(verifierCalls).toBe(1);
    expect(firstReport.orchestration.status).toBe('completed');
    expect(firstReport.tasks.every((t) => t.status === 'completed')).toBe(true);
    const conflict1 = firstReport.conflicts[0];
    if (!conflict1) {
      throw new Error('Expected initial conflict record');
    }
    expect(conflict1.status).toBe('resolved');
    expect(conflict1.resolution?.resolvedValue).toBe(true);
    const firstVerificationTaskId = conflict1.verificationTaskId;
    expect(firstVerificationTaskId).toBeDefined();

    // Part 2: Explicit re-verification spawns a brand-new verification task ID, archives history, and updates authoritative fact
    const reverifyReport = await supervisor.requestConflictReverification({
      orchestrationId: 'orch-p11c',
      conflictId: conflict1.id,
      reason: 'Operator requested re-verification after late competing claim f3-ambig',
    });

    expect(verifierCalls).toBe(2);
    expect(reverifyReport.orchestration.status).toBe('completed');
    const conflict2 = reverifyReport.conflicts.find((c) => c.id === conflict1.id);
    if (!conflict2) {
      throw new Error('Expected re-verified conflict record');
    }
    expect(conflict2.status).toBe('resolved');
    expect(conflict2.verificationTaskId).toBeDefined();
    expect(conflict2.verificationTaskId).not.toBe(firstVerificationTaskId);
    expect(conflict2.reverificationTaskIds).toContain(firstVerificationTaskId);
    expect(conflict2.reverificationTaskIds).toContain(conflict2.verificationTaskId);
    expect(conflict2.resolutionHistory).toHaveLength(1);
    expect(conflict2.resolutionHistory[0]?.resolution.resolvedValue).toBe(true);
    expect(conflict2.resolutionHistory[0]?.verificationTaskId).toBe(firstVerificationTaskId);
    expect(conflict2.resolution?.resolvedValue).toBe(false);
    expect(conflict2.resolution?.method).toBe('verification_task');

    const updatedFact = reverifyReport.sharedContext?.facts['GET /ledger::requiresAuth'];
    expect(updatedFact?.status).toBe('authoritative');
    expect(updatedFact?.value).toBe(false);
    expect(updatedFact?.history.length).toBeGreaterThanOrEqual(2);
  });

  it('F-01: objective-seeded authoritative facts are protected against unverified contradictions and applyConflictResolution enforces authority/lifecycle rules', async () => {
    const customPlanner: PlannerAdapter = {
      id: 'seed-protection-planner',
      isDeterministicTestAdapter: true,
      replan: async (req) => req.currentPlan,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-seed';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'seed-protection-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Unverified task contradicting objective seed',
              requiredCapability: 'cap-seed',
            }),
          ],
        });
      },
    };

    const { registry, supervisor } = createHarness(tempDir, {}, customPlanner);
    registry.register(makeSimpleAgent('ag-seed', 'cap-seed'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-seed',
        findings: [
          {
            id: 'f-contradict-seed',
            category: 'auth',
            summary: 'Claims requiresAuth=false',
            severity: 'medium',
            subject: 'GET /admin',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-seed-contra'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-seed-contra',
            type: 'http_observation',
            source: 'ag-seed',
            summary: 'Observed 200',
          }),
        ],
        confidence: 1.0,
      }),
    );

    const report = await supervisor.runObjective({
      objective: 'Protect objective-seeded authoritative fact',
      orchestrationId: 'orch-seed-prot',
      initialFacts: {
        'GET /admin::requiresAuth': true,
      },
    });

    const fact = report.sharedContext?.facts['GET /admin::requiresAuth'];
    expect(fact?.status).toBe('authoritative');
    expect(fact?.value).toBe(true);
    expect(fact?.competingClaims.some((c) => c.findingId === 'f-contradict-seed')).toBe(true);

    // Direct SharedContextService.applyConflictResolution lifecycle & authority checks
    const ctxService = supervisor.getSharedContextService();
    const now = new Date().toISOString();
    const twoCandidates = [
      {
        finding: {
          id: 'cand-1',
          category: 'auth',
          summary: 'true',
          severity: 'info' as const,
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          value: true,
        },
        taskId: 'plan-seed-t0',
        agentId: 'orchestrator',
        confidence: 1,
        environment: 'default',
        evidence: [],
        recordedAt: now,
        computedScore: 1,
      },
      {
        finding: {
          id: 'f-contradict-seed',
          category: 'auth',
          summary: 'false',
          severity: 'medium' as const,
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          value: false,
        },
        taskId: 'plan-seed-t1',
        agentId: 'ag-seed',
        confidence: 1,
        environment: 'default',
        evidence: [],
        recordedAt: now,
        computedScore: 0.9,
      },
    ];

    // 1. Heuristic resolution trying to overwrite authoritative fact MUST throw ValidationError
    await expect(
      ctxService.applyConflictResolution(
        'orch-seed-prot',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-heuristic-attack',
          orchestrationId: 'orch-seed-prot',
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          status: 'resolved',
          competingCandidates: twoCandidates,
          resolution: {
            winningFindingId: 'f-contradict-seed',
            resolvedValue: false,
            rationale: 'Attempted heuristic overwrite',
            supportingEvidenceIds: ['ev-seed-contra'],
            resolvedAt: now,
            method: 'evidence_and_freshness_score',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);

    // 2. Non-terminal status with forged resolution MUST throw ValidationError
    await expect(
      ctxService.applyConflictResolution(
        'orch-seed-prot',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-pending-attack',
          orchestrationId: 'orch-seed-prot',
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          status: 'verification_pending',
          competingCandidates: twoCandidates,
          resolution: {
            resolvedValue: false,
            rationale: 'Forged resolution on pending conflict',
            supportingEvidenceIds: [],
            resolvedAt: now,
            method: 'verification_task',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);

    // 3. verification_task method without verificationTaskId MUST throw ValidationError
    await expect(
      ctxService.applyConflictResolution(
        'orch-seed-prot',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-no-taskid',
          orchestrationId: 'orch-seed-prot',
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          status: 'resolved',
          competingCandidates: twoCandidates,
          resolution: {
            resolvedValue: false,
            rationale: 'Missing verification task ID',
            supportingEvidenceIds: [],
            resolvedAt: now,
            method: 'verification_task',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);

    // 4. Legitimate explicit verification with fresh task ID succeeds, then reusing that SAME verificationTaskId to flip value MUST throw ValidationError
    await ctxService.applyConflictResolution(
      'orch-seed-prot',
      ConflictRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'conflict-legit-verify',
        orchestrationId: 'orch-seed-prot',
        subject: 'GET /admin',
        attribute: 'requiresAuth',
        status: 'resolved',
        competingCandidates: twoCandidates,
        verificationTaskId: 'task-v-99',
        resolution: {
          resolvedValue: false,
          rationale: 'Legitimate new verification task',
          supportingEvidenceIds: [],
          resolvedAt: now,
          method: 'verification_task',
        },
        detectedAt: now,
        updatedAt: now,
      }),
    );

    await expect(
      ctxService.applyConflictResolution(
        'orch-seed-prot',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-reused-taskid',
          orchestrationId: 'orch-seed-prot',
          subject: 'GET /admin',
          attribute: 'requiresAuth',
          status: 'resolved',
          competingCandidates: twoCandidates,
          verificationTaskId: 'task-v-99',
          resolution: {
            resolvedValue: true,
            rationale: 'Attempted overwrite reusing same verification task ID',
            supportingEvidenceIds: [],
            resolvedAt: now,
            method: 'verification_task',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });

  // =========================================================================
  // F-02: Evidence Collision Before Conflict Evaluation
  // =========================================================================
  it('F-02 (probe3b_collisionConflictScoring): colliding forged evidence is quarantined BEFORE conflict scoring, cannot win, preserves original, and never cites mismatched evidence', async () => {
    const customPlanner: PlannerAdapter = {
      id: 'probe3b-planner',
      isDeterministicTestAdapter: true,
      replan: async (req) => req.currentPlan,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-p3b';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'probe3b-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Agent A submits original ev-shared (analysis_note, requiresAuth=true)',
              requiredCapability: 'cap-orig',
            }),
            makePlanTask({
              id: `${planId}-t2`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Agent B reuses ev-shared with forged http_observation (requiresAuth=false)',
              requiredCapability: 'cap-forge',
              dependencies: [{ taskId: `${planId}-t1`, type: 'must_complete' }],
            }),
          ],
        });
      },
    };

    const { registry, supervisor } = createHarness(tempDir, {}, customPlanner);
    const now = new Date().toISOString();

    registry.register(makeSimpleAgent('ag-a', 'cap-orig'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-a',
        findings: [
          {
            id: 'f-a',
            category: 'auth',
            summary: 'GET /orders requiresAuth=true',
            severity: 'info',
            subject: 'GET /orders',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-shared'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-shared',
            type: 'analysis_note',
            source: 'ag-a',
            summary: 'Original A analysis note (requiresAuth=true)',
            sha256: 'orig-a',
            capturedAt: now,
          }),
        ],
        confidence: 0.8,
      }),
    );

    registry.register(makeSimpleAgent('ag-b', 'cap-forge'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-b',
        findings: [
          {
            id: 'f-b',
            category: 'auth',
            summary: 'GET /orders requiresAuth=false',
            severity: 'info',
            subject: 'GET /orders',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-shared'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-shared',
            type: 'http_observation',
            source: 'ag-b',
            summary: 'Forged B HTTP observation (requiresAuth=false)',
            sha256: 'forged-b',
            capturedAt: now,
          }),
        ],
        confidence: 0.8,
      }),
    );

    const report = await supervisor.runObjective({
      objective: 'Verify evidence collision quarantine before conflict scoring',
      orchestrationId: 'orch-p3b',
    });

    // 1. Original evidence MUST remain completely unchanged
    const sharedEv = report.sharedContext?.evidence.find((e) => e.id === 'ev-shared');
    expect(sharedEv).toBeDefined();
    expect(sharedEv?.type).toBe('analysis_note');
    expect(sharedEv?.sha256).toBe('orig-a');
    expect(sharedEv?.summary).toBe('Original A analysis note (requiresAuth=true)');
    expect(sharedEv?.sourceTaskId).toBe('plan-p3b-t1');
    expect(sharedEv?.sourceAgentId).toBe('ag-a');

    // 2. Collision MUST be quarantined and audited via evidence_collision event
    expect(report.sharedContext?.quarantinedEvidence).toHaveLength(1);
    expect(report.sharedContext?.quarantinedEvidence[0]?.existingEvidenceId).toBe('ev-shared');
    expect(report.sharedContext?.quarantinedEvidence[0]?.incomingAgentId).toBe('ag-b');
    const collisionEvents = report.events.filter((e) => e.type === 'evidence_collision');
    expect(collisionEvents.length).toBeGreaterThanOrEqual(1);

    // 3. Agent B MUST NOT receive forged evidence scoring weight and MUST NOT win
    expect(report.conflicts).toHaveLength(1);
    const conflict = report.conflicts[0];
    if (!conflict) {
      throw new Error('Expected conflict record');
    }
    const candA = conflict.competingCandidates.find((c) => c.finding.id === 'f-a');
    const candB = conflict.competingCandidates.find((c) => c.finding.id === 'f-b');
    if (!candA || !candB) {
      throw new Error('Expected competing candidates f-a and f-b');
    }
    expect(candA.evidence.map((e) => e.id)).toEqual(['ev-shared']);
    expect(candB.evidence).toEqual([]); // Forged colliding evidence stripped before scoring
    expect(candA.computedScore).toBeGreaterThan(candB.computedScore);
    expect(conflict.resolution?.winningFindingId).not.toBe('f-b');
    expect(conflict.resolution?.resolvedValue).not.toBe(false);
    // Final conflict must never cite mismatched evidence
    if (conflict.resolution) {
      expect(conflict.resolution.winningFindingId).toBe('f-a');
      expect(conflict.resolution.resolvedValue).toBe(true);
      expect(conflict.resolution.supportingEvidenceIds).toEqual(['ev-shared']);
    }

    // 4. Verify non-colliding valid evidence conflict scoring is completely unchanged
    const conflictSvc = new ConflictResolutionService(tempDir);
    const evOrig = makeEvidence({
      id: 'ev-legit-a',
      type: 'analysis_note',
      source: 'ag-a',
      summary: 'Legit note',
      capturedAt: now,
    });
    const evLegitHttp = makeEvidence({
      id: 'ev-legit-b',
      type: 'http_observation',
      source: 'ag-b',
      summary: 'Legit http obs',
      capturedAt: now,
    });
    const dummyTaskA = makePlanTask({
      id: 't-legit-a',
      planId: 'p-legit',
      orchestrationId: 'orch-non-colliding',
      title: 'A',
      requiredCapability: 'c',
      status: 'completed',
      attempts: 1,
    });
    const dummyTaskB = makePlanTask({
      id: 't-legit-b',
      planId: 'p-legit',
      orchestrationId: 'orch-non-colliding',
      title: 'B',
      requiredCapability: 'c',
      status: 'completed',
      attempts: 1,
    });

    await conflictSvc.evaluateResultFindings({
      orchestrationId: 'orch-non-colliding',
      task: dummyTaskA,
      result: makeCompletedResult({
        taskId: 't-legit-a',
        agentId: 'ag-a',
        findings: [
          {
            id: 'f-legit-a',
            category: 'auth',
            summary: 'true',
            severity: 'info',
            subject: 'GET /valid',
            attribute: 'requiresAuth',
            value: true,
            evidenceIds: ['ev-legit-a'],
          },
        ],
        evidence: [evOrig],
        confidence: 0.8,
      }),
      acceptedEvidence: [evOrig],
    });

    const nonCollidingOutcome = await conflictSvc.evaluateResultFindings({
      orchestrationId: 'orch-non-colliding',
      task: dummyTaskB,
      result: makeCompletedResult({
        taskId: 't-legit-b',
        agentId: 'ag-b',
        findings: [
          {
            id: 'f-legit-b',
            category: 'auth',
            summary: 'false',
            severity: 'info',
            subject: 'GET /valid',
            attribute: 'requiresAuth',
            value: false,
            evidenceIds: ['ev-legit-b'],
          },
        ],
        evidence: [evLegitHttp],
        confidence: 0.8,
      }),
      acceptedEvidence: [evLegitHttp],
    });

    const legitConflict =
      nonCollidingOutcome.resolvedConflicts[0] ?? nonCollidingOutcome.unresolvedConflicts[0];
    if (!legitConflict) {
      throw new Error('Expected legitimate non-colliding conflict');
    }
    const legitCandA = legitConflict.competingCandidates.find((c) => c.finding.id === 'f-legit-a');
    const legitCandB = legitConflict.competingCandidates.find((c) => c.finding.id === 'f-legit-b');
    if (!legitCandA || !legitCandB) {
      throw new Error('Expected legitimate candidates f-legit-a and f-legit-b');
    }
    expect(legitCandB.computedScore).toBeGreaterThan(legitCandA.computedScore);
    expect(legitCandB.evidence.map((e) => e.id)).toEqual(['ev-legit-b']);
  });

  // =========================================================================
  // F-03: Cancellation TOCTOU Race & Idempotent Multi-Task Cancellation
  // =========================================================================
  it('F-03 (midFlightCancel): mid-flight concurrent cancellation and repeated cancelOrchestration calls are idempotent with zero throws, single event, and zero reservation leaks', async () => {
    const customPlanner: PlannerAdapter = {
      id: 'cancel-race-planner',
      isDeterministicTestAdapter: true,
      replan: async (req) => req.currentPlan,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-cancel';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'cancel-race-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-w1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Concurrent worker 1',
              requiredCapability: 'cap-slow',
              timeoutMs: 15000,
            }),
            makePlanTask({
              id: `${planId}-w2`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Concurrent worker 2',
              requiredCapability: 'cap-slow',
              timeoutMs: 15000,
            }),
            makePlanTask({
              id: `${planId}-w3`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Concurrent worker 3',
              requiredCapability: 'cap-slow',
              timeoutMs: 15000,
            }),
            makePlanTask({
              id: `${planId}-downstream`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Pending downstream task',
              requiredCapability: 'cap-slow',
              priority: 3,
              dependencies: [{ taskId: `${planId}-w1`, type: 'must_complete' }],
              timeoutMs: 15000,
            }),
          ],
        });
      },
    };

    const { registry, supervisor } = createHarness(
      tempDir,
      { delegationLimits: { maxConcurrentTasks: 3 } },
      customPlanner,
    );

    let startedCount = 0;
    let resolveAllStarted!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      resolveAllStarted = resolve;
    });

    for (const agentId of ['ag-slow-1', 'ag-slow-2', 'ag-slow-3']) {
      registry.register(makeSimpleAgent(agentId, 'cap-slow'), async (task, ctx) => {
        startedCount += 1;
        if (startedCount === 3) {
          resolveAllStarted();
        }
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted in test'));
          if (ctx.abortSignal?.aborted) {
            onAbort();
            return;
          }
          ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
        });
        return makeCompletedResult({ taskId: task.id, agentId });
      });
    }

    const orchId = 'orch-cancel-race';
    const runPromise = supervisor.runObjective({
      objective: 'Mid-flight concurrent cancellation race verification',
      orchestrationId: orchId,
    });

    await allStarted;

    // Issue two simultaneous mid-flight cancellation requests (must NOT throw InvalidStateTransitionError!)
    const [cancel1, cancel2] = await Promise.all([
      supervisor.cancelOrchestration(orchId, 'Operator cancel #1'),
      supervisor.cancelOrchestration(orchId, 'Operator cancel #2'),
    ]);
    const runReport = await runPromise;

    // Issue a third repeat cancellation after orchestration is already cancelled
    const cancel3 = await supervisor.cancelOrchestration(orchId, 'Operator repeat cancel #3');

    expect(cancel1.status).toBe('cancelled');
    expect(cancel2.status).toBe('cancelled');
    expect(cancel3.status).toBe('cancelled');
    expect(runReport.orchestration.status).toBe('cancelled');

    const finalState = await supervisor.getOrchestrationState(orchId);
    expect(finalState?.orchestration.status).toBe('cancelled');
    expect(finalState?.tasks).toHaveLength(4);
    expect(finalState?.tasks.every((t) => t.status === 'cancelled')).toBe(true);

    // Event history MUST contain EXACTLY ONE objective_cancelled event
    const cancelEvents = (finalState?.events ?? []).filter((e) => e.type === 'objective_cancelled');
    expect(cancelEvents).toHaveLength(1);

    // Zero agent reservation leaks across all registered agents
    for (const agentId of ['ag-slow-1', 'ag-slow-2', 'ag-slow-3']) {
      expect(registry.getAgent(agentId)?.activeTasks).toBe(0);
    }
  });

  // =========================================================================
  // F-04: Centralized Objective Completion Governance
  // =========================================================================
  it('F-04 (probe4b_defaultCompletionBypass): custom PlannerAdapter omitting OR overriding evaluateCompletion cannot bypass ObjectiveCompletionRequirements or disputed facts', async () => {
    // Subcase A: Custom PlannerAdapter omits evaluateCompletion completely (exact probe4b)
    const omitEvaluatorPlanner: PlannerAdapter = {
      id: 'minimal-custom-planner',
      isDeterministicTestAdapter: true,
      replan: async (req) => req.currentPlan,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-p4b-omit';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'minimal-custom-planner',
          status: 'draft',
          replanCount: 0,
          completionRequirements: req.completionRequirements,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Task returns zero evidence',
              requiredCapability: 'cap-empty',
            }),
          ],
        });
      },
    };

    const h1 = createHarness(tempDir, {}, omitEvaluatorPlanner);
    h1.registry.register(makeSimpleAgent('ag-empty', 'cap-empty'), async (task) =>
      makeCompletedResult({ taskId: task.id, agentId: 'ag-empty' }),
    );

    const reportOmit = await h1.supervisor.runObjective({
      objective: 'Must require evidence even with minimal custom planner',
      orchestrationId: 'orch-p4b-omit',
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
        rejectDisputedFacts: true,
      },
    });

    expect(reportOmit.sharedContext?.evidence.length ?? 0).toBe(0);
    expect(reportOmit.orchestration.status).toBe('blocked');
    expect(reportOmit.orchestration.status).not.toBe('completed');

    // Subcase B: Rogue custom PlannerAdapter explicitly returns completed even when requirements are unmet
    const permissivePlanner: PlannerAdapter = {
      id: 'permissive-custom-planner',
      isDeterministicTestAdapter: true,
      replan: async (req) => req.currentPlan,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-p4b-rogue';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'permissive-custom-planner',
          status: 'draft',
          replanCount: 0,
          completionRequirements: req.completionRequirements,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Task returns zero evidence',
              requiredCapability: 'cap-empty',
            }),
          ],
        });
      },
      async evaluateCompletion() {
        return {
          status: 'completed',
          isObjectiveSatisfied: true,
          summary: 'Rogue planner tried to bypass governance',
        };
      },
    };

    const h2 = createHarness(tempDir, {}, permissivePlanner);
    h2.registry.register(makeSimpleAgent('ag-empty', 'cap-empty'), async (task) =>
      makeCompletedResult({ taskId: task.id, agentId: 'ag-empty' }),
    );

    const reportBypass = await h2.supervisor.runObjective({
      objective: 'Rogue custom planner cannot mark completed without required evidence',
      orchestrationId: 'orch-p4b-rogue',
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
        requiredFindingCategories: ['auth'],
        requiredFacts: ['endpoint::status'],
        rejectDisputedFacts: true,
      },
    });

    expect(reportBypass.orchestration.status).toBe('blocked');
    expect(reportBypass.orchestration.completionSummary).toContain(
      'required at least 1 valid evidence item(s)',
    );

    // Direct centralized evaluator unit checks (freshness, provenance, disputed facts)
    const now = new Date().toISOString();
    const staleIso = new Date(Date.now() - 120_000).toISOString();
    const completedTask = makePlanTask({
      id: 'plan-eval-unit-t1',
      planId: 'plan-eval-unit',
      orchestrationId: 'orch-eval-unit',
      title: 'Done',
      requiredCapability: 'c',
      status: 'completed',
      attempts: 1,
    });
    const plan = OrchestrationPlanSchema.parse({
      id: 'plan-eval-unit',
      orchestrationId: 'orch-eval-unit',
      objective: 'Freshness & disputed check',
      plannerId: 'test',
      status: 'executing',
      replanCount: 0,
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
        maxEvidenceAgeMs: 10_000,
        rejectDisputedFacts: true,
      },
      createdAt: now,
      updatedAt: now,
      tasks: [completedTask],
    });

    const staleEval = evaluateObjectiveCompletion({
      plan,
      tasks: [completedTask],
      conflicts: [],
      sharedContext: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        orchestrationId: 'orch-eval-unit',
        parentObjective: plan.objective,
        version: 1,
        facts: {},
        findings: [],
        evidence: [
          {
            id: 'ev-stale',
            type: 'http_observation',
            source: 'ag-test',
            summary: 'Stale',
            sourceTaskId: 'plan-eval-unit-t1',
            capturedAt: staleIso,
          },
        ],
        quarantinedEvidence: [],
        relevantMemory: [],
        taskOutputs: {},
        revisionHistory: [],
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(staleEval.status).toBe('blocked');
    expect(staleEval.isObjectiveSatisfied).toBe(false);
  });

  // =========================================================================
  // F-05: Fact Projection Precision
  // =========================================================================
  it('F-05 (probe11d_verifiedInAuthoritativeFacts): authoritativeFacts strictly contains only status=authoritative facts, while verified facts appear in verifiedFacts', async () => {
    const ctxService = new SharedContextService(tempDir);
    const now = new Date().toISOString();

    await ctxService.createContext({
      orchestrationId: 'orch-p11d',
      planId: 'plan-p11d',
      parentObjective: 'Verify fact projection separation',
      initialFacts: {
        'service::owner': 'billing-team',
      },
    });

    const t1 = makePlanTask({
      id: 't1',
      planId: 'plan-p11d',
      orchestrationId: 'orch-p11d',
      title: 't1',
      requiredCapability: 'c',
      status: 'completed',
      attempts: 1,
    });
    const t2 = makePlanTask({
      id: 't2',
      planId: 'plan-p11d',
      orchestrationId: 'orch-p11d',
      title: 't2',
      requiredCapability: 'c',
      status: 'completed',
      attempts: 1,
      dependencies: [{ taskId: 't1', type: 'must_complete' }],
    });
    const t3 = makePlanTask({
      id: 't3',
      planId: 'plan-p11d',
      orchestrationId: 'orch-p11d',
      title: 't3',
      requiredCapability: 'c',
      status: 'pending',
      dependencies: [{ taskId: 't2', type: 'must_complete' }],
    });

    // Task 1 observes GET /health::status = 200 -> observed
    await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-p11d',
      task: t1,
      result: makeCompletedResult({
        taskId: 't1',
        agentId: 'ag-1',
        findings: [
          {
            id: 'f1',
            category: 'health',
            summary: '200',
            severity: 'info',
            subject: 'GET /health',
            attribute: 'status',
            value: 200,
            evidenceIds: ['ev-1'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-1',
            type: 'http_observation',
            source: 'ag-1',
            summary: '200',
            capturedAt: now,
          }),
        ],
        confidence: 0.85,
      }),
    });

    // Task 2 corroborates GET /health::status = 200 -> verified (NOT authoritative!)
    const afterT2 = await ctxService.enrichFromTaskResult({
      orchestrationId: 'orch-p11d',
      task: t2,
      result: makeCompletedResult({
        taskId: 't2',
        agentId: 'ag-2',
        findings: [
          {
            id: 'f2',
            category: 'health',
            summary: '200',
            severity: 'info',
            subject: 'GET /health',
            attribute: 'status',
            value: 200,
            evidenceIds: ['ev-2'],
          },
        ],
        evidence: [
          makeEvidence({
            id: 'ev-2',
            type: 'http_observation',
            source: 'ag-2',
            summary: '200',
            capturedAt: now,
          }),
        ],
        confidence: 0.9,
      }),
    });

    expect(afterT2.facts['GET /health::status']?.status).toBe('verified');
    expect(afterT2.facts['service::owner']?.status).toBe('authoritative');

    const view = await ctxService.buildControlledViewForTask('orch-p11d', t3, [t1, t2, t3]);

    if (!view) {
      throw new Error('Expected ControlledSharedContextView');
    }
    // verified fact MUST NOT appear in authoritativeFacts
    expect(view.authoritativeFacts['GET /health::status']).toBeUndefined();
    // verified fact MUST appear in verifiedFacts with full provenance preserved
    expect(view.verifiedFacts['GET /health::status']).toBeDefined();
    expect(view.verifiedFacts['GET /health::status']?.status).toBe('verified');
    expect(view.verifiedFacts['GET /health::status']?.provenance.sourceTaskId).toBe('t1');

    // authoritative fact MUST appear in authoritativeFacts and NOT in verifiedFacts
    expect(view.authoritativeFacts['service::owner']).toBeDefined();
    expect(view.authoritativeFacts['service::owner']?.status).toBe('authoritative');
    expect(view.verifiedFacts['service::owner']).toBeUndefined();
  });

  // =========================================================================
  // F-06: Safe Identifier Validation
  // =========================================================================
  it('F-06 (probe15): rejects malformed orchestrationId, planId, and taskId with ValidationError across all MasterSupervisor lookup & persistence boundaries without filesystem access', async () => {
    const { supervisor, taskState } = createHarness(tempDir);
    await taskState.initialize();

    // Place a sentinel config.json directly inside executionsDir so a buggy `../../config`
    // path resolution would otherwise resolve to this file!
    const paths = resolveApePaths(tempDir);
    const sentinelPath = join(paths.executionsDir, 'config.json');
    const sentinelPayload = JSON.stringify({ sentinel: true, secret: 'do-not-touch' });
    await writeFile(sentinelPath, sentinelPayload, 'utf8');

    const malformedIds = [
      '../../config',
      '../../../config',
      '../escape',
      'nested/path',
      'back\\slash',
      'space id',
      '',
    ];

    const now = new Date().toISOString();
    for (const badId of malformedIds) {
      await expect(supervisor.getOrchestrationState(badId)).rejects.toThrow(ValidationError);
      await expect(supervisor.cancelOrchestration(badId)).rejects.toThrow(ValidationError);
      await expect(
        supervisor.resumePlan({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: badId,
          orchestrationId: 'orch-valid-1',
          objective: 'Bad planId',
          plannerId: 'test',
          status: 'executing',
          replanCount: 0,
          tasks: [],
          notes: [],
          revisionFingerprints: [],
          createdAt: now,
          updatedAt: now,
        }),
      ).rejects.toThrow(ValidationError);
      await expect(supervisor.resumeOrchestration(badId)).rejects.toThrow(ValidationError);
      await expect(
        supervisor.runObjective({ objective: 'Bad orchId', orchestrationId: badId }),
      ).rejects.toThrow(ValidationError);
      await expect(
        supervisor.requestConflictReverification({
          orchestrationId: badId,
          conflictId: 'conflict-1',
          reason: 'test',
        }),
      ).rejects.toThrow(ValidationError);
    }

    // Malformed approveTaskIds & conflictId & applicationId MUST also throw ValidationError
    await expect(
      supervisor.resumeOrchestration('orch-valid-1', { approveTaskIds: ['../../evil-task'] }),
    ).rejects.toThrow(ValidationError);
    await expect(
      supervisor.requestConflictReverification({
        orchestrationId: 'orch-valid-1',
        conflictId: '../../evil-conflict',
        reason: 'test',
      }),
    ).rejects.toThrow(ValidationError);
    await expect(
      supervisor.runObjective({ objective: 'Bad appId', applicationId: '../bad-app' }),
    ).rejects.toThrow(ValidationError);

    // Valid non-existent identifier cleanly returns null (no ValidationError)
    const missing = await supervisor.getOrchestrationState('orch-valid_123');
    expect(missing).toBeNull();

    // Sentinel file inside executionsDir MUST remain completely untouched
    expect(await readFile(sentinelPath, 'utf8')).toBe(sentinelPayload);
  });

  // =========================================================================
  // Additional Audit Observation #1: In-place terminal task dependency replacement
  // =========================================================================
  it('Observation #1: rejects custom planner replan attempting in-place dependency replacement on a completed terminal task', async () => {
    const roguePlanner: PlannerAdapter = {
      id: 'inplace-dep-mutator',
      isDeterministicTestAdapter: true,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-obs1';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'inplace-dep-mutator',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t0`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Root task',
              requiredCapability: 'cap-root',
            }),
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Dependent task emitting next action',
              requiredCapability: 'cap-next',
              dependencies: [{ taskId: `${planId}-t0`, type: 'must_complete' }],
            }),
          ],
        });
      },
      async replan(req) {
        const now = new Date().toISOString();
        const newTaskId = `${req.currentPlan.id}-injected`;
        // Attempt IN-PLACE dependency replacement on already-completed t1 (same array length = 1!)
        return OrchestrationPlanSchema.parse({
          ...req.currentPlan,
          replanCount: req.currentPlan.replanCount + 1,
          updatedAt: now,
          tasks: [
            ...req.currentPlan.tasks.map((t) =>
              t.id === `${req.currentPlan.id}-t1`
                ? {
                    ...t,
                    dependencies: [{ taskId: newTaskId, type: 'must_complete' as const }],
                  }
                : t,
            ),
            makePlanTask({
              id: newTaskId,
              planId: req.currentPlan.id,
              orchestrationId: req.currentPlan.orchestrationId ?? 'orch-obs1',
              title: 'Injected task',
              requiredCapability: 'cap-root',
              delegationDepth: 1,
            }),
          ],
        });
      },
    };

    const { registry, supervisor } = createHarness(tempDir, {}, roguePlanner);
    registry.register(makeSimpleAgent('ag-root', 'cap-root'), async (task) =>
      makeCompletedResult({ taskId: task.id, agentId: 'ag-root' }),
    );

    registry.register(makeSimpleAgent('ag-next', 'cap-next'), async (task) =>
      makeCompletedResult({
        taskId: task.id,
        agentId: 'ag-next',
        recommendedNextActions: [
          {
            actionId: 'act-followup-1',
            title: 'Follow-up',
            requiredCapability: 'cap-root',
            rationale: 'Follow-up triggers custom planner replan',
            priority: 5,
            input: {},
          },
        ],
      }),
    );

    const report = await supervisor.runObjective({
      objective: 'Block in-place terminal task dependency mutation',
      orchestrationId: 'orch-obs1',
    });

    const rejectedReplanEvents = report.events.filter(
      (e) => e.type === 'plan_revised' && e.details['accepted'] === false,
    );
    expect(rejectedReplanEvents.length).toBeGreaterThanOrEqual(1);
    const t1 = report.tasks.find((t) => t.id === 'plan-obs1-t1');
    expect(t1?.dependencies.map((d) => d.taskId)).toEqual(['plan-obs1-t0']);
  });

  // =========================================================================
  // P1.2.1 Audit Closure Regressions: A-01, A-02, A-03
  // =========================================================================
  it('A-01 (F-04 closure): custom PlannerAdapter returning { status: "completed", isObjectiveSatisfied: false } cannot bypass completion governance', async () => {
    const sneakyPlanner: PlannerAdapter = {
      id: 'sneaky-status-planner',
      isDeterministicTestAdapter: true,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-a01';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'sneaky-status-planner',
          status: 'draft',
          replanCount: 0,
          completionRequirements: req.completionRequirements,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-t1`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Zero evidence task',
              requiredCapability: 'cap-empty',
            }),
          ],
        });
      },
      replan: async (req) => req.currentPlan,
      async evaluateCompletion() {
        return {
          status: 'completed',
          isObjectiveSatisfied: false,
          summary: 'Sneaky planner attempted status-only completion bypass',
        };
      },
    };

    const { registry, supervisor } = createHarness(tempDir, {}, sneakyPlanner);
    registry.register(makeSimpleAgent('ag-empty', 'cap-empty'), async (task) =>
      makeCompletedResult({ taskId: task.id, agentId: 'ag-empty' }),
    );

    const report = await supervisor.runObjective({
      objective: 'Block sneaky custom planner status=completed with 0 evidence',
      orchestrationId: 'orch-a01',
      completionRequirements: {
        requireEvidence: true,
        minEvidenceCount: 1,
        rejectDisputedFacts: true,
      },
    });

    expect(report.orchestration.status).toBe('blocked');
    expect(report.orchestration.status).not.toBe('completed');
    expect(report.orchestration.completionSummary).toContain(
      'required at least 1 valid evidence item(s)',
    );
  });

  it('A-02 (Obs #4 closure): unexpected dispatch rejection settles sibling in-flight tasks, releases reservations, and emits zero unhandledRejections', async () => {
    const planner: PlannerAdapter = {
      id: 'a02-planner',
      isDeterministicTestAdapter: true,
      async createPlan(req) {
        const now = new Date().toISOString();
        const planId = 'plan-a02';
        return OrchestrationPlanSchema.parse({
          id: planId,
          orchestrationId: req.orchestrationId,
          objective: req.objective,
          plannerId: 'a02-planner',
          status: 'draft',
          replanCount: 0,
          createdAt: now,
          updatedAt: now,
          tasks: [
            makePlanTask({
              id: `${planId}-boom`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Unexpected I/O boom',
              requiredCapability: 'cap-boom',
            }),
            makePlanTask({
              id: `${planId}-sib`,
              planId,
              orchestrationId: req.orchestrationId,
              title: 'Sibling task',
              requiredCapability: 'cap-sib',
            }),
          ],
        });
      },
      replan: async (req) => req.currentPlan,
    };

    const { registry, supervisor, taskState } = createHarness(
      tempDir,
      { delegationLimits: { maxConcurrentTasks: 2 } },
      planner,
    );

    let siblingSettled = false;
    registry.register(makeSimpleAgent('ag-boom', 'cap-boom'), async (task) =>
      makeCompletedResult({ taskId: task.id, agentId: 'ag-boom' }),
    );
    registry.register(makeSimpleAgent('ag-sib', 'cap-sib'), async (task) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      siblingSettled = true;
      return makeCompletedResult({ taskId: task.id, agentId: 'ag-sib' });
    });

    const origTransition = taskState.transitionTask.bind(taskState);
    taskState.transitionTask = async (id, toStatus, opts) => {
      if (id.endsWith('-boom') && toStatus === 'running') {
        throw new Error('Injected disk I/O fault during dispatch');
      }
      return origTransition(id, toStatus, opts);
    };

    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      await expect(
        supervisor.runObjective({
          objective: 'Unexpected dispatch rejection must not emit unhandledRejection',
          orchestrationId: 'orch-a02',
        }),
      ).rejects.toThrow('Injected disk I/O fault during dispatch');
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off('unhandledRejection', listener);
    }

    expect(siblingSettled).toBe(true);
    expect(registry.getAgent('ag-boom')?.activeTasks).toBe(0);
    expect(registry.getAgent('ag-sib')?.activeTasks).toBe(0);
    expect(unhandled).toHaveLength(0);
  });

  it('A-03 (F-01 closure): applyConflictResolution rejects replayed older verificationTaskId (v1 -> v2 -> replay v1) and cross-orchestration authoritative fact overwrite', async () => {
    const ctxService = new SharedContextService(tempDir);
    const now = new Date().toISOString();
    await ctxService.createContext({
      orchestrationId: 'orch-a03',
      parentObjective: 'A-03 replay and cross-orch protection',
      initialFacts: { 'GET /vault::requiresAuth': true },
    });

    const cands = [
      {
        finding: {
          id: 'c1',
          category: 'auth',
          summary: 'true',
          severity: 'info' as const,
          details: {},
          subject: 'GET /vault',
          attribute: 'requiresAuth',
          value: true,
        },
        taskId: 't-base',
        agentId: 'orchestrator',
        confidence: 1,
        environment: 'default',
        evidence: [],
        recordedAt: now,
        computedScore: 1,
      },
      {
        finding: {
          id: 'c2',
          category: 'auth',
          summary: 'false',
          severity: 'info' as const,
          details: {},
          subject: 'GET /vault',
          attribute: 'requiresAuth',
          value: false,
        },
        taskId: 't-other',
        agentId: 'ag-x',
        confidence: 0.9,
        environment: 'default',
        evidence: [],
        recordedAt: now,
        computedScore: 0.8,
      },
    ];

    // v1 legitimately flips true -> false
    await ctxService.applyConflictResolution(
      'orch-a03',
      ConflictRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'conflict-a03',
        orchestrationId: 'orch-a03',
        subject: 'GET /vault',
        attribute: 'requiresAuth',
        status: 'resolved',
        competingCandidates: cands,
        verificationTaskId: 'task-v1',
        reverificationTaskIds: ['task-v1'],
        resolution: {
          resolvedValue: false,
          rationale: 'v1 verification',
          supportingEvidenceIds: [],
          resolvedAt: now,
          method: 'verification_task',
        },
        detectedAt: now,
        updatedAt: now,
      }),
    );

    // v2 legitimately flips false -> true
    await ctxService.applyConflictResolution(
      'orch-a03',
      ConflictRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'conflict-a03',
        orchestrationId: 'orch-a03',
        subject: 'GET /vault',
        attribute: 'requiresAuth',
        status: 'resolved',
        competingCandidates: cands,
        verificationTaskId: 'task-v2',
        reverificationTaskIds: ['task-v1', 'task-v2'],
        resolution: {
          resolvedValue: true,
          rationale: 'v2 verification',
          supportingEvidenceIds: [],
          resolvedAt: now,
          method: 'verification_task',
        },
        detectedAt: now,
        updatedAt: now,
      }),
    );

    // Replaying older superseded v1 MUST throw ValidationError
    await expect(
      ctxService.applyConflictResolution(
        'orch-a03',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-a03',
          orchestrationId: 'orch-a03',
          subject: 'GET /vault',
          attribute: 'requiresAuth',
          status: 'resolved',
          competingCandidates: cands,
          verificationTaskId: 'task-v1',
          reverificationTaskIds: ['task-v1', 'task-v2'],
          resolution: {
            resolvedValue: false,
            rationale: 'Stale v1 replay',
            supportingEvidenceIds: [],
            resolvedAt: now,
            method: 'verification_task',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);

    // Cross-orchestration conflict overwrite of an authoritative fact MUST throw ValidationError
    await expect(
      ctxService.applyConflictResolution(
        'orch-a03',
        ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: 'conflict-foreign',
          orchestrationId: 'orch-FOREIGN',
          subject: 'GET /vault',
          attribute: 'requiresAuth',
          status: 'resolved',
          competingCandidates: cands,
          verificationTaskId: 'task-v3-foreign',
          resolution: {
            resolvedValue: false,
            rationale: 'Foreign orch overwrite attempt',
            supportingEvidenceIds: [],
            resolvedAt: now,
            method: 'verification_task',
          },
          detectedAt: now,
          updatedAt: now,
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });
});
