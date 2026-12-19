import {
  AuthenticationProfileSchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  type AgentMemoryFacade,
  type AgentMemoryRecord,
  type AuthenticationProfile,
} from '@ape/shared';
import { type LocalMemoryManager } from './local-memory-manager.js';

export type AuthProfileMemoryStore =
  Pick<LocalMemoryManager, 'get' | 'putJson'> | AgentMemoryFacade;

export function getAuthProfileRecordId(applicationId: string): string {
  const parsed = SafeIdentifierSchema.safeParse(applicationId);
  if (!parsed.success) {
    throw new ValidationError(`Invalid applicationId "${applicationId}" for auth profile`, {
      issues: parsed.error.issues,
    });
  }
  return `auth-profile-${parsed.data}`;
}

/**
 * Validates and persists a sanitized `AuthenticationProfile` under category `'applications'`
 * with deterministic ID `auth-profile-<applicationId>`. Rejects any raw secret material.
 */
export async function saveSanitizedAuthProfile(
  memory: AuthProfileMemoryStore,
  profile: AuthenticationProfile,
): Promise<AgentMemoryRecord> {
  const parsed = AuthenticationProfileSchema.safeParse(profile);
  if (!parsed.success) {
    throw new ValidationError('AuthenticationProfile failed schema validation before persistence', {
      issues: parsed.error.issues,
    });
  }

  const recordId = getAuthProfileRecordId(parsed.data.applicationId);
  assertNoRawSecretsInSerializedData(parsed.data, `auth-profile:${parsed.data.applicationId}`);

  return memory.putJson({
    id: recordId,
    applicationId: parsed.data.applicationId,
    category: 'applications',
    title: `Authentication Profile (${parsed.data.applicationId})`,
    tags: ['auth-profile', parsed.data.primaryMechanism],
    content: { ...parsed.data },
    confidence: parsed.data.confidence,
  });
}

/**
 * Loads and Zod-validates the persisted `AuthenticationProfile` for `applicationId`,
 * returning `null` if none exists.
 */
export async function loadSanitizedAuthProfile(
  memory: AuthProfileMemoryStore,
  applicationId: string,
): Promise<AuthenticationProfile | null> {
  const recordId = getAuthProfileRecordId(applicationId);
  const record = await memory.get({
    category: 'applications',
    id: recordId,
    applicationId,
  });

  if (!record) {
    return null;
  }

  const parsed = AuthenticationProfileSchema.safeParse(record.content);
  if (!parsed.success) {
    throw new StorageCorruptionError({
      filePath: `.ape/memory/applications/${applicationId}/${recordId}.json`,
      reason: `AuthenticationProfile schema validation failed: ${parsed.error.message}`,
      recoveryHint: 'Re-run authentication discovery to regenerate a valid sanitized auth profile.',
    });
  }

  return parsed.data;
}
