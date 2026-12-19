import type {
  PlanCompletionEvaluation,
  PlanCompletionEvaluationRequest,
} from './planner-adapter.js';

/**
 * Centralized, planner-independent objective completion governance evaluator.
 * Enforces task lifecycle completion, conflict resolution, disputed-fact integrity,
 * and explicit `ObjectiveCompletionRequirements` (evidence presence/count, provenance,
 * freshness, required finding categories, and required facts/subjects).
 */
export function evaluateObjectiveCompletion(
  request: PlanCompletionEvaluationRequest,
): PlanCompletionEvaluation {
  const tasks = request.tasks;
  const activeOrPending = tasks.filter((t) => t.status === 'pending' || t.status === 'running');
  const unresolvedConflicts = request.conflicts.filter(
    (c) =>
      c.status === 'verification_pending' ||
      c.status === 'verification_required' ||
      c.status === 'unresolved',
  );

  if (activeOrPending.length > 0) {
    return {
      status: 'continue',
      isObjectiveSatisfied: false,
      summary: `${activeOrPending.length} task(s) remain pending or running.`,
    };
  }

  const failed = tasks.filter((t) => t.status === 'failed');
  if (failed.length > 0) {
    return {
      status: 'failed',
      isObjectiveSatisfied: false,
      summary: `Orchestration failed: ${failed.length} task(s) failed (${failed.map((t) => t.id).join(', ')}).`,
    };
  }

  const cancelled = tasks.filter((t) => t.status === 'cancelled');
  if (cancelled.length > 0 && cancelled.length === tasks.length) {
    return {
      status: 'cancelled',
      isObjectiveSatisfied: false,
      summary: 'Orchestration was cancelled.',
    };
  }

  const needsApproval = tasks.filter((t) => t.status === 'needs_approval');
  if (needsApproval.length > 0) {
    return {
      status: 'paused_for_approval',
      isObjectiveSatisfied: false,
      summary: `Paused awaiting approval for ${needsApproval.length} task(s): ${needsApproval.map((t) => t.id).join(', ')}.`,
    };
  }

  const blocked = tasks.filter((t) => t.status === 'blocked');
  if (blocked.length > 0 || unresolvedConflicts.length > 0) {
    return {
      status: 'blocked',
      isObjectiveSatisfied: false,
      summary: `Orchestration blocked (${blocked.length} blocked task(s), ${unresolvedConflicts.length} unresolved conflict(s)).`,
    };
  }

  const completed = tasks.filter((t) => t.status === 'completed');
  if (completed.length === tasks.length && tasks.length > 0) {
    const req = request.plan.completionRequirements;
    const sharedContext = request.sharedContext;
    const failureReasons: string[] = [];

    // Always reject unresolved disputed facts unless explicitly disabled by completionRequirements
    const rejectDisputed = req?.rejectDisputedFacts ?? true;
    if (rejectDisputed && sharedContext) {
      const disputedKeys = Object.values(sharedContext.facts)
        .filter((f) => f.status === 'disputed')
        .map((f) => f.key);
      if (disputedKeys.length > 0) {
        failureReasons.push(`contradictory/disputed fact(s): ${disputedKeys.join(', ')}`);
      }
    }

    if (req) {
      const planTaskIds = new Set(tasks.map((t) => t.id));
      const hasSourceTaskRestriction =
        (req.allowedEvidenceSourceTaskIds?.length ?? 0) > 0 ||
        (req.allowedEvidenceCapabilities?.length ?? 0) > 0;

      const allowedSourceTaskIds = new Set<string>(planTaskIds);
      if (req.allowedEvidenceSourceTaskIds && req.allowedEvidenceSourceTaskIds.length > 0) {
        const explicit = new Set(req.allowedEvidenceSourceTaskIds);
        for (const id of [...allowedSourceTaskIds]) {
          if (!explicit.has(id)) {
            allowedSourceTaskIds.delete(id);
          }
        }
      }
      if (req.allowedEvidenceCapabilities && req.allowedEvidenceCapabilities.length > 0) {
        const capSet = new Set(req.allowedEvidenceCapabilities);
        for (const t of tasks) {
          if (!capSet.has(t.requiredCapability)) {
            allowedSourceTaskIds.delete(t.id);
          }
        }
      }

      const nowMs = Date.now();
      const allEvidence = sharedContext?.evidence ?? [];
      const validEvidence = allEvidence.filter((ev) => {
        // Provenance verification: evidence must come from an authorized contributing task
        if (ev.sourceTaskId !== undefined) {
          if (!allowedSourceTaskIds.has(ev.sourceTaskId)) {
            return false;
          }
        } else if (hasSourceTaskRestriction) {
          return false;
        }

        // Freshness verification
        if (req.maxEvidenceAgeMs !== undefined) {
          const capturedMs = Date.parse(ev.capturedAt);
          if (Number.isNaN(capturedMs) || nowMs - capturedMs > req.maxEvidenceAgeMs) {
            return false;
          }
        }

        return true;
      });

      const validEvidenceById = new Map(validEvidence.map((ev) => [ev.id, ev]));

      const minEvidenceRequired = Math.max(req.requireEvidence ? 1 : 0, req.minEvidenceCount ?? 0);
      if (validEvidence.length < minEvidenceRequired) {
        failureReasons.push(
          `required at least ${minEvidenceRequired} valid evidence item(s), found ${validEvidence.length}`,
        );
      }

      if (req.requiredEvidenceTypes && req.requiredEvidenceTypes.length > 0) {
        const presentTypes = new Set(validEvidence.map((ev) => ev.type));
        for (const evType of req.requiredEvidenceTypes) {
          if (!presentTypes.has(evType)) {
            failureReasons.push(`missing required evidence type "${evType}"`);
          }
        }
      }

      if (req.requiredFindingCategories && req.requiredFindingCategories.length > 0) {
        const relevantFindings = (sharedContext?.findings ?? []).filter((entry) => {
          if (!hasSourceTaskRestriction) {
            return true;
          }
          return (
            entry.provenance.sourceTaskId !== undefined &&
            allowedSourceTaskIds.has(entry.provenance.sourceTaskId)
          );
        });
        const presentCategories = new Set(relevantFindings.map((f) => f.finding.category));
        for (const category of req.requiredFindingCategories) {
          if (!presentCategories.has(category)) {
            failureReasons.push(`missing required finding category "${category}"`);
          }
        }
      }

      const factsMap = sharedContext?.facts ?? {};
      const factsByLowerKey = new Map(
        Object.entries(factsMap).map(([k, v]) => [k.toLowerCase(), v]),
      );

      for (const reqFactKey of req.requiredFacts ?? []) {
        const fact = factsMap[reqFactKey] ?? factsByLowerKey.get(reqFactKey.toLowerCase());
        if (!fact) {
          failureReasons.push(`missing required fact "${reqFactKey}"`);
          continue;
        }
        if (fact.status === 'disputed') {
          failureReasons.push(`required fact "${reqFactKey}" is disputed`);
          continue;
        }
        if (req.requireEvidence) {
          const hasValidFactEv = fact.evidenceIds.some((id) => validEvidenceById.has(id));
          if (!hasValidFactEv) {
            failureReasons.push(`required fact "${reqFactKey}" lacks valid supporting evidence`);
          }
        }
      }

      for (const reqSubj of req.requiredFactSubjects ?? []) {
        const claimKey = `${reqSubj.subject}::${reqSubj.attribute}`;
        const fact = factsMap[claimKey] ?? factsByLowerKey.get(claimKey.toLowerCase());
        if (!fact) {
          failureReasons.push(`missing required claim "${claimKey}"`);
          continue;
        }
        if (fact.status === 'disputed') {
          failureReasons.push(`required claim "${claimKey}" is contradictory/disputed`);
          continue;
        }
        if (reqSubj.requireAuthoritative && fact.status !== 'authoritative') {
          failureReasons.push(
            `required claim "${claimKey}" must be authoritative (actual: ${fact.status})`,
          );
          continue;
        }
        if (reqSubj.requireEvidence) {
          const hasValidClaimEv = fact.evidenceIds.some((id) => validEvidenceById.has(id));
          if (!hasValidClaimEv) {
            failureReasons.push(`required claim "${claimKey}" lacks valid supporting evidence`);
          }
        }
      }
    }

    if (failureReasons.length > 0) {
      return {
        status: 'blocked',
        isObjectiveSatisfied: false,
        summary: `All ${completed.length} task(s) completed, but objective completion requirements are not satisfied: ${failureReasons.join('; ')}.`,
      };
    }

    return {
      status: 'completed',
      isObjectiveSatisfied: true,
      summary: `Objective satisfied: all ${completed.length} planned and dynamically inserted task(s) completed with validated context (v${sharedContext?.version ?? 1}, evidence=${sharedContext?.evidence.length ?? 0}).`,
    };
  }

  return {
    status: 'cancelled',
    isObjectiveSatisfied: false,
    summary: 'Orchestration settled with partial cancellation.',
  };
}
