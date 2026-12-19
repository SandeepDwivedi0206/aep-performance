import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  RuntimeSessionHistoryEntrySchema,
  RuntimeSessionStateSchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteJson,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type RuntimeSessionHistoryEntry,
  type RuntimeSessionState,
} from '@ape/shared';

export interface CreateSessionInput {
  sessionId?: string;
  activeApplicationId?: string;
  activeCredentialProfile?: string;
  activeOrchestrationId?: string;
  environment?: string;
}

export interface UpdateSessionPatch {
  activeApplicationId?: string;
  activeCredentialProfile?: string;
  activeOrchestrationId?: string;
  environment?: string;
}

/**
 * Persists and manages durable runtime sessions under `.ape/state/sessions/<sessionId>.json`.
 */
export class SessionManager {
  private readonly workspaceRoot: string;
  private readonly sessionsDir: string;

  public constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
    const paths = resolveApePaths(this.workspaceRoot);
    this.sessionsDir = join(paths.stateDir, 'sessions');
  }

  public getSessionsDir(): string {
    return this.sessionsDir;
  }

  public getSessionFilePath(sessionId: string): string {
    const parsed = SafeIdentifierSchema.safeParse(sessionId);
    if (!parsed.success) {
      throw new ValidationError(`Invalid session identifier "${sessionId}"`, {
        issues: parsed.error.issues,
      });
    }
    return ensureSafeSubpath(this.sessionsDir, `${parsed.data}.json`);
  }

  public async createSession(input: CreateSessionInput = {}): Promise<RuntimeSessionState> {
    const sessionId = input.sessionId ?? `session-${randomUUID().slice(0, 12)}`;
    const filePath = this.getSessionFilePath(sessionId);

    return withFileLock(filePath, async () => {
      const now = new Date().toISOString();
      const record = RuntimeSessionStateSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        sessionId,
        workspaceRoot: this.workspaceRoot,
        activeApplicationId: input.activeApplicationId,
        activeCredentialProfile: input.activeCredentialProfile,
        activeOrchestrationId: input.activeOrchestrationId,
        environment: input.environment ?? 'local',
        history: [],
        createdAt: now,
        updatedAt: now,
      });

      assertNoRawSecretsInSerializedData(record, `session:${sessionId}`);
      await atomicWriteJson(filePath, record);
      return record;
    });
  }

  public async getSession(sessionId: string): Promise<RuntimeSessionState | null> {
    const filePath = this.getSessionFilePath(sessionId);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    return this.parseSessionRaw(raw, filePath);
  }

  public async getOrCreateSession(
    sessionId: string,
    defaults: Omit<CreateSessionInput, 'sessionId'> = {},
  ): Promise<RuntimeSessionState> {
    const existing = await this.getSession(sessionId);
    if (existing) {
      return existing;
    }
    return this.createSession({ ...defaults, sessionId });
  }

  public async updateSession(
    sessionId: string,
    patch: UpdateSessionPatch,
  ): Promise<RuntimeSessionState> {
    const filePath = this.getSessionFilePath(sessionId);
    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('RuntimeSession', sessionId);
      }
      const existing = this.parseSessionRaw(raw, filePath);
      const updated = RuntimeSessionStateSchema.parse({
        ...existing,
        ...(patch.activeApplicationId !== undefined
          ? { activeApplicationId: patch.activeApplicationId }
          : {}),
        ...(patch.activeCredentialProfile !== undefined
          ? { activeCredentialProfile: patch.activeCredentialProfile }
          : {}),
        ...(patch.activeOrchestrationId !== undefined
          ? { activeOrchestrationId: patch.activeOrchestrationId }
          : {}),
        ...(patch.environment !== undefined ? { environment: patch.environment } : {}),
        updatedAt: new Date().toISOString(),
      });

      assertNoRawSecretsInSerializedData(updated, `session:${sessionId}`);
      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  public async appendHistory(
    sessionId: string,
    entry: RuntimeSessionHistoryEntry,
  ): Promise<RuntimeSessionState> {
    const validatedEntry = RuntimeSessionHistoryEntrySchema.parse(entry);
    const filePath = this.getSessionFilePath(sessionId);
    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new EntityNotFoundError('RuntimeSession', sessionId);
      }
      const existing = this.parseSessionRaw(raw, filePath);
      const updated = RuntimeSessionStateSchema.parse({
        ...existing,
        history: [...existing.history, validatedEntry],
        ...(validatedEntry.orchestrationId
          ? { activeOrchestrationId: validatedEntry.orchestrationId }
          : {}),
        updatedAt: new Date().toISOString(),
      });

      assertNoRawSecretsInSerializedData(updated, `session:${sessionId}`);
      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  public async listSessions(): Promise<RuntimeSessionState[]> {
    let files: string[];
    try {
      files = await readdir(this.sessionsDir);
    } catch {
      return [];
    }

    const sessions: RuntimeSessionState[] = [];
    for (const file of files.sort()) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const fullPath = ensureSafeSubpath(this.sessionsDir, file);
      const raw = await safeReadText(fullPath);
      if (raw === null) {
        continue;
      }
      sessions.push(this.parseSessionRaw(raw, fullPath));
    }

    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sessions;
  }

  public async deleteSession(sessionId: string): Promise<boolean> {
    const filePath = this.getSessionFilePath(sessionId);
    return withFileLock(filePath, async () => {
      const existing = await safeReadText(filePath);
      if (existing === null) {
        return false;
      }
      await rm(filePath, { force: true });
      return true;
    });
  }

  private parseSessionRaw(raw: string, filePath: string): RuntimeSessionState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Runtime session file contains invalid JSON',
        recoveryHint: 'Delete or repair the corrupted session file under .ape/state/sessions/.',
        cause: err,
      });
    }
    const validated = RuntimeSessionStateSchema.safeParse(parsed);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Runtime session schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Start a fresh session or restore valid RuntimeSessionState fields.',
      });
    }
    return validated.data;
  }
}
