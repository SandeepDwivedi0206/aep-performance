import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_SUCCESS, EXIT_USAGE_ERROR, runCli } from '@ape/cli';
import { LocalMemoryManager } from '@ape/memory';
import { TaskStateManager } from '@ape/orchestrator';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

async function invokeCli(argv: string[], cwd: string) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd,
    writeOut: (t) => {
      stdout += t;
    },
    writeErr: (t) => {
      stderr += t;
    },
  });
  return { code, stdout, stderr };
}

describe('APE CLI Foundation', () => {
  let tempWorkspace: string;

  beforeEach(async () => {
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-cli-test-'));
  });

  afterEach(async () => {
    await rm(tempWorkspace, { recursive: true, force: true });
  });

  it('auto-initializes .ape/ when commands run in an uninitialized directory', async () => {
    const taskListRes = await invokeCli(['task', 'list', '--json'], tempWorkspace);
    expect(taskListRes.code).toBe(EXIT_SUCCESS);

    const apeConfigStat = await stat(join(tempWorkspace, '.ape', 'config.json'));
    expect(apeConfigStat.isFile()).toBe(true);
    expect(JSON.parse(taskListRes.stdout)).toEqual({ tasks: [] });
  });

  it('executes init, doctor, version, app list, memory inspect, agent list, task list, and task inspect', async () => {
    // 1. ape init
    const initRes = await invokeCli(['init', '--name', 'demo-perf-repo', '--json'], tempWorkspace);
    expect(initRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(initRes.stdout).initialized).toBe(true);

    // Seed sample application config
    const appsDir = join(tempWorkspace, 'config', 'applications');
    await mkdir(appsDir, { recursive: true });
    await writeFile(
      join(appsDir, 'orders-api.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        id: 'orders-api',
        name: 'Orders Microservice',
        description: 'Orders backend',
        baseUrl: 'http://localhost:8080',
        environment: 'local',
        allowedDomains: ['localhost'],
        readOnlyExploration: true,
        tags: ['orders'],
      }),
      'utf8',
    );

    // Seed memory record & task + checkpoint
    const mem = new LocalMemoryManager(tempWorkspace);
    await mem.putJson({
      id: 'orders-endpoints',
      applicationId: 'orders-api',
      category: 'applications',
      title: 'Orders Endpoints',
      tags: ['openapi'],
      content: { count: 4 },
    });

    const tasks = new TaskStateManager(tempWorkspace);
    await tasks.createTask({
      id: 'task-orders-1',
      applicationId: 'orders-api',
      title: 'Inspect Orders API',
      description: 'Discover endpoints',
      requiredCapability: 'app-surface-discovery',
    });
    await tasks.transitionTask('task-orders-1', 'running', {
      assignedAgentId: 'app-surface-inspector',
    });
    await tasks.recordCheckpoint({
      id: 'chk-orders-1',
      taskId: 'task-orders-1',
      attempt: 1,
      stepName: 'loaded-spec',
      progressPercent: 100,
      state: { endpoints: 4 },
    });
    await tasks.transitionTask('task-orders-1', 'completed');

    // 2. ape doctor
    const doctorRes = await invokeCli(['doctor', '--json'], tempWorkspace);
    expect(doctorRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(doctorRes.stdout).healthy).toBe(true);

    // 3. ape version
    const versionRes = await invokeCli(['version', '--json'], tempWorkspace);
    expect(versionRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(versionRes.stdout).version).toBe('0.1.0');

    // 4. ape app list
    const appListRes = await invokeCli(['app', 'list', '--json'], tempWorkspace);
    expect(appListRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(appListRes.stdout).applications[0].id).toBe('orders-api');

    // 5. ape memory inspect
    const memInspectRes = await invokeCli(
      ['memory', 'inspect', '--app', 'orders-api', '--json'],
      tempWorkspace,
    );
    expect(memInspectRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(memInspectRes.stdout).records).toHaveLength(1);

    // 6. ape agent list
    const agentListRes = await invokeCli(['agent', 'list', '--json'], tempWorkspace);
    expect(agentListRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(agentListRes.stdout).agents.length).toBeGreaterThanOrEqual(3);

    // 7. ape task list
    const taskListRes = await invokeCli(
      ['task', 'list', '--status', 'completed', '--json'],
      tempWorkspace,
    );
    expect(taskListRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(taskListRes.stdout).tasks).toHaveLength(1);

    // 8. ape task inspect <taskId>
    const inspectRes = await invokeCli(
      ['task', 'inspect', 'task-orders-1', '--json'],
      tempWorkspace,
    );
    expect(inspectRes.code).toBe(EXIT_SUCCESS);
    const inspectedPayload = JSON.parse(inspectRes.stdout);
    expect(inspectedPayload.task.id).toBe('task-orders-1');
    expect(inspectedPayload.checkpoints).toHaveLength(1);

    // Missing task returns exit code 2
    const missingTaskRes = await invokeCli(['task', 'inspect', 'does-not-exist'], tempWorkspace);
    expect(missingTaskRes.code).toBe(EXIT_USAGE_ERROR);
    expect(missingTaskRes.stderr).toContain('not found');
  });

  it('executes the compiled CLI binary in a child Node process', async () => {
    const binPath = join(repoRoot, 'apps', 'cli', 'dist', 'bin.js');
    const { stdout } = await execFileAsync(process.execPath, [
      binPath,
      'version',
      '--cwd',
      tempWorkspace,
    ]);
    expect(stdout).toContain('APE CLI v0.1.0');
  });
});
