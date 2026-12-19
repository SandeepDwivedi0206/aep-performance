import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ConsolidatedReportBuilder,
  IntelligentBrowserRecorder,
  RecordingArtifactStore,
  assertLoadExecutionGateSatisfied,
  buildJourneyIRFromRecording,
  buildP13CorrelationPlan,
  buildP13TestDataPlan,
  compileP13JMeterJmx,
  compileP13K6Script,
  executeOneUserJMeterReplay,
  parseJMeterJtl,
  runJMeterProcess,
  validateP13JourneyIR,
  type ApplicationRegistry,
  type IntelligentRecordingRequest,
  type P13CompileResult,
  type P13WorkloadSchedule,
  type RecordingBundle,
  type WorkflowActionInstruction,
} from '@ape/integrations';
import type { LocalMemoryManager } from '@ape/memory';
import type { MasterSupervisor, PlanTaskBlueprint } from '@ape/orchestrator';
import type { PolicyEngine } from '@ape/policy';
import {
  ApeError,
  CorrelationPlanSchema,
  ExecutionRunRecordSchema,
  ValidationError,
  JourneyIRSchema,
  OneUserReplayReportSchema,
  TestDataPlanSchema,
  atomicWriteJson,
  type ConsolidatedPerformanceReport,
  type CorrelationPlan,
  type ExecutionRunRecord,
  type JourneyIR,
  type JourneyValidationReport,
  type OneUserReplayReport,
  type RecordingEngine,
  type TestDataCleanupPolicy,
  type TestDataPlan,
} from '@ape/shared';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface P13RecordPlayServiceDeps {
  readonly workspaceRoot: string;
  readonly policyEngine: PolicyEngine;
  readonly memoryManager: LocalMemoryManager;
  readonly supervisor: MasterSupervisor;
  readonly applicationRegistry: ApplicationRegistry;
}

export interface P13PipelineRequest {
  readonly objective: string;
  readonly applicationId: string;
  readonly workflowName: string;
  readonly startUrl: string;
  readonly environment?: string;
  readonly allowedDomains?: string[];
  readonly preferredEngine?: RecordingEngine;
  readonly actions?: WorkflowActionInstruction[];
  readonly allowStateChanges?: boolean;
  readonly recordingApprovedBy?: string;
  readonly knownSecrets?: string[];
  readonly approvedCorrelationRuleIds?: string[];
  readonly correlationApprovedBy?: string;
  readonly workload?: Partial<P13WorkloadSchedule>;
  readonly businessRows?: Array<Record<string, string | number>>;
  readonly cleanupPolicy?: TestDataCleanupPolicy;
  readonly runtimeProperties?: Record<string, string>;
  readonly compileK6Parity?: boolean;
  readonly executeLoadAfterReplay?: boolean;
  readonly loadApprovedBy?: string;
  readonly jmeterCommand?: string;
  readonly egoBinaryCommand?: string;
}

export interface P13PipelineResult {
  readonly status: 'completed' | 'paused_for_approval' | 'blocked';
  readonly orchestrationId: string;
  readonly planSummary: string[];
  readonly recordingBundle: RecordingBundle;
  readonly journey: JourneyIR;
  readonly journeyValidation: JourneyValidationReport;
  readonly correlationPlan: CorrelationPlan;
  readonly testDataPlan: TestDataPlan;
  readonly jmeterCompile?: P13CompileResult;
  readonly k6Compile?: P13CompileResult;
  readonly replayReport?: OneUserReplayReport;
  readonly loadRun?: ExecutionRunRecord;
  readonly consolidatedReport?: {
    readonly report: ConsolidatedPerformanceReport;
    readonly markdown: string;
    readonly jsonFilePath: string;
    readonly markdownFilePath: string;
  };
  readonly blockedReason?: string;
}

/**
 * Canonical P13 Intelligent Record & Play Runtime Service.
 * Single source of truth invoked by CLI commands, Cursor commands, and `@ape/mcp`.
 * Routes specialist execution dynamically through `MasterSupervisor` + `AgentRegistry`.
 */
export class P13RecordPlayService {
  private readonly deps: P13RecordPlayServiceDeps;
  private readonly recorder: IntelligentBrowserRecorder;
  private readonly recordingStore: RecordingArtifactStore;

  public constructor(deps: P13RecordPlayServiceDeps) {
    this.deps = deps;
    this.recorder = new IntelligentBrowserRecorder(deps.policyEngine);
    this.recordingStore = new RecordingArtifactStore(deps.workspaceRoot);
  }

  public async recordWorkflow(
    req: Omit<IntelligentRecordingRequest, 'rootDir' | 'applicationRegistry'>,
  ): Promise<RecordingBundle> {
    return this.recorder.record({
      ...req,
      rootDir: this.deps.workspaceRoot,
      applicationRegistry: this.deps.applicationRegistry,
    });
  }

  public async loadRecording(applicationId: string, recordingId: string): Promise<RecordingBundle> {
    return this.recordingStore.load(applicationId, recordingId);
  }

  public async listRecordings(applicationId: string) {
    return this.recordingStore.list(applicationId);
  }

  public async reconstructAndValidateJourney(params: {
    applicationId: string;
    recordingId: string;
    journeyName?: string;
    bundle?: RecordingBundle;
  }): Promise<{ journey: JourneyIR; validation: JourneyValidationReport; filePath: string }> {
    const bundle =
      params.bundle ?? (await this.recordingStore.load(params.applicationId, params.recordingId));
    const journey = buildJourneyIRFromRecording(bundle, {
      ...(params.journeyName ? { journeyName: params.journeyName } : {}),
    });
    const validation = validateP13JourneyIR(journey);

    const outDir = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'journeys',
      params.applicationId,
    );
    await mkdir(outDir, { recursive: true });
    const filePath = path.join(outDir, `${journey.id}.json`);
    await atomicWriteJson(filePath, journey);
    await atomicWriteJson(path.join(outDir, `${journey.id}.validation.json`), validation);

    return { journey, validation, filePath };
  }

  public async loadJourney(applicationId: string, journeyId: string): Promise<JourneyIR> {
    const filePath = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'journeys',
      applicationId,
      `${journeyId}.json`,
    );
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
    return JourneyIRSchema.parse(raw);
  }

  public async correlateJourney(params: {
    journey: JourneyIR;
    approvedRuleIds?: string[];
    approvedBy?: string;
  }): Promise<{ correlationPlan: CorrelationPlan; filePath: string }> {
    const correlationPlan = buildP13CorrelationPlan(params.journey, {
      ...(params.approvedRuleIds ? { approvedRuleIds: params.approvedRuleIds } : {}),
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
    });
    const outDir = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'correlations',
      params.journey.applicationId,
    );
    await mkdir(outDir, { recursive: true });
    const filePath = path.join(outDir, `${params.journey.id}.json`);
    await atomicWriteJson(filePath, correlationPlan);
    return { correlationPlan, filePath };
  }

  public async loadCorrelationPlan(
    applicationId: string,
    journeyId: string,
  ): Promise<CorrelationPlan> {
    const filePath = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'correlations',
      applicationId,
      `${journeyId}.json`,
    );
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
    return CorrelationPlanSchema.parse(raw);
  }

  public async prepareTestData(params: {
    journey: JourneyIR;
    correlationPlan: CorrelationPlan;
    virtualUsers: number;
    businessRows?: Array<Record<string, string | number>>;
    cleanupPolicy?: TestDataCleanupPolicy;
  }): Promise<TestDataPlan> {
    return buildP13TestDataPlan({
      rootDir: this.deps.workspaceRoot,
      journey: params.journey,
      correlationPlan: params.correlationPlan,
      virtualUsers: params.virtualUsers,
      ...(params.businessRows ? { businessRows: params.businessRows } : {}),
      ...(params.cleanupPolicy ? { cleanupPolicy: params.cleanupPolicy } : {}),
    });
  }

  public async loadTestDataPlan(applicationId: string, journeyId: string): Promise<TestDataPlan> {
    const filePath = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'test-data',
      applicationId,
      journeyId,
      'test-data-plan.json',
    );
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
    return TestDataPlanSchema.parse(raw);
  }

  public async compileJourney(params: {
    journey: JourneyIR;
    correlationPlan: CorrelationPlan;
    testDataPlan?: TestDataPlan;
    engine: 'jmeter' | 'k6';
    workload: P13WorkloadSchedule;
  }): Promise<P13CompileResult> {
    const outputDir = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'scripts',
      params.journey.applicationId,
      params.journey.id,
    );
    if (params.engine === 'k6') {
      return compileP13K6Script({
        journey: params.journey,
        correlationPlan: params.correlationPlan,
        ...(params.testDataPlan ? { testDataPlan: params.testDataPlan } : {}),
        workload: params.workload,
        outputDir,
      });
    }
    return compileP13JMeterJmx({
      journey: params.journey,
      correlationPlan: params.correlationPlan,
      ...(params.testDataPlan ? { testDataPlan: params.testDataPlan } : {}),
      workload: params.workload,
      outputDir,
    });
  }

  public async replayOneUser(params: {
    journey: JourneyIR;
    scriptPath: string;
    allowedDomains?: string[];
    runtimeProperties?: Record<string, string>;
    jmeterCommand?: string;
    approvedBy?: string;
  }): Promise<OneUserReplayReport> {
    return executeOneUserJMeterReplay({
      rootDir: this.deps.workspaceRoot,
      journey: params.journey,
      scriptPath: params.scriptPath,
      policyEngine: this.deps.policyEngine,
      applicationRegistry: this.deps.applicationRegistry,
      ...(params.allowedDomains ? { allowedDomains: params.allowedDomains } : {}),
      ...(params.runtimeProperties ? { runtimeProperties: params.runtimeProperties } : {}),
      ...(params.jmeterCommand ? { jmeterCommand: params.jmeterCommand } : {}),
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
    });
  }

  public async loadReplayReport(reportJsonPath: string): Promise<OneUserReplayReport> {
    const raw = JSON.parse(await readFile(reportJsonPath, 'utf8')) as unknown;
    return OneUserReplayReportSchema.parse(raw);
  }

  /**
   * Executes an approved local Apache JMeter load workload ONLY after passing
   * the hard one-user replay validation gate AND explicit operator approval.
   */
  public async executeApprovedLoad(params: {
    journey: JourneyIR;
    scriptPath: string;
    replayReport?: OneUserReplayReport;
    workload: P13WorkloadSchedule;
    explicitLoadApproval: boolean;
    approvedBy?: string;
    runtimeProperties?: Record<string, string>;
    jmeterCommand?: string;
  }): Promise<ExecutionRunRecord> {
    const scriptContent = await readFile(params.scriptPath, 'utf8');
    const scriptSha256 = sha256(scriptContent);

    assertLoadExecutionGateSatisfied({
      ...(params.replayReport ? { replayReport: params.replayReport } : {}),
      scriptSha256,
      explicitLoadApproval: params.explicitLoadApproval,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
    });

    const app = await this.deps.applicationRegistry.getApplication(params.journey.applicationId);
    if (app?.environment === 'production') {
      throw new ApeError({
        code: 'POLICY_VIOLATION',
        message: `Load execution against production application "${params.journey.applicationId}" is prohibited.`,
      });
    }

    const runId = `run-p13-${params.journey.applicationId}-${Date.now()}`;
    const runArtifactsDir = path.join(
      this.deps.workspaceRoot,
      'artifacts',
      'executions',
      params.journey.applicationId,
      runId,
    );
    await mkdir(runArtifactsDir, { recursive: true });

    const jmeterCmd =
      params.jmeterCommand ?? (process.platform === 'win32' ? 'jmeter.bat' : 'jmeter');
    const jtlPath = path.join(runArtifactsDir, 'jmeter-results.jtl');
    const jmeterLogPath = path.join(runArtifactsDir, 'jmeter.log');

    let engineVersion = 'Apache JMeter';
    try {
      const ver = await runJMeterProcess(
        jmeterCmd,
        ['--version', '-j', path.join(runArtifactsDir, 'jmeter-version.log')],
        15_000,
      );
      if (ver.exitCode !== 0) {
        throw new Error(ver.stderr || `exit code ${ver.exitCode}`);
      }
      const m = `${ver.stdout}\n${ver.stderr}`.match(/(\d+\.\d+\.\d+)/);
      if (m?.[1]) engineVersion = `Apache JMeter ${m[1]}`;
    } catch (err) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message: `Apache JMeter binary "${jmeterCmd}" is unavailable on this host.`,
        cause: err,
      });
    }

    const args: string[] = [
      '-n',
      '-t',
      params.scriptPath,
      '-l',
      jtlPath,
      '-j',
      jmeterLogPath,
      `-Jape.vu=${params.workload.virtualUsers}`,
      `-Jape.loops=${params.workload.loops}`,
      `-Jape.rampUpSeconds=${params.workload.rampUpSeconds}`,
      `-Jape.thinkTimeMs=${params.workload.thinkTimeMs ?? 20}`,
      `-Jape.thinkTimeJitterMs=10`,
    ];
    for (const [k, v] of Object.entries(params.runtimeProperties ?? {})) {
      args.push(`-J${k}=${v}`);
    }

    const startedAt = new Date().toISOString();
    const loadRes = await runJMeterProcess(jmeterCmd, args, 120_000);
    if (loadRes.exitCode !== 0) {
      throw new ApeError({
        code: 'ENGINE_EXECUTION_FAILED',
        message: `JMeter load execution exited with code ${loadRes.exitCode}: ${loadRes.stderr.slice(0, 300)}`,
      });
    }
    const completedAt = new Date().toISOString();

    const scriptRaw = await readFile(params.scriptPath, 'utf8');
    const jtlRaw = await readFile(jtlPath, 'utf8');
    const jtlSha256 = sha256(jtlRaw);
    const txNames = new Set(params.journey.transactions.map((t) => t.name));
    const stepIds = new Set(params.journey.steps.map((s) => s.id));
    const jtlLines = jtlRaw.split(/\r?\n/);
    const jtlHeader = jtlLines[0] ?? '';
    const headerCols = jtlHeader.split(',');
    const labelIdx = headerCols.indexOf('label');
    const filteredJtl =
      labelIdx >= 0
        ? [
            jtlHeader,
            ...jtlLines.slice(1).filter((line) => {
              if (!line.trim()) return false;
              const cols = line.split(',');
              const lbl = (cols[labelIdx] ?? '').replace(/^"|"$/g, '');
              return stepIds.has(lbl) || !txNames.has(lbl);
            }),
          ].join('\n')
        : jtlRaw;
    const summary = parseJMeterJtl(filteredJtl, {
      maxErrorRatePct: 5,
      p95Ms: 3000,
      p99Ms: 5000,
      minThroughputRps: 0.1,
    });

    const durationMs = Math.max(1, Date.parse(completedAt) - Date.parse(startedAt));
    const record = ExecutionRunRecordSchema.parse({
      schemaVersion: '1.0.0',
      runId,
      applicationId: params.journey.applicationId,
      environment: params.journey.environment,
      engine: 'jmeter',
      engineVersion,
      executionMode: 'local_jmeter',
      isDeterministicTestAdapter: false,
      scriptPath: params.scriptPath,
      scriptSha256,
      workloadId: `wl-${params.journey.id}`,
      status: summary.failedRequests === 0 && summary.totalRequests > 0 ? 'completed' : 'failed',
      approvedBy: params.approvedBy ?? 'unknown',
      timeoutMs: 120_000,
      startedAt,
      completedAt,
      durationMs,
      rawResultFile: jtlPath,
      resultSummary: summary,
      artifactManifest: [
        {
          name: 'jmeter-results.jtl',
          filePath: jtlPath,
          sha256: jtlSha256,
          bytes: Buffer.byteLength(jtlRaw, 'utf8'),
        },
        {
          name: path.basename(params.scriptPath),
          filePath: params.scriptPath,
          sha256: scriptSha256,
          bytes: Buffer.byteLength(scriptRaw, 'utf8'),
        },
      ],
      evidence: [
        {
          id: `ev-load-${runId}`,
          type: 'artifact_file',
          source: 'p13-approved-jmeter-execution',
          summary: `Executed approved JMeter workload (${params.workload.virtualUsers} VUs x ${params.workload.loops} loops): ${summary.totalRequests} requests, ${summary.errorRatePct}% error rate, p95=${summary.p95Ms}ms`,
          capturedAt: completedAt,
        },
      ],
      createdAt: startedAt,
      updatedAt: completedAt,
    });

    await atomicWriteJson(path.join(runArtifactsDir, 'run-record.json'), record);
    return record;
  }

  public async buildConsolidatedP13Report(params: {
    applicationId: string;
    orchestrationId?: string;
    recordingBundle?: RecordingBundle;
    journey?: JourneyIR;
    journeyValidation?: JourneyValidationReport;
    correlationPlan?: CorrelationPlan;
    testDataPlan?: TestDataPlan;
    replayReport?: OneUserReplayReport;
    loadRun?: ExecutionRunRecord;
    knownSecrets?: string[];
  }) {
    const app = await this.deps.applicationRegistry.getApplication(params.applicationId);
    const builder = new ConsolidatedReportBuilder(this.deps.workspaceRoot);
    return builder.buildAndSave({
      applicationId: params.applicationId,
      ...(params.orchestrationId ? { orchestrationId: params.orchestrationId } : {}),
      ...(app ? { application: app } : {}),
      ...(params.recordingBundle ? { recordingBundle: params.recordingBundle } : {}),
      ...(params.journey ? { journeys: [params.journey] } : {}),
      ...(params.journeyValidation ? { journeyValidation: params.journeyValidation } : {}),
      ...(params.correlationPlan ? { correlationPlans: [params.correlationPlan] } : {}),
      ...(params.testDataPlan ? { testDataPlan: params.testDataPlan } : {}),
      ...(params.replayReport ? { oneUserReplayReport: params.replayReport } : {}),
      ...(params.loadRun ? { executionRun: params.loadRun } : {}),
      scriptValidationPassed: params.journeyValidation?.valid ?? true,
      ...(params.knownSecrets ? { knownSecrets: params.knownSecrets } : {}),
    });
  }

  /**
   * Executes the end-to-end Intelligent Record & Play objective pipeline dynamically
   * through `MasterSupervisor` + specialist agents, pausing for explicit approval at the load-test boundary.
   */
  public async runObjectivePipeline(req: P13PipelineRequest): Promise<P13PipelineResult> {
    const workload: P13WorkloadSchedule = {
      virtualUsers: req.workload?.virtualUsers ?? 3,
      rampUpSeconds: req.workload?.rampUpSeconds ?? 1,
      loops: req.workload?.loops ?? 1,
      thinkTimeMs: req.workload?.thinkTimeMs ?? 20,
    };

    const planSummary = [
      `1. Record browser & network workflow "${req.workflowName}" on ${req.applicationId} (${req.preferredEngine ?? 'ego-lite'})`,
      `2. Reconstruct Canonical Journey IR (v2.0.0) & classify APIs / authentication`,
      `3. Discover dynamic correlations (8-field producer-consumer model + approval gating)`,
      `4. Build collision-safe Test-Data Plan (CSV datasets + vault refs, zero plaintext secrets)`,
      `5. Deterministically validate Journey IR & block incomplete journeys`,
      `6. Compile deterministic JMeter JMX${req.compileK6Parity ? ' + k6 parity JS' : ''}`,
      `7. Execute real Apache JMeter 5.6.3 one-user replay validation`,
      `8. Pause for explicit operator approval before load execution`,
    ];

    // Step 1: Intelligent Browser Recording
    const recordingBundle = await this.recordWorkflow({
      applicationId: req.applicationId,
      workflowName: req.workflowName,
      startUrl: req.startUrl,
      ...(req.environment ? { environment: req.environment } : {}),
      ...(req.allowedDomains ? { allowedDomains: req.allowedDomains } : {}),
      ...(req.preferredEngine ? { preferredEngine: req.preferredEngine } : {}),
      ...(req.actions ? { actions: req.actions } : {}),
      capturePolicy: {
        allowStateChanges: req.allowStateChanges ?? false,
      },
      ...(req.recordingApprovedBy ? { approvedBy: req.recordingApprovedBy } : {}),
      ...(req.knownSecrets ? { knownSecrets: req.knownSecrets } : {}),
      ...(req.egoBinaryCommand ? { egoBinaryCommand: req.egoBinaryCommand } : {}),
    });

    // Step 2: Reconstruct & Deterministically Validate Canonical Journey IR
    const { journey, validation: journeyValidation } = await this.reconstructAndValidateJourney({
      applicationId: req.applicationId,
      recordingId: recordingBundle.recording.recordingId,
      journeyName: req.workflowName,
      bundle: recordingBundle,
    });

    // Step 3: Correlation Intelligence
    const { correlationPlan } = await this.correlateJourney({
      journey,
      ...(req.approvedCorrelationRuleIds
        ? { approvedRuleIds: req.approvedCorrelationRuleIds }
        : {}),
      ...(req.correlationApprovedBy ? { approvedBy: req.correlationApprovedBy } : {}),
    });

    // Step 4: Test-Data Intelligence
    const testDataPlan = await this.prepareTestData({
      journey,
      correlationPlan,
      virtualUsers: workload.virtualUsers,
      ...(req.businessRows ? { businessRows: req.businessRows } : {}),
      ...(req.cleanupPolicy ? { cleanupPolicy: req.cleanupPolicy } : {}),
    });

    // Record dynamic specialist agent chain through MasterSupervisor
    const blueprints: PlanTaskBlueprint[] = [
      {
        key: 'record',
        title: `Catalog Recording ${recordingBundle.recording.recordingId}`,
        description: 'Persist sanitized recording metadata and completeness diagnostics',
        requiredCapability: 'intelligent-recording',
        input: { applicationId: req.applicationId, recording: recordingBundle.recording },
      },
      {
        key: 'journey',
        title: `Catalog Canonical Journey IR ${journey.id}`,
        description: 'Persist Canonical Journey IR v2.0.0 with full source traceability',
        requiredCapability: 'journey-intelligence',
        dependsOnKeys: ['record'],
        input: { applicationId: req.applicationId, journeys: [journey] },
      },
      {
        key: 'correlate',
        title: `Catalog Correlation Plan ${correlationPlan.id}`,
        description: 'Persist 8-field correlation rules and approval status',
        requiredCapability: 'correlation-analysis',
        dependsOnKeys: ['journey'],
        input: { applicationId: req.applicationId, correlationPlan },
      },
      {
        key: 'testdata',
        title: `Validate Test-Data Plan ${testDataPlan.id}`,
        description: 'Verify dataset uniqueness, collision prevention, and zero secrets',
        requiredCapability: 'test-data-intelligence',
        dependsOnKeys: ['correlate'],
        input: { applicationId: req.applicationId, testDataPlan },
      },
      {
        key: 'validate',
        title: `Deterministically Validate Journey ${journey.id}`,
        description: 'Enforce Journey IR completeness and missing-dependency checks',
        requiredCapability: 'journey-validation',
        dependsOnKeys: ['testdata'],
        input: { applicationId: req.applicationId, validationReport: journeyValidation },
      },
    ];

    const orchReport = await this.deps.supervisor.runObjective({
      objective: req.objective,
      applicationId: req.applicationId,
      taskBlueprints: blueprints,
    });

    // If Journey IR validation or correlation approval gate fails, block compilation cleanly!
    if (!journeyValidation.valid || correlationPlan.blockedByUnapprovedCorrelations) {
      const reasons = [
        ...journeyValidation.errors.map((e) => `[${e.code}] ${e.message}`),
        ...correlationPlan.validationErrors,
      ];
      return {
        status: 'blocked',
        orchestrationId: orchReport.orchestration.id,
        planSummary,
        recordingBundle,
        journey,
        journeyValidation,
        correlationPlan,
        testDataPlan,
        blockedReason: reasons.join('; '),
      };
    }

    // Step 6: Deterministic JMeter (& optional k6 parity) Compilation
    const jmeterCompile = await this.compileJourney({
      journey,
      correlationPlan,
      testDataPlan,
      engine: 'jmeter',
      workload,
    });

    const k6Compile = req.compileK6Parity
      ? await this.compileJourney({
          journey,
          correlationPlan,
          testDataPlan,
          engine: 'k6',
          workload,
        })
      : undefined;

    const jmxScriptPath = jmeterCompile.scriptPath;
    if (!jmxScriptPath) {
      throw new ValidationError('JMeter compilation did not produce a scriptPath on disk.');
    }

    // Step 7: One-User Replay Validation (real Apache JMeter 5.6.3)
    const replayReport = await this.replayOneUser({
      journey,
      scriptPath: jmxScriptPath,
      ...(req.allowedDomains ? { allowedDomains: req.allowedDomains } : {}),
      ...(req.runtimeProperties ? { runtimeProperties: req.runtimeProperties } : {}),
      ...(req.jmeterCommand ? { jmeterCommand: req.jmeterCommand } : {}),
      ...(req.recordingApprovedBy ? { approvedBy: req.recordingApprovedBy } : {}),
    });

    if (!replayReport.passed) {
      const consolidated = await this.buildConsolidatedP13Report({
        applicationId: req.applicationId,
        orchestrationId: orchReport.orchestration.id,
        recordingBundle,
        journey,
        journeyValidation,
        correlationPlan,
        testDataPlan,
        replayReport,
        ...(req.knownSecrets ? { knownSecrets: req.knownSecrets } : {}),
      });
      return {
        status: 'blocked',
        orchestrationId: orchReport.orchestration.id,
        planSummary,
        recordingBundle,
        journey,
        journeyValidation,
        correlationPlan,
        testDataPlan,
        jmeterCompile,
        ...(k6Compile ? { k6Compile } : {}),
        replayReport,
        consolidatedReport: {
          report: consolidated.report,
          markdown: consolidated.markdown,
          jsonFilePath: consolidated.paths.jsonFilePath,
          markdownFilePath: consolidated.paths.markdownFilePath,
        },
        blockedReason: `One-user replay validation failed (${replayReport.failedSteps} failed step(s)); load execution blocked.`,
      };
    }

    // Step 8: Hard Load Approval Boundary
    if (!req.executeLoadAfterReplay || !req.loadApprovedBy) {
      const consolidated = await this.buildConsolidatedP13Report({
        applicationId: req.applicationId,
        orchestrationId: orchReport.orchestration.id,
        recordingBundle,
        journey,
        journeyValidation,
        correlationPlan,
        testDataPlan,
        replayReport,
        ...(req.knownSecrets ? { knownSecrets: req.knownSecrets } : {}),
      });
      return {
        status: 'paused_for_approval',
        orchestrationId: orchReport.orchestration.id,
        planSummary,
        recordingBundle,
        journey,
        journeyValidation,
        correlationPlan,
        testDataPlan,
        jmeterCompile,
        ...(k6Compile ? { k6Compile } : {}),
        replayReport,
        consolidatedReport: {
          report: consolidated.report,
          markdown: consolidated.markdown,
          jsonFilePath: consolidated.paths.jsonFilePath,
          markdownFilePath: consolidated.paths.markdownFilePath,
        },
      };
    }

    // Approved Load Execution + Consolidated Report
    const loadRun = await this.executeApprovedLoad({
      journey,
      scriptPath: jmxScriptPath,
      replayReport,
      workload,
      explicitLoadApproval: true,
      approvedBy: req.loadApprovedBy,
      ...(req.runtimeProperties ? { runtimeProperties: req.runtimeProperties } : {}),
      ...(req.jmeterCommand ? { jmeterCommand: req.jmeterCommand } : {}),
    });

    const consolidated = await this.buildConsolidatedP13Report({
      applicationId: req.applicationId,
      orchestrationId: orchReport.orchestration.id,
      recordingBundle,
      journey,
      journeyValidation,
      correlationPlan,
      testDataPlan,
      replayReport,
      loadRun,
      ...(req.knownSecrets ? { knownSecrets: req.knownSecrets } : {}),
    });

    return {
      status: 'completed',
      orchestrationId: orchReport.orchestration.id,
      planSummary,
      recordingBundle,
      journey,
      journeyValidation,
      correlationPlan,
      testDataPlan,
      jmeterCompile,
      ...(k6Compile ? { k6Compile } : {}),
      replayReport,
      loadRun,
      consolidatedReport: {
        report: consolidated.report,
        markdown: consolidated.markdown,
        jsonFilePath: consolidated.paths.jsonFilePath,
        markdownFilePath: consolidated.paths.markdownFilePath,
      },
    };
  }
}
