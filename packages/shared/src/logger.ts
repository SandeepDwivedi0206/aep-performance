export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface LogEntry {
  timestamp: string;
  level: Exclude<LogLevel, 'silent'>;
  message: string;
  context: Record<string, unknown>;
}

export type LogSink = (entry: LogEntry) => void;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface StructuredLoggerOptions {
  level?: LogLevel;
  context?: Record<string, unknown>;
  sink?: LogSink;
}

export class StructuredLogger {
  private readonly level: LogLevel;
  private readonly baseContext: Record<string, unknown>;
  private readonly sink: LogSink;

  public constructor(options: StructuredLoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.baseContext = { ...(options.context ?? {}) };
    this.sink =
      options.sink ??
      ((entry: LogEntry) => {
        process.stderr.write(`${JSON.stringify(entry)}\n`);
      });
  }

  public child(additionalContext: Record<string, unknown>): StructuredLogger {
    return new StructuredLogger({
      level: this.level,
      context: { ...this.baseContext, ...additionalContext },
      sink: this.sink,
    });
  }

  public debug(message: string, data?: Record<string, unknown>): void {
    this.emit('debug', message, data);
  }

  public info(message: string, data?: Record<string, unknown>): void {
    this.emit('info', message, data);
  }

  public warn(message: string, data?: Record<string, unknown>): void {
    this.emit('warn', message, data);
  }

  public error(message: string, data?: Record<string, unknown>): void {
    this.emit('error', message, data);
  }

  private emit(
    level: Exclude<LogLevel, 'silent'>,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.level]) {
      return;
    }
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      context: data ? { ...this.baseContext, ...data } : { ...this.baseContext },
    };
    this.sink(entry);
  }
}

export function createSilentLogger(context?: Record<string, unknown>): StructuredLogger {
  return new StructuredLogger({ level: 'silent', context });
}
