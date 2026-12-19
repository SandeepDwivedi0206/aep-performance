import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
import { LockAcquisitionError, ValidationError } from './errors.js';

const inProcessQueues = new Map<string, Promise<void>>();

export function computeSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function sortKeysRecursively(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysRecursively);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = sortKeysRecursively(prop);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return `${JSON.stringify(sortKeysRecursively(value), null, 2)}\n`;
}

export function ensureSafeSubpath(baseDir: string, ...segments: string[]): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(baseDir, ...segments);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ValidationError('Resolved path escapes managed workspace root', {
      baseDir: resolvedBase,
      segments,
    });
  }
  return resolvedTarget;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleLockMs?: number;
  retryIntervalMs?: number;
}

/**
 * Serializes operations on `targetPath` across both in-process async tasks
 * and concurrent OS processes via an exclusive `.lock` file.
 */
export async function withFileLock<T>(
  targetPath: string,
  operation: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const normalizedTarget = normalize(resolve(targetPath)).toLowerCase();
  const previous = inProcessQueues.get(normalizedTarget) ?? Promise.resolve();

  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>((res) => {
    releaseInProcess = res;
  });
  const chained = previous.then(() => currentGate);
  inProcessQueues.set(normalizedTarget, chained);

  await previous;

  const lockPath = `${resolve(targetPath)}.lock`;
  const timeoutMs = options.timeoutMs ?? 10000;
  const staleLockMs = options.staleLockMs ?? 30000;
  const retryIntervalMs = options.retryIntervalMs ?? 20;
  const deadline = Date.now() + timeoutMs;

  try {
    await mkdir(dirname(lockPath), { recursive: true });

    let acquired = false;
    while (!acquired) {
      try {
        const handle = await open(lockPath, 'wx');
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
          'utf8',
        );
        await handle.close();
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
          throw err;
        }

        try {
          const lockStats = await stat(lockPath);
          if (Date.now() - lockStats.mtimeMs > staleLockMs) {
            await rm(lockPath, { force: true });
            continue;
          }
        } catch {
          // Lock was released between checks; retry immediately.
          continue;
        }

        if (Date.now() >= deadline) {
          throw new LockAcquisitionError(targetPath, timeoutMs, err);
        }

        const jitter = Math.floor(Math.random() * 15);
        await sleep(retryIntervalMs + jitter);
      }
    }

    try {
      return await operation();
    } finally {
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  } finally {
    releaseInProcess();
    if (inProcessQueues.get(normalizedTarget) === chained) {
      inProcessQueues.delete(normalizedTarget);
    }
  }
}

/**
 * Atomically writes `content` to `targetPath` via a sibling temporary file,
 * fsync flush, and atomic rename (with bounded retry for Windows file contention).
 */
export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const resolvedTarget = resolve(targetPath);
  const dir = dirname(resolvedTarget);
  await mkdir(dir, { recursive: true });

  const tempPath = `${resolvedTarget}.${process.pid}.${randomUUID()}.tmp`;
  let handleClosed = false;

  try {
    const handle = await open(tempPath, 'w');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
      handleClosed = true;
    }

    const maxRenameAttempts = 6;
    for (let attempt = 1; attempt <= maxRenameAttempts; attempt++) {
      try {
        await rename(tempPath, resolvedTarget);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const isTransientWindowsError = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
        if (!isTransientWindowsError || attempt === maxRenameAttempts) {
          throw err;
        }
        await sleep(15 * attempt);
      }
    }
  } catch (err) {
    if (handleClosed) {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
    throw err;
  }
}

export async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  const serialized = canonicalJsonStringify(value);
  await atomicWriteFile(targetPath, serialized);
}

export async function safeReadText(targetPath: string): Promise<string | null> {
  const resolvedTarget = resolve(targetPath);
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await readFile(resolvedTarget, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return null;
      }
      const isTransientWindowsError = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!isTransientWindowsError || attempt === maxAttempts) {
        throw err;
      }
      await sleep(15 * attempt);
    }
  }
  return null;
}
