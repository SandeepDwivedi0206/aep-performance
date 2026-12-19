import {
  AgentAvailabilitySchema,
  AgentDefinitionSchema,
  AgentResultSchema,
  AgentTaskSchema,
  EntityNotFoundError,
  ValidationError,
  type AgentAvailability,
  type AgentCapability,
  type AgentContext,
  type AgentDefinition,
  type AgentResult,
  type AgentTask,
  type ValidatedAgentResult,
} from '@ape/shared';

export type SpecialistAgentHandler = (
  task: AgentTask,
  context: AgentContext,
) => Promise<ValidatedAgentResult | AgentResult>;

export type AgentExecutionOutcomeKind =
  'completed' | 'blocked' | 'needs_approval' | 'failed' | 'timeout' | 'cancelled';

export interface RegisteredAgentMetadata {
  readonly definition: AgentDefinition;
  readonly availability: AgentAvailability;
  readonly activeTasks: number;
  readonly completedTasksCount: number;
  readonly blockedTasksCount: number;
  readonly approvalRequiredTasksCount: number;
  readonly failedTasksCount: number;
  readonly timedOutTasksCount: number;
  readonly cancelledTasksCount: number;
  readonly capabilityFailureCounts: Readonly<Record<string, number>>;
  readonly registeredAt: string;
  readonly hasRuntimeHandler: boolean;
}

export interface AgentSelectionBreakdown {
  readonly specializationScore: number;
  readonly workloadScore: number;
  readonly reliabilityScore: number;
  readonly priorityMultiplier: number;
  readonly totalScore: number;
}

export interface AgentSelectionDecision {
  readonly agent: RegisteredAgentMetadata;
  readonly score: number;
  readonly breakdown: AgentSelectionBreakdown;
  readonly reassignedFrom: readonly string[];
}

export interface AgentReservation {
  readonly reservationId: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly reservedAt: string;
  readonly decision: AgentSelectionDecision;
  release(): void;
  isReleased(): boolean;
}

interface InternalAgentEntry {
  definition: ReturnType<typeof AgentDefinitionSchema.parse>;
  availability: AgentAvailability;
  activeTasks: number;
  activeReservations: Map<string, { taskId: string; reservedAt: string }>;
  completedTasksCount: number;
  blockedTasksCount: number;
  approvalRequiredTasksCount: number;
  failedTasksCount: number;
  timedOutTasksCount: number;
  cancelledTasksCount: number;
  failuresByCapability: Map<string, number>;
  registeredAt: string;
  handler?: SpecialistAgentHandler;
}

export interface AgentDiscoveryFilter {
  availability?: AgentAvailability;
  capabilityId?: string;
  tag?: string;
  readOnlyOnly?: boolean;
}

export interface CapabilityLookupOptions {
  onlyAvailable?: boolean;
  requireReadOnly?: boolean;
}

export interface SelectAgentOptions {
  excludedAgentIds?: readonly string[];
  allowFallbackToFailedAgents?: boolean;
  excludeDeterministicTestAgents?: boolean;
}

export class AgentRegistry {
  private readonly entries = new Map<string, InternalAgentEntry>();
  private reservationSeq = 0;

  public register(
    definitionInput: AgentDefinition,
    handler?: SpecialistAgentHandler,
    options: { replace?: boolean } = {},
  ): RegisteredAgentMetadata {
    const parsed = AgentDefinitionSchema.safeParse(definitionInput);
    if (!parsed.success) {
      throw new ValidationError('AgentDefinition failed contract validation', {
        issues: parsed.error.issues,
      });
    }
    const definition = parsed.data;

    const seenCapIds = new Set<string>();
    for (const cap of definition.capabilities) {
      if (seenCapIds.has(cap.id)) {
        throw new ValidationError(`Duplicate capability "${cap.id}" in agent "${definition.id}"`, {
          agentId: definition.id,
          capabilityId: cap.id,
        });
      }
      seenCapIds.add(cap.id);
    }

    if (this.entries.has(definition.id) && !options.replace) {
      throw new ValidationError(`Agent "${definition.id}" is already registered`, {
        agentId: definition.id,
      });
    }

    const entry: InternalAgentEntry = {
      definition,
      availability: 'available',
      activeTasks: 0,
      activeReservations: new Map(),
      completedTasksCount: 0,
      blockedTasksCount: 0,
      approvalRequiredTasksCount: 0,
      failedTasksCount: 0,
      timedOutTasksCount: 0,
      cancelledTasksCount: 0,
      failuresByCapability: new Map(),
      registeredAt: new Date().toISOString(),
      handler,
    };
    this.entries.set(definition.id, entry);
    return this.toMetadata(entry);
  }

  public unregister(agentId: string): boolean {
    return this.entries.delete(agentId);
  }

  public getAgent(agentId: string): RegisteredAgentMetadata | undefined {
    const entry = this.entries.get(agentId);
    return entry ? this.toMetadata(entry) : undefined;
  }

  public getHandler(agentId: string): SpecialistAgentHandler | undefined {
    return this.entries.get(agentId)?.handler;
  }

  public listAgents(filter: AgentDiscoveryFilter = {}): RegisteredAgentMetadata[] {
    const results: RegisteredAgentMetadata[] = [];

    for (const entry of this.entries.values()) {
      const effectiveAvailability = this.computeEffectiveAvailability(entry);

      if (filter.availability && effectiveAvailability !== filter.availability) {
        continue;
      }
      if (filter.readOnlyOnly && !entry.definition.readOnlyByDefault) {
        continue;
      }
      if (filter.tag && !entry.definition.tags.includes(filter.tag)) {
        continue;
      }
      if (
        filter.capabilityId &&
        !entry.definition.capabilities.some((c) => c.id === filter.capabilityId)
      ) {
        continue;
      }

      results.push(this.toMetadata(entry));
    }

    return results.sort((a, b) => a.definition.id.localeCompare(b.definition.id));
  }

  public findByCapability(
    capabilityId: string,
    options: CapabilityLookupOptions = {},
  ): RegisteredAgentMetadata[] {
    const onlyAvailable = options.onlyAvailable ?? true;
    const matches: RegisteredAgentMetadata[] = [];

    for (const entry of this.entries.values()) {
      const capability: AgentCapability | undefined = entry.definition.capabilities.find(
        (c) => c.id === capabilityId,
      );
      if (!capability) {
        continue;
      }
      if (
        options.requireReadOnly &&
        (!capability.readOnly || !entry.definition.readOnlyByDefault)
      ) {
        continue;
      }
      const effectiveAvailability = this.computeEffectiveAvailability(entry);
      if (onlyAvailable && effectiveAvailability !== 'available') {
        continue;
      }
      matches.push(this.toMetadata(entry));
    }

    return matches.sort((a, b) => a.definition.id.localeCompare(b.definition.id));
  }

  /**
   * Deterministic capability-driven agent selection policy considering:
   * 1. Required capability & read-only compatibility
   * 2. Availability & concurrency execution limits
   * 3. Previous execution failures & reassignment away from failed agents
   * 4. Agent specialization & focus
   * 5. Current workload headroom
   * 6. Task priority weighting
   */
  public selectBestAgent(
    task: AgentTask,
    options: SelectAgentOptions = {},
  ): AgentSelectionDecision | undefined {
    const hardExcluded = new Set(options.excludedAgentIds ?? []);
    const priorTaskFailedAgents = new Set(task.failedAgentIds ?? []);
    const allowFallback = options.allowFallbackToFailedAgents ?? true;
    const forbidDeterministicStub =
      options.excludeDeterministicTestAgents === true ||
      task.preferredSpecialization === 'live-runtime';

    // Respect explicit agent assignment if healthy and available
    if (
      task.assignedAgentId &&
      !hardExcluded.has(task.assignedAgentId) &&
      !priorTaskFailedAgents.has(task.assignedAgentId)
    ) {
      const pinnedEntry = this.entries.get(task.assignedAgentId);
      if (
        pinnedEntry &&
        (!forbidDeterministicStub || !pinnedEntry.definition.deterministicTestAgent) &&
        this.computeEffectiveAvailability(pinnedEntry) === 'available' &&
        pinnedEntry.definition.capabilities.some((c) => c.id === task.requiredCapability) &&
        (!task.readOnly || pinnedEntry.definition.readOnlyByDefault)
      ) {
        const scored = this.scoreCandidate(pinnedEntry, task);
        return {
          agent: this.toMetadata(pinnedEntry),
          score: scored.totalScore,
          breakdown: scored,
          reassignedFrom: [],
        };
      }
      return undefined;
    }

    const eligibleEntries: InternalAgentEntry[] = [];
    for (const entry of this.entries.values()) {
      if (hardExcluded.has(entry.definition.id)) {
        continue;
      }
      if (forbidDeterministicStub && entry.definition.deterministicTestAgent) {
        continue;
      }
      const cap = entry.definition.capabilities.find((c) => c.id === task.requiredCapability);
      if (!cap) {
        continue;
      }
      if (task.readOnly && (!cap.readOnly || !entry.definition.readOnlyByDefault)) {
        continue;
      }
      if (this.computeEffectiveAvailability(entry) !== 'available') {
        continue;
      }
      eligibleEntries.push(entry);
    }

    if (eligibleEntries.length === 0) {
      return undefined;
    }

    const freshCandidates = eligibleEntries.filter(
      (e) => !priorTaskFailedAgents.has(e.definition.id),
    );
    const pool =
      freshCandidates.length > 0 ? freshCandidates : allowFallback ? eligibleEntries : [];

    if (pool.length === 0) {
      return undefined;
    }

    const ranked = pool
      .map((entry) => ({
        entry,
        breakdown: this.scoreCandidate(entry, task),
      }))
      .sort(
        (a, b) =>
          b.breakdown.totalScore - a.breakdown.totalScore ||
          a.entry.definition.id.localeCompare(b.entry.definition.id),
      );

    const winner = ranked[0];
    if (!winner) {
      return undefined;
    }

    return {
      agent: this.toMetadata(winner.entry),
      score: winner.breakdown.totalScore,
      breakdown: winner.breakdown,
      reassignedFrom:
        freshCandidates.length > 0 && priorTaskFailedAgents.size > 0
          ? [...priorTaskFailedAgents]
          : [],
    };
  }

  /**
   * Atomically selects the highest-scoring eligible agent and reserves an execution slot
   * in one synchronous operation, preventing concurrent slot overbooking races.
   */
  public selectAndReserveBestAgent(
    task: AgentTask,
    options: SelectAgentOptions = {},
  ): AgentReservation | undefined {
    const decision = this.selectBestAgent(task, options);
    if (!decision) {
      return undefined;
    }

    const entry = this.entries.get(decision.agent.definition.id);
    if (!entry || this.computeEffectiveAvailability(entry) !== 'available') {
      return undefined;
    }

    const reservationId = `res-${++this.reservationSeq}`;
    const reservedAt = new Date().toISOString();
    entry.activeTasks += 1;
    entry.activeReservations.set(reservationId, { taskId: task.id, reservedAt });

    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      if (entry.activeReservations.delete(reservationId)) {
        entry.activeTasks = Math.max(0, entry.activeTasks - 1);
      }
    };

    return {
      reservationId,
      agentId: entry.definition.id,
      taskId: task.id,
      reservedAt,
      decision: {
        ...decision,
        agent: this.toMetadata(entry),
      },
      release,
      isReleased: () => released,
    };
  }

  /**
   * Determines whether any registered agent is capable of handling `task` and whether
   * unavailability is transient (`all_busy` due to active concurrency reservations)
   * or structural (`none_capable` because no healthy agent supports the capability).
   */
  public getCapabilityAvailabilityStatus(
    task: AgentTask,
    options: SelectAgentOptions = {},
  ): 'available' | 'all_busy' | 'none_capable' {
    const hardExcluded = new Set(options.excludedAgentIds ?? []);
    const priorTaskFailedAgents = new Set(task.failedAgentIds ?? []);
    const allowFallback = options.allowFallbackToFailedAgents ?? true;
    const forbidDeterministicStub =
      options.excludeDeterministicTestAgents === true ||
      task.preferredSpecialization === 'live-runtime';

    const matchesTask = (entry: InternalAgentEntry): boolean => {
      if (hardExcluded.has(entry.definition.id)) {
        return false;
      }
      if (forbidDeterministicStub && entry.definition.deterministicTestAgent) {
        return false;
      }
      const cap = entry.definition.capabilities.find((c) => c.id === task.requiredCapability);
      if (!cap) {
        return false;
      }
      if (task.readOnly && (!cap.readOnly || !entry.definition.readOnlyByDefault)) {
        return false;
      }
      if (entry.availability === 'unavailable') {
        return false;
      }
      if (!allowFallback && priorTaskFailedAgents.has(entry.definition.id)) {
        return false;
      }
      return true;
    };

    if (
      task.assignedAgentId &&
      !hardExcluded.has(task.assignedAgentId) &&
      !priorTaskFailedAgents.has(task.assignedAgentId)
    ) {
      const pinned = this.entries.get(task.assignedAgentId);
      if (!pinned || !matchesTask(pinned)) {
        return 'none_capable';
      }
      return this.computeEffectiveAvailability(pinned) === 'available' ? 'available' : 'all_busy';
    }

    let foundCapable = false;
    for (const entry of this.entries.values()) {
      if (!matchesTask(entry)) {
        continue;
      }
      foundCapable = true;
      if (this.computeEffectiveAvailability(entry) === 'available') {
        return 'available';
      }
    }

    return foundCapable ? 'all_busy' : 'none_capable';
  }

  public hasReservation(agentId: string, reservationId: string): boolean {
    const entry = this.entries.get(agentId);
    if (!entry) {
      return false;
    }
    return entry.activeReservations.has(reservationId);
  }

  public releaseAllReservations(): void {
    for (const entry of this.entries.values()) {
      entry.activeReservations.clear();
      entry.activeTasks = 0;
    }
  }

  public recordExecutionOutcome(
    agentId: string,
    capabilityId: string,
    outcome: boolean | AgentExecutionOutcomeKind,
  ): void {
    const entry = this.entries.get(agentId);
    if (!entry) {
      return;
    }
    const normalized: AgentExecutionOutcomeKind =
      typeof outcome === 'boolean' ? (outcome ? 'completed' : 'failed') : outcome;

    switch (normalized) {
      case 'completed':
        entry.completedTasksCount += 1;
        break;
      case 'blocked':
        entry.blockedTasksCount += 1;
        break;
      case 'needs_approval':
        entry.approvalRequiredTasksCount += 1;
        break;
      case 'cancelled':
        entry.cancelledTasksCount += 1;
        break;
      case 'timeout': {
        entry.timedOutTasksCount += 1;
        entry.failedTasksCount += 1;
        const prev = entry.failuresByCapability.get(capabilityId) ?? 0;
        entry.failuresByCapability.set(capabilityId, prev + 1);
        break;
      }
      case 'failed': {
        entry.failedTasksCount += 1;
        const prev = entry.failuresByCapability.get(capabilityId) ?? 0;
        entry.failuresByCapability.set(capabilityId, prev + 1);
        break;
      }
    }
  }

  public setAvailability(agentId: string, availability: AgentAvailability): void {
    const entry = this.entries.get(agentId);
    if (!entry) {
      throw new EntityNotFoundError('Agent', agentId);
    }
    const parsed = AgentAvailabilitySchema.safeParse(availability);
    if (!parsed.success) {
      throw new ValidationError(`Invalid agent availability "${String(availability)}"`, {
        agentId,
      });
    }
    entry.availability = parsed.data;
  }

  public isAvailable(agentId: string): boolean {
    const entry = this.entries.get(agentId);
    if (!entry) {
      return false;
    }
    return this.computeEffectiveAvailability(entry) === 'available';
  }

  public acquireSlot(agentId: string): () => void {
    const entry = this.entries.get(agentId);
    if (!entry) {
      throw new EntityNotFoundError('Agent', agentId);
    }
    if (this.computeEffectiveAvailability(entry) !== 'available') {
      throw new ValidationError(`Agent "${agentId}" is not currently available`, {
        agentId,
        availability: this.computeEffectiveAvailability(entry),
      });
    }
    const reservationId = `slot-${++this.reservationSeq}`;
    entry.activeTasks += 1;
    entry.activeReservations.set(reservationId, {
      taskId: 'direct-slot',
      reservedAt: new Date().toISOString(),
    });
    let released = false;
    return () => {
      if (!released) {
        released = true;
        if (entry.activeReservations.delete(reservationId)) {
          entry.activeTasks = Math.max(0, entry.activeTasks - 1);
        }
      }
    };
  }

  public validateTaskContract(
    agentId: string,
    taskInput: unknown,
  ): {
    definition: AgentDefinition;
    task: AgentTask;
  } {
    const entry = this.entries.get(agentId);
    if (!entry) {
      throw new EntityNotFoundError('Agent', agentId);
    }
    const parsedTask = AgentTaskSchema.safeParse(taskInput);
    if (!parsedTask.success) {
      throw new ValidationError('AgentTask failed contract validation prior to dispatch', {
        agentId,
        issues: parsedTask.error.issues,
      });
    }
    const task = parsedTask.data;
    const supportsCapability = entry.definition.capabilities.some(
      (c) => c.id === task.requiredCapability,
    );
    if (!supportsCapability) {
      throw new ValidationError(
        `Agent "${agentId}" does not declare required capability "${task.requiredCapability}"`,
        {
          agentId,
          requiredCapability: task.requiredCapability,
          declaredCapabilities: entry.definition.capabilities.map((c) => c.id),
        },
      );
    }
    return { definition: entry.definition, task };
  }

  public validateResultContract(
    agentId: string,
    taskId: string,
    resultInput: unknown,
  ): ValidatedAgentResult {
    const parsed = AgentResultSchema.safeParse(resultInput);
    if (!parsed.success) {
      throw new ValidationError('AgentResult failed contract validation', {
        agentId,
        taskId,
        issues: parsed.error.issues,
      });
    }
    if (parsed.data.agentId !== agentId || parsed.data.taskId !== taskId) {
      throw new ValidationError('AgentResult identity fields do not match dispatched task/agent', {
        expectedAgentId: agentId,
        actualAgentId: parsed.data.agentId,
        expectedTaskId: taskId,
        actualTaskId: parsed.data.taskId,
      });
    }
    return parsed.data;
  }

  private scoreCandidate(entry: InternalAgentEntry, task: AgentTask): AgentSelectionBreakdown {
    const cap = entry.definition.capabilities.find((c) => c.id === task.requiredCapability);
    const capWeight = (cap?.specializationWeight ?? 5) * 10;
    const focusBonus = Math.round((10 / entry.definition.capabilities.length) * 100) / 100;

    let specializationBonus = 0;
    const specTags = entry.definition.specializationTags ?? [];
    if (
      task.preferredSpecialization &&
      (specTags.includes(task.preferredSpecialization) ||
        entry.definition.tags.includes(task.preferredSpecialization))
    ) {
      specializationBonus += 35;
    }

    const specializationScore = capWeight + focusBonus + specializationBonus;

    const maxConc = entry.definition.maxConcurrency;
    const freeSlots = Math.max(0, maxConc - entry.activeTasks);
    const workloadRatio = freeSlots / maxConc;
    const workloadScore = workloadRatio * 30 + Math.min(10, freeSlots) * 2;

    const capFailures = entry.failuresByCapability.get(task.requiredCapability) ?? 0;
    const priorTaskFailurePenalty = (task.failedAgentIds ?? []).includes(entry.definition.id)
      ? 60
      : 0;
    const reliabilityScore =
      Math.min(20, entry.completedTasksCount * 2) -
      capFailures * 25 -
      entry.failedTasksCount * 10 -
      priorTaskFailurePenalty;

    const priorityMultiplier = task.priority >= 8 ? 1.25 : task.priority <= 3 ? 0.9 : 1;
    const totalScore =
      Math.round(
        (specializationScore * priorityMultiplier + workloadScore + reliabilityScore) * 100,
      ) / 100;

    return {
      specializationScore,
      workloadScore,
      reliabilityScore,
      priorityMultiplier,
      totalScore,
    };
  }

  private computeEffectiveAvailability(entry: InternalAgentEntry): AgentAvailability {
    if (entry.availability === 'unavailable') {
      return 'unavailable';
    }
    if (entry.activeTasks >= entry.definition.maxConcurrency || entry.availability === 'busy') {
      return 'busy';
    }
    return 'available';
  }

  private toMetadata(entry: InternalAgentEntry): RegisteredAgentMetadata {
    const capabilityFailureCounts: Record<string, number> = {};
    for (const [capId, count] of entry.failuresByCapability.entries()) {
      capabilityFailureCounts[capId] = count;
    }
    return {
      definition: entry.definition,
      availability: this.computeEffectiveAvailability(entry),
      activeTasks: entry.activeTasks,
      completedTasksCount: entry.completedTasksCount,
      blockedTasksCount: entry.blockedTasksCount,
      approvalRequiredTasksCount: entry.approvalRequiredTasksCount,
      failedTasksCount: entry.failedTasksCount,
      timedOutTasksCount: entry.timedOutTasksCount,
      cancelledTasksCount: entry.cancelledTasksCount,
      capabilityFailureCounts,
      registeredAt: entry.registeredAt,
      hasRuntimeHandler: entry.handler !== undefined,
    };
  }
}
