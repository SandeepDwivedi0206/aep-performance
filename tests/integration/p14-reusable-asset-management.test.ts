import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplicationRegistry } from '@ape/integrations';
import { ApeMcpServer } from '@ape/mcp';
import { DEFAULT_SECURITY_POLICY, PolicyEngine } from '@ape/policy';
import { createApeRuntime } from '@ape/runtime';
import { ensureApeWorkspace, type AssetRunRecord } from '@ape/shared';
import { runCli } from '../../apps/cli/src/cli-runner.js';
import {
  startSyntheticTargetApp,
  type SyntheticTargetAppHandle,
} from '../helpers/synthetic-target-app.js';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function makePortableExternalJmx(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol.replace(':', '');
  const host = parsed.hostname;
  const port = parsed.port || (protocol === 'https' ? '443' : '80');
  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="External Imported Catalog Plan" enabled="true">
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments"/>
    </TestPlan>
    <hashTree>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Catalog Users" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <stringProp name="LoopController.loops">\${__P(ape.loops,1)}</stringProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">\${__P(ape.vu,1)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">\${__P(ape.rampUpSeconds,1)}</stringProp>
        <boolProp name="ThreadGroup.scheduler">false</boolProp>
        <stringProp name="ThreadGroup.duration">\${__P(ape.durationSeconds,5)}</stringProp>
      </ThreadGroup>
      <hashTree>
        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="GET External Catalog" enabled="true">
          <stringProp name="HTTPSampler.domain">\${__P(ape.base.host,${host})}</stringProp>
          <stringProp name="HTTPSampler.port">\${__P(ape.base.port,${port})}</stringProp>
          <stringProp name="HTTPSampler.protocol">\${__P(ape.base.protocol,${protocol})}</stringProp>
          <stringProp name="HTTPSampler.path">/api/catalog</stringProp>
          <stringProp name="HTTPSampler.method">GET</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
        </HTTPSamplerProxy>
        <hashTree/>
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
}

function makeCliCapture(cwd: string) {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      cwd,
      writeOut: (t: string) => {
        stdout += t;
      },
      writeErr: (t: string) => {
        stderr += t;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe('P14 End-to-End Reusable Performance Test Asset Management (Scenarios A–L)', () => {
  let tmpDir: string;
  let targetApp: SyntheticTargetAppHandle;
  const appId = 'p14-shop';
  const assetId = 'p14-catalog-browse';
  let savedJmxSha256 = '';
  let savedK6Sha256 = '';
  const createdRunIds: string[] = [];

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ape-p14-e2e-'));
    await ensureApeWorkspace(tmpDir);
    targetApp = await startSyntheticTargetApp();

    // Write permissive local policy so CLI / MCP / runtime all allow 127.0.0.1
    const policyPath = path.join(tmpDir, 'config', 'security-policy.json');
    await writeFile(
      policyPath,
      JSON.stringify(
        {
          ...DEFAULT_SECURITY_POLICY,
          allowedDomains: ['127.0.0.1', 'localhost'],
          readOnlyByDefault: false,
        },
        null,
        2,
      ),
      'utf8',
    ).catch(async () => {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(path.dirname(policyPath), { recursive: true });
      await writeFile(
        policyPath,
        JSON.stringify(
          {
            ...DEFAULT_SECURITY_POLICY,
            allowedDomains: ['127.0.0.1', 'localhost'],
            readOnlyByDefault: false,
          },
          null,
          2,
        ),
        'utf8',
      );
    });

    const appRegistry = new ApplicationRegistry(tmpDir);
    await appRegistry.registerApplication({
      id: appId,
      name: 'P14 Synthetic Shop',
      baseUrl: targetApp.baseUrl,
      environment: 'local',
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyExploration: true,
    });
  }, 30_000);

  afterAll(async () => {
    await targetApp?.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('Scenarios A–D: Record & Play -> Save versioned reusable asset -> Close session -> Disable ego(lite)', async () => {
    const policy = new PolicyEngine({
      ...DEFAULT_SECURITY_POLICY,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyByDefault: false,
    });
    const runtime = await createApeRuntime({
      workspaceRoot: tmpDir,
      mode: 'non_interactive',
      policyEngine: policy,
    });

    // Scenario A: Create performance test through P13 Record & Play
    const recordingBundle = await runtime.p13.recordWorkflow({
      applicationId: appId,
      workflowName: 'catalog-browse',
      startUrl: `${targetApp.baseUrl}/api/catalog`,
      preferredEngine: 'controlled-http-recorder',
      allowedDomains: ['127.0.0.1', 'localhost'],
      actions: [
        {
          actionType: 'navigate',
          label: 'Browse Catalog',
          url: `${targetApp.baseUrl}/api/catalog`,
        },
        {
          actionType: 'navigate',
          label: 'Search Catalog',
          url: `${targetApp.baseUrl}/api/search?q=widget`,
        },
      ],
    });

    const { journey, validation } = await runtime.p13.reconstructAndValidateJourney({
      applicationId: appId,
      recordingId: recordingBundle.recording.recordingId,
      bundle: recordingBundle,
      journeyName: 'P14 Catalog Browse',
    });
    expect(validation.valid).toBe(true);

    const { correlationPlan } = await runtime.p13.correlateJourney({ journey });
    const testDataPlan = await runtime.p13.prepareTestData({
      journey,
      correlationPlan,
      virtualUsers: 3,
    });

    const jmxCompile = await runtime.p13.compileJourney({
      journey,
      correlationPlan,
      testDataPlan,
      engine: 'jmeter',
      workload: { virtualUsers: 1, rampUpSeconds: 1, loops: 1, thinkTimeMs: 20 },
    });
    const k6Compile = await runtime.p13.compileJourney({
      journey,
      correlationPlan,
      testDataPlan,
      engine: 'k6',
      workload: { virtualUsers: 1, rampUpSeconds: 1, loops: 1, thinkTimeMs: 20 },
    });

    expect(jmxCompile.scriptPath).toBeDefined();
    const replayReport = await runtime.p13.replayOneUser({
      journey,
      scriptPath: jmxCompile.scriptPath ?? '',
      allowedDomains: ['127.0.0.1', 'localhost'],
    });
    expect(replayReport.passed, JSON.stringify(replayReport.diagnostics)).toBe(true);

    // Scenario B: Save JMX and k6 artifacts as a versioned reusable asset
    const saved = await runtime.assetRegistry.saveAssetFromRecordPlay({
      assetId,
      applicationId: appId,
      name: 'P14 Catalog Browse Asset',
      version: '1.0.0',
      journey,
      correlationPlan,
      testDataPlan,
      jmxScriptContent: jmxCompile.scriptContent,
      k6ScriptContent: k6Compile.scriptContent,
      replayReport,
      defaultEnvironment: 'local',
      environments: {
        local: {
          baseUrl: targetApp.baseUrl,
          allowedDomains: ['127.0.0.1', 'localhost'],
        },
      },
    });

    expect(saved.manifest.version).toBe('1.0.0');
    expect(saved.manifest.status).toBe('released');
    expect(saved.manifest.immutable).toBe(true);
    expect(saved.manifest.engines).toEqual(['jmeter', 'k6']);
    expect(saved.manifest.validation.replayVerified).toBe(true);

    savedJmxSha256 = sha256(jmxCompile.scriptContent);
    savedK6Sha256 = sha256(k6Compile.scriptContent);

    // Scenario C: Close recording session completely
    await runtime.dispose();

    // Scenario D: Disable ego(lite) via env and verify asset validates cleanly without any recorder
    process.env['APE_DISABLE_EGO_LITE'] = '1';
    const freshRuntime = await createApeRuntime({
      workspaceRoot: tmpDir,
      mode: 'non_interactive',
      policyEngine: policy,
    });
    try {
      const integrity = await freshRuntime.assetRegistry.validateAssetIntegrity(assetId);
      expect(integrity.valid).toBe(true);
    } finally {
      await freshRuntime.dispose();
    }
  }, 90_000);

  it('Scenario E: Execute saved JMX through CLI (ape asset run)', async () => {
    const cap = makeCliCapture(tmpDir);
    const code = await runCli(
      ['asset', 'run', assetId, '--profile', 'smoke', '--engine', 'jmeter', '--json'],
      cap.io,
    );
    expect(code, `CLI stderr: ${cap.getStderr()}`).toBe(0);
    const parsed = JSON.parse(cap.getStdout()) as { run: AssetRunRecord };
    expect(parsed.run.status).toBe('completed');
    expect(parsed.run.engine).toBe('jmeter');
    expect(parsed.run.profile.name).toBe('smoke');
    expect(parsed.run.metricsSummary?.samples).toBeGreaterThan(0);
    expect(parsed.run.executionIndependence).toEqual({
      browserSessionUsed: false,
      recordingActive: false,
      egoLiteInvoked: false,
      journeyReconstructed: false,
      aiProviderRequired: false,
    });
    createdRunIds.push(parsed.run.runId);

    // Verify CLI list / show / validate / versions / runs / report commands also work
    const listCap = makeCliCapture(tmpDir);
    expect(await runCli(['asset', 'list', '--json'], listCap.io)).toBe(0);
    expect(JSON.parse(listCap.getStdout()).assets).toHaveLength(1);

    const showCap = makeCliCapture(tmpDir);
    expect(
      await runCli(['asset', 'show', assetId, '--version', '1.0.0', '--json'], showCap.io),
    ).toBe(0);
    expect(JSON.parse(showCap.getStdout()).manifest.version).toBe('1.0.0');

    const repCap = makeCliCapture(tmpDir);
    expect(await runCli(['asset', 'report', parsed.run.runId, '--json'], repCap.io)).toBe(0);
    expect(JSON.parse(repCap.getStdout()).run.runId).toBe(parsed.run.runId);
  }, 60_000);

  it('Scenario D: Execute the same asset through Cursor canonical runtime slash commands (/ape-asset, /ape-asset-run, /ape-asset-import, /ape-asset-report) and NL prompt', async () => {
    const runtime = await createApeRuntime({
      workspaceRoot: tmpDir,
      mode: 'non_interactive',
    });
    try {
      const res = await runtime.executeInput(
        `/ape-asset run ${assetId} --profile smoke --engine jmeter`,
        { mode: 'cursor' },
      );
      expect(res.status).toBe('completed');
      const run = res.data?.['run'] as AssetRunRecord | undefined;
      expect(run).toBeDefined();
      expect(run?.assetId).toBe(assetId);
      expect(run?.assetVersion).toBe('1.0.0');
      expect(run?.status).toBe('completed');
      expect(run?.baselineComparison?.status).not.toBe('no_baseline');
      expect(run?.executionIndependence.egoLiteInvoked).toBe(false);
      if (run) createdRunIds.push(run.runId);

      // Dedicated /ape-asset-run and /ape-asset-report slash commands
      const runRes2 = await runtime.executeInput(
        `/ape-asset-run ${assetId} --profile smoke --engine jmeter`,
        { mode: 'cursor' },
      );
      expect(runRes2.status).toBe('completed');
      const run2 = runRes2.data?.['run'] as AssetRunRecord | undefined;
      expect(run2?.status).toBe('completed');
      if (run2) createdRunIds.push(run2.runId);

      const repRes = await runtime.executeInput(
        `/ape-asset-report ${run2?.runId ?? run?.runId ?? ''}`,
        { mode: 'cursor' },
      );
      expect(repRes.status).toBe('completed');

      // NL prompt routing through shared runtime
      const nlRes = await runtime.executeInput(
        `Run ${assetId} using JMeter with the smoke profile`,
        { mode: 'cursor' },
      );
      expect(nlRes.status).toBe('completed');
      const nlRun = nlRes.data?.['run'] as AssetRunRecord | undefined;
      expect(nlRun?.status).toBe('completed');
      if (nlRun) createdRunIds.push(nlRun.runId);

      // /ape-asset-import via Cursor slash command
      const cursorJmxFile = path.join(tmpDir, 'cursor-imported.jmx');
      await writeFile(cursorJmxFile, makePortableExternalJmx(targetApp.baseUrl), 'utf8');
      const impRes = await runtime.executeInput(
        `/ape-asset-import cursor-imported.jmx --app ${appId} --asset-id cursor-imported-asset --url ${targetApp.baseUrl}`,
        { mode: 'cursor' },
      );
      expect(impRes.status, JSON.stringify(impRes)).toBe('completed');
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('Scenario C: File-based JMX import via CLI -> inspect -> block before approval -> approve-import -> execute with real JMeter 5.6.3 -> consolidated report', async () => {
    const extJmxPath = path.join(tmpDir, 'external-catalog.jmx');
    await writeFile(extJmxPath, makePortableExternalJmx(targetApp.baseUrl), 'utf8');

    const importedAssetId = 'cli-imported-catalog';

    // 1. Import via CLI
    const impCap = makeCliCapture(tmpDir);
    const impCode = await runCli(
      [
        'asset',
        'import',
        extJmxPath,
        '--application',
        appId,
        '--asset-id',
        importedAssetId,
        '--version',
        '1.0.0',
        '--url',
        targetApp.baseUrl,
        '--json',
      ],
      impCap.io,
    );
    expect(impCode, `CLI import stderr: ${impCap.getStderr()}`).toBe(0);
    const impJson = JSON.parse(impCap.getStdout()) as {
      manifest: {
        assetId: string;
        lifecycleState: string;
        importMetadata?: { importApproved: boolean };
      };
      inspection: { passed: boolean; syntaxValid: boolean; sha256: string };
    };
    expect(impJson.manifest.assetId).toBe(importedAssetId);
    expect(impJson.manifest.lifecycleState).toBe('IMPORTED');
    expect(impJson.manifest.importMetadata?.importApproved).toBe(false);
    expect(impJson.inspection.passed).toBe(true);
    expect(impJson.inspection.syntaxValid).toBe(true);

    // 2. Execution MUST be blocked prior to explicit import approval
    const blockedCap = makeCliCapture(tmpDir);
    const blockedCode = await runCli(
      ['asset', 'run', importedAssetId, '--profile', 'smoke', '--engine', 'jmeter', '--json'],
      blockedCap.io,
    );
    expect(blockedCode).toBe(1);

    // 3. Explicit operator import approval via CLI
    const apprCap = makeCliCapture(tmpDir);
    const apprCode = await runCli(
      [
        'asset',
        'approve-import',
        importedAssetId,
        '--version',
        '1.0.0',
        '--approved-by',
        'qa-security-lead',
        '--activate',
        '--json',
      ],
      apprCap.io,
    );
    expect(apprCode, `CLI approve-import stderr: ${apprCap.getStderr()}`).toBe(0);

    // 4. Execute approved imported JMX against authorized local synthetic app with REAL JMeter 5.6.3
    const runCap = makeCliCapture(tmpDir);
    const runCode = await runCli(
      [
        'asset',
        'run',
        importedAssetId,
        '--profile',
        'smoke',
        '--engine',
        'jmeter',
        '--approve',
        '--approved-by',
        'qa-security-lead',
        '--json',
      ],
      runCap.io,
    );
    expect(runCode, `CLI run imported stderr: ${runCap.getStderr()}`).toBe(0);
    const runJson = JSON.parse(runCap.getStdout()) as { run: AssetRunRecord };
    expect(runJson.run.status).toBe('completed');
    expect(runJson.run.engine).toBe('jmeter');
    expect(runJson.run.metricsSummary?.samples).toBeGreaterThan(0);

    // 5. Consolidated report generated
    const repCap = makeCliCapture(tmpDir);
    expect(await runCli(['asset', 'report', runJson.run.runId, '--json'], repCap.io)).toBe(0);
    const repJson = JSON.parse(repCap.getStdout()) as { run: AssetRunRecord };
    expect(repJson.run.runId).toBe(runJson.run.runId);
  }, 90_000);

  it('Scenario E: MCP operations & runtime parity (list, manifest, validate, import, approve-import, execute, report, cancel, resume)', async () => {
    const mcp = new ApeMcpServer(tmpDir);
    try {
      const toolNames = mcp.listTools().map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'ape_list_assets',
          'ape_get_asset',
          'ape_get_asset_manifest',
          'ape_validate_asset',
          'ape_import_asset',
          'ape_approve_asset_import',
          'ape_list_asset_versions',
          'ape_execute_asset',
          'ape_list_asset_runs',
          'ape_get_asset_run',
          'ape_get_asset_report',
          'ape_cancel_asset_run',
          'ape_resume_asset_run',
        ]),
      );

      const listRes = await mcp.callTool('ape_list_assets', { applicationId: appId });
      expect(listRes.isError).toBeUndefined();

      const manifestRes = await mcp.callTool('ape_get_asset_manifest', {
        assetId,
        version: '1.0.0',
      });
      expect(manifestRes.isError).toBeUndefined();

      const valRes = await mcp.callTool('ape_validate_asset', { assetId });
      expect(valRes.isError).toBeUndefined();

      const verRes = await mcp.callTool('ape_list_asset_versions', { assetId });
      expect(verRes.isError).toBeUndefined();

      // MCP import + approve-import
      const mcpJmxFile = path.join(tmpDir, 'mcp-imported.jmx');
      await writeFile(mcpJmxFile, makePortableExternalJmx(targetApp.baseUrl), 'utf8');

      const mcpImpRes = await mcp.callTool('ape_import_asset', {
        filePath: 'mcp-imported.jmx',
        applicationId: appId,
        assetId: 'mcp-imported-asset',
        name: 'MCP Imported Catalog',
        version: '1.0.0',
        engine: 'jmeter',
        defaultEnvironment: 'local',
        environments: {
          local: {
            baseUrl: targetApp.baseUrl,
            allowedDomains: ['127.0.0.1', 'localhost'],
          },
        },
      });
      expect(mcpImpRes.isError, JSON.stringify(mcpImpRes.content)).toBeUndefined();

      const mcpApprRes = await mcp.callTool('ape_approve_asset_import', {
        assetId: 'mcp-imported-asset',
        version: '1.0.0',
        approvedBy: 'mcp-operator',
        activate: true,
      });
      expect(mcpApprRes.isError).toBeUndefined();

      // Execute saved asset via MCP with REAL JMeter 5.6.3
      const execRes = await mcp.callTool('ape_execute_asset', {
        assetId,
        profile: 'smoke',
        engine: 'jmeter',
      });
      expect(execRes.isError).toBeUndefined();
      const run = (execRes.data as { run: AssetRunRecord }).run;
      expect(run.status).toBe('completed');
      createdRunIds.push(run.runId);

      const runsRes = await mcp.callTool('ape_list_asset_runs', { assetId });
      expect(runsRes.isError).toBeUndefined();

      const runRes = await mcp.callTool('ape_get_asset_run', { runId: run.runId });
      expect(runRes.isError).toBeUndefined();

      const reportRes = await mcp.callTool('ape_get_asset_report', { runId: run.runId });
      expect(reportRes.isError).toBeUndefined();

      // MCP unapproved stress -> creates awaiting_approval run -> cancel via ape_cancel_asset_run
      const unapprovedStress = await mcp.callTool('ape_execute_asset', {
        assetId,
        profile: 'stress',
        engine: 'jmeter',
      });
      expect(unapprovedStress.isError).toBe(true);
      const runsAfterStress = (
        (await mcp.callTool('ape_list_asset_runs', { assetId })).data as { runs: AssetRunRecord[] }
      ).runs;
      const awaitingStress = runsAfterStress.find((r) => r.status === 'awaiting_approval');
      expect(awaitingStress).toBeDefined();
      if (awaitingStress) {
        const cancelRes = await mcp.callTool('ape_cancel_asset_run', {
          runId: awaitingStress.runId,
          cancelledBy: 'mcp-operator',
          reason: 'Cancelled in E2E parity test',
        });
        expect(cancelRes.isError).toBeUndefined();
      }
    } finally {
      await mcp.dispose();
    }
  }, 90_000);

  it('Scenarios H, I & L: Execute with different workload profile (load) without modifying saved scripts, verify separate artifacts, and verify AI-provider independence', async () => {
    // Scenario L: Explicitly poison AI provider env vars to prove zero AI dependency
    const prevOpenAiKey = process.env['OPENAI_API_KEY'];
    const prevOpenAiBase = process.env['OPENAI_BASE_URL'];
    const prevAnthropicKey = process.env['ANTHROPIC_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    process.env['OPENAI_BASE_URL'] = 'http://127.0.0.1:1/unreachable-ai-provider';

    try {
      const cap = makeCliCapture(tmpDir);
      const code = await runCli(
        [
          'asset',
          'run',
          assetId,
          '--profile',
          'load',
          '--engine',
          'jmeter',
          '--approve',
          '--approved-by',
          'qa-release-lead',
          '--json',
        ],
        cap.io,
      );
      expect(code, `CLI stderr: ${cap.getStderr()}`).toBe(0);
      const parsed = JSON.parse(cap.getStdout()) as { run: AssetRunRecord };
      expect(parsed.run.profile.name).toBe('load');
      expect(parsed.run.profile.vus).toBe(5);
      expect(parsed.run.approvalReference.approved).toBe(true);
      expect(parsed.run.approvalReference.approvedBy).toBe('qa-release-lead');
      expect(parsed.run.approvalReference.auditEntryId).toBeDefined();
      expect(parsed.run.executionIndependence.aiProviderRequired).toBe(false);
      createdRunIds.push(parsed.run.runId);

      // Verify saved scripts were NOT modified by executing a different workload profile
      const jmxDisk = await readFile(
        path.join(tmpDir, 'performance-tests', appId, assetId, 'scripts', `${assetId}.jmx`),
        'utf8',
      );
      const k6Disk = await readFile(
        path.join(tmpDir, 'performance-tests', appId, assetId, 'scripts', `${assetId}.k6.js`),
        'utf8',
      );
      expect(sha256(jmxDisk)).toBe(savedJmxSha256);
      expect(sha256(k6Disk)).toBe(savedK6Sha256);

      // Scenario I: Verify all completed runs have unique run IDs and separate immutable artifact trees
      expect(new Set(createdRunIds).size).toBe(createdRunIds.length);
      expect(createdRunIds.length).toBeGreaterThanOrEqual(4);
      for (const rId of createdRunIds) {
        const runDir = path.join(tmpDir, 'artifacts', 'runs', assetId, rId);
        expect((await stat(path.join(runDir, 'execution.json'))).isFile()).toBe(true);
        expect((await stat(path.join(runDir, 'results.jtl'))).isFile()).toBe(true);
        expect((await stat(path.join(runDir, 'engine.log'))).isFile()).toBe(true);
        expect((await stat(path.join(runDir, 'report.json'))).isFile()).toBe(true);
        expect((await stat(path.join(runDir, 'report.md'))).isFile()).toBe(true);
        expect((await stat(path.join(runDir, 'report', 'baseline-comparison.json'))).isFile()).toBe(
          true,
        );
        expect((await stat(path.join(runDir, 'checksums.json'))).isFile()).toBe(true);
        const execJson = JSON.parse(
          await readFile(path.join(runDir, 'execution.json'), 'utf8'),
        ) as {
          assetVersion: string;
        };
        expect(execJson.assetVersion).toBe('1.0.0');
      }
    } finally {
      if (prevOpenAiKey !== undefined) process.env['OPENAI_API_KEY'] = prevOpenAiKey;
      if (prevOpenAiBase !== undefined) process.env['OPENAI_BASE_URL'] = prevOpenAiBase;
      else delete process.env['OPENAI_BASE_URL'];
      if (prevAnthropicKey !== undefined) process.env['ANTHROPIC_API_KEY'] = prevAnthropicKey;
    }
  }, 90_000);

  it('Scenario H: Blocks unapproved load/stress across CLI, Cursor & MCP, persists awaiting_approval checkpoint, and resumes with explicit approval via real JMeter 5.6.3', async () => {
    // 1. CLI unapproved load
    const cliCap = makeCliCapture(tmpDir);
    const cliCode = await runCli(
      ['asset', 'run', assetId, '--profile', 'stress', '--json'],
      cliCap.io,
    );
    expect(cliCode).toBe(1);
    const cliJson = JSON.parse(cliCap.getStdout()) as {
      status: string;
      rule: string;
      details?: { runId?: string };
    };
    expect(cliJson.status).toBe('awaiting_approval');
    expect(cliJson.rule).toBe('approval_required');

    // Verify awaiting_approval checkpoint persisted on disk and resume via MCP ape_resume_asset_run
    const pausedRunId = cliJson.details?.runId;
    expect(pausedRunId).toBeDefined();
    if (pausedRunId) {
      const cpPath = path.join(
        tmpDir,
        'artifacts',
        'runs',
        assetId,
        pausedRunId,
        'checkpoint.json',
      );
      expect((await stat(cpPath)).isFile()).toBe(true);

      const mcpResume = new ApeMcpServer(tmpDir);
      try {
        const resumedRes = await mcpResume.callTool('ape_resume_asset_run', {
          runId: pausedRunId,
          approved: true,
          approvedBy: 'qa-release-lead',
          reason: 'Scenario H explicit approval resume',
        });
        expect(resumedRes.isError).toBeUndefined();
        const resumedRun = (resumedRes.data as { run: AssetRunRecord }).run;
        expect(resumedRun.status).toBe('completed');
        expect(resumedRun.approvalReference.approved).toBe(true);
        expect(resumedRun.approvalReference.approvedBy).toBe('qa-release-lead');
      } finally {
        await mcpResume.dispose();
      }
    }

    // 2. Cursor runtime slash command unapproved load
    const runtime = await createApeRuntime({ workspaceRoot: tmpDir, mode: 'non_interactive' });
    try {
      const slashRes = await runtime.executeInput(`/ape-asset run ${assetId} --profile load`, {
        mode: 'cursor',
      });
      expect(slashRes.status).toBe('needs_approval');
    } finally {
      await runtime.dispose();
    }

    // 3. MCP unapproved stress
    const mcp = new ApeMcpServer(tmpDir);
    try {
      const mcpRes = await mcp.callTool('ape_execute_asset', {
        assetId,
        profile: 'stress',
      });
      expect(mcpRes.isError).toBe(true);
      expect(mcpRes.content[0]?.text).toContain('requires explicit operator approval');
    } finally {
      await mcp.dispose();
    }
  }, 90_000);

  it('Scenario J: Detects script tampering via SHA-256 integrity verification and blocks execution', async () => {
    const jmxPath = path.join(
      tmpDir,
      'performance-tests',
      appId,
      assetId,
      'scripts',
      `${assetId}.jmx`,
    );
    const original = await readFile(jmxPath, 'utf8');
    await writeFile(jmxPath, `${original}\n<!-- unauthorized-tamper -->\n`, 'utf8');

    // CLI validate must fail
    const valCap = makeCliCapture(tmpDir);
    const valCode = await runCli(['asset', 'validate', assetId, '--json'], valCap.io);
    expect(valCode).toBe(1);
    const valJson = JSON.parse(valCap.getStdout()) as { valid: boolean; errors: string[] };
    expect(valJson.valid).toBe(false);
    expect(valJson.errors.some((e) => e.includes('Tampering detected'))).toBe(true);

    // CLI execution must be blocked
    const runCap = makeCliCapture(tmpDir);
    const runCode = await runCli(
      ['asset', 'run', assetId, '--profile', 'smoke', '--json'],
      runCap.io,
    );
    expect(runCode).toBe(1);
    const runJson = JSON.parse(runCap.getStdout()) as { status: string; rule: string };
    expect(runJson.status).toBe('blocked');
    expect(runJson.rule).toBe('asset_integrity_failed');

    // Restore original file
    await writeFile(jmxPath, original, 'utf8');
  });
});
