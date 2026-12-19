import { z } from 'zod';
import {
  AgentMemoryRecordSchema,
  CURRENT_SCHEMA_VERSION,
  MemoryCategorySchema,
  MemoryFormatSchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  canonicalJsonStringify,
  computeSha256,
  type AgentMemoryRecord,
} from '@ape/shared';

const MD_HEADER_START = '<!-- ape:memory-meta\n';
const MD_HEADER_END = '\n-->\n';

export const MemoryIndexEntrySchema = z.object({
  key: z.string().min(1),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  category: MemoryCategorySchema,
  format: MemoryFormatSchema,
  title: z.string().min(1),
  tags: z.array(SafeIdentifierSchema),
  relativePath: z.string().min(1),
  updatedAt: z.string().datetime({ offset: true }),
});
export type MemoryIndexEntry = z.infer<typeof MemoryIndexEntrySchema>;

export const MemoryIndexFileSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  updatedAt: z.string().datetime({ offset: true }),
  entries: z.record(z.string(), MemoryIndexEntrySchema),
});
export type MemoryIndexFile = z.infer<typeof MemoryIndexFileSchema>;

export function computeRecordChecksum(
  record: Omit<AgentMemoryRecord, 'checksum' | 'createdAt' | 'updatedAt'>,
): string {
  return computeSha256(
    canonicalJsonStringify({
      schemaVersion: record.schemaVersion,
      id: record.id,
      applicationId: record.applicationId,
      category: record.category,
      format: record.format,
      title: record.title,
      tags: [...record.tags].sort(),
      content: record.content,
      markdownBody: record.markdownBody ?? null,
    }),
  );
}

export function assertSupportedSchemaVersion(schemaVersion: string, filePath: string): void {
  const [major] = schemaVersion.split('.');
  if (major !== '1') {
    throw new StorageCorruptionError({
      filePath,
      reason: `Unsupported memory schemaVersion "${schemaVersion}" (expected 1.x)`,
      recoveryHint: 'Migrate record schema to 1.x or regenerate memory record.',
    });
  }
}

export function serializeMarkdownRecord(record: AgentMemoryRecord): string {
  if (record.format !== 'markdown') {
    throw new ValidationError('serializeMarkdownRecord requires format === "markdown"', {
      id: record.id,
    });
  }
  const { markdownBody, ...metadata } = record;
  const metaJson = canonicalJsonStringify(metadata).trimEnd();
  const body = markdownBody ?? '';
  const normalizedBody = body.endsWith('\n') ? body : `${body}\n`;
  return `${MD_HEADER_START}${metaJson}${MD_HEADER_END}${normalizedBody}`;
}

export function parseMarkdownRecord(raw: string, filePath: string): AgentMemoryRecord {
  if (!raw.startsWith(MD_HEADER_START)) {
    throw new StorageCorruptionError({
      filePath,
      reason: 'Missing APE markdown metadata header (`<!-- ape:memory-meta`)',
      recoveryHint:
        'Restore valid metadata header or re-save the Markdown document via LocalMemoryManager.',
    });
  }
  const endIdx = raw.indexOf(MD_HEADER_END, MD_HEADER_START.length);
  if (endIdx === -1) {
    throw new StorageCorruptionError({
      filePath,
      reason: 'Truncated APE markdown metadata header (missing closing `-->`)',
      recoveryHint: 'Repair closing comment delimiter in Markdown document header.',
    });
  }

  const metaRaw = raw.slice(MD_HEADER_START.length, endIdx);
  const bodyRaw = raw.slice(endIdx + MD_HEADER_END.length).replace(/\n$/, '');

  let parsedMeta: unknown;
  try {
    parsedMeta = JSON.parse(metaRaw);
  } catch (err) {
    throw new StorageCorruptionError({
      filePath,
      reason: 'Invalid JSON inside Markdown metadata header',
      recoveryHint: 'Fix JSON syntax inside `<!-- ape:memory-meta ... -->`.',
      cause: err,
    });
  }

  if (parsedMeta === null || typeof parsedMeta !== 'object') {
    throw new StorageCorruptionError({
      filePath,
      reason: 'Markdown metadata header is not a JSON object',
      recoveryHint: 'Ensure metadata header is a valid JSON object.',
    });
  }

  const candidate = {
    ...(parsedMeta as Record<string, unknown>),
    markdownBody: bodyRaw,
  };

  return validateAndVerifyRecord(candidate, filePath);
}

export function parseJsonRecord(raw: string, filePath: string): AgentMemoryRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StorageCorruptionError({
      filePath,
      reason: 'Invalid JSON syntax in memory record',
      recoveryHint: 'Repair malformed JSON or remove/restore the corrupted file from Git.',
      cause: err,
    });
  }
  return validateAndVerifyRecord(parsed, filePath);
}

export function validateAndVerifyRecord(candidate: unknown, filePath: string): AgentMemoryRecord {
  const result = AgentMemoryRecordSchema.safeParse(candidate);
  if (!result.success) {
    throw new StorageCorruptionError({
      filePath,
      reason: `Schema validation failed: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      recoveryHint: 'Ensure all required AgentMemoryRecord fields match schema version 1.0.0.',
    });
  }

  const record = result.data;
  assertSupportedSchemaVersion(record.schemaVersion, filePath);

  const expectedChecksum = computeRecordChecksum(record);
  if (record.checksum !== expectedChecksum) {
    throw new StorageCorruptionError({
      filePath,
      reason: `Checksum mismatch (expected ${expectedChecksum}, found ${record.checksum})`,
      recoveryHint:
        'File contents were modified outside managed API or partially corrupted; re-save via LocalMemoryManager.',
    });
  }

  return record;
}
