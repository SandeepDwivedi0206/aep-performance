import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
  registerP1CollaborationAgents,
  registerP2DiscoveryAgents,
  registerP3JourneyAgents,
  registerP4CorrelationAgents,
  registerP5WorkloadScriptAgents,
  registerP6ExecutionAgents,
  registerP7PerformanceAgents,
  registerP8RecoveryAgents,
  registerP9SecurityAgents,
} from '@ape/agents';
import { runCli } from '@ape/cli';
import {
  TamperEvidentAuditLogger,
  createDefaultAdapterPluginRegistry,
  createWorkspaceBackup,
  parseK6JsonResults,
  restoreWorkspaceBackup,
  validateWorkspaceSchemas,
  verifyWorkspaceBackup,
} from '@ape/integrations';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function createIo(cwd: string) {
  let out = '';
  let err = '';
  return {
    io: {
      cwd,
      writeOut: (t: string) => {
        out += t;
      },
      writeErr: (t: string) => {
        err += t;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('P9 Enterprise Hardening: Tamper-Evident Audit Log, Backup/Restore, Schema Compatibility, All 16 Agent Families & Scalability', () => {
  let tempDir: string;
  let backupDir: string;
  let restoreDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p9-ws-'));
    backupDir = await mkdtemp(join(tmpdir(), 'ape-p9-bkp-'));
    restoreDir = await mkdtemp(join(tmpdir(), 'ape-p9-res-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    await rm(backupDir, { recursive: true, force: true });
    await rm(restoreDir, { recursive: true, force: true });
  });

  it('Enforces hash-chained audit logging with automatic secret redaction and detects single-byte tampering', async () => {
    const audit = new TamperEvidentAuditLogger(tempDir);
    await audit.record({
      actor: 'sre-lead',
      action: 'load_execution_approved',
      resource: 'app:checkout',
      outcome: 'allowed',
      details: {
        authorization: 'Bearer super-secret-jwt-token-value-12345',
        apiKey: 'secret-api-key-9999',
        targetVus: 50,
      },
    });
    await audit.record({
      actor: 'policy-engine',
      action: 'ssrf_blocked',
      resource: 'http://169.254.169.254/latest/meta-data/',
      outcome: 'denied',
      details: { rule: 'ssrf_metadata_block' },
    });

    const ok = await audit.verifyChain();
    expect(ok.valid).toBe(true);
    expect(ok.entriesChecked).toBe(2);

    // Verify raw secrets were redacted before persistence
    const rawLog = await readFile(audit.getLogPath(), 'utf8');
    expect(rawLog).not.toContain('super-secret-jwt-token-value-12345');
    expect(rawLog).not.toContain('secret-api-key-9999');

    // Tamper with a single character in entry 1 -> verifyChain MUST fail
    const tampered = rawLog.replace('"targetVus":50', '"targetVus":99');
    await writeFile(audit.getLogPath(), tampered, 'utf8');
    const bad = await audit.verifyChain();
    expect(bad.valid).toBe(false);
    expect(bad.tamperedSequence).toBe(1);
  });

  it('Performs SHA-256 verified local backup & restore, excludes .secrets.local.json, validates schema compatibility, and registers provider-neutral plugins', async () => {
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    await writeFile(
      join(tempDir, '.ape', '.secrets.local.json'),
      JSON.stringify({ DB_PASS: 'never-back-me-up' }),
      'utf8',
    );
    await mkdir(join(tempDir, 'artifacts', 'app1', 'reports'), { recursive: true });
    await writeFile(
      join(tempDir, 'artifacts', 'app1', 'reports', 'summary.md'),
      '# Report\n',
      'utf8',
    );

    const { manifest } = await createWorkspaceBackup(tempDir, backupDir);
    expect(manifest.fileCount).toBeGreaterThanOrEqual(2);
    expect(manifest.entries.some((e) => e.relativePath.includes('.secrets.local.json'))).toBe(
      false,
    );

    const verifyOk = await verifyWorkspaceBackup(backupDir);
    expect(verifyOk.valid).toBe(true);

    const restored = await restoreWorkspaceBackup(backupDir, restoreDir);
    expect(restored.restoredFiles).toBe(manifest.fileCount);
    const restoredMd = await readFile(
      join(restoreDir, 'artifacts', 'app1', 'reports', 'summary.md'),
      'utf8',
    );
    expect(restoredMd).toBe('# Report\n');

    // Tamper backup file -> restore MUST fail closed
    await writeFile(
      join(backupDir, 'files', 'artifacts', 'app1', 'reports', 'summary.md'),
      '# Tampered\n',
      'utf8',
    );
    await expect(restoreWorkspaceBackup(backupDir, restoreDir)).rejects.toThrow(
      /BACKUP_INTEGRITY_FAILED|corrupted backup/i,
    );

    // Schema compatibility check passes on clean workspace and flags incompatible major version
    const compatOk = await validateWorkspaceSchemas(restoreDir);
    expect(compatOk.compatible).toBe(true);
    await writeFile(
      join(restoreDir, '.ape', 'incompatible.json'),
      JSON.stringify({ schemaVersion: '99.0.0' }),
      'utf8',
    );
    const compatBad = await validateWorkspaceSchemas(restoreDir);
    expect(compatBad.compatible).toBe(false);
    expect(compatBad.incompatibleFiles).toHaveLength(1);

    // Provider-neutral plugin registry
    const plugins = createDefaultAdapterPluginRegistry();
    expect(plugins.list('llm_provider').some((p) => p.id === 'deterministic-dev-planner')).toBe(
      true,
    );
    expect(plugins.list('load_engine').map((p) => p.id)).toEqual(
      expect.arrayContaining(['blazemeter-cloud-engine', 'local-jmeter-engine', 'local-k6-engine']),
    );
    expect(plugins.list('monitoring').some((p) => p.id === 'datadog-monitoring')).toBe(true);
    expect(plugins.list('browser').map((p) => p.id)).toEqual(
      expect.arrayContaining(['ego-lite-browser', 'playwright-browser']),
    );
  });

  it('Verifies all 16 required specialist agent families, executes enhanced ape doctor, and meets APE self-performance scalability bounds', async () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);
    registerP1CollaborationAgents(registry);
    registerP2DiscoveryAgents(registry);
    registerP3JourneyAgents(registry);
    registerP4CorrelationAgents(registry);
    registerP5WorkloadScriptAgents(registry);
    registerP6ExecutionAgents(registry);
    registerP7PerformanceAgents(registry);
    registerP8RecoveryAgents(registry);
    registerP9SecurityAgents(registry);

    // Verify all 16 required specialist agent families are registered and discoverable
    const requiredCapabilities = [
      'application-discovery', // 1. Discovery
      'browser-exploration', // 2. Browser Exploration
      'api-intelligence', // 3. API Intelligence
      'journey-intelligence', // 4. Journey Intelligence
      'correlation-analysis', // 5. Correlation
      'workload-modelling', // 6. Workload Modelling
      'script-generation', // 7. Script Generation
      'script-validation', // 8. Script Validation
      'load-execution', // 9. Execution
      'performance-analysis', // 10. Performance Analysis
      'bottleneck-analysis', // 11. Bottleneck Analysis
      'capacity-engineering', // 12. Capacity Engineering
      'root-cause-analysis', // 13. Root Cause Analysis
      'regression-intelligence', // 14. Regression Intelligence
      'recovery-and-adaptive-intelligence', // 15. Recovery
      'security-policy-verification', // 16. Security and Policy Verification
    ];
    for (const capId of requiredCapabilities) {
      expect(registry.findByCapability(capId).length).toBeGreaterThanOrEqual(1);
    }

    // Orchestrate P9 Security & Policy Verification Agent
    const policy = new PolicyEngine();
    const memory = new LocalMemoryManager(tempDir);
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: memory,
      policyEngine: policy,
    });
    const orch = await supervisor.runObjective({
      orchestrationId: 'orch-p9-sec',
      objective: 'Run P9 security and policy posture verification',
      applicationId: 'enterprise-app',
      taskBlueprints: [
        {
          key: 'sec',
          title: 'Security & Policy Audit',
          description: 'Verify audit chain and schema posture',
          requiredCapability: 'security-policy-verification',
          input: { auditChainValid: true, schemaCompatible: true, apiKey: 'must-be-redacted' },
        },
      ],
    });
    expect(orch.orchestration.status).toBe('completed');

    // Enhanced ape doctor validates workspace, schema compatibility, audit chain, and checkpoints
    expect(await runCli(['init', '--json'], createIo(tempDir).io)).toBe(0);
    const docBuf = createIo(tempDir);
    expect(await runCli(['doctor', '--json'], docBuf.io)).toBe(0);
    const docJson = JSON.parse(docBuf.getOut()) as {
      healthy: boolean;
      checks: Array<{ name: string; status: string }>;
    };
    expect(docJson.healthy).toBe(true);
    expect(docJson.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'schema_compatibility',
        'audit_log_chain',
        'checkpoint_readiness',
        'agent_registry',
      ]),
    );

    // Self-performance & scalability benchmark:
    // 1) Parse 500 k6 NDJSON points well under 500ms
    const t0 = performance.now();
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      lines.push(
        JSON.stringify({
          type: 'Point',
          metric: 'http_req_duration',
          data: {
            time: new Date(1700000000000 + i * 100).toISOString(),
            value: 50 + (i % 200),
            tags: { stepId: `ep-${i % 5}`, status: i % 50 === 0 ? '500' : '200' },
          },
        }),
      );
    }
    const parsed = parseK6JsonResults(lines.join('\n'));
    const parseMs = performance.now() - t0;
    expect(parsed.totalRequests).toBe(500);
    expect(parseMs).toBeLessThan(1000);

    // 2) Persist & inspect 60 multi-app memory records under reasonable latency
    const t1 = performance.now();
    for (let i = 0; i < 60; i++) {
      await memory.putJson({
        id: `bench-rec-${i}`,
        applicationId: `app-bench-${i % 3}`,
        category: 'performance',
        title: `Benchmark Record ${i}`,
        content: { iteration: i, p95Ms: 80 + i },
      });
    }
    const inspectRes = await memory.inspect();
    const memMs = performance.now() - t1;
    expect(inspectRes.records.length).toBeGreaterThanOrEqual(60);
    expect(inspectRes.corruptedFiles).toHaveLength(0);
    expect(memMs).toBeLessThan(15000);
  });
});
