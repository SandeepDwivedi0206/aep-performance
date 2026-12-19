import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  ConflictRecordSchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  canonicalJsonStringify,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AgentFinding,
  type AgentTask,
  type ApePaths,
  type ConflictCandidate,
  type ConflictRecord,
  type ConflictResolutionHistoryEntry,
  type EvidenceReference,
  type SharedContextFact,
  type ValidatedAgentResult,
} from '@ape/shared';

const ConflictStoreFileSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  orchestrationId: SafeIdentifierSchema,
  updatedAt: z.string().datetime({ offset: true }),
  observations: z.array(
    z.object({
      finding: z.custom<AgentFinding>((val) => val !== null && typeof val === 'object'),
      taskId: SafeIdentifierSchema,
      agentId: SafeIdentifierSchema,
      confidence: z.number().min(0).max(1),
      environment: z.string(),
      evidence: z.array(
        z.custom<EvidenceReference>((val) => val !== null && typeof val === 'object'),
      ),
      recordedAt: z.string().datetime({ offset: true }),
    }),
  ),
  conflicts: z.array(ConflictRecordSchema),
});

export interface ConflictVerificationRequest {
  readonly conflictId: string;
  readonly subject: string;
  readonly attribute: string;
  readonly competingValues: unknown[];
  readonly requiredCapability: string;
  readonly reverificationRound?: number;
}

export interface ConflictEvaluationOutcome {
  readonly detectedConflicts: ConflictRecord[];
  readonly resolvedConflicts: ConflictRecord[];
  readonly unresolvedConflicts: ConflictRecord[];
  readonly verificationRequests: ConflictVerificationRequest[];
}

const AMBIGUOUS_SCORE_MARGIN = 0.22;

const EVIDENCE_TYPE_WEIGHTS: Record<EvidenceReference['type'], number> = {
  http_observation: 0.35,
  artifact_file: 0.32,
  memory_record: 0.22,
  log_excerpt: 0.2,
  config_reference: 0.14,
  analysis_note: 0.08,
};

/**
 * Evidence-based conflict detection and resolution service.
 * Never silently overwrites contradictory findings; preserves all competing claims,
 * evaluates evidence strength/freshness/environment/confidence, and triggers verification tasks when ambiguous.
 */
export class ConflictResolutionService {
  private readonly paths: ApePaths;

  public constructor(workspaceRoot: string) {
    this.paths = resolveApePaths(workspaceRoot);
  }

  public async evaluateResultFindings(params: {
    orchestrationId: string;
    task: AgentTask;
    result: ValidatedAgentResult;
    targetEnvironment?: string;
    verificationCapability?: string;
    acceptedEvidence?: readonly EvidenceReference[];
    authoritativeFacts?: Readonly<Record<string, SharedContextFact>>;
  }): Promise<ConflictEvaluationOutcome> {
    const validOrchId = this.validateId(params.orchestrationId, 'orchestrationId');
    const filePath = this.resolveConflictFilePath(validOrchId);

    return withFileLock(filePath, async () => {
      const store = await this.readStoreUnlocked(filePath, validOrchId);
      const now = new Date().toISOString();
      const defaultEnv = params.targetEnvironment ?? 'default';
      const availableEvidence = params.acceptedEvidence ?? params.result.evidence;

      const authoritativeFactByKey = new Map<string, SharedContextFact>();
      for (const [k, fact] of Object.entries(params.authoritativeFacts ?? {})) {
        if (fact.status === 'authoritative') {
          authoritativeFactByKey.set(k.toLowerCase(), fact);
        }
      }

      const detectedConflicts: ConflictRecord[] = [];
      const resolvedConflicts: ConflictRecord[] = [];
      const unresolvedConflicts: ConflictRecord[] = [];
      const verificationRequests: ConflictVerificationRequest[] = [];

      for (const finding of params.result.findings) {
        if (!finding.subject || !finding.attribute || finding.value === undefined) {
          continue;
        }

        const linkedEvidence = this.resolveFindingEvidence(finding, availableEvidence);
        const obsEnv = finding.environment ?? defaultEnv;

        store.observations.push({
          finding,
          taskId: params.task.id,
          agentId: params.result.agentId,
          confidence: params.result.confidence,
          environment: obsEnv,
          evidence: linkedEvidence,
          recordedAt: now,
        });

        const matchingObservations = store.observations.filter(
          (obs) =>
            obs.finding.subject?.toLowerCase() === finding.subject?.toLowerCase() &&
            obs.finding.attribute?.toLowerCase() === finding.attribute?.toLowerCase(),
        );

        const existingConflict = store.conflicts.find(
          (c) =>
            c.subject.toLowerCase() === finding.subject?.toLowerCase() &&
            c.attribute.toLowerCase() === finding.attribute?.toLowerCase(),
        );

        const claimKeyLower = `${finding.subject.toLowerCase()}::${finding.attribute.toLowerCase()}`;
        const existingAuthoritativeFact = authoritativeFactByKey.get(claimKeyLower);

        const isVerificationResponse =
          existingConflict?.verificationTaskId !== undefined &&
          existingConflict.verificationTaskId === params.task.id;

        const distinctValueKeys = new Set(
          matchingObservations.map((o) => canonicalJsonStringify(o.finding.value)),
        );

        // If an authoritative fact already exists (e.g. objective seed) and an unverified finding contradicts it,
        // record a protected conflict record preserving the authoritative value so heuristic scoring never overwrites it.
        const contradictsAuthoritativeFact =
          existingAuthoritativeFact !== undefined &&
          canonicalJsonStringify(existingAuthoritativeFact.value) !==
            canonicalJsonStringify(finding.value);

        if (
          distinctValueKeys.size < 2 &&
          !contradictsAuthoritativeFact &&
          !isVerificationResponse
        ) {
          continue;
        }

        const scoredCandidates = this.scoreCandidates(matchingObservations, defaultEnv);
        const distinctEnvs = new Set(matchingObservations.map((o) => o.environment));

        const isNewConflict = existingConflict === undefined;
        const conflictId = existingConflict?.id ?? `conflict-${randomUUID().slice(0, 8)}`;

        // F-01 Guard 1: A conflict already resolved (especially via verification_task) MUST NOT be silently
        // overwritten or reverted to an orphaned verification_pending state by ordinary unverified findings.
        if (existingConflict && existingConflict.status === 'resolved' && !isVerificationResponse) {
          const retainedBaselines = existingConflict.competingCandidates.filter(
            (c) =>
              c.finding.category === 'authoritative_baseline' &&
              !scoredCandidates.some((sc) => sc.finding.id === c.finding.id),
          );
          const preservedConflict = ConflictRecordSchema.parse({
            ...existingConflict,
            competingCandidates: [...retainedBaselines, ...scoredCandidates],
            updatedAt: now,
          });
          this.upsertConflict(store.conflicts, preservedConflict);
          continue;
        }

        // F-01 Guard 2: An existing authoritative fact (e.g., objective-seeded or prior authoritative resolution)
        // MUST NOT be overwritten by ordinary unverified findings regardless of heuristic confidence score.
        if (existingAuthoritativeFact !== undefined && !isVerificationResponse) {
          const authoritativeBaselineCandidate: ConflictCandidate = {
            finding: {
              id: `authoritative-baseline-${conflictId}`,
              category: 'authoritative_baseline',
              summary: `Existing authoritative fact for ${finding.subject}::${finding.attribute}`,
              severity: 'info',
              details: { sourceType: existingAuthoritativeFact.provenance.sourceType },
              subject: finding.subject,
              attribute: finding.attribute,
              value: existingAuthoritativeFact.value,
              environment: defaultEnv,
              evidenceIds: existingAuthoritativeFact.evidenceIds,
            },
            taskId: existingAuthoritativeFact.provenance.sourceTaskId ?? 'orchestrator',
            agentId: existingAuthoritativeFact.provenance.sourceAgentId ?? 'orchestrator',
            confidence: existingAuthoritativeFact.confidence,
            environment: defaultEnv,
            evidence: [],
            recordedAt: existingAuthoritativeFact.provenance.recordedAt,
            computedScore: 1,
          };

          const hasBaselineAlready = scoredCandidates.some(
            (c) =>
              canonicalJsonStringify(c.finding.value) ===
                canonicalJsonStringify(existingAuthoritativeFact.value) &&
              c.taskId === authoritativeBaselineCandidate.taskId,
          );
          const allCandidates = hasBaselineAlready
            ? scoredCandidates
            : [authoritativeBaselineCandidate, ...scoredCandidates];

          const protectedConflict = ConflictRecordSchema.parse({
            schemaVersion: CURRENT_SCHEMA_VERSION,
            id: conflictId,
            orchestrationId: validOrchId,
            subject: finding.subject,
            attribute: finding.attribute,
            status: 'resolved',
            competingCandidates: allCandidates,
            verificationTaskId: existingConflict?.verificationTaskId,
            reverificationTaskIds: existingConflict?.reverificationTaskIds ?? [],
            resolution: existingConflict?.resolution ?? {
              resolvedValue: existingAuthoritativeFact.value,
              rationale: `Protected existing authoritative fact (sourceType=${existingAuthoritativeFact.provenance.sourceType}) against unverified competing claim(s); explicit re-verification required to supersede.`,
              supportingEvidenceIds: existingAuthoritativeFact.evidenceIds,
              resolvedAt: existingAuthoritativeFact.provenance.recordedAt,
              method:
                existingAuthoritativeFact.provenance.sourceType === 'conflict_resolution'
                  ? 'verification_task'
                  : 'evidence_and_freshness_score',
            },
            resolutionHistory: existingConflict?.resolutionHistory ?? [],
            detectedAt: existingConflict?.detectedAt ?? now,
            updatedAt: now,
          });
          this.upsertConflict(store.conflicts, protectedConflict);
          if (isNewConflict) {
            detectedConflicts.push(protectedConflict);
          }
          continue;
        }

        // Case 1: Findings belong to distinct environments and no conflict exists within the same environment
        const hasSameEnvContradiction = this.hasIntraEnvironmentContradiction(matchingObservations);
        if (distinctEnvs.size > 1 && !hasSameEnvContradiction && !isVerificationResponse) {
          const envScopedValues: Record<string, unknown> = {};
          for (const cand of scoredCandidates) {
            envScopedValues[cand.environment] = cand.finding.value;
          }
          const envConflict = ConflictRecordSchema.parse({
            schemaVersion: CURRENT_SCHEMA_VERSION,
            id: conflictId,
            orchestrationId: validOrchId,
            subject: finding.subject,
            attribute: finding.attribute,
            status: 'environment_scoped',
            competingCandidates: scoredCandidates,
            reverificationTaskIds: existingConflict?.reverificationTaskIds ?? [],
            resolution: {
              resolvedValue: envScopedValues,
              rationale: `Apparent contradiction explained by distinct environments (${[...distinctEnvs].join(', ')}); both findings preserved per environment.`,
              supportingEvidenceIds: scoredCandidates.flatMap((c) => c.evidence.map((e) => e.id)),
              resolvedAt: now,
              method: 'environment_partition',
            },
            resolutionHistory: existingConflict?.resolutionHistory ?? [],
            detectedAt: existingConflict?.detectedAt ?? now,
            updatedAt: now,
          });
          this.upsertConflict(store.conflicts, envConflict);
          if (isNewConflict) {
            detectedConflicts.push(envConflict);
          }
          resolvedConflicts.push(envConflict);
          continue;
        }

        const sortedByScore = [...scoredCandidates].sort(
          (a, b) => b.computedScore - a.computedScore,
        );
        const top = sortedByScore[0];
        if (!top) {
          continue;
        }
        const topValueKey = canonicalJsonStringify(top.finding.value);
        const runnerUp = sortedByScore.find(
          (c) => canonicalJsonStringify(c.finding.value) !== topValueKey,
        );
        if (!runnerUp && !isVerificationResponse) {
          continue;
        }

        const scoreMargin = runnerUp
          ? Math.round((top.computedScore - runnerUp.computedScore) * 1000) / 1000
          : 1;
        const isAmbiguous = scoreMargin < AMBIGUOUS_SCORE_MARGIN;

        if (!isVerificationResponse && isAmbiguous) {
          const canDispatchVerification =
            existingConflict?.verificationTaskId === undefined &&
            params.verificationCapability !== undefined;
          const unresolvedStatus: ConflictRecord['status'] =
            canDispatchVerification || existingConflict?.verificationTaskId !== undefined
              ? 'verification_pending'
              : 'verification_required';

          const unresolvedConflict = ConflictRecordSchema.parse({
            schemaVersion: CURRENT_SCHEMA_VERSION,
            id: conflictId,
            orchestrationId: validOrchId,
            subject: finding.subject,
            attribute: finding.attribute,
            status: unresolvedStatus,
            competingCandidates: scoredCandidates,
            verificationTaskId: existingConflict?.verificationTaskId,
            reverificationTaskIds: existingConflict?.reverificationTaskIds ?? [],
            resolutionHistory: existingConflict?.resolutionHistory ?? [],
            detectedAt: existingConflict?.detectedAt ?? now,
            updatedAt: now,
          });
          this.upsertConflict(store.conflicts, unresolvedConflict);
          if (isNewConflict) {
            detectedConflicts.push(unresolvedConflict);
          }
          unresolvedConflicts.push(unresolvedConflict);
          if (canDispatchVerification && params.verificationCapability) {
            verificationRequests.push({
              conflictId,
              subject: finding.subject,
              attribute: finding.attribute,
              competingValues: scoredCandidates.map((c) => c.finding.value),
              requiredCapability: params.verificationCapability,
            });
          }
          continue;
        }

        const winner = isVerificationResponse
          ? (scoredCandidates.find((c) => c.taskId === params.task.id) ?? top)
          : top;

        // Preserve any existing competing candidates (e.g. authoritative baseline) when verification completes
        const finalCandidates =
          existingConflict && existingConflict.competingCandidates.length > scoredCandidates.length
            ? [
                ...existingConflict.competingCandidates.filter(
                  (old) => !scoredCandidates.some((sc) => sc.finding.id === old.finding.id),
                ),
                ...scoredCandidates,
              ]
            : scoredCandidates;

        const resolvedConflict = ConflictRecordSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id: conflictId,
          orchestrationId: validOrchId,
          subject: finding.subject,
          attribute: finding.attribute,
          status: 'resolved',
          competingCandidates: finalCandidates,
          verificationTaskId: existingConflict?.verificationTaskId,
          reverificationTaskIds: existingConflict?.reverificationTaskIds ?? [],
          resolution: {
            winningFindingId: winner.finding.id,
            resolvedValue: winner.finding.value,
            rationale: isVerificationResponse
              ? `Resolved via dedicated verification task "${params.task.id}" by agent "${winner.agentId}" (score=${winner.computedScore}).`
              : `Resolved via evidence, environment, freshness, and confidence scoring (winner="${winner.finding.id}" score=${winner.computedScore} vs runnerUp="${runnerUp?.finding.id ?? 'none'}" score=${runnerUp?.computedScore ?? 0}).`,
            supportingEvidenceIds: winner.evidence.map((e) => e.id),
            resolvedAt: now,
            method: isVerificationResponse ? 'verification_task' : 'evidence_and_freshness_score',
          },
          resolutionHistory: existingConflict?.resolutionHistory ?? [],
          detectedAt: existingConflict?.detectedAt ?? now,
          updatedAt: now,
        });

        this.upsertConflict(store.conflicts, resolvedConflict);
        if (isNewConflict) {
          detectedConflicts.push(resolvedConflict);
        }
        resolvedConflicts.push(resolvedConflict);
      }

      store.updatedAt = now;
      await atomicWriteJson(filePath, store);

      return {
        detectedConflicts,
        resolvedConflicts,
        unresolvedConflicts,
        verificationRequests,
      };
    });
  }

  /**
   * Explicitly opens a new re-verification round for an existing conflict, preserving prior
   * resolution history and returning an actionable verification request for a fresh task ID.
   */
  public async requestReverification(params: {
    orchestrationId: string;
    conflictId: string;
    reason: string;
    verificationCapability: string;
  }): Promise<{
    conflict: ConflictRecord;
    verificationRequest: ConflictVerificationRequest;
  }> {
    const validOrchId = this.validateId(params.orchestrationId, 'orchestrationId');
    const validConflictId = this.validateId(params.conflictId, 'conflictId');
    const filePath = this.resolveConflictFilePath(validOrchId);

    return withFileLock(filePath, async () => {
      const store = await this.readStoreUnlocked(filePath, validOrchId);
      const target = store.conflicts.find((c) => c.id === validConflictId);
      if (!target) {
        throw new ValidationError(
          `Conflict "${validConflictId}" not found in orchestration "${validOrchId}"`,
          { orchestrationId: validOrchId, conflictId: validConflictId },
        );
      }

      const now = new Date().toISOString();
      const nextHistory: ConflictResolutionHistoryEntry[] = [...(target.resolutionHistory ?? [])];
      if (target.resolution) {
        nextHistory.push({
          resolution: target.resolution,
          verificationTaskId: target.verificationTaskId,
          supersededAt: now,
          reason: params.reason,
        });
      }

      const priorTaskIds = new Set(target.reverificationTaskIds ?? []);
      if (target.verificationTaskId) {
        priorTaskIds.add(target.verificationTaskId);
      }

      const updatedConflict = ConflictRecordSchema.parse({
        ...target,
        status: 'verification_pending',
        verificationTaskId: undefined,
        reverificationTaskIds: [...priorTaskIds],
        resolution: undefined,
        resolutionHistory: nextHistory,
        updatedAt: now,
      });

      this.upsertConflict(store.conflicts, updatedConflict);
      store.updatedAt = now;
      await atomicWriteJson(filePath, store);

      return {
        conflict: updatedConflict,
        verificationRequest: {
          conflictId: updatedConflict.id,
          subject: updatedConflict.subject,
          attribute: updatedConflict.attribute,
          competingValues: updatedConflict.competingCandidates.map((c) => c.finding.value),
          requiredCapability: params.verificationCapability,
          reverificationRound: nextHistory.length + 1,
        },
      };
    });
  }

  public async attachVerificationTask(
    orchestrationId: string,
    conflictId: string,
    verificationTaskId: string,
  ): Promise<void> {
    const validOrchId = this.validateId(orchestrationId, 'orchestrationId');
    const validTaskId = this.validateId(verificationTaskId, 'verificationTaskId');
    const filePath = this.resolveConflictFilePath(validOrchId);

    await withFileLock(filePath, async () => {
      const store = await this.readStoreUnlocked(filePath, validOrchId);
      const target = store.conflicts.find((c) => c.id === conflictId);
      if (!target) {
        return;
      }
      target.verificationTaskId = validTaskId;
      const tracked = new Set(target.reverificationTaskIds ?? []);
      tracked.add(validTaskId);
      target.reverificationTaskIds = [...tracked];
      target.updatedAt = new Date().toISOString();
      store.updatedAt = target.updatedAt;
      await atomicWriteJson(filePath, store);
    });
  }

  public async listConflicts(orchestrationId: string): Promise<ConflictRecord[]> {
    const validOrchId = this.validateId(orchestrationId, 'orchestrationId');
    const filePath = this.resolveConflictFilePath(validOrchId);
    const store = await this.readStoreUnlocked(filePath, validOrchId);
    return store.conflicts;
  }

  private scoreCandidates(
    observations: Array<{
      finding: AgentFinding;
      taskId: string;
      agentId: string;
      confidence: number;
      environment: string;
      evidence: EvidenceReference[];
      recordedAt: string;
    }>,
    targetEnvironment: string,
  ): ConflictCandidate[] {
    const anyHasEvidence = observations.some((o) => o.evidence.length > 0);
    const timestampsMs = observations.map((o) => {
      const evTimes = o.evidence
        .map((e) => Date.parse(e.capturedAt))
        .filter((n) => !Number.isNaN(n));
      if (evTimes.length > 0) {
        return Math.max(...evTimes);
      }
      return anyHasEvidence ? Number.NaN : Date.parse(o.recordedAt);
    });
    const validTimestamps = timestampsMs.filter((n) => !Number.isNaN(n));
    const minMs = validTimestamps.length > 0 ? Math.min(...validTimestamps) : 0;
    const maxMs = validTimestamps.length > 0 ? Math.max(...validTimestamps) : 0;
    const spanMs = Math.max(1, maxMs - minMs);

    return observations.map((obs, idx) => {
      let evidenceScore = 0;
      for (const ev of obs.evidence) {
        evidenceScore = Math.max(evidenceScore, EVIDENCE_TYPE_WEIGHTS[ev.type] ?? 0.05);
      }
      if (obs.evidence.length > 1) {
        evidenceScore += Math.min(0.1, (obs.evidence.length - 1) * 0.04);
      }

      const confidenceScore = obs.confidence * 0.45;
      const envBonus = obs.environment === targetEnvironment ? 0.1 : 0;
      const tsMs = timestampsMs[idx];
      const freshnessBonus =
        tsMs === undefined || Number.isNaN(tsMs)
          ? 0
          : maxMs === minMs
            ? 0.05
            : ((tsMs - minMs) / spanMs) * 0.1;

      const computedScore =
        Math.round((evidenceScore + confidenceScore + envBonus + freshnessBonus) * 1000) / 1000;

      return {
        finding: obs.finding,
        taskId: obs.taskId,
        agentId: obs.agentId,
        confidence: obs.confidence,
        environment: obs.environment,
        evidence: obs.evidence,
        recordedAt: obs.recordedAt,
        computedScore,
      };
    });
  }

  private hasIntraEnvironmentContradiction(
    observations: Array<{ finding: AgentFinding; environment: string }>,
  ): boolean {
    const valuesByEnv = new Map<string, Set<string>>();
    for (const obs of observations) {
      let set = valuesByEnv.get(obs.environment);
      if (!set) {
        set = new Set();
        valuesByEnv.set(obs.environment, set);
      }
      set.add(canonicalJsonStringify(obs.finding.value));
      if (set.size > 1) {
        return true;
      }
    }
    return false;
  }

  private resolveFindingEvidence(
    finding: AgentFinding,
    resultEvidence: readonly EvidenceReference[],
  ): EvidenceReference[] {
    if (finding.evidenceIds !== undefined) {
      const idSet = new Set(finding.evidenceIds);
      return resultEvidence.filter((e) => idSet.has(e.id));
    }
    return [...resultEvidence];
  }

  private upsertConflict(conflicts: ConflictRecord[], next: ConflictRecord): void {
    const idx = conflicts.findIndex((c) => c.id === next.id);
    if (idx === -1) {
      conflicts.push(next);
    } else {
      conflicts[idx] = next;
    }
  }

  private resolveConflictFilePath(orchestrationId: string): string {
    return ensureSafeSubpath(this.paths.executionsDir, `conflicts-${orchestrationId}.json`);
  }

  private async readStoreUnlocked(filePath: string, orchestrationId: string) {
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return {
        schemaVersion: CURRENT_SCHEMA_VERSION as string,
        orchestrationId,
        updatedAt: new Date().toISOString(),
        observations: [] as Array<{
          finding: AgentFinding;
          taskId: string;
          agentId: string;
          confidence: number;
          environment: string;
          evidence: EvidenceReference[];
          recordedAt: string;
        }>,
        conflicts: [] as ConflictRecord[],
      };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Invalid JSON in conflict resolution store',
        recoveryHint: 'Repair malformed JSON in conflict resolution file.',
        cause: err,
      });
    }
    const validated = ConflictStoreFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Conflict store validation failed: ${validated.error.message}`,
        recoveryHint: 'Ensure conflict store conforms to ConflictRecordSchema.',
      });
    }
    return validated.data;
  }

  private validateId(value: string, label: string): string {
    const parsed = SafeIdentifierSchema.safeParse(value);
    if (!parsed.success) {
      throw new ValidationError(`Invalid ${label} "${value}"`, {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }
}
