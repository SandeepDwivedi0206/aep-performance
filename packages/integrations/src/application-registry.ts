import { mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PolicyEngine, redactUrl, validateTargetUrlSafety } from '@ape/policy';
import {
  ApplicationConfigSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  PolicyViolationError,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  safeReadText,
  withFileLock,
  type ApplicationConfig,
} from '@ape/shared';
import { TamperEvidentAuditLogger } from './enterprise-hardening.js';

export interface RegisterApplicationInput {
  id: string;
  name: string;
  description?: string;
  baseUrl: string;
  environment?: ApplicationConfig['environment'];
  allowedDomains?: string[];
  readOnlyExploration?: boolean;
  tags?: string[];
  openApiPath?: string;
  harPaths?: string[];
  sourceRoot?: string;
  environments?: ApplicationConfig['environments'];
  secretRefs?: ApplicationConfig['secretRefs'];
  overwrite?: boolean;
}

export class ApplicationRegistry {
  private readonly workspaceRoot: string;
  private readonly applicationsDir: string;

  public constructor(workspaceRoot: string, applicationsDir = 'config/applications') {
    this.workspaceRoot = resolve(workspaceRoot);
    this.applicationsDir = resolve(this.workspaceRoot, applicationsDir);
  }

  public getApplicationsDir(): string {
    return this.applicationsDir;
  }

  public getApplicationFilePath(appId: string): string {
    const idCheck = SafeIdentifierSchema.safeParse(appId);
    if (!idCheck.success) {
      throw new ValidationError(`Invalid application identifier "${appId}"`, {
        issues: idCheck.error.issues,
      });
    }
    return join(this.applicationsDir, `${idCheck.data}.json`);
  }

  public async listApplications(): Promise<ApplicationConfig[]> {
    let entries: string[];
    try {
      entries = await readdir(this.applicationsDir);
    } catch {
      return [];
    }

    const apps: ApplicationConfig[] = [];
    for (const file of entries.sort()) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const fullPath = join(this.applicationsDir, file);
      const raw = await safeReadText(fullPath);
      if (raw === null) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new StorageCorruptionError({
          filePath: fullPath,
          reason: 'Application configuration file contains invalid JSON',
          recoveryHint: 'Fix JSON syntax or re-register the application with `ape app add`.',
          cause: err,
        });
      }
      const validated = ApplicationConfigSchema.safeParse(parsed);
      if (!validated.success) {
        throw new StorageCorruptionError({
          filePath: fullPath,
          reason: `Application configuration schema validation failed: ${validated.error.message}`,
          recoveryHint: 'Update fields to satisfy ApplicationConfigSchema.',
        });
      }
      apps.push(validated.data);
    }
    return apps;
  }

  public async getApplication(appId: string): Promise<ApplicationConfig | null> {
    const filePath = this.getApplicationFilePath(appId);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Application configuration file contains invalid JSON',
        recoveryHint: 'Fix JSON syntax in the application config file.',
        cause: err,
      });
    }
    const validated = ApplicationConfigSchema.safeParse(parsed);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Application configuration schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Update application fields to match ApplicationConfigSchema.',
      });
    }
    return validated.data;
  }

  public async requireApplication(appId: string): Promise<ApplicationConfig> {
    const app = await this.getApplication(appId);
    if (!app) {
      throw new EntityNotFoundError('Application', appId);
    }
    return app;
  }

  public async registerApplication(
    input: RegisterApplicationInput,
    policyEngine?: PolicyEngine,
  ): Promise<ApplicationConfig> {
    const filePath = this.getApplicationFilePath(input.id);
    const activePolicy = policyEngine ?? new PolicyEngine();
    const policyAllowedDomains = activePolicy.getConfig().allowedDomains;
    const auditLogger = new TamperEvidentAuditLogger(this.workspaceRoot);

    // Strictly validate baseUrl against PolicyEngine's authorized allowedDomains — NEVER self-authorize baseUrl!
    const urlCheck = validateTargetUrlSafety(
      input.baseUrl,
      policyAllowedDomains,
      activePolicy.getConfig().allowedPorts,
    );
    if (!urlCheck.allowed) {
      await auditLogger
        .record({
          actor: 'application-registry',
          action: 'register_application',
          resource: `app:${input.id}`,
          outcome: 'denied',
          details: {
            baseUrl: redactUrl(input.baseUrl).value,
            reason: urlCheck.reason ?? 'Target URL rejected by domain/SSRF policy',
          },
        })
        .catch(() => undefined);
      throw new PolicyViolationError({
        rule: urlCheck.blockedBySsrf ? 'ssrf_protection' : 'allowed_domains',
        message: urlCheck.reason ?? `Unsafe or unauthorized application baseUrl "${input.baseUrl}"`,
        details: { baseUrl: redactUrl(input.baseUrl).value, appId: input.id },
      });
    }

    // Enforce centralized PolicyEngine without extraAllowedDomains bypass
    try {
      activePolicy.assertNetworkRequestAllowed({
        url: input.baseUrl,
        method: 'GET',
      });
    } catch (err) {
      await auditLogger
        .record({
          actor: 'application-registry',
          action: 'register_application',
          resource: `app:${input.id}`,
          outcome: 'denied',
          details: {
            baseUrl: redactUrl(input.baseUrl).value,
            reason: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => undefined);
      throw err;
    }

    // Every additional allowedDomain requested on the app MUST already be authorized by PolicyEngine
    for (const domain of input.allowedDomains ?? []) {
      const trimmedDomain = domain.trim();
      if (!trimmedDomain) {
        continue;
      }
      if (!activePolicy.isDomainAllowed(trimmedDomain)) {
        await auditLogger
          .record({
            actor: 'application-registry',
            action: 'register_application',
            resource: `app:${input.id}`,
            outcome: 'denied',
            details: {
              requestedDomain: trimmedDomain,
              reason: `Requested allowedDomain "${trimmedDomain}" is not authorized in PolicyEngine allowedDomains`,
            },
          })
          .catch(() => undefined);
        throw new PolicyViolationError({
          rule: 'allowed_domains',
          message: `Application "${input.id}" cannot self-authorize domain "${trimmedDomain}" outside PolicyEngine allowedDomains`,
          details: { appId: input.id, requestedDomain: trimmedDomain },
        });
      }
    }

    const baseHost = new URL(input.baseUrl).hostname.toLowerCase();
    const validatedAllowedDomains = Array.from(
      new Set([
        baseHost,
        ...(input.allowedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean),
      ]),
    );

    await mkdir(this.applicationsDir, { recursive: true });
    const record = await withFileLock(filePath, async () => {
      const existing = await this.getApplication(input.id);
      if (existing && !input.overwrite) {
        throw new ValidationError(
          `Application "${input.id}" already exists. Pass overwrite=true or --overwrite to update.`,
          { appId: input.id },
        );
      }

      const now = new Date().toISOString();
      const nextRecord = ApplicationConfigSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: input.id,
        name: input.name,
        description: input.description ?? existing?.description ?? '',
        baseUrl: input.baseUrl,
        environment: input.environment ?? existing?.environment ?? 'local',
        allowedDomains: validatedAllowedDomains,
        readOnlyExploration: input.readOnlyExploration ?? existing?.readOnlyExploration ?? true,
        tags: input.tags ?? existing?.tags ?? [],
        openApiPath: input.openApiPath ?? existing?.openApiPath,
        harPaths: input.harPaths ?? existing?.harPaths,
        sourceRoot: input.sourceRoot ?? existing?.sourceRoot,
        environments: input.environments ?? existing?.environments,
        secretRefs: input.secretRefs ?? existing?.secretRefs,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });

      await atomicWriteJson(filePath, nextRecord);
      return nextRecord;
    });

    await auditLogger
      .record({
        actor: 'application-registry',
        action: 'register_application',
        resource: `app:${record.id}`,
        outcome: 'allowed',
        details: {
          baseUrl: redactUrl(record.baseUrl).value,
          environment: record.environment,
          allowedDomains: record.allowedDomains,
        },
      })
      .catch(() => undefined);

    return record;
  }
}
