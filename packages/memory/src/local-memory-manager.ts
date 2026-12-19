import { readdir, rm } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import {
  AgentMemoryRecordSchema,
  CURRENT_SCHEMA_VERSION,
  MemoryCategorySchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteFile,
  atomicWriteJson,
  createSilentLogger,
  ensureApeWorkspace,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AgentMemoryFacade,
  type AgentMemoryRecord,
  type ApePaths,
  type MemoryCategory,
  type StructuredLogger,
} from '@ape/shared';
import {
  MemoryIndexFileSchema,
  computeRecordChecksum,
  parseJsonRecord,
  parseMarkdownRecord,
  serializeMarkdownRecord,
  type MemoryIndexEntry,
  type MemoryIndexFile,
} from './memory-format.js';

export interface PutJsonMemoryInput {
  id: string;
  applicationId?: string;
  category: MemoryCategory;
  title: string;
  tags?: string[];
  content: Record<string, unknown>;
  sourceAgentId?: string;
  sourceTaskId?: string;
  confidence?: number;
}

export interface PutMarkdownMemoryInput {
  id: string;
  applicationId?: string;
  category: MemoryCategory;
  title: string;
  tags?: string[];
  markdownBody: string;
  content?: Record<string, unknown>;
  sourceAgentId?: string;
  sourceTaskId?: string;
  confidence?: number;
}

export interface MemorySearchQuery {
  applicationId?: string;
  includeGlobal?: boolean;
  category?: MemoryCategory;
  tags?: string[];
  matchAllTags?: boolean;
  text?: string;
}

export interface MemoryInspectionReport {
  records: AgentMemoryRecord[];
  corruptedFiles: Array<{
    filePath: string;
    reason: string;
    recoveryHint: string;
  }>;
}

export class LocalMemoryManager {
  private readonly paths: ApePaths;
  private readonly logger: StructuredLogger;

  public constructor(workspaceRoot: string, logger?: StructuredLogger) {
    this.paths = resolveApePaths(workspaceRoot);
    this.logger = logger ?? createSilentLogger({ component: 'LocalMemoryManager' });
  }

  public async initialize(): Promise<void> {
    await ensureApeWorkspace(this.paths.workspaceRoot);
  }

  public async putJson(input: PutJsonMemoryInput): Promise<AgentMemoryRecord> {
    const validatedCategory = this.parseCategory(input.category);
    const validatedAppId = this.parseIdentifier(input.applicationId ?? '_global', 'applicationId');
    const validatedId = this.parseIdentifier(input.id, 'id');
    const tags = this.normalizeTags(input.tags ?? []);

    const filePath = this.resolveRecordPath(validatedCategory, validatedAppId, validatedId, 'json');
    const mdPath = this.resolveRecordPath(
      validatedCategory,
      validatedAppId,
      validatedId,
      'markdown',
    );

    const record = await withFileLock(filePath, async () => {
      const existing = await this.readExistingTimestamp(filePath);
      const now = new Date().toISOString();

      const draft = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: validatedId,
        applicationId: validatedAppId,
        category: validatedCategory,
        format: 'json' as const,
        title: input.title,
        tags,
        content: input.content,
        sourceAgentId: input.sourceAgentId,
        sourceTaskId: input.sourceTaskId,
        confidence: input.confidence ?? 1,
      };

      const checksum = computeRecordChecksum(draft);
      const parsed = AgentMemoryRecordSchema.safeParse({
        ...draft,
        checksum,
        createdAt: existing ?? now,
        updatedAt: now,
      });

      if (!parsed.success) {
        throw new ValidationError('Memory record failed validation before persistence', {
          issues: parsed.error.issues,
        });
      }

      assertNoRawSecretsInSerializedData(
        parsed.data,
        `memory:${validatedCategory}/${validatedAppId}/${validatedId}`,
      );

      await atomicWriteJson(filePath, parsed.data);
      await rm(mdPath, { force: true }).catch(() => undefined);
      return parsed.data;
    });

    await this.upsertIndexEntry(record, filePath);
    this.logger.debug('Persisted JSON memory record', {
      id: record.id,
      applicationId: record.applicationId,
      category: record.category,
    });
    return record;
  }

  public async putMarkdown(input: PutMarkdownMemoryInput): Promise<AgentMemoryRecord> {
    const validatedCategory = this.parseCategory(input.category);
    const validatedAppId = this.parseIdentifier(input.applicationId ?? '_global', 'applicationId');
    const validatedId = this.parseIdentifier(input.id, 'id');
    const tags = this.normalizeTags(input.tags ?? []);

    const filePath = this.resolveRecordPath(
      validatedCategory,
      validatedAppId,
      validatedId,
      'markdown',
    );
    const jsonPath = this.resolveRecordPath(validatedCategory, validatedAppId, validatedId, 'json');

    const record = await withFileLock(filePath, async () => {
      const existing = await this.readExistingTimestamp(filePath);
      const now = new Date().toISOString();

      const draft = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: validatedId,
        applicationId: validatedAppId,
        category: validatedCategory,
        format: 'markdown' as const,
        title: input.title,
        tags,
        content: input.content ?? {},
        markdownBody: input.markdownBody,
        sourceAgentId: input.sourceAgentId,
        sourceTaskId: input.sourceTaskId,
        confidence: input.confidence ?? 1,
      };

      const checksum = computeRecordChecksum(draft);
      const parsed = AgentMemoryRecordSchema.safeParse({
        ...draft,
        checksum,
        createdAt: existing ?? now,
        updatedAt: now,
      });

      if (!parsed.success) {
        throw new ValidationError('Markdown memory record failed validation before persistence', {
          issues: parsed.error.issues,
        });
      }

      const serialized = serializeMarkdownRecord(parsed.data);
      assertNoRawSecretsInSerializedData(
        serialized,
        `memory:${validatedCategory}/${validatedAppId}/${validatedId}.md`,
      );
      await atomicWriteFile(filePath, serialized);
      await rm(jsonPath, { force: true }).catch(() => undefined);
      return parsed.data;
    });

    await this.upsertIndexEntry(record, filePath);
    this.logger.debug('Persisted Markdown memory record', {
      id: record.id,
      applicationId: record.applicationId,
      category: record.category,
    });
    return record;
  }

  /**
   * Safely retrieves a memory record. Returns `null` if the record does not exist.
   * Throws recoverable `StorageCorruptionError` if the file exists on disk but is corrupted.
   */
  public async get(params: {
    category: MemoryCategory;
    id: string;
    applicationId?: string;
  }): Promise<AgentMemoryRecord | null> {
    const validatedCategory = this.parseCategory(params.category);
    const validatedAppId = this.parseIdentifier(params.applicationId ?? '_global', 'applicationId');
    const validatedId = this.parseIdentifier(params.id, 'id');

    const jsonPath = this.resolveRecordPath(validatedCategory, validatedAppId, validatedId, 'json');
    const jsonRaw = await safeReadText(jsonPath);
    if (jsonRaw !== null) {
      return parseJsonRecord(jsonRaw, jsonPath);
    }

    const mdPath = this.resolveRecordPath(
      validatedCategory,
      validatedAppId,
      validatedId,
      'markdown',
    );
    const mdRaw = await safeReadText(mdPath);
    if (mdRaw !== null) {
      return parseMarkdownRecord(mdRaw, mdPath);
    }

    return null;
  }

  public async delete(params: {
    category: MemoryCategory;
    id: string;
    applicationId?: string;
  }): Promise<boolean> {
    const validatedCategory = this.parseCategory(params.category);
    const validatedAppId = this.parseIdentifier(params.applicationId ?? '_global', 'applicationId');
    const validatedId = this.parseIdentifier(params.id, 'id');

    const jsonPath = this.resolveRecordPath(validatedCategory, validatedAppId, validatedId, 'json');
    const mdPath = this.resolveRecordPath(
      validatedCategory,
      validatedAppId,
      validatedId,
      'markdown',
    );

    let removed = false;
    await withFileLock(jsonPath, async () => {
      if ((await safeReadText(jsonPath)) !== null) {
        await rm(jsonPath, { force: true });
        removed = true;
      }
      if ((await safeReadText(mdPath)) !== null) {
        await rm(mdPath, { force: true });
        removed = true;
      }
    });

    if (removed) {
      await this.removeIndexEntry(
        this.makeIndexKey(validatedCategory, validatedAppId, validatedId),
      );
    }
    return removed;
  }

  /**
   * Searches local memory with strict application isolation by default,
   * supporting filtering by application, category, tags, and free-text.
   */
  public async search(query: MemorySearchQuery = {}): Promise<AgentMemoryRecord[]> {
    const inspection = await this.inspect(query);
    return inspection.records;
  }

  /**
   * Scans memory matching `query` while isolating corrupted files into a recoverable diagnostic list.
   */
  public async inspect(query: MemorySearchQuery = {}): Promise<MemoryInspectionReport> {
    const categories = query.category
      ? [this.parseCategory(query.category)]
      : MemoryCategorySchema.options;
    const requestedApp =
      query.applicationId !== undefined
        ? this.parseIdentifier(query.applicationId, 'applicationId')
        : undefined;
    const requiredTags = query.tags ? this.normalizeTags(query.tags) : [];
    const matchAllTags = query.matchAllTags ?? true;
    const normalizedText = query.text?.trim().toLowerCase();

    const records: AgentMemoryRecord[] = [];
    const corruptedFiles: MemoryInspectionReport['corruptedFiles'] = [];

    for (const category of categories) {
      const categoryDir = this.paths.memoryCategories[category];
      const appDirs = await this.safeListSubdirectories(categoryDir);

      for (const appDirName of appDirs) {
        if (requestedApp !== undefined) {
          const matchesTarget = appDirName === requestedApp;
          const matchesGlobal = Boolean(query.includeGlobal) && appDirName === '_global';
          if (!matchesTarget && !matchesGlobal) {
            continue;
          }
        }

        const appDirPath = ensureSafeSubpath(categoryDir, appDirName);
        const fileNames = await this.safeListFiles(appDirPath);

        for (const fileName of fileNames) {
          const ext = extname(fileName).toLowerCase();
          if (ext !== '.json' && ext !== '.md') {
            continue;
          }
          const fullPath = ensureSafeSubpath(appDirPath, fileName);
          const raw = await safeReadText(fullPath);
          if (raw === null) {
            continue;
          }

          try {
            const record =
              ext === '.json' ? parseJsonRecord(raw, fullPath) : parseMarkdownRecord(raw, fullPath);

            if (record.category !== category || record.applicationId !== appDirName) {
              throw new StorageCorruptionError({
                filePath: fullPath,
                reason: `Record location (${category}/${appDirName}) does not match internal metadata (${record.category}/${record.applicationId})`,
                recoveryHint: 'Move file to matching directory or update record metadata.',
              });
            }

            if (requiredTags.length > 0) {
              const tagMatches = matchAllTags
                ? requiredTags.every((t) => record.tags.includes(t))
                : requiredTags.some((t) => record.tags.includes(t));
              if (!tagMatches) {
                continue;
              }
            }

            if (normalizedText) {
              const haystack = [
                record.id,
                record.title,
                record.tags.join(' '),
                record.markdownBody ?? '',
                JSON.stringify(record.content),
              ]
                .join(' ')
                .toLowerCase();
              if (!haystack.includes(normalizedText)) {
                continue;
              }
            }

            records.push(record);
          } catch (err) {
            if (err instanceof StorageCorruptionError) {
              corruptedFiles.push({
                filePath: err.filePath,
                reason: String(err.details['reason'] ?? err.message),
                recoveryHint: err.recoveryHint,
              });
              this.logger.warn('Detected corrupted memory file during scan', {
                filePath: err.filePath,
                reason: err.message,
              });
            } else {
              throw err;
            }
          }
        }
      }
    }

    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return { records, corruptedFiles };
  }

  public async rebuildIndex(): Promise<MemoryIndexFile> {
    const inspection = await this.inspect();
    return withFileLock(this.paths.memoryIndexFile, async () => {
      const entries: Record<string, MemoryIndexEntry> = {};
      for (const rec of inspection.records) {
        const filePath = this.resolveRecordPath(
          rec.category,
          rec.applicationId,
          rec.id,
          rec.format,
        );
        const key = this.makeIndexKey(rec.category, rec.applicationId, rec.id);
        entries[key] = {
          key,
          id: rec.id,
          applicationId: rec.applicationId,
          category: rec.category,
          format: rec.format,
          title: rec.title,
          tags: rec.tags,
          relativePath: relative(this.paths.apeDir, filePath).replace(/\\/g, '/'),
          updatedAt: rec.updatedAt,
        };
      }
      const indexFile: MemoryIndexFile = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        entries,
      };
      await atomicWriteJson(this.paths.memoryIndexFile, indexFile);
      return indexFile;
    });
  }

  /**
   * Creates an application-isolated facade passed into `AgentContext.memory`.
   */
  public createAgentFacade(params: {
    agentId: string;
    taskId: string;
    applicationId?: string;
    allowWrites?: boolean;
  }): AgentMemoryFacade {
    const boundApp = params.applicationId ?? '_global';
    const allowWrites = params.allowWrites ?? true;

    return {
      search: async (query) =>
        this.search({
          applicationId: query.applicationId ?? boundApp,
          category: query.category,
          tags: query.tags,
          text: query.text,
        }),
      get: async (req) =>
        this.get({
          category: req.category,
          id: req.id,
          applicationId: req.applicationId ?? boundApp,
        }),
      putJson: async (input) => {
        if (!allowWrites) {
          throw new ValidationError('Memory write denied for this context', {
            agentId: params.agentId,
            taskId: params.taskId,
          });
        }
        return this.putJson({
          ...input,
          applicationId: input.applicationId ?? boundApp,
          sourceAgentId: params.agentId,
          sourceTaskId: params.taskId,
        });
      },
      putMarkdown: async (input) => {
        if (!allowWrites) {
          throw new ValidationError('Memory write denied for this context', {
            agentId: params.agentId,
            taskId: params.taskId,
          });
        }
        return this.putMarkdown({
          ...input,
          applicationId: input.applicationId ?? boundApp,
          sourceAgentId: params.agentId,
          sourceTaskId: params.taskId,
        });
      },
    };
  }

  private resolveRecordPath(
    category: MemoryCategory,
    applicationId: string,
    id: string,
    format: 'json' | 'markdown',
  ): string {
    const ext = format === 'json' ? '.json' : '.md';
    return ensureSafeSubpath(this.paths.memoryCategories[category], applicationId, `${id}${ext}`);
  }

  private makeIndexKey(category: MemoryCategory, applicationId: string, id: string): string {
    return `${category}:${applicationId}:${id}`;
  }

  private parseCategory(category: MemoryCategory): MemoryCategory {
    const res = MemoryCategorySchema.safeParse(category);
    if (!res.success) {
      throw new ValidationError(`Invalid memory category "${String(category)}"`, {
        issues: res.error.issues,
      });
    }
    return res.data;
  }

  private parseIdentifier(value: string, fieldName: string): string {
    const res = SafeIdentifierSchema.safeParse(value);
    if (!res.success) {
      throw new ValidationError(`Invalid ${fieldName} "${value}"`, {
        fieldName,
        issues: res.error.issues,
      });
    }
    return res.data;
  }

  private normalizeTags(tags: string[]): string[] {
    const unique = new Set<string>();
    for (const tag of tags) {
      const normalized = tag.trim().toLowerCase();
      if (!normalized) {
        continue;
      }
      const parsed = SafeIdentifierSchema.safeParse(normalized);
      if (!parsed.success) {
        throw new ValidationError(`Invalid memory tag "${tag}"`, {
          issues: parsed.error.issues,
        });
      }
      unique.add(parsed.data);
    }
    return [...unique].sort();
  }

  private async readExistingTimestamp(filePath: string): Promise<string | undefined> {
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return undefined;
    }
    try {
      const rec = filePath.endsWith('.json')
        ? parseJsonRecord(raw, filePath)
        : parseMarkdownRecord(raw, filePath);
      return rec.createdAt;
    } catch {
      return undefined;
    }
  }

  private async upsertIndexEntry(record: AgentMemoryRecord, filePath: string): Promise<void> {
    await withFileLock(this.paths.memoryIndexFile, async () => {
      const current = await this.readOrInitIndexUnlocked();
      const key = this.makeIndexKey(record.category, record.applicationId, record.id);
      current.entries[key] = {
        key,
        id: record.id,
        applicationId: record.applicationId,
        category: record.category,
        format: record.format,
        title: record.title,
        tags: record.tags,
        relativePath: relative(this.paths.apeDir, filePath).replace(/\\/g, '/'),
        updatedAt: record.updatedAt,
      };
      current.updatedAt = new Date().toISOString();
      await atomicWriteJson(this.paths.memoryIndexFile, current);
    });
  }

  private async removeIndexEntry(key: string): Promise<void> {
    await withFileLock(this.paths.memoryIndexFile, async () => {
      const current = await this.readOrInitIndexUnlocked();
      const { [key]: _removed, ...remaining } = current.entries;
      current.entries = remaining;
      current.updatedAt = new Date().toISOString();
      await atomicWriteJson(this.paths.memoryIndexFile, current);
    });
  }

  private async readOrInitIndexUnlocked(): Promise<MemoryIndexFile> {
    const raw = await safeReadText(this.paths.memoryIndexFile);
    if (raw !== null) {
      try {
        const parsed = MemoryIndexFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          return parsed.data;
        }
      } catch {
        // Recover index cleanly on next write
      }
    }
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }

  private async safeListSubdirectories(dirPath: string): Promise<string[]> {
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  private async safeListFiles(dirPath: string): Promise<string[]> {
    try {
      const entries = await readdir(join(dirPath), { withFileTypes: true });
      return entries
        .filter(
          (e) =>
            e.isFile() &&
            !e.name.startsWith('.') &&
            !e.name.endsWith('.tmp') &&
            !e.name.endsWith('.lock'),
        )
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }
}
