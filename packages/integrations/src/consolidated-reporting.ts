import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { arch, cpus, hostname, platform, release, totalmem } from 'node:os';
import { resolve } from 'node:path';
import {
  detectUnredactedSecrets,
  redactSensitiveText,
  redactUnknownValue,
  redactUrl,
} from '@ape/policy';
import {
  CURRENT_SCHEMA_VERSION,
  ConsolidatedPerformanceReportSchema,
  ValidationError,
  atomicWriteFile,
  atomicWriteJson,
  ensureSafeSubpath,
  type ApiVerificationReport,
  type ApplicationConfig,
  type AuthenticationProfile,
  type ConsolidatedPerformanceReport,
  type ConsolidatedRecommendationEntry,
  type CorrelationPlan,
  type DiscoveryBundle,
  type ExecutionRunRecord,
  type GeneratedScriptArtifact,
  type JourneyIR,
  type JourneyValidationReport,
  type MeasuredFactEntry,
  type OneUserReplayReport,
  type PerformanceAnalysisReport,
  type RcaHypothesisEntry,
  type RegressionComparisonReport,
  type StatisticalInferenceEntry,
  type TestDataPlan,
  type WorkloadModel,
} from '@ape/shared';
import type { RecordingBundle } from './intelligent-recorder.js';
import type { LiveExplorationCoverageSummary } from './live-http-explorer.js';

export interface ConsolidatedReportInput {
  readonly applicationId: string;
  readonly orchestrationId?: string;
  readonly application?: ApplicationConfig;
  readonly recordingBundle?: RecordingBundle;
  readonly discoveryBundle?: DiscoveryBundle;
  readonly explorationCoverage?: LiveExplorationCoverageSummary;
  readonly apiVerificationReport?: ApiVerificationReport;
  readonly authenticationProfile?: AuthenticationProfile;
  readonly journeys?: readonly JourneyIR[];
  readonly journeyValidation?: JourneyValidationReport;
  readonly correlationPlans?: readonly CorrelationPlan[];
  readonly testDataPlan?: TestDataPlan;
  readonly workloadModel?: WorkloadModel;
  readonly generatedScript?: GeneratedScriptArtifact;
  readonly scriptValidationPassed?: boolean;
  readonly oneUserReplayReport?: OneUserReplayReport;
  readonly executionRun?: ExecutionRunRecord;
  readonly performanceAnalysis?: PerformanceAnalysisReport;
  readonly regressionReport?: RegressionComparisonReport;
  readonly additionalLimitations?: readonly string[];
  readonly knownSecrets?: readonly string[];
}

export interface SaveConsolidatedReportResult {
  readonly jsonFilePath: string;
  readonly markdownFilePath: string;
}

function summarizeVerificationByCategory(
  report: ApiVerificationReport,
): Record<string, { passed: number; failed: number; skipped: number; blocked: number }> {
  const byCategory: Record<
    string,
    { passed: number; failed: number; skipped: number; blocked: number }
  > = {};

  for (const endpointResult of report.results) {
    for (const check of endpointResult.checks) {
      const bucket = byCategory[check.category] ?? {
        passed: 0,
        failed: 0,
        skipped: 0,
        blocked: 0,
      };
      bucket[check.status] += 1;
      byCategory[check.category] = bucket;
    }
  }
  return byCategory;
}

/**
 * Builds a Zod-validated, strictly secret-free `ConsolidatedPerformanceReport`
 * with explicit epistemic separation between measured facts, statistical inferences,
 * RCA hypotheses, recommendations, and limitations.
 */
export function buildConsolidatedPerformanceReport(
  input: ConsolidatedReportInput,
): ConsolidatedPerformanceReport {
  const knownSecrets = input.knownSecrets ?? [];
  const generatedAt = new Date().toISOString();
  const reportId = `conrep-${createHash('sha256')
    .update(`${input.applicationId}:${input.orchestrationId ?? 'standalone'}:${generatedAt}`)
    .digest('hex')
    .slice(0, 10)}`;

  const evidenceRefs = new Set<string>();
  const measuredFacts: MeasuredFactEntry[] = [];
  const statisticalInferences: StatisticalInferenceEntry[] = [];
  const rcaHypotheses: RcaHypothesisEntry[] = [];
  const recommendations: ConsolidatedRecommendationEntry[] = [];
  const limitations: string[] = [...(input.additionalLimitations ?? [])];

  // 1. Application Overview
  const rawBaseUrl =
    input.application?.baseUrl ??
    input.discoveryBundle?.endpointInventory.baseUrl ??
    input.apiVerificationReport?.targetBaseUrl;

  const applicationOverview: Record<string, unknown> = {
    applicationId: input.applicationId,
    name: input.application?.name ?? input.applicationId,
    environment:
      input.application?.environment ??
      input.discoveryBundle?.environment ??
      input.executionRun?.environment ??
      'local',
    ...(rawBaseUrl ? { baseUrl: redactUrl(rawBaseUrl).value } : {}),
    allowedDomains: input.application?.allowedDomains ?? [],
    readOnlyExploration: input.application?.readOnlyExploration ?? true,
  };

  // 2. Exploration Coverage
  const trace = input.discoveryBundle?.browserTrace;
  const formComponentsCount = trace
    ? trace.pages.reduce((acc, p) => acc + p.components.filter((c) => c.kind === 'form').length, 0)
    : 0;
  const explorationCoverage: Record<string, unknown> = {
    sources: input.discoveryBundle?.endpointInventory.discoveredFrom ?? [],
    pagesVisited: input.explorationCoverage?.pagesVisited ?? trace?.pages.length ?? 0,
    formsDiscovered: input.explorationCoverage?.formsDiscovered ?? formComponentsCount,
    interactionsRecorded: trace?.interactions.length ?? 0,
    networkCallsCaptured: trace?.networkCalls.length ?? 0,
    blockedUrlsCount: input.explorationCoverage?.blockedCount ?? trace?.blockedUrls.length ?? 0,
    readOnlyEnforced:
      input.explorationCoverage?.readOnlyEnforced ?? trace?.readOnlyEnforced ?? true,
    ...(input.explorationCoverage
      ? {
          maxDepthReached: input.explorationCoverage.maxDepthReached,
          requestsSent: input.explorationCoverage.requestsSent,
          truncatedByBoundary: input.explorationCoverage.truncatedByBoundary,
          boundary: input.explorationCoverage.boundary,
        }
      : {}),
  };

  if (input.discoveryBundle) {
    for (const ev of input.discoveryBundle.evidence) {
      evidenceRefs.add(ev.id);
    }
    const totalDiscovered = input.discoveryBundle.endpointInventory.endpoints.length;
    const discEvIds = input.discoveryBundle.evidence.map((e) => e.id).slice(0, 3);
    measuredFacts.push({
      claim: `Discovered ${totalDiscovered} unique API endpoint(s) across ${input.discoveryBundle.endpointInventory.discoveredFrom.length} source(s).`,
      metric: 'discovered_endpoints',
      value: totalDiscovered,
      evidenceRefs: discEvIds,
    });
  }

  // 3. API Inventory Summary
  const endpoints = input.discoveryBundle?.endpointInventory.endpoints ?? [];
  const byMethod: Record<string, number> = {};
  const byRisk: Record<string, number> = {};
  for (const ep of endpoints) {
    byMethod[ep.method] = (byMethod[ep.method] ?? 0) + 1;
    const risk = ep.riskClass ?? 'unclassified';
    byRisk[risk] = (byRisk[risk] ?? 0) + 1;
  }
  const apiInventorySummary: Record<string, unknown> = {
    totalEndpoints: endpoints.length,
    byMethod,
    byRisk,
    authProtectedEndpoints: endpoints.filter((e) => e.requiresAuth).length,
    stateChangingEndpoints: endpoints.filter((e) => e.isStateChanging).length,
  };

  // 4. API Verification Summary
  const apiVerificationSummary: Record<string, unknown> = input.apiVerificationReport
    ? {
        reportId: input.apiVerificationReport.id,
        readOnlyMode: input.apiVerificationReport.readOnlyMode,
        ...input.apiVerificationReport.summary,
        byCategory: summarizeVerificationByCategory(input.apiVerificationReport),
      }
    : {
        status: 'not_executed',
        totalEndpoints: endpoints.length,
        verified: 0,
        failed: 0,
        blocked: 0,
        requiresReview: 0,
      };

  if (input.apiVerificationReport) {
    const ver = input.apiVerificationReport;
    evidenceRefs.add(ver.id);
    measuredFacts.push({
      claim: `API verification evaluated ${ver.summary.totalEndpoints} endpoint(s): ${ver.summary.verified} verified, ${ver.summary.failed} failed, ${ver.summary.blocked} blocked, ${ver.summary.requiresReview} requires review.`,
      metric: 'verified_endpoints',
      value: ver.summary.verified,
      evidenceRefs: [ver.id],
    });

    if (ver.summary.blocked > 0 || ver.summary.requiresReview > 0) {
      limitations.push(
        `${ver.summary.blocked} mutating/sensitive endpoint(s) were blocked by read-only policy and ${ver.summary.requiresReview} required controlled test data review; they were not executed automatically.`,
      );
    }
    if (ver.summary.failed > 0) {
      recommendations.push({
        priority: 'p1',
        title: 'Remediate failed API verification checks',
        action: `Investigate the ${ver.summary.failed} endpoint(s) that failed pre-load API verification before executing high-concurrency load tests.`,
        rationale:
          'Running load tests against failing or misconfigured endpoints produces invalid latency baselines and error skew.',
        evidenceRefs: [ver.id],
      });
    }
  } else {
    limitations.push(
      'API verification was not executed prior to report generation; discovered endpoints remain unverified.',
    );
  }

  // 5. Authentication Intelligence Summary (strictly sanitized — zero raw secrets)
  const authenticationSummary: Record<string, unknown> = input.authenticationProfile
    ? {
        profileId: input.authenticationProfile.id,
        primaryMechanism: input.authenticationProfile.primaryMechanism,
        detectedMechanisms: input.authenticationProfile.detectedMechanisms,
        allowedOrigins: input.authenticationProfile.allowedOrigins,
        idpOrigins: input.authenticationProfile.idpOrigins,
        sessionIsolation: input.authenticationProfile.sessionIsolation,
        tokenCount: input.authenticationProfile.tokens.length,
        tokenKinds: input.authenticationProfile.tokens.map((t) => t.tokenKind),
        csrfEnabled: Boolean(input.authenticationProfile.csrfProtection?.enabled),
        approvalRequiredForLiveAuth: input.authenticationProfile.approvalRequiredForLiveAuth,
        requiredSecretRefNames: input.authenticationProfile.requiredSecretRefs.map((s) => s.name),
      }
    : input.discoveryBundle
      ? {
          primaryStrategy: input.discoveryBundle.authModel.primaryStrategy,
          strategies: input.discoveryBundle.authModel.strategies,
          loginEndpoints: input.discoveryBundle.authModel.loginEndpoints,
          csrfDetected: input.discoveryBundle.authModel.csrfProtection.detected,
          requiredSecretRefNames: input.discoveryBundle.authModel.requiredSecretRefs.map(
            (s) => s.name,
          ),
        }
      : { status: 'not_available' };

  if (input.authenticationProfile) {
    evidenceRefs.add(input.authenticationProfile.id);
  }

  // 6. Business Journey Coverage
  const journeys = input.journeys ?? [];
  const journeyCoverage: Record<string, unknown> = {
    totalJourneys: journeys.length,
    totalSteps: journeys.reduce((sum, j) => sum + j.steps.length, 0),
    journeyNames: journeys.map((j) => j.name),
  };

  // 7. Correlation Coverage
  const corrPlans = input.correlationPlans ?? [];
  const totalCorrRules = corrPlans.reduce((sum, p) => sum + p.rules.length, 0);
  const verifiedCorrRules = corrPlans.reduce(
    (sum, p) => sum + p.rules.filter((r) => r.reviewStatus === 'verified').length,
    0,
  );
  const correlationCoverage: Record<string, unknown> = {
    planCount: corrPlans.length,
    totalRules: totalCorrRules,
    verifiedRules: verifiedCorrRules,
  };

  // 8. Workload Configuration
  const wl = input.workloadModel;
  const workloadConfiguration: Record<string, unknown> = wl
    ? {
        workloadId: wl.id,
        name: wl.name,
        modelType: wl.modelType,
        testType: wl.testType ?? 'load',
        virtualUsers: wl.virtualUsers,
        targetRps: wl.targetRps,
        ...(wl.maxVirtualUsers !== undefined ? { maxVirtualUsers: wl.maxVirtualUsers } : {}),
        rampUpSeconds: wl.rampUpSeconds,
        steadyStateSeconds: wl.steadyStateSeconds,
        rampDownSeconds: wl.rampDownSeconds,
        ...(wl.stages ? { stages: wl.stages } : {}),
        thinkTimeMs: wl.thinkTimeMs,
        pacingMs: wl.pacingMs,
        slaThresholds: wl.slaThresholds,
        ...(wl.safetyBounds ? { safetyBounds: wl.safetyBounds } : {}),
      }
    : { status: 'not_configured' };

  // 9. Generated Script Details
  const script = input.generatedScript;
  const generatedScriptDetails: Record<string, unknown> = script
    ? {
        scriptId: script.id,
        engine: script.engine,
        version: script.version,
        fileName: script.fileName,
        filePath: script.filePath,
        sha256: script.sha256,
        correlationVariablesUsed: script.correlationVariablesUsed,
        ...(input.scriptValidationPassed !== undefined
          ? {
              validationPassed: input.scriptValidationPassed,
              validationStatus: input.scriptValidationPassed ? 'passed' : 'failed',
            }
          : { validationStatus: 'unknown' }),
      }
    : { status: 'not_generated' };

  if (script) {
    evidenceRefs.add(script.id);
    if (input.scriptValidationPassed === false) {
      limitations.push(
        `Generated script "${script.fileName}" failed static validation (.validation.json reported valid=false).`,
      );
      recommendations.push({
        priority: 'p1',
        title: 'Resolve script static validation errors',
        action: `Inspect "${script.filePath}.validation.json" and fix script validation errors before running production/staging load tests.`,
        rationale:
          'Executing a script that failed validation risks broken correlation or invalid measurements.',
        evidenceRefs: [script.id],
      });
    } else if (input.scriptValidationPassed === undefined) {
      limitations.push(
        `Script validation status for "${script.fileName}" is unknown (missing .validation.json report).`,
      );
    }
  }

  // 10. Execution & Performance Summary
  const run = input.executionRun;
  const summary = run?.resultSummary ?? input.performanceAnalysis?.resultSummary;
  const resourceSummary = input.performanceAnalysis?.resourceSummary;
  const artifactChecksums = run?.artifactManifest ? [...run.artifactManifest] : [];

  const hostEnvironment: Record<string, unknown> = {
    platform: platform(),
    osRelease: release(),
    arch: arch(),
    nodeVersion: process.version,
    cpuCount: cpus().length,
    totalMemoryMb: Math.round(totalmem() / (1024 * 1024)),
    hostname: hostname(),
  };

  const executionSummary: Record<string, unknown> =
    summary || run
      ? {
          ...(run
            ? {
                runId: run.runId,
                engine: run.engine,
                ...(run.engineVersion ? { engineVersion: run.engineVersion } : {}),
                executionMode: run.executionMode,
                status: run.status,
                isDeterministicTestAdapter: run.isDeterministicTestAdapter,
                executionCategory: run.isDeterministicTestAdapter
                  ? 'synthetic_deterministic'
                  : 'real_local_engine',
                plannedTimeoutMs: run.plannedTimeoutMs ?? run.timeoutMs,
                effectiveTimeoutMs: run.effectiveTimeoutMs ?? run.timeoutMs,
                ...(run.durationMs !== undefined ? { actualDurationMs: run.durationMs } : {}),
                ...(run.timeoutSource ? { timeoutSource: run.timeoutSource } : {}),
                ...(run.budgetBreakdown ? { budgetBreakdown: run.budgetBreakdown } : {}),
              }
            : {}),
          ...(summary
            ? {
                totalRequests: summary.totalRequests,
                failedRequests: summary.failedRequests,
                errorRatePct: summary.errorRatePct,
                durationSeconds: summary.durationSeconds,
                throughputRps: summary.throughputRps,
                latencyMs: {
                  min: summary.minMs,
                  avg: summary.avgMs,
                  p50: summary.p50Ms,
                  p90: summary.p90Ms,
                  p95: summary.p95Ms,
                  p99: summary.p99Ms,
                  max: summary.maxMs,
                },
                ...(summary.slaEvaluation ? { slaEvaluation: summary.slaEvaluation } : {}),
                ...(resourceSummary ? { resourceMetrics: resourceSummary } : {}),
              }
            : {}),
        }
      : { status: 'not_executed' };

  if (run) {
    evidenceRefs.add(run.runId);
    if (run.isDeterministicTestAdapter) {
      limitations.push(
        `Execution run "${run.runId}" used deterministic test adapter "${run.executionMode}"; latency and throughput numbers are synthetic and do not represent production telemetry.`,
      );
    }
  }

  if (summary) {
    const execRef = run?.runId ?? input.performanceAnalysis?.runId ?? 'execution-summary';
    measuredFacts.push(
      {
        claim: `Observed p50=${summary.p50Ms}ms, p90=${summary.p90Ms}ms, p95=${summary.p95Ms}ms, p99=${summary.p99Ms}ms across ${summary.totalRequests} requests.`,
        metric: 'p95_latency_ms',
        value: summary.p95Ms,
        evidenceRefs: [execRef],
      },
      {
        claim: `Observed throughput of ${summary.throughputRps} RPS with ${summary.errorRatePct}% error rate (${summary.failedRequests} failed requests).`,
        metric: 'throughput_rps',
        value: summary.throughputRps,
        evidenceRefs: [execRef],
      },
    );
    if (summary.slaEvaluation && !summary.slaEvaluation.passed) {
      measuredFacts.push({
        claim: `SLA evaluation failed with ${summary.slaEvaluation.violations.length} violation(s): ${summary.slaEvaluation.violations.join('; ')}.`,
        metric: 'sla_passed',
        value: false,
        evidenceRefs: [execRef],
      });
    }
  } else {
    limitations.push('No load test execution summary was available for this report.');
  }

  if (!resourceSummary) {
    limitations.push(
      'Host/infrastructure resource utilization metrics (CPU, memory, DB latency) were unavailable during execution.',
    );
  } else if (resourceSummary.isDeterministicTestData) {
    limitations.push(
      'Resource utilization metrics originated from deterministic monitoring fixtures rather than live production APM.',
    );
  }

  // 11. Strict Epistemic Separation from P7 Performance Analysis & RCA
  if (input.performanceAnalysis) {
    const pa = input.performanceAnalysis;
    evidenceRefs.add(pa.reportId);
    for (const ev of pa.evidence) {
      evidenceRefs.add(ev.id);
    }

    for (const fact of pa.rca.measuredFacts) {
      measuredFacts.push({
        claim: fact.statement,
        metric: fact.metric,
        value: fact.value,
        evidenceRefs: [fact.evidenceRef],
      });
    }

    for (const inf of pa.rca.statisticalInferences) {
      statisticalInferences.push({
        claim: inf.statement,
        basis: inf.method,
        confidence: inf.confidence,
        evidenceRefs: [...inf.supportingFactIds],
      });
    }

    // Add capacity estimate as a statistical inference (explicitly separated from measured facts!)
    statisticalInferences.push({
      claim: `Estimated max sustainable throughput is ${pa.capacityEstimate.estimatedMaxSustainableRps} RPS (knee-of-curve ${pa.capacityEstimate.kneeOfCurveRps} RPS, headroom ${pa.capacityEstimate.headroomPct}%, limiting factor: ${pa.capacityEstimate.limitingFactor}).`,
      basis: 'capacity_curve_modeling',
      confidence: pa.capacityEstimate.confidence,
      evidenceRefs: [pa.reportId],
    });

    for (const hyp of pa.rca.hypotheses) {
      rcaHypotheses.push({
        hypothesis: hyp.hypothesis,
        confidence: hyp.confidence,
        evidenceRefs: [...hyp.supportingFactIds, ...hyp.supportingInferenceIds],
        falsificationCriteria: hyp.verificationStepsRequired.join('; '),
      });
    }

    for (const rec of pa.rca.recommendations) {
      recommendations.push({
        priority: rec.priority,
        title: rec.title,
        action: rec.action,
        rationale: rec.expectedImpact,
        evidenceRefs: [...rec.evidenceRefs],
      });
    }
  }

  const regressionSummary: Record<string, unknown> | undefined = input.regressionReport
    ? {
        comparisonId: input.regressionReport.comparisonId,
        baselineId: input.regressionReport.baselineId,
        candidateRunId: input.regressionReport.candidateRunId,
        verdict: input.regressionReport.verdict,
        p95DeltaPct: input.regressionReport.p95DeltaPct,
        p99DeltaPct: input.regressionReport.p99DeltaPct,
        errorRateDeltaPct: input.regressionReport.errorRateDeltaPct,
        throughputDeltaPct: input.regressionReport.throughputDeltaPct,
      }
    : undefined;

  if (input.regressionReport) {
    const reg = input.regressionReport;
    evidenceRefs.add(reg.comparisonId);
    measuredFacts.push({
      claim: `Regression comparison verdict is "${reg.verdict}" (p95 delta: ${reg.p95DeltaPct}%, p99 delta: ${reg.p99DeltaPct}%, error rate delta: ${reg.errorRateDeltaPct}%, throughput delta: ${reg.throughputDeltaPct}%).`,
      metric: 'p95_delta_pct',
      value: reg.p95DeltaPct,
      evidenceRefs: [reg.comparisonId],
    });
  }

  // P13.11 Intelligent Record & Play Summaries + Explicit 4-Category Provenance
  const recordingSummary: Record<string, unknown> | undefined = input.recordingBundle
    ? {
        recordingId: input.recordingBundle.recording.recordingId,
        workflowName: input.recordingBundle.recording.workflowName,
        engine: input.recordingBundle.recording.engine,
        browserVersion: input.recordingBundle.recording.browserVersion ?? 'unknown',
        completenessStatus: input.recordingBundle.diagnostics.completenessStatus,
        verifiedComplete: input.recordingBundle.diagnostics.verifiedComplete,
        browserActionsCaptured: input.recordingBundle.diagnostics.totalActionsCaptured,
        requestsCaptured: input.recordingBundle.diagnostics.totalRequestsCaptured,
        responsesCaptured: input.recordingBundle.diagnostics.totalResponsesCaptured,
        redactedSecretsCount: input.recordingBundle.diagnostics.redactedSecretsCount,
        truncatedBodiesCount: input.recordingBundle.diagnostics.truncatedBodiesCount,
        unsupportedCasesCount: input.recordingBundle.diagnostics.unsupportedCases.length,
        manifestSha256: input.recordingBundle.manifest.manifestSha256,
      }
    : undefined;

  if (input.recordingBundle) {
    evidenceRefs.add(input.recordingBundle.recording.recordingId);
    for (const f of input.recordingBundle.manifest.files) {
      artifactChecksums.push({
        name: `recording:${f.fileName}`,
        filePath: f.relativePath,
        sha256: f.sha256,
        bytes: f.bytes,
      });
    }
    for (const uc of input.recordingBundle.diagnostics.unsupportedCases) {
      limitations.push(`[${uc.category}] ${uc.detail}`);
    }
    measuredFacts.push({
      claim: `Recorded ${input.recordingBundle.diagnostics.totalActionsCaptured} browser action(s) and ${input.recordingBundle.diagnostics.totalRequestsCaptured} HTTP exchange(s) via ${input.recordingBundle.recording.engine} (completeness=${input.recordingBundle.diagnostics.completenessStatus}).`,
      metric: 'recorded_requests',
      value: input.recordingBundle.diagnostics.totalRequestsCaptured,
      evidenceRefs: [input.recordingBundle.recording.recordingId],
    });
  }

  const testDataCoverage: Record<string, unknown> | undefined = input.testDataPlan
    ? {
        planId: input.testDataPlan.id,
        virtualUsers: input.testDataPlan.virtualUsers,
        bindingCount: input.testDataPlan.bindings.length,
        classifications: input.testDataPlan.bindings.map((b) => b.classification),
        datasetCount: input.testDataPlan.datasetArtifacts.length,
        collisionRiskDetected: input.testDataPlan.collisionRiskDetected,
        availabilityPassed: input.testDataPlan.availabilityPassed,
        secretsClean: input.testDataPlan.secretsClean,
      }
    : undefined;

  if (input.testDataPlan) {
    evidenceRefs.add(input.testDataPlan.id);
    for (const ds of input.testDataPlan.datasetArtifacts) {
      artifactChecksums.push({
        name: `dataset:${ds.name}`,
        filePath: ds.filePath,
        sha256: ds.sha256,
        bytes: ds.rowCount,
      });
    }
  }

  const oneUserReplaySummary: Record<string, unknown> | undefined = input.oneUserReplayReport
    ? {
        replayId: input.oneUserReplayReport.replayId,
        engine: input.oneUserReplayReport.engineVersion ?? input.oneUserReplayReport.engine,
        passed: input.oneUserReplayReport.passed,
        authorizationVerified: input.oneUserReplayReport.authorizationVerified,
        authenticationPassed: input.oneUserReplayReport.authenticationPassed,
        correlationValidationPassed: input.oneUserReplayReport.correlationValidationPassed,
        stepOrderingValid: input.oneUserReplayReport.stepOrderingValid,
        assertionsPassed: input.oneUserReplayReport.assertionsPassed,
        passedSteps: input.oneUserReplayReport.passedSteps,
        totalSteps: input.oneUserReplayReport.totalSteps,
        scriptSha256: input.oneUserReplayReport.scriptSha256,
        ...(input.oneUserReplayReport.jtlSha256
          ? { jtlSha256: input.oneUserReplayReport.jtlSha256 }
          : {}),
        ...(input.oneUserReplayReport.reportSha256
          ? { reportSha256: input.oneUserReplayReport.reportSha256 }
          : {}),
      }
    : undefined;

  if (input.oneUserReplayReport) {
    const rep = input.oneUserReplayReport;
    evidenceRefs.add(rep.replayId);
    if (rep.reportJsonPath && rep.reportSha256) {
      artifactChecksums.push({
        name: 'one-user-replay-report',
        filePath: rep.reportJsonPath,
        sha256: rep.reportSha256,
        bytes: rep.totalSteps,
      });
    }
    if (rep.jtlPath && rep.jtlSha256) {
      artifactChecksums.push({
        name: 'one-user-replay-jtl',
        filePath: rep.jtlPath,
        sha256: rep.jtlSha256,
        bytes: rep.totalSteps,
      });
    }
    measuredFacts.push({
      claim: `One-user replay validation ${rep.passed ? 'PASSED' : 'FAILED'} (${rep.passedSteps}/${rep.totalSteps} steps, auth=${rep.authenticationPassed}, correlations=${rep.correlationValidationPassed}, assertions=${rep.assertionsPassed}).`,
      metric: 'one_user_replay_passed',
      value: rep.passed,
      evidenceRefs: [rep.replayId],
    });
  }

  const provenanceBreakdown =
    input.recordingBundle ||
    input.oneUserReplayReport ||
    input.testDataPlan ||
    input.journeyValidation
      ? {
          recordedFacts: [
            ...(input.recordingBundle
              ? [
                  `Captured ${input.recordingBundle.diagnostics.totalActionsCaptured} browser action(s) and ${input.recordingBundle.diagnostics.totalRequestsCaptured} sanitized HTTP exchange(s) via ${input.recordingBundle.recording.engine} (manifest=${input.recordingBundle.manifest.manifestSha256}).`,
                ]
              : []),
            ...(input.journeys ?? []).flatMap((j) => j.provenanceSummary?.recordedFacts ?? []),
          ],
          aiInferences: [
            ...(input.journeys ?? []).flatMap((j) => j.provenanceSummary?.aiInferences ?? []),
            ...(input.correlationPlans ?? []).map(
              (p) =>
                `Correlation plan ${p.id} modeled ${p.rules.length} producer-consumer rule(s) (${p.pendingApprovalRuleIds?.length ?? 0} pending approval).`,
            ),
          ],
          deterministicValidations: [
            ...(input.journeyValidation
              ? [
                  `Journey IR validation for ${input.journeyValidation.journeyId}: valid=${input.journeyValidation.valid} (${input.journeyValidation.errors.length} error(s), ${input.journeyValidation.warnings.length} warning(s)).`,
                ]
              : []),
            ...(input.testDataPlan
              ? [
                  `Test-data plan ${input.testDataPlan.id}: secretsClean=${input.testDataPlan.secretsClean}, availabilityPassed=${input.testDataPlan.availabilityPassed}, collisionRisk=${input.testDataPlan.collisionRiskDetected}.`,
                ]
              : []),
            ...(input.scriptValidationPassed !== undefined
              ? [`Deterministic script/compiler validation passed=${input.scriptValidationPassed}.`]
              : []),
          ],
          actualExecutionEvidence: [
            ...(input.oneUserReplayReport
              ? [
                  `One-user replay ${input.oneUserReplayReport.replayId} via ${input.oneUserReplayReport.engineVersion ?? input.oneUserReplayReport.engine}: passed=${input.oneUserReplayReport.passed} (${input.oneUserReplayReport.passedSteps}/${input.oneUserReplayReport.totalSteps} steps).`,
                ]
              : []),
            ...(input.executionRun
              ? [
                  `Load run ${input.executionRun.runId} (${input.executionRun.engine}): status=${input.executionRun.status}, requests=${input.executionRun.resultSummary?.totalRequests ?? 0}, errorRate=${input.executionRun.resultSummary?.errorRatePct ?? 0}%, p95=${input.executionRun.resultSummary?.p95Ms ?? 0}ms.`,
                ]
              : []),
          ],
        }
      : undefined;

  // Redact all assembled report data recursively to guarantee zero leaked secrets
  const rawPayload = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: reportId,
    applicationId: input.applicationId,
    ...(input.orchestrationId ? { orchestrationId: input.orchestrationId } : {}),
    generatedAt,
    applicationOverview,
    ...(recordingSummary ? { recordingSummary } : {}),
    explorationCoverage,
    apiInventorySummary,
    apiVerificationSummary,
    authenticationSummary,
    journeyCoverage,
    correlationCoverage,
    ...(testDataCoverage ? { testDataCoverage } : {}),
    workloadConfiguration,
    generatedScriptDetails,
    ...(oneUserReplaySummary ? { oneUserReplaySummary } : {}),
    executionSummary,
    ...(provenanceBreakdown ? { provenanceBreakdown } : {}),
    hostEnvironment,
    artifactChecksums,
    ...(regressionSummary ? { regressionSummary } : {}),
    measuredFacts,
    statisticalInferences,
    rcaHypotheses,
    recommendations,
    limitations: Array.from(new Set(limitations)),
    evidenceReferences: Array.from(evidenceRefs),
  };

  const redacted = redactUnknownValue(rawPayload, knownSecrets).value;
  const validated = ConsolidatedPerformanceReportSchema.parse(redacted);

  const leaked = detectUnredactedSecrets(JSON.stringify(validated), knownSecrets);
  if (leaked.length > 0) {
    throw new ValidationError(
      `Refused to build consolidated performance report containing unredacted secrets (${leaked.join(', ')})`,
      { leaked },
    );
  }

  return validated;
}

/**
 * Renders a rich, human-readable Markdown report from a `ConsolidatedPerformanceReport`,
 * preserving strict separation between Measured Facts, Statistical Inferences,
 * RCA Hypotheses, Recommendations, and Limitations.
 */
export function renderConsolidatedReportMarkdown(
  report: ConsolidatedPerformanceReport,
  knownSecrets: readonly string[] = [],
): string {
  const lines: string[] = [];
  lines.push(`# APE Consolidated Performance Engineering Report`);
  lines.push('');
  lines.push(`- **Report ID:** \`${report.id}\``);
  lines.push(`- **Application ID:** \`${report.applicationId}\``);
  if (report.orchestrationId) {
    lines.push(`- **Orchestration ID:** \`${report.orchestrationId}\``);
  }
  lines.push(`- **Generated At:** ${report.generatedAt}`);
  lines.push('');

  const addKeyValueSection = (title: string, record: Record<string, unknown>): void => {
    lines.push(`## ${title}`);
    lines.push('');
    const entries = Object.entries(record);
    if (entries.length === 0) {
      lines.push('_No data recorded._');
      lines.push('');
      return;
    }
    for (const [key, val] of entries) {
      const formatted =
        typeof val === 'object' && val !== null ? `\`${JSON.stringify(val)}\`` : String(val);
      lines.push(`- **${key}:** ${formatted}`);
    }
    lines.push('');
  };

  addKeyValueSection('1. Application Overview', report.applicationOverview);
  if (report.recordingSummary) {
    addKeyValueSection(
      '1a. Intelligent Browser Recording & Capture Completeness',
      report.recordingSummary,
    );
  }
  addKeyValueSection('2. Exploration Coverage', report.explorationCoverage);
  addKeyValueSection('3. API Inventory Summary', report.apiInventorySummary);
  addKeyValueSection('4. API Verification Summary', report.apiVerificationSummary);
  addKeyValueSection('5. Authentication Intelligence Summary', report.authenticationSummary);
  addKeyValueSection('6. Business Journey Coverage', report.journeyCoverage);
  addKeyValueSection('7. Correlation Coverage', report.correlationCoverage);
  if (report.testDataCoverage) {
    addKeyValueSection('7a. Test-Data Coverage & Allocation Policies', report.testDataCoverage);
  }
  addKeyValueSection('8. Workload Configuration', report.workloadConfiguration);
  addKeyValueSection('9. Generated Script Details', report.generatedScriptDetails);
  if (report.oneUserReplaySummary) {
    addKeyValueSection('9a. One-User Replay Validation Results', report.oneUserReplaySummary);
  }
  addKeyValueSection('10. Execution & Performance Summary', report.executionSummary);
  if (report.provenanceBreakdown) {
    lines.push('## 10d. Evidence Provenance Separation');
    lines.push('');
    lines.push('### Recorded Facts');
    for (const item of report.provenanceBreakdown.recordedFacts) lines.push(`- ${item}`);
    if (report.provenanceBreakdown.recordedFacts.length === 0) lines.push('- _None._');
    lines.push('');
    lines.push('### AI-Generated Inferences');
    for (const item of report.provenanceBreakdown.aiInferences) lines.push(`- ${item}`);
    if (report.provenanceBreakdown.aiInferences.length === 0) lines.push('- _None._');
    lines.push('');
    lines.push('### Deterministic Validation Results');
    for (const item of report.provenanceBreakdown.deterministicValidations) lines.push(`- ${item}`);
    if (report.provenanceBreakdown.deterministicValidations.length === 0) lines.push('- _None._');
    lines.push('');
    lines.push('### Actual Execution Evidence');
    for (const item of report.provenanceBreakdown.actualExecutionEvidence) lines.push(`- ${item}`);
    if (report.provenanceBreakdown.actualExecutionEvidence.length === 0) lines.push('- _None._');
    lines.push('');
  }
  if (report.hostEnvironment) {
    addKeyValueSection('10a. Host Environment Provenance', report.hostEnvironment);
  }
  if (report.regressionSummary) {
    addKeyValueSection('10b. Baseline Regression Comparison', report.regressionSummary);
  }
  if (report.artifactChecksums && report.artifactChecksums.length > 0) {
    lines.push('## 10c. Artifact Integrity Checksums (SHA-256)');
    lines.push('');
    for (const art of report.artifactChecksums) {
      lines.push(`- **${art.name}** (\`${art.filePath}\`, ${art.bytes} bytes): \`${art.sha256}\``);
    }
    lines.push('');
  }

  lines.push('## 11. Measured Facts (Observed Evidence Only)');
  lines.push('');
  if (report.measuredFacts.length === 0) {
    lines.push('_No measured facts recorded._');
  } else {
    for (const fact of report.measuredFacts) {
      const refs =
        fact.evidenceRefs.length > 0 ? ` _(evidence: ${fact.evidenceRefs.join(', ')})_` : '';
      lines.push(`- ${fact.claim}${refs}`);
    }
  }
  lines.push('');

  lines.push('## 12. Statistical Inferences');
  lines.push('');
  if (report.statisticalInferences.length === 0) {
    lines.push('_No statistical inferences recorded._');
  } else {
    for (const inf of report.statisticalInferences) {
      lines.push(
        `- ${inf.claim} _(basis: ${inf.basis}, confidence: ${Math.round(inf.confidence * 100)}%)_`,
      );
    }
  }
  lines.push('');

  lines.push('## 13. Root Cause Analysis (RCA) Hypotheses');
  lines.push('');
  lines.push(
    '> **Epistemic Guard:** Hypotheses below are inferred from observed telemetry and are **not** confirmed root causes until verified through controlled profiling or instrumentation.',
  );
  lines.push('');
  if (report.rcaHypotheses.length === 0) {
    lines.push('_No RCA hypotheses recorded._');
  } else {
    for (const hyp of report.rcaHypotheses) {
      lines.push(
        `- **Hypothesis (${Math.round(hyp.confidence * 100)}% confidence):** ${hyp.hypothesis}`,
      );
      if (hyp.falsificationCriteria) {
        lines.push(`  - _Verification / Falsification Criteria:_ ${hyp.falsificationCriteria}`);
      }
    }
  }
  lines.push('');

  lines.push('## 14. Prioritized Recommendations');
  lines.push('');
  if (report.recommendations.length === 0) {
    lines.push('_No recommendations generated._');
  } else {
    for (const rec of report.recommendations) {
      lines.push(`- **[${rec.priority.toUpperCase()}] ${rec.title}:** ${rec.action}`);
      lines.push(`  - _Rationale:_ ${rec.rationale}`);
    }
  }
  lines.push('');

  lines.push('## 15. Limitations & Coverage Gaps');
  lines.push('');
  if (report.limitations.length === 0) {
    lines.push('_No limitations recorded._');
  } else {
    for (const lim of report.limitations) {
      lines.push(`- ${lim}`);
    }
  }
  lines.push('');

  lines.push('## 16. Evidence References');
  lines.push('');
  if (report.evidenceReferences.length === 0) {
    lines.push('_None._');
  } else {
    lines.push(report.evidenceReferences.map((e) => `\`${e}\``).join(', '));
  }
  lines.push('');

  const rendered = redactSensitiveText(lines.join('\n'), knownSecrets).value;
  const leaked = detectUnredactedSecrets(rendered, knownSecrets);
  if (leaked.length > 0) {
    throw new ValidationError(
      `Refused to render Markdown report containing unredacted secrets (${leaked.join(', ')})`,
      { leaked },
    );
  }
  return rendered;
}

/**
 * Persists both machine-readable JSON (`artifacts/<appId>/reports/consolidated-report.json`)
 * and human-readable Markdown (`artifacts/<appId>/reports/consolidated-report.md`) after
 * verifying zero unredacted secrets.
 */
export async function saveConsolidatedReport(params: {
  workspaceRoot: string;
  report: ConsolidatedPerformanceReport;
  knownSecrets?: readonly string[];
}): Promise<SaveConsolidatedReportResult> {
  const knownSecrets = params.knownSecrets ?? [];
  const validated = ConsolidatedPerformanceReportSchema.parse(params.report);
  const serializedJson = JSON.stringify(validated);
  const jsonLeaked = detectUnredactedSecrets(serializedJson, knownSecrets);
  if (jsonLeaked.length > 0) {
    throw new ValidationError(
      `Refused to persist consolidated JSON report containing unredacted secrets (${jsonLeaked.join(', ')})`,
      { leaked: jsonLeaked },
    );
  }

  const markdown = renderConsolidatedReportMarkdown(validated, knownSecrets);
  const mdLeaked = detectUnredactedSecrets(markdown, knownSecrets);
  if (mdLeaked.length > 0) {
    throw new ValidationError(
      `Refused to persist consolidated Markdown report containing unredacted secrets (${mdLeaked.join(', ')})`,
      { leaked: mdLeaked },
    );
  }

  const root = resolve(params.workspaceRoot);
  const reportsDir = ensureSafeSubpath(root, 'artifacts', validated.applicationId, 'reports');
  await mkdir(reportsDir, { recursive: true });

  const jsonFilePath = ensureSafeSubpath(reportsDir, 'consolidated-report.json');
  const markdownFilePath = ensureSafeSubpath(reportsDir, 'consolidated-report.md');

  await atomicWriteJson(jsonFilePath, validated);
  await atomicWriteFile(markdownFilePath, markdown);

  return { jsonFilePath, markdownFilePath };
}

/**
 * Class wrapper for building, rendering, and saving consolidated performance reports.
 */
export class ConsolidatedReportBuilder {
  private readonly workspaceRoot?: string;

  public constructor(workspaceRoot?: string) {
    if (workspaceRoot) {
      this.workspaceRoot = resolve(workspaceRoot);
    }
  }

  public build(input: ConsolidatedReportInput): ConsolidatedPerformanceReport {
    return buildConsolidatedPerformanceReport(input);
  }

  public renderMarkdown(
    report: ConsolidatedPerformanceReport,
    knownSecrets: readonly string[] = [],
  ): string {
    return renderConsolidatedReportMarkdown(report, knownSecrets);
  }

  public async buildAndSave(
    input: ConsolidatedReportInput,
    workspaceRootOverride?: string,
  ): Promise<{
    report: ConsolidatedPerformanceReport;
    markdown: string;
    paths: SaveConsolidatedReportResult;
  }> {
    const targetRoot = workspaceRootOverride ?? this.workspaceRoot;
    if (!targetRoot) {
      throw new ValidationError('ConsolidatedReportBuilder.buildAndSave requires a workspaceRoot.');
    }
    const report = this.build(input);
    const markdown = this.renderMarkdown(report, input.knownSecrets ?? []);
    const paths = await saveConsolidatedReport({
      workspaceRoot: targetRoot,
      report,
      ...(input.knownSecrets ? { knownSecrets: input.knownSecrets } : {}),
    });
    return { report, markdown, paths };
  }
}
