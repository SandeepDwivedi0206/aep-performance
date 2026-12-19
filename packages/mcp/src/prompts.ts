import { redactSensitiveText } from '@ape/policy';
import { SafeIdentifierSchema, ValidationError } from '@ape/shared';
import { z } from 'zod';

export interface McpPromptArgumentDescriptor {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

export interface McpPromptDescriptor {
  readonly name: string;
  readonly description: string;
  readonly arguments: readonly McpPromptArgumentDescriptor[];
}

export interface McpPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: {
    readonly type: 'text';
    readonly text: string;
  };
}

export interface McpGetPromptResult {
  readonly description: string;
  readonly messages: readonly McpPromptMessage[];
}

const SafeFilePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.includes('\0'), 'Path must not contain NUL bytes')
  .refine(
    (v) => !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v),
    'Path must not contain parent directory traversal ("..")',
  );

const EngineSchema = z.enum(['jmeter', 'k6']);

const ExecuteAssetWorkflowArgsSchema = z.object({
  assetId: SafeIdentifierSchema,
  engine: EngineSchema.optional(),
  profile: SafeIdentifierSchema.optional(),
  environment: SafeIdentifierSchema.optional(),
});

const ImportScriptReviewArgsSchema = z.object({
  filePath: SafeFilePathSchema,
  applicationId: SafeIdentifierSchema,
  engine: EngineSchema,
});

const RecordToReusableAssetArgsSchema = z.object({
  applicationId: SafeIdentifierSchema,
  journeyName: z
    .string()
    .min(1)
    .max(128)
    .refine((v) => !v.includes('\0'), 'Journey name must not contain NUL bytes'),
});

const AnalyzeAssetRunArgsSchema = z.object({
  runId: SafeIdentifierSchema,
});

export const APE_MCP_PROMPTS: readonly McpPromptDescriptor[] = [
  {
    name: 'ape_execute_asset_workflow',
    description:
      'Guides safe 20-step execution of a validated reusable performance test asset with integrity verification, runtime workload profile injection, and explicit operator approval gating.',
    arguments: [
      {
        name: 'assetId',
        description: 'Registered performance test asset identifier.',
        required: true,
      },
      {
        name: 'engine',
        description: 'Optional execution engine override (jmeter or k6).',
        required: false,
      },
      {
        name: 'profile',
        description: 'Optional workload profile name (e.g., smoke, load, stress, spike, soak).',
        required: false,
      },
      {
        name: 'environment',
        description: 'Optional target environment name defined in the asset manifest.',
        required: false,
      },
    ],
  },
  {
    name: 'ape_import_script_review',
    description:
      'Guides static security inspection, secret hygiene verification, and explicit operator import approval for an externally authored JMeter JMX or k6 JS script.',
    arguments: [
      {
        name: 'filePath',
        description: 'Workspace-contained path to the external JMX or k6 script file.',
        required: true,
      },
      {
        name: 'applicationId',
        description: 'Target application identifier in the APE registry.',
        required: true,
      },
      {
        name: 'engine',
        description: 'Target performance engine (jmeter or k6).',
        required: true,
      },
    ],
  },
  {
    name: 'ape_record_to_reusable_asset',
    description:
      'Guides the canonical P13 -> P14 workflow: Record once -> Generate once -> Save permanently -> Execute repeatedly with zero browser or AI dependency.',
    arguments: [
      {
        name: 'applicationId',
        description: 'Application identifier to record and compile.',
        required: true,
      },
      {
        name: 'journeyName',
        description: 'Descriptive name for the user journey being recorded.',
        required: true,
      },
    ],
  },
  {
    name: 'ape_analyze_asset_run',
    description:
      'Guides baseline comparison, SLA/regression evaluation, and consolidated RCA report review for an immutable asset execution run.',
    arguments: [
      {
        name: 'runId',
        description: 'Immutable asset execution run identifier.',
        required: true,
      },
    ],
  },
];

export function listMcpPrompts(): readonly McpPromptDescriptor[] {
  return APE_MCP_PROMPTS;
}

export function getMcpPrompt(
  name: string,
  args: Record<string, unknown> = {},
  knownSecrets: readonly string[] = [],
): McpGetPromptResult {
  const scrub = (text: string): string => redactSensitiveText(text, knownSecrets).value;

  switch (name) {
    case 'ape_execute_asset_workflow': {
      const parsed = ExecuteAssetWorkflowArgsSchema.safeParse(args);
      if (!parsed.success) {
        throw new ValidationError(
          `Invalid arguments for prompt "ape_execute_asset_workflow": ${parsed.error.message}`,
          { issues: parsed.error.issues },
        );
      }
      const { assetId, engine, profile, environment } = parsed.data;
      const lines = [
        `Execute reusable performance test asset "${assetId}" safely via the canonical APE 20-step execution pipeline:`,
        `1. Inspect asset metadata and active manifest using \`ape_get_asset_manifest\` (assetId="${assetId}").`,
        `2. Verify SHA-256 checksums, secret hygiene, and replay freshness using \`ape_validate_asset\` (assetId="${assetId}"). Do NOT proceed if validation fails.`,
        `3. Confirm target engine (${engine ?? 'manifest default'}), workload profile (${profile ?? 'smoke'}), and environment (${environment ?? 'manifest default'}).`,
        `4. Invoke \`ape_execute_asset\` with assetId="${assetId}"${engine ? `, engine="${engine}"` : ''}${profile ? `, profile="${profile}"` : ''}${environment ? `, environment="${environment}"` : ''}.`,
        `5. If the profile requires operator approval (status="awaiting_approval"), present the returned \`runId\`, target URL, VUs, and safety bounds to the operator and wait for explicit approval before calling \`ape_resume_asset_run\` with \`approved: true\` and \`approvedBy\`.`,
        `6. Confirm \`executionIndependence\` proves zero browser, ego(lite), or AI provider dependency during execution.`,
        `7. Retrieve the immutable consolidated report using \`ape_get_asset_report\` for the completed \`runId\`.`,
      ];
      return {
        description: `Safe 20-step execution workflow for asset "${assetId}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: scrub(lines.join('\n')) },
          },
        ],
      };
    }

    case 'ape_import_script_review': {
      const parsed = ImportScriptReviewArgsSchema.safeParse(args);
      if (!parsed.success) {
        throw new ValidationError(
          `Invalid arguments for prompt "ape_import_script_review": ${parsed.error.message}`,
          { issues: parsed.error.issues },
        );
      }
      const { filePath, applicationId, engine } = parsed.data;
      const lines = [
        `Review and safely import external ${engine} script "${filePath}" for application "${applicationId}":`,
        `1. Call \`ape_import_asset\` with filePath="${filePath}", applicationId="${applicationId}", engine="${engine}".`,
        `2. Verify the asset is registered in \`IMPORTED\` status (never auto-executed) and inspect all security findings, detected plugins, discovered target URLs, and risk level.`,
        `3. Confirm zero embedded secrets, zero OS/shell execution primitives, zero unsafe file paths, and that all discovered target URLs belong to allowlisted domains.`,
        `4. Present the inspection summary to the operator for explicit sign-off.`,
        `5. Only after explicit operator approval, call \`ape_approve_asset_import\` with \`approvedBy\` (and optional \`activate: true\`).`,
        `6. Run \`ape_validate_asset\` to verify integrity before any smoke or approved load execution.`,
      ];
      return {
        description: `Security inspection and import approval workflow for "${filePath}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: scrub(lines.join('\n')) },
          },
        ],
      };
    }

    case 'ape_record_to_reusable_asset': {
      const parsed = RecordToReusableAssetArgsSchema.safeParse(args);
      if (!parsed.success) {
        throw new ValidationError(
          `Invalid arguments for prompt "ape_record_to_reusable_asset": ${parsed.error.message}`,
          { issues: parsed.error.issues },
        );
      }
      const { applicationId, journeyName } = parsed.data;
      const lines = [
        `Follow the canonical APE lifecycle (Record once -> Generate once -> Save permanently -> Execute repeatedly) for application "${applicationId}" and journey "${journeyName}":`,
        `1. Record the authorized workflow using \`ape_start_recording\` (applicationId="${applicationId}", workflowName="${journeyName}") and stop cleanly with \`ape_stop_recording\`.`,
        `2. Reconstruct and validate the Canonical Journey IR using \`ape_build_journey\` and \`ape_validate_journey\`.`,
        `3. Discover dynamic values and build the approved correlation plan using \`ape_analyze_correlations\`, then prepare collision-safe datasets with \`ape_data\`.`,
        `4. Compile deterministic scripts using \`ape_compile_jmeter\` and/or \`ape_compile_k6\`.`,
        `5. Verify functional correctness with a 1-VU replay via \`ape_replay_journey\`.`,
        `6. Permanently register the versioned asset using \`ape_register_asset\` and verify integrity with \`ape_validate_asset\`.`,
        `7. Execute the saved asset repeatedly via \`ape_execute_asset\` across smoke, load, stress, or soak profiles without re-recording or invoking any AI provider.`,
      ];
      return {
        description: `Record-to-reusable-asset workflow for "${applicationId}" / "${journeyName}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: scrub(lines.join('\n')) },
          },
        ],
      };
    }

    case 'ape_analyze_asset_run': {
      const parsed = AnalyzeAssetRunArgsSchema.safeParse(args);
      if (!parsed.success) {
        throw new ValidationError(
          `Invalid arguments for prompt "ape_analyze_asset_run": ${parsed.error.message}`,
          { issues: parsed.error.issues },
        );
      }
      const { runId } = parsed.data;
      const lines = [
        `Analyze immutable performance execution run "${runId}":`,
        `1. Fetch execution metadata using \`ape_get_asset_run\` (runId="${runId}") and check status, profile, target URL, and \`executionIndependence\`.`,
        `2. Fetch the consolidated JSON and Markdown report using \`ape_get_asset_report\` (runId="${runId}") or read resource \`ape://runs/${runId}/report\`.`,
        `3. Compare latency percentiles (p50/p90/p95/p99), error rate, and throughput against the recorded baseline comparison.`,
        `4. Review historical runs via \`ape_list_asset_runs\` (or \`ape://assets/{assetId}/runs\`) to identify regressions or trends.`,
        `5. Summarize root-cause findings, SLA pass/fail verdicts, and concrete optimization recommendations without exposing any sensitive values.`,
      ];
      return {
        description: `Baseline comparison and RCA analysis for run "${runId}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: scrub(lines.join('\n')) },
          },
        ],
      };
    }

    default:
      throw new ValidationError(`Unknown APE MCP prompt: "${name}"`);
  }
}
