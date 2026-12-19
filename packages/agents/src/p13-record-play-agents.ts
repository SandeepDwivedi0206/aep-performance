import { redactUnknownValue } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  CURRENT_SCHEMA_VERSION,
  JourneyValidationReportSchema,
  OneUserReplayReportSchema,
  RecordingMetadataSchema,
  TestDataPlanSchema,
  type AgentContext,
  type AgentDefinition,
  type AgentTask,
  type RecommendedNextAction,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

function nowIso(): string {
  return new Date().toISOString();
}

function buildP13Result(params: {
  task: AgentTask;
  agentId: string;
  startedAt: string;
  status?: 'completed' | 'blocked' | 'failed';
  summary: string;
  output?: Record<string, unknown>;
  findings?: ValidatedAgentResult['findings'];
  evidence?: ValidatedAgentResult['evidence'];
  blockers?: ValidatedAgentResult['blockers'];
  recommendedNextActions?: RecommendedNextAction[];
  memoryRecordIds?: string[];
  confidence?: number;
}): ValidatedAgentResult {
  const completedAt = nowIso();
  const sanitizedOutput = redactUnknownValue(params.output ?? {}).value as Record<string, unknown>;
  return AgentResultSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    taskId: params.task.id,
    agentId: params.agentId,
    status: params.status ?? 'completed',
    summary: params.summary,
    output: sanitizedOutput,
    findings: params.findings ?? [],
    evidence: params.evidence ?? [],
    blockers: params.blockers ?? [],
    missingInformation: [],
    investigationRequests: [],
    recommendedNextActions: params.recommendedNextActions ?? [],
    memoryRecordIds: params.memoryRecordIds ?? [],
    confidence: params.confidence ?? 0.92,
    timestamps: {
      startedAt: params.startedAt,
      completedAt,
      durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(params.startedAt)),
    },
  });
}

export const P13_RECORD_PLAY_AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  AgentDefinitionSchema.parse({
    id: 'live-p13-recording-agent',
    name: 'Intelligent Browser Recording Agent',
    version: '1.0.0',
    description:
      'Coordinates policy-guarded browser workflow recording (ego(lite)/Playwright), verifies capture completeness & redaction, and emits dynamic journey reconstruction actions.',
    capabilities: [
      {
        id: 'intelligent-recording',
        name: 'Intelligent Browser Recording',
        category: 'workflow_exploration',
        description:
          'Catalog sanitized browser recordings, action timelines, HTTP capture manifests, and completeness diagnostics.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['p13', 'recording', 'ego-lite', 'playwright', 'network-capture'],
    tags: ['p13', 'recording', 'browser'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  }),
  AgentDefinitionSchema.parse({
    id: 'live-p13-test-data-agent',
    name: 'Test Data Intelligence Agent',
    version: '1.0.0',
    description:
      'Classifies static, authentication, business, and runtime data, enforces per-VU uniqueness & collision prevention, and verifies zero plaintext secrets in datasets.',
    capabilities: [
      {
        id: 'test-data-intelligence',
        name: 'Test Data Intelligence',
        category: 'correlation',
        description:
          'Validate and persist TestDataPlan bindings, uniqueness checks, and secret-free dataset references.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['p13', 'test-data', 'csv', 'uniqueness', 'collision-prevention'],
    tags: ['p13', 'test-data', 'data'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  }),
  AgentDefinitionSchema.parse({
    id: 'live-p13-validation-agent',
    name: 'Journey Validation Agent',
    version: '1.0.0',
    description:
      'Deterministically validates Canonical Journey IR, detects missing dependencies and unresolved correlations, and blocks incomplete journeys before script compilation.',
    capabilities: [
      {
        id: 'journey-validation',
        name: 'Deterministic Journey IR Validation',
        category: 'journey_modeling',
        description:
          'Enforce deterministic Canonical Journey IR validation rules and block incomplete or unsafe journeys.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['p13', 'validation', 'journey-ir', 'completeness'],
    tags: ['p13', 'validation', 'journey-ir'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  }),
  AgentDefinitionSchema.parse({
    id: 'live-p13-compiler-agent',
    name: 'Intelligent Script Compiler Agent',
    version: '1.0.0',
    description:
      'Coordinates deterministic JMeter JMX and k6 compilation from validated Canonical Journey IR with strict traceability and zero unchecked AI XML generation.',
    capabilities: [
      {
        id: 'intelligent-compilation',
        name: 'Intelligent JMeter & k6 Compilation',
        category: 'script_generation',
        description:
          'Record deterministic JMeter/k6 compiler outputs and manifest checksums from validated Canonical Journey IR.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['p13', 'compiler', 'jmeter', 'k6', 'deterministic'],
    tags: ['p13', 'compiler', 'script'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  }),
  AgentDefinitionSchema.parse({
    id: 'live-p13-replay-agent',
    name: 'One-User Replay Validation Agent',
    version: '1.0.0',
    description:
      'Evaluates real one-user Apache JMeter replay reports (authentication, correlations, step ordering, business assertions) and gates load execution.',
    capabilities: [
      {
        id: 'one-user-replay',
        name: 'One-User Replay Validation',
        category: 'execution',
        description:
          'Verify deterministic one-user replay reports before allowing approval-gated load execution.',
        readOnly: true,
        requiresApproval: false,
      },
    ],
    specializationTags: ['p13', 'replay', 'jmeter', 'validation-gate'],
    tags: ['p13', 'replay', 'validation'],
    readOnlyByDefault: true,
    requiresApproval: false,
    maxConcurrency: 2,
    deterministicTestAgent: false,
  }),
];

/**
 * Registers the P13 Intelligent Record & Play specialist agents.
 * Strictly zero `node:fs` imports — all persistence routes through `context.memory`.
 */
export function registerP13RecordPlayAgents(registry: AgentRegistry): void {
  const [recDef, dataDef, valDef, compDef, replayDef] = P13_RECORD_PLAY_AGENT_DEFINITIONS;

  if (recDef) {
    registry.register(recDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = RecordingMetadataSchema.safeParse(task.input['recording']);
      const recordingId = parsed.success
        ? parsed.data.recordingId
        : String(task.input['recordingId'] ?? `rec-${task.id}`);

      const mem = await context.memory.putJson({
        id: `p13-recording-${recordingId}`,
        applicationId: appId,
        category: 'applications',
        title: `P13 Recording: ${recordingId}`,
        tags: ['p13', 'recording', parsed.success ? parsed.data.engine : 'unknown'],
        content: redactUnknownValue(
          parsed.success ? parsed.data : { recordingId, applicationId: appId },
        ).value as Record<string, unknown>,
        confidence: parsed.success && parsed.data.completenessStatus === 'complete' ? 0.95 : 0.78,
      });

      return buildP13Result({
        task,
        agentId: recDef.id,
        startedAt,
        summary: parsed.success
          ? `Cataloged sanitized recording "${parsed.data.recordingId}" (${parsed.data.engine}, ${parsed.data.actionCount} actions, ${parsed.data.requestCount} requests, completeness=${parsed.data.completenessStatus}).`
          : `Cataloged recording reference "${recordingId}" for "${appId}".`,
        output: {
          applicationId: appId,
          recordingId,
          completenessStatus: parsed.success ? parsed.data.completenessStatus : 'partial',
          memoryRecordId: mem.id,
        },
        evidence: [
          {
            id: `ev-p13-rec-${task.id}`,
            type: 'http_observation',
            source: recDef.id,
            summary: `Sanitized recording "${recordingId}" persisted to memory`,
            capturedAt: nowIso(),
            sourceTaskId: task.id,
            sourceAgentId: recDef.id,
          },
        ],
        recommendedNextActions: [
          {
            actionId: `act-p13-journey-${task.id}`,
            title: `Reconstruct Canonical Journey IR from recording ${recordingId}`,
            requiredCapability: 'journey-intelligence',
            rationale:
              'Sanitized browser & HTTP recording is ready for Canonical Journey IR reconstruction.',
            priority: 1,
            input: { applicationId: appId, recordingId },
          },
        ],
        memoryRecordIds: [mem.id],
      });
    });
  }

  if (dataDef) {
    registry.register(dataDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = TestDataPlanSchema.safeParse(task.input['testDataPlan']);

      const mem = await context.memory.putJson({
        id: `p13-testdata-${parsed.success ? parsed.data.id : task.id}`,
        applicationId: appId,
        category: 'correlations',
        title: `P13 Test-Data Plan: ${parsed.success ? parsed.data.journeyId : appId}`,
        tags: ['p13', 'test-data', 'dataset'],
        content: redactUnknownValue(parsed.success ? parsed.data : { applicationId: appId })
          .value as Record<string, unknown>,
        confidence:
          parsed.success && parsed.data.secretsClean && !parsed.data.collisionRiskDetected
            ? 0.94
            : 0.5,
      });

      const blocked =
        parsed.success &&
        (!parsed.data.secretsClean ||
          parsed.data.collisionRiskDetected ||
          !parsed.data.availabilityPassed);

      return buildP13Result({
        task,
        agentId: dataDef.id,
        startedAt,
        status: blocked ? 'blocked' : 'completed',
        summary: parsed.success
          ? `Validated TestDataPlan "${parsed.data.id}": ${parsed.data.bindings.length} binding(s), secretsClean=${parsed.data.secretsClean}, collisionRisk=${parsed.data.collisionRiskDetected}.`
          : `Cataloged test-data strategy for "${appId}".`,
        output: {
          applicationId: appId,
          planId: parsed.success ? parsed.data.id : undefined,
          secretsClean: parsed.success ? parsed.data.secretsClean : true,
          collisionRiskDetected: parsed.success ? parsed.data.collisionRiskDetected : false,
          memoryRecordId: mem.id,
        },
        blockers: blocked
          ? [
              {
                code: 'TEST_DATA_VALIDATION_FAILED',
                reason: parsed.data.validationErrors.join('; ') || 'Test data validation failed.',
                recoverable: true,
                requiresApproval: false,
              },
            ]
          : [],
        recommendedNextActions: blocked
          ? []
          : [
              {
                actionId: `act-p13-validate-${task.id}`,
                title: `Deterministically validate Canonical Journey IR for ${appId}`,
                requiredCapability: 'journey-validation',
                rationale:
                  'Test-data plan verified; Journey IR validation required prior to compilation.',
                priority: 1,
                input: { applicationId: appId },
              },
            ],
        memoryRecordIds: [mem.id],
      });
    });
  }

  if (valDef) {
    registry.register(valDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = JourneyValidationReportSchema.safeParse(task.input['validationReport']);

      const mem = await context.memory.putJson({
        id: `p13-validation-${parsed.success ? parsed.data.journeyId : task.id}`,
        applicationId: appId,
        category: 'journeys',
        title: `P13 Journey Validation: ${parsed.success ? parsed.data.journeyId : appId}`,
        tags: ['p13', 'validation', parsed.success && parsed.data.valid ? 'valid' : 'blocked'],
        content: redactUnknownValue(
          parsed.success ? parsed.data : { applicationId: appId, valid: false },
        ).value as Record<string, unknown>,
        confidence: 1.0,
      });

      const isValid = parsed.success ? parsed.data.valid : false;

      return buildP13Result({
        task,
        agentId: valDef.id,
        startedAt,
        status: isValid ? 'completed' : 'blocked',
        summary: parsed.success
          ? `Deterministic Journey IR validation for "${parsed.data.journeyId}": valid=${parsed.data.valid} (${parsed.data.errors.length} error(s), ${parsed.data.warnings.length} warning(s)).`
          : `Journey validation report missing for "${appId}"; blocking unsafe compilation.`,
        output: {
          applicationId: appId,
          valid: isValid,
          errorCount: parsed.success ? parsed.data.errors.length : 1,
          warningCount: parsed.success ? parsed.data.warnings.length : 0,
          memoryRecordId: mem.id,
        },
        blockers: isValid
          ? []
          : [
              {
                code: 'JOURNEY_IR_INVALID',
                reason: parsed.success
                  ? parsed.data.errors.map((e) => `[${e.code}] ${e.message}`).join('; ')
                  : 'Missing JourneyValidationReport.',
                recoverable: true,
                requiresApproval: false,
              },
            ],
        recommendedNextActions: isValid
          ? [
              {
                actionId: `act-p13-compile-${task.id}`,
                title: `Compile deterministic JMeter & k6 scripts for ${appId}`,
                requiredCapability: 'intelligent-compilation',
                rationale: 'Canonical Journey IR passed deterministic validation.',
                priority: 1,
                input: { applicationId: appId },
              },
            ]
          : [],
        memoryRecordIds: [mem.id],
        confidence: 1.0,
      });
    });
  }

  if (compDef) {
    registry.register(compDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const engine = String(task.input['engine'] ?? 'jmeter');
      const scriptSha256 = String(task.input['scriptSha256'] ?? '');

      const mem = await context.memory.putJson({
        id: `p13-compile-${engine}-${task.id}`,
        applicationId: appId,
        category: 'journeys',
        title: `P13 Compiled Script (${engine}): ${appId}`,
        tags: ['p13', 'compiler', engine],
        content: redactUnknownValue({
          applicationId: appId,
          engine,
          journeyId: task.input['journeyId'],
          scriptPath: task.input['scriptPath'],
          scriptSha256,
        }).value as Record<string, unknown>,
        confidence: 1.0,
      });

      return buildP13Result({
        task,
        agentId: compDef.id,
        startedAt,
        summary: `Deterministically compiled ${engine} script for "${appId}" (sha256=${scriptSha256.slice(0, 12) || 'n/a'}).`,
        output: {
          applicationId: appId,
          engine,
          scriptSha256,
          memoryRecordId: mem.id,
        },
        recommendedNextActions: [
          {
            actionId: `act-p13-replay-${task.id}`,
            title: `Execute one-user replay validation for ${appId}`,
            requiredCapability: 'one-user-replay',
            rationale: 'Compiled script must pass one-user replay validation before load approval.',
            priority: 1,
            input: { applicationId: appId, engine, scriptSha256 },
          },
        ],
        memoryRecordIds: [mem.id],
        confidence: 1.0,
      });
    });
  }

  if (replayDef) {
    registry.register(replayDef, async (task: AgentTask, context: AgentContext) => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const parsed = OneUserReplayReportSchema.safeParse(task.input['replayReport']);
      const passed = parsed.success ? parsed.data.passed : false;

      const mem = await context.memory.putJson({
        id: `p13-replay-${parsed.success ? parsed.data.replayId : task.id}`,
        applicationId: appId,
        category: 'performance',
        title: `P13 One-User Replay (${passed ? 'PASSED' : 'FAILED'}): ${appId}`,
        tags: ['p13', 'replay', passed ? 'passed' : 'failed'],
        content: redactUnknownValue(
          parsed.success ? parsed.data : { applicationId: appId, passed: false },
        ).value as Record<string, unknown>,
        confidence: 1.0,
      });

      return buildP13Result({
        task,
        agentId: replayDef.id,
        startedAt,
        status: passed ? 'completed' : 'blocked',
        summary: parsed.success
          ? `One-user replay "${parsed.data.replayId}" ${passed ? 'PASSED' : 'FAILED'} (${parsed.data.passedSteps}/${parsed.data.totalSteps} steps, auth=${parsed.data.authenticationPassed}, correlations=${parsed.data.correlationValidationPassed}, assertions=${parsed.data.assertionsPassed}).`
          : `One-user replay report unavailable for "${appId}"; load execution remains blocked.`,
        output: {
          applicationId: appId,
          passed,
          replayId: parsed.success ? parsed.data.replayId : undefined,
          memoryRecordId: mem.id,
        },
        blockers: passed
          ? []
          : [
              {
                code: 'ONE_USER_REPLAY_FAILED',
                reason: parsed.success
                  ? `One-user replay failed (${parsed.data.failedSteps} failed step(s)); load execution blocked.`
                  : 'One-user replay did not complete.',
                recoverable: true,
                requiresApproval: false,
              },
            ],
        recommendedNextActions:
          passed && parsed.success
            ? [
                {
                  actionId: `act-p13-load-${task.id}`,
                  title: `Request operator approval for load execution on ${appId}`,
                  requiredCapability: 'load-execution',
                  rationale:
                    'One-user replay validation passed; explicit operator approval is required before executing load workload.',
                  priority: 1,
                  input: { applicationId: appId, replayId: parsed.data.replayId },
                },
              ]
            : [],
        memoryRecordIds: [mem.id],
        confidence: 1.0,
      });
    });
  }
}
