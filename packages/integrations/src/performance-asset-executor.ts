import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isSensitiveKey,
  redactSensitiveText,
  redactUnknownValue,
  redactUrl,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApeError,
  AssetRunCheckpointSchema,
  AssetRunRecordSchema,
  AssetWorkloadProfileSchema,
  BaselineRecordSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  ExecutionRunRecordSchema,
  PolicyViolationError,
  SafeIdentifierSchema,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteFile,
  atomicWriteJson,
  ensureSafeSubpath,
  normalizeAssetStatus,
  safeReadText,
  type AssetEngineType,
  type AssetRunBaselineComparison,
  type AssetRunCheckpoint,
  type AssetRunMetricsSummary,
  type AssetRunRecord,
  type AssetWorkloadProfile,
  type ConsolidatedPerformanceReport,
  type ExecutionResultSummary,
  type PerformanceTestType,
  type WorkloadProfileName,
} from '@ape/shared';
import {
  buildConsolidatedPerformanceReport,
  renderConsolidatedReportMarkdown,
} from './consolidated-reporting.js';
import { TamperEvidentAuditLogger } from './enterprise-hardening.js';
import {
  LocalJMeterExecutionAdapter,
  LocalK6ExecutionAdapter,
  parseJMeterJtl,
  parseK6JsonResults,
  probeLocalEngineAvailability,
} from './execution-engine.js';
import {
  PerformanceAssetRegistry,
  type LoadedPerformanceAsset,
} from './performance-asset-registry.js';
import { compareAgainstBaseline } from './performance-intelligence.js';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export type AssetExecutionEventType =
  | 'asset_execution_started'
  | 'asset_approval_required'
  | 'asset_execution_progress'
  | 'asset_execution_completed'
  | 'asset_execution_failed'
  | 'asset_execution_cancelled'
  | 'asset_execution_resumed';

export interface AssetExecutionEvent {
  readonly type: AssetExecutionEventType;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
}

export type AssetExecutionEventHandler = (event: AssetExecutionEvent) => void;

export interface ExecuteAssetRequest {
  readonly assetId: string;
  readonly version?: string;
  readonly engine?: AssetEngineType;
  readonly profile?: WorkloadProfileName | string;
  readonly customProfile?: Partial<AssetWorkloadProfile>;
  readonly environment?: string;
  readonly targetUrlOverride?: string;
  readonly approve?: boolean;
  readonly approvedBy?: string;
  readonly approvalReason?: string;
  readonly runtimeProperties?: Readonly<Record<string, string>>;
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly extraAllowedDomains?: readonly string[];
  readonly timeoutMs?: number;
  readonly jmeterBinary?: string;
  readonly k6Binary?: string;
  readonly abortSignal?: AbortSignal;
  readonly customEngineRunner?: CustomAssetEngineRunner;
  readonly onEvent?: AssetExecutionEventHandler;
}

export interface CancelAssetRunOptions {
  readonly cancelledBy?: string;
  readonly reason?: string;
  readonly onEvent?: AssetExecutionEventHandler;
}

export interface ResumeAssetRunOptions {
  readonly approved: boolean;
  readonly approvedBy: string;
  readonly approvalReason?: string;
  readonly abortSignal?: AbortSignal;
  readonly customEngineRunner?: CustomAssetEngineRunner;
  readonly runtimeProperties?: Readonly<Record<string, string>>;
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly extraAllowedDomains?: readonly string[];
  readonly timeoutMs?: number;
  readonly jmeterBinary?: string;
  readonly k6Binary?: string;
  readonly onEvent?: AssetExecutionEventHandler;
}

export interface AssetExecutionPlan {
  readonly assetId: string;
  readonly applicationId: string;
  readonly assetVersion: string;
  readonly manifestChecksum: string;
  readonly engine: AssetEngineType;
  readonly scriptRelativePath: string;
  readonly profile: AssetWorkloadProfile;
  readonly environment: string;
  readonly targetUrl: string;
  readonly requiresApproval: boolean;
  readonly sanitizedRuntimeProperties: Record<string, string>;
  readonly sanitizedEnvOverrides: Record<string, string>;
}

export interface AssetExecutionResult {
  readonly run: AssetRunRecord;
  readonly plan: AssetExecutionPlan;
  readonly report: ConsolidatedPerformanceReport;
  readonly reportMarkdown: string;
}

export interface CustomAssetEngineRunnerParams {
  readonly engine: AssetEngineType;
  readonly scriptPath: string;
  readonly runDir: string;
  readonly runtimeProperties: Readonly<Record<string, string>>;
  readonly envOverrides: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface CustomAssetEngineRunnerResult {
  readonly engineVersion: string;
  readonly resultsContent: string;
  readonly engineLogContent: string;
}

export type CustomAssetEngineRunner = (
  params: CustomAssetEngineRunnerParams,
) => Promise<CustomAssetEngineRunnerResult>;

export interface PerformanceAssetExecutorDeps {
  readonly workspaceRoot: string;
  readonly policyEngine: PolicyEngine;
  readonly secretProvider: LocalSecretProvider;
  readonly assetRegistry?: PerformanceAssetRegistry;
  readonly auditLogger?: TamperEvidentAuditLogger;
  readonly jmeterBinary?: string;
  readonly k6Binary?: string;
  /** Optional custom engine runner hook for controlled tests */
  readonly customEngineRunner?: CustomAssetEngineRunner;
  /** Optional runtime event hook for bridging into RuntimeEventStream */
  readonly onEvent?: AssetExecutionEventHandler;
}

interface ActiveRunEntry {
  readonly controller: AbortController;
  readonly assetId: string;
  readonly runDir: string;
  cancelledBy?: string;
  cancellationReason?: string;
}

interface ResumeContextMetadata {
  readonly runId: string;
  readonly approvalRequestId?: string;
  readonly resumedAt: string;
  readonly resumedBy: string;
}

function mapProfileToTestType(profileName: WorkloadProfileName): PerformanceTestType {
  switch (profileName) {
    case 'stress':
      return 'stress';
    case 'spike':
      return 'spike';
    case 'endurance':
      return 'endurance';
    case 'smoke':
    case 'load':
    case 'custom':
    default:
      return 'load';
  }
}

function isSensitivePropertyKey(key: string): boolean {
  return (
    isSensitiveKey(key) || /^ape\.auth\./i.test(key) || /pass|secret|token|key|auth/i.test(key)
  );
}

function sanitizeKeyValueMap(input: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (isSensitivePropertyKey(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function toMetricsSummary(summary: ExecutionResultSummary): AssetRunMetricsSummary {
  return {
    samples: summary.totalRequests,
    failedSamples: summary.failedRequests,
    errorRate: summary.errorRatePct,
    minMs: summary.minMs,
    avgMs: summary.avgMs,
    p50Ms: summary.p50Ms,
    p90Ms: summary.p90Ms,
    p95Ms: summary.p95Ms,
    p99Ms: summary.p99Ms,
    maxMs: summary.maxMs,
    rps: summary.throughputRps,
    durationSeconds: summary.durationSeconds,
  };
}

/**
 * Hardened 20-step Performance Test Asset Executor (Agent O runtime engine).
 * Executes already-compiled JMX / k6 scripts directly with ZERO dependency on
 * ego(lite), Playwright, active recordings, Journey IR reconstruction, compilation,
 * or any AI provider.
 */
export class PerformanceAssetExecutor {
  private readonly workspaceRoot: string;
  private readonly policyEngine: PolicyEngine;
  private readonly secretProvider: LocalSecretProvider;
  private readonly registry: PerformanceAssetRegistry;
  private readonly auditLogger: TamperEvidentAuditLogger;
  private readonly runsBaseDir: string;
  private readonly defaultJMeterBinary: string;
  private readonly defaultK6Binary: string;
  private readonly customEngineRunner?: CustomAssetEngineRunner;
  private readonly onEvent?: AssetExecutionEventHandler;
  private readonly activeRuns = new Map<string, ActiveRunEntry>();

  public constructor(deps: PerformanceAssetExecutorDeps) {
    this.workspaceRoot = path.resolve(deps.workspaceRoot);
    this.policyEngine = deps.policyEngine;
    this.secretProvider = deps.secretProvider;
    this.registry = deps.assetRegistry ?? new PerformanceAssetRegistry(this.workspaceRoot);
    this.auditLogger = deps.auditLogger ?? new TamperEvidentAuditLogger(this.workspaceRoot);
    this.runsBaseDir = ensureSafeSubpath(this.workspaceRoot, 'artifacts', 'runs');
    this.defaultJMeterBinary =
      deps.jmeterBinary ?? (process.platform === 'win32' ? 'jmeter.bat' : 'jmeter');
    this.defaultK6Binary = deps.k6Binary ?? 'k6';
    if (deps.customEngineRunner) {
      this.customEngineRunner = deps.customEngineRunner;
    }
    if (deps.onEvent) {
      this.onEvent = deps.onEvent;
    }
  }

  public getRegistry(): PerformanceAssetRegistry {
    return this.registry;
  }

  private emitEvent(event: AssetExecutionEvent, requestHandler?: AssetExecutionEventHandler): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Event listener errors must never break execution
    }
    if (requestHandler && requestHandler !== this.onEvent) {
      try {
        requestHandler(event);
      } catch {
        // Event listener errors must never break execution
      }
    }
  }

  public async executeAsset(request: ExecuteAssetRequest): Promise<AssetExecutionResult> {
    return this.executeAssetInternal(request);
  }

  private async executeAssetInternal(
    request: ExecuteAssetRequest,
    resumeContext?: ResumeContextMetadata,
  ): Promise<AssetExecutionResult> {
    const startedMs = Date.now();
    const startedAt = new Date().toISOString();

    // Step 1 & 2: Resolve assetId & version, read manifest
    const loaded: LoadedPerformanceAsset = await this.registry.getAsset(
      request.assetId,
      request.version,
    );
    const { manifest, versionDir } = loaded;

    // Step 3: Enforce Lifecycle Gate (canonical 7-state lifecycle)
    const canonicalStatus = normalizeAssetStatus(manifest.lifecycleState ?? manifest.status);
    if (canonicalStatus === 'DEPRECATED') {
      throw new PolicyViolationError({
        rule: 'asset_deprecated',
        message: `Asset "${manifest.assetId}@${manifest.version}" is deprecated and cannot be executed (${manifest.deprecationReason ?? 'no reason provided'}).`,
        details: { assetId: manifest.assetId, version: manifest.version, status: canonicalStatus },
      });
    }
    if (canonicalStatus === 'BLOCKED') {
      throw new PolicyViolationError({
        rule: 'asset_blocked',
        message: `Asset "${manifest.assetId}@${manifest.version}" is blocked by security/lifecycle policy and cannot be executed.`,
        details: { assetId: manifest.assetId, version: manifest.version, status: canonicalStatus },
      });
    }
    if (canonicalStatus === 'IMPORTED') {
      throw new PolicyViolationError({
        rule: 'asset_import_approval_required',
        requiresApproval: true,
        message: `Imported asset "${manifest.assetId}@${manifest.version}" is awaiting import approval and validation before execution.`,
        details: { assetId: manifest.assetId, version: manifest.version, status: canonicalStatus },
      });
    }
    if (canonicalStatus === 'DRAFT' || canonicalStatus === 'VALIDATING') {
      throw new PolicyViolationError({
        rule: 'asset_not_executable_lifecycle',
        message: `Asset "${manifest.assetId}@${manifest.version}" has lifecycle status "${canonicalStatus}" and must be VALIDATED or ACTIVE before execution.`,
        details: { assetId: manifest.assetId, version: manifest.version, status: canonicalStatus },
      });
    }

    // Step 4: Enforce Import Approval Gate for user-imported assets
    const isUserImported =
      manifest.provenance.source === 'imported' || manifest.origin === 'user-imported';
    if (isUserImported) {
      const hasImportMetadata = manifest.importMetadata !== undefined;
      const explicitlyImportApproved =
        manifest.importMetadata?.importApproved === true ||
        Boolean(manifest.provenance.importApprovedBy);
      const legacyValidatedImported =
        !hasImportMetadata &&
        (canonicalStatus === 'VALIDATED' || canonicalStatus === 'ACTIVE') &&
        manifest.validation.scriptInspectionPassed === true;

      if (!explicitlyImportApproved && !legacyValidatedImported) {
        throw new PolicyViolationError({
          rule: 'asset_import_approval_required',
          requiresApproval: true,
          message: `User-imported asset "${manifest.assetId}@${manifest.version}" requires explicit import approval (importMetadata.importApproved=true) before execution.`,
          details: {
            assetId: manifest.assetId,
            version: manifest.version,
            source: manifest.provenance.source,
            origin: manifest.origin ?? 'user-imported',
          },
        });
      }
    }

    // Step 5: Verify manifest, script & dependency checksums, required files, and untrusted script inspection gate
    const integrity = await this.registry.validateAssetIntegrity(manifest.assetId, request.version);
    if (!integrity.valid) {
      throw new PolicyViolationError({
        rule: 'asset_integrity_failed',
        message: `Asset integrity verification failed for "${manifest.assetId}@${manifest.version}": ${integrity.errors.join('; ')}`,
        details: {
          assetId: manifest.assetId,
          version: manifest.version,
          errors: integrity.errors,
        },
      });
    }

    // Step 6: Verify engine compatibility
    const engine: AssetEngineType = request.engine ?? manifest.engines[0] ?? 'jmeter';
    const scriptEntry = manifest.scripts.find((s) => s.engine === engine);
    if (!scriptEntry) {
      throw new ValidationError(
        `Asset "${manifest.assetId}@${manifest.version}" does not include a script for engine "${engine}". Available engines: ${manifest.engines.join(', ')}`,
      );
    }
    const scriptAbsPath = ensureSafeSubpath(versionDir, scriptEntry.relativePath);

    // Step 7: Resolve workload profile
    const requestedProfileName = request.profile ?? 'smoke';
    const baseProfile = loaded.profiles[requestedProfileName];
    if (!baseProfile && !request.customProfile) {
      throw new ValidationError(
        `Workload profile "${requestedProfileName}" not found for asset "${manifest.assetId}@${manifest.version}". Available profiles: ${Object.keys(loaded.profiles).join(', ')}`,
      );
    }
    const resolvedProfile: AssetWorkloadProfile = AssetWorkloadProfileSchema.parse({
      ...(baseProfile ?? {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        name: 'custom',
        description: 'Custom runtime workload profile',
        vus: 1,
        rampUpSeconds: 1,
        durationSeconds: 0,
        iterations: 1,
        thinkTimeMs: 50,
        thinkTimeJitterMs: 10,
        requiresApproval: true,
        runtimeProperties: {},
        envOverrides: {},
      }),
      ...(request.customProfile ?? {}),
    });

    // Step 8: Resolve target environment & URL
    const envName = request.environment ?? manifest.target.defaultEnvironment;
    const envConfig = manifest.target.environments[envName];
    if (!envConfig) {
      throw new ValidationError(
        `Environment "${envName}" is not defined in asset "${manifest.assetId}@${manifest.version}". Available: ${Object.keys(manifest.target.environments).join(', ')}`,
      );
    }
    const targetUrl = request.targetUrlOverride ?? envConfig.baseUrl;
    const sanitizedTargetUrl = redactUrl(targetUrl).value;
    const parsedTargetUrl = new URL(targetUrl);

    // Step 9: Target URL authorization + Async DNS-rebinding SSRF check (NO hostname self-allowlisting!)
    const authorizedExtraDomains = request.extraAllowedDomains
      ? Array.from(new Set(request.extraAllowedDomains))
      : [];
    const isApproved = Boolean(
      request.approve && request.approvedBy && request.approvedBy.trim().length > 0,
    );
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: targetUrl,
      method: 'GET',
      ...(isApproved && request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(authorizedExtraDomains.length > 0 ? { extraAllowedDomains: authorizedExtraDomains } : {}),
    });

    // Step 10: Validate replay evidence & freshness for non-smoke workloads
    const isLoadOrHigher =
      resolvedProfile.name !== 'smoke' ||
      resolvedProfile.vus > 1 ||
      envName.toLowerCase() === 'production';

    if (isLoadOrHigher) {
      if (!manifest.validation.replayVerified) {
        throw new PolicyViolationError({
          rule: 'replay_evidence_required',
          message: `Cannot execute "${resolvedProfile.name}" profile on asset "${manifest.assetId}@${manifest.version}": passing replay validation evidence is required.`,
          details: {
            assetId: manifest.assetId,
            version: manifest.version,
            profile: resolvedProfile.name,
          },
        });
      }
      if (manifest.validation.replayVerifiedAt) {
        const ageHours =
          (Date.now() - Date.parse(manifest.validation.replayVerifiedAt)) / (1000 * 60 * 60);
        if (ageHours > manifest.validation.maxReplayAgeHours) {
          throw new PolicyViolationError({
            rule: 'replay_evidence_stale',
            message: `Cannot execute "${resolvedProfile.name}" profile on asset "${manifest.assetId}@${manifest.version}": replay evidence is stale (${ageHours.toFixed(1)}h > ${manifest.validation.maxReplayAgeHours}h).`,
            details: {
              assetId: manifest.assetId,
              ageHours,
              maxReplayAgeHours: manifest.validation.maxReplayAgeHours,
            },
          });
        }
      }
    }

    // Step 11: Resolve credentials via LocalSecretProvider vault references (ephemeral only!)
    const ephemeralSecrets: Record<string, string> = {};
    if (envConfig.authVaultRef) {
      const secretKeys = [
        `${envConfig.authVaultRef}.username`,
        `${envConfig.authVaultRef}.password`,
        envConfig.authVaultRef,
      ];
      for (const sk of secretKeys) {
        const vaultHandle = await this.secretProvider.resolveRef({
          name: sk,
          description: `Asset runtime credential ${sk}`,
          source: 'local_vault_ref',
          key: sk,
          required: false,
        });
        let val = vaultHandle.revealForTransportOnly();
        if (!val) {
          const envKey = sk.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
          const envHandle = await this.secretProvider.resolveRef({
            name: envKey,
            description: `Asset runtime credential env fallback ${envKey}`,
            source: 'env',
            key: envKey,
            required: false,
          });
          val = envHandle.revealForTransportOnly();
        }
        if (val) {
          if (sk.endsWith('.username')) {
            ephemeralSecrets['ape.auth.username'] = val;
          } else if (sk.endsWith('.password')) {
            ephemeralSecrets['ape.auth.password'] = val;
          } else {
            ephemeralSecrets['ape.auth.token'] = val;
          }
        }
      }
    }

    // Build runtime properties (JMeter -J for safe props, -q 0o600 temp file for sensitive props) & env overrides (k6 __ENV)
    const protocol = parsedTargetUrl.protocol.replace(':', '');
    const host = parsedTargetUrl.hostname;
    const port = parsedTargetUrl.port || (protocol === 'https' ? '443' : '80');
    const useScheduler = resolvedProfile.durationSeconds > 0 && !resolvedProfile.iterations;
    const loops = useScheduler ? -1 : (resolvedProfile.iterations ?? 1);

    const runtimeProperties: Record<string, string> = {
      'ape.vu': String(resolvedProfile.vus),
      'ape.rampUpSeconds': String(resolvedProfile.rampUpSeconds),
      'ape.loops': String(loops),
      'ape.scheduler': useScheduler ? 'true' : 'false',
      'ape.durationSeconds': String(resolvedProfile.durationSeconds),
      'ape.thinkTimeMs': String(resolvedProfile.thinkTimeMs),
      'ape.thinkTimeJitterMs': String(resolvedProfile.thinkTimeJitterMs),
      'ape.base.protocol': protocol,
      'ape.base.host': host,
      'ape.base.port': port,
      ...resolvedProfile.runtimeProperties,
      ...ephemeralSecrets,
      ...(request.runtimeProperties ?? {}),
    };

    const envOverrides: Record<string, string> = {
      APE_BASE_URL: targetUrl,
      APE_VUS: String(resolvedProfile.vus),
      APE_THINK_TIME_MS: String(resolvedProfile.thinkTimeMs),
      ...(resolvedProfile.iterations
        ? { APE_ITERATIONS: String(resolvedProfile.vus * resolvedProfile.iterations) }
        : {}),
      ...(resolvedProfile.durationSeconds > 0
        ? { APE_DURATION: `${resolvedProfile.durationSeconds}s` }
        : {}),
      ...(resolvedProfile.rampUpSeconds > 0
        ? { APE_RAMP_UP: `${resolvedProfile.rampUpSeconds}s` }
        : {}),
      ...(resolvedProfile.stages && resolvedProfile.stages.length > 0
        ? { APE_STAGES: JSON.stringify(resolvedProfile.stages) }
        : {}),
      ...(ephemeralSecrets['ape.auth.username']
        ? { APE_AUTH_USERNAME: ephemeralSecrets['ape.auth.username'] }
        : {}),
      ...(ephemeralSecrets['ape.auth.password']
        ? { APE_AUTH_PASSWORD: ephemeralSecrets['ape.auth.password'] }
        : {}),
      ...(ephemeralSecrets['ape.auth.token']
        ? { APE_AUTH_TOKEN: ephemeralSecrets['ape.auth.token'] }
        : {}),
      ...resolvedProfile.envOverrides,
      ...(request.envOverrides ?? {}),
    };

    // Step 12: Build structured execution plan (sanitized)
    const requiresApproval =
      resolvedProfile.requiresApproval ||
      resolvedProfile.name === 'load' ||
      resolvedProfile.name === 'stress' ||
      resolvedProfile.name === 'spike' ||
      resolvedProfile.name === 'endurance' ||
      isUserImported ||
      manifest.requiresApproval === true ||
      envName.toLowerCase() === 'production';

    const plan: AssetExecutionPlan = {
      assetId: manifest.assetId,
      applicationId: manifest.applicationId,
      assetVersion: manifest.version,
      manifestChecksum: manifest.manifestChecksum,
      engine,
      scriptRelativePath: scriptEntry.relativePath,
      profile: resolvedProfile,
      environment: envName,
      targetUrl: sanitizedTargetUrl,
      requiresApproval,
      sanitizedRuntimeProperties: sanitizeKeyValueMap(runtimeProperties),
      sanitizedEnvOverrides: sanitizeKeyValueMap(envOverrides),
    };

    const sanitizedExecutionConfig = redactUnknownValue({
      profile: resolvedProfile.name,
      vus: resolvedProfile.vus,
      rampUpSeconds: resolvedProfile.rampUpSeconds,
      durationSeconds: resolvedProfile.durationSeconds,
      iterations: resolvedProfile.iterations ?? null,
      engine,
      environment: envName,
      targetUrl: sanitizedTargetUrl,
      runtimeProperties: plan.sanitizedRuntimeProperties,
      envOverrides: plan.sanitizedEnvOverrides,
    }).value as Record<string, unknown>;
    assertNoRawSecretsInSerializedData(
      sanitizedExecutionConfig,
      `asset-config:${manifest.assetId}`,
    );

    const runId =
      resumeContext?.runId ?? `run-${manifest.assetId}-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const runDir = ensureSafeSubpath(this.runsBaseDir, manifest.assetId, runId);
    const reportDir = ensureSafeSubpath(runDir, 'report');
    const resultsFileName = engine === 'jmeter' ? 'results.jtl' : 'results.json';
    const resultsPath = ensureSafeSubpath(runDir, resultsFileName);
    const engineLogPath = ensureSafeSubpath(runDir, 'engine.log');
    const reportJsonPath = ensureSafeSubpath(runDir, 'report.json');
    const reportMarkdownPath = ensureSafeSubpath(runDir, 'report.md');
    const reportSummaryJsonPath = ensureSafeSubpath(reportDir, 'summary.json');
    const reportSummaryMdPath = ensureSafeSubpath(reportDir, 'summary.md');
    const perfAnalysisPath = ensureSafeSubpath(reportDir, 'performance-analysis.json');
    const baselineComparisonPath = ensureSafeSubpath(reportDir, 'baseline-comparison.json');
    const manifestSnapshotPath = ensureSafeSubpath(runDir, 'manifest-snapshot.json');
    const selectedProfilePath = ensureSafeSubpath(runDir, 'selected-profile.json');
    const executionConfigPath = ensureSafeSubpath(runDir, 'execution-config.json');
    const executionJsonPath = ensureSafeSubpath(runDir, 'execution.json');
    const checksumsJsonPath = ensureSafeSubpath(runDir, 'checksums.json');
    const checkpointJsonPath = ensureSafeSubpath(runDir, 'checkpoint.json');

    // Step 13: Enforce approval gate (fail-closed) + persist resumable checkpoint
    if (requiresApproval && !isApproved) {
      await mkdir(runDir, { recursive: true });
      const approvalRequestId = `apr-${randomUUID().slice(0, 10)}`;

      const manifestSnapshotSerialized = `${JSON.stringify(manifest, null, 2)}\n`;
      const selectedProfileSerialized = `${JSON.stringify(resolvedProfile, null, 2)}\n`;
      const executionConfigSerialized = `${JSON.stringify(sanitizedExecutionConfig, null, 2)}\n`;

      await atomicWriteFile(manifestSnapshotPath, manifestSnapshotSerialized);
      await atomicWriteFile(selectedProfilePath, selectedProfileSerialized);
      await atomicWriteFile(executionConfigPath, executionConfigSerialized);

      const checkpoint: AssetRunCheckpoint = AssetRunCheckpointSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        checkpointId: `chk-${randomUUID().slice(0, 10)}`,
        runId,
        approvalRequestId,
        assetId: manifest.assetId,
        applicationId: manifest.applicationId,
        assetVersion: manifest.version,
        manifestChecksum: manifest.manifestChecksum,
        engine,
        profile: resolvedProfile,
        environment: envName,
        targetUrl: sanitizedTargetUrl,
        sanitizedRuntimeProperties: plan.sanitizedRuntimeProperties,
        sanitizedEnvOverrides: plan.sanitizedEnvOverrides,
        status: 'awaiting_approval',
        createdAt: startedAt,
        updatedAt: startedAt,
      });
      assertNoRawSecretsInSerializedData(checkpoint, `asset-checkpoint:${runId}`);
      const checkpointSerialized = `${JSON.stringify(checkpoint, null, 2)}\n`;
      await atomicWriteFile(checkpointJsonPath, checkpointSerialized);

      const awaitingChecksums: Record<string, string> = {
        'manifest-snapshot.json': sha256(manifestSnapshotSerialized),
        'selected-profile.json': sha256(selectedProfileSerialized),
        'execution-config.json': sha256(executionConfigSerialized),
        'checkpoint.json': sha256(checkpointSerialized),
      };

      const awaitingRecord: AssetRunRecord = AssetRunRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        runId,
        assetId: manifest.assetId,
        applicationId: manifest.applicationId,
        assetVersion: manifest.version,
        manifestChecksum: manifest.manifestChecksum,
        scriptChecksum: scriptEntry.sha256,
        engine,
        engineVersion: engine === 'jmeter' ? 'Apache JMeter' : 'k6',
        profile: resolvedProfile,
        environment: envName,
        targetUrl: sanitizedTargetUrl,
        sanitizedExecutionConfig,
        approvalReference: {
          approved: false,
        },
        approvalRequestId,
        status: 'awaiting_approval',
        startedAt,
        durationMs: 0,
        artifacts: {
          resultsPath,
          engineLogPath,
          reportJsonPath: reportSummaryJsonPath,
          reportMarkdownPath: reportSummaryMdPath,
          executionJsonPath,
          checksumsJsonPath,
        },
        artifactChecksumsPath: checksumsJsonPath,
        artifactChecksums: awaitingChecksums,
        executionIndependence: {
          browserSessionUsed: false,
          recordingActive: false,
          egoLiteInvoked: false,
          journeyReconstructed: false,
          aiProviderRequired: false,
        },
      });
      assertNoRawSecretsInSerializedData(awaitingRecord, `asset-run:${runId}`);
      const awaitingSerialized = `${JSON.stringify(awaitingRecord, null, 2)}\n`;
      await atomicWriteFile(executionJsonPath, awaitingSerialized);
      await atomicWriteJson(checksumsJsonPath, {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        runId,
        assetId: manifest.assetId,
        assetVersion: manifest.version,
        checksums: {
          ...awaitingChecksums,
          'execution.json': sha256(awaitingSerialized),
        },
      });

      await this.auditLogger
        .record({
          actor: request.approvedBy ?? 'unapproved-caller',
          action: 'asset.execute.blocked_approval',
          resource: `asset:${manifest.assetId}@${manifest.version}`,
          outcome: 'denied',
          details: {
            runId,
            approvalRequestId,
            profile: resolvedProfile.name,
            environment: envName,
            engine,
            status: 'awaiting_approval',
          },
        })
        .catch(() => undefined);

      this.emitEvent(
        {
          type: 'asset_approval_required',
          summary: `Asset "${manifest.assetId}@${manifest.version}" (${resolvedProfile.name}) paused awaiting operator approval (runId=${runId})`,
          data: {
            runId,
            approvalRequestId,
            assetId: manifest.assetId,
            version: manifest.version,
            profile: resolvedProfile.name,
            engine,
            environment: envName,
            targetUrl: sanitizedTargetUrl,
          },
        },
        request.onEvent,
      );

      throw new PolicyViolationError({
        rule: 'approval_required',
        requiresApproval: true,
        message: `Execution of asset "${manifest.assetId}@${manifest.version}" with profile "${resolvedProfile.name}" (env=${envName}) requires explicit operator approval (--approve --approved-by <actor>). Resume with: ape asset resume ${runId} --approve --approved-by <actor>`,
        details: {
          status: 'awaiting_approval',
          runId,
          approvalRequestId,
          assetId: manifest.assetId,
          version: manifest.version,
          profile: resolvedProfile.name,
          environment: envName,
        },
      });
    }

    // Step 14: Validate load-test safety bounds via PolicyEngine (NO hostname self-allowlisting!)
    const effectiveDurationSec = Math.max(
      1,
      resolvedProfile.durationSeconds ||
        resolvedProfile.rampUpSeconds + (resolvedProfile.iterations ?? 1) * 5,
    );
    this.policyEngine.assertLoadTestWithinSafetyBounds({
      targetUrl,
      environment: envName,
      testType: mapProfileToTestType(resolvedProfile.name),
      peakVus: resolvedProfile.vus,
      ...(resolvedProfile.targetRps ? { peakRps: resolvedProfile.targetRps } : {}),
      durationSeconds: effectiveDurationSec,
      ...(isApproved && request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(authorizedExtraDomains.length > 0 ? { extraAllowedDomains: authorizedExtraDomains } : {}),
    });

    // Record approval in tamper-evident audit log
    let auditEntryId: string | undefined;
    if (isApproved && request.approvedBy) {
      const entry = await this.auditLogger.record({
        actor: request.approvedBy,
        action: 'asset.execute.approved',
        resource: `asset:${manifest.assetId}@${manifest.version}`,
        outcome: 'allowed',
        details: {
          runId,
          profile: resolvedProfile.name,
          environment: envName,
          engine,
          reason: request.approvalReason ?? 'Explicit operator approval',
        },
      });
      auditEntryId = entry.entryHash;
    }

    // Step 15: Initialize run directory & persist sanitized pre-execution snapshots
    await mkdir(reportDir, { recursive: true });
    const manifestSnapshotSerialized = `${JSON.stringify(manifest, null, 2)}\n`;
    const selectedProfileSerialized = `${JSON.stringify(resolvedProfile, null, 2)}\n`;
    const executionConfigSerialized = `${JSON.stringify(sanitizedExecutionConfig, null, 2)}\n`;
    await atomicWriteFile(manifestSnapshotPath, manifestSnapshotSerialized);
    await atomicWriteFile(selectedProfilePath, selectedProfileSerialized);
    await atomicWriteFile(executionConfigPath, executionConfigSerialized);

    const baseArtifactChecksums: Record<string, string> = {
      'manifest-snapshot.json': sha256(manifestSnapshotSerialized),
      'selected-profile.json': sha256(selectedProfileSerialized),
      'execution-config.json': sha256(executionConfigSerialized),
    };

    const approvalReference = {
      approved: isApproved,
      ...(isApproved && request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(isApproved ? { approvedAt: startedAt } : {}),
      ...(request.approvalReason ? { reason: request.approvalReason } : {}),
      ...(auditEntryId ? { auditEntryId } : {}),
    };

    const initialRunningRecord: AssetRunRecord = AssetRunRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      assetId: manifest.assetId,
      applicationId: manifest.applicationId,
      assetVersion: manifest.version,
      manifestChecksum: manifest.manifestChecksum,
      scriptChecksum: scriptEntry.sha256,
      engine,
      engineVersion: engine === 'jmeter' ? 'Apache JMeter' : 'k6',
      profile: resolvedProfile,
      environment: envName,
      targetUrl: sanitizedTargetUrl,
      sanitizedExecutionConfig,
      approvalReference,
      ...(resumeContext?.approvalRequestId
        ? { approvalRequestId: resumeContext.approvalRequestId }
        : {}),
      ...(resumeContext
        ? { resumedAt: resumeContext.resumedAt, resumedBy: resumeContext.resumedBy }
        : {}),
      status: 'running',
      startedAt,
      durationMs: 0,
      artifacts: {
        resultsPath,
        engineLogPath,
        reportJsonPath: reportSummaryJsonPath,
        reportMarkdownPath: reportSummaryMdPath,
        executionJsonPath,
        checksumsJsonPath,
      },
      artifactChecksumsPath: checksumsJsonPath,
      artifactChecksums: baseArtifactChecksums,
      executionIndependence: {
        browserSessionUsed: false,
        recordingActive: false,
        egoLiteInvoked: false,
        journeyReconstructed: false,
        aiProviderRequired: false,
      },
    });
    assertNoRawSecretsInSerializedData(initialRunningRecord, `asset-run:${runId}`);
    await atomicWriteJson(executionJsonPath, initialRunningRecord);

    const timeoutMs = request.timeoutMs ?? 120_000;
    const controller = new AbortController();
    const activeEntry: ActiveRunEntry = {
      controller,
      assetId: manifest.assetId,
      runDir,
    };
    this.activeRuns.set(runId, activeEntry);

    let onExternalAbort: (() => void) | undefined;
    if (request.abortSignal) {
      if (request.abortSignal.aborted) {
        controller.abort(request.abortSignal.reason);
      } else {
        onExternalAbort = () => controller.abort(request.abortSignal?.reason);
        request.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    this.emitEvent(
      {
        type: 'asset_execution_started',
        summary: `Started execution of asset "${manifest.assetId}@${manifest.version}" (${engine}, profile=${resolvedProfile.name})`,
        data: {
          runId,
          assetId: manifest.assetId,
          version: manifest.version,
          engine,
          profile: resolvedProfile.name,
          environment: envName,
          targetUrl: sanitizedTargetUrl,
        },
      },
      request.onEvent,
    );

    const collectedLogLines: string[] = [];
    const knownSecretsToRedact = [
      ...Object.values(ephemeralSecrets),
      ...Object.entries(request.runtimeProperties ?? {})
        .filter(([k]) => isSensitivePropertyKey(k))
        .map(([, v]) => v),
      ...Object.entries(request.envOverrides ?? {})
        .filter(([k]) => isSensitivePropertyKey(k))
        .map(([, v]) => v),
    ].filter((v) => v.length >= 4);

    const effectiveCustomRunner = request.customEngineRunner ?? this.customEngineRunner;
    let engineVersion = engine === 'jmeter' ? 'Apache JMeter' : 'k6';
    let parsedSummary: ExecutionResultSummary;

    try {
      // Step 16: Engine availability & version preflight (when not using customEngineRunner)
      if (!effectiveCustomRunner) {
        const binary =
          engine === 'jmeter'
            ? (request.jmeterBinary ?? this.defaultJMeterBinary)
            : (request.k6Binary ?? this.defaultK6Binary);
        const probe = await probeLocalEngineAvailability(engine, binary, runDir);
        if (!probe.available) {
          throw new ApeError({
            code: 'INTEGRATION_UNAVAILABLE',
            message:
              probe.error ??
              `Required load engine "${engine}" binary "${binary}" is unavailable in PATH.`,
            details: { engine, binary, assetId: manifest.assetId, runId },
          });
        }
        if (probe.engineVersion) {
          engineVersion = probe.engineVersion;
        }
        this.emitEvent(
          {
            type: 'asset_execution_progress',
            summary: `Preflight verified ${engineVersion}`,
            data: { runId, engine, engineVersion, progressPct: 10 },
          },
          request.onEvent,
        );
      }

      // Step 17: Execute existing JMX or k6 script directly & collect output
      if (controller.signal.aborted) {
        throw new ApeError({ code: 'EXECUTION_CANCELLED', message: 'Asset execution cancelled' });
      }

      if (effectiveCustomRunner) {
        const customRes = await effectiveCustomRunner({
          engine,
          scriptPath: scriptAbsPath,
          runDir,
          runtimeProperties,
          envOverrides,
          timeoutMs,
          signal: controller.signal,
        });
        engineVersion = customRes.engineVersion;
        await atomicWriteFile(resultsPath, customRes.resultsContent);
        await atomicWriteFile(
          engineLogPath,
          redactSensitiveText(customRes.engineLogContent, knownSecretsToRedact).value,
        );
        parsedSummary =
          engine === 'jmeter'
            ? parseJMeterJtl(customRes.resultsContent)
            : parseK6JsonResults(customRes.resultsContent);
      } else if (engine === 'jmeter') {
        const adapter = new LocalJMeterExecutionAdapter(
          request.jmeterBinary ?? this.defaultJMeterBinary,
        );
        const adapterRes = await adapter.execute({
          runId,
          applicationId: manifest.applicationId,
          engine: 'jmeter',
          scriptPath: scriptAbsPath,
          runArtifactsDir: runDir,
          timeoutMs,
          signal: controller.signal,
          runtimeProperties,
          onStreamLine: (line) => {
            collectedLogLines.push(redactSensitiveText(line, knownSecretsToRedact).value);
          },
          onCheckpoint: async (progressPct, samplesObserved, note) => {
            this.emitEvent(
              {
                type: 'asset_execution_progress',
                summary: note,
                data: { runId, engine, progressPct, samplesObserved },
              },
              request.onEvent,
            );
          },
        });
        engineVersion = adapterRes.engineVersion ?? engineVersion;
        parsedSummary = adapterRes.resultSummary;
        const jtlContent = await readFile(adapterRes.rawResultFile, 'utf8');
        await atomicWriteFile(resultsPath, jtlContent);
        const redactedJmeterLog =
          (await safeReadText(ensureSafeSubpath(runDir, 'jmeter.log'))) ??
          collectedLogLines.join('\n');
        await atomicWriteFile(
          engineLogPath,
          redactSensitiveText(redactedJmeterLog, knownSecretsToRedact).value,
        );
      } else {
        const adapter = new LocalK6ExecutionAdapter(request.k6Binary ?? this.defaultK6Binary);
        const adapterRes = await adapter.execute({
          runId,
          applicationId: manifest.applicationId,
          engine: 'k6',
          scriptPath: scriptAbsPath,
          runArtifactsDir: runDir,
          timeoutMs,
          signal: controller.signal,
          ephemeralEnv: envOverrides,
          onStreamLine: (line) => {
            collectedLogLines.push(redactSensitiveText(line, knownSecretsToRedact).value);
          },
          onCheckpoint: async (progressPct, samplesObserved, note) => {
            this.emitEvent(
              {
                type: 'asset_execution_progress',
                summary: note,
                data: { runId, engine, progressPct, samplesObserved },
              },
              request.onEvent,
            );
          },
        });
        engineVersion = adapterRes.engineVersion ?? engineVersion;
        parsedSummary = adapterRes.resultSummary;
        const k6Content = await readFile(adapterRes.rawResultFile, 'utf8');
        await atomicWriteFile(resultsPath, k6Content);
        await atomicWriteFile(
          engineLogPath,
          redactSensitiveText(
            collectedLogLines.join('\n') || 'k6 execution completed',
            knownSecretsToRedact,
          ).value,
        );
      }
    } catch (err) {
      const completedAt = new Date().toISOString();
      const durationMs = Math.max(1, Date.now() - startedMs);
      const isCancelled =
        (err instanceof ApeError && err.code === 'EXECUTION_CANCELLED') ||
        controller.signal.aborted;
      const rawErrMsg = err instanceof Error ? err.message : String(err);
      const safeErrMsg = redactSensitiveText(rawErrMsg, knownSecretsToRedact).value;

      const logContent = redactSensitiveText(
        collectedLogLines.length > 0 ? collectedLogLines.join('\n') : safeErrMsg,
        knownSecretsToRedact,
      ).value;
      await atomicWriteFile(engineLogPath, `${logContent}\n`);

      const terminalChecksums: Record<string, string> = {
        ...baseArtifactChecksums,
        'engine.log': sha256(`${logContent}\n`),
      };

      const terminalRecord: AssetRunRecord = AssetRunRecordSchema.parse({
        ...initialRunningRecord,
        engineVersion,
        status: isCancelled ? 'cancelled' : 'failed',
        completedAt,
        durationMs,
        ...(isCancelled
          ? {
              cancelledAt: completedAt,
              cancelledBy: activeEntry.cancelledBy ?? 'operator',
              cancellationReason: activeEntry.cancellationReason ?? safeErrMsg,
            }
          : { errorMessage: safeErrMsg }),
        artifactChecksums: terminalChecksums,
      });
      assertNoRawSecretsInSerializedData(terminalRecord, `asset-run:${runId}`);
      const terminalSerialized = `${JSON.stringify(terminalRecord, null, 2)}\n`;
      await atomicWriteFile(executionJsonPath, terminalSerialized);
      await atomicWriteJson(checksumsJsonPath, {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        runId,
        assetId: manifest.assetId,
        assetVersion: manifest.version,
        checksums: {
          ...terminalChecksums,
          'execution.json': sha256(terminalSerialized),
        },
      });

      this.emitEvent(
        {
          type: isCancelled ? 'asset_execution_cancelled' : 'asset_execution_failed',
          summary: isCancelled
            ? `Asset run "${runId}" cancelled: ${activeEntry.cancellationReason ?? safeErrMsg}`
            : `Asset run "${runId}" failed: ${safeErrMsg}`,
          data: {
            runId,
            assetId: manifest.assetId,
            version: manifest.version,
            engine,
            error: safeErrMsg,
          },
        },
        request.onEvent,
      );

      if (isCancelled && !(err instanceof ApeError && err.code === 'EXECUTION_CANCELLED')) {
        throw new ApeError({
          code: 'EXECUTION_CANCELLED',
          message: activeEntry.cancellationReason ?? 'Asset execution cancelled',
          details: { runId, assetId: manifest.assetId },
        });
      }
      throw err;
    } finally {
      if (onExternalAbort && request.abortSignal) {
        request.abortSignal.removeEventListener('abort', onExternalAbort);
      }
      this.activeRuns.delete(runId);
    }

    // Step 18: Compare against previous completed baseline run for this asset
    const baselineComparison = await this.computeBaselineComparison(
      manifest.assetId,
      manifest.applicationId,
      runId,
      parsedSummary,
    );

    // Step 19: Generate consolidated report & complete artifact tree
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(1, Date.now() - startedMs);

    const syntheticExecRun = ExecutionRunRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      applicationId: manifest.applicationId,
      environment: envName,
      engine,
      executionMode: engine === 'jmeter' ? 'local_jmeter' : 'local_k6',
      testType: mapProfileToTestType(resolvedProfile.name),
      scriptPath: scriptAbsPath,
      scriptSha256: scriptEntry.sha256,
      targetUrl: sanitizedTargetUrl,
      status: 'completed',
      peakVus: resolvedProfile.vus,
      durationSeconds: effectiveDurationSec,
      timeoutMs,
      approvedBy: isApproved && request.approvedBy ? request.approvedBy : 'smoke-policy-allowed',
      approval: {
        approved: isApproved,
        ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
        ...(isApproved ? { approvedAt: startedAt } : {}),
      },
      createdAt: startedAt,
      updatedAt: completedAt,
      startedAt,
      completedAt,
      engineVersion,
      resultSummary: parsedSummary,
      artifacts: [],
      evidence: [],
    });

    const report = buildConsolidatedPerformanceReport({
      applicationId: manifest.applicationId,
      executionRun: syntheticExecRun,
      additionalLimitations: [
        `Executed reusable performance asset "${manifest.assetId}@${manifest.version}" directly without browser, ego(lite), recording, or AI provider dependency.`,
      ],
      knownSecrets: knownSecretsToRedact,
    });
    const reportMarkdown = renderConsolidatedReportMarkdown(report);
    const metricsSummary = toMetricsSummary(parsedSummary);

    const performanceAnalysisPayload = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      assetId: manifest.assetId,
      assetVersion: manifest.version,
      engine,
      engineVersion,
      profile: resolvedProfile.name,
      generatedAt: completedAt,
      metricsSummary,
      perEndpoint: parsedSummary.perEndpoint,
      slaEvaluation: parsedSummary.slaEvaluation ?? null,
      recommendations: report.recommendations,
      limitations: report.limitations,
    };

    const reportJsonSerialized = `${JSON.stringify(report, null, 2)}\n`;
    const perfAnalysisSerialized = `${JSON.stringify(performanceAnalysisPayload, null, 2)}\n`;
    const baselineComparisonSerialized = `${JSON.stringify(baselineComparison, null, 2)}\n`;

    // Write canonical report/* files and top-level report.json / report.md
    await atomicWriteFile(reportSummaryJsonPath, reportJsonSerialized);
    await atomicWriteFile(reportSummaryMdPath, reportMarkdown);
    await atomicWriteFile(perfAnalysisPath, perfAnalysisSerialized);
    await atomicWriteFile(baselineComparisonPath, baselineComparisonSerialized);
    await atomicWriteFile(reportJsonPath, reportJsonSerialized);
    await atomicWriteFile(reportMarkdownPath, reportMarkdown);

    // Step 20: Compute checksums for every run artifact and persist immutable execution.json & checksums.json
    const resultsBytes = await readFile(resultsPath);
    const engineLogBytes = await readFile(engineLogPath);
    const artifactChecksums: Record<string, string> = {
      ...baseArtifactChecksums,
      [resultsFileName]: sha256(resultsBytes),
      'engine.log': sha256(engineLogBytes),
      'report.json': sha256(reportJsonSerialized),
      'report.md': sha256(reportMarkdown),
      'report/summary.json': sha256(reportJsonSerialized),
      'report/summary.md': sha256(reportMarkdown),
      'report/performance-analysis.json': sha256(perfAnalysisSerialized),
      'report/baseline-comparison.json': sha256(baselineComparisonSerialized),
    };

    const runRecord: AssetRunRecord = AssetRunRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      assetId: manifest.assetId,
      applicationId: manifest.applicationId,
      assetVersion: manifest.version,
      manifestChecksum: manifest.manifestChecksum,
      scriptChecksum: scriptEntry.sha256,
      engine,
      engineVersion,
      profile: resolvedProfile,
      environment: envName,
      targetUrl: sanitizedTargetUrl,
      sanitizedExecutionConfig,
      approvalReference,
      ...(resumeContext?.approvalRequestId
        ? { approvalRequestId: resumeContext.approvalRequestId }
        : {}),
      ...(resumeContext
        ? { resumedAt: resumeContext.resumedAt, resumedBy: resumeContext.resumedBy }
        : {}),
      status: 'completed',
      startedAt,
      completedAt,
      durationMs,
      artifacts: {
        resultsPath,
        engineLogPath,
        reportJsonPath: reportSummaryJsonPath,
        reportMarkdownPath: reportSummaryMdPath,
        executionJsonPath,
        checksumsJsonPath,
      },
      artifactChecksumsPath: checksumsJsonPath,
      artifactChecksums,
      metricsSummary,
      ...(baselineComparison.baselineRunId
        ? { baselineRunId: baselineComparison.baselineRunId }
        : {}),
      baselineComparison,
      executionIndependence: {
        browserSessionUsed: false,
        recordingActive: false,
        egoLiteInvoked: false,
        journeyReconstructed: false,
        aiProviderRequired: false,
      },
    });

    assertNoRawSecretsInSerializedData(runRecord, `asset-run:${runId}`);
    const executionSerialized = `${JSON.stringify(runRecord, null, 2)}\n`;
    await atomicWriteFile(executionJsonPath, executionSerialized);
    await atomicWriteJson(checksumsJsonPath, {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      assetId: manifest.assetId,
      assetVersion: manifest.version,
      checksums: {
        ...artifactChecksums,
        'execution.json': sha256(executionSerialized),
      },
    });

    this.emitEvent(
      {
        type: 'asset_execution_completed',
        summary: `Completed execution of "${manifest.assetId}@${manifest.version}" (${engine}, profile=${resolvedProfile.name}): ${metricsSummary.samples} samples, p95=${metricsSummary.p95Ms}ms`,
        data: {
          runId,
          assetId: manifest.assetId,
          version: manifest.version,
          engine,
          engineVersion,
          profile: resolvedProfile.name,
          samples: metricsSummary.samples,
          p95Ms: metricsSummary.p95Ms,
          errorRate: metricsSummary.errorRate,
        },
      },
      request.onEvent,
    );

    return {
      run: runRecord,
      plan,
      report,
      reportMarkdown,
    };
  }

  public async cancelRun(
    runId: string,
    options: CancelAssetRunOptions = {},
  ): Promise<AssetRunRecord> {
    const safeRunId = SafeIdentifierSchema.parse(runId);
    const cancelledBy = options.cancelledBy?.trim() || 'operator';
    const reason = options.reason?.trim() || 'Cancelled by operator';

    const active = this.activeRuns.get(safeRunId);
    if (active) {
      active.cancelledBy = cancelledBy;
      active.cancellationReason = reason;
      active.controller.abort(reason);
    }

    const existing = await this.getRun(safeRunId);
    if (existing.status === 'cancelled') {
      return existing;
    }
    if (
      existing.status === 'completed' ||
      existing.status === 'failed' ||
      existing.status === 'rejected'
    ) {
      throw new PolicyViolationError({
        rule: 'run_already_terminal',
        message: `Cannot cancel asset run "${safeRunId}" because it is already in terminal state "${existing.status}".`,
        details: { runId: safeRunId, status: existing.status },
      });
    }

    const now = new Date().toISOString();
    const runDir = path.dirname(existing.artifacts.executionJsonPath);
    const updated = AssetRunRecordSchema.parse({
      ...existing,
      status: 'cancelled',
      completedAt: now,
      cancelledAt: now,
      cancelledBy,
      cancellationReason: reason,
    });
    assertNoRawSecretsInSerializedData(updated, `asset-run:${safeRunId}`);
    await atomicWriteJson(existing.artifacts.executionJsonPath, updated);

    const checkpointPath = ensureSafeSubpath(runDir, 'checkpoint.json');
    const rawCheckpoint = await safeReadText(checkpointPath);
    if (rawCheckpoint !== null) {
      try {
        const parsedCp = AssetRunCheckpointSchema.safeParse(JSON.parse(rawCheckpoint));
        if (parsedCp.success) {
          const updatedCp = AssetRunCheckpointSchema.parse({
            ...parsedCp.data,
            status: 'cancelled',
            updatedAt: now,
            cancelledAt: now,
            cancelledBy,
            cancellationReason: reason,
          });
          await atomicWriteJson(checkpointPath, updatedCp);
        }
      } catch {
        // Ignore corrupted checkpoint on cancel
      }
    }

    await this.auditLogger
      .record({
        actor: cancelledBy,
        action: 'asset.execute.cancelled',
        resource: `run:${safeRunId}`,
        outcome: 'allowed',
        details: { assetId: existing.assetId, reason },
      })
      .catch(() => undefined);

    this.emitEvent(
      {
        type: 'asset_execution_cancelled',
        summary: `Cancelled asset run "${safeRunId}" by ${cancelledBy}: ${reason}`,
        data: { runId: safeRunId, assetId: existing.assetId, cancelledBy, reason },
      },
      options.onEvent,
    );

    return updated;
  }

  public async resumeRun(
    runId: string,
    options: ResumeAssetRunOptions,
  ): Promise<AssetExecutionResult> {
    const safeRunId = SafeIdentifierSchema.parse(runId);
    const existing = await this.getRun(safeRunId);
    if (existing.status !== 'awaiting_approval') {
      throw new PolicyViolationError({
        rule: 'run_not_resumable',
        message: `Asset run "${safeRunId}" has status "${existing.status}" and can only be resumed from "awaiting_approval".`,
        details: { runId: safeRunId, status: existing.status },
      });
    }

    const approvedBy = options.approvedBy.trim();
    if (!options.approved || approvedBy.length === 0) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        requiresApproval: true,
        message: `Resuming approval-gated run "${safeRunId}" requires approved=true and a non-empty approvedBy operator identity.`,
        details: { runId: safeRunId, status: existing.status },
      });
    }

    const runDir = path.dirname(existing.artifacts.executionJsonPath);
    const checkpointPath = ensureSafeSubpath(runDir, 'checkpoint.json');
    const rawCheckpoint = await safeReadText(checkpointPath);
    if (rawCheckpoint === null) {
      throw new ApeError({
        code: 'ARTIFACT_MISSING',
        message: `Resumable checkpoint file is missing for run "${safeRunId}".`,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawCheckpoint);
    } catch (err) {
      throw new ValidationError(`Corrupted checkpoint.json for run "${safeRunId}"`, { cause: err });
    }
    const checkpoint = AssetRunCheckpointSchema.parse(parsedJson);
    if (checkpoint.status !== 'awaiting_approval' || checkpoint.runId !== safeRunId) {
      throw new PolicyViolationError({
        rule: 'checkpoint_not_resumable',
        message: `Checkpoint for run "${safeRunId}" is in status "${checkpoint.status}" and cannot be resumed.`,
        details: { runId: safeRunId, checkpointStatus: checkpoint.status },
      });
    }

    const resumedAt = new Date().toISOString();
    const updatedCheckpoint = AssetRunCheckpointSchema.parse({
      ...checkpoint,
      status: 'resumed',
      updatedAt: resumedAt,
      resumedAt,
      resumedBy: approvedBy,
    });
    await atomicWriteJson(checkpointPath, updatedCheckpoint);

    this.emitEvent(
      {
        type: 'asset_execution_resumed',
        summary: `Resumed approval-gated asset run "${safeRunId}" for "${checkpoint.assetId}@${checkpoint.assetVersion}" by ${approvedBy}`,
        data: {
          runId: safeRunId,
          assetId: checkpoint.assetId,
          version: checkpoint.assetVersion,
          resumedBy: approvedBy,
          profile: checkpoint.profile.name,
        },
      },
      options.onEvent,
    );

    const resumeRequest: ExecuteAssetRequest = {
      assetId: checkpoint.assetId,
      version: checkpoint.assetVersion,
      engine: checkpoint.engine,
      profile: checkpoint.profile.name,
      customProfile: checkpoint.profile,
      environment: checkpoint.environment,
      targetUrlOverride: checkpoint.targetUrl,
      approve: true,
      approvedBy,
      ...(options.approvalReason ? { approvalReason: options.approvalReason } : {}),
      ...(options.runtimeProperties ? { runtimeProperties: options.runtimeProperties } : {}),
      ...(options.envOverrides ? { envOverrides: options.envOverrides } : {}),
      ...(options.extraAllowedDomains ? { extraAllowedDomains: options.extraAllowedDomains } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.jmeterBinary ? { jmeterBinary: options.jmeterBinary } : {}),
      ...(options.k6Binary ? { k6Binary: options.k6Binary } : {}),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      ...(options.customEngineRunner ? { customEngineRunner: options.customEngineRunner } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    };

    return this.executeAssetInternal(resumeRequest, {
      runId: safeRunId,
      ...(checkpoint.approvalRequestId ? { approvalRequestId: checkpoint.approvalRequestId } : {}),
      resumedAt,
      resumedBy: approvedBy,
    });
  }

  private async computeBaselineComparison(
    assetId: string,
    applicationId: string,
    candidateRunId: string,
    candidateSummary: ExecutionResultSummary,
  ): Promise<AssetRunBaselineComparison> {
    const previousRuns = await this.listRuns(assetId);
    const baselineRun = previousRuns.find(
      (r) => r.status === 'completed' && r.metricsSummary && r.runId !== candidateRunId,
    );
    if (!baselineRun || !baselineRun.metricsSummary) {
      return { status: 'no_baseline', regressionFlags: [] };
    }

    const baseSummary: ExecutionResultSummary = {
      totalRequests: baselineRun.metricsSummary.samples,
      failedRequests: baselineRun.metricsSummary.failedSamples,
      errorRatePct: baselineRun.metricsSummary.errorRate,
      durationSeconds: baselineRun.metricsSummary.durationSeconds,
      throughputRps: baselineRun.metricsSummary.rps,
      minMs: baselineRun.metricsSummary.minMs,
      avgMs: baselineRun.metricsSummary.avgMs,
      p50Ms: baselineRun.metricsSummary.p50Ms,
      p90Ms: baselineRun.metricsSummary.p90Ms,
      p95Ms: baselineRun.metricsSummary.p95Ms,
      p99Ms: baselineRun.metricsSummary.p99Ms,
      maxMs: baselineRun.metricsSummary.maxMs,
      perEndpoint: [],
    };

    const baselineRecord = BaselineRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      baselineId: `base-${baselineRun.runId}`,
      name: `Baseline ${baselineRun.runId}`,
      applicationId,
      runId: baselineRun.runId,
      environment: baselineRun.environment,
      testType: mapProfileToTestType(baselineRun.profile.name),
      createdAt: baselineRun.startedAt,
      sha256: baselineRun.manifestChecksum,
      resultSummary: baseSummary,
    });

    const cmp = compareAgainstBaseline({
      baseline: baselineRecord,
      candidateRunId,
      candidateSummary,
    });

    const status: AssetRunBaselineComparison['status'] =
      cmp.regressions.length > 0
        ? 'regressed'
        : cmp.improvements.length > 0
          ? 'improved'
          : 'stable';

    return {
      status,
      baselineRunId: baselineRun.runId,
      deltas: {
        p95DeltaPct: cmp.p95DeltaPct,
        p99DeltaPct: cmp.p99DeltaPct,
        errorRateDeltaPct: cmp.errorRateDeltaPct,
        rpsDeltaPct: cmp.throughputDeltaPct,
      },
      regressionFlags: cmp.regressions.map((r) => r.summary),
    };
  }

  public async listRuns(assetId?: string): Promise<AssetRunRecord[]> {
    const records: AssetRunRecord[] = [];
    const targetAssetDirs = assetId
      ? [SafeIdentifierSchema.parse(assetId)]
      : (await readdir(this.runsBaseDir, { withFileTypes: true }).catch(() => []))
          .filter((d) => d.isDirectory())
          .map((d) => d.name);

    for (const aId of targetAssetDirs) {
      if (!SafeIdentifierSchema.safeParse(aId).success) continue;
      const assetRunsDir = ensureSafeSubpath(this.runsBaseDir, aId);
      const runDirs = await readdir(assetRunsDir, { withFileTypes: true }).catch(() => []);
      for (const rd of runDirs) {
        if (!rd.isDirectory()) continue;
        const execPath = ensureSafeSubpath(assetRunsDir, rd.name, 'execution.json');
        const raw = await safeReadText(execPath);
        if (raw === null) continue;
        try {
          const parsed = AssetRunRecordSchema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            records.push(parsed.data);
          }
        } catch {
          // ignore malformed run files
        }
      }
    }

    return records.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  public async getRun(runId: string): Promise<AssetRunRecord> {
    const safeRunId = SafeIdentifierSchema.parse(runId);
    const all = await this.listRuns();
    const found = all.find((r) => r.runId === safeRunId);
    if (!found) {
      throw new EntityNotFoundError('AssetRun', safeRunId);
    }
    return found;
  }

  public async getReport(runId: string): Promise<{
    run: AssetRunRecord;
    reportJson: Record<string, unknown>;
    reportMarkdown: string;
  }> {
    const run = await this.getRun(runId);
    const reportJsonRaw = await safeReadText(run.artifacts.reportJsonPath);
    const reportMdRaw = await safeReadText(run.artifacts.reportMarkdownPath);
    if (reportJsonRaw === null || reportMdRaw === null) {
      throw new ApeError({
        code: 'ARTIFACT_MISSING',
        message: `Report artifacts for run "${run.runId}" are missing on disk.`,
      });
    }
    return {
      run,
      reportJson: JSON.parse(reportJsonRaw) as Record<string, unknown>,
      reportMarkdown: reportMdRaw,
    };
  }
}
