import { readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ApplicationRegistry } from '@ape/integrations';
import { LocalSecretProvider } from '@ape/policy';
import {
  CURRENT_SCHEMA_VERSION,
  CredentialProfileRecordSchema,
  EntityNotFoundError,
  SafeIdentifierSchema,
  SecretReferenceSchema,
  StorageCorruptionError,
  ValidationError,
  assertNoRawSecretsInSerializedData,
  atomicWriteJson,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type ApplicationConfig,
  type CredentialAvailabilityResult,
  type CredentialProfileRecord,
  type RuntimeSessionState,
  type SecretReference,
} from '@ape/shared';

export interface SaveCredentialProfileInput {
  profileName: string;
  applicationId?: string;
  description?: string;
  authMethod?: CredentialProfileRecord['authMethod'];
  secretRefs: Record<string, SecretReference>;
}

export interface SetProfileSecretInput {
  profileName: string;
  refName: string;
  secretKey: string;
  value: string;
  description?: string;
  required?: boolean;
  applicationId?: string;
  authMethod?: CredentialProfileRecord['authMethod'];
}

export interface RotateProfileSecretInput {
  profileName: string;
  refName: string;
  newValue: string;
}

export interface ResolvedApplicationContext {
  readonly application: ApplicationConfig | null;
  readonly credentialProfile: CredentialProfileRecord | null;
  readonly credentialAvailability: CredentialAvailabilityResult | null;
  readonly environment: string;
}

export interface ApplicationContextResolverOptions {
  applicationRegistry?: ApplicationRegistry;
  secretProvider?: LocalSecretProvider;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Resolves active application configs and credential profile metadata under
 * `.ape/state/credential-profiles/<profileName>.json`, delegating secret value
 * storage/lookup exclusively to `LocalSecretProvider` (never storing raw secrets in profiles or memory).
 */
export class ApplicationContextResolver {
  private readonly workspaceRoot: string;
  private readonly profilesDir: string;
  private readonly applicationRegistry: ApplicationRegistry;
  private readonly secretProvider: LocalSecretProvider;

  public constructor(workspaceRoot: string, options: ApplicationContextResolverOptions = {}) {
    this.workspaceRoot = resolve(workspaceRoot);
    const paths = resolveApePaths(this.workspaceRoot);
    this.profilesDir = join(paths.stateDir, 'credential-profiles');
    this.applicationRegistry =
      options.applicationRegistry ?? new ApplicationRegistry(this.workspaceRoot);
    this.secretProvider =
      options.secretProvider ?? new LocalSecretProvider(this.workspaceRoot, options.env);
  }

  public getProfilesDir(): string {
    return this.profilesDir;
  }

  public getSecretProvider(): LocalSecretProvider {
    return this.secretProvider;
  }

  public getApplicationRegistry(): ApplicationRegistry {
    return this.applicationRegistry;
  }

  public getCredentialProfileFilePath(profileName: string): string {
    const parsed = SafeIdentifierSchema.safeParse(profileName);
    if (!parsed.success) {
      throw new ValidationError(`Invalid credential profile name "${profileName}"`, {
        issues: parsed.error.issues,
      });
    }
    return ensureSafeSubpath(this.profilesDir, `${parsed.data}.json`);
  }

  public async saveCredentialProfile(
    input: SaveCredentialProfileInput,
  ): Promise<CredentialProfileRecord> {
    const filePath = this.getCredentialProfileFilePath(input.profileName);

    return withFileLock(filePath, async () => {
      const existingRaw = await safeReadText(filePath);
      const existing = existingRaw !== null ? this.parseProfileRaw(existingRaw, filePath) : null;

      const validatedRefs: Record<string, SecretReference> = {};
      for (const [key, ref] of Object.entries(input.secretRefs)) {
        validatedRefs[key] = SecretReferenceSchema.parse(ref);
      }

      const record = CredentialProfileRecordSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        profileName: input.profileName,
        applicationId: input.applicationId ?? existing?.applicationId,
        description: input.description ?? existing?.description,
        authMethod: input.authMethod ?? existing?.authMethod ?? 'none',
        secretRefs: validatedRefs,
        updatedAt: new Date().toISOString(),
        rotatedAt: existing?.rotatedAt,
      });

      assertNoRawSecretsInSerializedData(record, `credential-profile:${input.profileName}`);
      await atomicWriteJson(filePath, record);
      return record;
    });
  }

  public async getCredentialProfile(profileName: string): Promise<CredentialProfileRecord | null> {
    const filePath = this.getCredentialProfileFilePath(profileName);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    return this.parseProfileRaw(raw, filePath);
  }

  public async listCredentialProfiles(): Promise<CredentialProfileRecord[]> {
    let files: string[];
    try {
      files = await readdir(this.profilesDir);
    } catch {
      return [];
    }

    const profiles: CredentialProfileRecord[] = [];
    for (const file of files.sort()) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const fullPath = ensureSafeSubpath(this.profilesDir, file);
      const raw = await safeReadText(fullPath);
      if (raw === null) {
        continue;
      }
      profiles.push(this.parseProfileRaw(raw, fullPath));
    }
    return profiles;
  }

  public async deleteCredentialProfile(profileName: string): Promise<boolean> {
    const filePath = this.getCredentialProfileFilePath(profileName);
    return withFileLock(filePath, async () => {
      const existing = await safeReadText(filePath);
      if (existing === null) {
        return false;
      }
      await rm(filePath, { force: true });
      return true;
    });
  }

  /**
   * Stores a secret value in `LocalSecretProvider` (`.ape/.secrets.local.json`) and
   * registers ONLY its `SecretReference` in the credential profile metadata.
   */
  public async setProfileSecret(input: SetProfileSecretInput): Promise<{
    profile: CredentialProfileRecord;
    maskedPreview: string;
    updatedAt: string;
  }> {
    const secretWrite = await this.secretProvider.setSecret(input.secretKey, input.value);
    const existing = await this.getCredentialProfile(input.profileName);

    const nextRefs: Record<string, SecretReference> = {
      ...(existing?.secretRefs ?? {}),
      [input.refName]: SecretReferenceSchema.parse({
        name: input.refName,
        source: 'local_vault_ref',
        key: input.secretKey,
        required: input.required ?? true,
        description: input.description ?? '',
      }),
    };

    const profile = await this.saveCredentialProfile({
      profileName: input.profileName,
      applicationId: input.applicationId ?? existing?.applicationId,
      description: existing?.description,
      authMethod: input.authMethod ?? existing?.authMethod ?? 'none',
      secretRefs: nextRefs,
    });

    return {
      profile,
      maskedPreview: secretWrite.maskedPreview,
      updatedAt: secretWrite.updatedAt,
    };
  }

  /**
   * Rotates a secret referenced by an existing credential profile and stamps `rotatedAt`.
   */
  public async rotateProfileSecret(input: RotateProfileSecretInput): Promise<{
    profile: CredentialProfileRecord;
    maskedPreview: string;
    rotatedAt: string;
  }> {
    const existing = await this.getCredentialProfile(input.profileName);
    if (!existing) {
      throw new EntityNotFoundError('CredentialProfile', input.profileName);
    }

    const ref = existing.secretRefs[input.refName];
    if (!ref) {
      throw new EntityNotFoundError('SecretReference', `${input.profileName}.${input.refName}`);
    }
    if (ref.source !== 'local_vault_ref') {
      throw new ValidationError(
        `Cannot rotate environment-backed secret reference "${input.refName}" (source: env); update environment variable "${ref.key}" directly`,
        { profileName: input.profileName, refName: input.refName, key: ref.key },
      );
    }

    const rotated = await this.secretProvider.rotateSecret(ref.key, input.newValue);
    const filePath = this.getCredentialProfileFilePath(input.profileName);
    const updatedProfile = await withFileLock(filePath, async () => {
      const updated = CredentialProfileRecordSchema.parse({
        ...existing,
        updatedAt: rotated.rotatedAt,
        rotatedAt: rotated.rotatedAt,
      });
      assertNoRawSecretsInSerializedData(updated, `credential-profile:${input.profileName}`);
      await atomicWriteJson(filePath, updated);
      return updated;
    });

    return {
      profile: updatedProfile,
      maskedPreview: rotated.maskedPreview,
      rotatedAt: rotated.rotatedAt,
    };
  }

  public async checkCredentialAvailability(
    profileName: string,
  ): Promise<CredentialAvailabilityResult> {
    const profile = await this.getCredentialProfile(profileName);
    if (!profile) {
      throw new EntityNotFoundError('CredentialProfile', profileName);
    }
    return this.secretProvider.checkAvailability(profile.secretRefs, profile.profileName);
  }

  public async resolveApplicationContext(
    params: {
      applicationId?: string;
      credentialProfileName?: string;
      session?: RuntimeSessionState;
    } = {},
  ): Promise<ResolvedApplicationContext> {
    const targetAppId = params.applicationId ?? params.session?.activeApplicationId;
    const application = targetAppId
      ? await this.applicationRegistry.getApplication(targetAppId)
      : null;

    const targetProfileName =
      params.credentialProfileName ??
      params.session?.activeCredentialProfile ??
      application?.credentialProfileName ??
      application?.authProfile?.profileName;

    const credentialProfile = targetProfileName
      ? await this.getCredentialProfile(targetProfileName)
      : null;

    const credentialAvailability = credentialProfile
      ? await this.secretProvider.checkAvailability(
          credentialProfile.secretRefs,
          credentialProfile.profileName,
        )
      : null;

    return {
      application,
      credentialProfile,
      credentialAvailability,
      environment: application?.environment ?? params.session?.environment ?? 'local',
    };
  }

  private parseProfileRaw(raw: string, filePath: string): CredentialProfileRecord {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Credential profile file contains invalid JSON',
        recoveryHint: 'Repair or re-create the credential profile metadata.',
        cause: err,
      });
    }
    const validated = CredentialProfileRecordSchema.safeParse(parsed);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Credential profile schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Update fields to satisfy CredentialProfileRecordSchema.',
      });
    }
    return validated.data;
  }
}
