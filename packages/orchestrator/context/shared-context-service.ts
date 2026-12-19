import type { LocalMemoryManager } from '@ape/memory';
import {
  CURRENT_SCHEMA_VERSION,
  SafeIdentifierSchema,
  SharedContextDocumentSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  canonicalJsonStringify,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type AgentMemoryRecord,
  type AgentTask,
  type ApePaths,
  type CompetingFactClaim,
  type ConflictRecord,
  type ContextProvenance,
  type ControlledSharedContextView,
  type EvidenceReference,
  type FactRevisionEntry,
  type MemorySummaryEntry,
  type QuarantinedEvidenceEntry,
  type SharedContextDocument,
  type SharedContextFact,
  type ValidatedAgentResult,
} from '@ape/shared';

export interface CreateSharedContextInput {
  orchestrationId: string;
  planId?: string;
  parentObjective: string;
  applicationId?: string;
  environment?: string;
  initialFacts?: Record<string, unknown>;
  initialEvidence?: readonly EvidenceReference[];
  seedMemoryRecords?: readonly AgentMemoryRecord[];
  maxMemorySummaries?: number;
}

export interface EnrichContextFromResultInput {
  orchestrationId: string;
  task: AgentTask;
  result: ValidatedAgentResult;
  unresolvedConflicts?: readonly ConflictRecord[];
  resolvedConflicts?: readonly ConflictRecord[];
}

export interface IngestTaskEvidenceInput {
  orchestrationId: string;
  task: AgentTask;
  result: ValidatedAgentResult;
}

export interface IngestTaskEvidenceResult {
  readonly acceptedEvidence: EvidenceReference[];
  readonly rejectedEvidenceIds: string[];
  readonly quarantinedCollisions: QuarantinedEvidenceEntry[];
  readonly authoritativeFacts: Readonly<Record<string, SharedContextFact>>;
}

function evidenceCorePayloadKey(ev: EvidenceReference): string {
  return canonicalJsonStringify({
    id: ev.id,
    type: ev.type,
    source: ev.source,
    path: ev.path ?? null,
    summary: ev.summary,
    capturedAt: ev.capturedAt,
    sha256: ev.sha256 ?? null,
  });
}

function extractStringIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function dedupeCompetingClaims(claims: readonly CompetingFactClaim[]): CompetingFactClaim[] {
  const byKey = new Map<string, CompetingFactClaim>();
  for (const claim of claims) {
    const key = canonicalJsonStringify({
      value: claim.value,
      sourceTaskId: claim.sourceTaskId ?? null,
      sourceAgentId: claim.sourceAgentId ?? null,
    });
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, claim);
    } else {
      // Merge richer metadata (findingId, environment, evidenceIds) deterministically
      byKey.set(key, {
        ...existing,
        findingId: existing.findingId ?? claim.findingId,
        environment: existing.environment ?? claim.environment,
        evidenceIds: [...new Set([...existing.evidenceIds, ...claim.evidenceIds])],
        confidence: Math.max(existing.confidence, claim.confidence),
      });
    }
  }
  return [...byKey.values()];
}

function snapshotFactRevision(fact: SharedContextFact, reason?: string): FactRevisionEntry {
  return {
    value: fact.value,
    status: fact.status,
    confidence: fact.confidence,
    evidenceIds: [...fact.evidenceIds],
    provenance: fact.provenance,
    reason,
  };
}

/**
 * Controlled, versioned, provenance-tracked shared context service.
 * Ensures agents receive relevant scoped context rather than raw repository dumps.
 */
export class SharedContextService {
  private readonly paths: ApePaths;
  private readonly memoryManager?: LocalMemoryManager;

  public constructor(workspaceRoot: string, memoryManager?: LocalMemoryManager) {
    this.paths = resolveApePaths(workspaceRoot);
    this.memoryManager = memoryManager;
  }

  public async createContext(input: CreateSharedContextInput): Promise<SharedContextDocument> {
    const validOrchId = this.validateId(input.orchestrationId, 'orchestrationId');
    const filePath = this.resolveContextPath(validOrchId);
    const maxSummaries = input.maxMemorySummaries ?? 12;

    const loadedRecords =
      input.seedMemoryRecords ??
      (this.memoryManager && input.applicationId
        ? await this.memoryManager.search({
            applicationId: input.applicationId,
            includeGlobal: false,
          })
        : []);

    return withFileLock(filePath, async () => {
      const now = new Date().toISOString();
      const seedRecords = [...loadedRecords]
        .sort((a, b) => b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, maxSummaries);

      const relevantMemory: MemorySummaryEntry[] = seedRecords.map((rec) => ({
        id: rec.id,
        applicationId: rec.applicationId,
        category: rec.category,
        title: rec.title,
        tags: rec.tags,
        confidence: rec.confidence,
        updatedAt: rec.updatedAt,
      }));

      const initialProvenance: ContextProvenance = {
        sourceType: 'objective',
        sourceAgentId: 'orchestrator',
        recordedAt: now,
        contextVersion: 1,
      };

      const initialFacts: Record<string, SharedContextFact> = {};
      for (const [k, v] of Object.entries(input.initialFacts ?? {})) {
        initialFacts[k] = {
          key: k,
          value: v,
          status: 'authoritative',
          confidence: 1,
          evidenceIds: [],
          provenance: initialProvenance,
          competingClaims: [],
          history: [],
        };
      }

      const candidate: SharedContextDocument = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        orchestrationId: validOrchId,
        applicationId: input.applicationId,
        parentObjective: input.parentObjective,
        version: 1,
        facts: initialFacts,
        findings: [],
        evidence: [...(input.initialEvidence ?? [])],
        quarantinedEvidence: [],
        relevantMemory,
        taskOutputs: {},
        revisionHistory: [
          {
            version: 1,
            summary: `Initialized context for objective with ${relevantMemory.length} relevant memory summary item(s)`,
            provenance: initialProvenance,
          },
        ],
        createdAt: now,
        updatedAt: now,
      };

      const validated = SharedContextDocumentSchema.parse(candidate);
      await atomicWriteJson(filePath, validated);
      return validated;
    });
  }

  public async getContext(orchestrationId: string): Promise<SharedContextDocument | null> {
    const validOrchId = this.validateId(orchestrationId, 'orchestrationId');
    const filePath = this.resolveContextPath(validOrchId);
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return null;
    }
    return this.parseContext(raw, filePath);
  }

  /**
   * Validates evidence identifier uniqueness, stamps authoritative ownership provenance,
   * and deterministically quarantines duplicate ID collisions BEFORE conflict evaluation runs.
   * Returns only accepted evidence records and current authoritative facts.
   */
  public async ingestTaskEvidence(
    input: IngestTaskEvidenceInput,
  ): Promise<IngestTaskEvidenceResult> {
    const validOrchId = this.validateId(input.orchestrationId, 'orchestrationId');
    const filePath = this.resolveContextPath(validOrchId);

    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new ValidationError(`Shared context "${validOrchId}" has not been created`, {
          orchestrationId: validOrchId,
        });
      }
      const current = this.parseContext(raw, filePath);
      const now = new Date().toISOString();

      const evidenceById = new Map<string, EvidenceReference>(
        current.evidence.map((ev) => [ev.id, ev]),
      );
      const quarantinedEvidence: QuarantinedEvidenceEntry[] = [...current.quarantinedEvidence];
      const existingQuarantineKeys = new Set(
        quarantinedEvidence.map((q) =>
          canonicalJsonStringify({
            existingEvidenceId: q.existingEvidenceId,
            incomingTaskId: q.incomingTaskId,
            payload: evidenceCorePayloadKey(q.incomingEvidence),
          }),
        ),
      );

      const acceptedEvidence: EvidenceReference[] = [];
      const rejectedEvidenceIds: string[] = [];
      const quarantinedCollisions: QuarantinedEvidenceEntry[] = [];
      let mutated = false;

      for (const ev of input.result.evidence) {
        const stampedEv: EvidenceReference = {
          ...ev,
          sourceTaskId: input.task.id,
          sourceAgentId: input.result.agentId,
        };
        const existing = evidenceById.get(ev.id);
        if (!existing) {
          evidenceById.set(ev.id, stampedEv);
          acceptedEvidence.push(stampedEv);
          mutated = true;
          continue;
        }

        const samePayload = evidenceCorePayloadKey(existing) === evidenceCorePayloadKey(stampedEv);
        const sameOwner =
          existing.sourceTaskId === undefined || existing.sourceTaskId === input.task.id;

        if (samePayload && sameOwner) {
          acceptedEvidence.push(existing);
          continue;
        }

        rejectedEvidenceIds.push(ev.id);
        const qKey = canonicalJsonStringify({
          existingEvidenceId: existing.id,
          incomingTaskId: input.task.id,
          payload: evidenceCorePayloadKey(stampedEv),
        });
        if (!existingQuarantineKeys.has(qKey)) {
          existingQuarantineKeys.add(qKey);
          const entry: QuarantinedEvidenceEntry = {
            existingEvidenceId: existing.id,
            incomingEvidence: stampedEv,
            incomingTaskId: input.task.id,
            incomingAgentId: input.result.agentId,
            reason: samePayload
              ? `Duplicate evidence ID "${ev.id}" submitted by different task "${input.task.id}" (original owner: "${existing.sourceTaskId ?? 'unknown'}")`
              : `Conflicting payload for duplicate evidence ID "${ev.id}" submitted by task "${input.task.id}" (original preserved)`,
            recordedAt: now,
          };
          quarantinedEvidence.push(entry);
          quarantinedCollisions.push(entry);
          mutated = true;
        }
      }

      if (mutated) {
        const persisted = SharedContextDocumentSchema.parse({
          ...current,
          evidence: [...evidenceById.values()],
          quarantinedEvidence,
          updatedAt: now,
        });
        await atomicWriteJson(filePath, persisted);
      }

      const authoritativeFacts: Record<string, SharedContextFact> = {};
      for (const [k, fact] of Object.entries(current.facts)) {
        if (fact.status === 'authoritative') {
          authoritativeFacts[k] = fact;
        }
      }

      return {
        acceptedEvidence,
        rejectedEvidenceIds,
        quarantinedCollisions,
        authoritativeFacts,
      };
    });
  }

  public async enrichFromTaskResult(
    input: EnrichContextFromResultInput,
  ): Promise<SharedContextDocument> {
    const validOrchId = this.validateId(input.orchestrationId, 'orchestrationId');
    const filePath = this.resolveContextPath(validOrchId);

    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        throw new ValidationError(`Shared context "${validOrchId}" has not been created`, {
          orchestrationId: validOrchId,
        });
      }
      const current = this.parseContext(raw, filePath);
      const nextVersion = current.version + 1;
      const now = new Date().toISOString();

      const provenance: ContextProvenance = {
        sourceType: 'task_result',
        sourceTaskId: input.task.id,
        sourceAgentId: input.result.agentId,
        attempt: Math.max(1, input.task.attempts),
        recordedAt: now,
        contextVersion: nextVersion,
      };

      // Map active conflicts by normalized `subject::attribute` key so conflicting findings never overwrite facts
      const unresolvedConflictByKey = new Map<string, ConflictRecord>();
      for (const conflict of input.unresolvedConflicts ?? []) {
        const normKey = `${conflict.subject.toLowerCase()}::${conflict.attribute.toLowerCase()}`;
        unresolvedConflictByKey.set(normKey, conflict);
      }
      const resolvedConflictByKey = new Map<string, ConflictRecord>();
      for (const conflict of input.resolvedConflicts ?? []) {
        const normKey = `${conflict.subject.toLowerCase()}::${conflict.attribute.toLowerCase()}`;
        resolvedConflictByKey.set(normKey, conflict);
      }

      // Stamp authoritative provenance on incoming evidence and deterministically quarantine duplicate ID collisions
      const evidenceById = new Map<string, EvidenceReference>(
        current.evidence.map((ev) => [ev.id, ev]),
      );
      const quarantinedEvidence: QuarantinedEvidenceEntry[] = [...current.quarantinedEvidence];
      const existingQuarantineKeys = new Set(
        quarantinedEvidence.map((q) =>
          canonicalJsonStringify({
            existingEvidenceId: q.existingEvidenceId,
            incomingTaskId: q.incomingTaskId,
            payload: evidenceCorePayloadKey(q.incomingEvidence),
          }),
        ),
      );

      let newCollisionCount = 0;
      const acceptedEvidenceIds = new Set<string>();
      for (const ev of input.result.evidence) {
        const stampedEv: EvidenceReference = {
          ...ev,
          sourceTaskId: input.task.id,
          sourceAgentId: input.result.agentId,
        };
        const existing = evidenceById.get(ev.id);
        if (!existing) {
          evidenceById.set(ev.id, stampedEv);
          acceptedEvidenceIds.add(ev.id);
          continue;
        }

        const samePayload = evidenceCorePayloadKey(existing) === evidenceCorePayloadKey(stampedEv);
        const sameOwner =
          existing.sourceTaskId === undefined || existing.sourceTaskId === input.task.id;

        if (samePayload && sameOwner) {
          // Idempotent repeat from same owner with identical payload: preserve original record
          acceptedEvidenceIds.add(ev.id);
          continue;
        }

        // Duplicate evidence ID collision with different payload or different task owner:
        // NEVER overwrite original; deterministically quarantine incoming record.
        const qKey = canonicalJsonStringify({
          existingEvidenceId: existing.id,
          incomingTaskId: input.task.id,
          payload: evidenceCorePayloadKey(stampedEv),
        });
        if (!existingQuarantineKeys.has(qKey)) {
          existingQuarantineKeys.add(qKey);
          newCollisionCount += 1;
          quarantinedEvidence.push({
            existingEvidenceId: existing.id,
            incomingEvidence: stampedEv,
            incomingTaskId: input.task.id,
            incomingAgentId: input.result.agentId,
            reason: samePayload
              ? `Duplicate evidence ID "${ev.id}" submitted by different task "${input.task.id}" (original owner: "${existing.sourceTaskId ?? 'unknown'}")`
              : `Conflicting payload for duplicate evidence ID "${ev.id}" submitted by task "${input.task.id}" (original preserved)`,
            recordedAt: now,
          });
        }
      }

      const nextFacts: Record<string, SharedContextFact> = { ...current.facts };

      const upsertGovernedFact = (params: {
        key: string;
        value: unknown;
        evidenceIds: string[];
        findingId?: string;
        environment?: string;
        isStructuredClaim: boolean;
      }): void => {
        const normKey = params.key.toLowerCase();
        const unresolvedConflict = unresolvedConflictByKey.get(normKey);
        const resolvedConflict = resolvedConflictByKey.get(normKey);
        const existingFact = nextFacts[params.key];
        const safeEvIds = params.evidenceIds.filter((id) => acceptedEvidenceIds.has(id));

        const incomingClaim: CompetingFactClaim = {
          value: params.value,
          confidence: input.result.confidence,
          evidenceIds: safeEvIds,
          findingId: params.findingId,
          environment: params.environment,
          sourceTaskId: input.task.id,
          sourceAgentId: input.result.agentId,
          recordedAt: now,
        };

        const conflictCandidatesAsClaims = (conflict?: ConflictRecord): CompetingFactClaim[] =>
          (conflict?.competingCandidates ?? []).map((cand) => ({
            value: cand.finding.value,
            confidence: cand.confidence,
            evidenceIds: cand.evidence.map((e) => e.id),
            findingId: cand.finding.id,
            environment: cand.environment,
            sourceTaskId: cand.taskId,
            sourceAgentId: cand.agentId,
            recordedAt: cand.recordedAt,
          }));

        // If a conflict was already resolved in this same evaluation step, applyConflictResolution handles authoritative promotion.
        // Do NOT overwrite an authoritative fact with unverified task_result data.
        if (existingFact?.status === 'authoritative') {
          const sameVal =
            canonicalJsonStringify(existingFact.value) === canonicalJsonStringify(params.value);
          if (!sameVal) {
            nextFacts[params.key] = {
              ...existingFact,
              competingClaims: dedupeCompetingClaims([
                ...existingFact.competingClaims,
                incomingClaim,
                ...conflictCandidatesAsClaims(unresolvedConflict),
              ]),
              history: [
                ...existingFact.history,
                snapshotFactRevision(
                  existingFact,
                  `Preserved authoritative fact against competing claim from task "${input.task.id}"`,
                ),
              ],
            };
          }
          return;
        }

        if (!existingFact) {
          if (unresolvedConflict) {
            nextFacts[params.key] = {
              key: params.key,
              value: params.value,
              status: 'disputed',
              confidence: input.result.confidence,
              evidenceIds: safeEvIds,
              provenance,
              conflictId: unresolvedConflict.id,
              competingClaims: dedupeCompetingClaims([
                ...conflictCandidatesAsClaims(unresolvedConflict),
                incomingClaim,
              ]),
              history: [],
            };
            return;
          }

          nextFacts[params.key] = {
            key: params.key,
            value: params.value,
            status: 'observed',
            confidence: input.result.confidence,
            evidenceIds: safeEvIds,
            provenance,
            competingClaims: [],
            history: [],
          };
          return;
        }

        // Existing fact is observed, verified, or disputed
        const sameValue =
          canonicalJsonStringify(existingFact.value) === canonicalJsonStringify(params.value);
        const existingClaim: CompetingFactClaim = {
          value: existingFact.value,
          confidence: existingFact.confidence,
          evidenceIds: existingFact.evidenceIds,
          sourceTaskId: existingFact.provenance.sourceTaskId,
          sourceAgentId: existingFact.provenance.sourceAgentId,
          recordedAt: existingFact.provenance.recordedAt,
        };

        // Never overwrite an already-disputed fact or a fact with an unresolved conflict!
        if (unresolvedConflict || existingFact.status === 'disputed') {
          nextFacts[params.key] = {
            ...existingFact,
            status: 'disputed',
            conflictId: unresolvedConflict?.id ?? existingFact.conflictId,
            competingClaims: dedupeCompetingClaims([
              existingClaim,
              ...existingFact.competingClaims,
              incomingClaim,
              ...conflictCandidatesAsClaims(unresolvedConflict),
            ]),
            history: [
              ...existingFact.history,
              snapshotFactRevision(
                existingFact,
                `Preserved prior value while disputed by task "${input.task.id}"`,
              ),
            ],
          };
          return;
        }

        // If conflict was resolved as environment_scoped or evidence-backed, defer authoritative update to applyConflictResolution
        if (resolvedConflict) {
          nextFacts[params.key] = {
            ...existingFact,
            competingClaims: dedupeCompetingClaims([
              existingClaim,
              ...existingFact.competingClaims,
              incomingClaim,
              ...conflictCandidatesAsClaims(resolvedConflict),
            ]),
            history: [
              ...existingFact.history,
              snapshotFactRevision(
                existingFact,
                `Recorded competing claim from task "${input.task.id}" pending conflict resolution application`,
              ),
            ],
          };
          return;
        }

        // Contradictory value without conflict resolution: transition to disputed and preserve original value!
        const isDifferentTask =
          existingFact.provenance.sourceTaskId !== undefined &&
          existingFact.provenance.sourceTaskId !== input.task.id;
        if (!sameValue && (params.isStructuredClaim || isDifferentTask)) {
          nextFacts[params.key] = {
            ...existingFact,
            status: 'disputed',
            competingClaims: dedupeCompetingClaims([
              existingClaim,
              ...existingFact.competingClaims,
              incomingClaim,
            ]),
            history: [
              ...existingFact.history,
              snapshotFactRevision(
                existingFact,
                `Marked disputed due to contradictory claim from task "${input.task.id}" (original value preserved)`,
              ),
            ],
          };
          return;
        }

        // Same value corroboration (or same task refining its own non-claim discoveredFact)
        const mergedEvidenceIds = [...new Set([...existingFact.evidenceIds, ...safeEvIds])];
        nextFacts[params.key] = {
          ...existingFact,
          value: params.value,
          status:
            sameValue && isDifferentTask && existingFact.status === 'observed'
              ? 'verified'
              : existingFact.status,
          confidence: Math.max(existingFact.confidence, input.result.confidence),
          evidenceIds: mergedEvidenceIds,
          provenance: sameValue ? existingFact.provenance : provenance,
          history: [
            ...existingFact.history,
            snapshotFactRevision(
              existingFact,
              sameValue
                ? `Corroborated by task "${input.task.id}"`
                : `Updated by same task "${input.task.id}"`,
            ),
          ],
        };
      };

      // Extract structured discoveredFacts from output if provided
      const rawDiscovered = input.result.output['discoveredFacts'];
      if (
        rawDiscovered !== null &&
        typeof rawDiscovered === 'object' &&
        !Array.isArray(rawDiscovered)
      ) {
        for (const [k, v] of Object.entries(rawDiscovered as Record<string, unknown>)) {
          upsertGovernedFact({
            key: k,
            value: v,
            evidenceIds: input.result.evidence.map((e) => e.id),
            isStructuredClaim: false,
          });
        }
      }

      // Extract structured subject::attribute claims with strict authoritative/disputed governance
      for (const finding of input.result.findings) {
        if (finding.subject && finding.attribute && finding.value !== undefined) {
          const claimKey = `${finding.subject}::${finding.attribute}`;
          upsertGovernedFact({
            key: claimKey,
            value: finding.value,
            evidenceIds: finding.evidenceIds ?? input.result.evidence.map((e) => e.id),
            findingId: finding.id,
            environment: finding.environment,
            isStructuredClaim: true,
          });
        }
      }

      const appendedFindings = input.result.findings.map((finding) => ({
        finding,
        confidence: input.result.confidence,
        provenance,
      }));

      const nextTaskOutputs: Record<string, Record<string, unknown>> = {
        ...current.taskOutputs,
        [input.task.id]: input.result.output,
      };

      const collisionNote =
        newCollisionCount > 0 ? `, ${newCollisionCount} evidence collision(s) quarantined` : '';

      const updated: SharedContextDocument = SharedContextDocumentSchema.parse({
        ...current,
        version: nextVersion,
        facts: nextFacts,
        findings: [...current.findings, ...appendedFindings],
        evidence: [...evidenceById.values()],
        quarantinedEvidence,
        taskOutputs: nextTaskOutputs,
        revisionHistory: [
          ...current.revisionHistory,
          {
            version: nextVersion,
            summary: `Enriched from task "${input.task.id}" (${input.result.findings.length} finding(s), ${input.result.evidence.length} evidence ref(s)${collisionNote})`,
            provenance,
          },
        ],
        updatedAt: now,
      });

      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  /**
   * Sole authorized pathway for promoting a disputed or conflicting claim to `authoritative` status.
   * Enforces fact authority and conflict lifecycle invariants:
   * - Rejects unresolved/unverified conflict records.
   * - Prevents overwriting an existing `authoritative` fact with heuristic scoring or a reused verification task.
   * - Allows updating an existing `authoritative` fact ONLY via an explicit new `verification_task` resolution.
   */
  public async applyConflictResolution(
    orchestrationId: string,
    conflict: ConflictRecord,
  ): Promise<SharedContextDocument | null> {
    const validOrchId = this.validateId(orchestrationId, 'orchestrationId');
    if (!conflict.resolution) {
      return this.getContext(validOrchId);
    }
    if (conflict.status !== 'resolved' && conflict.status !== 'environment_scoped') {
      throw new ValidationError(
        `Cannot apply conflict resolution for "${conflict.id}" with non-terminal status "${conflict.status}"`,
        {
          conflictId: conflict.id,
          status: conflict.status,
        },
      );
    }
    if (conflict.resolution.method === 'verification_task' && !conflict.verificationTaskId) {
      throw new ValidationError(
        `Verification resolution for conflict "${conflict.id}" requires a valid verificationTaskId`,
        {
          conflictId: conflict.id,
          method: conflict.resolution.method,
        },
      );
    }
    if (conflict.verificationTaskId !== undefined) {
      this.validateId(conflict.verificationTaskId, 'verificationTaskId');
    }
    const filePath = this.resolveContextPath(validOrchId);

    return withFileLock(filePath, async () => {
      const raw = await safeReadText(filePath);
      if (raw === null) {
        return null;
      }
      const current = this.parseContext(raw, filePath);
      const nextVersion = current.version + 1;
      const now = new Date().toISOString();
      const resolution = conflict.resolution;
      if (!resolution) {
        return current;
      }

      const claimKey = `${conflict.subject}::${conflict.attribute}`;
      const existingEntry =
        Object.entries(current.facts).find(([k]) => k.toLowerCase() === claimKey.toLowerCase()) ??
        undefined;
      const targetKey = existingEntry ? existingEntry[0] : claimKey;
      const priorFact = existingEntry ? existingEntry[1] : current.facts[claimKey];

      // Enforce authoritative fact governance: never allow unverified/heuristic resolutions,
      // cross-orchestration conflicts, or replayed/superseded verification task IDs
      // to overwrite an existing authoritative fact with a different value.
      if (priorFact?.status === 'authoritative') {
        if (conflict.orchestrationId !== validOrchId) {
          throw new ValidationError(
            `Cannot overwrite authoritative fact "${targetKey}" using conflict "${conflict.id}" from foreign orchestration "${conflict.orchestrationId}" (expected "${validOrchId}")`,
            {
              factKey: targetKey,
              conflictId: conflict.id,
              conflictOrchestrationId: conflict.orchestrationId,
              orchestrationId: validOrchId,
            },
          );
        }
        const sameValue =
          canonicalJsonStringify(priorFact.value) ===
          canonicalJsonStringify(resolution.resolvedValue);
        if (!sameValue) {
          const previouslyUsedVerificationIds = new Set<string>();
          if (priorFact.provenance.sourceTaskId) {
            previouslyUsedVerificationIds.add(priorFact.provenance.sourceTaskId);
          }
          for (const hist of priorFact.history) {
            if (hist.provenance.sourceTaskId) {
              previouslyUsedVerificationIds.add(hist.provenance.sourceTaskId);
            }
          }
          for (const resHist of conflict.resolutionHistory ?? []) {
            if (resHist.verificationTaskId) {
              previouslyUsedVerificationIds.add(resHist.verificationTaskId);
            }
          }

          const isExplicitNewVerification =
            conflict.status === 'resolved' &&
            resolution.method === 'verification_task' &&
            conflict.verificationTaskId !== undefined &&
            !previouslyUsedVerificationIds.has(conflict.verificationTaskId);

          if (!isExplicitNewVerification) {
            throw new ValidationError(
              `Cannot overwrite authoritative fact "${targetKey}" via conflict "${conflict.id}" (method="${resolution.method}", verificationTaskId="${conflict.verificationTaskId ?? 'none'}") without an explicit unused verification task resolution`,
              {
                factKey: targetKey,
                conflictId: conflict.id,
                method: resolution.method,
                verificationTaskId: conflict.verificationTaskId ?? null,
                priorSourceType: priorFact.provenance.sourceType,
                priorSourceTaskId: priorFact.provenance.sourceTaskId ?? null,
              },
            );
          }
        }
      }

      const provenance: ContextProvenance = {
        sourceType: 'conflict_resolution',
        sourceTaskId: conflict.verificationTaskId,
        recordedAt: now,
        contextVersion: nextVersion,
      };

      const priorHistory: FactRevisionEntry[] = priorFact
        ? [
            ...priorFact.history,
            snapshotFactRevision(
              priorFact,
              `Promoted to authoritative via conflict resolution "${conflict.id}" (${resolution.method})`,
            ),
          ]
        : [];

      const candidateClaims: CompetingFactClaim[] = conflict.competingCandidates.map((cand) => ({
        value: cand.finding.value,
        confidence: cand.confidence,
        evidenceIds: cand.evidence.map((e) => e.id),
        findingId: cand.finding.id,
        environment: cand.environment,
        sourceTaskId: cand.taskId,
        sourceAgentId: cand.agentId,
        recordedAt: cand.recordedAt,
      }));

      // Only cite supporting evidence IDs that actually exist in the accepted evidence store
      const validEvidenceIdSet = new Set(current.evidence.map((e) => e.id));
      const verifiedSupportingEvidenceIds = resolution.supportingEvidenceIds.filter((id) =>
        validEvidenceIdSet.has(id),
      );

      const nextFacts: Record<string, SharedContextFact> = {
        ...current.facts,
        [targetKey]: {
          key: targetKey,
          value: resolution.resolvedValue,
          status: 'authoritative',
          confidence: 1,
          evidenceIds: verifiedSupportingEvidenceIds,
          provenance,
          conflictId: conflict.id,
          competingClaims: dedupeCompetingClaims([
            ...(priorFact?.competingClaims ?? []),
            ...candidateClaims,
          ]),
          history: priorHistory,
        },
      };

      const updated = SharedContextDocumentSchema.parse({
        ...current,
        version: nextVersion,
        facts: nextFacts,
        revisionHistory: [
          ...current.revisionHistory,
          {
            version: nextVersion,
            summary: `Applied conflict resolution "${conflict.id}" for ${targetKey} (status=authoritative, method=${resolution.method})`,
            provenance,
          },
        ],
        updatedAt: now,
      });

      await atomicWriteJson(filePath, updated);
      return updated;
    });
  }

  /**
   * Projects a controlled, dependency-scoped view of shared context for `targetTask`.
   * Agents receive ONLY context and evidence belonging to their transitive upstream dependencies,
   * completed child investigation tasks spawned for them, authoritative conflict resolutions,
   * and bounded application memory summaries. Unrelated parallel task evidence is never included.
   */
  public async buildControlledViewForTask(
    orchestrationId: string,
    targetTask: AgentTask,
    allPlanTasks: readonly AgentTask[],
  ): Promise<ControlledSharedContextView | undefined> {
    const doc = await this.getContext(orchestrationId);
    if (!doc) {
      return undefined;
    }

    const authorizedTaskIds = this.collectTransitiveUpstreamIds(targetTask, allPlanTasks);
    // Include completed child investigation tasks explicitly spawned for targetTask
    for (const candidate of allPlanTasks) {
      if (candidate.parentTaskId === targetTask.id && candidate.status === 'completed') {
        authorizedTaskIds.add(candidate.id);
      }
    }

    const upstreamTaskIds = [...authorizedTaskIds].sort();

    const scopedFacts: Record<string, SharedContextFact> = {};
    const authoritativeFacts: Record<string, SharedContextFact> = {};
    const verifiedFacts: Record<string, SharedContextFact> = {};
    const disputedFacts: Record<string, SharedContextFact> = {};
    const authoritativeResolutionEvidenceIds = new Set<string>();

    for (const [key, fact] of Object.entries(doc.facts)) {
      const isGlobalAuthoritative =
        fact.provenance.sourceType === 'objective' ||
        fact.provenance.sourceType === 'memory_seed' ||
        fact.provenance.sourceType === 'conflict_resolution';
      const isFromAuthorizedTask =
        fact.provenance.sourceTaskId !== undefined &&
        authorizedTaskIds.has(fact.provenance.sourceTaskId);
      const hasAuthorizedCompetingClaim =
        fact.status === 'disputed' &&
        fact.competingClaims.some(
          (c) => c.sourceTaskId !== undefined && authorizedTaskIds.has(c.sourceTaskId),
        );

      if (isGlobalAuthoritative || isFromAuthorizedTask || hasAuthorizedCompetingClaim) {
        scopedFacts[key] = fact;
        if (fact.status === 'authoritative') {
          authoritativeFacts[key] = fact;
        } else if (fact.status === 'verified') {
          verifiedFacts[key] = fact;
        } else if (fact.status === 'disputed') {
          disputedFacts[key] = fact;
        }
        if (isGlobalAuthoritative) {
          for (const evId of fact.evidenceIds) {
            authoritativeResolutionEvidenceIds.add(evId);
          }
        }
      }
    }

    const upstreamFindings = doc.findings.filter(
      (f) =>
        f.provenance.sourceTaskId !== undefined && authorizedTaskIds.has(f.provenance.sourceTaskId),
    );

    const upstreamOutputs: Record<string, Record<string, unknown>> = {};
    for (const upId of upstreamTaskIds) {
      const out = doc.taskOutputs[upId];
      if (out !== undefined) {
        upstreamOutputs[upId] = out;
      }
    }

    const explicitRequestedEvidenceIds = new Set<string>([
      ...extractStringIdArray(targetTask.input['authorizedEvidenceIds']),
      ...extractStringIdArray(targetTask.input['evidenceIds']),
    ]);

    const referencedByAuthorizedContext = new Set<string>(explicitRequestedEvidenceIds);
    for (const fact of Object.values(scopedFacts)) {
      for (const evId of fact.evidenceIds) {
        referencedByAuthorizedContext.add(evId);
      }
    }
    for (const entry of upstreamFindings) {
      for (const evId of entry.finding.evidenceIds ?? []) {
        referencedByAuthorizedContext.add(evId);
      }
    }

    // Strict evidence authorization:
    // - Task-owned evidence is included ONLY if its `sourceTaskId` is in `authorizedTaskIds`
    //   OR it is explicitly cited by an authoritative conflict resolution / objective fact.
    // - Objective/legacy evidence without a `sourceTaskId` is included ONLY when explicitly
    //   referenced by authorized facts, upstream findings, or targetTask's explicit evidence refs.
    // - Unauthorized references to unrelated parallel tasks' evidence are strictly excluded.
    const scopedEvidence = doc.evidence.filter((ev) => {
      if (ev.sourceTaskId !== undefined) {
        return (
          authorizedTaskIds.has(ev.sourceTaskId) || authoritativeResolutionEvidenceIds.has(ev.id)
        );
      }
      return referencedByAuthorizedContext.has(ev.id);
    });

    return Object.freeze({
      orchestrationId: doc.orchestrationId,
      contextVersion: doc.version,
      parentObjective: doc.parentObjective,
      applicationId: targetTask.applicationId ?? doc.applicationId,
      upstreamTaskIds,
      facts: Object.freeze(scopedFacts),
      authoritativeFacts: Object.freeze(authoritativeFacts),
      verifiedFacts: Object.freeze(verifiedFacts),
      disputedFacts: Object.freeze(disputedFacts),
      upstreamFindings: Object.freeze(upstreamFindings),
      upstreamOutputs: Object.freeze(upstreamOutputs),
      evidence: Object.freeze(scopedEvidence),
      relevantMemory: Object.freeze([...doc.relevantMemory]),
    });
  }

  private collectTransitiveUpstreamIds(
    targetTask: AgentTask,
    allPlanTasks: readonly AgentTask[],
  ): Set<string> {
    const byId = new Map(allPlanTasks.map((t) => [t.id, t]));
    const visited = new Set<string>();
    const queue = targetTask.dependencies.map((d) => d.taskId);

    while (queue.length > 0) {
      const nextId = queue.shift();
      if (!nextId || visited.has(nextId)) {
        continue;
      }
      visited.add(nextId);
      const node = byId.get(nextId);
      if (node) {
        for (const dep of node.dependencies) {
          if (!visited.has(dep.taskId)) {
            queue.push(dep.taskId);
          }
        }
      }
    }
    return visited;
  }

  private resolveContextPath(orchestrationId: string): string {
    return ensureSafeSubpath(this.paths.executionsDir, `context-${orchestrationId}.json`);
  }

  private parseContext(raw: string, filePath: string): SharedContextDocument {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: 'Invalid JSON in shared context file',
        recoveryHint: 'Repair malformed JSON in shared context file.',
        cause: err,
      });
    }
    const validated = SharedContextDocumentSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `SharedContextDocument validation failed: ${validated.error.message}`,
        recoveryHint: 'Ensure shared context conforms to SharedContextDocumentSchema.',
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
