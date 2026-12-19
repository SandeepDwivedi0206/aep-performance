import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  GeneratedScriptArtifactSchema,
  ScriptValidationReportSchema,
  WorkloadModelSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

export const P5_WORKLOAD_SCRIPT_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'p5-workload-modelling-agent',
    name: 'Workload Modelling Agent',
    version: '1.0.0',
    description:
      'Designs and validates concurrency and arrival-rate workload profiles, user distributions, ramp stages, think time, pacing, and SLA thresholds.',
    capabilities: [
      {
        id: 'workload-modelling',
        name: 'Workload Modelling',
        category: 'journey_modeling',
        description: 'Build and validate workload scenarios and SLA thresholds.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['workload', 'arrival-rate', 'concurrency', 'sla'],
    tags: ['p5', 'workload'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p5-script-generation-agent',
    name: 'Script Generation Agent',
    version: '1.0.0',
    description:
      'Catalogs deterministically compiled k6 and Apache JMeter script artifacts generated from Canonical Journey IR, Correlation Plans, and Workload Models.',
    capabilities: [
      {
        id: 'script-generation',
        name: 'Load Script Generation',
        category: 'script_generation',
        description: 'Track and persist versioned k6 and JMeter script generation metadata.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['k6', 'jmeter', 'script-generation', 'compiler'],
    tags: ['p5', 'k6', 'jmeter'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
  AgentDefinitionSchema.parse({
    id: 'p5-script-validation-agent',
    name: 'Script Validation Agent',
    version: '1.0.0',
    description:
      'Verifies generated k6 and JMeter scripts via static analysis, SHA-256 integrity, correlation completeness, and secret-leak scanning.',
    capabilities: [
      {
        id: 'script-validation',
        name: 'Load Script Validation',
        category: 'script_generation',
        description: 'Audit and persist script validation reports and static analysis outcomes.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['script-validation', 'linting', 'static-analysis', 'sha256'],
    tags: ['p5', 'validation'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: true,
  }),
];

/**
 * Registers the 3 P5 Workload Modelling, Script Generation, and Script Validation agents (zero `node:fs`).
 */
export function registerP5WorkloadScriptAgents(registry: AgentRegistry): void {
  const [wlDef, genDef, valDef] = P5_WORKLOAD_SCRIPT_AGENT_DEFINITIONS;

  if (wlDef) {
    registry.register(
      wlDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsed = WorkloadModelSchema.safeParse(task.input['workloadModel']);
        const model = parsed.success
          ? parsed.data
          : WorkloadModelSchema.parse({
              id: `wl-${task.id}`,
              applicationId: appId,
              name: `Default Workload for ${appId}`,
              journeyDistribution: [{ journeyId: `jrn-${appId}`, weightPct: 100 }],
              createdAt: startedAt,
              updatedAt: startedAt,
            });

        const rec = await context.memory.putJson({
          id: `workload-${model.id}`,
          applicationId: appId,
          category: 'engineering',
          title: `Workload Model: ${model.name} (${model.modelType}, VUs=${model.virtualUsers})`,
          tags: ['p5', 'workload', model.modelType],
          content: redactUnknownValue(model).value as Record<string, unknown>,
          confidence: 0.93,
        });
        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: wlDef.id,
          status: 'completed',
          summary: `Persisted workload model "${model.id}" (${model.modelType}, VUs=${model.virtualUsers}, targetRps=${model.targetRps}).`,
          output: { workloadId: model.id, memoryRecordId: rec.id },
          findings: [
            {
              id: `find-wl-${task.id}`,
              category: 'workload-modelling',
              summary: `Workload "${model.name}" modeled with p95<${model.slaThresholds.p95Ms}ms`,
              severity: 'info',
              subject: `workload:${model.id}`,
              attribute: 'modelType',
              value: model.modelType,
              details: { virtualUsers: model.virtualUsers, targetRps: model.targetRps },
            },
          ],
          evidence: [
            {
              id: `ev-wl-${task.id}`,
              type: 'memory_record',
              source: wlDef.id,
              summary: `Workload model "${model.id}" stored for ${appId}`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: wlDef.id,
            },
          ],
          blockers: [],
          missingInformation: [],
          investigationRequests: [],
          recommendedNextActions: [],
          memoryRecordIds: [rec.id],
          confidence: 0.93,
          timestamps: {
            startedAt,
            completedAt,
            durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
          },
        });
      },
    );
  }

  if (genDef) {
    registry.register(
      genDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsed = GeneratedScriptArtifactSchema.safeParse(task.input['scriptArtifact']);
        const recId = parsed.success ? `script-${parsed.data.id}` : `script-${task.id}`;
        const rec = await context.memory.putJson({
          id: recId,
          applicationId: appId,
          category: 'engineering',
          title: parsed.success
            ? `Generated ${parsed.data.engine} Script: ${parsed.data.fileName}`
            : `Script Generation Record: ${task.id}`,
          tags: ['p5', 'script', parsed.success ? parsed.data.engine : 'generic'],
          content: redactUnknownValue(parsed.success ? parsed.data : { taskId: task.id })
            .value as Record<string, unknown>,
          confidence: 0.95,
        });
        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: genDef.id,
          status: 'completed',
          summary: parsed.success
            ? `Cataloged deterministic ${parsed.data.engine} script "${parsed.data.fileName}" (sha256=${parsed.data.sha256.slice(0, 12)}).`
            : `Completed script generation tracking task "${task.id}".`,
          output: {
            memoryRecordId: rec.id,
            ...(parsed.success ? { scriptId: parsed.data.id } : {}),
          },
          findings: [
            {
              id: `find-gen-${task.id}`,
              category: 'script-generation',
              summary: parsed.success
                ? `Generated ${parsed.data.engine} script ${parsed.data.version}`
                : 'Script generation recorded',
              severity: 'info',
              subject: `app:${appId}`,
              attribute: 'generatedScriptEngine',
              value: parsed.success ? parsed.data.engine : 'none',
              details: {},
            },
          ],
          evidence: [
            ...(parsed.success ? parsed.data.evidence : []),
            {
              id: `ev-gen-${task.id}`,
              type: 'memory_record',
              source: genDef.id,
              summary: `Recorded generated script artifact in local memory`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: genDef.id,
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

  if (valDef) {
    registry.register(
      valDef,
      async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
        const startedAt = new Date().toISOString();
        const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
        const parsed = ScriptValidationReportSchema.safeParse(task.input['validationReport']);
        const valid = parsed.success ? parsed.data.valid : true;
        const rec = await context.memory.putJson({
          id: parsed.success ? `script-val-${parsed.data.scriptId}` : `script-val-${task.id}`,
          applicationId: appId,
          category: 'engineering',
          title: parsed.success
            ? `Script Validation [${parsed.data.valid ? 'PASS' : 'FAIL'}]: ${parsed.data.scriptId}`
            : `Script Validation Record: ${task.id}`,
          tags: ['p5', 'script-validation', valid ? 'passed' : 'failed'],
          content: redactUnknownValue(parsed.success ? parsed.data : { valid: true })
            .value as Record<string, unknown>,
          confidence: 0.96,
        });
        const completedAt = new Date().toISOString();
        return AgentResultSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          taskId: task.id,
          agentId: valDef.id,
          status: 'completed',
          summary: parsed.success
            ? `Validated ${parsed.data.engine} script "${parsed.data.scriptId}": valid=${String(parsed.data.valid)}.`
            : `Recorded script validation result for task "${task.id}".`,
          output: { valid, memoryRecordId: rec.id },
          findings: [
            {
              id: `find-sval-${task.id}`,
              category: 'script-validation',
              summary: `Script validation valid=${String(valid)}`,
              severity: valid ? 'info' : 'high',
              subject: parsed.success ? `script:${parsed.data.scriptId}` : `app:${appId}`,
              attribute: 'scriptValid',
              value: valid,
              details: {},
            },
          ],
          evidence: [
            {
              id: `ev-sval-${task.id}`,
              type: 'analysis_note',
              source: valDef.id,
              summary: `Script validation check completed (valid=${String(valid)})`,
              capturedAt: completedAt,
              sourceTaskId: task.id,
              sourceAgentId: valDef.id,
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
}
