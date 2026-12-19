import { mkdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  ApeWorkspaceConfigSchema,
  CURRENT_SCHEMA_VERSION,
  MemoryCategorySchema,
  type ApeWorkspaceConfig,
  type MemoryCategory,
} from './contracts.js';
import { StorageCorruptionError } from './errors.js';
import { atomicWriteJson, safeReadText, withFileLock } from './fs-atomic.js';

export interface ApePaths {
  readonly workspaceRoot: string;
  readonly apeDir: string;
  readonly configFile: string;
  readonly memoryDir: string;
  readonly memoryCategories: Record<MemoryCategory, string>;
  readonly stateDir: string;
  readonly tasksDir: string;
  readonly checkpointsDir: string;
  readonly executionsDir: string;
  readonly indexesDir: string;
  readonly memoryIndexFile: string;
  readonly registryDir: string;
  readonly assetsIndexFile: string;
}

export function resolveApePaths(workspaceRoot: string): ApePaths {
  const root = resolve(workspaceRoot);
  const apeDir = join(root, '.ape');
  const memoryDir = join(apeDir, 'memory');
  const stateDir = join(apeDir, 'state');
  const indexesDir = join(apeDir, 'indexes');
  const registryDir = join(apeDir, 'registry');

  const categories = {} as Record<MemoryCategory, string>;
  for (const category of MemoryCategorySchema.options) {
    categories[category] = join(memoryDir, category);
  }

  return {
    workspaceRoot: root,
    apeDir,
    configFile: join(apeDir, 'config.json'),
    memoryDir,
    memoryCategories: categories,
    stateDir,
    tasksDir: join(stateDir, 'tasks'),
    checkpointsDir: join(stateDir, 'checkpoints'),
    executionsDir: join(stateDir, 'executions'),
    indexesDir,
    memoryIndexFile: join(indexesDir, 'memory-index.json'),
    registryDir,
    assetsIndexFile: join(registryDir, 'assets-index.json'),
  };
}

export function getRequiredApeDirectories(paths: ApePaths): string[] {
  return [
    paths.apeDir,
    paths.memoryDir,
    ...Object.values(paths.memoryCategories),
    paths.stateDir,
    paths.tasksDir,
    paths.checkpointsDir,
    paths.executionsDir,
    paths.indexesDir,
    paths.registryDir,
  ];
}

export async function isApeInitialized(workspaceRoot: string): Promise<boolean> {
  const paths = resolveApePaths(workspaceRoot);
  try {
    const configStats = await stat(paths.configFile);
    if (!configStats.isFile()) {
      return false;
    }
    for (const dir of getRequiredApeDirectories(paths)) {
      const dirStats = await stat(dir);
      if (!dirStats.isDirectory()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export interface EnsureApeResult {
  readonly paths: ApePaths;
  readonly config: ApeWorkspaceConfig;
  readonly createdDirectories: string[];
  readonly createdConfig: boolean;
}

/**
 * Idempotently initializes the `.ape/` directory tree and `config.json`.
 */
export async function ensureApeWorkspace(
  workspaceRoot: string,
  projectName?: string,
): Promise<EnsureApeResult> {
  const paths = resolveApePaths(workspaceRoot);
  const createdDirectories: string[] = [];

  for (const dir of getRequiredApeDirectories(paths)) {
    try {
      const s = await stat(dir);
      if (!s.isDirectory()) {
        await mkdir(dir, { recursive: true });
        createdDirectories.push(dir);
      }
    } catch {
      await mkdir(dir, { recursive: true });
      createdDirectories.push(dir);
    }
  }

  let createdConfig = false;
  const config = await withFileLock(paths.configFile, async () => {
    const existingRaw = await safeReadText(paths.configFile);
    if (existingRaw !== null) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(existingRaw);
      } catch (err) {
        throw new StorageCorruptionError({
          filePath: paths.configFile,
          reason: 'Invalid JSON in .ape/config.json',
          recoveryHint: 'Fix JSON syntax in .ape/config.json or delete it and re-run `ape init`.',
          cause: err,
        });
      }
      const validated = ApeWorkspaceConfigSchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new StorageCorruptionError({
          filePath: paths.configFile,
          reason: `Schema validation failed: ${validated.error.message}`,
          recoveryHint: 'Restore valid .ape/config.json fields or re-run `ape init --force`.',
        });
      }
      return validated.data;
    }

    const now = new Date().toISOString();
    const defaultConfig: ApeWorkspaceConfig = ApeWorkspaceConfigSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      projectName: projectName ?? (basename(paths.workspaceRoot) || 'ape-project'),
      createdAt: now,
      updatedAt: now,
    });
    await atomicWriteJson(paths.configFile, defaultConfig);
    createdConfig = true;
    return defaultConfig;
  });

  return {
    paths,
    config,
    createdDirectories,
    createdConfig,
  };
}
