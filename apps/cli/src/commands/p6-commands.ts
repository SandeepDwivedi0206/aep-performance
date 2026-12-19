import { join } from 'node:path';
import {
  DeterministicLoadExecutionAdapter,
  ExecutionOrchestrator,
  LocalJMeterExecutionAdapter,
  LocalK6ExecutionAdapter,
  PerformanceIntelligenceStore,
  WorkloadAndScriptStore,
  analyzePerformanceRun,
  type LoadExecutionAdapter,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { PolicyEngine } from '@ape/policy';
import {
  EntityNotFoundError,
  LoadEngineSchema,
  ValidationError,
  ensureApeWorkspace,
} from '@ape/shared';
import type { CliFlags, CommandIo } from './p2-commands.js';

function getStr(flags: CliFlags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

export async function handleRun(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr(
      'Usage: ape run <appId> --script <scriptPath> --engine k6|jmeter [--mode deterministic|local] [--workload <wlId>] [--approved-by <actor>] [--timeout-ms <ms>] [--json]\n',
    );
    return 2;
  }

  const scriptPath = getStr(flags, 'script');
  if (!scriptPath) {
    io.writeErr('Missing required option: --script <scriptPath>\n');
    return 2;
  }

  const engine = LoadEngineSchema.parse(
    getStr(flags, 'engine') ?? (scriptPath.endsWith('.jmx') ? 'jmeter' : 'k6'),
  );
  const mode = getStr(flags, 'mode') ?? 'deterministic';
  const approvedBy = getStr(flags, 'approved-by');
  const workloadId = getStr(flags, 'workload');
  const timeoutRaw = getStr(flags, 'timeout-ms');
  const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new ValidationError(`Invalid --timeout-ms "${timeoutRaw ?? ''}"`);
  }

  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const orchestrator = new ExecutionOrchestrator({
    workspaceRoot: io.cwd,
    policyEngine,
  });

  let thresholds;
  if (workloadId) {
    const wl = await new WorkloadAndScriptStore(io.cwd).loadWorkload(appId, workloadId);
    thresholds = wl?.slaThresholds;
  }

  let adapter: LoadExecutionAdapter;
  if (mode === 'deterministic') {
    adapter = new DeterministicLoadExecutionAdapter({ engine });
  } else if (mode === 'local') {
    adapter = engine === 'k6' ? new LocalK6ExecutionAdapter() : new LocalJMeterExecutionAdapter();
  } else {
    throw new ValidationError(`Unsupported --mode "${mode}". Expected: deterministic, local`);
  }

  const run = await orchestrator.submitRun({
    applicationId: appId,
    environment: getStr(flags, 'env') ?? 'local',
    scriptPath,
    adapter,
    ...(approvedBy ? { approvedBy } : {}),
    ...(workloadId ? { workloadId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(thresholds ? { thresholds } : {}),
  });

  // Record in local performance memory
  const memory = new LocalMemoryManager(io.cwd);
  await memory.putJson({
    id: `exec-run-${run.runId}`,
    applicationId: appId,
    category: 'performance',
    title: `Execution Run ${run.runId} (${run.engine}, ${run.status})`,
    tags: ['p6', 'execution', run.engine, run.status],
    sourceAgentId: 'p6-execution-agent',
    content: run as unknown as Record<string, unknown>,
    confidence: 0.96,
  });

  // Mandatory post-execution analysis + detailed report (Markdown, HTML, JSON).
  let reportPaths: { markdownPath: string; htmlPath: string; jsonPath: string; reportId: string } | undefined;
  if (run.status === 'completed' && run.resultSummary) {
    const analysis = analyzePerformanceRun({
      applicationId: appId,
      runId: run.runId,
      resultSummary: run.resultSummary,
    });
    const saved = await new PerformanceIntelligenceStore(io.cwd).saveAnalysisReport(analysis);
    reportPaths = { ...saved, reportId: analysis.reportId };
  }

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ run, ...(reportPaths ? { report: reportPaths } : {}) }, null, 2)}\n`);
  } else {
    io.writeOut(`Execution ${run.runId} [${run.status.toUpperCase()}] (${run.executionMode})\n`);
    if (run.resultSummary) {
      io.writeOut(
        `  Requests: ${run.resultSummary.totalRequests} | Failures: ${run.resultSummary.failedRequests} (${run.resultSummary.errorRatePct}%) | RPS: ${run.resultSummary.throughputRps}\n`,
      );
      io.writeOut(
        `  Latency:  p50=${run.resultSummary.p50Ms}ms p95=${run.resultSummary.p95Ms}ms p99=${run.resultSummary.p99Ms}ms max=${run.resultSummary.maxMs}ms\n`,
      );
    }
    if (run.error) {
      io.writeOut(`  Error:    ${run.error}\n`);
    }
    if (reportPaths) {
      io.writeOut(`Detailed report (${reportPaths.reportId}):\n`);
      io.writeOut(`  HTML:     ${reportPaths.htmlPath}\n`);
      io.writeOut(`  Markdown: ${reportPaths.markdownPath}\n`);
      io.writeOut(`  JSON:     ${reportPaths.jsonPath}\n`);
    }
  }

  return run.status === 'completed' ? 0 : 1;
}

export async function handleStatus(
  io: CommandIo,
  runId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const orchestrator = new ExecutionOrchestrator({ workspaceRoot: io.cwd, policyEngine });

  if (runId) {
    const run = await orchestrator.getRun(runId);
    if (!run) {
      throw new EntityNotFoundError('ExecutionRun', runId);
    }
    if (jsonOutput) {
      io.writeOut(`${JSON.stringify(run, null, 2)}\n`);
    } else {
      io.writeOut(
        `Run ${run.runId}: status=${run.status} engine=${run.engine} app=${run.applicationId}\n`,
      );
    }
    return 0;
  }

  const runs = await orchestrator.listRuns(getStr(flags, 'app'));
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ count: runs.length, runs }, null, 2)}\n`);
  } else if (runs.length === 0) {
    io.writeOut('No execution runs recorded yet.\n');
  } else {
    io.writeOut(`Execution Runs (${runs.length}):\n`);
    for (const r of runs) {
      io.writeOut(
        `  - ${r.runId} [${r.status}] app=${r.applicationId} engine=${r.engine} p95=${r.resultSummary?.p95Ms ?? '-'}ms\n`,
      );
    }
  }
  return 0;
}

export async function handleCancel(
  io: CommandIo,
  runId: string | undefined,
  jsonOutput: boolean,
): Promise<number> {
  if (!runId) {
    io.writeErr('Usage: ape cancel <runId> [--json]\n');
    return 2;
  }
  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const orchestrator = new ExecutionOrchestrator({ workspaceRoot: io.cwd, policyEngine });
  const updated = await orchestrator.cancelRun(runId);

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(updated, null, 2)}\n`);
  } else {
    io.writeOut(`Run ${updated.runId} status is now "${updated.status}".\n`);
  }
  return 0;
}

export async function handleResults(
  io: CommandIo,
  runId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!runId) {
    io.writeErr('Usage: ape results <runId> [--verify] [--json]\n');
    return 2;
  }
  const workspace = await ensureApeWorkspace(io.cwd);
  const policyEngine = await PolicyEngine.fromFile(
    join(io.cwd, workspace.config.defaultPolicyPath),
  );
  const orchestrator = new ExecutionOrchestrator({ workspaceRoot: io.cwd, policyEngine });
  const run = await orchestrator.getRun(runId);
  if (!run) {
    throw new EntityNotFoundError('ExecutionRun', runId);
  }
  const integrity =
    flags['verify'] === true ? await orchestrator.verifyRunArtifactIntegrity(runId) : undefined;

  if (jsonOutput) {
    io.writeOut(`${JSON.stringify({ run, ...(integrity ? { integrity } : {}) }, null, 2)}\n`);
  } else {
    io.writeOut(`Results for ${run.runId} (${run.applicationId}, ${run.engine}):\n`);
    if (run.resultSummary) {
      io.writeOut(
        `  Total=${run.resultSummary.totalRequests} Failed=${run.resultSummary.failedRequests} (${run.resultSummary.errorRatePct}%) RPS=${run.resultSummary.throughputRps}\n`,
      );
      io.writeOut(
        `  p50=${run.resultSummary.p50Ms}ms p90=${run.resultSummary.p90Ms}ms p95=${run.resultSummary.p95Ms}ms p99=${run.resultSummary.p99Ms}ms\n`,
      );
    }
    if (integrity) {
      io.writeOut(
        `  Artifact Integrity: ${integrity.valid ? 'VERIFIED' : 'FAILED'} (${integrity.checked} file(s))\n`,
      );
    }
  }
  return integrity && !integrity.valid ? 1 : 0;
}
