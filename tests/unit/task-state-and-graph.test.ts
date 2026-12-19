import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskGraph, TaskStateManager } from '@ape/orchestrator';
import { InvalidStateTransitionError, ValidationError } from '@ape/shared';

describe('TaskStateManager & TaskGraph', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-task-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists full task lifecycle, attempts, timestamps, and survives restarts', async () => {
    const manager1 = new TaskStateManager(tempDir);
    await manager1.initialize();

    const created = await manager1.createTask({
      id: 'task-discover-1',
      applicationId: 'shop-api',
      title: 'Discover Catalog Endpoints',
      description: 'Inspect catalog OpenAPI and surface',
      requiredCapability: 'app-surface-discovery',
      maxAttempts: 3,
    });

    expect(created.status).toBe('pending');
    expect(created.attempts).toBe(0);
    expect(created.timestamps.startedAt).toBeUndefined();

    const running = await manager1.transitionTask('task-discover-1', 'running', {
      assignedAgentId: 'app-surface-inspector',
    });
    expect(running.status).toBe('running');
    expect(running.attempts).toBe(1);
    expect(running.timestamps.startedAt).toBeDefined();

    const completed = await manager1.transitionTask('task-discover-1', 'completed');
    expect(completed.status).toBe('completed');
    expect(completed.timestamps.completedAt).toBeDefined();

    // Restart simulation
    const manager2 = new TaskStateManager(tempDir);
    const reloaded = await manager2.getTask('task-discover-1');
    expect(reloaded?.status).toBe('completed');
    expect(reloaded?.attempts).toBe(1);
    expect(reloaded?.assignedAgentId).toBe('app-surface-inspector');

    const completedList = await manager2.listTasks({ status: 'completed' });
    expect(completedList.map((t) => t.id)).toEqual(['task-discover-1']);
  });

  it('prevents invalid finite-state-machine transitions and enforces maxAttempts', async () => {
    const manager = new TaskStateManager(tempDir);
    await manager.initialize();

    await manager.createTask({
      id: 'task-fsm',
      title: 'FSM Check',
      description: 'Verify invalid transitions',
      requiredCapability: 'app-surface-discovery',
      maxAttempts: 2,
    });

    // Cannot jump directly from pending to completed
    await expect(manager.transitionTask('task-fsm', 'completed')).rejects.toThrow(
      InvalidStateTransitionError,
    );

    // Attempt 1 -> fail -> retry pending -> Attempt 2 -> fail -> retry denied!
    await manager.transitionTask('task-fsm', 'running');
    // Normal running -> pending without recovery flag is invalid
    await expect(manager.transitionTask('task-fsm', 'pending')).rejects.toThrow(
      InvalidStateTransitionError,
    );

    await manager.transitionTask('task-fsm', 'failed', { lastError: 'Transient timeout' });
    await manager.transitionTask('task-fsm', 'pending');
    await manager.transitionTask('task-fsm', 'running');
    await manager.transitionTask('task-fsm', 'failed', { lastError: 'Second timeout' });

    // Attempts === 2 === maxAttempts -> cannot transition back to pending
    await expect(manager.transitionTask('task-fsm', 'pending')).rejects.toThrow(
      InvalidStateTransitionError,
    );

    // Terminal state immutability check
    await manager.createTask({
      id: 'task-terminal',
      title: 'Terminal Check',
      description: 'Terminal check',
      requiredCapability: 'app-surface-discovery',
    });
    await manager.transitionTask('task-terminal', 'running');
    await manager.transitionTask('task-terminal', 'completed');

    await expect(manager.transitionTask('task-terminal', 'running')).rejects.toThrow(
      InvalidStateTransitionError,
    );
    await expect(manager.transitionTask('task-terminal', 'cancelled')).rejects.toThrow(
      InvalidStateTransitionError,
    );
  });

  it('persists checkpoints and recovers interrupted running tasks cleanly', async () => {
    const manager = new TaskStateManager(tempDir);
    await manager.initialize();

    await manager.createTask({
      id: 'task-interrupted-resumable',
      title: 'Resumable Interrupted Task',
      description: 'Should requeue to pending with checkpoint',
      requiredCapability: 'app-surface-discovery',
      maxAttempts: 3,
    });
    await manager.createTask({
      id: 'task-interrupted-exhausted',
      title: 'Exhausted Interrupted Task',
      description: 'Should fail because maxAttempts is 1',
      requiredCapability: 'app-surface-discovery',
      maxAttempts: 1,
    });

    await manager.transitionTask('task-interrupted-resumable', 'running');
    const chk = await manager.recordCheckpoint({
      id: 'chk-step-2',
      taskId: 'task-interrupted-resumable',
      agentId: 'app-surface-inspector',
      attempt: 1,
      stepName: 'parsed-openapi-endpoints',
      progressPercent: 60,
      state: { discoveredEndpoints: 12 },
    });

    await manager.transitionTask('task-interrupted-exhausted', 'running');

    // Simulate process restart and recovery sweep
    const restartedManager = new TaskStateManager(tempDir);
    const recovery = await restartedManager.recoverInterruptedTasks();

    expect(recovery.requeuedTasks.map((t) => t.id)).toEqual(['task-interrupted-resumable']);
    expect(recovery.exhaustedTasks.map((t) => t.id)).toEqual(['task-interrupted-exhausted']);
    expect(recovery.latestCheckpoints['task-interrupted-resumable']?.id).toBe(chk.id);

    const requeued = await restartedManager.getTask('task-interrupted-resumable');
    expect(requeued?.status).toBe('pending');
    expect(requeued?.lastCheckpointId).toBe('chk-step-2');

    const exhausted = await restartedManager.getTask('task-interrupted-exhausted');
    expect(exhausted?.status).toBe('failed');
  });

  it('resolves DAG task dependencies, detects cycles, and identifies blocked downstream tasks', async () => {
    const manager = new TaskStateManager(tempDir);
    await manager.initialize();

    const t1 = await manager.createTask({
      id: 't1-surface',
      title: 'Surface',
      description: 'Step 1',
      requiredCapability: 'cap-1',
    });
    const t2 = await manager.createTask({
      id: 't2-correlate',
      title: 'Correlate',
      description: 'Step 2',
      requiredCapability: 'cap-2',
      dependencies: [{ taskId: 't1-surface', type: 'must_complete' }],
    });
    const t3 = await manager.createTask({
      id: 't3-journey',
      title: 'Journey',
      description: 'Step 3',
      requiredCapability: 'cap-3',
      dependencies: [{ taskId: 't2-correlate', type: 'must_complete' }],
    });

    const evalInitial = TaskGraph.evaluate([t1, t2, t3]);
    expect(evalInitial.eligibleTasks.map((t) => t.id)).toEqual(['t1-surface']);
    expect(evalInitial.newlyBlocked).toHaveLength(0);

    // Fail t1 -> t2 becomes newly blocked!
    await manager.transitionTask('t1-surface', 'running');
    const t1Failed = await manager.transitionTask('t1-surface', 'failed', {
      lastError: 'Endpoint unreachable',
    });
    const evalAfterFailure = TaskGraph.evaluate([t1Failed, t2, t3]);
    expect(evalAfterFailure.eligibleTasks).toHaveLength(0);
    expect(evalAfterFailure.newlyBlocked.map((b) => b.task.id)).toEqual(['t2-correlate']);

    // Cycle detection test
    expect(() =>
      TaskGraph.validateDag([
        { ...t1, dependencies: [{ taskId: 't3-journey', type: 'must_complete' }] },
        t2,
        t3,
      ]),
    ).toThrow(ValidationError);
  });
});
