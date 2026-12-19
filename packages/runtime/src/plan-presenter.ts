import { TaskGraph } from '@ape/orchestrator';
import { redactSensitiveText, redactUnknownValue } from '@ape/policy';
import { type AgentTask, type OrchestrationPlan } from '@ape/shared';

export interface PlanPresentationInput {
  readonly planId?: string;
  readonly objective: string;
  readonly status?: string;
  readonly tasks: readonly AgentTask[];
  readonly missingCapabilities?: readonly string[];
  readonly notes?: readonly string[];
}

export interface PresentedPlanTask {
  readonly taskId: string;
  readonly title: string;
  readonly requiredCapability: string;
  readonly assignedAgentId?: string;
  readonly status: AgentTask['status'];
  readonly dependencies: readonly string[];
  readonly readOnly: boolean;
  readonly requiresApproval: boolean;
  readonly approvedBy?: string;
  readonly targetUrl?: string;
  readonly policyNotes: readonly string[];
}

export interface ExecutionPlanWave {
  readonly waveNumber: number;
  readonly tasks: readonly PresentedPlanTask[];
}

export interface PresentedExecutionPlan {
  readonly planId: string;
  readonly objective: string;
  readonly status: string;
  readonly totalTasks: number;
  readonly waves: readonly ExecutionPlanWave[];
  readonly approvalRequiredTaskIds: readonly string[];
  readonly missingCapabilities: readonly string[];
  readonly notes: readonly string[];
}

function isOrchestrationPlan(
  input: OrchestrationPlan | PlanPresentationInput,
): input is OrchestrationPlan {
  return 'id' in input && 'plannerId' in input;
}

function computeTaskWaves(tasks: readonly AgentTask[]): AgentTask[][] {
  if (tasks.length === 0) {
    return [];
  }

  let ordered: AgentTask[];
  try {
    ordered = TaskGraph.topologicalSort(tasks);
  } catch {
    ordered = [...tasks];
  }

  const waveMap = new Map<string, number>();
  const taskIdSet = new Set(ordered.map((t) => t.id));

  for (const task of ordered) {
    let maxDepWave = -1;
    for (const dep of task.dependencies) {
      if (taskIdSet.has(dep.taskId)) {
        const depWave = waveMap.get(dep.taskId) ?? 0;
        if (depWave > maxDepWave) {
          maxDepWave = depWave;
        }
      }
    }
    waveMap.set(task.id, maxDepWave + 1);
  }

  const grouped = new Map<number, AgentTask[]>();
  for (const task of ordered) {
    const wave = waveMap.get(task.id) ?? 0;
    const bucket = grouped.get(wave);
    if (bucket) {
      bucket.push(task);
    } else {
      grouped.set(wave, [task]);
    }
  }

  const sortedWaveNumbers = [...grouped.keys()].sort((a, b) => a - b);
  return sortedWaveNumbers.map((num) => grouped.get(num) ?? []);
}

function buildPolicyNotes(task: AgentTask): string[] {
  const notes: string[] = [];
  notes.push(task.readOnly ? 'read-only' : 'mutating');
  if (task.requiresApproval) {
    notes.push(task.approvedBy ? `approved-by:${task.approvedBy}` : 'approval-required');
  }
  if (task.blockedReasonType === 'no_capable_agent') {
    notes.push('missing-capability');
  }
  return notes;
}

/**
 * Formats dynamic orchestration plans and task DAGs into structured JSON view models
 * and human-readable terminal / Markdown dependency trees.
 */
export class ExecutionPlanPresenter {
  private readonly knownSecrets: readonly string[];

  public constructor(knownSecrets: readonly string[] = []) {
    this.knownSecrets = knownSecrets;
  }

  public buildViewModel(input: OrchestrationPlan | PlanPresentationInput): PresentedExecutionPlan {
    const planId = isOrchestrationPlan(input) ? input.id : (input.planId ?? 'dynamic-plan');
    const objective = redactSensitiveText(input.objective, this.knownSecrets).value;
    const status = input.status ?? 'draft';
    const tasks = input.tasks;
    const rawWaves = computeTaskWaves(tasks);

    const approvalRequiredTaskIds: string[] = [];
    const missingSet = new Set<string>(
      isOrchestrationPlan(input) ? [] : (input.missingCapabilities ?? []),
    );

    const waves: ExecutionPlanWave[] = rawWaves.map((waveTasks, idx) => ({
      waveNumber: idx + 1,
      tasks: waveTasks.map((task) => {
        if (task.requiresApproval) {
          approvalRequiredTaskIds.push(task.id);
        }
        if (task.blockedReasonType === 'no_capable_agent') {
          missingSet.add(task.requiredCapability);
        }
        return {
          taskId: task.id,
          title: redactSensitiveText(task.title, this.knownSecrets).value,
          requiredCapability: task.requiredCapability,
          assignedAgentId: task.assignedAgentId,
          status: task.status,
          dependencies: task.dependencies.map((d) => d.taskId),
          readOnly: task.readOnly,
          requiresApproval: task.requiresApproval,
          approvedBy: task.approvedBy,
          targetUrl: task.targetUrl
            ? redactSensitiveText(task.targetUrl, this.knownSecrets).value
            : undefined,
          policyNotes: buildPolicyNotes(task),
        };
      }),
    }));

    const notes = (input.notes ?? []).map((n) => redactSensitiveText(n, this.knownSecrets).value);

    return {
      planId,
      objective,
      status,
      totalTasks: tasks.length,
      waves,
      approvalRequiredTaskIds,
      missingCapabilities: [...missingSet],
      notes,
    };
  }

  public renderTerminal(input: OrchestrationPlan | PlanPresentationInput): string {
    const vm = this.buildViewModel(input);
    const lines: string[] = [
      `Execution Plan: ${vm.planId} (${vm.status})`,
      `Objective: ${vm.objective}`,
      `Tasks: ${vm.totalTasks} across ${vm.waves.length} wave(s)`,
    ];

    if (vm.waves.length === 0) {
      lines.push('  (no tasks scheduled)');
    }

    for (const wave of vm.waves) {
      lines.push(`Wave ${wave.waveNumber}:`);
      for (let i = 0; i < wave.tasks.length; i++) {
        const task = wave.tasks[i];
        if (!task) {
          continue;
        }
        const branch = i === wave.tasks.length - 1 ? '└─' : '├─';
        const agentLabel = task.assignedAgentId ?? 'unassigned';
        const badges = [
          task.readOnly ? 'READ-ONLY' : 'MUTATING',
          task.requiresApproval
            ? task.approvedBy
              ? `APPROVED:${task.approvedBy}`
              : 'APPROVAL REQUIRED'
            : null,
        ]
          .filter((b): b is string => b !== null)
          .join(', ');
        const depText =
          task.dependencies.length > 0
            ? ` | depends on: [${task.dependencies.join(', ')}]`
            : ' | root';
        lines.push(
          `  ${branch} [${task.status}] ${task.taskId}: ${task.title} (cap: ${task.requiredCapability}, agent: ${agentLabel}) [${badges}]${depText}`,
        );
      }
    }

    if (vm.approvalRequiredTaskIds.length > 0) {
      lines.push(`Approval Required Tasks: ${vm.approvalRequiredTaskIds.join(', ')}`);
    }

    if (vm.missingCapabilities.length > 0) {
      lines.push(`Missing Capabilities: ${vm.missingCapabilities.join(', ')}`);
    }

    if (vm.notes.length > 0) {
      lines.push('Notes:');
      for (const note of vm.notes) {
        lines.push(`  - ${note}`);
      }
    }

    return redactSensitiveText(lines.join('\n'), this.knownSecrets).value;
  }

  public renderMarkdown(input: OrchestrationPlan | PlanPresentationInput): string {
    const vm = this.buildViewModel(input);
    const lines: string[] = [
      `## Execution Plan \`${vm.planId}\` (${vm.status})`,
      '',
      `**Objective:** ${vm.objective}`,
      `**Total Tasks:** ${vm.totalTasks} | **Waves:** ${vm.waves.length}`,
      '',
    ];

    for (const wave of vm.waves) {
      lines.push(`### Wave ${wave.waveNumber}`);
      lines.push('');
      lines.push('| Task ID | Title | Capability | Agent | Dependencies | Policy | Status |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const task of wave.tasks) {
        const deps = task.dependencies.length > 0 ? task.dependencies.join(', ') : 'none';
        const agent = task.assignedAgentId ?? 'unassigned';
        const policy = task.policyNotes.join(', ');
        lines.push(
          `| \`${task.taskId}\` | ${task.title} | \`${task.requiredCapability}\` | \`${agent}\` | ${deps} | ${policy} | \`${task.status}\` |`,
        );
      }
      lines.push('');
    }

    if (vm.approvalRequiredTaskIds.length > 0) {
      lines.push(
        `**Approval Required:** ${vm.approvalRequiredTaskIds.map((id) => `\`${id}\``).join(', ')}`,
      );
      lines.push('');
    }

    if (vm.missingCapabilities.length > 0) {
      lines.push(
        `**Missing Capabilities:** ${vm.missingCapabilities.map((c) => `\`${c}\``).join(', ')}`,
      );
      lines.push('');
    }

    return redactSensitiveText(lines.join('\n').trimEnd(), this.knownSecrets).value;
  }

  public renderJson(input: OrchestrationPlan | PlanPresentationInput): string {
    const vm = this.buildViewModel(input);
    const safe = redactUnknownValue(vm, this.knownSecrets).value;
    return JSON.stringify(safe, null, 2);
  }
}
