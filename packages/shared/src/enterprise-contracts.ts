import { z } from 'zod';
import { CURRENT_SCHEMA_VERSION, IsoTimestampSchema, SafeIdentifierSchema } from './contracts.js';

export const AuditLogEntrySchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  sequence: z.number().int().min(1),
  timestamp: IsoTimestampSchema,
  actor: z.string().min(1).max(160),
  action: z.string().min(1).max(160),
  resource: z.string().min(1).max(300),
  outcome: z.enum(['allowed', 'denied', 'error']),
  details: z.record(z.unknown()).default({}),
  prevHash: z.string().min(6).max(64),
  entryHash: z.string().length(64),
});
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export const AuditChainVerificationSchema = z.object({
  valid: z.boolean(),
  entriesChecked: z.number().int().nonnegative(),
  tamperedSequence: z.number().int().min(1).optional(),
  reason: z.string().optional(),
});
export type AuditChainVerification = z.infer<typeof AuditChainVerificationSchema>;

export const BackupFileEntrySchema = z.object({
  relativePath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().length(64),
});
export type BackupFileEntry = z.infer<typeof BackupFileEntrySchema>;

export const BackupManifestSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  backupId: SafeIdentifierSchema,
  createdAt: IsoTimestampSchema,
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  entries: z.array(BackupFileEntrySchema),
  manifestSha256: z.string().length(64),
});
export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export const SchemaCompatibilityReportSchema = z.object({
  compatible: z.boolean(),
  currentSchemaVersion: z.string().min(1),
  checkedFiles: z.number().int().nonnegative(),
  incompatibleFiles: z
    .array(
      z.object({
        filePath: z.string().min(1),
        foundVersion: z.string(),
        reason: z.string(),
      }),
    )
    .default([]),
  warnings: z.array(z.string()).default([]),
});
export type SchemaCompatibilityReport = z.infer<typeof SchemaCompatibilityReportSchema>;

export const AdapterPluginDescriptorSchema = z.object({
  id: SafeIdentifierSchema,
  kind: z.enum(['llm_provider', 'load_engine', 'monitoring', 'browser']),
  name: z.string().min(1).max(160),
  version: z.string().min(1).max(40),
  isDeterministicTestAdapter: z.boolean().default(false),
  requiresNetwork: z.boolean().default(false),
  description: z.string().min(1).max(500),
});
export type AdapterPluginDescriptor = z.infer<typeof AdapterPluginDescriptorSchema>;
