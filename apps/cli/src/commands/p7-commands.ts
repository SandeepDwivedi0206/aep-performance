import {
  ExecutionOrchestrator,
  PerformanceIntelligenceStore,
  analyzePerformanceRun,
  compareAgainstBaseline,
} from '@ape/integrations';
import { PolicyEngine } from '@ape/policy';
import { EntityNotFoundError } from '@ape/shared';

export interface P7CliIo {
  readonly cwd: string;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

function writeOut(io: P7CliIo, jsonOutput: boolean, payload: unknown, lines: string[]): void {
  if (jsonOutput) {
    io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.writeOut(`${lines.join('\n')}\n`);
  }
}

export async function handleBaseline(
  io: P7CliIo,
  subcmd: string | undefined,
  restArgs: string[],
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const store = new PerformanceIntelligenceStore(io.cwd);
  const orch = new ExecutionOrchestrator({
    workspaceRoot: io.cwd,
    policyEngine: new PolicyEngine(),
  });

  if (subcmd === 'set') {
    const appId = restArgs[0] ?? (typeof flags['app'] === 'string' ? flags['app'] : undefined);
    const runId = typeof flags['run'] === 'string' ? flags['run'] : restArgs[1];
    const name =
      typeof flags['name'] === 'string' ? flags['name'] : `baseline-${runId ?? 'default'}`;
    if (!appId || !runId) {
      io.writeErr('Usage: ape baseline set <appId> --run <runId> [--name <label>] [--json]\n');
      return 1;
    }
    const run = await orch.getRun(runId);
    if (!run || !run.resultSummary) {
      io.writeErr(`Run "${runId}" not found or does not contain a parsed resultSummary.\n`);
      return 1;
    }
    const { baseline, path } = await store.saveBaseline({
      applicationId: appId,
      name,
      runId: run.runId,
      resultSummary: run.resultSummary,
    });
    writeOut(io, jsonOutput, { baseline, path }, [
      `Saved baseline "${baseline.baselineId}" (${baseline.name}) from run ${baseline.runId}`,
      `p95=${baseline.resultSummary.p95Ms}ms | err=${baseline.resultSummary.errorRatePct}% | rps=${baseline.resultSummary.throughputRps}`,
      `Path: ${path}`,
    ]);
    return 0;
  }

  if (subcmd === 'list') {
    const appId = restArgs[0] ?? (typeof flags['app'] === 'string' ? flags['app'] : undefined);
    if (!appId) {
      io.writeErr('Usage: ape baseline list <appId> [--json]\n');
      return 1;
    }
    const baselines = await store.listBaselines(appId);
    writeOut(io, jsonOutput, { applicationId: appId, count: baselines.length, baselines }, [
      `Baselines for "${appId}" (${baselines.length}):`,
      ...baselines.map(
        (b) =>
          `  - ${b.baselineId} (${b.name}) | run=${b.runId} | p95=${b.resultSummary.p95Ms}ms | err=${b.resultSummary.errorRatePct}%`,
      ),
    ]);
    return 0;
  }

  io.writeErr('Usage: ape baseline <set|list> ...\n');
  return 1;
}

export async function handleAnalyze(
  io: P7CliIo,
  runId: string | undefined,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  if (!runId) {
    io.writeErr('Usage: ape analyze <runId> [--app <appId>] [--json]\n');
    return 1;
  }
  const orch = new ExecutionOrchestrator({
    workspaceRoot: io.cwd,
    policyEngine: new PolicyEngine(),
  });
  const store = new PerformanceIntelligenceStore(io.cwd);
  const run = await orch.getRun(runId);
  if (!run || !run.resultSummary) {
    io.writeErr(`Run "${runId}" not found or has no parsed execution summary to analyze.\n`);
    return 1;
  }

  const appId = typeof flags['app'] === 'string' ? flags['app'] : run.applicationId;
  const priorRuns = (await orch.listRuns(appId))
    .filter((r) => r.runId !== run.runId && r.resultSummary !== undefined)
    .slice(0, 10)
    .reverse();
  const historicalSummaries = priorRuns
    .map((r) => r.resultSummary)
    .filter((s): s is NonNullable<typeof s> => s !== undefined);

  const report = analyzePerformanceRun({
    applicationId: appId,
    runId: run.runId,
    resultSummary: run.resultSummary,
    historicalSummaries,
  });
  const paths = await store.saveAnalysisReport(report);

  writeOut(io, jsonOutput, { report, ...paths }, [
    `Performance Analysis "${report.reportId}" for ${appId} (${run.runId}):`,
    `  SLA: ${report.slaPassed ? 'PASS' : 'BREACH'} | Bottlenecks: ${report.bottlenecks.length} | Anomalies: ${report.anomalies.length}`,
    `  Capacity: observed=${report.capacityEstimate.observedThroughputRps} rps, maxSustainable=${report.capacityEstimate.estimatedMaxSustainableRps} rps, knee=${report.capacityEstimate.kneeOfCurveRps} rps`,
    `  RCA: ${report.rca.measuredFacts.length} facts, ${report.rca.statisticalInferences.length} inferences, ${report.rca.hypotheses.length} hypotheses (unverified), ${report.rca.recommendations.length} recommendations`,
    `  Saved: ${paths.markdownPath}`,
  ]);
  return 0;
}

export async function handleCompare(
  io: P7CliIo,
  baselineId: string | undefined,
  candidateRunId: string | undefined,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  const appId = typeof flags['app'] === 'string' ? flags['app'] : undefined;
  if (!baselineId || !candidateRunId || !appId) {
    io.writeErr('Usage: ape compare <baselineId> <candidateRunId> --app <appId> [--json]\n');
    return 1;
  }
  const orch = new ExecutionOrchestrator({
    workspaceRoot: io.cwd,
    policyEngine: new PolicyEngine(),
  });
  const store = new PerformanceIntelligenceStore(io.cwd);
  const baseline = await store.getBaseline(appId, baselineId);
  const candidate = await orch.getRun(candidateRunId);
  if (!candidate || !candidate.resultSummary) {
    throw new EntityNotFoundError('ExecutionResultSummary', candidateRunId);
  }

  const comparison = compareAgainstBaseline({
    baseline,
    candidateRunId: candidate.runId,
    candidateSummary: candidate.resultSummary,
  });
  const saved = await store.saveComparisonReport(comparison);

  writeOut(io, jsonOutput, { comparison, ...saved }, [
    `Comparison "${comparison.comparisonId}" (${baselineId} vs ${candidateRunId}): verdict=${comparison.verdict}`,
    `  p95Delta=${comparison.p95DeltaPct}% | p99Delta=${comparison.p99DeltaPct}% | errDelta=${comparison.errorRateDeltaPct}pp | rpsDelta=${comparison.throughputDeltaPct}%`,
    `  Regressions: ${comparison.regressions.length} | Improvements: ${comparison.improvements.length}`,
  ]);
  return 0;
}

export async function handleReport(
  io: P7CliIo,
  runId: string | undefined,
  flags: Record<string, string | boolean>,
  jsonOutput: boolean,
): Promise<number> {
  if (!runId) {
    io.writeErr('Usage: ape report <runId> [--app <appId>] [--baseline <baselineId>] [--json]\n');
    return 1;
  }
  const orch = new ExecutionOrchestrator({
    workspaceRoot: io.cwd,
    policyEngine: new PolicyEngine(),
  });
  const store = new PerformanceIntelligenceStore(io.cwd);
  const run = await orch.getRun(runId);
  if (!run || !run.resultSummary) {
    io.writeErr(`Run "${runId}" not found or has no parsed execution summary.\n`);
    return 1;
  }
  const appId = typeof flags['app'] === 'string' ? flags['app'] : run.applicationId;
  const analysis = analyzePerformanceRun({
    applicationId: appId,
    runId: run.runId,
    resultSummary: run.resultSummary,
  });

  const baselineId = typeof flags['baseline'] === 'string' ? flags['baseline'] : undefined;
  const comparison = baselineId
    ? compareAgainstBaseline({
        baseline: await store.getBaseline(appId, baselineId),
        candidateRunId: run.runId,
        candidateSummary: run.resultSummary,
      })
    : undefined;

  const saved = await store.saveAnalysisReport(analysis, comparison);
  writeOut(io, jsonOutput, { report: analysis, comparison, ...saved }, [
    `Generated Performance Report "${analysis.reportId}":`,
    `  Markdown: ${saved.markdownPath}`,
    `  HTML:     ${saved.htmlPath}`,
    `  JSON:     ${saved.jsonPath}`,
  ]);
  return 0;
}
