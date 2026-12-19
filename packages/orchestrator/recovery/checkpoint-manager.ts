import { readdir } from 'node:fs/promises';
import {
  CURRENT_SCHEMA_VERSION,
  SafeIdentifierSchema,
  StorageCorruptionError,
  TaskCheckpointSchema,
  ValidationError,
  atomicWriteJson,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type ApePaths,
  type TaskCheckpoint,
} from '@ape/shared';

export interface SaveCheckpointInput {
  id?: string;
  taskId: string;
  agentId?: string;
  attempt: number;
  stepName: string;
  progressPercent?: number;
  state: Record<string, unknown>;
}

export class CheckpointManager {
  private readonly paths: ApePaths;
  private sequenceCounter = 0;

  public constructor(workspaceRoot: string) {
    this.paths = resolveApePaths(workspaceRoot);
  }

  public async saveCheckpoint(input: SaveCheckpointInput): Promise<TaskCheckpoint> {
    const taskId = this.validateId(input.taskId, 'taskId');
    this.sequenceCounter += 1;
    const checkpointId =
      input.id !== undefined
        ? this.validateId(input.id, 'checkpointId')
        : `chk-${Date.now()}-${String(this.sequenceCounter).padStart(4, '0')}`;

    const filePath = ensureSafeSubpath(this.paths.checkpointsDir, taskId, `${checkpointId}.json`);

    return withFileLock(filePath, async () => {
      const candidate = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: checkpointId,
        taskId,
        agentId: input.agentId,
        attempt: input.attempt,
        stepName: input.stepName,
        progressPercent: input.progressPercent ?? 0,
        state: input.state,
        createdAt: new Date().toISOString(),
      };

      const parsed = TaskCheckpointSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new ValidationError('Invalid TaskCheckpoint payload', {
          issues: parsed.error.issues,
        });
      }

      await atomicWriteJson(filePath, parsed.data);
      return parsed.data;
    });
  }

  public async getCheckpoint(taskId: string, checkpointId: string): Promise<TaskCheckpoint | null> {
    const validTaskId = this.validateId(taskId, 'taskId');
    const validCheckpointId = this.validateId(checkpointId, 'checkpointId');
    const filePath = ensureSafeSubpath(
      this.paths.checkpointsDir,
      validTaskId,
      `${validCheckpointId}.json`,
    );

    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    return this.parseCheckpoint(raw, filePath);
  }

  public async listCheckpoints(taskId: string): Promise<TaskCheckpoint[]> {
    const validTaskId = this.validateId(taskId, 'taskId');
    const dirPath = ensureSafeSubpath(this.paths.checkpointsDir, validTaskId);

    let files: string[];
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      files = entries
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const checkpoints: TaskCheckpoint[] = [];
    for (const file of files) {
      const fullPath = ensureSafeSubpath(dirPath, file);
      const raw = await safeReadText(fullPath);
      if (raw !== null) {
        checkpoints.push(this.parseCheckpoint(raw, fullPath));
      }
    }

    return checkpoints.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }

  public async getLatestCheckpoint(taskId: string): Promise<TaskCheckpoint | null> {
    const all = await this.listCheckpoints(taskId);
    return all.length > 0 ? (all[all.length - 1] ?? null) : null;
  }

  private parseCheckpoint(raw: string, filePath: string): TaskCheckpoint {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Invalid JSON in checkpoint file',
        recoveryHint: 'Delete or repair corrupted checkpoint JSON file.',
        cause: err,
      });
    }
    const validated = TaskCheckpointSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Checkpoint schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Ensure checkpoint matches TaskCheckpointSchema.',
      });
    }
    return validated.data;
  }

  private validateId(value: string, label: string): string {
    const parsed = SafeIdentifierSchema.safeParse(value);
    if (!parsed.success) {
      throw new ValidationError(`Invalid ${label} "${value}"`, {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }
}
