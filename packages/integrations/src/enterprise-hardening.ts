import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { redactUnknownValue } from '@ape/policy';
import {
  AdapterPluginDescriptorSchema,
  ApeError,
  AuditChainVerificationSchema,
  AuditLogEntrySchema,
  BackupManifestSchema,
  CURRENT_SCHEMA_VERSION,
  PolicyViolationError,
  SafeIdentifierSchema,
  SchemaCompatibilityReportSchema,
  atomicWriteFile,
  atomicWriteJson,
  canonicalJsonStringify,
  withFileLock,
  type AdapterPluginDescriptor,
  type AuditChainVerification,
  type AuditLogEntry,
  type BackupFileEntry,
  type BackupManifest,
  type SchemaCompatibilityReport,
} from '@ape/shared';

const GENESIS_HASH = 'GENESIS';

function computeAuditEntryHash(entryWithoutHash: Omit<AuditLogEntry, 'entryHash'>): string {
  return createHash('sha256').update(canonicalJsonStringify(entryWithoutHash)).digest('hex');
}

/**
 * Tamper-evident, hash-chained append-only local audit log under `.ape/state/audit-log.ndjson`.
 * Automatically redacts secrets before writing to disk.
 */
export class TamperEvidentAuditLogger {
  private readonly logPath: string;

  public constructor(workspaceRoot: string) {
    this.logPath = join(workspaceRoot, '.ape', 'state', 'audit-log.ndjson');
  }

  public getLogPath(): string {
    return this.logPath;
  }

  public async record(params: {
    actor: string;
    action: string;
    resource: string;
    outcome: AuditLogEntry['outcome'];
    details?: Record<string, unknown>;
  }): Promise<AuditLogEntry> {
    await mkdir(dirname(this.logPath), { recursive: true });
    return withFileLock(this.logPath, async () => {
      let existingRaw = '';
      try {
        existingRaw = await readFile(this.logPath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      const existingLines = existingRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const lastLine = existingLines[existingLines.length - 1];
      const prev = lastLine ? AuditLogEntrySchema.parse(JSON.parse(lastLine)) : undefined;
      const sequence = prev ? prev.sequence + 1 : 1;
      const prevHash = prev ? prev.entryHash : GENESIS_HASH;

      const redactedDetails = redactUnknownValue(params.details ?? {}).value as Record<
        string,
        unknown
      >;

      const base: Omit<AuditLogEntry, 'entryHash'> = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        sequence,
        timestamp: new Date().toISOString(),
        actor: params.actor,
        action: params.action,
        resource: params.resource,
        outcome: params.outcome,
        details: redactedDetails,
        prevHash,
      };

      const entry = AuditLogEntrySchema.parse({
        ...base,
        entryHash: computeAuditEntryHash(base),
      });

      const nextContent =
        existingLines.length > 0
          ? `${existingLines.join('\n')}\n${JSON.stringify(entry)}\n`
          : `${JSON.stringify(entry)}\n`;
      await atomicWriteFile(this.logPath, nextContent);
      return entry;
    });
  }

  public async readAll(): Promise<AuditLogEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.logPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    const entries: AuditLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries.push(AuditLogEntrySchema.parse(JSON.parse(trimmed)));
    }
    return entries;
  }

  /**
   * Verifies the full SHA-256 hash chain from sequence 1..N, flagging any edited,
   * reordered, inserted, or deleted entry.
   */
  public async verifyChain(): Promise<AuditChainVerification> {
    let raw: string;
    try {
      raw = await readFile(this.logPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return AuditChainVerificationSchema.parse({ valid: true, entriesChecked: 0 });
      }
      throw err;
    }

    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    let expectedPrev = GENESIS_HASH;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!line) continue;
      const expectedSeq = idx + 1;
      let parsed: AuditLogEntry;
      try {
        parsed = AuditLogEntrySchema.parse(JSON.parse(line));
      } catch (err) {
        return AuditChainVerificationSchema.parse({
          valid: false,
          entriesChecked: idx,
          tamperedSequence: expectedSeq,
          reason: `Malformed audit log line ${expectedSeq}: ${(err as Error).message}`,
        });
      }

      if (parsed.sequence !== expectedSeq || parsed.prevHash !== expectedPrev) {
        return AuditChainVerificationSchema.parse({
          valid: false,
          entriesChecked: idx,
          tamperedSequence: expectedSeq,
          reason: `Audit chain discontinuity at sequence ${expectedSeq} (expected prevHash=${expectedPrev}, found=${parsed.prevHash})`,
        });
      }

      const { entryHash, ...withoutHash } = parsed;
      const recomputed = computeAuditEntryHash(withoutHash);
      if (recomputed !== entryHash) {
        return AuditChainVerificationSchema.parse({
          valid: false,
          entriesChecked: idx,
          tamperedSequence: expectedSeq,
          reason: `Audit entry hash mismatch at sequence ${expectedSeq} (tampering detected)`,
        });
      }

      expectedPrev = entryHash;
    }

    return AuditChainVerificationSchema.parse({
      valid: true,
      entriesChecked: lines.length,
    });
  }
}

function isSecretVaultSegment(segment: string): boolean {
  return segment.toLowerCase().startsWith('.secrets');
}

function hasSecretVaultPathSegment(relPosixPath: string): boolean {
  return relPosixPath
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.length > 0 && isSecretVaultSegment(seg));
}

async function collectFilesRecursive(rootDir: string, baseRoot: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  for (const entry of entries) {
    // Never include any .secrets* file or directory (root or nested), including
    // .secrets.local.json, .secrets.key.dpapi, and future .secrets* variants.
    if (isSecretVaultSegment(entry.name)) continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFilesRecursive(full, baseRoot)));
    } else if (entry.isFile()) {
      out.push(relative(baseRoot, full).split(sep).join('/'));
    }
  }
  return out;
}

function assertContainedPath(baseDir: string, relPosixPath: string): string {
  const normalized = normalize(relPosixPath).replace(/\\/g, '/');
  if (normalized.startsWith('..') || normalized.startsWith('/')) {
    throw new ApeError({
      code: 'PATH_TRAVERSAL_BLOCKED',
      message: `Refused unsafe backup path "${relPosixPath}"`,
    });
  }
  const absBase = resolve(baseDir);
  const absTarget = resolve(absBase, normalized);
  if (absTarget !== absBase && !absTarget.startsWith(`${absBase}${sep}`)) {
    throw new ApeError({
      code: 'PATH_TRAVERSAL_BLOCKED',
      message: `Resolved backup path "${absTarget}" escapes target directory "${absBase}"`,
    });
  }
  return absTarget;
}

/**
 * Creates a self-contained local filesystem backup of `.ape/` and `artifacts/`
 * with per-file SHA-256 checksums and an overall manifest hash (excluding all `.secrets*`
 * files and directories, including `.secrets.local.json` and `.secrets.key.dpapi`).
 */
export async function createWorkspaceBackup(
  workspaceRoot: string,
  backupDestinationDir: string,
): Promise<{ manifest: BackupManifest; manifestPath: string }> {
  const absWorkspace = resolve(workspaceRoot);
  const absBackup = resolve(backupDestinationDir);
  const filesRoot = join(absBackup, 'files');
  await mkdir(filesRoot, { recursive: true });

  const relPaths = [
    ...(await collectFilesRecursive(join(absWorkspace, '.ape'), absWorkspace)),
    ...(await collectFilesRecursive(join(absWorkspace, 'artifacts'), absWorkspace)),
  ].sort();

  const entries: BackupFileEntry[] = [];
  let totalBytes = 0;

  for (const relPath of relPaths) {
    const srcPath = assertContainedPath(absWorkspace, relPath);
    const dstPath = assertContainedPath(filesRoot, relPath);
    await mkdir(dirname(dstPath), { recursive: true });
    await copyFile(srcPath, dstPath);
    const buf = await readFile(dstPath);
    const st = await stat(dstPath);
    totalBytes += st.size;
    entries.push({
      relativePath: relPath,
      sizeBytes: st.size,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }

  const backupId = SafeIdentifierSchema.parse(`bkp-${randomUUID().slice(0, 8)}`);
  const createdAt = new Date().toISOString();
  const basePayload = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    backupId,
    createdAt,
    fileCount: entries.length,
    totalBytes,
    entries,
  };
  const manifestSha256 = createHash('sha256')
    .update(canonicalJsonStringify(basePayload))
    .digest('hex');

  const manifest = BackupManifestSchema.parse({
    ...basePayload,
    manifestSha256,
  });
  const manifestPath = join(absBackup, 'backup-manifest.json');
  await atomicWriteJson(manifestPath, manifest);
  return { manifest, manifestPath };
}

/**
 * Verifies every file and manifest digest inside a local backup directory.
 */
export async function verifyWorkspaceBackup(backupDir: string): Promise<{
  valid: boolean;
  manifest?: BackupManifest;
  mismatches: string[];
}> {
  const absBackup = resolve(backupDir);
  const manifestPath = join(absBackup, 'backup-manifest.json');
  const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const manifest = BackupManifestSchema.parse(raw);

  const { manifestSha256, ...rest } = manifest;
  const expectedManifestHash = createHash('sha256')
    .update(canonicalJsonStringify(rest))
    .digest('hex');
  const mismatches: string[] = [];
  if (expectedManifestHash !== manifestSha256) {
    mismatches.push('Manifest SHA-256 hash mismatch');
  }

  const filesRoot = join(absBackup, 'files');
  for (const entry of manifest.entries) {
    const filePath = assertContainedPath(filesRoot, entry.relativePath);
    try {
      const buf = await readFile(filePath);
      const actual = createHash('sha256').update(buf).digest('hex');
      if (actual !== entry.sha256) {
        mismatches.push(`Checksum mismatch for ${entry.relativePath}`);
      }
    } catch {
      mismatches.push(`Missing backup file ${entry.relativePath}`);
    }
  }

  return { valid: mismatches.length === 0, manifest, mismatches };
}

/**
 * Verifies backup integrity first, then restores `.ape/` and `artifacts/` cleanly
 * into `targetWorkspaceRoot` with strict path-traversal containment.
 */
export async function restoreWorkspaceBackup(
  backupDir: string,
  targetWorkspaceRoot: string,
): Promise<{ restoredFiles: number; backupId: string }> {
  const verification = await verifyWorkspaceBackup(backupDir);
  if (!verification.valid || !verification.manifest) {
    throw new ApeError({
      code: 'BACKUP_INTEGRITY_FAILED',
      message: `Refusing to restore corrupted backup: ${verification.mismatches.join('; ')}`,
    });
  }

  const absBackupFiles = join(resolve(backupDir), 'files');
  const absTarget = resolve(targetWorkspaceRoot);

  // Enforce strict restore scope (.ape/ or artifacts/ only) and never overwrite .secrets.local.json
  for (const entry of verification.manifest.entries) {
    const normalizedRel = normalize(entry.relativePath).replace(/\\/g, '/');
    const isAllowedScope =
      normalizedRel.startsWith('.ape/') || normalizedRel.startsWith('artifacts/');
    if (!isAllowedScope) {
      throw new PolicyViolationError({
        rule: 'backup_restore_scope',
        message: `Refusing to restore backup entry "${entry.relativePath}" outside permitted .ape/ and artifacts/ directories`,
        details: { relativePath: entry.relativePath },
      });
    }
    if (hasSecretVaultPathSegment(normalizedRel)) {
      throw new PolicyViolationError({
        rule: 'backup_restore_secret_guard',
        message: `Refusing to restore sensitive local secret file "${entry.relativePath}" from backup`,
        details: { relativePath: entry.relativePath },
      });
    }
    // Validate containment before writing any files
    assertContainedPath(absBackupFiles, entry.relativePath);
    assertContainedPath(absTarget, entry.relativePath);
  }

  for (const entry of verification.manifest.entries) {
    const src = assertContainedPath(absBackupFiles, entry.relativePath);
    const dst = assertContainedPath(absTarget, entry.relativePath);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }
  return {
    restoredFiles: verification.manifest.entries.length,
    backupId: verification.manifest.backupId,
  };
}

/**
 * Validates schemaVersion compatibility across `.ape/` JSON configuration and state files
 * to enforce non-breaking schema evolution.
 */
export async function validateWorkspaceSchemas(
  workspaceRoot: string,
): Promise<SchemaCompatibilityReport> {
  const absWorkspace = resolve(workspaceRoot);
  const currentMajor = CURRENT_SCHEMA_VERSION.split('.')[0] ?? '1';
  const relFiles = (await collectFilesRecursive(join(absWorkspace, '.ape'), absWorkspace)).filter(
    (f) => f.endsWith('.json'),
  );

  const incompatibleFiles: SchemaCompatibilityReport['incompatibleFiles'] = [];
  const warnings: string[] = [];
  let checkedFiles = 0;

  for (const rel of relFiles) {
    const abs = assertContainedPath(absWorkspace, rel);
    checkedFiles += 1;
    try {
      const parsed: unknown = JSON.parse(await readFile(abs, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const sv = (parsed as Record<string, unknown>)['schemaVersion'];
        if (typeof sv === 'string') {
          const foundMajor = sv.split('.')[0];
          if (foundMajor !== currentMajor) {
            incompatibleFiles.push({
              filePath: rel,
              foundVersion: sv,
              reason: `Major schema version mismatch (found ${sv}, expected major ${currentMajor}.x)`,
            });
          }
        }
      }
    } catch (err) {
      incompatibleFiles.push({
        filePath: rel,
        foundVersion: 'invalid-json',
        reason: `Failed to parse JSON: ${(err as Error).message}`,
      });
    }
  }

  return SchemaCompatibilityReportSchema.parse({
    compatible: incompatibleFiles.length === 0,
    currentSchemaVersion: CURRENT_SCHEMA_VERSION,
    checkedFiles,
    incompatibleFiles,
    warnings,
  });
}

/**
 * Provider-neutral extensibility registry for LLM providers, load engines, monitoring sources,
 * and browser exploration adapters. Explicitly prohibits treating IDE assistants (Cursor/Copilot)
 * as automatic runtime production LLM providers.
 */
export class AdapterPluginRegistry {
  private readonly plugins = new Map<string, AdapterPluginDescriptor>();

  public register(descriptor: AdapterPluginDescriptor): void {
    const parsed = AdapterPluginDescriptorSchema.parse(descriptor);
    this.plugins.set(parsed.id, parsed);
  }

  public get(id: string): AdapterPluginDescriptor | undefined {
    return this.plugins.get(id);
  }

  public list(kind?: AdapterPluginDescriptor['kind']): AdapterPluginDescriptor[] {
    const all = [...this.plugins.values()];
    return (kind ? all.filter((p) => p.kind === kind) : all).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
  }
}

export function createDefaultAdapterPluginRegistry(): AdapterPluginRegistry {
  const reg = new AdapterPluginRegistry();
  reg.register({
    id: 'deterministic-dev-planner',
    kind: 'llm_provider',
    name: 'Deterministic Local Planner Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: true,
    requiresNetwork: false,
    description:
      'Deterministic local development and test planner (not an autonomous LLM; provider-neutral runtime LLM adapters plug in explicitly).',
  });
  reg.register({
    id: 'local-k6-engine',
    kind: 'load_engine',
    name: 'Local k6 Load Engine Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: false,
    description: 'Executes compiled k6 scripts via local k6 CLI binary with NDJSON result parsing.',
  });
  reg.register({
    id: 'local-jmeter-engine',
    kind: 'load_engine',
    name: 'Local Apache JMeter Load Engine Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: false,
    description:
      'Executes compiled JMX plans via local Apache JMeter binary with CSV/XML JTL parsing.',
  });
  reg.register({
    id: 'blazemeter-cloud-engine',
    kind: 'load_engine',
    name: 'BlazeMeter Cloud Execution Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: true,
    description:
      'Uploads scripts and orchestrates remote cloud load tests on BlazeMeter when explicitly configured.',
  });
  reg.register({
    id: 'datadog-monitoring',
    kind: 'monitoring',
    name: 'Datadog Monitoring Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: true,
    description:
      'Queries Datadog APM/infrastructure time-series metrics via LocalSecretProvider when explicitly configured.',
  });
  reg.register({
    id: 'ego-lite-browser',
    kind: 'browser',
    name: 'ego(lite) Browser Exploration Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: true,
    description: 'Policy-guarded read-only browser exploration adapter for user journey discovery.',
  });
  reg.register({
    id: 'playwright-browser',
    kind: 'browser',
    name: 'Playwright Deterministic Browser Adapter',
    version: '1.0.0',
    isDeterministicTestAdapter: false,
    requiresNetwork: true,
    description: 'Deterministic Playwright browser automation adapter for application discovery.',
  });
  return reg;
}
