import { randomUUID } from 'node:crypto';
import { redactSensitiveText, redactUnknownValue } from '@ape/policy';
import { RuntimeEventSchema, type RuntimeEvent, type RuntimeEventType } from '@ape/shared';

export type RuntimeEventListener = (event: RuntimeEvent) => void;

export interface EmitRuntimeEventInput {
  readonly eventId?: string;
  readonly timestamp?: string;
  readonly type: RuntimeEventType;
  readonly sessionId?: string;
  readonly orchestrationId?: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface RuntimeEventStreamOptions {
  readonly maxBufferSize?: number;
  readonly knownSecrets?: readonly string[];
}

/**
 * Pub/sub event stream for real-time `RuntimeEvent` delivery with automatic secret redaction
 * and a bounded ring buffer for status/diagnostic inspection.
 */
export class RuntimeEventStream {
  private readonly maxBufferSize: number;
  private readonly buffer: RuntimeEvent[] = [];
  private readonly listeners = new Set<RuntimeEventListener>();
  private readonly knownSecrets = new Set<string>();

  public constructor(options: RuntimeEventStreamOptions = {}) {
    const size = options.maxBufferSize ?? 500;
    this.maxBufferSize = Number.isInteger(size) && size > 0 ? size : 500;
    if (options.knownSecrets) {
      for (const secret of options.knownSecrets) {
        if (secret.length >= 4) {
          this.knownSecrets.add(secret);
        }
      }
    }
  }

  public addKnownSecret(secret: string): void {
    if (secret.length >= 4) {
      this.knownSecrets.add(secret);
    }
  }

  public subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSubscriberCount(): number {
    return this.listeners.size;
  }

  public emit(input: EmitRuntimeEventInput): RuntimeEvent {
    const secrets = [...this.knownSecrets];
    const redactedMessage = redactSensitiveText(input.message, secrets).value;

    let redactedData: Record<string, unknown> | undefined;
    if (input.data !== undefined) {
      const result = redactUnknownValue(input.data, secrets).value;
      if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
        redactedData = result as Record<string, unknown>;
      }
    }

    const event = RuntimeEventSchema.parse({
      eventId: input.eventId ?? `evt-${randomUUID().slice(0, 12)}`,
      timestamp: input.timestamp ?? new Date().toISOString(),
      type: input.type,
      sessionId: input.sessionId,
      orchestrationId: input.orchestrationId,
      taskId: input.taskId,
      agentId: input.agentId,
      message: redactedMessage.length > 0 ? redactedMessage : '[event]',
      ...(redactedData !== undefined ? { data: redactedData } : {}),
    });

    this.buffer.push(event);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber faults so streaming continues for other listeners.
      }
    }

    return event;
  }

  public getRecentEvents(limit?: number): RuntimeEvent[] {
    if (limit === undefined) {
      return [...this.buffer];
    }
    if (limit <= 0) {
      return [];
    }
    return this.buffer.slice(-limit);
  }

  public clear(): void {
    this.buffer.length = 0;
  }
}
