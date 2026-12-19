import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  JourneyCatalogSchema,
  JourneyIRSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type JourneyCatalog,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P3_JOURNEY_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p3-journey-intelligence-agent',
    name: 'Journey Intelligence Agent',
    version: '1.0.0',
    description:
      'Catalogs, validates, and persists canonical engine-independent Journey IRs, business transaction mappings, and dynamic value candidates in local memory.',
    capabilities: [
      {
        id: 'journey-intelligence',
        name: 'Journey Intelligence',
        category: 'journey_modeling',
        description:
          'Synthesize and persist canonical engine-independent user journeys, business transactions, and dynamic value candidates.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['journey-ir', 'transactions', 'clustering', 'deduplication'],
    tags: ['p3', 'journey', 'ir'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the P3 Journey Intelligence specialist agent (zero `node:fs`).
 */
export function registerP3JourneyAgents(registry: AgentRegistry): void {
  const def = P3_JOURNEY_AGENT_DEFINITIONS[0];
  if (!def) {
    return;
  }

  registry.register(
    def,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = new Date().toISOString();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsedCatalog = JourneyCatalogSchema.safeParse(task.input['journeyCatalog']);

      const catalog: JourneyCatalog = parsedCatalog.success
        ? parsedCatalog.data
        : JourneyCatalogSchema.parse({
            applicationId: appId,
            environment: String(task.input['environment'] ?? 'local'),
            journeys: Array.isArray(task.input['journeys'])
              ? task.input['journeys'].map((j) => JourneyIRSchema.parse(j))
              : [],
            deduplicatedCount: 0,
            generatedAt: startedAt,
          });

      const memoryRecordIds: string[] = [];
      for (const j of catalog.journeys) {
        const rec = await context.memory.putJson({
          id: `journey-ir-${j.id}`,
          applicationId: appId,
          category: 'journeys',
          title: `Canonical Journey IR: ${j.name} (${j.steps.length} steps)`,
          tags: ['p3', 'journey-ir', j.clusterKey],
          content: redactUnknownValue(j).value as Record<string, unknown>,
          confidence: j.confidence,
        });
        memoryRecordIds.push(rec.id);
      }

      const catalogRec = await context.memory.putJson({
        id: `journey-catalog-${appId}`,
        applicationId: appId,
        category: 'journeys',
        title: `Journey Catalog: ${appId} (${catalog.journeys.length} journeys)`,
        tags: ['p3', 'journey-catalog', catalog.environment],
        content: {
          applicationId: appId,
          environment: catalog.environment,
          journeyCount: catalog.journeys.length,
          deduplicatedCount: catalog.deduplicatedCount,
          journeyIds: catalog.journeys.map((j) => j.id),
        },
        confidence:
          catalog.journeys.length > 0
            ? Number(
                (
                  catalog.journeys.reduce((acc, j) => acc + j.confidence, 0) /
                  catalog.journeys.length
                ).toFixed(3),
              )
            : 0.7,
      });
      memoryRecordIds.push(catalogRec.id);

      const completedAt = new Date().toISOString();
      const totalDynamic = catalog.journeys.reduce((sum, j) => sum + j.dynamicValues.length, 0);

      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: def.id,
        status: 'completed',
        summary: `Cataloged ${catalog.journeys.length} canonical engine-independent Journey IR(s) (${catalog.deduplicatedCount} deduplicated, ${totalDynamic} dynamic values identified) for "${appId}".`,
        output: {
          applicationId: appId,
          journeyCount: catalog.journeys.length,
          deduplicatedCount: catalog.deduplicatedCount,
          dynamicValueCount: totalDynamic,
          journeyIds: catalog.journeys.map((j) => j.id),
        },
        findings: [
          {
            id: `find-jrn-${task.id}`,
            category: 'journey-intelligence',
            summary: `Identified ${catalog.journeys.length} canonical user journey(s)`,
            severity: 'info',
            subject: `app:${appId}`,
            attribute: 'journeyCount',
            value: catalog.journeys.length,
            details: {
              deduplicatedCount: catalog.deduplicatedCount,
              dynamicValueCount: totalDynamic,
            },
          },
        ],
        evidence: [
          {
            id: `ev-jrn-agent-${task.id}`,
            type: 'memory_record',
            source: def.id,
            summary: `Persisted ${catalog.journeys.length} canonical Journey IR record(s) for ${appId}`,
            capturedAt: completedAt,
            sourceTaskId: task.id,
            sourceAgentId: def.id,
          },
        ],
        blockers: [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions:
          totalDynamic > 0
            ? [
                {
                  actionId: `act-correlate-${task.id}`,
                  title: `Correlate ${totalDynamic} dynamic value(s) for ${appId}`,
                  requiredCapability: 'correlation-analysis',
                  rationale: 'Journey IR identified dynamic values requiring P4 correlation rules.',
                  priority: 1,
                  input: { applicationId: appId, journeyIds: catalog.journeys.map((j) => j.id) },
                },
              ]
            : [],
        memoryRecordIds,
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
