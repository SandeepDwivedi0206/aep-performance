import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRegistry,
  P4_CORRELATION_AGENT_DEFINITIONS,
  RegistryAgentExecutor,
  registerP4CorrelationAgents,
} from '@ape/agents';
import {
  CorrelationPlanStore,
  analyzeJourneys,
  buildCorrelationPlan,
  detectFalsePositiveCandidate,
  evaluateJsonPath,
  evaluateRegexExtractor,
  ingestHarDocument,
  validateCorrelationPlan,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import { CorrelationRuleSchema, JourneyIRSchema } from '@ape/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('P4 Correlation & Dynamic Parameterization: Extractors, False-Positive Guards, Test Data & 3 Specialist Agents', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p4-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Derives JSONPath/regex/cookie/header extractors, filters false positives, validates against samples, and builds dependency graph', async () => {
    expect(evaluateJsonPath({ items: [{ id: 'ord-99' }] }, '$.items[0].id')).toBe('ord-99');
    expect(evaluateRegexExtractor('csrf="tok_abc123"', 'csrf="([^"]+)"')).toBe('tok_abc123');
    expect(detectFalsePositiveCandidate('status', 'ok')).not.toBeNull();
    expect(detectFalsePositiveCandidate('short', 'ab')).not.toBeNull();
    expect(detectFalsePositiveCandidate('access_token', 'tok_long_dynamic_val')).toBeNull();

    const har = ingestHarDocument(
      {
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: '2026-12-18T12:10:00.000Z',
              time: 20,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/auth/csrf',
                headers: [],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"csrfToken":"csrf_val_12345"}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:10:01.000Z',
              time: 30,
              request: {
                method: 'POST',
                url: 'http://localhost:5000/api/v1/login',
                headers: [
                  { name: 'Content-Type', value: 'application/json' },
                  { name: 'X-CSRF-Token', value: 'csrf_val_12345' },
                ],
                postData: { text: '{"user":"demo","password":"DemoPassword1!"}' },
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"access_token":"tok_dynamic_xyz"}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:10:02.000Z',
              time: 25,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/products?category=books',
                headers: [{ name: 'Authorization', value: 'Bearer tok_dynamic_xyz' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"items":[{"id":777}]}' },
              },
            },
            {
              startedDateTime: '2026-12-18T12:10:03.000Z',
              time: 18,
              request: {
                method: 'GET',
                url: 'http://localhost:5000/api/v1/products/777',
                headers: [{ name: 'Authorization', value: 'Bearer tok_dynamic_xyz' }],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: '{"id":777}' },
              },
            },
          ],
        },
      },
      { allowedDomains: ['localhost'] },
    );

    const catalog = analyzeJourneys({
      applicationId: 'shop-p4',
      environment: 'local',
      baseUrl: 'http://localhost:5000',
      harTransactions: har.transactions,
    });
    const journey = catalog.journeys[0];
    expect(journey).toBeDefined();
    if (!journey) return;

    const plan = buildCorrelationPlan({
      journey,
      sampleResponsesByStepId: {
        'step-1': { body: '{"csrfToken":"csrf_val_12345"}' },
        'step-2': { body: '{"access_token":"tok_dynamic_xyz"}' },
        'step-3': { body: '{"items":[{"id":777}]}' },
      },
      additionalCandidates: [
        { name: 'status', sampleValue: 'ok' },
        { name: 'content-type', sampleValue: 'application/json' },
      ],
    });

    expect(plan.validated).toBe(true);
    expect(plan.validationErrors).toHaveLength(0);
    expect(plan.rules.some((r) => r.kind === 'auth_token')).toBe(true);
    expect(plan.rules.some((r) => r.kind === 'csrf_token')).toBe(true);
    expect(plan.rules.some((r) => r.kind === 'entity_id')).toBe(true);
    expect(plan.filteredFalsePositives.length).toBeGreaterThanOrEqual(2);
    expect(plan.dependencyGraph.edges.length).toBeGreaterThanOrEqual(3);
    expect(plan.testDataStrategy.parameterRules.some((p) => p.sourceType === 'secret_ref')).toBe(
      true,
    );
    expect(plan.testDataStrategy.parameterRules.some((p) => p.sourceType === 'csv_dataset')).toBe(
      true,
    );

    // Persist and reload cleanly
    const store = new CorrelationPlanStore(tempDir);
    await store.savePlan(plan);
    const loaded = await store.loadPlan('shop-p4', journey.id);
    expect(loaded?.id).toBe(plan.id);

    // Adversarial: broken regex, reversed step order, and unresolved mandatory auth fail validation!
    const brokenRule = CorrelationRuleSchema.parse({
      id: 'crule-broken',
      variableName: 'bad_rx',
      kind: 'custom',
      mandatory: true,
      producerStepId: 'step-4',
      extractorType: 'regex',
      expression: '([unclosed',
      injections: [
        {
          stepId: 'step-2',
          location: 'header',
          targetName: 'X-Bad',
          templatePattern: '{{bad_rx}}',
        },
      ],
      confidence: 0.5,
    });
    const invalidPlan = validateCorrelationPlan(
      { ...plan, rules: [...plan.rules, brokenRule] },
      journey,
    );
    expect(invalidPlan.validated).toBe(false);
    expect(invalidPlan.validationErrors.some((e) => e.includes('invalid regular expression'))).toBe(
      true,
    );
    expect(
      invalidPlan.validationErrors.some((e) => e.includes('must execute after producer')),
    ).toBe(true);

    // Unresolved auth journey (authenticated endpoint with no login producer)
    const now = new Date().toISOString();
    const unauthJourney = JourneyIRSchema.parse({
      id: 'jrn-unresolved-auth',
      applicationId: 'shop-p4',
      environment: 'local',
      name: 'Auth Required Without Login',
      clusterKey: 'unresolved',
      signatureFingerprint: '1234567890abcdef',
      baseUrl: 'http://localhost:5000',
      entryPoint: '/api/v1/private',
      steps: [
        {
          id: 'step-1',
          order: 1,
          name: 'GET /api/v1/private/{id}',
          method: 'GET',
          path: '/api/v1/private/123',
          normalizedPath: '/api/v1/private/{id}',
          requiresAuth: true,
        },
      ],
      dynamicValues: [
        {
          id: 'dyn-id',
          name: 'id',
          kind: 'entity_id',
          location: 'path',
          consumedByStepIds: ['step-1'],
          mandatory: true,
        },
      ],
      confidence: 0.7,
      createdAt: now,
      updatedAt: now,
    });
    const unresolvedPlan = buildCorrelationPlan({ journey: unauthJourney });
    expect(unresolvedPlan.validated).toBe(false);
    expect(unresolvedPlan.unresolvedMandatoryValues).toContain('id');
    expect(unresolvedPlan.unresolvedMandatoryValues).toContain('auth_credentials');

    // Orchestrate all 3 P4 specialist agents through MasterSupervisor
    expect(P4_CORRELATION_AGENT_DEFINITIONS).toHaveLength(3);
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const registry = new AgentRegistry();
    registerP4CorrelationAgents(registry);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    const report = await supervisor.runObjective({
      objective: 'Run P4 correlation, parameterization, and test data strategy agents',
      applicationId: 'shop-p4',
      taskBlueprints: [
        {
          key: 'corr',
          title: 'Persist correlation plan',
          requiredCapability: 'correlation-analysis',
          input: { applicationId: 'shop-p4', correlationPlan: plan },
        },
        {
          key: 'param',
          title: 'Persist parameterization rules',
          requiredCapability: 'parameterization',
          dependsOnKeys: ['corr'],
          input: { applicationId: 'shop-p4', testDataStrategy: plan.testDataStrategy },
        },
        {
          key: 'data',
          title: 'Persist test data strategy',
          requiredCapability: 'test-data-intelligence',
          dependsOnKeys: ['param'],
          input: { applicationId: 'shop-p4', testDataStrategy: plan.testDataStrategy },
        },
      ],
      completionRequirements: { requireEvidence: true, minEvidenceCount: 3 },
    });
    expect(report.orchestration.status).toBe('completed');
    expect(report.tasks.filter((t) => t.status === 'completed')).toHaveLength(3);
  });
});
