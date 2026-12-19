import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '@ape/cli';
import {
  AgentRegistry,
  RegistryAgentExecutor,
  registerDeterministicBootstrapAgents,
} from '@ape/agents';
import { LocalMemoryManager } from '@ape/memory';
import { DeterministicPlannerAdapter, MasterSupervisor, TaskStateManager } from '@ape/orchestrator';
import { PolicyEngine } from '@ape/policy';

interface CapturedStreams {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function execCli(args: string[], workspaceRoot: string): Promise<CapturedStreams> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(args, {
    cwd: workspaceRoot,
    writeOut: (msg) => {
      stdout += msg;
    },
    writeErr: (msg) => {
      stderr += msg;
    },
  });
  return { stdout, stderr, exitCode };
}

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM') && attempt < 4) {
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

describe('P1 CLI Orchestration, Agent Inspection & Task Graph Lifecycle', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p1-cli-'));
    await execCli(['init', '--json'], tempDir);
  });

  afterEach(async () => {
    await removeDirWithRetry(tempDir);
  });

  it('executes ape orchestrate, status, inspect, history, agent inspect/capabilities, and task graph in JSON and human modes', async () => {
    // 1. Run dynamic orchestration via CLI in explicit deterministic test mode
    const runRes = await execCli(
      [
        'orchestrate',
        'Discover checkout APIs and model user journey',
        '--app',
        'commerce-web',
        '--test-mode',
        '--json',
      ],
      tempDir,
    );
    expect(runRes.exitCode).toBe(0);
    const runPayload = JSON.parse(runRes.stdout) as {
      orchestration: { id: string; status: string; contextVersion: number };
      tasks: unknown[];
      eventsCount?: number;
    };
    const orchId = runPayload.orchestration.id;
    expect(runPayload.orchestration.status).toBe('completed');
    expect(runPayload.tasks.length).toBeGreaterThanOrEqual(3);
    expect(runPayload.orchestration.contextVersion).toBeGreaterThanOrEqual(2);

    // 2. ape orchestrate status <orchestrationId> (JSON + human)
    const statusJson = await execCli(['orchestrate', 'status', orchId, '--json'], tempDir);
    expect(statusJson.exitCode).toBe(0);
    expect(JSON.parse(statusJson.stdout).status).toBe('completed');

    const statusHuman = await execCli(['orchestrate', 'status', orchId], tempDir);
    expect(statusHuman.exitCode).toBe(0);
    expect(statusHuman.stdout).toContain(orchId);
    expect(statusHuman.stdout.toLowerCase()).toContain('completed');

    // 3. ape orchestrate inspect <orchestrationId> (JSON + human)
    const inspectJson = await execCli(['orchestrate', 'inspect', orchId, '--json'], tempDir);
    expect(inspectJson.exitCode).toBe(0);
    const inspected = JSON.parse(inspectJson.stdout) as {
      orchestration: { id: string };
      tasks: unknown[];
      sharedContext: { version: number };
    };
    expect(inspected.orchestration.id).toBe(orchId);
    expect(inspected.tasks.length).toBeGreaterThanOrEqual(3);
    expect(inspected.sharedContext.version).toBeGreaterThanOrEqual(2);

    const inspectHuman = await execCli(['orchestrate', 'inspect', orchId], tempDir);
    expect(inspectHuman.exitCode).toBe(0);
    expect(inspectHuman.stdout).toContain('Tasks');

    // 4. ape orchestrate history <orchestrationId> (JSON + human)
    const historyJson = await execCli(['orchestrate', 'history', orchId, '--json'], tempDir);
    expect(historyJson.exitCode).toBe(0);
    const historyData = JSON.parse(historyJson.stdout) as {
      orchestrationId: string;
      events: Array<{ type: string }>;
    };
    expect(historyData.events.length).toBeGreaterThan(5);
    expect(historyData.events[0]?.type).toBe('objective_received');

    const historyHuman = await execCli(['orchestrate', 'history', orchId], tempDir);
    expect(historyHuman.exitCode).toBe(0);
    expect(historyHuman.stdout).toContain('objective_received');
    expect(historyHuman.stdout).toContain('objective_completed');

    // 5. ape agent inspect <agentId> & ape agent capabilities <agentId> (explicit --test-mode)
    const agentInspectJson = await execCli(
      ['agent', 'inspect', 'app-surface-inspector', '--test-mode', '--json'],
      tempDir,
    );
    expect(agentInspectJson.exitCode).toBe(0);
    expect(JSON.parse(agentInspectJson.stdout).agent.definition.id).toBe('app-surface-inspector');

    const agentInspectHuman = await execCli(
      ['agent', 'inspect', 'app-surface-inspector', '--test-mode'],
      tempDir,
    );
    expect(agentInspectHuman.exitCode).toBe(0);
    expect(agentInspectHuman.stdout).toContain('app-surface-inspector');

    const agentCapsJson = await execCli(
      ['agent', 'capabilities', 'workflow-explorer-test-agent', '--test-mode', '--json'],
      tempDir,
    );
    expect(agentCapsJson.exitCode).toBe(0);
    expect(JSON.parse(agentCapsJson.stdout).capabilities[0].id).toBe('workflow-exploration');

    const agentCapsHuman = await execCli(
      ['agent', 'capabilities', 'workflow-explorer-test-agent', '--test-mode'],
      tempDir,
    );
    expect(agentCapsHuman.exitCode).toBe(0);
    expect(agentCapsHuman.stdout).toContain('workflow-exploration');

    // 6. ape task graph <orchestrationId> (JSON + human)
    const graphJson = await execCli(['task', 'graph', orchId, '--json'], tempDir);
    expect(graphJson.exitCode).toBe(0);
    const graphPayload = JSON.parse(graphJson.stdout) as {
      nodes: unknown[];
      edges: unknown[];
      topologicalOrder: string[];
    };
    expect(graphPayload.nodes.length).toBeGreaterThanOrEqual(3);
    expect(graphPayload.edges.length).toBeGreaterThanOrEqual(2);
    expect(graphPayload.topologicalOrder.length).toBe(graphPayload.nodes.length);

    const graphHuman = await execCli(['task', 'graph', orchId], tempDir);
    expect(graphHuman.exitCode).toBe(0);
    expect(graphHuman.stdout).toContain(orchId);
  }, 60_000);

  it('supports ape orchestrate resume <orchestrationId> --approve-all via CLI', async () => {
    const registry = new AgentRegistry();
    registerDeterministicBootstrapAgents(registry);
    const policy = new PolicyEngine();
    const supervisor = new MasterSupervisor({
      workspaceRoot: tempDir,
      planner: new DeterministicPlannerAdapter(),
      agentRegistry: registry,
      agentExecutor: new RegistryAgentExecutor(registry, policy),
      taskStateManager: new TaskStateManager(tempDir),
      memoryManager: new LocalMemoryManager(tempDir),
      policyEngine: policy,
    });

    const paused = await supervisor.runObjective({
      orchestrationId: 'orch-cli-pause',
      objective: 'Run gated discovery',
      taskBlueprints: [
        {
          key: 'gated',
          title: 'Gated Discovery Task',
          description: 'Requires operator approval before running',
          requiredCapability: 'app-surface-discovery',
          requiresApproval: true,
        },
      ],
    });
    expect(paused.orchestration.status).toBe('paused_for_approval');

    const resumeRes = await execCli(
      [
        'orchestrate',
        'resume',
        'orch-cli-pause',
        '--approve-all',
        '--approved-by',
        'cli-operator',
        '--test-mode',
        '--json',
      ],
      tempDir,
    );
    expect(resumeRes.stderr).toBe('');
    const resumedPayload = JSON.parse(resumeRes.stdout) as {
      orchestration: { status: string; completionSummary?: string };
      tasks: Array<{ status: string; lastError?: string }>;
    };
    expect(resumedPayload.tasks[0]?.lastError).toBeUndefined();
    expect(resumedPayload.tasks[0]).toMatchObject({ status: 'completed' });
    expect(resumedPayload.orchestration.status).toBe('completed');
    expect(resumeRes.exitCode).toBe(0);
  }, 60_000);
});
