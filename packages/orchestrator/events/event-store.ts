import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  OrchestrationEventSchema,
  SafeIdentifierSchema,
  StorageCorruptionError,
  ValidationError,
  atomicWriteJson,
  ensureSafeSubpath,
  resolveApePaths,
  safeReadText,
  withFileLock,
  type ApePaths,
  type OrchestrationEvent,
  type OrchestrationEventType,
} from '@ape/shared';

const EventLogFileSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  orchestrationId: SafeIdentifierSchema,
  updatedAt: z.string().datetime({ offset: true }),
  events: z.array(OrchestrationEventSchema),
});

export interface RecordEventInput {
  orchestrationId: string;
  taskId?: string;
  type: OrchestrationEventType;
  details?: Record<string, unknown>;
}

/**
 * Durable local orchestration event and decision log stored under
 * `.ape/state/executions/events-<orchestrationId>.json`.
 */
export class OrchestrationEventStore {
  private readonly paths: ApePaths;
  private sequence = 0;

  public constructor(workspaceRoot: string) {
    this.paths = resolveApePaths(workspaceRoot);
  }

  public async record(input: RecordEventInput): Promise<OrchestrationEvent> {
    const validOrchId = this.validateId(input.orchestrationId, 'orchestrationId');
    const filePath = this.resolveEventFilePath(validOrchId);

    return withFileLock(filePath, async () => {
      const existing = await this.readEventsUnlocked(filePath, validOrchId);
      this.sequence += 1;
      const seqNum = existing.length + 1;
      const now = new Date().toISOString();

      const candidate = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        eventId: `evt-${String(seqNum).padStart(4, '0')}-${randomUUID().slice(0, 6)}`,
        orchestrationId: validOrchId,
        taskId: input.taskId,
        timestamp: now,
        type: input.type,
        details: input.details ?? {},
      };

      const validated = OrchestrationEventSchema.safeParse(candidate);
      if (!validated.success) {
        throw new ValidationError('OrchestrationEvent failed validation', {
          issues: validated.error.issues,
        });
      }

      const updatedEvents = [...existing, validated.data];
      await atomicWriteJson(filePath, {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        orchestrationId: validOrchId,
        updatedAt: now,
        events: updatedEvents,
      });

      return validated.data;
    });
  }

  public async list(
    orchestrationId: string,
    filter?: { type?: OrchestrationEventType; taskId?: string },
  ): Promise<OrchestrationEvent[]> {
    const validOrchId = this.validateId(orchestrationId, 'orchestrationId');
    const filePath = this.resolveEventFilePath(validOrchId);
    const events = await this.readEventsUnlocked(filePath, validOrchId);

    return events.filter((evt) => {
      if (filter?.type && evt.type !== filter.type) {
        return false;
      }
      if (filter?.taskId && evt.taskId !== filter.taskId) {
        return false;
      }
      return true;
    });
  }

  private resolveEventFilePath(orchestrationId: string): string {
    return ensureSafeSubpath(this.paths.executionsDir, `events-${orchestrationId}.json`);
  }

  private async readEventsUnlocked(
    filePath: string,
    orchestrationId: string,
  ): Promise<OrchestrationEvent[]> {
    const raw = await safeReadText(filePath);
    if (raw === null) {
      return [];
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Invalid JSON in orchestration event history for "${orchestrationId}"`,
        recoveryHint: 'Repair malformed JSON in event log file.',
        cause: err,
      });
    }
    const validated = EventLogFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new StorageCorruptionError({
        filePath,
        reason: `Event log schema validation failed: ${validated.error.message}`,
        recoveryHint: 'Ensure event history conforms to OrchestrationEventSchema.',
      });
    }
    return validated.data.events;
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
