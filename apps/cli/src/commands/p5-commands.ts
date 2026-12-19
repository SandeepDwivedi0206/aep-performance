import { resolve } from 'node:path';
import {
  ApplicationRegistry,
  AuthProfileStore,
  CorrelationPlanStore,
  JourneyCatalogStore,
  WorkloadAndScriptStore,
  buildCorrelationPlan,
  validateGeneratedScriptContent,
  validateWorkloadModel,
} from '@ape/integrations';
import { LocalMemoryManager, loadSanitizedAuthProfile } from '@ape/memory';
import {
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  GeneratedScriptArtifactSchema,
  ValidationError,
  WorkloadModelSchema,
  WorkloadModelTypeSchema,
  ensureApeWorkspace,
  safeReadText,
  type LoadEngine,
} from '@ape/shared';
import type { CliFlags, CommandIo } from './p2-commands.js';

function getStr(flags: CliFlags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function getNum(flags: CliFlags, key: string, fallback: number): number {
  const raw = getStr(flags, key);
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(`Invalid numeric value for --${key}: "${raw}"`);
  }
  return parsed;
}

export async function handleWorkloadCommand(
  io: CommandIo,
  subcmd: string | undefined,
  arg3: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (subcmd === 'create') {
    return handleWorkloadCreate(io, arg3, flags, jsonOutput);
  }
  if (subcmd === 'validate') {
    return handleWorkloadValidate(io, arg3, flags, jsonOutput);
  }
  io.writeErr(
    `Unknown workload subcommand "${subcmd ?? ''}". Expected: ape workload create|validate\n`,
  );
  return 2;
}

async function handleWorkloadCreate(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape workload create <appId> [--id <wlId>] [--name "<Name>"] [--model concurrency|arrival_rate] [--vus <n>] [--rps <n>] [--ramp-up <s>] [--duration <s>] [--ramp-down <s>] [--think-time <ms>] [--p95 <ms>] [--p99 <ms>] [--error-rate <pct>] [--journey <journeyId>] [--json]\n',
    );
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const appReg = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const app = await appReg.requireApplication(appId);

  const journeyStore = new JourneyCatalogStore(io.cwd);
  const catalog = await journeyStore.loadCatalog(appId);
  const journeyFlag = getStr(flags, 'journey');
  let journeyDistribution: { journeyId: string; weightPct: number }[];

  if (journeyFlag) {
    journeyDistribution = [{ journeyId: journeyFlag, weightPct: 100 }];
  } else if (catalog && catalog.journeys.length > 0) {
    const count = catalog.journeys.length;
    const baseWeight = Math.floor((100 / count) * 100) / 100;
    const remainder = Number((100 - baseWeight * count).toFixed(2));
    journeyDistribution = catalog.journeys.map((j, idx) => ({
      journeyId: j.id,
      weightPct: idx === 0 ? Number((baseWeight + remainder).toFixed(2)) : baseWeight,
    }));
  } else {
    throw new ValidationError(
      `No canonical journeys found for "${appId}". Run \`ape journey analyze ${appId}\` or pass --journey <journeyId>.`,
    );
  }

  const modelType = WorkloadModelTypeSchema.parse(getStr(flags, 'model') ?? 'concurrency');
  const now = new Date().toISOString();
  const wlId = getStr(flags, 'id') ?? `wl-${appId}-${modelType}`;
  const model = WorkloadModelSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: wlId,
    applicationId: appId,
    environment: getStr(flags, 'env') ?? app.environment,
    name: getStr(flags, 'name') ?? `${app.name} ${modelType} workload`,
    modelType,
    virtualUsers: Math.round(getNum(flags, 'vus', 10)),
    targetRps: getNum(flags, 'rps', 10),
    rampUpSeconds: Math.round(getNum(flags, 'ramp-up', 15)),
    steadyStateSeconds: Math.round(getNum(flags, 'duration', 60)),
    rampDownSeconds: Math.round(getNum(flags, 'ramp-down', 15)),
    thinkTimeMs: getNum(flags, 'think-time', 1000),
    pacingMs: getNum(flags, 'pacing', 0),
    journeyDistribution,
    slaThresholds: {
      p95Ms: getNum(flags, 'p95', 500),
      p99Ms: getNum(flags, 'p99', 1000),
      maxErrorRatePct: getNum(flags, 'error-rate', 1),
      minThroughputRps: getNum(flags, 'min-rps', 1),
    },
    createdAt: now,
    updatedAt: now,
  });

  const report = validateWorkloadModel(
    model,
    catalog ? new Set(catalog.journeys.map((j) => j.id)) : undefined,
  );
  if (!report.valid) {
    throw new ValidationError(`Workload validation failed: ${report.errors.join('; ')}`);
  }

  const store = new WorkloadAndScriptStore(io.cwd);
  const filePath = await store.saveWorkload(model);
  const memory = new LocalMemoryManager(io.cwd);
  await memory.putJson({
    id: `workload-${model.id}`,
    applicationId: appId,
    category: 'engineering',
    title: `Workload Model: ${model.name}`,
    tags: ['p5', 'workload', model.modelType],
    sourceAgentId: 'p5-workload-modelling-agent',
    content: model as unknown as Record<string, unknown>,
    confidence: 0.94,
  });

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ filePath, workload: model, validation: report }, null, 2)}\n`);
  } else {
    io.writeOut(
      `Created workload "${model.id}" (${model.modelType}, VUs=${model.virtualUsers}, duration=${report.totalDurationSeconds}s)\n`,
    );
    io.writeOut(`  File: ${filePath}\n`);
  }
  return 0;
}

async function handleWorkloadValidate(
  io: CommandIo,
  workloadId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  const appId = getStr(flags, 'app');
  if (!workloadId || !appId) {
    io.writeErr('Usage: ape workload validate <workloadId> --app <appId> [--json]\n');
    return 2;
  }
  await ensureApeWorkspace(io.cwd);
  const store = new WorkloadAndScriptStore(io.cwd);
  const model = await store.loadWorkload(appId, workloadId);
  if (!model) {
    throw new EntityNotFoundError('WorkloadModel', `${appId}/${workloadId}`);
  }
  const jStore = new JourneyCatalogStore(io.cwd);
  const catalog = await jStore.loadCatalog(appId);
  const report = validateWorkloadModel(
    model,
    catalog ? new Set(catalog.journeys.map((j) => j.id)) : undefined,
  );

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.writeOut(
      `Workload Validation [${report.valid ? 'PASS' : 'FAIL'}]: ${report.workloadId} (duration=${report.totalDurationSeconds}s, weights=${report.weightSumPct}%)\n`,
    );
    for (const e of report.errors) {
      io.writeOut(`  [ERROR] ${e}\n`);
    }
    for (const w of report.warnings) {
      io.writeOut(`  [WARN]  ${w}\n`);
    }
  }
  return report.valid ? 0 : 1;
}

export async function handleGenerate(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape generate <appId> --workload <workloadId> [--engine k6|jmeter|both] [--journey <journeyId>] [--version <v1>] [--json]\n',
    );
    return 2;
  }
  const workloadId = getStr(flags, 'workload');
  if (!workloadId) {
    io.writeErr('Missing required option: --workload <workloadId>\n');
    return 2;
  }

  await ensureApeWorkspace(io.cwd);
  const wlStore = new WorkloadAndScriptStore(io.cwd);
  const workload = await wlStore.loadWorkload(appId, workloadId);
  if (!workload) {
    throw new EntityNotFoundError('WorkloadModel', `${appId}/${workloadId}`);
  }

  const jStore = new JourneyCatalogStore(io.cwd);
  const journeyId = getStr(flags, 'journey') ?? workload.journeyDistribution[0]?.journeyId;
  if (!journeyId) {
    throw new ValidationError('No journeyId specified or available in workload distribution');
  }
  const journey = await jStore.loadJourney(appId, journeyId);
  if (!journey) {
    throw new EntityNotFoundError('JourneyIR', `${appId}/${journeyId}`);
  }

  const memory = new LocalMemoryManager(io.cwd);
  const authProfile =
    (await new AuthProfileStore(io.cwd).loadProfile(appId)) ??
    (await loadSanitizedAuthProfile(memory, appId));

  const corrStore = new CorrelationPlanStore(io.cwd);
  let corrPlan = await corrStore.loadPlan(appId, journey.id);
  if (!corrPlan) {
    corrPlan = buildCorrelationPlan({
      journey,
      ...(authProfile ? { authProfile } : {}),
    });
    await corrStore.savePlan(corrPlan);
  }

  const engineFlag = getStr(flags, 'engine') ?? 'both';
  const engines: LoadEngine[] =
    engineFlag === 'both'
      ? ['k6', 'jmeter']
      : engineFlag === 'k6' || engineFlag === 'jmeter'
        ? [engineFlag]
        : (() => {
            throw new ValidationError(
              `Invalid --engine "${engineFlag}". Expected: k6, jmeter, both`,
            );
          })();

  const version = getStr(flags, 'version') ?? 'v1';
  const results = [];
  for (const engine of engines) {
    const out = await wlStore.generateAndPersistScript({
      journey,
      correlationPlan: corrPlan,
      workload,
      engine,
      version,
      ...(authProfile ? { authProfile } : {}),
    });
    results.push(out);
  }

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ applicationId: appId, generated: results }, null, 2)}\n`);
  } else {
    io.writeOut(`Generated ${results.length} deterministic load script(s) for "${appId}":\n`);
    for (const r of results) {
      io.writeOut(
        `  - [${r.artifact.engine}] ${r.artifact.filePath} (sha256=${r.artifact.sha256.slice(0, 12)}, valid=${String(r.validation.valid)})\n`,
      );
    }
  }
  return results.every((r) => r.validation.valid) ? 0 : 1;
}

export async function handleValidateScript(
  io: CommandIo,
  manifestOrScriptPath: string | undefined,
  jsonOutput: boolean,
): Promise<number> {
  if (!manifestOrScriptPath) {
    io.writeErr('Usage: ape validate <scriptPathOrManifestPath> [--json]\n');
    return 2;
  }

  const resolvedInput = resolve(io.cwd, manifestOrScriptPath);
  const manifestPath = resolvedInput.endsWith('.manifest.json')
    ? resolvedInput
    : `${resolvedInput}.manifest.json`;
  const rawManifest = await safeReadText(manifestPath);
  if (rawManifest === null) {
    throw new EntityNotFoundError('ScriptManifest', manifestPath);
  }
  const artifact = GeneratedScriptArtifactSchema.parse(JSON.parse(rawManifest));
  const resolvedScriptPath = resolve(io.cwd, artifact.filePath);
  const content =
    (await safeReadText(resolvedScriptPath)) ??
    (await safeReadText(
      resolvedInput.endsWith('.manifest.json')
        ? resolvedInput.slice(0, -'.manifest.json'.length)
        : resolvedInput,
    ));
  if (content === null) {
    throw new EntityNotFoundError('ScriptFile', artifact.filePath);
  }

  const report = validateGeneratedScriptContent({ artifact, content });
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.writeOut(
      `Script Validation [${report.valid ? 'PASS' : 'FAIL'}]: ${report.scriptId} (${report.engine})\n`,
    );
    io.writeOut(
      `  sha256=${String(report.sha256Verified)} static=${String(report.staticAnalysisPassed)} correlation=${String(report.correlationCompletenessPassed)} secrets=${String(report.secretScanPassed)}\n`,
    );
    for (const e of report.errors) {
      io.writeOut(`  [ERROR] ${e.code}: ${e.message}\n`);
    }
  }
  return report.valid ? 0 : 1;
}
