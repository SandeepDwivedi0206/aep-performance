import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  PerformanceAnalysisReportSchema,
  RegressionComparisonReportSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P7_PERFORMANCE_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p7-performance-analysis-agent',
    name: 'Performance Analysis Agent',
    version: '1.0.0',
    description:
      'Evaluates response-time percentiles, throughput, error rates, SLA compliance, trends, and forecasts from load execution evidence.',
    capabilities: [
      {
        id: 'performance-analysis',
        name: 'Performance Analysis',
        category: 'analysis',
        description: 'Analyze latency percentiles, SLA thresholds, error rates, and trends.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['latency', 'percentiles', 'sla', 'trends'],
    tags: ['p7', 'performance-analysis'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 3,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p7-bottleneck-agent',
    name: 'Bottleneck Analysis Agent',
    version: '1.0.0',
    description:
      'Detects compute, memory, database contention, error spikes, and endpoint tail-latency bottlenecks from execution and monitoring telemetry.',
    capabilities: [
      {
        id: 'bottleneck-analysis',
        name: 'Bottleneck Detection',
        category: 'analysis',
        description:
          'Identify resource and endpoint bottlenecks with supporting telemetry evidence.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['bottleneck', 'cpu', 'database', 'tail-latency'],
    tags: ['p7', 'bottleneck'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 3,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p7-capacity-engineering-agent',
    name: 'Capacity Engineering Agent',
    version: '1.0.0',
    description:
      'Estimates knee-of-curve throughput, maximum sustainable RPS, headroom percentage, and saturation boundaries.',
    capabilities: [
      {
        id: 'capacity-engineering',
        name: 'Capacity & Saturation Modeling',
        category: 'analysis',
        description: 'Estimate sustainable throughput capacity, headroom, and saturation onset.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['capacity', 'saturation', 'headroom', 'forecasting'],
    tags: ['p7', 'capacity'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p7-rca-agent',
    name: 'Root Cause Analysis Agent',
    version: '1.0.0',
    description:
      'Synthesizes evidence-backed RCA artifacts that strictly separate measured facts, statistical inferences, unverified hypotheses, and recommendations.',
    capabilities: [
      {
        id: 'root-cause-analysis',
        name: 'Structured Root-Cause Analysis',
        category: 'analysis',
        description:
          'Generate epistemically disciplined RCA separating measured facts from unverified hypotheses.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['rca', 'hypotheses', 'facts', 'recommendations'],
    tags: ['p7', 'rca'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p7-regression-intelligence-agent',
    name: 'Regression Intelligence Agent',
    version: '1.0.0',
    description:
      'Compares candidate load runs against immutable baselines to detect latency, throughput, and error-rate regressions.',
    capabilities: [
      {
        id: 'regression-intelligence',
        name: 'Baseline & Regression Intelligence',
        category: 'analysis',
        description:
          'Evaluate candidate runs against baselines and flag statistically significant regressions.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['regression', 'baseline', 'comparison'],
    tags: ['p7', 'regression'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers all 5 P7 Performance Intelligence specialist agents (zero `node:fs`).
 */
export function registerP7PerformanceAgents(registry: AgentRegistry): void {
  const [perfDef, bnDef, capDef, rcaDef, regDef] = P7_PERFORMANCE_AGENT_DEFINITIONS;
  if (!perfDef || !bnDef || !capDef || !rcaDef || !regDef) {
    return;
  }

  const registerAnalysisRole = (
    def: AgentDefinition,
    roleKey: 'performance' | 'bottleneck' | 'capacity' | 'rca',
  ) => {
    registry.register(
      def,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsed = PerformanceAnalysisReportSchema.safeParse(task.input['analysisReport']);
        const report = parsed.success ? parsed.data : undefined;

        const contentPayload =
          roleKey === 'performance'
            ? {
                slaPassed: report?.slaPassed ?? true,
                slaBreaches: report?.slaBreaches ?? [],
                trends: report?.trends ?? [],
                forecast: report?.forecast,
              }
            : roleKey === 'bottleneck'
              ? { bottlenecks: report?.bottlenecks ?? [] }
              : roleKey === 'capacity'
                ? { capacityEstimate: report?.capacityEstimate }
                : {
                    measuredFacts: report?.rca.measuredFacts ?? [],
                    statisticalInferences: report?.rca.statisticalInferences ?? [],
                    hypotheses: report?.rca.hypotheses ?? [],
                    recommendations: report?.rca.recommendations ?? [],
                    epistemicGuardNote:
                      report?.rca.epistemicGuardNote ??
                      'Hypotheses are not confirmed root causes until independently verified.',
                  };

        const rec = await context.memory.putJson({
          id: `p7-${roleKey}-${report?.reportId ?? task.id}`,
          applicationId: appId,
          category: 'performance',
          title: `${def.name} Artifact (${report?.runId ?? task.id})`,
          tags: ['p7', roleKey],
          content: redactUnknownValue(contentPayload).value as Record<string, unknown>,
          confidence: 0.92,
        });

        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: def.id,
          status: 'completed',
          summary: report
            ? `${def.name} processed run "${report.runId}" (SLA=${report.slaPassed ? 'PASS' : 'BREACH'}, bottlenecks=${report.bottlenecks.length}, hypotheses=${report.rca.hypotheses.length}).`
            : `${def.name} completed analysis task "${task.id}".`,
          output: {
            memoryRecordId: rec.id,
            role: roleKey,
            ...(report ? { reportId: report.reportId, runId: report.runId } : {}),
          },
          findings: [
            {
              id: `find-p7-${roleKey}-${task.id}`,
              category: 'analysis',
              summary: report
                ? `${def.name} completed for run ${report.runId}`
                : `${def.name} analysis recorded`,
              severity: report && !report.slaPassed ? 'high' : 'info',
              subject: report ? `run:${report.runId}` : `app:${appId}`,
              attribute: `p7.${roleKey}`,
              value:
                roleKey === 'bottleneck'
                  ? (report?.bottlenecks.length ?? 0)
                  : roleKey === 'capacity'
                    ? (report?.capacityEstimate.estimatedMaxSustainableRps ?? 0)
                    : roleKey === 'rca'
                      ? (report?.rca.hypotheses.length ?? 0)
                      : (report?.slaPassed ?? true),
              details: {},
            },
          ],
          evidence: [
            {
              id: `ev-p7-${roleKey}-${task.id}`,
              type: 'memory_record',
              source: def.id,
              summary: `Persisted ${def.name} record "${rec.id}" in local performance memory${report ? ` (report=${report.reportId}, run=${report.runId})` : ''}`,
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
          confidence: 0.92,
          timestamps: {
            startedAt,
            completedAt,
            durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
          },
        });
      },
    );
  };

  registerAnalysisRole(perfDef, 'performance');
  registerAnalysisRole(bnDef, 'bottleneck');
  registerAnalysisRole(capDef, 'capacity');
  registerAnalysisRole(rcaDef, 'rca');

  // 5. Regression Intelligence Agent
  registry.register(
    regDef,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = new Date().toISOString();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = RegressionComparisonReportSchema.safeParse(task.input['comparisonReport']);
      const cmp = parsed.success ? parsed.data : undefined;

      const rec = await context.memory.putJson({
        id: `p7-regression-${cmp?.comparisonId ?? task.id}`,
        applicationId: appId,
        category: 'performance',
        title: `Regression Comparison (${cmp?.candidateRunId ?? task.id})`,
        tags: ['p7', 'regression', cmp?.verdict ?? 'pass'],
        content: redactUnknownValue(cmp ?? { taskId: task.id, verdict: 'pass' }).value as Record<
          string,
          unknown
        >,
        confidence: 0.95,
      });

      const completedAt = new Date().toISOString();
      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: regDef.id,
        status: 'completed',
        summary: cmp
          ? `Compared "${cmp.candidateRunId}" vs baseline "${cmp.baselineId}": verdict=${cmp.verdict}, p95Delta=${cmp.p95DeltaPct}%, regressions=${cmp.regressions.length}.`
          : `Completed regression intelligence evaluation "${task.id}".`,
        output: {
          memoryRecordId: rec.id,
          verdict: cmp?.verdict ?? 'pass',
          regressionCount: cmp?.regressions.length ?? 0,
        },
        findings: [
          {
            id: `find-p7-reg-${task.id}`,
            category: 'analysis',
            summary: cmp
              ? `Regression verdict ${cmp.verdict} (${cmp.regressions.length} regressions)`
              : 'No regressions evaluated',
            severity: cmp?.verdict === 'regression_detected' ? 'high' : 'info',
            subject: cmp ? `run:${cmp.candidateRunId}` : `app:${appId}`,
            attribute: 'regressionVerdict',
            value: cmp?.verdict ?? 'pass',
            details: cmp
              ? {
                  p95DeltaPct: cmp.p95DeltaPct,
                  errorRateDeltaPct: cmp.errorRateDeltaPct,
                  throughputDeltaPct: cmp.throughputDeltaPct,
                }
              : {},
          },
        ],
        evidence: [
          {
            id: `ev-p7-reg-${task.id}`,
            type: 'memory_record',
            source: regDef.id,
            summary: `Persisted regression comparison "${rec.id}"${cmp ? ` (${cmp.comparisonId}, verdict=${cmp.verdict})` : ''}`,
            capturedAt: completedAt,
            sourceTaskId: task.id,
            sourceAgentId: regDef.id,
          },
        ],
        blockers: [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions: [],
        memoryRecordIds: [rec.id],
        confidence: 0.95,
        timestamps: {
          startedAt,
          completedAt,
          durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
        },
      });
    },
  );
}
