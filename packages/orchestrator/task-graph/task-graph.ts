import { ValidationError, type AgentTask } from '@ape/shared';

export interface BlockedTaskResolution {
  readonly task: AgentTask;
  readonly blockingTaskIds: string[];
  readonly reason: string;
}

export interface CancelledTaskPropagation {
  readonly task: AgentTask;
  readonly cancelledByTaskIds: string[];
  readonly reason: string;
}

export interface UnblockableTaskResolution {
  readonly task: AgentTask;
  readonly resolvedDependencyIds: string[];
}

export interface FailedInvestigationResolution {
  readonly task: AgentTask;
  readonly failedDependencyIds: string[];
  readonly reason: string;
}

export interface TaskGraphEvaluation {
  readonly eligibleTasks: AgentTask[];
  readonly newlyBlocked: BlockedTaskResolution[];
  readonly newlyCancelled: CancelledTaskPropagation[];
  readonly unblockableTasks: UnblockableTaskResolution[];
  readonly failedInvestigationTasks: FailedInvestigationResolution[];
  readonly activeTasks: AgentTask[];
  readonly isSettled: boolean;
  readonly allCompleted: boolean;
}

export function validateTaskDag(tasks: readonly AgentTask[]): void {
  const byId = new Map<string, AgentTask>();
  for (const task of tasks) {
    if (byId.has(task.id)) {
      throw new ValidationError(`Duplicate task ID "${task.id}" in task graph`, {
        taskId: task.id,
      });
    }
    byId.set(task.id, task);
  }

  for (const task of tasks) {
    for (const dep of task.dependencies) {
      if (dep.taskId === task.id) {
        throw new ValidationError(`Task "${task.id}" cannot depend on itself`, {
          taskId: task.id,
        });
      }
      if (!byId.has(dep.taskId)) {
        throw new ValidationError(`Task "${task.id}" depends on unknown task "${dep.taskId}"`, {
          taskId: task.id,
          missingDependencyId: dep.taskId,
        });
      }
    }
  }

  // Cycle detection via 3-color DFS (0 = unvisited, 1 = visiting, 2 = visited)
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);

    const node = byId.get(id);
    if (node) {
      for (const dep of node.dependencies) {
        const depState = state.get(dep.taskId) ?? 0;
        if (depState === 1) {
          const cycleStartIdx = stack.indexOf(dep.taskId);
          const cyclePath = [...stack.slice(cycleStartIdx), dep.taskId];
          throw new ValidationError(
            `Circular task dependency detected: ${cyclePath.join(' -> ')}`,
            { cyclePath },
          );
        }
        if (depState === 0) {
          visit(dep.taskId);
        }
      }
    }

    stack.pop();
    state.set(id, 2);
  };

  for (const task of tasks) {
    if ((state.get(task.id) ?? 0) === 0) {
      visit(task.id);
    }
  }
}

export function topologicalSortTasks(tasks: readonly AgentTask[]): AgentTask[] {
  validateTaskDag(tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const ordered: AgentTask[] = [];

  const visit = (task: AgentTask): void => {
    if (visited.has(task.id)) {
      return;
    }
    visited.add(task.id);
    for (const dep of task.dependencies) {
      const upstream = byId.get(dep.taskId);
      if (upstream) {
        visit(upstream);
      }
    }
    ordered.push(task);
  };

  const sortedInput = [...tasks].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
  for (const task of sortedInput) {
    visit(task);
  }
  return ordered;
}

export function evaluateTaskGraph(tasks: readonly AgentTask[]): TaskGraphEvaluation {
  validateTaskDag(tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const eligibleTasks: AgentTask[] = [];
  const newlyBlocked: BlockedTaskResolution[] = [];
  const newlyCancelled: CancelledTaskPropagation[] = [];
  const unblockableTasks: UnblockableTaskResolution[] = [];
  const failedInvestigationTasks: FailedInvestigationResolution[] = [];
  const activeTasks: AgentTask[] = [];

  for (const task of tasks) {
    if (task.status === 'running') {
      activeTasks.push(task);
      continue;
    }

    // Re-evaluate blocked tasks waiting on dynamic prerequisite investigations or unapproved upstream tasks
    if (task.status === 'blocked') {
      if (
        task.blockedReasonType === 'awaiting_investigation' ||
        task.blockedReasonType === 'upstream_dependency'
      ) {
        const mustDeps = task.dependencies.filter((d) => d.type === 'must_complete');
        if (mustDeps.length > 0) {
          const cancelledUps = mustDeps
            .map((d) => byId.get(d.taskId))
            .filter((u): u is AgentTask => u !== undefined && u.status === 'cancelled');
          const failedUps = mustDeps
            .map((d) => byId.get(d.taskId))
            .filter((u): u is AgentTask => u !== undefined && u.status === 'failed');
          const blockedUps = mustDeps
            .map((d) => byId.get(d.taskId))
            .filter((u): u is AgentTask => u !== undefined && u.status === 'blocked');
          const needsApprovalUps = mustDeps
            .map((d) => byId.get(d.taskId))
            .filter((u): u is AgentTask => u !== undefined && u.status === 'needs_approval');
          const allSatisfied = mustDeps.every((d) => {
            const u = byId.get(d.taskId);
            return u !== undefined && u.status === 'completed';
          });
          const anyPendingApprovalReset = mustDeps.some((d) => {
            const u = byId.get(d.taskId);
            return u !== undefined && (u.status === 'pending' || u.status === 'running');
          });

          if (cancelledUps.length > 0) {
            newlyCancelled.push({
              task,
              cancelledByTaskIds: cancelledUps.map((u) => u.id),
              reason: `Cancelled due to upstream cancellation: ${cancelledUps.map((u) => u.id).join(', ')}`,
            });
          } else if (failedUps.length > 0 && task.blockedReasonType === 'awaiting_investigation') {
            failedInvestigationTasks.push({
              task,
              failedDependencyIds: failedUps.map((u) => u.id),
              reason: `Prerequisite investigation task(s) failed: ${failedUps.map((u) => u.id).join(', ')}`,
            });
          } else if (
            allSatisfied ||
            (task.blockedReasonType === 'upstream_dependency' &&
              anyPendingApprovalReset &&
              failedUps.length === 0 &&
              blockedUps.length === 0 &&
              needsApprovalUps.length === 0)
          ) {
            if (task.attempts < task.maxAttempts) {
              unblockableTasks.push({
                task,
                resolvedDependencyIds: mustDeps.map((d) => d.taskId),
              });
            }
          }
        }
      }
      continue;
    }

    if (task.status !== 'pending') {
      continue;
    }

    const blockingIds: string[] = [];
    const cancelledIds: string[] = [];
    let waitingOnUpstream = false;

    for (const dep of task.dependencies) {
      const upstream = byId.get(dep.taskId);
      if (!upstream) {
        blockingIds.push(dep.taskId);
        continue;
      }

      if (dep.type === 'must_complete') {
        if (upstream.status === 'completed') {
          continue;
        }
        if (upstream.status === 'cancelled') {
          cancelledIds.push(upstream.id);
        } else if (
          upstream.status === 'failed' ||
          upstream.status === 'blocked' ||
          upstream.status === 'needs_approval'
        ) {
          blockingIds.push(upstream.id);
        } else {
          waitingOnUpstream = true;
        }
      } else {
        // optional dependency: wait only while upstream is still pending or running
        if (upstream.status === 'pending' || upstream.status === 'running') {
          waitingOnUpstream = true;
        }
      }
    }

    if (cancelledIds.length > 0 && blockingIds.length === 0) {
      newlyCancelled.push({
        task,
        cancelledByTaskIds: cancelledIds,
        reason: `Cancelled by upstream task cancellation: ${cancelledIds.join(', ')}`,
      });
    } else if (blockingIds.length > 0) {
      newlyBlocked.push({
        task,
        blockingTaskIds: blockingIds,
        reason: `Blocked by upstream dependency failure/block: ${blockingIds.join(', ')}`,
      });
    } else if (!waitingOnUpstream) {
      eligibleTasks.push(task);
    }
  }

  eligibleTasks.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const isSettled =
    activeTasks.length === 0 &&
    eligibleTasks.length === 0 &&
    newlyBlocked.length === 0 &&
    newlyCancelled.length === 0 &&
    unblockableTasks.length === 0 &&
    failedInvestigationTasks.length === 0;
  const allCompleted = tasks.length > 0 && tasks.every((t) => t.status === 'completed');

  return {
    eligibleTasks,
    newlyBlocked,
    newlyCancelled,
    unblockableTasks,
    failedInvestigationTasks,
    activeTasks,
    isSettled,
    allCompleted,
  };
}

/**
 * Directed Acyclic Graph (DAG) validator and dependency resolver for orchestration tasks.
 */
export const TaskGraph = {
  validateDag: validateTaskDag,
  topologicalSort: topologicalSortTasks,
  evaluate: evaluateTaskGraph,
} as const;
