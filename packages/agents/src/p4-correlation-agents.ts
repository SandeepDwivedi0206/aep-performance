import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  CorrelationPlanSchema,
  TestDataStrategySchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P4_CORRELATION_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p4-correlation-agent',
    name: 'Correlation Agent',
    version: '1.0.0',
    description:
      'Produces and persists reviewable, evidence-backed correlation rules (tokens, sessions, CSRF, entity IDs) and data dependency graphs.',
    capabilities: [
      {
        id: 'correlation-analysis',
        name: 'Correlation Analysis',
        category: 'correlation',
        description:
          'Analyze dynamic request/response dependencies, filter false positives, and persist correlation plans.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['correlation', 'jsonpath', 'regex', 'csrf', 'session'],
    tags: ['p4', 'correlation'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p4-parameterization-agent',
    name: 'Parameterization Agent',
    version: '1.0.0',
    description:
      'Designs dataset and synthetic parameterization bindings for query parameters, payloads, and user credentials via secret references.',
    capabilities: [
      {
        id: 'parameterization',
        name: 'Dynamic Parameterization',
        category: 'correlation',
        description: 'Map request inputs to parameterized CSV/JSON/synthetic/secret-ref bindings.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['parameterization', 'datasets', 'csv', 'secret-refs'],
    tags: ['p4', 'parameterization'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p4-test-data-intelligence-agent',
    name: 'Test Data Intelligence Agent',
    version: '1.0.0',
    description:
      'Defines test data isolation, sizing, uniqueness, recyclability, and cleanup strategies per journey without embedding PII or production secrets.',
    capabilities: [
      {
        id: 'test-data-intelligence',
        name: 'Test Data Strategy Intelligence',
        category: 'correlation',
        description: 'Validate and persist test data isolation, sizing, and lifecycle strategies.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['test-data', 'isolation', 'data-sizing', 'cleanup'],
    tags: ['p4', 'test-data'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the 3 P4 specialist agents (Correlation, Parameterization, Test Data Intelligence).
 * Strictly zero `node:fs` imports.
 */
export function registerP4CorrelationAgents(registry: AgentRegistry): void {
  const [corrDef, paramDef, dataDef] = P4_CORRELATION_AGENT_DEFINITIONS;

  if (corrDef) {
    registry.register(
      corrDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsedPlan = CorrelationPlanSchema.safeParse(task.input['correlationPlan']);
        const plan = parsedPlan.success
          ? parsedPlan.data
          : CorrelationPlanSchema.parse({
              id: `corr-${task.id}`,
              applicationId: appId,
              journeyId: String(task.input['journeyId'] ?? `jrn-${appId}`),
              rules: [],
              unresolvedMandatoryValues: [],
              filteredFalsePositives: [],
              dependencyGraph: {
                journeyId: String(task.input['journeyId'] ?? `jrn-${appId}`),
                nodes: [],
                edges: [],
              },
              testDataStrategy: {
                applicationId: appId,
                journeyId: String(task.input['journeyId'] ?? `jrn-${appId}`),
                isolationModel: 'read_only_shared_catalog',
                generatedAt: startedAt,
              },
              validated: true,
              generatedAt: startedAt,
            });

        const rec = await context.memory.putJson({
          id: `correlation-plan-${plan.journeyId}`,
          applicationId: appId,
          category: 'correlations',
          title: `Correlation Plan: ${plan.journeyId} (${plan.rules.length} rules, valid=${String(plan.validated)})`,
          tags: ['p4', 'correlation', plan.validated ? 'validated' : 'unresolved'],
          content: redactUnknownValue(plan).value as Record<string, unknown>,
          confidence: plan.validated ? 0.94 : 0.65,
        });

        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: corrDef.id,
          status: 'completed',
          summary: `Persisted correlation plan "${plan.id}" with ${plan.rules.length} rule(s), ${plan.unresolvedMandatoryValues.length} unresolved mandatory value(s), ${plan.filteredFalsePositives.length} filtered false positive(s).`,
          output: {
            planId: plan.id,
            ruleCount: plan.rules.length,
            unresolvedCount: plan.unresolvedMandatoryValues.length,
            validated: plan.validated,
            memoryRecordId: rec.id,
          },
          findings: [
            {
              id: `find-corr-${task.id}`,
              category: 'correlation',
              summary: `Correlation plan validated=${String(plan.validated)} (${plan.rules.length} rules)`,
              severity: plan.validated ? 'info' : 'medium',
              subject: `journey:${plan.journeyId}`,
              attribute: 'correlationValidated',
              value: plan.validated,
              details: {
                unresolvedMandatoryValues: plan.unresolvedMandatoryValues,
                filteredFalsePositives: plan.filteredFalsePositives.length,
              },
            },
          ],
          evidence: [
            ...plan.evidence,
            {
              id: `ev-corr-agent-${task.id}`,
              type: 'memory_record',
              source: corrDef.id,
              summary: `Correlation plan "${plan.id}" stored for ${appId}`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: corrDef.id,
            },
          ],
          blockers: [],
          missingInformation: [],
          investigationRequests: [],
          recommendedNextActions: [],
          memoryRecordIds: [rec.id],
          confidence: plan.validated ? 0.94 : 0.7,
          timestamps: {
            startedAt,
            completedAt,
            durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
          },
        });
      },
    );
  }

  if (paramDef) {
    registry.register(
      paramDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsedStrategy = TestDataStrategySchema.safeParse(task.input['testDataStrategy']);
        const strategy = parsedStrategy.success
          ? parsedStrategy.data
          : TestDataStrategySchema.parse({
              applicationId: appId,
              journeyId: String(task.input['journeyId'] ?? `jrn-${appId}`),
              isolationModel: 'read_only_shared_catalog',
              generatedAt: startedAt,
            });

        const rec = await context.memory.putJson({
          id: `parameterization-${strategy.journeyId}`,
          applicationId: appId,
          category: 'correlations',
          title: `Parameterization Rules: ${strategy.journeyId} (${strategy.parameterRules.length} rules)`,
          tags: ['p4', 'parameterization'],
          content: redactUnknownValue({
            journeyId: strategy.journeyId,
            parameterRules: strategy.parameterRules,
          }).value as Record<string, unknown>,
          confidence: 0.9,
        });

        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: paramDef.id,
          status: 'completed',
          summary: `Cataloged ${strategy.parameterRules.length} parameterization rule(s) for journey "${strategy.journeyId}".`,
          output: {
            journeyId: strategy.journeyId,
            parameterRuleCount: strategy.parameterRules.length,
            memoryRecordId: rec.id,
          },
          findings: [
            {
              id: `find-param-${task.id}`,
              category: 'parameterization',
              summary: `Configured ${strategy.parameterRules.length} parameterization bindings`,
              severity: 'info',
              subject: `journey:${strategy.journeyId}`,
              attribute: 'parameterRuleCount',
              value: strategy.parameterRules.length,
              details: {},
            },
          ],
          evidence: [
            {
              id: `ev-param-agent-${task.id}`,
              type: 'memory_record',
              source: paramDef.id,
              summary: `Persisted parameterization bindings for ${strategy.journeyId}`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: paramDef.id,
            },
          ],
          blockers: [],
          missingInformation: [],
          investigationRequests: [],
          recommendedNextActions: [],
          memoryRecordIds: [rec.id],
          confidence: 0.9,
          timestamps: {
            startedAt,
            completedAt,
            durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
          },
        });
      },
    );
  }

  if (dataDef) {
    registry.register(
      dataDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsedStrategy = TestDataStrategySchema.safeParse(task.input['testDataStrategy']);
        const strategy = parsedStrategy.success
          ? parsedStrategy.data
          : TestDataStrategySchema.parse({
              applicationId: appId,
              journeyId: String(task.input['journeyId'] ?? `jrn-${appId}`),
              isolationModel: 'read_only_shared_catalog',
              generatedAt: startedAt,
            });

        const rec = await context.memory.putJson({
          id: `testdata-strategy-${strategy.journeyId}`,
          applicationId: appId,
          category: 'correlations',
          title: `Test Data Strategy: ${strategy.journeyId} (${strategy.isolationModel})`,
          tags: ['p4', 'test-data', strategy.isolationModel],
          content: redactUnknownValue(strategy).value as Record<string, unknown>,
          confidence: 0.91,
        });

        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: dataDef.id,
          status: 'completed',
          summary: `Persisted test data strategy "${strategy.isolationModel}" (minRows=${strategy.minimumDatasetRows}, cleanup=${String(strategy.cleanupRequired)}) for "${strategy.journeyId}".`,
          output: {
            journeyId: strategy.journeyId,
            isolationModel: strategy.isolationModel,
            minimumDatasetRows: strategy.minimumDatasetRows,
            memoryRecordId: rec.id,
          },
          findings: [
            {
              id: `find-data-${task.id}`,
              category: 'test-data',
              summary: `Test data isolation model: ${strategy.isolationModel}`,
              severity: 'info',
              subject: `journey:${strategy.journeyId}`,
              attribute: 'testDataIsolationModel',
              value: strategy.isolationModel,
              details: {
                minimumDatasetRows: strategy.minimumDatasetRows,
                cleanupRequired: strategy.cleanupRequired,
              },
            },
          ],
          evidence: [
            {
              id: `ev-data-agent-${task.id}`,
              type: 'memory_record',
              source: dataDef.id,
              summary: `Test data strategy persisted for ${strategy.journeyId}`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: dataDef.id,
            },
          ],
          blockers: [],
          missingInformation: [],
          investigationRequests: [],
          recommendedNextActions: [],
          memoryRecordIds: [rec.id],
          confidence: 0.91,
          timestamps: {
            startedAt,
            completedAt,
            durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
          },
        });
      },
    );
  }
}
