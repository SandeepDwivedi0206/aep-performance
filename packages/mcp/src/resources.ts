import { redactSensitiveText, redactUnknownValue } from '@ape/policy';
import type { ApeRuntime } from '@ape/runtime';
import { SafeIdentifierSchema, ValidationError } from '@ape/shared';

export interface McpResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface McpResourceTemplateDescriptor {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
}

export const APE_MCP_RESOURCES: readonly McpResourceDescriptor[] = [
  {
    uri: 'ape://assets',
    name: 'Performance Test Assets',
    description:
      'Redacted JSON index of all registered reusable performance test assets in the local APE registry.',
    mimeType: 'application/json',
  },
  {
    uri: 'ape://workspace/status',
    name: 'APE Workspace Status',
    description:
      'Redacted runtime session metadata, active application context, policy posture, and registered asset count.',
    mimeType: 'application/json',
  },
];

export const APE_MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDescriptor[] = [
  {
    uriTemplate: 'ape://assets/{assetId}/manifest',
    name: 'Asset Active Manifest',
    description:
      'Validated manifest.json for the active version of a reusable performance test asset.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'ape://assets/{assetId}/versions',
    name: 'Asset Semantic Versions',
    description: 'List of all immutable semantic versions stored for a performance test asset.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'ape://assets/{assetId}/runs',
    name: 'Asset Immutable Run History',
    description:
      'Chronological list of immutable execution run records for a performance test asset.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'ape://runs/{runId}/report',
    name: 'Asset Run Consolidated Report',
    description:
      'Sanitized consolidated JSON and Markdown performance report for an execution run.',
    mimeType: 'application/json',
  },
];

function assertSafeResourceSegment(rawSegment: string, fieldName: string): string {
  if (
    rawSegment.includes('\0') ||
    rawSegment.includes('/') ||
    rawSegment.includes('\\') ||
    rawSegment.includes('..') ||
    rawSegment.includes('%')
  ) {
    throw new ValidationError(
      `Invalid ${fieldName} in resource URI: path traversal or encoded separators are forbidden`,
      { fieldName },
    );
  }
  const parsed = SafeIdentifierSchema.safeParse(rawSegment);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid ${fieldName} "${rawSegment}": ${parsed.error.issues[0]?.message ?? 'must be a safe identifier'}`,
      { fieldName, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

function serializeRedactedJson(value: unknown, knownSecrets: readonly string[] = []): string {
  const redacted = redactUnknownValue(value, knownSecrets).value;
  const serialized = JSON.stringify(redacted, null, 2);
  return redactSensitiveText(serialized, knownSecrets).value;
}

export function listMcpResources(): readonly McpResourceDescriptor[] {
  return APE_MCP_RESOURCES;
}

export function listMcpResourceTemplates(): readonly McpResourceTemplateDescriptor[] {
  return APE_MCP_RESOURCE_TEMPLATES;
}

export async function readMcpResource(
  uri: string,
  runtime: ApeRuntime,
  options: { readonly sessionId?: string; readonly knownSecrets?: readonly string[] } = {},
): Promise<{ readonly contents: McpResourceContent[] }> {
  const trimmedUri = uri.trim();
  if (!trimmedUri || trimmedUri.includes('\0')) {
    throw new ValidationError('Resource URI must be a non-empty string without NUL bytes');
  }
  if (!trimmedUri.startsWith('ape://')) {
    throw new ValidationError(`Unsupported resource URI scheme: "${trimmedUri}" (expected ape://)`);
  }

  const knownSecrets = options.knownSecrets ?? [];

  // Static resource: ape://assets
  if (trimmedUri === 'ape://assets') {
    const assets = await runtime.assetRegistry.listAssets();
    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(
            {
              count: assets.length,
              assets,
            },
            knownSecrets,
          ),
        },
      ],
    };
  }

  // Static resource: ape://workspace/status
  if (trimmedUri === 'ape://workspace/status') {
    const assets = await runtime.assetRegistry.listAssets();
    const policyConfig = runtime.policy.getConfig();
    const session = options.sessionId
      ? await runtime.sessionManager.getSession(options.sessionId).catch(() => null)
      : null;

    const statusPayload = {
      workspaceRoot: runtime.workspaceRoot,
      session: session
        ? {
            sessionId: session.sessionId,
            activeApplicationId: session.activeApplicationId ?? null,
            activeCredentialProfile: session.activeCredentialProfile ?? null,
            activeOrchestrationId: session.activeOrchestrationId ?? null,
            environment: session.environment,
            updatedAt: session.updatedAt,
          }
        : {
            sessionId: options.sessionId ?? null,
            activeApplicationId: null,
            environment: 'local',
          },
      policy: {
        readOnlyByDefault: policyConfig.readOnlyByDefault,
        allowedDomainsCount: policyConfig.allowedDomains.length,
        allowedDomains: policyConfig.allowedDomains,
        approvalRequiredActions: policyConfig.approvalRequiredActions,
        maxTaskAttempts: policyConfig.maxTaskAttempts,
        defaultTaskTimeoutMs: policyConfig.defaultTaskTimeoutMs,
        maxTaskTimeoutMs: policyConfig.maxTaskTimeoutMs,
      },
      assets: {
        totalCount: assets.length,
      },
    };

    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(statusPayload, knownSecrets),
        },
      ],
    };
  }

  // Template: ape://assets/{assetId}/manifest
  const manifestMatch = /^ape:\/\/assets\/([^/]+)\/manifest$/.exec(trimmedUri);
  if (manifestMatch?.[1] !== undefined) {
    const assetId = assertSafeResourceSegment(manifestMatch[1], 'assetId');
    const manifest = await runtime.assetRegistry.getAssetManifest(assetId);
    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(manifest, knownSecrets),
        },
      ],
    };
  }

  // Template: ape://assets/{assetId}/versions
  const versionsMatch = /^ape:\/\/assets\/([^/]+)\/versions$/.exec(trimmedUri);
  if (versionsMatch?.[1] !== undefined) {
    const assetId = assertSafeResourceSegment(versionsMatch[1], 'assetId');
    const [activeVersion, versions] = await Promise.all([
      runtime.assetRegistry.getActiveVersion(assetId),
      runtime.assetRegistry.listVersions(assetId),
    ]);
    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(
            {
              assetId,
              activeVersion,
              versions,
            },
            knownSecrets,
          ),
        },
      ],
    };
  }

  // Template: ape://assets/{assetId}/runs
  const runsMatch = /^ape:\/\/assets\/([^/]+)\/runs$/.exec(trimmedUri);
  if (runsMatch?.[1] !== undefined) {
    const assetId = assertSafeResourceSegment(runsMatch[1], 'assetId');
    const runs = await runtime.assetExecutor.listRuns(assetId);
    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(
            {
              assetId,
              count: runs.length,
              runs,
            },
            knownSecrets,
          ),
        },
      ],
    };
  }

  // Template: ape://runs/{runId}/report
  const reportMatch = /^ape:\/\/runs\/([^/]+)\/report$/.exec(trimmedUri);
  if (reportMatch?.[1] !== undefined) {
    const runId = assertSafeResourceSegment(reportMatch[1], 'runId');
    const reportBundle = await runtime.assetExecutor.getReport(runId);
    return {
      contents: [
        {
          uri: trimmedUri,
          mimeType: 'application/json',
          text: serializeRedactedJson(reportBundle, knownSecrets),
        },
      ],
    };
  }

  throw new ValidationError(`Unknown APE MCP resource URI: "${trimmedUri}"`);
}
