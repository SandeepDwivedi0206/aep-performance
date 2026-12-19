import { redactUnknownValue } from '@ape/policy';
import {
  AdaptiveWorkloadRecommendationSchema,
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  CheckpointValidationReportSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P8_RECOVERY_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p8-recovery-agent',
    name: 'Recovery & Adaptive Intelligence Agent',
    version: '1.0.0',
    description:
      'Coordinates checkpoint validation, crash recovery verification, regression pattern memory, and policy-gated adaptive workload advice.',
    capabilities: [
      {
        id: 'recovery-and-adaptive-intelligence',
        name: 'Recovery & Adaptive Intelligence',
        category: 'diagnostics',
        description:
          'Audit checkpoint safety, verify crash recovery readiness, and record policy-gated adaptive workload advice.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['recovery', 'checkpoints', 'adaptive-workload', 'learning'],
    tags: ['p8', 'recovery', 'adaptive'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the P8 Recovery & Adaptive Intelligence specialist agent (zero `node:fs`).
 */
export function registerP8RecoveryAgents(registry: AgentRegistry): void {
  const def = P8_RECOVERY_AGENT_DEFINITIONS[0];
  if (!def) {
    return;
  }

  registry.register(
    def,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = new Date().toISOString();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const cpParsed = CheckpointValidationReportSchema.safeParse(task.input['checkpointReport']);
      const adaptParsed = AdaptiveWorkloadRecommendationSchema.safeParse(
        task.input['adaptiveRecommendation'],
      );

      const rec = await context.memory.putJson({
        id: `p8-recovery-${task.id}`,
        applicationId: appId,
        category: 'performance',
        title: `Recovery & Adaptive Governance Record (${task.id})`,
        tags: ['p8', 'recovery', 'adaptive'],
        content: redactUnknownValue({
          ...(cpParsed.success ? { checkpointValidation: cpParsed.data } : {}),
          ...(adaptParsed.success ? { adaptiveRecommendation: adaptParsed.data } : {}),
        }).value as Record<string, unknown>,
        confidence: 0.94,
      });

      const completedAt = new Date().toISOString();
      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: def.id,
        status: 'completed',
        summary: `Recovery & Adaptive Intelligence evaluated task "${task.id}" (resumeSafe=${cpParsed.success ? cpParsed.data.resumeSafe : true}, adaptiveStatus=${adaptParsed.success ? adaptParsed.data.status : 'none'}).`,
        output: {
          memoryRecordId: rec.id,
          resumeSafe: cpParsed.success ? cpParsed.data.resumeSafe : true,
          ...(adaptParsed.success ? { adaptiveStatus: adaptParsed.data.status } : {}),
        },
        findings: [
          {
            id: `find-p8-${task.id}`,
            category: 'recovery',
            summary: cpParsed.success
              ? `Checkpoint validation resumeSafe=${cpParsed.data.resumeSafe} (${cpParsed.data.issues.length} issue(s))`
              : 'Recovery & adaptive governance check recorded',
            severity: cpParsed.success && !cpParsed.data.resumeSafe ? 'high' : 'info',
            subject: `app:${appId}`,
            attribute: 'recoveryReadiness',
            value: cpParsed.success ? cpParsed.data.resumeSafe : true,
            details: {},
          },
        ],
        evidence: [
          {
            id: `ev-p8-${task.id}`,
            type: 'memory_record',
            source: def.id,
            summary: `Persisted P8 recovery & adaptive governance record "${rec.id}"`,
            capturedAt: completedAt,
            sourceTaskId: task.id,
            sourceAgentId: def.id,
          },
        ],
        blockers: [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions: [],
        memoryRecordIds: [rec.id],
        confidence: 0.94,
        timestamps: {
          startedAt,
          completedAt,
          durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
        },
      });
    },
  );
}
