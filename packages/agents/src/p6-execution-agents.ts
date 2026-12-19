import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  ExecutionRunRecordSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P6_EXECUTION_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p6-execution-agent',
    name: 'Load Execution Agent',
    version: '1.0.0',
    description:
      'Coordinates policy-approved load test runs (k6, Apache JMeter, BlazeMeter cloud) and persists execution summaries and artifact integrity evidence into local memory.',
    capabilities: [
      {
        id: 'load-execution',
        name: 'Load Test Execution',
        category: 'execution',
        description:
          'Record and audit policy-approved load execution runs, results, and SHA-256 artifact manifests.',
        readOnly: false,
        requiresApproval: true,
      },
    ],
    specializationTags: ['k6', 'jmeter', 'blazemeter', 'execution'],
    tags: ['p6', 'execution'],
    readOnlyByDefault: false,
    requiresApproval: true,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the P6 Load Execution specialist agent (zero `node:fs`).
 */
export function registerP6ExecutionAgents(registry: AgentRegistry): void {
  const def = P6_EXECUTION_AGENT_DEFINITIONS[0];
  if (!def) {
    return;
  }

  registry.register(
    def,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = new Date().toISOString();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = ExecutionRunRecordSchema.safeParse(task.input['executionRun']);

      const recId = parsed.success ? `exec-run-${parsed.data.runId}` : `exec-run-${task.id}`;
      const rec = await context.memory.putJson({
        id: recId,
        applicationId: appId,
        category: 'performance',
        title: parsed.success
          ? `Execution Run ${parsed.data.runId} (${parsed.data.engine}, ${parsed.data.status})`
          : `Execution Run Record (${task.id})`,
        tags: ['p6', 'execution', parsed.success ? parsed.data.engine : 'generic'],
        content: redactUnknownValue(parsed.success ? parsed.data : { taskId: task.id })
          .value as Record<string, unknown>,
        confidence: 0.96,
      });

      const completedAt = new Date().toISOString();
      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: def.id,
        status: 'completed',
        summary: parsed.success
          ? `Recorded ${parsed.data.engine} execution "${parsed.data.runId}" (status=${parsed.data.status}, p95=${parsed.data.resultSummary?.p95Ms ?? 0}ms, err=${parsed.data.resultSummary?.errorRatePct ?? 0}%).`
          : `Recorded load execution task "${task.id}".`,
        output: {
          memoryRecordId: rec.id,
          ...(parsed.success ? { runId: parsed.data.runId, status: parsed.data.status } : {}),
        },
        findings: [
          {
            id: `find-exec-${task.id}`,
            category: 'execution',
            summary: parsed.success
              ? `Execution ${parsed.data.runId} finished with status=${parsed.data.status}`
              : 'Execution task completed',
            severity: parsed.success && parsed.data.status !== 'completed' ? 'medium' : 'info',
            subject: parsed.success ? `run:${parsed.data.runId}` : `app:${appId}`,
            attribute: 'executionStatus',
            value: parsed.success ? parsed.data.status : 'completed',
            details:
              parsed.success && parsed.data.resultSummary
                ? {
                    p95Ms: parsed.data.resultSummary.p95Ms,
                    errorRatePct: parsed.data.resultSummary.errorRatePct,
                    throughputRps: parsed.data.resultSummary.throughputRps,
                  }
                : {},
          },
        ],
        evidence: [
          ...(parsed.success ? parsed.data.evidence : []),
          {
            id: `ev-exec-agent-${task.id}`,
            type: 'memory_record',
            source: def.id,
            summary: `Persisted load execution record "${rec.id}" in local performance memory`,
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
        confidence: 0.96,
        timestamps: {
          startedAt,
          completedAt,
          durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
        },
      });
    },
  );
}
