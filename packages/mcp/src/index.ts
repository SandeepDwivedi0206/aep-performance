import { createInterface } from 'node:readline';
import { redactSensitiveText, redactUnknownValue } from '@ape/policy';
import { createApeRuntime, type ApeRuntime, type P13PipelineRequest } from '@ape/runtime';
import {
  AssetEnvironmentTargetSchema,
  PerformanceAssetStatusSchema,
  PolicyViolationError,
  SafeIdentifierSchema,
  SemverStringSchema,
  type RuntimeEvent,
} from '@ape/shared';
import { z } from 'zod';
import {
  APE_MCP_PROMPTS,
  getMcpPrompt,
  listMcpPrompts,
  type McpGetPromptResult,
  type McpPromptArgumentDescriptor,
  type McpPromptDescriptor,
  type McpPromptMessage,
} from './prompts.js';
import {
  APE_MCP_RESOURCES,
  APE_MCP_RESOURCE_TEMPLATES,
  listMcpResources,
  listMcpResourceTemplates,
  readMcpResource,
  type McpResourceContent,
  type McpResourceDescriptor,
  type McpResourceTemplateDescriptor,
} from './resources.js';

export {
  APE_MCP_PROMPTS,
  APE_MCP_RESOURCES,
  APE_MCP_RESOURCE_TEMPLATES,
  getMcpPrompt,
  listMcpPrompts,
  listMcpResources,
  listMcpResourceTemplates,
  readMcpResource,
  type McpGetPromptResult,
  type McpPromptArgumentDescriptor,
  type McpPromptDescriptor,
  type McpPromptMessage,
  type McpResourceContent,
  type McpResourceDescriptor,
  type McpResourceTemplateDescriptor,
};

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export type McpNotificationEmitter = (notification: JsonRpcNotification) => void;

export interface ApeMcpServerOptions {
  readonly sessionId?: string;
  readonly knownSecrets?: readonly string[];
  readonly onNotification?: McpNotificationEmitter;
}

export interface McpToolCallOptions {
  readonly signal?: AbortSignal;
}

export interface McpToolCallResult {
  readonly content: Array<{ type: 'text'; text: string }>;
  readonly isError?: boolean;
  readonly data?: unknown;
}

// ============================================================================
// Strict Zod Input Validation Schemas (No traversal, no NUL bytes, no arbitrary exec)
// ============================================================================

const StrictSafeIdSchema = SafeIdentifierSchema.refine(
  (v) => !v.includes('/') && !v.includes('\\') && !v.includes('\0') && !v.includes('..'),
  'Identifier must not contain path separators, NUL bytes, or ".."',
);

const StrictSemverSchema = SemverStringSchema.refine(
  (v) => !v.includes('/') && !v.includes('\\') && !v.includes('\0') && !v.includes('..'),
  'Version must be a valid semver string without traversal characters',
);

const SafeFilePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.includes('\0'), 'File path must not contain NUL bytes')
  .refine(
    (v) => !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v),
    'File path must not contain parent directory traversal ("..")',
  );

const SafeActorSchema = z
  .string()
  .trim()
  .min(1, 'Actor identity must be a non-empty string')
  .max(128)
  .refine((v) => !/[\0\r\n]/.test(v), 'Actor identity must not contain control characters');

const SafeTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => !v.includes('\0'), 'Text must not contain NUL bytes');

const SafeHttpUrlSchema = z
  .string()
  .url()
  .refine(
    (u) => u.startsWith('http://') || u.startsWith('https://'),
    'Only http:// and https:// URLs are permitted',
  );

const RecordingEngineSchema = z.enum(['ego-lite', 'playwright', 'controlled-http-recorder']);
const AssetEngineSchema = z.enum(['jmeter', 'k6']);

// Tool-specific schemas
const RecordToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  workflowName: SafeTextSchema,
  startUrl: SafeHttpUrlSchema,
  engine: RecordingEngineSchema.optional(),
  allowStateChanges: z.boolean().optional(),
  approvedBy: SafeActorSchema.optional(),
  sessionId: StrictSafeIdSchema.optional(),
});

const StopRecordingToolInputSchema = z.object({
  recordingId: StrictSafeIdSchema.optional(),
  sessionId: StrictSafeIdSchema.optional(),
  applicationId: StrictSafeIdSchema.optional(),
  reason: SafeTextSchema.optional(),
});

const ExploreToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema.optional(),
  url: SafeHttpUrlSchema.optional(),
});

const JourneyToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  recordingId: StrictSafeIdSchema,
  journeyName: SafeTextSchema.optional(),
});

const ValidateJourneyToolInputSchema = z
  .object({
    applicationId: StrictSafeIdSchema,
    journeyId: StrictSafeIdSchema.optional(),
    recordingId: StrictSafeIdSchema.optional(),
    journeyName: SafeTextSchema.optional(),
  })
  .refine(
    (val) => Boolean(val.journeyId || val.recordingId),
    'Either journeyId or recordingId must be provided',
  );

const CorrelateToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  approvedRuleIds: z.array(StrictSafeIdSchema).optional(),
  approvedBy: SafeActorSchema.optional(),
});

const DataToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  virtualUsers: z.number().int().min(1).max(10000).optional(),
});

const CompileToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  engine: AssetEngineSchema.optional(),
  virtualUsers: z.number().int().min(1).max(10000).optional(),
  loops: z.number().int().min(1).max(10000).optional(),
});

const CompileEngineSpecificInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  virtualUsers: z.number().int().min(1).max(10000).optional(),
  loops: z.number().int().min(1).max(10000).optional(),
});

const ReplayToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  scriptPath: SafeFilePathSchema,
});

const LoadToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  journeyId: StrictSafeIdSchema,
  scriptPath: SafeFilePathSchema,
  replayReportPath: SafeFilePathSchema,
  virtualUsers: z.number().int().min(1).max(10000).optional(),
  loops: z.number().int().min(1).max(10000).optional(),
  approvedBy: SafeActorSchema,
});

const AnalyzeToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema.optional(),
  runId: StrictSafeIdSchema.optional(),
});

const ReportToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema,
  recordingId: StrictSafeIdSchema.optional(),
  journeyId: StrictSafeIdSchema.optional(),
});

const ObjectiveToolInputSchema = z.object({
  objective: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((v) => !v.includes('\0'), 'Objective must not contain NUL bytes'),
  applicationId: StrictSafeIdSchema,
  workflowName: SafeTextSchema,
  startUrl: SafeHttpUrlSchema,
  engine: RecordingEngineSchema.optional(),
});

const ListAssetsToolInputSchema = z.object({
  applicationId: StrictSafeIdSchema.optional(),
  status: PerformanceAssetStatusSchema.optional(),
  engine: AssetEngineSchema.optional(),
  tag: StrictSafeIdSchema.optional(),
});

const GetAssetToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  version: StrictSemverSchema.optional(),
});

const ListAssetVersionsToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
});

const CompareAssetVersionsToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  fromVersion: StrictSemverSchema,
  toVersion: StrictSemverSchema,
});

const ImportAssetToolInputSchema = z.object({
  filePath: SafeFilePathSchema,
  assetId: StrictSafeIdSchema,
  applicationId: StrictSafeIdSchema,
  name: SafeTextSchema,
  description: SafeTextSchema.optional(),
  version: StrictSemverSchema.default('1.0.0'),
  engine: AssetEngineSchema.optional(),
  tags: z.array(StrictSafeIdSchema).optional(),
  createdBy: SafeActorSchema.optional(),
  defaultEnvironment: StrictSafeIdSchema.optional(),
  environments: z
    .record(StrictSafeIdSchema, AssetEnvironmentTargetSchema)
    .refine(
      (envs) => Object.keys(envs).length > 0,
      'At least one target environment must be specified',
    ),
  extraAllowedDomains: z.array(z.string().min(1).max(255)).optional(),
  registerBlockedOnFailure: z.boolean().optional(),
});

const ApproveAssetImportToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  version: StrictSemverSchema,
  approvedBy: SafeActorSchema,
  reason: SafeTextSchema.optional(),
  activate: z.boolean().optional(),
  extraAllowedDomains: z.array(z.string().min(1).max(255)).optional(),
});

const RegisterAssetToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  applicationId: StrictSafeIdSchema,
  name: SafeTextSchema,
  description: SafeTextSchema,
  version: StrictSemverSchema.default('1.0.0'),
  status: PerformanceAssetStatusSchema.optional(),
  source: z.enum(['record_and_play', 'compiled']).default('compiled'),
  tags: z.array(StrictSafeIdSchema).optional(),
  createdBy: SafeActorSchema.optional(),
  recordingId: StrictSafeIdSchema.optional(),
  journeyId: StrictSafeIdSchema.optional(),
  correlationPlanId: StrictSafeIdSchema.optional(),
  testDataPlanId: StrictSafeIdSchema.optional(),
  scripts: z
    .array(
      z.object({
        engine: AssetEngineSchema,
        fileName: SafeFilePathSchema.optional(),
        content: z
          .string()
          .min(1)
          .refine((c) => !c.includes('\0'), 'Script content must not contain NUL bytes'),
      }),
    )
    .min(1),
  defaultEnvironment: StrictSafeIdSchema.optional(),
  environments: z
    .record(StrictSafeIdSchema, AssetEnvironmentTargetSchema)
    .refine(
      (envs) => Object.keys(envs).length > 0,
      'At least one target environment must be specified',
    ),
  extraAllowedDomains: z.array(z.string().min(1).max(255)).optional(),
});

const RollbackAssetVersionToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  targetVersion: StrictSemverSchema,
});

const ExecuteAssetToolInputSchema = z.object({
  assetId: StrictSafeIdSchema,
  version: StrictSemverSchema.optional(),
  engine: AssetEngineSchema.optional(),
  profile: StrictSafeIdSchema.optional(),
  environment: StrictSafeIdSchema.optional(),
  approve: z.boolean().optional(),
  approvedBy: SafeActorSchema.optional(),
  approvalReason: SafeTextSchema.optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
});

const ListAssetRunsToolInputSchema = z.object({
  assetId: StrictSafeIdSchema.optional(),
});

const AssetRunIdToolInputSchema = z.object({
  runId: StrictSafeIdSchema,
});

const CancelAssetRunToolInputSchema = z.object({
  runId: StrictSafeIdSchema,
  cancelledBy: SafeActorSchema.optional(),
  reason: SafeTextSchema.optional(),
});

const ResumeAssetRunToolInputSchema = z.object({
  runId: StrictSafeIdSchema,
  approved: z.literal(true, {
    errorMap: () => ({ message: 'approved must be explicitly set to true to resume an asset run' }),
  }),
  approvedBy: SafeActorSchema,
  approvalReason: SafeTextSchema.optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
});

// ============================================================================
// Complete MCP Tool Registry (36 tools: 19 existing + 17 P14 Section 9 & lifecycle)
// ============================================================================

export const APE_MCP_TOOLS: readonly McpToolDescriptor[] = [
  // ---- 1. Asset Management (10 tools) ----
  {
    name: 'ape_list_assets',
    description:
      'List reusable versioned performance test assets from the local APE asset registry.',
    inputSchema: {
      type: 'object',
      properties: {
        applicationId: { type: 'string' },
        status: {
          type: 'string',
          enum: [
            'DRAFT',
            'IMPORTED',
            'VALIDATING',
            'VALIDATED',
            'ACTIVE',
            'DEPRECATED',
            'BLOCKED',
            'draft',
            'validated',
            'released',
            'deprecated',
          ],
        },
        engine: { type: 'string', enum: ['jmeter', 'k6'] },
        tag: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_get_asset',
    description:
      'Retrieve manifest, profiles, and registry metadata for a reusable performance test asset.',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
        version: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_get_asset_manifest',
    description:
      'Retrieve the validated manifest.json for a reusable performance test asset (active or specified semver version).',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
        version: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_validate_asset',
    description:
      'Verify manifest checksum, script/dependency SHA-256 integrity, secret hygiene, script inspection, and replay freshness for an asset.',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
        version: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_list_asset_versions',
    description: 'List all immutable semver versions stored for a reusable performance test asset.',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_compare_asset_versions',
    description:
      'Compare two immutable semantic versions of a performance test asset (manifest, scripts, profiles, dependencies, status).',
    inputSchema: {
      type: 'object',
      required: ['assetId', 'fromVersion', 'toVersion'],
      properties: {
        assetId: { type: 'string' },
        fromVersion: { type: 'string' },
        toVersion: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_import_asset',
    description:
      'Inspect and import an external JMeter JMX or k6 JS script as a versioned asset in IMPORTED status (NEVER auto-executes; requires explicit approval via ape_approve_asset_import).',
    inputSchema: {
      type: 'object',
      required: ['filePath', 'assetId', 'applicationId', 'name', 'environments'],
      properties: {
        filePath: { type: 'string' },
        assetId: { type: 'string' },
        applicationId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        version: { type: 'string' },
        engine: { type: 'string', enum: ['jmeter', 'k6'] },
        tags: { type: 'array', items: { type: 'string' } },
        createdBy: { type: 'string' },
        defaultEnvironment: { type: 'string' },
        environments: { type: 'object' },
        extraAllowedDomains: { type: 'array', items: { type: 'string' } },
        registerBlockedOnFailure: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ape_approve_asset_import',
    description:
      'Explicitly approve an IMPORTED performance test asset after security inspection (requires non-empty approvedBy actor).',
    inputSchema: {
      type: 'object',
      required: ['assetId', 'version', 'approvedBy'],
      properties: {
        assetId: { type: 'string' },
        version: { type: 'string' },
        approvedBy: { type: 'string' },
        reason: { type: 'string' },
        activate: { type: 'boolean' },
        extraAllowedDomains: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'ape_register_asset',
    description:
      'Register an APE-generated reusable performance test asset with immutable semver storage and SHA-256 manifest integrity.',
    inputSchema: {
      type: 'object',
      required: ['assetId', 'applicationId', 'name', 'description', 'scripts', 'environments'],
      properties: {
        assetId: { type: 'string' },
        applicationId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        version: { type: 'string' },
        status: { type: 'string' },
        source: { type: 'string', enum: ['record_and_play', 'compiled'] },
        tags: { type: 'array', items: { type: 'string' } },
        createdBy: { type: 'string' },
        recordingId: { type: 'string' },
        journeyId: { type: 'string' },
        correlationPlanId: { type: 'string' },
        testDataPlanId: { type: 'string' },
        scripts: { type: 'array' },
        defaultEnvironment: { type: 'string' },
        environments: { type: 'object' },
        extraAllowedDomains: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'ape_rollback_asset_version',
    description:
      'Roll back the active pointer of a reusable performance test asset to a previously validated immutable semver version.',
    inputSchema: {
      type: 'object',
      required: ['assetId', 'targetVersion'],
      properties: {
        assetId: { type: 'string' },
        targetVersion: { type: 'string' },
      },
    },
  },

  // ---- 2. Asset Execution (6 tools) ----
  {
    name: 'ape_execute_asset',
    description:
      'Execute a validated reusable performance test asset (JMX or k6) directly with runtime workload profiles and approval gating — zero browser, ego(lite), or AI dependency.',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
        version: { type: 'string' },
        engine: { type: 'string', enum: ['jmeter', 'k6'] },
        profile: { type: 'string' },
        environment: { type: 'string' },
        approve: { type: 'boolean' },
        approvedBy: { type: 'string' },
        approvalReason: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_get_asset_run',
    description:
      'Retrieve the immutable execution record (execution.json) for a specific asset run ID.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_list_asset_runs',
    description:
      'List immutable execution runs for a reusable performance test asset (or all assets).',
    inputSchema: {
      type: 'object',
      properties: {
        assetId: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_cancel_asset_run',
    description: 'Cancel an active or awaiting_approval asset execution run cleanly.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        cancelledBy: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_resume_asset_run',
    description:
      'Resume an awaiting_approval asset execution run after explicit operator approval (requires approved: true and non-empty approvedBy).',
    inputSchema: {
      type: 'object',
      required: ['runId', 'approved', 'approvedBy'],
      properties: {
        runId: { type: 'string' },
        approved: { type: 'boolean' },
        approvedBy: { type: 'string' },
        approvalReason: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_get_asset_report',
    description:
      'Retrieve the consolidated JSON and Markdown performance report for a specific asset run ID.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
      },
    },
  },

  // ---- 3. P13 Operations — Section 9 Canonical Names (9 tools) ----
  {
    name: 'ape_start_recording',
    description:
      'Start an authorized browser & HTTP workflow recording via @ape/runtime (/ape-record).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'workflowName', 'startUrl'],
      properties: {
        applicationId: { type: 'string' },
        workflowName: { type: 'string' },
        startUrl: { type: 'string' },
        engine: { type: 'string', enum: ['ego-lite', 'playwright', 'controlled-http-recorder'] },
        allowStateChanges: { type: 'boolean' },
        approvedBy: { type: 'string' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_stop_recording',
    description: 'Stop and finalize an active recording session cleanly via @ape/runtime.',
    inputSchema: {
      type: 'object',
      properties: {
        recordingId: { type: 'string' },
        sessionId: { type: 'string' },
        applicationId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_build_journey',
    description:
      'Reconstruct Canonical Journey IR v2.0.0 from a captured recording via @ape/runtime (/ape-journey build).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'recordingId'],
      properties: {
        applicationId: { type: 'string' },
        recordingId: { type: 'string' },
        journeyName: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_validate_journey',
    description:
      'Validate Canonical Journey IR deterministically via @ape/runtime (/ape-journey validate).',
    inputSchema: {
      type: 'object',
      required: ['applicationId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        recordingId: { type: 'string' },
        journeyName: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_analyze_correlations',
    description:
      'Discover dynamic tokens/values and build an 8-field CorrelationPlan with approval gating via @ape/runtime (/ape-correlate).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        approvedRuleIds: { type: 'array', items: { type: 'string' } },
        approvedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_compile_jmeter',
    description:
      'Compile validated Canonical Journey IR into deterministic Apache JMeter JMX via @ape/runtime (/ape-compile --engine jmeter).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        virtualUsers: { type: 'number' },
        loops: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_compile_k6',
    description:
      'Compile validated Canonical Journey IR into deterministic k6 JavaScript via @ape/runtime (/ape-compile --engine k6).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        virtualUsers: { type: 'number' },
        loops: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_replay_journey',
    description:
      'Execute deterministic one-user replay validation for a compiled journey script via @ape/runtime (/ape-replay).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId', 'scriptPath'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        scriptPath: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_execute_load_test',
    description:
      'Execute an explicitly approved, replay-validated load test via @ape/runtime (/ape-load; enforces approval gate).',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId', 'scriptPath', 'replayReportPath', 'approvedBy'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        scriptPath: { type: 'string' },
        replayReportPath: { type: 'string' },
        virtualUsers: { type: 'number' },
        loops: { type: 'number' },
        approvedBy: { type: 'string' },
      },
    },
  },

  // ---- 4. Backward-Compatible Existing P13 / General Tools (11 tools) ----
  {
    name: 'ape_record',
    description:
      'Record an authorized browser & HTTP workflow via ego(lite)/Playwright using @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'workflowName', 'startUrl'],
      properties: {
        applicationId: { type: 'string' },
        workflowName: { type: 'string' },
        startUrl: { type: 'string' },
        engine: { type: 'string', enum: ['ego-lite', 'playwright', 'controlled-http-recorder'] },
        allowStateChanges: { type: 'boolean' },
        approvedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_explore',
    description: 'Run policy-guarded read-only exploration through @ape/runtime (/ape-explore).',
    inputSchema: {
      type: 'object',
      properties: { applicationId: { type: 'string' }, url: { type: 'string' } },
    },
  },
  {
    name: 'ape_journey',
    description:
      'Reconstruct and deterministically validate Canonical Journey IR v2.0.0 from a recording via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'recordingId'],
      properties: {
        applicationId: { type: 'string' },
        recordingId: { type: 'string' },
        journeyName: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_correlate',
    description:
      'Discover dynamic values and build an 8-field CorrelationPlan with approval gating via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        approvedRuleIds: { type: 'array', items: { type: 'string' } },
        approvedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_data',
    description:
      'Generate collision-safe per-VU CSV datasets and secret-free TestDataPlan via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        virtualUsers: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_compile',
    description:
      'Compile validated Canonical Journey IR into deterministic Apache JMeter JMX or k6 JS via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        engine: { type: 'string', enum: ['jmeter', 'k6'] },
        virtualUsers: { type: 'number' },
        loops: { type: 'number' },
      },
    },
  },
  {
    name: 'ape_replay',
    description: 'Execute deterministic one-user Apache JMeter replay validation via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId', 'scriptPath'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        scriptPath: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_load',
    description:
      'Execute an explicitly approved, replay-validated JMeter load workload via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId', 'journeyId', 'scriptPath', 'replayReportPath', 'approvedBy'],
      properties: {
        applicationId: { type: 'string' },
        journeyId: { type: 'string' },
        scriptPath: { type: 'string' },
        replayReportPath: { type: 'string' },
        virtualUsers: { type: 'number' },
        loops: { type: 'number' },
        approvedBy: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_analyze',
    description: 'Run performance analysis through canonical @ape/runtime (/ape-analyze).',
    inputSchema: {
      type: 'object',
      properties: { applicationId: { type: 'string' }, runId: { type: 'string' } },
    },
  },
  {
    name: 'ape_report',
    description:
      'Generate a consolidated P13 performance report with SHA-256 checksums and provenance via @ape/runtime.',
    inputSchema: {
      type: 'object',
      required: ['applicationId'],
      properties: {
        applicationId: { type: 'string' },
        recordingId: { type: 'string' },
        journeyId: { type: 'string' },
      },
    },
  },
  {
    name: 'ape_objective',
    description:
      'Execute a natural-language P13 Intelligent Record & Play objective through Master Orchestrator, pausing at the load-test approval boundary.',
    inputSchema: {
      type: 'object',
      required: ['objective', 'applicationId', 'workflowName', 'startUrl'],
      properties: {
        objective: { type: 'string' },
        applicationId: { type: 'string' },
        workflowName: { type: 'string' },
        startUrl: { type: 'string' },
        engine: { type: 'string', enum: ['ego-lite', 'playwright', 'controlled-http-recorder'] },
      },
    },
  },
];

// JSON-RPC parameter schemas
const ToolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  _meta: z
    .object({
      progressToken: z.union([z.string(), z.number()]).optional(),
    })
    .passthrough()
    .optional(),
});

const ResourceReadParamsSchema = z.object({
  uri: z.string().min(1),
});

const PromptGetParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const CancelledNotificationParamsSchema = z.object({
  requestId: z.union([z.string(), z.number()]),
  reason: z.string().optional(),
});

const InitializeParamsSchema = z
  .object({
    protocolVersion: z.string().optional(),
    sessionId: StrictSafeIdSchema.optional(),
    clientInfo: z
      .object({
        name: z.string().optional(),
        version: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

interface InFlightRequestState {
  readonly controller: AbortController;
  readonly progressToken?: string | number;
  progressCount: number;
}

interface RecordingSessionHandle {
  readonly recordingId: string;
  readonly applicationId: string;
  readonly workflowName: string;
  readonly startedAt: string;
  readonly artifactDir: string;
  stoppedAt?: string;
}

function isApeRuntime(value: unknown): value is ApeRuntime {
  return (
    value !== null &&
    typeof value === 'object' &&
    'assetRegistry' in value &&
    'assetExecutor' in value &&
    'eventStream' in value &&
    'p13' in value
  );
}

function mapEventLevel(event: RuntimeEvent): 'info' | 'warning' | 'error' {
  if (event.type.includes('failed') || event.type.includes('error')) {
    return 'error';
  }
  if (
    event.type.includes('approval') ||
    event.type.includes('cancelled') ||
    event.type.includes('blocked')
  ) {
    return 'warning';
  }
  return 'info';
}

/**
 * `@ape/mcp` — Thin MCP JSON-RPC 2.0 adapter routing 100% of calls to `@ape/runtime`.
 * Contains ZERO duplicated business, recording, correlation, compilation, or execution logic.
 * Enforces strict Zod input validation, mandatory secret redaction, runtime event streaming,
 * per-request AbortController cancellation, MCP resources, and MCP prompts.
 */
export class ApeMcpServer {
  private readonly workspaceRoot: string;
  private runtime?: ApeRuntime;
  private sessionId?: string;
  private readonly knownSecrets: string[];
  private onNotification?: McpNotificationEmitter;
  private unsubscribeEventStream?: () => void;
  private readonly inFlightRequests = new Map<string | number, InFlightRequestState>();
  private readonly recordingSessions = new Map<string, RecordingSessionHandle>();

  public constructor(
    workspaceRoot: string,
    runtimeOrOptions?: ApeRuntime | ApeMcpServerOptions,
    options?: ApeMcpServerOptions,
  ) {
    this.workspaceRoot = workspaceRoot;

    let resolvedOptions: ApeMcpServerOptions | undefined = options;
    if (isApeRuntime(runtimeOrOptions)) {
      this.runtime = runtimeOrOptions;
    } else if (runtimeOrOptions) {
      resolvedOptions = runtimeOrOptions;
    }

    this.sessionId = resolvedOptions?.sessionId;
    this.knownSecrets = [...(resolvedOptions?.knownSecrets ?? [])];
    this.onNotification = resolvedOptions?.onNotification;

    if (this.runtime) {
      this.attachEventStream(this.runtime);
    }
  }

  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  public setNotificationEmitter(emitter: McpNotificationEmitter | undefined): void {
    this.onNotification = emitter;
  }

  private scrubText(text: string): string {
    return redactSensitiveText(text, this.knownSecrets).value;
  }

  private scrubValue(value: unknown): unknown {
    return redactUnknownValue(value, this.knownSecrets).value;
  }

  private emitNotification(notification: JsonRpcNotification): void {
    if (!this.onNotification) {
      return;
    }
    try {
      this.onNotification(notification);
    } catch {
      // Isolate notification listener faults
    }
  }

  private attachEventStream(rt: ApeRuntime): void {
    if (this.unsubscribeEventStream) {
      return;
    }
    this.unsubscribeEventStream = rt.eventStream.subscribe((event: RuntimeEvent) => {
      const redactedEvent = this.scrubValue(event);
      this.emitNotification({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: {
          level: mapEventLevel(event),
          logger: '@ape/mcp',
          data: redactedEvent,
        },
      });

      // Emit MCP progress notifications for any active in-flight request with a progressToken
      for (const reqState of this.inFlightRequests.values()) {
        if (reqState.progressToken !== undefined) {
          reqState.progressCount += 1;
          this.emitNotification({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: {
              progressToken: reqState.progressToken,
              progress: reqState.progressCount,
              message: this.scrubText(event.message),
            },
          });
        }
      }
    });
  }

  private async getRuntime(): Promise<ApeRuntime> {
    if (!this.runtime) {
      this.runtime = await createApeRuntime({
        workspaceRoot: this.workspaceRoot,
        mode: 'non_interactive',
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(this.knownSecrets.length > 0 ? { knownSecrets: this.knownSecrets } : {}),
      });
      this.attachEventStream(this.runtime);
    }
    return this.runtime;
  }

  public listTools(): readonly McpToolDescriptor[] {
    return APE_MCP_TOOLS;
  }

  public listResources(): readonly McpResourceDescriptor[] {
    return listMcpResources();
  }

  public listResourceTemplates(): readonly McpResourceTemplateDescriptor[] {
    return listMcpResourceTemplates();
  }

  public async readResource(uri: string): Promise<{ readonly contents: McpResourceContent[] }> {
    const rt = await this.getRuntime();
    return readMcpResource(uri, rt, {
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      knownSecrets: this.knownSecrets,
    });
  }

  public listPrompts(): readonly McpPromptDescriptor[] {
    return listMcpPrompts();
  }

  public getPrompt(name: string, args: Record<string, unknown> = {}): McpGetPromptResult {
    return getMcpPrompt(name, args, this.knownSecrets);
  }

  public cancelRequest(requestId: string | number, reason?: string): boolean {
    const entry = this.inFlightRequests.get(requestId);
    if (!entry) {
      return false;
    }
    entry.controller.abort(reason ?? 'Cancelled by MCP client');
    return true;
  }

  public getActiveRequestCount(): number {
    return this.inFlightRequests.size;
  }

  private parseArgs<TOutput>(
    schema: z.ZodType<TOutput, z.ZodTypeDef, unknown>,
    rawArgs: Record<string, unknown>,
    toolName: string,
  ): TOutput {
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Validation failed for tool "${toolName}": ${detail}`);
    }
    return parsed.data;
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpToolCallOptions = {},
  ): Promise<McpToolCallResult> {
    const rt = await this.getRuntime();

    try {
      let data: unknown;
      switch (name) {
        // ---- Asset Management (10 tools) ----
        case 'ape_list_assets': {
          const parsed = this.parseArgs(ListAssetsToolInputSchema, args, name);
          data = {
            assets: await rt.assetRegistry.listAssets({
              ...(parsed.applicationId ? { applicationId: parsed.applicationId } : {}),
              ...(parsed.status ? { status: parsed.status } : {}),
              ...(parsed.engine ? { engine: parsed.engine } : {}),
              ...(parsed.tag ? { tag: parsed.tag } : {}),
            }),
          };
          break;
        }
        case 'ape_get_asset': {
          const parsed = this.parseArgs(GetAssetToolInputSchema, args, name);
          const loaded = await rt.assetRegistry.getAsset(parsed.assetId, parsed.version);
          data = {
            manifest: loaded.manifest,
            profiles: Object.keys(loaded.profiles),
            entry: loaded.entry,
          };
          break;
        }
        case 'ape_get_asset_manifest': {
          const parsed = this.parseArgs(GetAssetToolInputSchema, args, name);
          data = await rt.assetRegistry.getAssetManifest(parsed.assetId, parsed.version);
          break;
        }
        case 'ape_validate_asset': {
          const parsed = this.parseArgs(GetAssetToolInputSchema, args, name);
          data = await rt.assetRegistry.validateAssetIntegrity(parsed.assetId, parsed.version);
          break;
        }
        case 'ape_list_asset_versions': {
          const parsed = this.parseArgs(ListAssetVersionsToolInputSchema, args, name);
          data = {
            assetId: parsed.assetId,
            versions: await rt.assetRegistry.listVersions(parsed.assetId),
          };
          break;
        }
        case 'ape_compare_asset_versions': {
          const parsed = this.parseArgs(CompareAssetVersionsToolInputSchema, args, name);
          data = await rt.assetRegistry.compareAssetVersions(
            parsed.assetId,
            parsed.fromVersion,
            parsed.toVersion,
          );
          break;
        }
        case 'ape_import_asset': {
          const parsed = this.parseArgs(ImportAssetToolInputSchema, args, name);
          const result = await rt.assetImporter.importScriptFile({
            filePath: parsed.filePath,
            assetId: parsed.assetId,
            applicationId: parsed.applicationId,
            name: parsed.name,
            version: parsed.version,
            environments: parsed.environments,
            ...(parsed.description ? { description: parsed.description } : {}),
            ...(parsed.engine ? { engine: parsed.engine } : {}),
            ...(parsed.tags ? { tags: parsed.tags } : {}),
            ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
            ...(parsed.defaultEnvironment ? { defaultEnvironment: parsed.defaultEnvironment } : {}),
            ...(parsed.extraAllowedDomains
              ? { extraAllowedDomains: parsed.extraAllowedDomains }
              : {}),
            ...(parsed.registerBlockedOnFailure !== undefined
              ? { registerBlockedOnFailure: parsed.registerBlockedOnFailure }
              : {}),
          });
          data = {
            assetId: result.asset.manifest.assetId,
            version: result.asset.manifest.version,
            status: result.asset.manifest.status,
            blocked: result.blocked,
            autoExecuted: false,
            requiresImportApproval: true,
            manifest: result.asset.manifest,
            inspection: result.inspection,
          };
          break;
        }
        case 'ape_approve_asset_import': {
          const parsed = this.parseArgs(ApproveAssetImportToolInputSchema, args, name);
          const approved = await rt.assetImporter.approveImport(parsed.assetId, parsed.version, {
            approvedBy: parsed.approvedBy,
            ...(parsed.reason ? { reason: parsed.reason } : {}),
            ...(parsed.activate !== undefined ? { activate: parsed.activate } : {}),
            ...(parsed.extraAllowedDomains
              ? { extraAllowedDomains: parsed.extraAllowedDomains }
              : {}),
          });
          data = {
            assetId: approved.manifest.assetId,
            version: approved.manifest.version,
            status: approved.manifest.status,
            manifest: approved.manifest,
            entry: approved.entry,
          };
          break;
        }
        case 'ape_register_asset': {
          const parsed = this.parseArgs(RegisterAssetToolInputSchema, args, name);
          const registered = await rt.assetRegistry.registerAsset({
            assetId: parsed.assetId,
            applicationId: parsed.applicationId,
            name: parsed.name,
            description: parsed.description,
            version: parsed.version,
            source: parsed.source,
            scripts: parsed.scripts,
            environments: parsed.environments,
            policyEngine: rt.policy,
            ...(parsed.status ? { status: parsed.status } : {}),
            ...(parsed.tags ? { tags: parsed.tags } : {}),
            ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
            ...(parsed.recordingId ? { recordingId: parsed.recordingId } : {}),
            ...(parsed.journeyId ? { journeyId: parsed.journeyId } : {}),
            ...(parsed.correlationPlanId ? { correlationPlanId: parsed.correlationPlanId } : {}),
            ...(parsed.testDataPlanId ? { testDataPlanId: parsed.testDataPlanId } : {}),
            ...(parsed.defaultEnvironment ? { defaultEnvironment: parsed.defaultEnvironment } : {}),
            ...(parsed.extraAllowedDomains
              ? { extraAllowedDomains: parsed.extraAllowedDomains }
              : {}),
          });
          data = {
            assetId: registered.manifest.assetId,
            version: registered.manifest.version,
            status: registered.manifest.status,
            manifest: registered.manifest,
            entry: registered.entry,
          };
          break;
        }
        case 'ape_rollback_asset_version': {
          const parsed = this.parseArgs(RollbackAssetVersionToolInputSchema, args, name);
          const rolledBack = await rt.assetRegistry.rollbackAssetVersion(
            parsed.assetId,
            parsed.targetVersion,
          );
          data = {
            assetId: rolledBack.manifest.assetId,
            activeVersion: rolledBack.manifest.version,
            status: rolledBack.manifest.status,
            manifest: rolledBack.manifest,
            entry: rolledBack.entry,
          };
          break;
        }

        // ---- Asset Execution (6 tools) ----
        case 'ape_execute_asset': {
          const parsed = this.parseArgs(ExecuteAssetToolInputSchema, args, name);
          try {
            const result = await rt.assetExecutor.executeAsset({
              assetId: parsed.assetId,
              ...(parsed.version ? { version: parsed.version } : {}),
              ...(parsed.engine ? { engine: parsed.engine } : {}),
              ...(parsed.profile ? { profile: parsed.profile } : {}),
              ...(parsed.environment ? { environment: parsed.environment } : {}),
              approve: Boolean(parsed.approve),
              ...(parsed.approvedBy ? { approvedBy: parsed.approvedBy } : {}),
              ...(parsed.approvalReason ? { approvalReason: parsed.approvalReason } : {}),
              ...(parsed.timeoutMs ? { timeoutMs: parsed.timeoutMs } : {}),
              ...(options.signal ? { abortSignal: options.signal } : {}),
            });
            data = {
              run: result.run,
              plan: result.plan,
              executionIndependence: result.run.executionIndependence,
            };
          } catch (execErr) {
            if (execErr instanceof PolicyViolationError && execErr.rule === 'approval_required') {
              const details = (execErr.details ?? {}) as Record<string, unknown>;
              const runId = typeof details['runId'] === 'string' ? details['runId'] : undefined;
              const approvalPayload = this.scrubValue({
                status: 'awaiting_approval',
                rule: execErr.rule,
                requiresApproval: true,
                ...(runId ? { runId } : {}),
                ...(typeof details['approvalRequestId'] === 'string'
                  ? { approvalRequestId: details['approvalRequestId'] }
                  : {}),
                assetId: parsed.assetId,
                ...(typeof details['version'] === 'string' ? { version: details['version'] } : {}),
                ...(typeof details['profile'] === 'string' ? { profile: details['profile'] } : {}),
                ...(typeof details['environment'] === 'string'
                  ? { environment: details['environment'] }
                  : {}),
                resumeInstructions: runId
                  ? `Call ape_resume_asset_run with { runId: "${runId}", approved: true, approvedBy: "<actor>" }`
                  : 'Re-run ape_execute_asset with { approve: true, approvedBy: "<actor>" }',
              });
              const scrubbedMessage = this.scrubText(execErr.message);
              return {
                isError: true,
                data: approvalPayload,
                content: [{ type: 'text', text: scrubbedMessage }],
              };
            }
            throw execErr;
          }
          break;
        }
        case 'ape_get_asset_run': {
          const parsed = this.parseArgs(AssetRunIdToolInputSchema, args, name);
          data = await rt.assetExecutor.getRun(parsed.runId);
          break;
        }
        case 'ape_list_asset_runs': {
          const parsed = this.parseArgs(ListAssetRunsToolInputSchema, args, name);
          data = {
            runs: await rt.assetExecutor.listRuns(parsed.assetId),
          };
          break;
        }
        case 'ape_cancel_asset_run': {
          const parsed = this.parseArgs(CancelAssetRunToolInputSchema, args, name);
          data = await rt.assetExecutor.cancelRun(parsed.runId, {
            ...(parsed.cancelledBy ? { cancelledBy: parsed.cancelledBy } : {}),
            ...(parsed.reason ? { reason: parsed.reason } : {}),
          });
          break;
        }
        case 'ape_resume_asset_run': {
          const parsed = this.parseArgs(ResumeAssetRunToolInputSchema, args, name);
          const resumed = await rt.assetExecutor.resumeRun(parsed.runId, {
            approved: parsed.approved,
            approvedBy: parsed.approvedBy,
            ...(parsed.approvalReason ? { approvalReason: parsed.approvalReason } : {}),
            ...(parsed.timeoutMs ? { timeoutMs: parsed.timeoutMs } : {}),
            ...(options.signal ? { abortSignal: options.signal } : {}),
          });
          data = {
            run: resumed.run,
            plan: resumed.plan,
            executionIndependence: resumed.run.executionIndependence,
          };
          break;
        }
        case 'ape_get_asset_report': {
          const parsed = this.parseArgs(AssetRunIdToolInputSchema, args, name);
          data = await rt.assetExecutor.getReport(parsed.runId);
          break;
        }

        // ---- P13 Operations (Section 9 Canonical + Backward-Compatible Aliases) ----
        case 'ape_start_recording':
        case 'ape_record': {
          const parsed = this.parseArgs(RecordToolInputSchema, args, name);
          const bundle = await rt.p13.recordWorkflow({
            applicationId: parsed.applicationId,
            workflowName: parsed.workflowName,
            startUrl: parsed.startUrl,
            preferredEngine: parsed.engine ?? 'ego-lite',
            capturePolicy: { allowStateChanges: Boolean(parsed.allowStateChanges) },
            ...(parsed.approvedBy ? { approvedBy: parsed.approvedBy } : {}),
          });
          this.recordingSessions.set(bundle.recording.recordingId, {
            recordingId: bundle.recording.recordingId,
            applicationId: parsed.applicationId,
            workflowName: parsed.workflowName,
            startedAt: new Date().toISOString(),
            artifactDir: bundle.artifactDir,
          });
          data = {
            recordingId: bundle.recording.recordingId,
            artifactDir: bundle.artifactDir,
            completenessStatus: bundle.diagnostics.completenessStatus,
            manifestSha256: bundle.manifest.manifestSha256,
          };
          break;
        }
        case 'ape_stop_recording': {
          const parsed = this.parseArgs(StopRecordingToolInputSchema, args, name);
          const stoppedAt = new Date().toISOString();
          const targetId =
            parsed.recordingId ?? Array.from(this.recordingSessions.keys()).reverse()[0];
          const handle = targetId ? this.recordingSessions.get(targetId) : undefined;
          if (handle) {
            handle.stoppedAt = stoppedAt;
            this.recordingSessions.delete(handle.recordingId);
          }
          rt.eventStream.emit({
            type: 'task_completed',
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
            message: handle
              ? `Stopped recording session "${handle.recordingId}"`
              : `No active recording session found to stop`,
            data: {
              ...(handle ? { recordingId: handle.recordingId } : {}),
              ...(parsed.applicationId ? { applicationId: parsed.applicationId } : {}),
              ...(parsed.reason ? { reason: parsed.reason } : {}),
              stoppedAt,
            },
          });
          data = {
            stopped: Boolean(handle),
            ...(handle
              ? {
                  recordingId: handle.recordingId,
                  applicationId: handle.applicationId,
                  workflowName: handle.workflowName,
                  artifactDir: handle.artifactDir,
                  stoppedAt,
                }
              : {
                  recordingId: parsed.recordingId ?? null,
                  stoppedAt,
                  message: 'No active recording session was running; recording state is clean.',
                }),
          };
          break;
        }
        case 'ape_explore': {
          const parsed = this.parseArgs(ExploreToolInputSchema, args, name);
          const appArg = parsed.applicationId ? ` --app ${parsed.applicationId}` : '';
          const urlArg = parsed.url ? ` ${parsed.url}` : '';
          data = await rt.executeInput(`/ape-explore${urlArg}${appArg}`);
          break;
        }
        case 'ape_build_journey':
        case 'ape_journey': {
          const parsed = this.parseArgs(JourneyToolInputSchema, args, name);
          data = await rt.p13.reconstructAndValidateJourney({
            applicationId: parsed.applicationId,
            recordingId: parsed.recordingId,
            ...(parsed.journeyName ? { journeyName: parsed.journeyName } : {}),
          });
          break;
        }
        case 'ape_validate_journey': {
          const parsed = this.parseArgs(ValidateJourneyToolInputSchema, args, name);
          if (parsed.recordingId) {
            const reconstructed = await rt.p13.reconstructAndValidateJourney({
              applicationId: parsed.applicationId,
              recordingId: parsed.recordingId,
              ...(parsed.journeyName ? { journeyName: parsed.journeyName } : {}),
            });
            data = {
              valid: reconstructed.validation.valid,
              journeyId: reconstructed.journey.id,
              validation: reconstructed.validation,
            };
          } else if (parsed.journeyId) {
            const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
            data = {
              valid: true,
              journeyId: journey.id,
              applicationId: journey.applicationId,
              schemaVersion: journey.schemaVersion,
              stepCount: journey.steps.length,
              journey,
            };
          }
          break;
        }
        case 'ape_analyze_correlations':
        case 'ape_correlate': {
          const parsed = this.parseArgs(CorrelateToolInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          data = await rt.p13.correlateJourney({
            journey,
            ...(parsed.approvedRuleIds ? { approvedRuleIds: parsed.approvedRuleIds } : {}),
            ...(parsed.approvedBy ? { approvedBy: parsed.approvedBy } : {}),
          });
          break;
        }
        case 'ape_data': {
          const parsed = this.parseArgs(DataToolInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          const correlationPlan = await rt.p13.loadCorrelationPlan(
            parsed.applicationId,
            parsed.journeyId,
          );
          data = await rt.p13.prepareTestData({
            journey,
            correlationPlan,
            virtualUsers: parsed.virtualUsers ?? 5,
          });
          break;
        }
        case 'ape_compile_jmeter': {
          const parsed = this.parseArgs(CompileEngineSpecificInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          const correlationPlan = await rt.p13.loadCorrelationPlan(
            parsed.applicationId,
            parsed.journeyId,
          );
          const testDataPlan = await rt.p13
            .loadTestDataPlan(parsed.applicationId, parsed.journeyId)
            .catch(() => undefined);
          data = await rt.p13.compileJourney({
            journey,
            correlationPlan,
            ...(testDataPlan ? { testDataPlan } : {}),
            engine: 'jmeter',
            workload: {
              virtualUsers: parsed.virtualUsers ?? 5,
              rampUpSeconds: 1,
              loops: parsed.loops ?? 1,
            },
          });
          break;
        }
        case 'ape_compile_k6': {
          const parsed = this.parseArgs(CompileEngineSpecificInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          const correlationPlan = await rt.p13.loadCorrelationPlan(
            parsed.applicationId,
            parsed.journeyId,
          );
          const testDataPlan = await rt.p13
            .loadTestDataPlan(parsed.applicationId, parsed.journeyId)
            .catch(() => undefined);
          data = await rt.p13.compileJourney({
            journey,
            correlationPlan,
            ...(testDataPlan ? { testDataPlan } : {}),
            engine: 'k6',
            workload: {
              virtualUsers: parsed.virtualUsers ?? 5,
              rampUpSeconds: 1,
              loops: parsed.loops ?? 1,
            },
          });
          break;
        }
        case 'ape_compile': {
          const parsed = this.parseArgs(CompileToolInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          const correlationPlan = await rt.p13.loadCorrelationPlan(
            parsed.applicationId,
            parsed.journeyId,
          );
          const testDataPlan = await rt.p13
            .loadTestDataPlan(parsed.applicationId, parsed.journeyId)
            .catch(() => undefined);
          data = await rt.p13.compileJourney({
            journey,
            correlationPlan,
            ...(testDataPlan ? { testDataPlan } : {}),
            engine: parsed.engine ?? 'jmeter',
            workload: {
              virtualUsers: parsed.virtualUsers ?? 5,
              rampUpSeconds: 1,
              loops: parsed.loops ?? 1,
            },
          });
          break;
        }
        case 'ape_replay_journey':
        case 'ape_replay': {
          const parsed = this.parseArgs(ReplayToolInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          data = await rt.p13.replayOneUser({
            journey,
            scriptPath: parsed.scriptPath,
          });
          break;
        }
        case 'ape_execute_load_test':
        case 'ape_load': {
          const parsed = this.parseArgs(LoadToolInputSchema, args, name);
          const journey = await rt.p13.loadJourney(parsed.applicationId, parsed.journeyId);
          const replayReport = await rt.p13.loadReplayReport(parsed.replayReportPath);
          data = await rt.p13.executeApprovedLoad({
            journey,
            scriptPath: parsed.scriptPath,
            replayReport,
            workload: {
              virtualUsers: parsed.virtualUsers ?? 3,
              rampUpSeconds: 1,
              loops: parsed.loops ?? 1,
            },
            explicitLoadApproval: true,
            approvedBy: parsed.approvedBy,
          });
          break;
        }
        case 'ape_analyze': {
          const parsed = this.parseArgs(AnalyzeToolInputSchema, args, name);
          const appArg = parsed.applicationId ? ` --app ${parsed.applicationId}` : '';
          const runArg = parsed.runId ? ` --run ${parsed.runId}` : '';
          data = await rt.executeInput(`/ape-analyze${appArg}${runArg}`);
          break;
        }
        case 'ape_report': {
          const parsed = this.parseArgs(ReportToolInputSchema, args, name);
          const recordingBundle = parsed.recordingId
            ? await rt.p13
                .loadRecording(parsed.applicationId, parsed.recordingId)
                .catch(() => undefined)
            : undefined;
          const journey = parsed.journeyId
            ? await rt.p13
                .loadJourney(parsed.applicationId, parsed.journeyId)
                .catch(() => undefined)
            : undefined;
          data = await rt.p13.buildConsolidatedP13Report({
            applicationId: parsed.applicationId,
            ...(recordingBundle ? { recordingBundle } : {}),
            ...(journey ? { journey } : {}),
          });
          break;
        }
        case 'ape_objective': {
          const parsed = this.parseArgs(ObjectiveToolInputSchema, args, name);
          const pipelineReq: P13PipelineRequest = {
            objective: parsed.objective,
            applicationId: parsed.applicationId,
            workflowName: parsed.workflowName,
            startUrl: parsed.startUrl,
            preferredEngine: parsed.engine ?? 'ego-lite',
            compileK6Parity: true,
            executeLoadAfterReplay: false,
          };
          data = await rt.p13.runObjectivePipeline(pipelineReq);
          break;
        }
        default:
          return {
            isError: true,
            content: [{ type: 'text', text: this.scrubText(`Unknown APE MCP tool: ${name}`) }],
          };
      }

      const redactedData = this.scrubValue(data);
      const serialized = this.scrubText(JSON.stringify(redactedData, null, 2));
      return {
        data: redactedData,
        content: [{ type: 'text', text: serialized }],
      };
    } catch (err) {
      const msg = this.scrubText(err instanceof Error ? err.message : String(err));
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }

  public async handleJsonRpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = request.id ?? null;

    try {
      if (request.method === 'initialize') {
        const parsedInit = InitializeParamsSchema.safeParse(request.params ?? {});
        if (parsedInit.success && parsedInit.data.sessionId) {
          this.sessionId = parsedInit.data.sessionId;
          const rt = await this.getRuntime();
          await rt.sessionManager.getOrCreateSession(this.sessionId);
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            serverInfo: { name: '@ape/mcp', version: '0.1.0' },
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
              logging: {},
            },
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          },
        };
      }

      if (request.method === 'notifications/initialized' || request.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (request.method === 'notifications/cancelled') {
        const parsed = CancelledNotificationParamsSchema.safeParse(request.params ?? {});
        if (parsed.success) {
          this.cancelRequest(parsed.data.requestId, parsed.data.reason);
        }
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (request.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.listTools() },
        };
      }

      if (request.method === 'tools/call') {
        const parsed = ToolCallParamsSchema.safeParse(request.params ?? {});
        if (!parsed.success) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: this.scrubText(`Invalid params: ${parsed.error.message}`),
            },
          };
        }

        const controller = new AbortController();
        const requestKey = id !== null ? id : undefined;
        if (requestKey !== undefined) {
          this.inFlightRequests.set(requestKey, {
            controller,
            ...(parsed.data._meta?.progressToken !== undefined
              ? { progressToken: parsed.data._meta.progressToken }
              : {}),
            progressCount: 0,
          });
        }

        try {
          const res = await this.callTool(parsed.data.name, parsed.data.arguments, {
            signal: controller.signal,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: res.content,
              ...(res.isError ? { isError: true } : {}),
            },
          };
        } finally {
          if (requestKey !== undefined) {
            this.inFlightRequests.delete(requestKey);
          }
        }
      }

      if (request.method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { resources: this.listResources() },
        };
      }

      if (request.method === 'resources/templates/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { resourceTemplates: this.listResourceTemplates() },
        };
      }

      if (request.method === 'resources/read') {
        const parsed = ResourceReadParamsSchema.safeParse(request.params ?? {});
        if (!parsed.success) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: this.scrubText(`Invalid params: ${parsed.error.message}`),
            },
          };
        }
        const readResult = await this.readResource(parsed.data.uri);
        return {
          jsonrpc: '2.0',
          id,
          result: readResult,
        };
      }

      if (request.method === 'prompts/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { prompts: this.listPrompts() },
        };
      }

      if (request.method === 'prompts/get') {
        const parsed = PromptGetParamsSchema.safeParse(request.params ?? {});
        if (!parsed.success) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: this.scrubText(`Invalid params: ${parsed.error.message}`),
            },
          };
        }
        const promptResult = this.getPrompt(parsed.data.name, parsed.data.arguments);
        return {
          jsonrpc: '2.0',
          id,
          result: promptResult,
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: this.scrubText(`Method not found: ${request.method}`),
        },
      };
    } catch (err) {
      const msg = this.scrubText(err instanceof Error ? err.message : String(err));
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: msg,
        },
      };
    }
  }

  public startStdio(options: { readonly onClose?: () => void } = {}): () => void {
    this.setNotificationEmitter((notification) => {
      process.stdout.write(`${JSON.stringify(notification)}\n`);
    });

    const pending = new Set<Promise<void>>();
    const rl = createInterface({ input: process.stdin, terminal: false });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const task = (async () => {
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcRequest;
          const isNotification = parsed.id === undefined;
          const res = await this.handleJsonRpc(parsed);
          if (!isNotification) {
            process.stdout.write(`${JSON.stringify(res)}\n`);
          }
        } catch (err) {
          const msg = this.scrubText(err instanceof Error ? err.message : String(err));
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: msg } })}\n`,
          );
        }
      })();
      pending.add(task);
      void task.finally(() => {
        pending.delete(task);
      });
    });

    rl.on('close', () => {
      void Promise.allSettled([...pending]).finally(() => {
        options.onClose?.();
      });
    });

    return () => {
      rl.close();
    };
  }

  public async dispose(): Promise<void> {
    for (const [reqId, entry] of this.inFlightRequests.entries()) {
      entry.controller.abort('MCP server disposed');
      this.inFlightRequests.delete(reqId);
    }
    if (this.unsubscribeEventStream) {
      this.unsubscribeEventStream();
      this.unsubscribeEventStream = undefined;
    }
    this.recordingSessions.clear();
    if (this.runtime) {
      await this.runtime.dispose();
      this.runtime = undefined;
    }
  }
}
