import { join, resolve } from 'node:path';
import {
  ApplicationRegistry,
  JourneyCatalogStore,
  analyzeJourneys,
  ingestHarDocument,
  validateJourneyIR,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { PolicyEngine } from '@ape/policy';
import {
  DiscoveryBundleSchema,
  EntityNotFoundError,
  ValidationError,
  ensureApeWorkspace,
  safeReadText,
  type JourneyIR,
} from '@ape/shared';
import type { CliFlags, CommandIo } from './p2-commands.js';

function getStr(flags: CliFlags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

export async function handleJourneyCommand(
  io: CommandIo,
  subcmd: string | undefined,
  arg3: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  switch (subcmd) {
    case 'analyze':
      return handleJourneyAnalyze(io, arg3, flags, jsonOutput);
    case 'list':
      return handleJourneyList(io, flags, jsonOutput);
    case 'inspect':
      return handleJourneyInspect(io, arg3, flags, jsonOutput);
    case 'validate':
      return handleJourneyValidate(io, arg3, flags, jsonOutput);
    default:
      io.writeErr(
        `Unknown journey subcommand "${subcmd ?? ''}". Expected: ape journey list|inspect|analyze|validate\n`,
      );
      return 2;
  }
}

async function handleJourneyAnalyze(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr('Usage: ape journey analyze <appId> [--har <path>] [--env <env>] [--json]\n');
    return 2;
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const appReg = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const app = await appReg.requireApplication(appId);

  const bundleRaw = await safeReadText(
    join(io.cwd, 'artifacts', appId, 'discovery', 'discovery-bundle.json'),
  );
  const discoveryBundle = bundleRaw
    ? DiscoveryBundleSchema.parse(JSON.parse(bundleRaw))
    : undefined;

  const harFlag = getStr(flags, 'har');
  let harTransactions;
  if (harFlag) {
    const rawHar = await safeReadText(resolve(io.cwd, harFlag));
    if (rawHar === null) {
      throw new ValidationError(`HAR file not found: ${harFlag}`);
    }
    const harRes = ingestHarDocument(JSON.parse(rawHar) as Record<string, unknown>, {
      allowedDomains: Array.from(new Set([new URL(app.baseUrl).hostname, ...app.allowedDomains])),
      policyEngine,
      sourceRef: harFlag,
    });
    harTransactions = harRes.transactions;
  }

  const catalog = analyzeJourneys({
    applicationId: app.id,
    environment: getStr(flags, 'env') ?? app.environment,
    baseUrl: app.baseUrl,
    ...(discoveryBundle ? { discoveryBundle } : {}),
    ...(harTransactions ? { harTransactions } : {}),
  });

  const store = new JourneyCatalogStore(io.cwd);
  const catalogFile = await store.saveCatalog(catalog);

  const memory = new LocalMemoryManager(io.cwd);
  for (const j of catalog.journeys) {
    await memory.putJson({
      id: `journey-ir-${j.id}`,
      applicationId: app.id,
      category: 'journeys',
      title: `Canonical Journey IR: ${j.name}`,
      tags: ['p3', 'journey-ir', j.clusterKey],
      sourceAgentId: 'p3-journey-intelligence-agent',
      content: j as unknown as Record<string, unknown>,
      confidence: j.confidence,
    });
  }

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ catalogFile, catalog }, null, 2)}\n`);
  } else {
    io.writeOut(
      `Analyzed ${catalog.journeys.length} canonical Journey IR(s) for "${app.id}" (${catalog.deduplicatedCount} deduplicated)\n`,
    );
    for (const j of catalog.journeys) {
      io.writeOut(
        `  - ${j.id}: ${j.name} | steps=${j.steps.length} tx=${j.transactions.length} dyn=${j.dynamicValues.length} conf=${j.confidence}\n`,
      );
    }
    io.writeOut(`  Catalog File: ${catalogFile}\n`);
  }
  return 0;
}

async function handleJourneyList(
  io: CommandIo,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  const workspace = await ensureApeWorkspace(io.cwd);
  const appReg = new ApplicationRegistry(io.cwd, workspace.config.applicationsDir);
  const appFilter = getStr(flags, 'app');
  const apps = appFilter
    ? [await appReg.requireApplication(appFilter)]
    : await appReg.listApplications();

  const store = new JourneyCatalogStore(io.cwd);
  const allJourneys: JourneyIR[] = [];
  for (const app of apps) {
    const cat = await store.loadCatalog(app.id);
    if (cat) {
      allJourneys.push(...cat.journeys);
    }
  }

  if (jsonOutput) {
    io.writeOut(
      `${JSON.stringify({ count: allJourneys.length, journeys: allJourneys }, null, 2)}\n`,
    );
  } else if (allJourneys.length === 0) {
    io.writeOut(
      'No canonical journeys found. Run `ape discover <appId>` then `ape journey analyze <appId>`.\n',
    );
  } else {
    io.writeOut(`Canonical Journeys (${allJourneys.length}):\n`);
    for (const j of allJourneys) {
      io.writeOut(
        `  - [${j.applicationId}] ${j.id} (${j.name}) steps=${j.steps.length} dyn=${j.dynamicValues.length} conf=${j.confidence}\n`,
      );
    }
  }
  return 0;
}

async function resolveJourneyById(
  cwd: string,
  journeyId: string,
  appFlag: string | undefined,
): Promise<JourneyIR> {
  const workspace = await ensureApeWorkspace(cwd);
  const store = new JourneyCatalogStore(cwd);
  if (appFlag) {
    const j = await store.loadJourney(appFlag, journeyId);
    if (!j) {
      throw new EntityNotFoundError('JourneyIR', `${appFlag}/${journeyId}`);
    }
    return j;
  }
  const appReg = new ApplicationRegistry(cwd, workspace.config.applicationsDir);
  for (const app of await appReg.listApplications()) {
    const j = await store.loadJourney(app.id, journeyId);
    if (j) {
      return j;
    }
  }
  throw new EntityNotFoundError('JourneyIR', journeyId);
}

async function handleJourneyInspect(
  io: CommandIo,
  journeyId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!journeyId) {
    io.writeErr('Usage: ape journey inspect <journeyId> [--app <appId>] [--json]\n');
    return 2;
  }
  const journey = await resolveJourneyById(io.cwd, journeyId, getStr(flags, 'app'));
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(journey, null, 2)}\n`);
  } else {
    io.writeOut(`Journey IR: ${journey.id} (${journey.name})\n`);
    io.writeOut(`  Application:  ${journey.applicationId} (${journey.environment})\n`);
    io.writeOut(`  IR Version:   ${journey.irVersion}\n`);
    io.writeOut(
      `  Confidence:   ${journey.confidence} (observations=${journey.observationCount})\n`,
    );
    io.writeOut(`  Transactions: ${journey.transactions.map((t) => t.name).join(', ')}\n`);
    io.writeOut(`  Steps (${journey.steps.length}):\n`);
    for (const s of journey.steps) {
      io.writeOut(
        `    ${s.order}. [${s.id}] ${s.method} ${s.normalizedPath} (auth=${String(s.requiresAuth)})\n`,
      );
    }
    io.writeOut(`  Dynamic Values (${journey.dynamicValues.length}):\n`);
    for (const d of journey.dynamicValues) {
      io.writeOut(`    - ${d.name} (${d.kind}, mandatory=${String(d.mandatory)})\n`);
    }
  }
  return 0;
}

async function handleJourneyValidate(
  io: CommandIo,
  journeyId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!journeyId) {
    io.writeErr('Usage: ape journey validate <journeyId> [--app <appId>] [--json]\n');
    return 2;
  }
  const journey = await resolveJourneyById(io.cwd, journeyId, getStr(flags, 'app'));
  const report = validateJourneyIR(journey);

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.writeOut(
      `Journey Validation [${report.valid ? 'PASS' : 'FAIL'}]: ${report.journeyId} (errors=${report.errors.length}, warnings=${report.warnings.length})\n`,
    );
    for (const e of report.errors) {
      io.writeOut(`  [ERROR] ${e.code}: ${e.message}\n`);
    }
    for (const w of report.warnings) {
      io.writeOut(`  [WARN]  ${w.code}: ${w.message}\n`);
    }
  }
  return report.valid ? 0 : 1;
}
