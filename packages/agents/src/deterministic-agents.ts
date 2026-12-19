import type { AgentContext, AgentDefinition, AgentResult, AgentTask } from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

/**
 * Deterministic test/bootstrap specialist agents for Sprint 0 & P1 validation.
 *
 * IMPORTANT: These agents execute deterministic logic against managed memory/context.
 * They are NOT LLM-driven autonomous reasoning agents.
 */
export const APP_SURFACE_INSPECTOR_DEFINITION: AgentDefinition = {
  id: 'app-surface-inspector',
  name: 'Application Surface Inspector (Deterministic Test Agent)',
  version: '0.1.0',
  description:
    'Deterministic Sprint 0 scaffold agent that inspects application context and records surface metadata.',
  capabilities: [
    {
      id: 'app-surface-discovery',
      name: 'Application Surface Discovery',
      category: 'discovery',
      description:
        'Inspects configured application metadata and records read-only surface observations.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 7,
    },
  ],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 2,
  defaultTimeoutMs: 15000,
  tags: ['discovery', 'readonly', 'deterministic-test'],
  specializationTags: ['http-surface', 'openapi'],
  deterministicTestAgent: true,
};

export const WORKFLOW_CORRELATION_MAPPER_DEFINITION: AgentDefinition = {
  id: 'workflow-correlation-mapper',
  name: 'Workflow & API Correlation Mapper (Deterministic Test Agent)',
  version: '0.1.0',
  description:
    'Deterministic Sprint 0 scaffold agent that correlates discovered endpoints and state tokens in local memory.',
  capabilities: [
    {
      id: 'api-correlation-analysis',
      name: 'API & State Correlation Analysis',
      category: 'correlation',
      description: 'Maps request-to-request correlation candidates from discovery memory.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 8,
    },
  ],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 2,
  defaultTimeoutMs: 15000,
  tags: ['correlation', 'readonly', 'deterministic-test'],
  specializationTags: ['api-state', 'tokens'],
  deterministicTestAgent: true,
};

export const JOURNEY_BLUEPRINT_SYNTHESIZER_DEFINITION: AgentDefinition = {
  id: 'journey-blueprint-synthesizer',
  name: 'Performance Journey Blueprint Synthesizer (Deterministic Test Agent)',
  version: '0.1.0',
  description:
    'Deterministic Sprint 0 scaffold agent that synthesizes a Markdown journey blueprint from application and correlation memory.',
  capabilities: [
    {
      id: 'performance-journey-modeling',
      name: 'Performance Journey Modeling',
      category: 'journey_modeling',
      description: 'Constructs a Git-friendly Markdown performance journey hypothesis.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 8,
    },
  ],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 1,
  defaultTimeoutMs: 20000,
  tags: ['journey', 'modeling', 'deterministic-test'],
  specializationTags: ['journey-blueprint'],
  deterministicTestAgent: true,
};

export const WORKFLOW_EXPLORER_TEST_DEFINITION: AgentDefinition = {
  id: 'workflow-explorer-test-agent',
  name: 'Workflow Explorer Specialist (Deterministic Test Agent)',
  version: '0.1.0',
  description:
    'Deterministic P1 test specialist that resolves missing workflow state identifiers and parameters.',
  capabilities: [
    {
      id: 'workflow-exploration',
      name: 'Business Workflow Exploration',
      category: 'workflow_exploration',
      description: 'Explores application workflows to uncover required runtime identifiers.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 9,
    },
  ],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 2,
  defaultTimeoutMs: 15000,
  tags: ['exploration', 'workflow', 'deterministic-test'],
  specializationTags: ['browser-workflow', 'parameter-discovery'],
  deterministicTestAgent: true,
};

export const EVIDENCE_VERIFIER_TEST_DEFINITION: AgentDefinition = {
  id: 'evidence-verifier-test-agent',
  name: 'Endpoint & Finding Verifier (Deterministic Test Agent)',
  version: '0.1.0',
  description:
    'Deterministic P1 test specialist that performs authoritative verification when agent findings conflict.',
  capabilities: [
    {
      id: 'finding-verification',
      name: 'Contradiction & Evidence Verification',
      category: 'diagnostics',
      description: 'Verifies disputed technical claims using targeted read-only inspection.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 9,
    },
  ],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 2,
  defaultTimeoutMs: 15000,
  tags: ['verification', 'diagnostics', 'deterministic-test'],
  specializationTags: ['conflict-verification'],
  deterministicTestAgent: true,
};

async function runSurfaceInspector(task: AgentTask, context: AgentContext): Promise<AgentResult> {
  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  await context.checkpoints.save(
    'inspect-existing-memory',
    { resumedFrom: context.resumeCheckpoint?.id ?? null },
    35,
  );

  const existingRecords = await context.memory.search({
    category: 'applications',
  });

  const recordId = `surface-${task.id}`;
  const stored = await context.memory.putJson({
    id: recordId,
    category: 'applications',
    title: `Surface observation for ${context.applicationId ?? '_global'}`,
    tags: ['discovery', 'surface'],
    content: {
      objective: task.description,
      targetUrl: task.targetUrl ?? null,
      priorApplicationRecordCount: existingRecords.length,
      deterministicAdapter: true,
    },
    confidence: 0.85,
  });

  await context.checkpoints.save('persisted-surface-memory', { memoryRecordId: stored.id }, 100);

  const completedAt = new Date().toISOString();
  return {
    taskId: task.id,
    agentId: APP_SURFACE_INSPECTOR_DEFINITION.id,
    status: 'completed',
    findings: [
      {
        id: 'finding-surface-recorded',
        category: 'discovery',
        summary: `Recorded deterministic surface baseline "${stored.id}"`,
        severity: 'info',
        details: { memoryRecordId: stored.id },
      },
    ],
    evidence: [
      {
        id: `ev-${task.id}`,
        type: 'memory_record',
        source: APP_SURFACE_INSPECTOR_DEFINITION.id,
        summary: `Persisted application surface record ${stored.id}`,
        capturedAt: completedAt,
        sha256: stored.checksum,
      },
    ],
    confidence: 0.85,
    blockers: [],
    recommendedNextActions: [],
    output: { memoryRecordId: stored.id },
    timestamps: {
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    },
  };
}

async function runCorrelationMapper(task: AgentTask, context: AgentContext): Promise<AgentResult> {
  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  const surfaceRecords = await context.memory.search({
    category: 'applications',
    tags: ['surface'],
  });

  const recordId = `corr-${task.id}`;
  const stored = await context.memory.putJson({
    id: recordId,
    category: 'correlations',
    title: `Correlation candidates for ${context.applicationId ?? '_global'}`,
    tags: ['correlation', 'api'],
    content: {
      evaluatedSurfaceCount: surfaceRecords.length,
      correlationCandidates: ['session_token', 'cart_id', 'csrf_header'],
      sharedContextVersion: context.sharedContext?.contextVersion ?? null,
      deterministicAdapter: true,
    },
    confidence: 0.8,
  });

  await context.checkpoints.save('persisted-correlation-map', { memoryRecordId: stored.id }, 100);

  const completedAt = new Date().toISOString();
  return {
    taskId: task.id,
    agentId: WORKFLOW_CORRELATION_MAPPER_DEFINITION.id,
    status: 'completed',
    findings: [
      {
        id: 'finding-correlation-candidates',
        category: 'correlation',
        summary: `Identified correlation blueprint "${stored.id}" from ${surfaceRecords.length} surface record(s)`,
        severity: 'info',
        details: { surfaceRecordsEvaluated: surfaceRecords.length },
      },
    ],
    evidence: [
      {
        id: `ev-${task.id}`,
        type: 'memory_record',
        source: WORKFLOW_CORRELATION_MAPPER_DEFINITION.id,
        summary: `Persisted correlation record ${stored.id}`,
        capturedAt: completedAt,
        sha256: stored.checksum,
      },
    ],
    confidence: 0.8,
    blockers: [],
    recommendedNextActions: [],
    output: { memoryRecordId: stored.id },
    timestamps: {
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    },
  };
}

async function runJourneySynthesizer(task: AgentTask, context: AgentContext): Promise<AgentResult> {
  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  const correlations = await context.memory.search({ category: 'correlations' });
  const markdownBody = [
    `# Performance Journey Hypothesis: ${task.title}`,
    '',
    `- **Application**: \`${context.applicationId ?? '_global'}\``,
    `- **Correlation Inputs**: ${correlations.length}`,
    `- **Mode**: Deterministic Test Blueprint`,
    '',
    '## Steps',
    '1. Browse landing/catalog endpoint (read-only).',
    '2. Inspect correlation tokens (`session_token`, `cart_id`).',
    '3. Defer script generation and load execution to future sprints.',
  ].join('\n');

  const stored = await context.memory.putMarkdown({
    id: `journey-${task.id}`,
    category: 'journeys',
    title: `Journey Blueprint: ${task.title}`,
    tags: ['journey', 'blueprint'],
    markdownBody,
    content: { correlationRecordCount: correlations.length },
    confidence: 0.82,
  });

  await context.checkpoints.save('persisted-journey-blueprint', { memoryRecordId: stored.id }, 100);

  const completedAt = new Date().toISOString();
  return {
    taskId: task.id,
    agentId: JOURNEY_BLUEPRINT_SYNTHESIZER_DEFINITION.id,
    status: 'completed',
    findings: [
      {
        id: 'finding-journey-blueprint',
        category: 'journey_modeling',
        summary: `Created Markdown journey blueprint "${stored.id}"`,
        severity: 'info',
        details: { memoryRecordId: stored.id },
      },
    ],
    evidence: [
      {
        id: `ev-${task.id}`,
        type: 'memory_record',
        source: JOURNEY_BLUEPRINT_SYNTHESIZER_DEFINITION.id,
        summary: `Persisted Markdown journey document ${stored.id}`,
        capturedAt: completedAt,
        sha256: stored.checksum,
      },
    ],
    confidence: 0.82,
    blockers: [],
    recommendedNextActions: [],
    output: { memoryRecordId: stored.id },
    timestamps: {
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    },
  };
}

async function runWorkflowExplorer(task: AgentTask): Promise<AgentResult> {
  const now = new Date().toISOString();
  const requestedKeys = Array.isArray(task.input['missingKeys'])
    ? (task.input['missingKeys'] as string[])
    : [];
  const discoveredFacts: Record<string, unknown> = {};
  for (const key of requestedKeys) {
    discoveredFacts[key] = `resolved-${key}-value`;
  }
  return {
    taskId: task.id,
    agentId: WORKFLOW_EXPLORER_TEST_DEFINITION.id,
    status: 'completed',
    findings: [
      {
        id: `finding-explored-${task.id}`,
        category: 'workflow_exploration',
        summary: `Discovered workflow context keys: ${requestedKeys.join(', ') || 'general'}`,
        severity: 'info',
        details: discoveredFacts,
      },
    ],
    evidence: [
      {
        id: `ev-explore-${task.id}`,
        type: 'http_observation',
        source: WORKFLOW_EXPLORER_TEST_DEFINITION.id,
        summary: 'Captured workflow response parameters during deterministic exploration',
        capturedAt: now,
      },
    ],
    confidence: 0.92,
    blockers: [],
    recommendedNextActions: [],
    output: { discoveredFacts },
    timestamps: { startedAt: now, completedAt: now, durationMs: 1 },
  };
}

async function runEvidenceVerifier(task: AgentTask): Promise<AgentResult> {
  const now = new Date().toISOString();
  const subject = typeof task.input['subject'] === 'string' ? task.input['subject'] : 'unknown';
  const attribute =
    typeof task.input['attribute'] === 'string' ? task.input['attribute'] : 'unknown';
  const verifiedValue =
    task.input['expectedVerifiedValue'] !== undefined ? task.input['expectedVerifiedValue'] : true;
  const evidenceId = `ev-verify-${task.id}`;

  return {
    taskId: task.id,
    agentId: EVIDENCE_VERIFIER_TEST_DEFINITION.id,
    status: 'completed',
    findings: [
      {
        id: `finding-verified-${task.id}`,
        category: 'diagnostics',
        summary: `Authoritative verification for ${subject} (${attribute})`,
        severity: 'info',
        subject,
        attribute,
        value: verifiedValue,
        evidenceIds: [evidenceId],
        details: { verified: true },
      },
    ],
    evidence: [
      {
        id: evidenceId,
        type: 'http_observation',
        source: EVIDENCE_VERIFIER_TEST_DEFINITION.id,
        summary: `Direct verification probe for ${subject} -> ${attribute}=${String(verifiedValue)}`,
        capturedAt: now,
      },
    ],
    confidence: 0.98,
    blockers: [],
    recommendedNextActions: [],
    output: { verifiedSubject: subject, verifiedAttribute: attribute, verifiedValue },
    timestamps: { startedAt: now, completedAt: now, durationMs: 1 },
  };
}

/**
 * Registers the three baseline Sprint 0 deterministic test agents.
 */
export function registerDeterministicBootstrapAgents(registry: AgentRegistry): void {
  registry.register(APP_SURFACE_INSPECTOR_DEFINITION, runSurfaceInspector, { replace: true });
  registry.register(WORKFLOW_CORRELATION_MAPPER_DEFINITION, runCorrelationMapper, {
    replace: true,
  });
  registry.register(JOURNEY_BLUEPRINT_SYNTHESIZER_DEFINITION, runJourneySynthesizer, {
    replace: true,
  });
}

/**
 * Registers additional P1 deterministic collaboration and conflict-verification test agents.
 */
export function registerP1CollaborationAgents(registry: AgentRegistry): void {
  registry.register(WORKFLOW_EXPLORER_TEST_DEFINITION, runWorkflowExplorer, { replace: true });
  registry.register(EVIDENCE_VERIFIER_TEST_DEFINITION, runEvidenceVerifier, { replace: true });
}
