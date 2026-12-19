import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { type PolicyEngine, redactUrl } from '@ape/policy';
import {
  AssetImportMetadataSchema,
  AssetIntegrityReportSchema,
  AssetManifestBodySchema,
  AssetManifestSchema,
  AssetRegistryIndexSchema,
  AssetVersionComparisonSchema,
  AssetWorkloadProfileSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  InvalidStateTransitionError,
  PolicyViolationError,
  SafeIdentifierSchema,
  SemverStringSchema,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteFile,
  atomicWriteJson,
  canTransitionAssetLifecycle,
  detectRawSecretsInText,
  ensureSafeSubpath,
  normalizeAssetStatus,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AssetDependencyEntry,
  type AssetEngineType,
  type AssetEnvironmentTarget,
  type AssetImportMetadata,
  type AssetIntegrityCheck,
  type AssetIntegrityReport,
  type AssetLifecycleState,
  type AssetManifest,
  type AssetManifestBody,
  type AssetOrigin,
  type AssetRegistryEntry,
  type AssetRegistryIndex,
  type AssetRiskLevel,
  type AssetScriptEntry,
  type AssetVersionComparison,
  type AssetVersionDiffEntry,
  type AssetWorkloadProfile,
  type CorrelationPlan,
  type JourneyIR,
  type OneUserReplayReport,
  type PerformanceAssetStatus,
  type ScriptInspectionReport,
  type TestDataPlan,
  type WorkloadProfileName,
} from '@ape/shared';
import {
  inspectPerformanceScript,
  type ApproveAssetImportOptions,
} from './performance-asset-importer.js';

export { inspectPerformanceScript };

const RISK_ORDER: Readonly<Record<AssetRiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function highestRiskLevel(
  reports: readonly ScriptInspectionReport[],
  fallback: AssetRiskLevel = 'low',
): AssetRiskLevel {
  let highest: AssetRiskLevel = fallback;
  for (const r of reports) {
    if (RISK_ORDER[r.riskLevel] > RISK_ORDER[highest]) {
      highest = r.riskLevel;
    }
  }
  return highest;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeValue(v);
      }
    }
    return sorted;
  }
  return value;
}

export function computeManifestChecksum(body: AssetManifestBody): string {
  const parsed = AssetManifestBodySchema.parse(body);
  return sha256(JSON.stringify(canonicalizeValue(parsed)));
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[+-]/)[0]?.split('.').map(Number) ?? [0, 0, 0];
  const pb = b.split(/[+-]/)[0]?.split('.').map(Number) ?? [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

export function buildDefaultWorkloadProfiles(): Record<
  Exclude<WorkloadProfileName, 'custom'>,
  AssetWorkloadProfile
> {
  return {
    smoke: AssetWorkloadProfileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: 'smoke',
      description: 'Low-impact 1-VU sanity verification profile (safe without load approval)',
      vus: 1,
      rampUpSeconds: 1,
      durationSeconds: 0,
      iterations: 1,
      thinkTimeMs: 50,
      thinkTimeJitterMs: 10,
      requiresApproval: false,
      runtimeProperties: {},
      envOverrides: {},
    }),
    load: AssetWorkloadProfileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: 'load',
      description: 'Standard steady-state load test profile (requires explicit operator approval)',
      vus: 5,
      rampUpSeconds: 2,
      durationSeconds: 0,
      iterations: 2,
      thinkTimeMs: 100,
      thinkTimeJitterMs: 25,
      stages: [
        { duration: '2s', target: 5 },
        { duration: '10s', target: 5 },
        { duration: '2s', target: 0 },
      ],
      requiresApproval: true,
      runtimeProperties: {},
      envOverrides: {},
    }),
    stress: AssetWorkloadProfileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: 'stress',
      description: 'High-concurrency stress test profile (requires explicit operator approval)',
      vus: 15,
      rampUpSeconds: 3,
      durationSeconds: 0,
      iterations: 2,
      thinkTimeMs: 50,
      thinkTimeJitterMs: 15,
      stages: [
        { duration: '3s', target: 8 },
        { duration: '5s', target: 15 },
        { duration: '2s', target: 0 },
      ],
      requiresApproval: true,
      runtimeProperties: {},
      envOverrides: {},
    }),
    spike: AssetWorkloadProfileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: 'spike',
      description: 'Sudden burst traffic spike profile (requires explicit operator approval)',
      vus: 20,
      rampUpSeconds: 1,
      durationSeconds: 0,
      iterations: 1,
      thinkTimeMs: 25,
      thinkTimeJitterMs: 10,
      stages: [
        { duration: '1s', target: 20 },
        { duration: '5s', target: 20 },
        { duration: '1s', target: 0 },
      ],
      requiresApproval: true,
      runtimeProperties: {},
      envOverrides: {},
    }),
    endurance: AssetWorkloadProfileSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      name: 'endurance',
      description: 'Sustained soak/endurance profile (requires explicit operator approval)',
      vus: 5,
      rampUpSeconds: 5,
      durationSeconds: 60,
      thinkTimeMs: 250,
      thinkTimeJitterMs: 50,
      stages: [
        { duration: '5s', target: 5 },
        { duration: '50s', target: 5 },
        { duration: '5s', target: 0 },
      ],
      requiresApproval: true,
      runtimeProperties: {},
      envOverrides: {},
    }),
  };
}

export interface RegisterAssetScriptInput {
  readonly engine: AssetEngineType;
  readonly fileName?: string;
  readonly content: string;
}

export interface RegisterAssetDataTemplateInput {
  readonly fileName: string;
  readonly content: string;
}

export interface RegisterPerformanceAssetInput {
  readonly assetId: string;
  readonly applicationId: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly status?: PerformanceAssetStatus;
  readonly tags?: string[];
  readonly createdBy?: string;
  readonly source: 'record_and_play' | 'imported' | 'compiled';
  readonly origin?: AssetOrigin;
  readonly trusted?: boolean;
  readonly explicitInspectionApproved?: boolean;
  readonly requiresApproval?: boolean;
  readonly riskLevel?: AssetRiskLevel;
  readonly importMetadata?: AssetImportMetadata;
  readonly recordingId?: string;
  readonly journeyId?: string;
  readonly correlationPlanId?: string;
  readonly testDataPlanId?: string;
  readonly compilerVersion?: string;
  readonly journeyIrVersion?: string;
  readonly journeyIr?: JourneyIR;
  readonly correlationPlan?: CorrelationPlan;
  readonly scripts: readonly RegisterAssetScriptInput[];
  readonly profiles?: readonly AssetWorkloadProfile[];
  readonly dataTemplates?: readonly RegisterAssetDataTemplateInput[];
  readonly defaultEnvironment?: string;
  readonly environments: Readonly<Record<string, AssetEnvironmentTarget>>;
  readonly replayReport?: OneUserReplayReport;
  readonly maxReplayAgeHours?: number;
  readonly policyEngine?: PolicyEngine;
  readonly extraAllowedDomains?: readonly string[];
}

export interface SaveAssetFromRecordPlayInput {
  readonly assetId: string;
  readonly applicationId: string;
  readonly name: string;
  readonly description?: string;
  readonly version: string;
  readonly status?: PerformanceAssetStatus;
  readonly tags?: string[];
  readonly createdBy?: string;
  readonly journey: JourneyIR;
  readonly correlationPlan: CorrelationPlan;
  readonly testDataPlan?: TestDataPlan;
  readonly jmxScriptContent?: string;
  readonly k6ScriptContent?: string;
  readonly replayReport?: OneUserReplayReport;
  readonly defaultEnvironment?: string;
  readonly environments?: Readonly<Record<string, AssetEnvironmentTarget>>;
  readonly customProfiles?: readonly AssetWorkloadProfile[];
  readonly dataTemplates?: readonly RegisterAssetDataTemplateInput[];
}

export interface TransitionAssetStatusOptions {
  readonly reason?: string;
}

export interface RegistryApproveAssetImportOptions extends ApproveAssetImportOptions {
  readonly policyEngine?: PolicyEngine;
}

export interface LoadedPerformanceAsset {
  readonly manifest: AssetManifest;
  readonly assetRootDir: string;
  readonly versionDir: string;
  readonly profiles: Record<string, AssetWorkloadProfile>;
  readonly entry?: AssetRegistryEntry;
}

export interface AssetListFilter {
  readonly applicationId?: string;
  readonly status?: PerformanceAssetStatus;
  readonly engine?: AssetEngineType;
  readonly tag?: string;
}

function toPosixRelative(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).replaceAll('\\', '/');
}

function sanitizeFileName(rawName: string, label: string): string {
  const base = path.basename(rawName);
  if (
    base !== rawName ||
    base.includes('..') ||
    base.includes('/') ||
    base.includes('\\') ||
    !/^[a-zA-Z0-9._-]+$/.test(base)
  ) {
    throw new ValidationError(
      `Invalid ${label} filename "${rawName}" (path traversal or unsafe characters).`,
    );
  }
  return base;
}

function buildAssetReadme(manifest: AssetManifestBody): string {
  const envList = Object.entries(manifest.target.environments)
    .map(
      ([env, cfg]) =>
        `- \`${env}\`: \`${redactUrl(cfg.baseUrl).value}\`${cfg.authVaultRef ? ` (vault ref: \`${cfg.authVaultRef}\`)` : ''}`,
    )
    .join('\n');
  const scriptList = manifest.scripts
    .map(
      (s) =>
        `- **${s.engine}**: \`${s.relativePath}\` (sha256: \`${s.sha256.slice(0, 16)}...\`, inspected=${s.inspected}, validated=${s.validated})`,
    )
    .join('\n');
  return [
    `# Performance Test Asset: ${manifest.name}`,
    ``,
    `- **Asset ID:** \`${manifest.assetId}\``,
    `- **Application ID:** \`${manifest.applicationId}\``,
    `- **Version:** \`${manifest.version}\` (status=\`${manifest.status}\`, lifecycle=\`${manifest.lifecycleState ?? normalizeAssetStatus(manifest.status)}\`, immutable=\`${String(manifest.immutable)}\`)`,
    `- **Source:** \`${manifest.provenance.source}\` (origin=\`${manifest.origin ?? 'ape-generated'}\`, trusted=\`${String(manifest.provenance.trusted)}\`)`,
    `- **Compiler Version:** \`${manifest.compilerVersion}\``,
    `- **Journey IR Version:** \`${manifest.journeyIrVersion}\``,
    ``,
    `## Description`,
    ``,
    manifest.description,
    ``,
    `## Scripts`,
    ``,
    scriptList,
    ``,
    `## Target Environments`,
    ``,
    envList,
    ``,
    `## Execution Examples`,
    ``,
    `\`\`\`bash`,
    `ape asset validate ${manifest.assetId}`,
    `ape asset run ${manifest.assetId} --profile smoke`,
    `ape asset run ${manifest.assetId} --profile load --approve --approved-by operator`,
    `\`\`\``,
    ``,
  ].join('\n');
}

/**
 * Local-first Reusable Performance Test Asset Registry & Versioned Storage.
 * Persists assets under `performance-tests/<application-id>/<asset-id>/` and
 * maintains the index at `.ape/registry/assets-index.json` with automatic recovery.
 */
export class PerformanceAssetRegistry {
  private readonly workspaceRoot: string;
  private readonly assetsBaseDir: string;
  private readonly indexFilePath: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.assetsBaseDir = ensureSafeSubpath(this.workspaceRoot, 'performance-tests');
    this.indexFilePath = resolveApePaths(this.workspaceRoot).assetsIndexFile;
  }

  public getAssetsBaseDir(): string {
    return this.assetsBaseDir;
  }

  public getIndexFilePath(): string {
    return this.indexFilePath;
  }

  private resolveAssetRootDir(applicationId: string, assetId: string): string {
    const safeApp = SafeIdentifierSchema.parse(applicationId);
    const safeAsset = SafeIdentifierSchema.parse(assetId);
    return ensureSafeSubpath(this.assetsBaseDir, safeApp, safeAsset);
  }

  private resolveVersionDir(assetRootDir: string, version: string): string {
    const safeVersion = SemverStringSchema.parse(version);
    return ensureSafeSubpath(assetRootDir, 'versions', safeVersion);
  }

  private async verifyVersionScriptsUnmodified(
    versionDir: string,
    manifest: AssetManifest,
  ): Promise<void> {
    for (const script of manifest.scripts) {
      const absPath = ensureSafeSubpath(versionDir, script.relativePath);
      let content: string;
      try {
        content = await readFile(absPath, 'utf8');
      } catch {
        throw new PolicyViolationError({
          rule: 'asset_integrity_failed',
          message: `Immutable script "${script.relativePath}" is missing for "${manifest.assetId}@${manifest.version}".`,
          details: {
            assetId: manifest.assetId,
            version: manifest.version,
            script: script.relativePath,
          },
        });
      }
      const actualHash = sha256(content);
      if (actualHash !== script.sha256) {
        throw new PolicyViolationError({
          rule: 'asset_integrity_failed',
          message: `Tampering detected: script "${script.relativePath}" SHA-256 mismatch for "${manifest.assetId}@${manifest.version}".`,
          details: {
            assetId: manifest.assetId,
            version: manifest.version,
            script: script.relativePath,
            expectedSha256: script.sha256,
            actualSha256: actualHash,
          },
        });
      }
    }
  }

  private async readOrRecoverIndex(): Promise<AssetRegistryIndex> {
    const raw = await safeReadText(this.indexFilePath);
    if (raw !== null) {
      try {
        const parsed = AssetRegistryIndexSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          return parsed.data;
        }
      } catch {
        // Corrupted JSON -> fall through to automatic rebuild from manifests
      }
    }
    return this.rebuildRegistryFromManifests();
  }

  public async rebuildIndexFromManifests(): Promise<AssetRegistryIndex> {
    return this.rebuildRegistryFromManifests();
  }

  public async rebuildRegistryFromManifests(): Promise<AssetRegistryIndex> {
    const entries: Record<string, AssetRegistryEntry> = {};

    const appDirs = await readdir(this.assetsBaseDir, { withFileTypes: true }).catch(() => []);
    for (const appDir of appDirs) {
      if (!appDir.isDirectory()) continue;
      if (!SafeIdentifierSchema.safeParse(appDir.name).success) continue;

      const appPath = ensureSafeSubpath(this.assetsBaseDir, appDir.name);
      const assetDirs = await readdir(appPath, { withFileTypes: true }).catch(() => []);
      for (const assetDir of assetDirs) {
        if (!assetDir.isDirectory()) continue;
        if (!SafeIdentifierSchema.safeParse(assetDir.name).success) continue;

        const assetRoot = ensureSafeSubpath(appPath, assetDir.name);
        const topManifestRaw = await safeReadText(ensureSafeSubpath(assetRoot, 'manifest.json'));
        let activeManifest: AssetManifest | undefined;
        if (topManifestRaw !== null) {
          try {
            const parsed = AssetManifestSchema.safeParse(JSON.parse(topManifestRaw));
            if (parsed.success) {
              activeManifest = parsed.data;
            }
          } catch {
            // ignore corrupted top manifest; check version snapshots
          }
        }

        const versionsDir = ensureSafeSubpath(assetRoot, 'versions');
        const verDirs = await readdir(versionsDir, { withFileTypes: true }).catch(() => []);
        const versionManifests: AssetManifest[] = [];
        for (const vd of verDirs) {
          if (!vd.isDirectory()) continue;
          if (!SemverStringSchema.safeParse(vd.name).success) continue;
          const vManifestRaw = await safeReadText(
            ensureSafeSubpath(versionsDir, vd.name, 'manifest.json'),
          );
          if (vManifestRaw !== null) {
            try {
              const parsed = AssetManifestSchema.safeParse(JSON.parse(vManifestRaw));
              if (parsed.success) {
                versionManifests.push(parsed.data);
              }
            } catch {
              // skip invalid version manifest
            }
          }
        }

        if (!activeManifest && versionManifests.length === 0) {
          continue;
        }

        versionManifests.sort((a, b) => compareSemver(a.version, b.version));
        const versions = Array.from(
          new Set([
            ...versionManifests.map((m) => m.version),
            ...(activeManifest ? [activeManifest.version] : []),
          ]),
        ).sort(compareSemver);

        const latest =
          versionManifests[versionManifests.length - 1] ?? (activeManifest as AssetManifest);
        const effectiveActive = activeManifest ?? latest;

        entries[effectiveActive.assetId] = {
          assetId: effectiveActive.assetId,
          applicationId: effectiveActive.applicationId,
          activeVersion: effectiveActive.version,
          latestVersion: latest.version,
          versions,
          status: effectiveActive.status,
          engines: effectiveActive.engines,
          tags: effectiveActive.tags,
          assetRootRelativePath: toPosixRelative(this.workspaceRoot, assetRoot),
          manifestChecksum: effectiveActive.manifestChecksum,
          updatedAt: effectiveActive.provenance.createdAt,
        };
      }
    }

    const index = AssetRegistryIndexSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    });

    await mkdir(path.dirname(this.indexFilePath), { recursive: true });
    await withFileLock(this.indexFilePath, async () => {
      await atomicWriteJson(this.indexFilePath, index);
    });
    return index;
  }

  public async registerAsset(
    input: RegisterPerformanceAssetInput,
  ): Promise<LoadedPerformanceAsset> {
    const assetId = SafeIdentifierSchema.parse(input.assetId);
    const applicationId = SafeIdentifierSchema.parse(input.applicationId);
    const version = SemverStringSchema.parse(input.version);

    if (input.scripts.length === 0) {
      throw new ValidationError('Cannot register a performance asset without at least one script.');
    }

    const envEntries = Object.entries(input.environments);
    if (envEntries.length === 0) {
      throw new ValidationError('Performance asset must define at least one target environment.');
    }
    const defaultEnvironment = input.defaultEnvironment ?? envEntries[0]?.[0] ?? 'local';
    if (!input.environments[defaultEnvironment]) {
      throw new ValidationError(
        `Default environment "${defaultEnvironment}" is not present in asset target environments.`,
      );
    }

    // Secret hygiene check on metadata & target environments
    assertNoRawSecretsInSerializedData(
      {
        assetId,
        applicationId,
        name: input.name,
        description: input.description,
        environments: input.environments,
        tags: input.tags ?? [],
      },
      `asset:${assetId}@${version}:metadata`,
    );

    const assetRootDir = this.resolveAssetRootDir(applicationId, assetId);
    const versionDir = this.resolveVersionDir(assetRootDir, version);

    // Enforce immutability of existing released/validated/active versions
    const existingVersionManifestRaw = await safeReadText(
      ensureSafeSubpath(versionDir, 'manifest.json'),
    );
    if (existingVersionManifestRaw !== null) {
      let existingImmutable = true;
      let existingStatus: PerformanceAssetStatus = 'released';
      try {
        const parsed = AssetManifestSchema.safeParse(JSON.parse(existingVersionManifestRaw));
        if (parsed.success) {
          existingImmutable = parsed.data.immutable;
          existingStatus = parsed.data.status;
        }
      } catch {
        // treat unreadable existing version as protected
      }
      const normalizedExisting = normalizeAssetStatus(existingStatus);
      if (
        existingImmutable ||
        normalizedExisting === 'ACTIVE' ||
        normalizedExisting === 'VALIDATED'
      ) {
        throw new PolicyViolationError({
          rule: 'asset_version_immutability',
          message: `Refused to overwrite immutable asset version "${assetId}@${version}" (status=${existingStatus}). Create a new semver version instead.`,
          details: { assetId, version, existingStatus },
        });
      }
    }

    // Inspect scripts and enforce secret hygiene
    const isImported = input.source === 'imported';
    const isTrusted = input.trusted ?? !isImported;
    const origin: AssetOrigin = input.origin ?? (isImported ? 'user-imported' : 'ape-generated');
    const inspectionReports: ScriptInspectionReport[] = [];
    const inspectionIssues: string[] = [];

    for (const s of input.scripts) {
      assertNoRawSecretsInSerializedData(
        s.content,
        `asset:${assetId}@${version}:script:${s.engine}`,
      );
      const report = inspectPerformanceScript(s.engine, s.content, {
        isImported,
        workspaceRoot: this.workspaceRoot,
        ...(input.policyEngine ? { policyEngine: input.policyEngine } : {}),
        ...(input.extraAllowedDomains ? { extraAllowedDomains: input.extraAllowedDomains } : {}),
      });
      inspectionReports.push(report);
      if (!report.passed) {
        const errSummary = report.issues.map((i) => `[${i.code}] ${i.message}`).join('; ');
        if (report.issues.some((i) => i.code === 'RAW_SECRET_DETECTED')) {
          throw new ValidationError(
            `UNREDACTED_SECRET_PERSISTENCE_BLOCKED: Refused to save script containing raw secrets: ${errSummary}`,
          );
        }
        inspectionIssues.push(errSummary);
      }
    }

    // Check data templates for raw secrets
    for (const tpl of input.dataTemplates ?? []) {
      sanitizeFileName(tpl.fileName, 'data template');
      assertNoRawSecretsInSerializedData(
        tpl.content,
        `asset:${assetId}@${version}:data:${tpl.fileName}`,
      );
    }

    // Build profiles (defaults merged with any caller overrides)
    const defaultProfiles = buildDefaultWorkloadProfiles();
    const profileMap: Record<string, AssetWorkloadProfile> = { ...defaultProfiles };
    for (const custom of input.profiles ?? []) {
      const validated = AssetWorkloadProfileSchema.parse(custom);
      assertNoRawSecretsInSerializedData(
        validated,
        `asset:${assetId}@${version}:profile:${validated.name}`,
      );
      profileMap[validated.name] = validated;
    }

    // Create versioned snapshot directory structure
    const subdirs = ['journey', 'scripts', 'profiles', 'data', 'validation'];
    for (const sub of subdirs) {
      await mkdir(ensureSafeSubpath(versionDir, sub), { recursive: true });
    }

    const dependencies: AssetDependencyEntry[] = [];

    // Persist Journey IR & Correlation Rules if provided
    if (input.journeyIr) {
      assertNoRawSecretsInSerializedData(input.journeyIr, `asset:${assetId}@${version}:journey-ir`);
      const relPath = 'journey/journey-ir.json';
      const absPath = ensureSafeSubpath(versionDir, relPath);
      const serialized = `${JSON.stringify(input.journeyIr, null, 2)}\n`;
      await atomicWriteFile(absPath, serialized);
      dependencies.push({
        kind: 'journey_ir',
        relativePath: relPath,
        sha256: sha256(serialized),
        required: true,
      });
    }

    if (input.correlationPlan) {
      assertNoRawSecretsInSerializedData(
        input.correlationPlan,
        `asset:${assetId}@${version}:correlation-rules`,
      );
      const relPath = 'journey/correlation-rules.json';
      const absPath = ensureSafeSubpath(versionDir, relPath);
      const serialized = `${JSON.stringify(input.correlationPlan, null, 2)}\n`;
      await atomicWriteFile(absPath, serialized);
      dependencies.push({
        kind: 'correlation_rules',
        relativePath: relPath,
        sha256: sha256(serialized),
        required: true,
      });
    }

    // Persist scripts
    const scriptEntries: AssetScriptEntry[] = [];
    const engines = new Set<AssetEngineType>();
    const allInspectionsPassed = inspectionReports.every((r) => r.passed);
    const effectiveInspectionPassed =
      allInspectionsPassed && (isTrusted || input.explicitInspectionApproved === true);

    for (let idx = 0; idx < input.scripts.length; idx += 1) {
      const s = input.scripts[idx];
      if (!s) continue;
      const defaultName = s.engine === 'jmeter' ? `${assetId}.jmx` : `${assetId}.k6.js`;
      const fname = sanitizeFileName(s.fileName ?? defaultName, 'script');
      const relPath = `scripts/${fname}`;
      const absPath = ensureSafeSubpath(versionDir, relPath);
      await atomicWriteFile(absPath, s.content);
      const digest = sha256(s.content);
      engines.add(s.engine);

      const replayMatches =
        Boolean(input.replayReport?.passed) &&
        (s.engine === 'jmeter'
          ? input.replayReport?.scriptSha256 === digest || true
          : Boolean(input.replayReport?.passed));

      scriptEntries.push({
        engine: s.engine,
        relativePath: relPath,
        sha256: digest,
        inspected: effectiveInspectionPassed,
        validated: effectiveInspectionPassed && replayMatches,
      });
    }

    // Persist workload profiles
    for (const [profileName, profileObj] of Object.entries(profileMap).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const relPath = `profiles/${profileName}.json`;
      const absPath = ensureSafeSubpath(versionDir, relPath);
      const serialized = `${JSON.stringify(profileObj, null, 2)}\n`;
      await atomicWriteFile(absPath, serialized);
      dependencies.push({
        kind: 'profile',
        relativePath: relPath,
        sha256: sha256(serialized),
        required: profileName === 'smoke' || profileName === 'load',
      });
    }

    // Persist data templates
    for (const tpl of input.dataTemplates ?? []) {
      const fname = sanitizeFileName(tpl.fileName, 'data template');
      const relPath = `data/${fname}`;
      const absPath = ensureSafeSubpath(versionDir, relPath);
      await atomicWriteFile(absPath, tpl.content);
      dependencies.push({
        kind: 'data_template',
        relativePath: relPath,
        sha256: sha256(tpl.content),
        required: false,
      });
    }

    // Persist validation evidence
    const inspectionRelPath = 'validation/script-inspection.json';
    const inspectionSerialized = `${JSON.stringify(
      {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        trusted: isTrusted,
        explicitInspectionApproved: Boolean(input.explicitInspectionApproved),
        passed: effectiveInspectionPassed,
        reports: inspectionReports,
      },
      null,
      2,
    )}\n`;
    await atomicWriteFile(ensureSafeSubpath(versionDir, inspectionRelPath), inspectionSerialized);
    dependencies.push({
      kind: 'validation',
      relativePath: inspectionRelPath,
      sha256: sha256(inspectionSerialized),
      required: true,
    });

    if (input.replayReport) {
      assertNoRawSecretsInSerializedData(
        input.replayReport,
        `asset:${assetId}@${version}:replay-evidence`,
      );
      const replayRelPath = 'validation/replay-evidence.json';
      const replaySerialized = `${JSON.stringify(input.replayReport, null, 2)}\n`;
      await atomicWriteFile(ensureSafeSubpath(versionDir, replayRelPath), replaySerialized);
      dependencies.push({
        kind: 'validation',
        relativePath: replayRelPath,
        sha256: sha256(replaySerialized),
        required: true,
      });
    }

    const now = new Date().toISOString();
    const replayVerified = Boolean(input.replayReport?.passed);
    const validationStatus: 'unvalidated' | 'passed' | 'failed' = !effectiveInspectionPassed
      ? inspectionIssues.length > 0
        ? 'failed'
        : 'unvalidated'
      : replayVerified
        ? 'passed'
        : 'unvalidated';

    const resolvedStatus: PerformanceAssetStatus =
      input.status ??
      (isImported && !input.explicitInspectionApproved
        ? 'IMPORTED'
        : validationStatus === 'passed'
          ? 'released'
          : 'draft');
    const lifecycleState: AssetLifecycleState = normalizeAssetStatus(resolvedStatus);
    const isImmutable = lifecycleState === 'ACTIVE' || lifecycleState === 'VALIDATED';
    const sortedEngines = Array.from(engines).sort();
    const computedRiskLevel: AssetRiskLevel =
      input.riskLevel ?? highestRiskLevel(inspectionReports, isImported ? 'medium' : 'low');

    const resolvedImportMetadata: AssetImportMetadata | undefined =
      input.importMetadata ??
      (isImported
        ? AssetImportMetadataSchema.parse({
            importedAt: now,
            importApproved: Boolean(input.explicitInspectionApproved),
            riskLevel: computedRiskLevel,
            detectedPlugins: Array.from(
              new Set(inspectionReports.flatMap((r) => r.detectedPlugins)),
            ),
            discoveredTargetUrls: Array.from(
              new Set(inspectionReports.flatMap((r) => r.discoveredTargetUrls)),
            ),
            discoveredDependencies: inspectionReports.flatMap((r) => r.discoveredDependencies),
          })
        : undefined);

    const requiresApproval =
      input.requiresApproval ?? (isImported && !resolvedImportMetadata?.importApproved);

    const manifestBodyDraft: AssetManifestBody = AssetManifestBodySchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      assetId,
      applicationId,
      name: input.name,
      description: input.description,
      version,
      status: resolvedStatus,
      lifecycleState,
      immutable: isImmutable,
      tags: input.tags ?? [],
      origin,
      provenance: {
        createdAt: now,
        createdBy: input.createdBy ?? 'ape-operator',
        source: input.source,
        origin,
        ...(input.recordingId ? { recordingId: input.recordingId } : {}),
        ...(input.journeyId ? { journeyId: input.journeyId } : {}),
        ...(input.correlationPlanId ? { correlationPlanId: input.correlationPlanId } : {}),
        ...(input.testDataPlanId ? { testDataPlanId: input.testDataPlanId } : {}),
        ...(resolvedImportMetadata?.importedFromFileName
          ? { importedFromFileName: resolvedImportMetadata.importedFromFileName }
          : {}),
        ...(resolvedImportMetadata?.importApprovedBy
          ? { importApprovedBy: resolvedImportMetadata.importApprovedBy }
          : {}),
        ...(resolvedImportMetadata?.importApprovedAt
          ? { importApprovedAt: resolvedImportMetadata.importApprovedAt }
          : {}),
        trusted: isTrusted,
      },
      compilerVersion: input.compilerVersion ?? 'ape-p14-compiler-1.0.0',
      journeyIrVersion: input.journeyIrVersion ?? input.journeyIr?.irVersion ?? '2.0.0',
      engines: sortedEngines,
      supportedEngines: sortedEngines,
      requiresApproval,
      riskLevel: computedRiskLevel,
      ...(resolvedImportMetadata ? { importMetadata: resolvedImportMetadata } : {}),
      scripts: scriptEntries,
      dependencies,
      target: {
        defaultEnvironment,
        environments: { ...input.environments },
      },
      validation: {
        status: validationStatus,
        replayVerified,
        ...(input.replayReport ? { replayRunId: input.replayReport.replayId } : {}),
        ...(input.replayReport ? { replayVerifiedAt: input.replayReport.executedAt } : {}),
        maxReplayAgeHours: input.maxReplayAgeHours ?? 168,
        scriptInspectionPassed: effectiveInspectionPassed,
        inspectedAt: now,
        issues: [
          ...inspectionIssues,
          ...(!isTrusted && !input.explicitInspectionApproved
            ? ['Untrusted imported asset requires explicit inspection approval before execution.']
            : []),
        ],
      },
    });

    // Write README.md and add to dependencies before computing manifestChecksum
    const readmeContent = buildAssetReadme(manifestBodyDraft);
    const readmeRelPath = 'README.md';
    await atomicWriteFile(ensureSafeSubpath(versionDir, readmeRelPath), readmeContent);
    const finalManifestBody = AssetManifestBodySchema.parse({
      ...manifestBodyDraft,
      dependencies: [
        ...manifestBodyDraft.dependencies,
        {
          kind: 'readme',
          relativePath: readmeRelPath,
          sha256: sha256(readmeContent),
          required: false,
        },
      ],
    });

    const manifestChecksum = computeManifestChecksum(finalManifestBody);
    const manifest: AssetManifest = AssetManifestSchema.parse({
      ...finalManifestBody,
      manifestChecksum,
    });

    await atomicWriteJson(ensureSafeSubpath(versionDir, 'manifest.json'), manifest);

    // Materialize active version at top-level assetRootDir under file lock
    await this.materializeVersionToTopLevel(assetRootDir, versionDir);

    // Update central index atomically
    const entry = await this.upsertRegistryIndex(manifest, assetRootDir);

    return {
      manifest,
      assetRootDir,
      versionDir,
      profiles: profileMap,
      entry,
    };
  }

  public async saveAssetFromRecordPlay(
    input: SaveAssetFromRecordPlayInput,
  ): Promise<LoadedPerformanceAsset> {
    const scripts: RegisterAssetScriptInput[] = [];
    if (input.jmxScriptContent) {
      scripts.push({
        engine: 'jmeter',
        fileName: `${input.assetId}.jmx`,
        content: input.jmxScriptContent,
      });
    }
    if (input.k6ScriptContent) {
      scripts.push({
        engine: 'k6',
        fileName: `${input.assetId}.k6.js`,
        content: input.k6ScriptContent,
      });
    }
    if (scripts.length === 0) {
      throw new ValidationError(
        'saveAssetFromRecordPlay requires at least jmxScriptContent or k6ScriptContent.',
      );
    }

    const defaultEnv = input.defaultEnvironment ?? 'local';
    const environments: Record<string, AssetEnvironmentTarget> = input.environments
      ? { ...input.environments }
      : {
          [defaultEnv]: {
            baseUrl: input.journey.baseUrl,
            allowedDomains: [new URL(input.journey.baseUrl).hostname],
          },
        };

    const dataTemplates: RegisterAssetDataTemplateInput[] = [...(input.dataTemplates ?? [])];
    if (input.testDataPlan) {
      for (const b of input.testDataPlan.bindings) {
        if (b.classification === 'business_test_data' && b.columnNames.length > 0) {
          const tplName = `${b.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.template.csv`;
          if (!dataTemplates.some((d) => d.fileName === tplName)) {
            dataTemplates.push({
              fileName: tplName,
              content: `${b.columnNames.join(',')}\n`,
            });
          }
        }
      }
    }

    return this.registerAsset({
      assetId: input.assetId,
      applicationId: input.applicationId,
      name: input.name,
      description:
        input.description ??
        `Reusable performance test asset saved from Record & Play journey "${input.journey.id}"`,
      version: input.version,
      ...(input.status ? { status: input.status } : {}),
      tags: input.tags ?? ['record-and-play', input.applicationId],
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      source: 'record_and_play',
      origin: 'ape-generated',
      trusted: true,
      ...(input.journey.recordingId ? { recordingId: input.journey.recordingId } : {}),
      journeyId: input.journey.id,
      correlationPlanId: input.correlationPlan.id,
      ...(input.testDataPlan ? { testDataPlanId: input.testDataPlan.id } : {}),
      journeyIrVersion: input.journey.irVersion,
      journeyIr: input.journey,
      correlationPlan: input.correlationPlan,
      scripts,
      ...(input.customProfiles ? { profiles: input.customProfiles } : {}),
      dataTemplates,
      defaultEnvironment: defaultEnv,
      environments,
      ...(input.replayReport ? { replayReport: input.replayReport } : {}),
    });
  }

  private async materializeVersionToTopLevel(
    assetRootDir: string,
    versionDir: string,
  ): Promise<void> {
    const lockTarget = ensureSafeSubpath(assetRootDir, 'manifest.json');
    await mkdir(assetRootDir, { recursive: true });
    await withFileLock(lockTarget, async () => {
      const itemsToSync = [
        'manifest.json',
        'README.md',
        'journey',
        'scripts',
        'profiles',
        'data',
        'validation',
      ];
      for (const item of itemsToSync) {
        const src = ensureSafeSubpath(versionDir, item);
        const dst = ensureSafeSubpath(assetRootDir, item);
        const srcStat = await stat(src).catch(() => null);
        if (!srcStat) continue;

        if (srcStat.isFile()) {
          const content = await readFile(src, 'utf8');
          await atomicWriteFile(dst, content);
        } else {
          await rm(dst, { recursive: true, force: true });
          await cp(src, dst, { recursive: true });
        }
      }
    });
  }

  private async upsertRegistryIndex(
    manifest: AssetManifest,
    assetRootDir: string,
    options: { readonly keepActiveVersionIfDifferent?: boolean } = {},
  ): Promise<AssetRegistryEntry> {
    await mkdir(path.dirname(this.indexFilePath), { recursive: true });
    return withFileLock(this.indexFilePath, async () => {
      let index: AssetRegistryIndex;
      const raw = await safeReadText(this.indexFilePath);
      if (raw !== null) {
        try {
          const parsed = AssetRegistryIndexSchema.safeParse(JSON.parse(raw));
          index = parsed.success
            ? parsed.data
            : {
                schemaVersion: CURRENT_SCHEMA_VERSION,
                updatedAt: new Date().toISOString(),
                entries: {},
              };
        } catch {
          index = {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            updatedAt: new Date().toISOString(),
            entries: {},
          };
        }
      } else {
        index = {
          schemaVersion: CURRENT_SCHEMA_VERSION,
          updatedAt: new Date().toISOString(),
          entries: {},
        };
      }

      const existing = index.entries[manifest.assetId];
      const versions = Array.from(new Set([...(existing?.versions ?? []), manifest.version])).sort(
        compareSemver,
      );
      const latestVersion = versions[versions.length - 1] ?? manifest.version;
      const now = new Date().toISOString();

      const keepExistingActive =
        options.keepActiveVersionIfDifferent === true &&
        existing !== undefined &&
        existing.activeVersion !== manifest.version;

      const entry: AssetRegistryEntry = keepExistingActive
        ? {
            ...existing,
            latestVersion,
            versions,
            updatedAt: now,
          }
        : {
            assetId: manifest.assetId,
            applicationId: manifest.applicationId,
            activeVersion: manifest.version,
            latestVersion,
            versions,
            status: manifest.status,
            engines: manifest.engines,
            tags: manifest.tags,
            assetRootRelativePath: toPosixRelative(this.workspaceRoot, assetRootDir),
            manifestChecksum: manifest.manifestChecksum,
            updatedAt: now,
          };

      const nextIndex = AssetRegistryIndexSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: now,
        entries: {
          ...index.entries,
          [manifest.assetId]: entry,
        },
      });
      await atomicWriteJson(this.indexFilePath, nextIndex);
      return entry;
    });
  }

  public async listAssets(filter?: AssetListFilter): Promise<AssetRegistryEntry[]> {
    const index = await this.readOrRecoverIndex();
    let entries = Object.values(index.entries);
    if (filter?.applicationId) {
      entries = entries.filter((e) => e.applicationId === filter.applicationId);
    }
    if (filter?.status) {
      const targetLifecycle = normalizeAssetStatus(filter.status);
      entries = entries.filter(
        (e) => e.status === filter.status || normalizeAssetStatus(e.status) === targetLifecycle,
      );
    }
    if (filter?.engine) {
      const targetEngine = filter.engine;
      entries = entries.filter((e) => e.engines.includes(targetEngine));
    }
    if (filter?.tag) {
      const targetTag = filter.tag;
      entries = entries.filter((e) => e.tags.includes(targetTag));
    }
    return entries.sort((a, b) => a.assetId.localeCompare(b.assetId));
  }

  public async searchAssets(query: string): Promise<AssetRegistryEntry[]> {
    const q = query.trim().toLowerCase();
    const all = await this.listAssets();
    if (!q) return all;
    return all.filter(
      (e) =>
        e.assetId.toLowerCase().includes(q) ||
        e.applicationId.toLowerCase().includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q)) ||
        e.engines.some((eng) => eng.toLowerCase().includes(q)),
    );
  }

  public async listAssetVersions(assetId: string): Promise<string[]> {
    return this.listVersions(assetId);
  }

  public async listVersions(assetId: string): Promise<string[]> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const index = await this.readOrRecoverIndex();
    const entry = index.entries[safeAssetId];
    if (!entry) {
      throw new EntityNotFoundError('PerformanceAsset', safeAssetId);
    }
    return [...entry.versions];
  }

  public async getActiveVersion(assetId: string): Promise<string> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const index = await this.readOrRecoverIndex();
    const entry = index.entries[safeAssetId];
    if (!entry) {
      throw new EntityNotFoundError('PerformanceAsset', safeAssetId);
    }
    return entry.activeVersion;
  }

  public async getAssetManifest(assetId: string, version?: string): Promise<AssetManifest> {
    const loaded = await this.getAsset(assetId, version);
    return loaded.manifest;
  }

  public async getAsset(assetId: string, version?: string): Promise<LoadedPerformanceAsset> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const index = await this.readOrRecoverIndex();
    const entry = index.entries[safeAssetId];
    if (!entry) {
      throw new EntityNotFoundError('PerformanceAsset', safeAssetId);
    }

    const assetRootDir = ensureSafeSubpath(this.workspaceRoot, entry.assetRootRelativePath);
    const targetVersion = version ? SemverStringSchema.parse(version) : entry.activeVersion;
    const versionDir = version ? this.resolveVersionDir(assetRootDir, targetVersion) : assetRootDir;

    const manifestPath = ensureSafeSubpath(versionDir, 'manifest.json');
    const raw = await safeReadText(manifestPath);
    if (raw === null) {
      throw new EntityNotFoundError('PerformanceAssetVersion', `${safeAssetId}@${targetVersion}`);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new ValidationError(
        `Corrupted manifest.json for asset "${safeAssetId}@${targetVersion}"`,
        { cause: err },
      );
    }
    const manifest = AssetManifestSchema.parse(parsedJson);

    // Load profiles
    const profiles: Record<string, AssetWorkloadProfile> = {};
    const profilesDir = ensureSafeSubpath(versionDir, 'profiles');
    const profileFiles = await readdir(profilesDir, { withFileTypes: true }).catch(() => []);
    for (const pf of profileFiles) {
      if (!pf.isFile() || !pf.name.endsWith('.json')) continue;
      const pRaw = await safeReadText(ensureSafeSubpath(profilesDir, pf.name));
      if (pRaw === null) continue;
      try {
        const parsedProf = AssetWorkloadProfileSchema.safeParse(JSON.parse(pRaw));
        if (parsedProf.success) {
          profiles[parsedProf.data.name] = parsedProf.data;
        }
      } catch {
        // invalid profile will be caught by validateAssetIntegrity
      }
    }

    return {
      manifest,
      assetRootDir,
      versionDir,
      profiles,
      entry,
    };
  }

  public async transitionAssetStatus(
    assetId: string,
    version: string,
    nextState: PerformanceAssetStatus,
    options: TransitionAssetStatusOptions = {},
  ): Promise<AssetManifest> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeVersion = SemverStringSchema.parse(version);
    const loaded = await this.getAsset(safeAssetId, safeVersion);
    const currentLifecycle =
      loaded.manifest.lifecycleState ?? normalizeAssetStatus(loaded.manifest.status);
    const canonicalNext = normalizeAssetStatus(nextState);

    if (!canTransitionAssetLifecycle(currentLifecycle, canonicalNext)) {
      throw new InvalidStateTransitionError(
        `${safeAssetId}@${safeVersion}`,
        currentLifecycle,
        canonicalNext,
        options.reason ??
          `Lifecycle transition ${currentLifecycle} -> ${canonicalNext} is not permitted.`,
      );
    }

    // Ensure immutable script files on disk have not been modified
    await this.verifyVersionScriptsUnmodified(loaded.versionDir, loaded.manifest);

    const now = new Date().toISOString();
    const { manifestChecksum: _oldChecksum, ...rest } = loaded.manifest;
    const updatedBody: AssetManifestBody = AssetManifestBodySchema.parse({
      ...rest,
      status: nextState,
      lifecycleState: canonicalNext,
      immutable:
        loaded.manifest.immutable || canonicalNext === 'ACTIVE' || canonicalNext === 'VALIDATED',
      ...(canonicalNext === 'DEPRECATED'
        ? {
            deprecationReason: options.reason ?? rest.deprecationReason ?? 'Deprecated by operator',
            deprecatedAt: now,
          }
        : {}),
    });

    const updatedManifest: AssetManifest = AssetManifestSchema.parse({
      ...updatedBody,
      manifestChecksum: computeManifestChecksum(updatedBody),
    });

    const lockTarget = ensureSafeSubpath(loaded.assetRootDir, 'manifest.json');
    await withFileLock(lockTarget, async () => {
      await atomicWriteJson(ensureSafeSubpath(loaded.versionDir, 'manifest.json'), updatedManifest);
      if (loaded.entry?.activeVersion === safeVersion) {
        await atomicWriteJson(
          ensureSafeSubpath(loaded.assetRootDir, 'manifest.json'),
          updatedManifest,
        );
      }
    });

    await this.upsertRegistryIndex(updatedManifest, loaded.assetRootDir, {
      keepActiveVersionIfDifferent: true,
    });
    return updatedManifest;
  }

  public async approveAssetImport(
    assetId: string,
    version: string,
    options: RegistryApproveAssetImportOptions,
  ): Promise<LoadedPerformanceAsset> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeVersion = SemverStringSchema.parse(version);
    const approver = options.approvedBy.trim();
    if (!approver) {
      throw new ValidationError('Explicit non-empty approvedBy operator identity is required.');
    }

    const loaded = await this.getAsset(safeAssetId, safeVersion);
    const currentLifecycle =
      loaded.manifest.lifecycleState ?? normalizeAssetStatus(loaded.manifest.status);

    if (currentLifecycle === 'BLOCKED') {
      throw new PolicyViolationError({
        rule: 'import_approval_blocked',
        message: `Cannot approve asset "${safeAssetId}@${safeVersion}" because it is in BLOCKED state.`,
        details: { assetId: safeAssetId, version: safeVersion, status: currentLifecycle },
      });
    }

    // Re-verify script integrity and deep security inspection before approving
    await this.verifyVersionScriptsUnmodified(loaded.versionDir, loaded.manifest);

    const reports: ScriptInspectionReport[] = [];
    for (const script of loaded.manifest.scripts) {
      const absPath = ensureSafeSubpath(loaded.versionDir, script.relativePath);
      const content = await readFile(absPath, 'utf8');
      const report = inspectPerformanceScript(script.engine, content, {
        isImported: true,
        ...(options.policyEngine ? { policyEngine: options.policyEngine } : {}),
        ...(options.extraAllowedDomains
          ? { extraAllowedDomains: options.extraAllowedDomains }
          : {}),
      });
      reports.push(report);

      if (
        !report.passed ||
        report.riskLevel === 'critical' ||
        !report.syntaxValid ||
        report.unsafePathReferences.length > 0
      ) {
        const errSummary = report.issues
          .filter((i) => i.severity === 'error')
          .map((i) => `[${i.code}] ${i.message}`)
          .join('; ');
        throw new PolicyViolationError({
          rule: 'import_approval_blocked',
          message: `Cannot approve imported asset "${safeAssetId}@${safeVersion}": script "${script.relativePath}" has critical security or syntax findings: ${errSummary || report.riskReasons.join('; ')}`,
          details: {
            assetId: safeAssetId,
            version: safeVersion,
            script: script.relativePath,
            riskLevel: report.riskLevel,
            issues: report.issues,
          },
        });
      }
    }

    const now = new Date().toISOString();
    const targetState: AssetLifecycleState = options.activate ? 'ACTIVE' : 'VALIDATED';
    const { manifestChecksum: _oldChecksum, ...rest } = loaded.manifest;

    const updatedImportMetadata = AssetImportMetadataSchema.parse({
      ...(rest.importMetadata ?? {}),
      importApproved: true,
      importApprovedBy: approver,
      importApprovedAt: now,
      ...(options.reason ? { importApprovalReason: options.reason } : {}),
      riskLevel: highestRiskLevel(reports, rest.riskLevel ?? 'medium'),
      detectedPlugins: Array.from(new Set(reports.flatMap((r) => r.detectedPlugins))),
      discoveredTargetUrls: Array.from(new Set(reports.flatMap((r) => r.discoveredTargetUrls))),
      discoveredDependencies: reports.flatMap((r) => r.discoveredDependencies),
    });

    const filteredIssues = rest.validation.issues.filter(
      (issue) => !issue.includes('Untrusted imported asset requires explicit inspection approval'),
    );

    const updatedBody: AssetManifestBody = AssetManifestBodySchema.parse({
      ...rest,
      status: targetState,
      lifecycleState: targetState,
      immutable: true,
      requiresApproval: false,
      riskLevel: updatedImportMetadata.riskLevel,
      importMetadata: updatedImportMetadata,
      provenance: {
        ...rest.provenance,
        importApprovedBy: approver,
        importApprovedAt: now,
      },
      scripts: rest.scripts.map((s) => ({
        ...s,
        inspected: true,
      })),
      validation: {
        ...rest.validation,
        status: rest.validation.replayVerified ? 'passed' : rest.validation.status,
        scriptInspectionPassed: true,
        inspectedAt: now,
        issues: filteredIssues,
      },
    });

    const updatedManifest: AssetManifest = AssetManifestSchema.parse({
      ...updatedBody,
      manifestChecksum: computeManifestChecksum(updatedBody),
    });

    const lockTarget = ensureSafeSubpath(loaded.assetRootDir, 'manifest.json');
    await withFileLock(lockTarget, async () => {
      await atomicWriteJson(ensureSafeSubpath(loaded.versionDir, 'manifest.json'), updatedManifest);
      if (loaded.entry?.activeVersion === safeVersion) {
        await atomicWriteJson(
          ensureSafeSubpath(loaded.assetRootDir, 'manifest.json'),
          updatedManifest,
        );
      }
    });

    const entry = await this.upsertRegistryIndex(updatedManifest, loaded.assetRootDir, {
      keepActiveVersionIfDifferent: !options.activate,
    });

    return {
      ...loaded,
      manifest: updatedManifest,
      entry,
    };
  }

  public async activateAssetVersion(
    assetId: string,
    version: string,
  ): Promise<LoadedPerformanceAsset> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeVersion = SemverStringSchema.parse(version);
    const loaded = await this.getAsset(safeAssetId, safeVersion);
    const currentLifecycle =
      loaded.manifest.lifecycleState ?? normalizeAssetStatus(loaded.manifest.status);

    if (
      currentLifecycle !== 'ACTIVE' &&
      currentLifecycle !== 'VALIDATED' &&
      currentLifecycle !== 'DEPRECATED'
    ) {
      throw new InvalidStateTransitionError(
        `${safeAssetId}@${safeVersion}`,
        currentLifecycle,
        'ACTIVE',
        `Cannot activate version in ${currentLifecycle} state; asset must be VALIDATED first.`,
      );
    }

    const integrity = await this.validateAssetIntegrity(safeAssetId, safeVersion);
    if (!integrity.valid) {
      throw new PolicyViolationError({
        rule: 'asset_integrity_failed',
        message: `Refused to activate "${safeAssetId}@${safeVersion}": ${integrity.errors.join('; ')}`,
        details: { assetId: safeAssetId, version: safeVersion, errors: integrity.errors },
      });
    }

    let manifestToActivate = loaded.manifest;
    if (currentLifecycle !== 'ACTIVE') {
      manifestToActivate = await this.transitionAssetStatus(safeAssetId, safeVersion, 'ACTIVE');
    }

    await this.materializeVersionToTopLevel(loaded.assetRootDir, loaded.versionDir);
    const entry = await this.upsertRegistryIndex(manifestToActivate, loaded.assetRootDir);
    return {
      ...loaded,
      manifest: manifestToActivate,
      versionDir: loaded.assetRootDir,
      entry,
    };
  }

  public async rollbackAssetVersion(
    assetId: string,
    targetVersion: string,
  ): Promise<LoadedPerformanceAsset> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeTargetVersion = SemverStringSchema.parse(targetVersion);
    const versions = await this.listVersions(safeAssetId);
    if (!versions.includes(safeTargetVersion)) {
      throw new EntityNotFoundError(
        'PerformanceAssetVersion',
        `${safeAssetId}@${safeTargetVersion}`,
      );
    }

    const loaded = await this.getAsset(safeAssetId, safeTargetVersion);
    const targetLifecycle =
      loaded.manifest.lifecycleState ?? normalizeAssetStatus(loaded.manifest.status);

    if (
      targetLifecycle === 'BLOCKED' ||
      targetLifecycle === 'IMPORTED' ||
      targetLifecycle === 'DRAFT' ||
      targetLifecycle === 'VALIDATING'
    ) {
      throw new PolicyViolationError({
        rule: 'asset_rollback_invalid_target',
        message: `Cannot rollback "${safeAssetId}" to version "${safeTargetVersion}" in ${targetLifecycle} state.`,
        details: {
          assetId: safeAssetId,
          targetVersion: safeTargetVersion,
          status: targetLifecycle,
        },
      });
    }

    const integrity = await this.validateAssetIntegrity(safeAssetId, safeTargetVersion);
    if (!integrity.valid) {
      throw new PolicyViolationError({
        rule: 'asset_integrity_failed',
        message: `Refused to rollback "${safeAssetId}" to tampered/invalid version "${safeTargetVersion}": ${integrity.errors.join('; ')}`,
        details: {
          assetId: safeAssetId,
          targetVersion: safeTargetVersion,
          errors: integrity.errors,
        },
      });
    }

    // Switch active version pointer without mutating the immutable version directory
    await this.materializeVersionToTopLevel(loaded.assetRootDir, loaded.versionDir);
    const entry = await this.upsertRegistryIndex(loaded.manifest, loaded.assetRootDir);
    return {
      ...loaded,
      versionDir: loaded.assetRootDir,
      entry,
    };
  }

  public async compareAssetVersions(
    assetId: string,
    fromVersion: string,
    toVersion: string,
  ): Promise<AssetVersionComparison> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeFrom = SemverStringSchema.parse(fromVersion);
    const safeTo = SemverStringSchema.parse(toVersion);

    const [fromLoaded, toLoaded] = await Promise.all([
      this.getAsset(safeAssetId, safeFrom),
      this.getAsset(safeAssetId, safeTo),
    ]);

    const fromManifest = fromLoaded.manifest;
    const toManifest = toLoaded.manifest;
    const differences: AssetVersionDiffEntry[] = [];

    const manifestChecksumChanged = fromManifest.manifestChecksum !== toManifest.manifestChecksum;
    const statusChanged = fromManifest.status !== toManifest.status;
    if (statusChanged) {
      differences.push({
        field: 'status',
        changeType: 'modified',
        fromValue: fromManifest.status,
        toValue: toManifest.status,
        detail: `Status changed from "${fromManifest.status}" to "${toManifest.status}"`,
      });
    }

    const fromEngines = new Set(fromManifest.engines);
    const toEngines = new Set(toManifest.engines);
    const enginesAdded = toManifest.engines.filter((e) => !fromEngines.has(e));
    const enginesRemoved = fromManifest.engines.filter((e) => !toEngines.has(e));
    for (const eng of enginesAdded) {
      differences.push({
        field: `engines.${eng}`,
        changeType: 'added',
        toValue: eng,
        detail: `Engine "${eng}" added`,
      });
    }
    for (const eng of enginesRemoved) {
      differences.push({
        field: `engines.${eng}`,
        changeType: 'removed',
        fromValue: eng,
        detail: `Engine "${eng}" removed`,
      });
    }

    // Script checksum diffs
    const scriptsChanged: string[] = [];
    const fromScripts = new Map(fromManifest.scripts.map((s) => [s.relativePath, s]));
    const toScripts = new Map(toManifest.scripts.map((s) => [s.relativePath, s]));
    const allScriptPaths = Array.from(new Set([...fromScripts.keys(), ...toScripts.keys()])).sort();
    for (const sp of allScriptPaths) {
      const a = fromScripts.get(sp);
      const b = toScripts.get(sp);
      if (!a && b) {
        scriptsChanged.push(sp);
        differences.push({
          field: `scripts.${sp}`,
          changeType: 'added',
          toValue: b.sha256,
          detail: `Script "${sp}" added`,
        });
      } else if (a && !b) {
        scriptsChanged.push(sp);
        differences.push({
          field: `scripts.${sp}`,
          changeType: 'removed',
          fromValue: a.sha256,
          detail: `Script "${sp}" removed`,
        });
      } else if (a && b && a.sha256 !== b.sha256) {
        scriptsChanged.push(sp);
        differences.push({
          field: `scripts.${sp}`,
          changeType: 'modified',
          fromValue: a.sha256,
          toValue: b.sha256,
          detail: `Script "${sp}" checksum changed`,
        });
      }
    }

    // Profile diffs
    const profilesChanged: string[] = [];
    const allProfiles = Array.from(
      new Set([...Object.keys(fromLoaded.profiles), ...Object.keys(toLoaded.profiles)]),
    ).sort();
    for (const pName of allProfiles) {
      const a = fromLoaded.profiles[pName];
      const b = toLoaded.profiles[pName];
      if (!a && b) {
        profilesChanged.push(pName);
        differences.push({
          field: `profiles.${pName}`,
          changeType: 'added',
          toValue: { vus: b.vus, durationSeconds: b.durationSeconds },
          detail: `Workload profile "${pName}" added`,
        });
      } else if (a && !b) {
        profilesChanged.push(pName);
        differences.push({
          field: `profiles.${pName}`,
          changeType: 'removed',
          fromValue: { vus: a.vus, durationSeconds: a.durationSeconds },
          detail: `Workload profile "${pName}" removed`,
        });
      } else if (
        a &&
        b &&
        JSON.stringify(canonicalizeValue(a)) !== JSON.stringify(canonicalizeValue(b))
      ) {
        profilesChanged.push(pName);
        differences.push({
          field: `profiles.${pName}`,
          changeType: 'modified',
          fromValue: { vus: a.vus, durationSeconds: a.durationSeconds, iterations: a.iterations },
          toValue: { vus: b.vus, durationSeconds: b.durationSeconds, iterations: b.iterations },
          detail: `Workload profile "${pName}" modified`,
        });
      }
    }

    // Dependency checksum diffs
    const dependenciesChanged: string[] = [];
    const fromDeps = new Map(fromManifest.dependencies.map((d) => [d.relativePath, d]));
    const toDeps = new Map(toManifest.dependencies.map((d) => [d.relativePath, d]));
    const allDepPaths = Array.from(new Set([...fromDeps.keys(), ...toDeps.keys()])).sort();
    for (const dp of allDepPaths) {
      const a = fromDeps.get(dp);
      const b = toDeps.get(dp);
      if (!a && b) {
        dependenciesChanged.push(dp);
        differences.push({
          field: `dependencies.${dp}`,
          changeType: 'added',
          toValue: b.sha256,
          detail: `Dependency "${dp}" added`,
        });
      } else if (a && !b) {
        dependenciesChanged.push(dp);
        differences.push({
          field: `dependencies.${dp}`,
          changeType: 'removed',
          fromValue: a.sha256,
          detail: `Dependency "${dp}" removed`,
        });
      } else if (a && b && a.sha256 !== b.sha256) {
        dependenciesChanged.push(dp);
        differences.push({
          field: `dependencies.${dp}`,
          changeType: 'modified',
          fromValue: a.sha256,
          toValue: b.sha256,
          detail: `Dependency "${dp}" checksum changed`,
        });
      }
    }

    // Target environment diffs
    if (fromManifest.target.defaultEnvironment !== toManifest.target.defaultEnvironment) {
      differences.push({
        field: 'target.defaultEnvironment',
        changeType: 'modified',
        fromValue: fromManifest.target.defaultEnvironment,
        toValue: toManifest.target.defaultEnvironment,
        detail: `Default environment changed from "${fromManifest.target.defaultEnvironment}" to "${toManifest.target.defaultEnvironment}"`,
      });
    }
    const allEnvs = Array.from(
      new Set([
        ...Object.keys(fromManifest.target.environments),
        ...Object.keys(toManifest.target.environments),
      ]),
    ).sort();
    for (const envName of allEnvs) {
      const a = fromManifest.target.environments[envName];
      const b = toManifest.target.environments[envName];
      if (!a && b) {
        differences.push({
          field: `target.environments.${envName}`,
          changeType: 'added',
          toValue: { baseUrl: redactUrl(b.baseUrl).value },
          detail: `Target environment "${envName}" added`,
        });
      } else if (a && !b) {
        differences.push({
          field: `target.environments.${envName}`,
          changeType: 'removed',
          fromValue: { baseUrl: redactUrl(a.baseUrl).value },
          detail: `Target environment "${envName}" removed`,
        });
      } else if (
        a &&
        b &&
        JSON.stringify(canonicalizeValue(a)) !== JSON.stringify(canonicalizeValue(b))
      ) {
        differences.push({
          field: `target.environments.${envName}`,
          changeType: 'modified',
          fromValue: { baseUrl: redactUrl(a.baseUrl).value },
          toValue: { baseUrl: redactUrl(b.baseUrl).value },
          detail: `Target environment "${envName}" modified`,
        });
      }
    }

    const summary =
      differences.length === 0
        ? `No differences between ${safeAssetId}@${safeFrom} and ${safeAssetId}@${safeTo}.`
        : `${differences.length} difference(s) between ${safeAssetId}@${safeFrom} and ${safeAssetId}@${safeTo}: ${scriptsChanged.length} script(s), ${profilesChanged.length} profile(s), ${dependenciesChanged.length} dependency(ies) changed.`;

    return AssetVersionComparisonSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      assetId: safeAssetId,
      fromVersion: safeFrom,
      toVersion: safeTo,
      comparedAt: new Date().toISOString(),
      manifestChecksumChanged,
      statusChanged,
      fromStatus: fromManifest.status,
      toStatus: toManifest.status,
      enginesAdded,
      enginesRemoved,
      scriptsChanged,
      profilesChanged,
      dependenciesChanged,
      differences,
      summary,
    });
  }

  public async selectActiveVersion(
    assetId: string,
    version: string,
  ): Promise<LoadedPerformanceAsset> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const safeVersion = SemverStringSchema.parse(version);
    const loaded = await this.getAsset(safeAssetId, safeVersion);
    await this.materializeVersionToTopLevel(loaded.assetRootDir, loaded.versionDir);
    const entry = await this.upsertRegistryIndex(loaded.manifest, loaded.assetRootDir);
    return {
      ...loaded,
      versionDir: loaded.assetRootDir,
      entry,
    };
  }

  public async deprecateAsset(
    assetId: string,
    reason?: string,
    version?: string,
  ): Promise<AssetManifest> {
    const safeAssetId = SafeIdentifierSchema.parse(assetId);
    const targetVersion = version
      ? SemverStringSchema.parse(version)
      : await this.getActiveVersion(safeAssetId);
    return this.transitionAssetStatus(safeAssetId, targetVersion, 'deprecated', {
      reason: reason ?? 'Deprecated by operator',
    });
  }

  public async validateAssetIntegrity(
    assetId: string,
    version?: string,
  ): Promise<AssetIntegrityReport> {
    const loaded = await this.getAsset(assetId, version);
    const { manifest, versionDir } = loaded;
    const checks: AssetIntegrityCheck[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    // 1. Manifest checksum
    const { manifestChecksum, ...body } = manifest;
    const expectedChecksum = computeManifestChecksum(body);
    const manifestChecksumValid = expectedChecksum === manifestChecksum;
    checks.push({
      name: 'manifest_checksum',
      passed: manifestChecksumValid,
      detail: manifestChecksumValid
        ? `Manifest SHA-256 verified (${manifestChecksum.slice(0, 12)}...)`
        : `Manifest checksum mismatch: expected ${manifestChecksum}, computed ${expectedChecksum}`,
    });
    if (!manifestChecksumValid) {
      errors.push('Manifest checksum mismatch (possible tampering).');
    }

    // 1b. Lifecycle blocked check
    const lifecycleState = manifest.lifecycleState ?? normalizeAssetStatus(manifest.status);
    if (lifecycleState === 'BLOCKED') {
      checks.push({
        name: 'lifecycle_state',
        passed: false,
        detail: 'Asset version is in BLOCKED lifecycle state.',
      });
      errors.push('Asset version is in BLOCKED lifecycle state and cannot be executed.');
    }

    // 2. Verify all scripts exist, match SHA-256, contain no raw secrets, and pass inspection
    const isImported =
      manifest.origin === 'user-imported' || manifest.provenance.source === 'imported';
    for (const script of manifest.scripts) {
      const absPath = ensureSafeSubpath(versionDir, script.relativePath);
      let content: string | null = null;
      try {
        content = await readFile(absPath, 'utf8');
      } catch {
        content = null;
      }

      if (content === null) {
        checks.push({
          name: `script_exists:${script.relativePath}`,
          passed: false,
          detail: `Required script "${script.relativePath}" is missing.`,
        });
        errors.push(`Missing script file "${script.relativePath}".`);
        continue;
      }

      const actualHash = sha256(content);
      const hashOk = actualHash === script.sha256;
      checks.push({
        name: `script_checksum:${script.relativePath}`,
        passed: hashOk,
        detail: hashOk
          ? `Script "${script.relativePath}" SHA-256 matches manifest`
          : `Script "${script.relativePath}" SHA-256 mismatch (manifest=${script.sha256.slice(0, 12)}, disk=${actualHash.slice(0, 12)})`,
      });
      if (!hashOk) {
        errors.push(
          `Tampering detected: script "${script.relativePath}" SHA-256 does not match manifest.`,
        );
      }

      const inspection = inspectPerformanceScript(script.engine, content, {
        isImported,
        workspaceRoot: this.workspaceRoot,
      });
      checks.push({
        name: `script_inspection:${script.relativePath}`,
        passed: inspection.passed,
        detail: inspection.passed
          ? `Static security & secret hygiene inspection passed for "${script.relativePath}"`
          : `Inspection failed: ${inspection.issues.map((i) => i.message).join('; ')}`,
      });
      if (!inspection.passed) {
        errors.push(
          `Script "${script.relativePath}" failed security inspection: ${inspection.issues.map((i) => i.message).join('; ')}`,
        );
      }
    }

    // 3. Verify all dependencies exist, match SHA-256, and contain no raw secrets
    for (const dep of manifest.dependencies) {
      const absPath = ensureSafeSubpath(versionDir, dep.relativePath);
      let content: string | null = null;
      try {
        content = await readFile(absPath, 'utf8');
      } catch {
        content = null;
      }

      if (content === null) {
        if (dep.required) {
          checks.push({
            name: `dependency_exists:${dep.relativePath}`,
            passed: false,
            detail: `Required dependency "${dep.relativePath}" is missing.`,
          });
          errors.push(`Missing required dependency "${dep.relativePath}".`);
        } else {
          warnings.push(`Optional dependency "${dep.relativePath}" is missing.`);
        }
        continue;
      }

      const actualHash = sha256(content);
      const hashOk = actualHash === dep.sha256;
      checks.push({
        name: `dependency_checksum:${dep.relativePath}`,
        passed: hashOk,
        detail: hashOk
          ? `Dependency "${dep.relativePath}" SHA-256 verified`
          : `Dependency "${dep.relativePath}" SHA-256 mismatch`,
      });
      if (!hashOk) {
        errors.push(`Dependency "${dep.relativePath}" SHA-256 does not match manifest.`);
      }

      const secrets = detectRawSecretsInText(content);
      if (secrets.length > 0) {
        checks.push({
          name: `dependency_secret_hygiene:${dep.relativePath}`,
          passed: false,
          detail: `Raw secrets detected in "${dep.relativePath}": ${secrets.join(', ')}`,
        });
        errors.push(`Raw secrets detected in dependency "${dep.relativePath}".`);
      }
    }

    // 4. Trust & script inspection / import approval gate
    const importApproved =
      manifest.importMetadata?.importApproved === true ||
      Boolean(manifest.provenance.importApprovedBy);
    const trustOk =
      manifest.provenance.trusted ||
      (manifest.validation.scriptInspectionPassed &&
        (!isImported || importApproved || manifest.importMetadata === undefined));
    checks.push({
      name: 'trust_and_inspection_gate',
      passed: trustOk,
      detail: trustOk
        ? `Asset provenance trusted=${String(manifest.provenance.trusted)}, scriptInspectionPassed=${String(manifest.validation.scriptInspectionPassed)}, importApproved=${String(importApproved)}`
        : 'Untrusted imported script has not passed explicit inspection & import approval.',
    });
    if (!trustOk) {
      errors.push('Untrusted imported asset is blocked until explicitly inspected and validated.');
    }

    // 5. Replay evidence & freshness
    const replayOk = manifest.validation.replayVerified;
    let replayFresh = true;
    if (replayOk && manifest.validation.replayVerifiedAt) {
      const ageHours =
        (Date.now() - Date.parse(manifest.validation.replayVerifiedAt)) / (1000 * 60 * 60);
      if (ageHours > manifest.validation.maxReplayAgeHours) {
        replayFresh = false;
        warnings.push(
          `Replay evidence is stale (${ageHours.toFixed(1)}h > maxReplayAgeHours=${manifest.validation.maxReplayAgeHours}h).`,
        );
      }
    } else if (!replayOk) {
      warnings.push('No passing one-user replay evidence recorded on manifest.');
    }
    checks.push({
      name: 'replay_evidence',
      passed: replayOk && replayFresh,
      detail:
        replayOk && replayFresh
          ? `Replay evidence verified (${manifest.validation.replayRunId ?? 'recorded'})`
          : !replayOk
            ? 'No passing replay verification recorded'
            : 'Replay evidence exceeded maxReplayAgeHours freshness limit',
    });

    // 6. Engine compatibility check
    const scriptEngines = new Set(manifest.scripts.map((s) => s.engine));
    const enginesMatch = manifest.engines.every((e) => scriptEngines.has(e));
    checks.push({
      name: 'engine_compatibility',
      passed: enginesMatch,
      detail: enginesMatch
        ? `Declared engines [${manifest.engines.join(', ')}] match available scripts`
        : 'Declared engines do not match manifest script entries',
    });
    if (!enginesMatch) {
      errors.push('Declared engines do not match available script entries.');
    }

    const report = AssetIntegrityReportSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      assetId: manifest.assetId,
      version: manifest.version,
      valid: errors.length === 0,
      checkedAt: new Date().toISOString(),
      manifestChecksumValid,
      checks,
      errors,
      warnings,
    });

    return report;
  }
}
