import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { detectPerformanceScriptEngine } from '@ape/integrations';
import { parseDurationToSeconds, redactSensitiveText, redactUnknownValue } from '@ape/policy';
import { createApeRuntime } from '@ape/runtime';
import {
  PerformanceAssetStatusSchema,
  PolicyViolationError,
  ValidationError,
  type AssetEngineType,
  type AssetWorkloadProfile,
  type PerformanceAssetStatus,
} from '@ape/shared';
import type { CliIo } from '../cli-runner.js';

const EXIT_SUCCESS = 0;
const EXIT_OPERATIONAL_ERROR = 1;
const EXIT_USAGE_ERROR = 2;

const SUPPORTED_SUBCOMMANDS =
  'list | show | validate | versions | compare | import | approve-import | register | run | runs | report | cancel | resume | activate | deprecate | rollback';

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function writeSanitizedJson(io: CliIo, payload: unknown): void {
  const redacted = redactUnknownValue(payload).value;
  io.writeOut(`${JSON.stringify(redacted, null, 2)}\n`);
}

function writeSanitizedOut(io: CliIo, text: string): void {
  io.writeOut(redactSensitiveText(text).value);
}

function writeSanitizedErr(io: CliIo, text: string): void {
  io.writeErr(redactSensitiveText(text).value);
}

function parseOptionalEngine(flags: Record<string, string | boolean>): AssetEngineType | undefined {
  const raw = (getStringFlag(flags, 'engine') ?? getStringFlag(flags, 'tool'))?.toLowerCase();
  if (!raw) {
    return undefined;
  }
  if (raw !== 'jmeter' && raw !== 'k6') {
    throw new ValidationError(`Invalid engine "${raw}". Expected "jmeter" or "k6".`);
  }
  return raw;
}

function parseOptionalStatus(
  flags: Record<string, string | boolean>,
): PerformanceAssetStatus | undefined {
  const raw = getStringFlag(flags, 'status');
  if (!raw) {
    return undefined;
  }
  const parsed = PerformanceAssetStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid asset status "${raw}". Expected one of: ${PerformanceAssetStatusSchema.options.join(', ')}.`,
    );
  }
  return parsed.data;
}

function parsePositiveIntFlag(
  flags: Record<string, string | boolean>,
  key: string,
): number | undefined {
  const raw = getStringFlag(flags, key);
  if (!raw) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw) {
    throw new ValidationError(`Flag --${key} must be a non-negative integer (received "${raw}").`);
  }
  return parsed;
}

function deriveAssetIdFromFilePath(filePath: string, appId: string): string {
  const derived = path
    .basename(filePath)
    .replace(/\.(?:k6\.js|jmx|mjs|js)$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '');
  return derived.length > 0 ? derived : `imported-${appId}`;
}

export async function handleAssetCommand(
  io: CliIo,
  subcmd: string | undefined,
  positionalRest: readonly string[],
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const action = (subcmd ?? '').toLowerCase();
  if (!action) {
    writeSanitizedErr(
      io,
      `Missing asset subcommand. Expected: ape asset <${SUPPORTED_SUBCOMMANDS}>\n`,
    );
    return EXIT_USAGE_ERROR;
  }

  const runtime = await createApeRuntime({
    workspaceRoot: io.cwd,
    mode: 'non_interactive',
  });

  try {
    const targetId = positionalRest[0];
    const version = getStringFlag(flags, 'version');

    switch (action) {
      case 'list': {
        const appFilter = getStringFlag(flags, 'application') ?? getStringFlag(flags, 'app');
        const engine = parseOptionalEngine(flags);
        const status = parseOptionalStatus(flags);
        const tag = getStringFlag(flags, 'tag');
        const assets = await runtime.assetRegistry.listAssets({
          ...(appFilter ? { applicationId: appFilter } : {}),
          ...(engine ? { engine } : {}),
          ...(status ? { status } : {}),
          ...(tag ? { tag } : {}),
        });
        if (jsonOutput) {
          writeSanitizedJson(io, { assets });
        } else if (assets.length === 0) {
          writeSanitizedOut(io, 'No reusable performance test assets registered.\n');
        } else {
          writeSanitizedOut(io, `Reusable Performance Test Assets (${assets.length}):\n`);
          for (const a of assets) {
            writeSanitizedOut(
              io,
              `  - ${a.assetId} (app=${a.applicationId}, active=v${a.activeVersion}, versions=${a.versions.length}, status=${a.status}, engines=${a.engines.join(',')})\n`,
            );
          }
        }
        return EXIT_SUCCESS;
      }

      case 'show': {
        if (!targetId) {
          writeSanitizedErr(io, 'Usage: ape asset show <asset-id> [--version <ver>] [--json]\n');
          return EXIT_USAGE_ERROR;
        }
        const loaded = await runtime.assetRegistry.getAsset(targetId, version);
        if (jsonOutput) {
          writeSanitizedJson(io, {
            manifest: loaded.manifest,
            profiles: Object.keys(loaded.profiles),
            entry: loaded.entry,
          });
        } else {
          const m = loaded.manifest;
          writeSanitizedOut(io, `Performance Test Asset: ${m.assetId} (v${m.version})\n`);
          writeSanitizedOut(io, `  Name:        ${m.name}\n`);
          writeSanitizedOut(io, `  Application: ${m.applicationId}\n`);
          writeSanitizedOut(io, `  Status:      ${m.status} (immutable=${String(m.immutable)})\n`);
          writeSanitizedOut(
            io,
            `  Source:      ${m.provenance.source} (origin=${m.provenance.origin}, trusted=${String(m.provenance.trusted)})\n`,
          );
          writeSanitizedOut(io, `  Engines:     ${m.engines.join(', ')}\n`);
          writeSanitizedOut(io, `  Profiles:    ${Object.keys(loaded.profiles).join(', ')}\n`);
          writeSanitizedOut(
            io,
            `  Validation:  ${m.validation.status} (replayVerified=${String(m.validation.replayVerified)}, inspected=${String(m.validation.scriptInspectionPassed)})\n`,
          );
          writeSanitizedOut(io, `  Checksum:    ${m.manifestChecksum}\n`);
        }
        return EXIT_SUCCESS;
      }

      case 'validate': {
        if (!targetId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset validate <asset-id> [--version <ver>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const report = await runtime.assetRegistry.validateAssetIntegrity(targetId, version);
        if (jsonOutput) {
          writeSanitizedJson(io, report);
        } else {
          writeSanitizedOut(
            io,
            `Asset Integrity Validation [${report.valid ? 'PASS' : 'FAIL'}]: ${report.assetId}@${report.version}\n`,
          );
          for (const c of report.checks) {
            writeSanitizedOut(io, `  [${c.passed ? 'OK  ' : 'FAIL'}] ${c.name}: ${c.detail}\n`);
          }
          if (report.errors.length > 0) {
            writeSanitizedOut(io, 'Errors:\n');
            for (const e of report.errors) {
              writeSanitizedOut(io, `  - ${e}\n`);
            }
          }
          if (report.warnings.length > 0) {
            writeSanitizedOut(io, 'Warnings:\n');
            for (const w of report.warnings) {
              writeSanitizedOut(io, `  - ${w}\n`);
            }
          }
        }
        return report.valid ? EXIT_SUCCESS : EXIT_OPERATIONAL_ERROR;
      }

      case 'versions': {
        if (!targetId) {
          writeSanitizedErr(io, 'Usage: ape asset versions <asset-id> [--json]\n');
          return EXIT_USAGE_ERROR;
        }
        const versions = await runtime.assetRegistry.listVersions(targetId);
        if (jsonOutput) {
          writeSanitizedJson(io, { assetId: targetId, versions });
        } else {
          writeSanitizedOut(io, `Versions for ${targetId} (${versions.length}):\n`);
          for (const v of versions) {
            writeSanitizedOut(io, `  - v${v}\n`);
          }
        }
        return EXIT_SUCCESS;
      }

      case 'compare': {
        const fromVersion = getStringFlag(flags, 'from') ?? positionalRest[1];
        const toVersion = getStringFlag(flags, 'to') ?? positionalRest[2];
        if (!targetId || !fromVersion || !toVersion) {
          writeSanitizedErr(
            io,
            'Usage: ape asset compare <asset-id> --from <v1> --to <v2> [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const comparison = await runtime.assetRegistry.compareAssetVersions(
          targetId,
          fromVersion,
          toVersion,
        );
        if (jsonOutput) {
          writeSanitizedJson(io, { comparison });
        } else {
          writeSanitizedOut(
            io,
            `Asset Version Comparison: ${comparison.assetId} (v${comparison.fromVersion} -> v${comparison.toVersion})\n`,
          );
          writeSanitizedOut(io, `  Summary:          ${comparison.summary}\n`);
          writeSanitizedOut(
            io,
            `  Status:           ${comparison.fromStatus} -> ${comparison.toStatus} (changed=${String(comparison.statusChanged)})\n`,
          );
          writeSanitizedOut(
            io,
            `  Manifest Changed: ${String(comparison.manifestChecksumChanged)}\n`,
          );
          if (comparison.enginesAdded.length > 0) {
            writeSanitizedOut(io, `  Engines Added:    ${comparison.enginesAdded.join(', ')}\n`);
          }
          if (comparison.enginesRemoved.length > 0) {
            writeSanitizedOut(io, `  Engines Removed:  ${comparison.enginesRemoved.join(', ')}\n`);
          }
          if (comparison.scriptsChanged.length > 0) {
            writeSanitizedOut(io, `  Scripts Changed:  ${comparison.scriptsChanged.join(', ')}\n`);
          }
          if (comparison.profilesChanged.length > 0) {
            writeSanitizedOut(io, `  Profiles Changed: ${comparison.profilesChanged.join(', ')}\n`);
          }
          if (comparison.dependenciesChanged.length > 0) {
            writeSanitizedOut(
              io,
              `  Deps Changed:     ${comparison.dependenciesChanged.join(', ')}\n`,
            );
          }
          if (comparison.differences.length > 0) {
            writeSanitizedOut(io, `  Differences (${comparison.differences.length}):\n`);
            for (const diff of comparison.differences) {
              writeSanitizedOut(
                io,
                `    - [${diff.changeType}] ${diff.field}: ${diff.detail ?? ''}\n`,
              );
            }
          }
        }
        return EXIT_SUCCESS;
      }

      case 'import': {
        const filePath = targetId ?? getStringFlag(flags, 'file') ?? getStringFlag(flags, 'path');
        const appId = getStringFlag(flags, 'application') ?? getStringFlag(flags, 'app');
        if (!filePath || !appId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset import <file-path> --application <app-id> [--engine jmeter|k6] [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <url>] [--name <name>] [--description <desc>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const explicitEngine = parseOptionalEngine(flags);
        const engine = explicitEngine ?? detectPerformanceScriptEngine(filePath);
        const assetId =
          getStringFlag(flags, 'asset-id') ?? deriveAssetIdFromFilePath(filePath, appId);
        const importVersion = version ?? '1.0.0';
        const envName =
          getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env') ?? 'local';
        const registeredApp = await runtime.appContextResolver
          .getApplicationRegistry()
          .getApplication(appId)
          .catch(() => null);
        const targetUrl =
          getStringFlag(flags, 'url') ?? registeredApp?.baseUrl ?? 'http://localhost:8080';
        const allowedDomains = registeredApp?.allowedDomains?.length
          ? registeredApp.allowedDomains
          : [new URL(targetUrl).hostname];

        try {
          const imported = await runtime.assetImporter.importScriptFile({
            filePath,
            assetId,
            applicationId: appId,
            name: getStringFlag(flags, 'name') ?? assetId,
            ...(getStringFlag(flags, 'description')
              ? { description: getStringFlag(flags, 'description') }
              : {}),
            version: importVersion,
            engine,
            defaultEnvironment: envName,
            environments: {
              [envName]: {
                baseUrl: targetUrl,
                allowedDomains,
              },
            },
          });

          const nextStep = `ape asset approve-import ${imported.asset.manifest.assetId} --version ${imported.asset.manifest.version} --approved-by <actor>`;

          if (jsonOutput) {
            writeSanitizedJson(io, {
              manifest: imported.asset.manifest,
              inspection: imported.inspection,
              blocked: imported.blocked,
              nextStep,
            });
          } else {
            const ins = imported.inspection;
            const warnings = ins.issues.filter((issue) => issue.severity === 'warning');
            writeSanitizedOut(
              io,
              `Imported Performance Test Asset: ${imported.asset.manifest.assetId}@${imported.asset.manifest.version}\n`,
            );
            writeSanitizedOut(io, `  Application:  ${imported.asset.manifest.applicationId}\n`);
            writeSanitizedOut(io, `  Engine:       ${ins.engine}\n`);
            writeSanitizedOut(
              io,
              `  Status:       ${imported.asset.manifest.status} (autoExecuted=false)\n`,
            );
            writeSanitizedOut(io, `  Syntax Valid: ${String(ins.syntaxValid)}\n`);
            writeSanitizedOut(io, `  Checksum:     ${ins.sha256}\n`);
            writeSanitizedOut(io, `  Risk Level:   ${ins.riskLevel}\n`);
            writeSanitizedOut(
              io,
              `  Plugins:      ${ins.detectedPlugins.length > 0 ? ins.detectedPlugins.join(', ') : '(none)'}\n`,
            );
            writeSanitizedOut(
              io,
              `  Dependencies: ${ins.discoveredDependencies.length > 0 ? ins.discoveredDependencies.map((d) => `${d.kind}:${d.path}`).join(', ') : '(none)'}\n`,
            );
            writeSanitizedOut(
              io,
              `  Target URLs:  ${ins.discoveredTargetUrls.length > 0 ? ins.discoveredTargetUrls.join(', ') : '(none)'}\n`,
            );
            if (warnings.length > 0 || ins.riskReasons.length > 0) {
              writeSanitizedOut(io, '  Warnings:\n');
              for (const w of warnings) {
                writeSanitizedOut(io, `    - [${w.code}] ${w.message}\n`);
              }
              for (const r of ins.riskReasons) {
                writeSanitizedOut(io, `    - [risk] ${r}\n`);
              }
            }
            writeSanitizedOut(io, `  Next Step:    ${nextStep}\n`);
          }
          return EXIT_SUCCESS;
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            if (jsonOutput) {
              writeSanitizedJson(io, {
                status: 'blocked',
                rule: err.rule,
                message: err.message,
                details: err.details,
              });
            } else {
              writeSanitizedErr(io, `Import blocked [${err.rule}]: ${err.message}\n`);
            }
            return EXIT_OPERATIONAL_ERROR;
          }
          throw err;
        }
      }

      case 'approve-import': {
        const approvedBy = getStringFlag(flags, 'approved-by');
        if (!targetId || !approvedBy) {
          writeSanitizedErr(
            io,
            'Usage: ape asset approve-import <asset-id> [--version <ver>] --approved-by <actor> [--reason <text>] [--activate] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const resolvedVersion = version ?? (await runtime.assetRegistry.getActiveVersion(targetId));
        const reason = getStringFlag(flags, 'reason');
        const activate = flags['activate'] === true;

        try {
          const approved = await runtime.assetImporter.approveImport(targetId, resolvedVersion, {
            approvedBy,
            ...(reason ? { reason } : {}),
            activate,
          });
          if (jsonOutput) {
            writeSanitizedJson(io, {
              manifest: approved.manifest,
              entry: approved.entry,
            });
          } else {
            writeSanitizedOut(
              io,
              `Approved imported asset "${approved.manifest.assetId}@${approved.manifest.version}" -> status=${approved.manifest.status} (approvedBy=${approvedBy}).\n`,
            );
          }
          return EXIT_SUCCESS;
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            if (jsonOutput) {
              writeSanitizedJson(io, {
                status: 'blocked',
                rule: err.rule,
                message: err.message,
                details: err.details,
              });
            } else {
              writeSanitizedErr(io, `Approve-import blocked [${err.rule}]: ${err.message}\n`);
            }
            return EXIT_OPERATIONAL_ERROR;
          }
          throw err;
        }
      }

      case 'register': {
        const appId = getStringFlag(flags, 'application') ?? getStringFlag(flags, 'app');
        const jmxPath = getStringFlag(flags, 'jmx');
        const k6Path = getStringFlag(flags, 'k6');
        if (!targetId || !appId || (!jmxPath && !k6Path)) {
          writeSanitizedErr(
            io,
            'Usage: ape asset register <asset-id> --application <app-id> [--version <ver>] [--jmx <path>] [--k6 <path>] [--environment <env>] [--url <url>] [--name <name>] [--description <desc>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const regVersion = version ?? '1.0.0';
        const envName =
          getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env') ?? 'local';
        const registeredApp = await runtime.appContextResolver
          .getApplicationRegistry()
          .getApplication(appId)
          .catch(() => null);
        const targetUrl =
          getStringFlag(flags, 'url') ?? registeredApp?.baseUrl ?? 'http://localhost:8080';
        const allowedDomains = registeredApp?.allowedDomains?.length
          ? registeredApp.allowedDomains
          : [new URL(targetUrl).hostname];

        const scripts: Array<{ engine: AssetEngineType; fileName: string; content: string }> = [];
        if (jmxPath) {
          const absJmx = path.isAbsolute(jmxPath)
            ? path.resolve(jmxPath)
            : path.resolve(io.cwd, jmxPath);
          const content = await readFile(absJmx, 'utf8');
          scripts.push({ engine: 'jmeter', fileName: path.basename(absJmx), content });
        }
        if (k6Path) {
          const absK6 = path.isAbsolute(k6Path)
            ? path.resolve(k6Path)
            : path.resolve(io.cwd, k6Path);
          const content = await readFile(absK6, 'utf8');
          scripts.push({ engine: 'k6', fileName: path.basename(absK6), content });
        }

        const statusFlag = parseOptionalStatus(flags);
        const registered = await runtime.assetRegistry.registerAsset({
          assetId: targetId,
          applicationId: appId,
          name: getStringFlag(flags, 'name') ?? targetId,
          description:
            getStringFlag(flags, 'description') ??
            `Registered reusable performance test asset "${targetId}" for "${appId}"`,
          version: regVersion,
          ...(statusFlag ? { status: statusFlag } : {}),
          source: 'compiled',
          origin: 'ape-generated',
          trusted: true,
          scripts,
          defaultEnvironment: envName,
          environments: {
            [envName]: {
              baseUrl: targetUrl,
              allowedDomains,
            },
          },
          policyEngine: runtime.policy,
        });

        if (jsonOutput) {
          writeSanitizedJson(io, {
            manifest: registered.manifest,
            entry: registered.entry,
          });
        } else {
          writeSanitizedOut(
            io,
            `Registered Performance Test Asset: ${registered.manifest.assetId}@${registered.manifest.version}\n`,
          );
          writeSanitizedOut(io, `  Application: ${registered.manifest.applicationId}\n`);
          writeSanitizedOut(io, `  Status:      ${registered.manifest.status}\n`);
          writeSanitizedOut(io, `  Engines:     ${registered.manifest.engines.join(', ')}\n`);
          writeSanitizedOut(io, `  Checksum:    ${registered.manifest.manifestChecksum}\n`);
        }
        return EXIT_SUCCESS;
      }

      case 'activate': {
        if (!targetId || !version) {
          writeSanitizedErr(io, 'Usage: ape asset activate <asset-id> --version <ver> [--json]\n');
          return EXIT_USAGE_ERROR;
        }
        const activated = await runtime.assetRegistry.activateAssetVersion(targetId, version);
        if (jsonOutput) {
          writeSanitizedJson(io, { manifest: activated.manifest, entry: activated.entry });
        } else {
          writeSanitizedOut(
            io,
            `Activated version v${activated.manifest.version} for asset "${activated.manifest.assetId}" (status=${activated.manifest.status}).\n`,
          );
        }
        return EXIT_SUCCESS;
      }

      case 'rollback': {
        if (!targetId || !version) {
          writeSanitizedErr(io, 'Usage: ape asset rollback <asset-id> --version <ver> [--json]\n');
          return EXIT_USAGE_ERROR;
        }
        const rolledBack = await runtime.assetRegistry.rollbackAssetVersion(targetId, version);
        if (jsonOutput) {
          writeSanitizedJson(io, { manifest: rolledBack.manifest, entry: rolledBack.entry });
        } else {
          writeSanitizedOut(
            io,
            `Rolled back asset "${rolledBack.manifest.assetId}" to version v${rolledBack.manifest.version} (status=${rolledBack.manifest.status}).\n`,
          );
        }
        return EXIT_SUCCESS;
      }

      case 'deprecate': {
        if (!targetId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset deprecate <asset-id> [--version <ver>] [--reason <text>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const deprecated = await runtime.assetRegistry.deprecateAsset(
          targetId,
          getStringFlag(flags, 'reason'),
          version,
        );
        if (jsonOutput) {
          writeSanitizedJson(io, { manifest: deprecated });
        } else {
          writeSanitizedOut(
            io,
            `Deprecated asset "${deprecated.assetId}@${deprecated.version}" (status=${deprecated.status}).\n`,
          );
        }
        return EXIT_SUCCESS;
      }

      case 'run': {
        if (!targetId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset run <asset-id> [--engine jmeter|k6] [--profile <profile>] [--environment <env>] [--version <ver>] [--url <url>] [--vus <n>] [--duration <sec>] [--iterations <n>] [--ramp-up <sec>] [--approve --approved-by <actor>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const engine = parseOptionalEngine(flags);
        const profile = getStringFlag(flags, 'profile') ?? 'smoke';
        const environment = getStringFlag(flags, 'environment') ?? getStringFlag(flags, 'env');
        const targetUrlOverride = getStringFlag(flags, 'url');
        const approvedBy = getStringFlag(flags, 'approved-by');
        const approve = flags['approve'] === true;

        if (approve && !approvedBy) {
          const msg =
            'Flag --approve requires --approved-by <actor> for explicit operator attribution.';
          if (jsonOutput) {
            writeSanitizedJson(io, {
              status: 'validation_error',
              message: msg,
            });
          } else {
            writeSanitizedErr(io, `${msg}\n`);
          }
          return EXIT_USAGE_ERROR;
        }

        const vus = parsePositiveIntFlag(flags, 'vus');
        const iterations = parsePositiveIntFlag(flags, 'iterations');
        const rampUpSeconds = parsePositiveIntFlag(flags, 'ramp-up');
        const durationRaw = getStringFlag(flags, 'duration');
        let durationSeconds: number | undefined;
        if (durationRaw) {
          const parsedDuration = parseDurationToSeconds(durationRaw);
          if (parsedDuration === undefined || parsedDuration < 0) {
            throw new ValidationError(
              `Invalid --duration value "${durationRaw}". Expected seconds (e.g. 60) or duration string (e.g. 60s, 2m).`,
            );
          }
          durationSeconds = parsedDuration;
        }

        const customProfileOverrides: Partial<AssetWorkloadProfile> = {
          ...(vus !== undefined ? { vus } : {}),
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(iterations !== undefined ? { iterations } : {}),
          ...(rampUpSeconds !== undefined ? { rampUpSeconds } : {}),
        };
        const hasCustomProfileOverrides = Object.keys(customProfileOverrides).length > 0;

        try {
          const result = await runtime.assetExecutor.executeAsset({
            assetId: targetId,
            ...(version ? { version } : {}),
            ...(engine ? { engine } : {}),
            profile,
            ...(hasCustomProfileOverrides ? { customProfile: customProfileOverrides } : {}),
            ...(environment ? { environment } : {}),
            ...(targetUrlOverride ? { targetUrlOverride } : {}),
            approve,
            ...(approvedBy ? { approvedBy } : {}),
          });

          if (jsonOutput) {
            writeSanitizedJson(io, {
              run: result.run,
              plan: result.plan,
              executionIndependence: result.run.executionIndependence,
            });
          } else {
            const m = result.run.metricsSummary;
            const ind = result.run.executionIndependence;
            writeSanitizedOut(io, `Asset Execution Completed: ${result.run.runId}\n`);
            writeSanitizedOut(
              io,
              `  Asset:        ${result.run.assetId}@${result.run.assetVersion}\n`,
            );
            writeSanitizedOut(
              io,
              `  Integrity:    verified (manifestChecksum=${result.plan.manifestChecksum})\n`,
            );
            writeSanitizedOut(
              io,
              `  Engine:       ${result.run.engine} (${result.run.engineVersion})\n`,
            );
            writeSanitizedOut(
              io,
              `  Profile:      ${result.run.profile.name} (vus=${result.run.profile.vus}, duration=${result.run.profile.durationSeconds}s, rampUp=${result.run.profile.rampUpSeconds}s)\n`,
            );
            writeSanitizedOut(
              io,
              `  Target:       ${result.run.environment} (${result.run.targetUrl})\n`,
            );
            writeSanitizedOut(
              io,
              `  Independence: browserSessionUsed=${String(ind.browserSessionUsed)}, recordingActive=${String(ind.recordingActive)}, egoLiteInvoked=${String(ind.egoLiteInvoked)}, journeyReconstructed=${String(ind.journeyReconstructed)}, aiProviderRequired=${String(ind.aiProviderRequired)}\n`,
            );
            if (m) {
              writeSanitizedOut(
                io,
                `  Metrics:      samples=${m.samples}, errorRate=${m.errorRate}%, p50=${m.p50Ms}ms, p95=${m.p95Ms}ms, p99=${m.p99Ms}ms, rps=${m.rps}\n`,
              );
            }
            if (result.run.baselineComparison) {
              writeSanitizedOut(io, `  Baseline:     ${result.run.baselineComparison.status}\n`);
            }
            writeSanitizedOut(io, `  Report:       ${result.run.artifacts.reportMarkdownPath}\n`);
          }
          return EXIT_SUCCESS;
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            const details = (err.details ?? {}) as Record<string, unknown>;
            const pausedRunId =
              typeof details['runId'] === 'string' && details['runId'].trim().length > 0
                ? details['runId']
                : undefined;
            const resumeCommand =
              err.requiresApproval && pausedRunId
                ? `ape asset resume ${pausedRunId} --approve --approved-by <actor>`
                : undefined;

            if (jsonOutput) {
              writeSanitizedJson(io, {
                status: err.requiresApproval ? 'awaiting_approval' : 'blocked',
                ...(pausedRunId ? { runId: pausedRunId } : {}),
                rule: err.rule,
                message: err.message,
                details: err.details,
                ...(resumeCommand ? { resumeCommand } : {}),
              });
            } else {
              writeSanitizedErr(io, `Policy blocked [${err.rule}]: ${err.message}\n`);
              if (pausedRunId) {
                writeSanitizedErr(io, `  Run ID:      ${pausedRunId} (status=awaiting_approval)\n`);
              }
              if (resumeCommand) {
                writeSanitizedErr(io, `  Resume with: ${resumeCommand}\n`);
              }
            }
            return EXIT_OPERATIONAL_ERROR;
          }
          throw err;
        }
      }

      case 'runs': {
        const runs = await runtime.assetExecutor.listRuns(targetId);
        if (jsonOutput) {
          writeSanitizedJson(io, { runs });
        } else if (runs.length === 0) {
          writeSanitizedOut(
            io,
            `No execution runs found${targetId ? ` for asset "${targetId}"` : ''}.\n`,
          );
        } else {
          writeSanitizedOut(io, `Asset Execution Runs (${runs.length}):\n`);
          for (const r of runs) {
            writeSanitizedOut(
              io,
              `  - ${r.runId} [${r.status}] asset=${r.assetId}@${r.assetVersion} engine=${r.engine} profile=${r.profile.name} samples=${r.metricsSummary?.samples ?? 0} p95=${r.metricsSummary?.p95Ms ?? 0}ms\n`,
            );
          }
        }
        return EXIT_SUCCESS;
      }

      case 'report': {
        if (!targetId) {
          writeSanitizedErr(io, 'Usage: ape asset report <run-id> [--json]\n');
          return EXIT_USAGE_ERROR;
        }
        const rep = await runtime.assetExecutor.getReport(targetId);
        if (jsonOutput) {
          writeSanitizedJson(io, { run: rep.run, report: rep.reportJson });
        } else {
          writeSanitizedOut(io, `${rep.reportMarkdown}\n`);
        }
        return EXIT_SUCCESS;
      }

      case 'cancel': {
        if (!targetId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset cancel <run-id> [--cancelled-by <actor>] [--reason <text>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        const cancelledBy = getStringFlag(flags, 'cancelled-by');
        const reason = getStringFlag(flags, 'reason');
        const cancelled = await runtime.assetExecutor.cancelRun(targetId, {
          ...(cancelledBy ? { cancelledBy } : {}),
          ...(reason ? { reason } : {}),
        });
        if (jsonOutput) {
          writeSanitizedJson(io, { run: cancelled });
        } else {
          writeSanitizedOut(
            io,
            `Cancelled asset run "${cancelled.runId}" (${cancelled.assetId}@${cancelled.assetVersion}, status=${cancelled.status}).\n`,
          );
        }
        return EXIT_SUCCESS;
      }

      case 'resume': {
        const approvedBy = getStringFlag(flags, 'approved-by');
        const approve = flags['approve'] === true;
        if (!targetId) {
          writeSanitizedErr(
            io,
            'Usage: ape asset resume <run-id> --approve --approved-by <actor> [--reason <text>] [--json]\n',
          );
          return EXIT_USAGE_ERROR;
        }
        if (!approve || !approvedBy) {
          const msg = `Resuming asset run "${targetId}" requires explicit --approve --approved-by <actor>.`;
          const resumeCommand = `ape asset resume ${targetId} --approve --approved-by <actor>`;
          if (jsonOutput) {
            writeSanitizedJson(io, {
              status: 'awaiting_approval',
              runId: targetId,
              message: msg,
              resumeCommand,
            });
          } else {
            writeSanitizedErr(io, `${msg}\n  Resume with: ${resumeCommand}\n`);
          }
          return EXIT_USAGE_ERROR;
        }

        const reason = getStringFlag(flags, 'reason');
        try {
          const resumed = await runtime.assetExecutor.resumeRun(targetId, {
            approved: true,
            approvedBy,
            ...(reason ? { approvalReason: reason } : {}),
          });
          if (jsonOutput) {
            writeSanitizedJson(io, {
              run: resumed.run,
              plan: resumed.plan,
              executionIndependence: resumed.run.executionIndependence,
            });
          } else {
            const m = resumed.run.metricsSummary;
            const ind = resumed.run.executionIndependence;
            writeSanitizedOut(io, `Resumed Asset Execution Completed: ${resumed.run.runId}\n`);
            writeSanitizedOut(
              io,
              `  Asset:        ${resumed.run.assetId}@${resumed.run.assetVersion}\n`,
            );
            writeSanitizedOut(
              io,
              `  Engine:       ${resumed.run.engine} (${resumed.run.engineVersion})\n`,
            );
            writeSanitizedOut(
              io,
              `  Profile:      ${resumed.run.profile.name} (vus=${resumed.run.profile.vus})\n`,
            );
            writeSanitizedOut(
              io,
              `  Target:       ${resumed.run.environment} (${resumed.run.targetUrl})\n`,
            );
            writeSanitizedOut(
              io,
              `  Independence: browserSessionUsed=${String(ind.browserSessionUsed)}, recordingActive=${String(ind.recordingActive)}, egoLiteInvoked=${String(ind.egoLiteInvoked)}, journeyReconstructed=${String(ind.journeyReconstructed)}, aiProviderRequired=${String(ind.aiProviderRequired)}\n`,
            );
            if (m) {
              writeSanitizedOut(
                io,
                `  Metrics:      samples=${m.samples}, errorRate=${m.errorRate}%, p50=${m.p50Ms}ms, p95=${m.p95Ms}ms, p99=${m.p99Ms}ms, rps=${m.rps}\n`,
              );
            }
            writeSanitizedOut(io, `  Report:       ${resumed.run.artifacts.reportMarkdownPath}\n`);
          }
          return EXIT_SUCCESS;
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            if (jsonOutput) {
              writeSanitizedJson(io, {
                status: err.requiresApproval ? 'awaiting_approval' : 'blocked',
                runId: targetId,
                rule: err.rule,
                message: err.message,
                details: err.details,
              });
            } else {
              writeSanitizedErr(io, `Policy blocked [${err.rule}]: ${err.message}\n`);
            }
            return EXIT_OPERATIONAL_ERROR;
          }
          throw err;
        }
      }

      default:
        writeSanitizedErr(
          io,
          `Unknown asset subcommand "${action}". Expected: ${SUPPORTED_SUBCOMMANDS}\n`,
        );
        return EXIT_USAGE_ERROR;
    }
  } finally {
    await runtime.dispose();
  }
}
