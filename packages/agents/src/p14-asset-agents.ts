import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  AssetIntegrityReportSchema,
  AssetRunCheckpointSchema,
  AssetRunRecordSchema,
  CURRENT_SCHEMA_VERSION,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

function nowIso(): string {
  return new Date().toISOString();
}

export const PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION: AgentDefinition =
  AgentDefinitionSchema.parse({
    id: 'live-performance-asset-execution-agent',
    name: 'Performance Test Asset Execution Agent (Agent O)',
    version: '1.1.0',
    description:
      'Validates, imports, registers, executes, cancels, and resumes versioned reusable performance test assets (JMeter JMX & k6 JS) directly with runtime workload profiles, integrity checks, approval gating, baseline comparison, and zero browser/recorder/AI dependency.',
    capabilities: [
      {
        id: 'performance-asset-execution',
        name: 'Reusable Performance Asset Execution',
        category: 'execution',
        description:
          'Verify integrity, enforce lifecycle/import/approval gates, and execute saved versioned JMX/k6 performance test assets independently of recording sessions or AI providers.',
        readOnly: false,
        requiresApproval: true,
        specializationWeight: 10,
      },
      {
        id: 'performance-asset-validation',
        name: 'Performance Asset Integrity & Security Validation',
        category: 'diagnostics',
        description:
          'Validate manifest checksums, script SHA-256 digests, secret hygiene, script inspection status, and replay freshness for reusable performance assets.',
        readOnly: true,
        requiresApproval: false,
        specializationWeight: 10,
      },
      {
        id: 'performance-asset-import',
        name: 'External Performance Asset Import & Security Inspection',
        category: 'script_generation',
        description:
          'Inspect and stage user-imported JMX/k6 performance scripts under quarantine until explicitly approved and validated.',
        readOnly: false,
        requiresApproval: true,
        specializationWeight: 9,
      },
      {
        id: 'performance-asset-register',
        name: 'Versioned Performance Asset Registration',
        category: 'script_generation',
        description:
          'Register immutable versioned performance test assets with canonical manifests, profiles, and SHA-256 checksums.',
        readOnly: false,
        requiresApproval: false,
        specializationWeight: 9,
      },
      {
        id: 'performance-asset-cancel',
        name: 'Performance Asset Run Cancellation',
        category: 'execution',
        description:
          'Safely cancel active or approval-paused performance asset execution runs and record cancellation provenance.',
        readOnly: false,
        requiresApproval: false,
        specializationWeight: 9,
      },
      {
        id: 'performance-asset-resume',
        name: 'Approval-Gated Performance Asset Run Resume',
        category: 'execution',
        description:
          'Resume an approval-gated performance asset run from its sanitized checkpoint after re-verifying integrity and policy.',
        readOnly: false,
        requiresApproval: true,
        specializationWeight: 10,
      },
    ],
    specializationTags: [
      'p14',
      'asset-execution',
      'reusable-assets',
      'asset-import',
      'asset-lifecycle',
      'jmeter',
      'k6',
      'agent-o',
    ],
    tags: ['p14', 'asset', 'execution', 'import', 'lifecycle', 'agent-o'],
    readOnlyByDefault: false,
    requiresApproval: true,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  });

/**
 * Registers Agent O (`live-performance-asset-execution-agent`) in `AgentRegistry`.
 * Strictly adheres to APE architecture boundaries: zero `node:fs` imports;
 * uses `context.memory` and `context.checkpoints` exclusively.
 */
export function registerP14AssetAgents(registry: AgentRegistry): void {
  if (registry.getAgent(PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id)) {
    return;
  }

  registry.register(
    PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = nowIso();
      const resumedFromCheckpoint = context.resumeCheckpoint?.stepName ?? null;
      await context.checkpoints.save(
        'asset_execution_agent_entry',
        {
          taskId: task.id,
          capability: task.requiredCapability,
          resumedFromCheckpoint,
        },
        25,
      );

      const parsedRun = AssetRunRecordSchema.safeParse(task.input['runRecord']);
      const parsedIntegrity = AssetIntegrityReportSchema.safeParse(task.input['integrityReport']);
      const parsedCheckpoint = AssetRunCheckpointSchema.safeParse(task.input['runCheckpoint']);

      const memoryRecordIds: string[] = [];
      if (parsedRun.success) {
        const saved = await context.memory.putJson({
          id: `p14-asset-run-${parsedRun.data.runId}`,
          category: 'performance',
          applicationId: parsedRun.data.applicationId,
          title: `Asset Run ${parsedRun.data.runId} (${parsedRun.data.assetId}@${parsedRun.data.assetVersion})`,
          tags: [
            'p14',
            'asset-run',
            parsedRun.data.assetId,
            parsedRun.data.profile.name,
            parsedRun.data.status,
          ],
          content: redactUnknownValue({
            runId: parsedRun.data.runId,
            assetId: parsedRun.data.assetId,
            assetVersion: parsedRun.data.assetVersion,
            engine: parsedRun.data.engine,
            engineVersion: parsedRun.data.engineVersion,
            profile: parsedRun.data.profile.name,
            environment: parsedRun.data.environment,
            status: parsedRun.data.status,
            metricsSummary: parsedRun.data.metricsSummary,
            baselineRunId: parsedRun.data.baselineRunId,
            baselineComparison: parsedRun.data.baselineComparison,
            executionIndependence: parsedRun.data.executionIndependence,
            cancelledBy: parsedRun.data.cancelledBy,
            resumedBy: parsedRun.data.resumedBy,
          }).value as Record<string, unknown>,
          confidence: 0.96,
        });
        memoryRecordIds.push(saved.id);
      }

      await context.checkpoints.save(
        'asset_execution_agent_complete',
        {
          runId: parsedRun.success ? parsedRun.data.runId : null,
          runStatus: parsedRun.success ? parsedRun.data.status : null,
          integrityValid: parsedIntegrity.success ? parsedIntegrity.data.valid : null,
          checkpointId: parsedCheckpoint.success ? parsedCheckpoint.data.checkpointId : null,
        },
        100,
      );

      const completedAt = nowIso();
      const summary = parsedRun.success
        ? `Asset run "${parsedRun.data.runId}" (${parsedRun.data.assetId}@${parsedRun.data.assetVersion}, ${parsedRun.data.engine}, profile=${parsedRun.data.profile.name}) -> status=${parsedRun.data.status}`
        : parsedIntegrity.success
          ? `Validated asset "${parsedIntegrity.data.assetId}@${parsedIntegrity.data.version}" -> valid=${String(parsedIntegrity.data.valid)}`
          : parsedCheckpoint.success
            ? `Checkpoint "${parsedCheckpoint.data.checkpointId}" for run "${parsedCheckpoint.data.runId}" -> status=${parsedCheckpoint.data.status}`
            : `Performance Asset Execution Agent ready for capability "${task.requiredCapability}" on asset "${String(task.input['assetId'] ?? 'unspecified')}".`;

      const isBlocked =
        (parsedIntegrity.success && !parsedIntegrity.data.valid) ||
        (parsedRun.success &&
          (parsedRun.data.status === 'blocked' || parsedRun.data.status === 'awaiting_approval'));

      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: PERFORMANCE_ASSET_EXECUTION_AGENT_DEFINITION.id,
        status: isBlocked ? 'blocked' : 'completed',
        summary,
        output: redactUnknownValue({
          capability: task.requiredCapability,
          ...(parsedRun.success ? { run: parsedRun.data } : {}),
          ...(parsedIntegrity.success ? { integrity: parsedIntegrity.data } : {}),
          ...(parsedCheckpoint.success ? { checkpoint: parsedCheckpoint.data } : {}),
        }).value as Record<string, unknown>,
        findings: [],
        evidence: [],
        blockers:
          parsedIntegrity.success && !parsedIntegrity.data.valid
            ? [
                {
                  id: `blk-${task.id}`,
                  severity: 'critical',
                  code: 'ASSET_INTEGRITY_FAILED',
                  message: parsedIntegrity.data.errors.join('; '),
                  requiresHumanAction: true,
                },
              ]
            : parsedRun.success && parsedRun.data.status === 'awaiting_approval'
              ? [
                  {
                    id: `blk-${task.id}`,
                    severity: 'high',
                    code: 'ASSET_APPROVAL_REQUIRED',
                    message: `Run "${parsedRun.data.runId}" is awaiting explicit operator approval before execution.`,
                    requiresHumanAction: true,
                  },
                ]
              : [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions: [],
        memoryRecordIds,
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
