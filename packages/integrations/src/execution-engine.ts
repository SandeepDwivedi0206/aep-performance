import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  calculateWorkloadExecutionBudget,
  isSensitiveKey,
  redactSensitiveText,
  type LocalSecretProvider,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApeError,
  BlazeMeterConfigSchema,
  CURRENT_SCHEMA_VERSION,
  EntityNotFoundError,
  EvidenceReferenceSchema,
  ExecutionResultSummarySchema,
  ExecutionRunRecordSchema,
  PolicyViolationError,
  RunCheckpointSchema,
  ValidationError,
  atomicWriteFile,
  atomicWriteJson,
  ensureSafeSubpath,
  safeReadText,
  withFileLock,
  type ArtifactIntegrityEntry,
  type BlazeMeterConfig,
  type EndpointMetricSummary,
  type ExecutionMode,
  type ExecutionResultSummary,
  type ExecutionRunRecord,
  type LoadEngine,
  type PerformanceTestType,
  type RunCheckpoint,
  type SlaThresholds,
  type WorkloadBudgetBreakdown,
  type WorkloadModel,
} from '@ape/shared';
import { TamperEvidentAuditLogger } from './enterprise-hardening.js';
import { computeWorkloadPeakMetrics } from './workload-profiles.js';

export interface RawLatencySample {
  readonly label: string;
  readonly latencyMs: number;
  readonly success: boolean;
  readonly timestampMs: number;
}

export function percentile(sortedValues: readonly number[], pct: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedValues.length) - 1),
  );
  return Number((sortedValues[idx] ?? 0).toFixed(2));
}

export function summarizeSamples(
  samples: readonly RawLatencySample[],
  thresholds?: SlaThresholds,
): ExecutionResultSummary {
  if (samples.length === 0) {
    return ExecutionResultSummarySchema.parse({
      totalRequests: 0,
      failedRequests: 0,
      errorRatePct: 0,
      durationSeconds: 0,
      throughputRps: 0,
      minMs: 0,
      avgMs: 0,
      p50Ms: 0,
      p90Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      perEndpoint: [],
    });
  }

  const allLatencies = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const totalRequests = samples.length;
  const failedRequests = samples.filter((s) => !s.success).length;
  const errorRatePct = Number(((failedRequests / totalRequests) * 100).toFixed(3));
  const minTs = Math.min(...samples.map((s) => s.timestampMs));
  const maxTs = Math.max(...samples.map((s) => s.timestampMs));
  const durationSeconds = Number(Math.max(0.1, (maxTs - minTs) / 1000).toFixed(3));
  const throughputRps = Number((totalRequests / durationSeconds).toFixed(3));
  const avgMs = Number((allLatencies.reduce((a, b) => a + b, 0) / totalRequests).toFixed(2));
  const p50Ms = percentile(allLatencies, 50);
  const p90Ms = percentile(allLatencies, 90);
  const p95Ms = percentile(allLatencies, 95);
  const p99Ms = percentile(allLatencies, 99);
  const minMs = Number((allLatencies[0] ?? 0).toFixed(2));
  const maxMs = Number((allLatencies[allLatencies.length - 1] ?? 0).toFixed(2));

  const byLabel = new Map<string, RawLatencySample[]>();
  for (const s of samples) {
    const arr = byLabel.get(s.label) ?? [];
    arr.push(s);
    byLabel.set(s.label, arr);
  }

  const perEndpoint: EndpointMetricSummary[] = Array.from(byLabel.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, list]) => {
      const lats = list.map((s) => s.latencyMs).sort((a, b) => a - b);
      const fails = list.filter((s) => !s.success).length;
      return {
        label,
        requests: list.length,
        failures: fails,
        errorRatePct: Number(((fails / list.length) * 100).toFixed(3)),
        avgMs: Number((lats.reduce((a, b) => a + b, 0) / lats.length).toFixed(2)),
        p50Ms: percentile(lats, 50),
        p90Ms: percentile(lats, 90),
        p95Ms: percentile(lats, 95),
        p99Ms: percentile(lats, 99),
        maxMs: Number((lats[lats.length - 1] ?? 0).toFixed(2)),
      };
    });

  let slaEvaluation;
  if (thresholds) {
    const violations: string[] = [];
    if (p95Ms > thresholds.p95Ms) {
      violations.push(`p95 latency (${p95Ms}ms) exceeded threshold (${thresholds.p95Ms}ms)`);
    }
    if (p99Ms > thresholds.p99Ms) {
      violations.push(`p99 latency (${p99Ms}ms) exceeded threshold (${thresholds.p99Ms}ms)`);
    }
    if (errorRatePct > thresholds.maxErrorRatePct) {
      violations.push(
        `error rate (${errorRatePct}%) exceeded threshold (${thresholds.maxErrorRatePct}%)`,
      );
    }
    if (throughputRps < thresholds.minThroughputRps) {
      violations.push(
        `throughput (${throughputRps} RPS) fell below minimum (${thresholds.minThroughputRps} RPS)`,
      );
    }
    slaEvaluation = {
      passed: violations.length === 0,
      violations,
      thresholds,
    };
  }

  return ExecutionResultSummarySchema.parse({
    totalRequests,
    failedRequests,
    errorRatePct,
    durationSeconds,
    throughputRps,
    minMs,
    avgMs,
    p50Ms,
    p90Ms,
    p95Ms,
    p99Ms,
    maxMs,
    perEndpoint,
    ...(slaEvaluation ? { slaEvaluation } : {}),
  });
}

/**
 * Parses k6 `--out json=...` NDJSON stream into ExecutionResultSummary.
 */
export function parseK6JsonResults(
  ndjsonContent: string,
  thresholds?: SlaThresholds,
): ExecutionResultSummary {
  const samples: RawLatencySample[] = [];
  const lines = ndjsonContent.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj['type'] !== 'Point' || obj['metric'] !== 'http_req_duration') {
      continue;
    }
    const data = (obj['data'] ?? {}) as Record<string, unknown>;
    const value = typeof data['value'] === 'number' ? data['value'] : undefined;
    if (value === undefined || !Number.isFinite(value)) {
      continue;
    }
    const tags = (data['tags'] ?? {}) as Record<string, unknown>;
    const label =
      typeof tags['stepId'] === 'string'
        ? tags['stepId']
        : typeof tags['name'] === 'string'
          ? tags['name']
          : typeof tags['url'] === 'string'
            ? tags['url']
            : 'http_request';
    const statusNum = Number(tags['status'] ?? 200);
    const success =
      tags['expected_response'] !== 'false' &&
      tags['expected_response'] !== false &&
      statusNum >= 100 &&
      statusNum < 400;
    const ts =
      typeof data['time'] === 'string' ? Date.parse(data['time']) || Date.now() : Date.now();
    samples.push({ label, latencyMs: Math.max(0, value), success, timestampMs: ts });
  }

  return summarizeSamples(samples, thresholds);
}

/**
 * RFC-4180 compliant single-line CSV parser supporting quoted fields containing commas and escaped quotes.
 */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Parses Apache JMeter JTL (CSV or XML) output into ExecutionResultSummary.
 */
export function parseJMeterJtl(
  jtlContent: string,
  thresholds?: SlaThresholds,
): ExecutionResultSummary {
  const samples: RawLatencySample[] = [];
  const trimmed = jtlContent.trim();

  if (trimmed.startsWith('<')) {
    // XML JTL format: <httpSample t="45" ts="1700000000000" s="true" lb="GET /products" .../>
    const sampleRegex = /<(?:httpSample|sample)\s+([^>]+)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = sampleRegex.exec(trimmed)) !== null) {
      const attrs = match[1] ?? '';
      const t = Number(/\bt="([^"]+)"/.exec(attrs)?.[1] ?? '0');
      const ts = Number(/\bts="([^"]+)"/.exec(attrs)?.[1] ?? String(Date.now()));
      const s = /\bs="([^"]+)"/.exec(attrs)?.[1] === 'true';
      const lb = /\blb="([^"]+)"/.exec(attrs)?.[1] ?? 'sample';
      samples.push({ label: lb, latencyMs: Math.max(0, t), success: s, timestampMs: ts });
    }
    return summarizeSamples(samples, thresholds);
  }

  // CSV JTL format: timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,...
  const lines = trimmed.split(/\r?\n/);
  let tsIdx = 0;
  let elapsedIdx = 1;
  let labelIdx = 2;
  let successIdx = 7;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    const cols = parseCsvLine(line);
    if (i === 0 && cols.includes('timeStamp') && cols.includes('elapsed')) {
      tsIdx = cols.indexOf('timeStamp');
      elapsedIdx = cols.indexOf('elapsed');
      labelIdx = cols.indexOf('label');
      successIdx = cols.indexOf('success');
      continue;
    }
    const ts = Number(cols[tsIdx] ?? Date.now());
    const elapsed = Number(cols[elapsedIdx] ?? 0);
    const label = cols[labelIdx] ?? 'sample';
    const success = (cols[successIdx] ?? 'true').toLowerCase() === 'true';
    if (Number.isFinite(elapsed)) {
      samples.push({
        label,
        latencyMs: Math.max(0, elapsed),
        success,
        timestampMs: Number.isFinite(ts) ? ts : Date.now(),
      });
    }
  }

  return summarizeSamples(samples, thresholds);
}

export interface AdapterExecuteContext {
  readonly runId: string;
  readonly applicationId: string;
  readonly engine: LoadEngine;
  readonly scriptPath: string;
  readonly runArtifactsDir: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly thresholds?: SlaThresholds;
  readonly ephemeralEnv?: Readonly<Record<string, string>>;
  readonly runtimeProperties?: Readonly<Record<string, string>>;
  readonly onStreamLine?: (line: string) => void;
  readonly onCheckpoint?: (
    progressPct: number,
    samplesObserved: number,
    note: string,
  ) => Promise<void>;
}

export interface AdapterExecuteResult {
  readonly rawResultFile: string;
  readonly resultSummary: ExecutionResultSummary;
  readonly remoteRunId?: string;
  readonly engineVersion?: string;
  readonly streamedLines: number;
}

export interface LoadExecutionAdapter {
  readonly mode: ExecutionMode;
  readonly engine: LoadEngine;
  readonly isDeterministicTestAdapter: boolean;
  execute(ctx: AdapterExecuteContext): Promise<AdapterExecuteResult>;
}

function resolveWindowsBatchBinary(binary: string): string | null {
  if (process.platform !== 'win32') {
    return null;
  }
  const lower = binary.toLowerCase();
  if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
    if (existsSync(binary)) {
      return binary;
    }
    const pathDirs = (process.env['PATH'] ?? '').split(';').filter((d) => d.length > 0);
    for (const dir of pathDirs) {
      const candidate = join(dir, binary);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }
  if (lower.endsWith('.exe') || lower.endsWith('.com')) {
    return null;
  }
  if (binary.includes('\\') || binary.includes('/')) {
    if (existsSync(`${binary}.exe`) || existsSync(`${binary}.com`)) {
      return null;
    }
    if (existsSync(`${binary}.cmd`)) {
      return `${binary}.cmd`;
    }
    if (existsSync(`${binary}.bat`)) {
      return `${binary}.bat`;
    }
    return null;
  }
  const pathDirs = (process.env['PATH'] ?? '').split(';').filter((d) => d.length > 0);
  for (const dir of pathDirs) {
    if (existsSync(join(dir, `${binary}.exe`)) || existsSync(join(dir, `${binary}.com`))) {
      return null;
    }
    const cmdPath = join(dir, `${binary}.cmd`);
    if (existsSync(cmdPath)) {
      return cmdPath;
    }
    const batPath = join(dir, `${binary}.bat`);
    if (existsSync(batPath)) {
      return batPath;
    }
  }
  return null;
}

function quoteWindowsCmdToken(token: string): string {
  if (/[\r\n"%!]/.test(token)) {
    throw new ValidationError(
      `Refused unsafe Windows command argument containing disallowed control/expansion characters`,
    );
  }
  if (/[\s()&|<>^;,]/.test(token) || token.length === 0) {
    return `"${token}"`;
  }
  return token;
}

function terminateChildProcess(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Fall back to standard kill
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore if already exited
  }
}

async function runLocalEngineProcess(params: {
  binary: string;
  args: string[];
  timeoutMs: number;
  signal: AbortSignal;
  ephemeralEnv?: Readonly<Record<string, string>>;
  extraKnownSecrets?: readonly string[];
  onLine?: (line: string) => void;
}): Promise<{ exitCode: number; streamedLines: number; recentLines: string[] }> {
  const winBatch = resolveWindowsBatchBinary(params.binary);
  const knownSecrets = [
    ...Object.values(params.ephemeralEnv ?? {}),
    ...(params.extraKnownSecrets ?? []),
  ].filter((v) => v.length >= 4);
  const childEnv =
    params.ephemeralEnv && Object.keys(params.ephemeralEnv).length > 0
      ? { ...process.env, ...params.ephemeralEnv }
      : process.env;

  return new Promise((resolvePromise, rejectPromise) => {
    let streamedLines = 0;
    const recentLines: string[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      params.signal.removeEventListener('abort', onAbort);
    };

    const safeResolve = (value: {
      exitCode: number;
      streamedLines: number;
      recentLines: string[];
    }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };

    const safeReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    let child: ReturnType<typeof spawn>;
    const onAbort = (): void => {
      if (child) {
        terminateChildProcess(child);
      }
      safeReject(
        new ApeError({ code: 'EXECUTION_CANCELLED', message: 'Execution cancelled by user' }),
      );
    };

    if (params.signal.aborted) {
      safeReject(
        new ApeError({ code: 'EXECUTION_CANCELLED', message: 'Execution cancelled by user' }),
      );
      return;
    }

    try {
      if (winBatch) {
        const comspec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
        const commandLine = [winBatch, ...params.args].map(quoteWindowsCmdToken).join(' ');
        child = spawn(comspec, ['/d', '/s', '/c', `"${commandLine}"`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv,
          windowsVerbatimArguments: true,
          windowsHide: true,
        });
      } else {
        child = spawn(params.binary, params.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv,
          windowsHide: true,
        });
      }
    } catch (err) {
      safeReject(err);
      return;
    }

    params.signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      terminateChildProcess(child);
      safeReject(
        new ApeError({
          code: 'EXECUTION_TIMEOUT',
          message: `Local execution timed out after ${params.timeoutMs}ms`,
        }),
      );
    }, params.timeoutMs);

    const handleChunk = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const trimmedLine = line.trim();
        if (trimmedLine) {
          const scrubbedLine = redactSensitiveText(line, knownSecrets).value;
          streamedLines += 1;
          recentLines.push(scrubbedLine.trim());
          if (recentLines.length > 20) {
            recentLines.shift();
          }
          params.onLine?.(scrubbedLine);
        }
      }
    };
    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        safeReject(
          new ApeError({
            code: 'INTEGRATION_UNAVAILABLE',
            message: `Local load engine binary "${params.binary}" was not found in PATH. Install "${params.binary}" or use --mode deterministic for offline verification.`,
            details: { binary: params.binary },
          }),
        );
      } else {
        safeReject(err);
      }
    });

    child.on('close', (code) => {
      safeResolve({ exitCode: code ?? 1, streamedLines, recentLines });
    });
  });
}

function isSensitiveRuntimeProperty(key: string): boolean {
  return (
    isSensitiveKey(key) || /^ape\.auth\./i.test(key) || /pass|secret|token|key|auth/i.test(key)
  );
}

function escapeJavaPropertyKey(key: string): string {
  return key.replace(/\\/g, '\\\\').replace(/([=:\s])/g, '\\$1');
}

function escapeJavaPropertyValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/^[ \t]+/, (leading) => leading.replace(/ /g, '\\ ').replace(/\t/g, '\\t'));
}

function formatJavaPropertiesFile(entries: ReadonlyArray<readonly [string, string]>): string {
  return `${entries
    .map(([k, v]) => `${escapeJavaPropertyKey(k)}=${escapeJavaPropertyValue(v)}`)
    .join('\n')}\n`;
}

export interface EngineAvailabilityProbeResult {
  readonly available: boolean;
  readonly engine: LoadEngine;
  readonly binary: string;
  readonly engineVersion?: string;
  readonly error?: string;
}

export async function probeLocalEngineAvailability(
  engine: LoadEngine,
  binary: string,
  tempLogDir?: string,
): Promise<EngineAvailabilityProbeResult> {
  const tmpVersionLog =
    engine === 'jmeter' && tempLogDir
      ? join(tempLogDir, `.raw-jmeter-version-${randomUUID().slice(0, 6)}.log`)
      : undefined;
  const args =
    engine === 'jmeter'
      ? tmpVersionLog
        ? ['--version', '-j', tmpVersionLog]
        : ['--version']
      : ['version'];
  const controller = new AbortController();
  try {
    const res = await runLocalEngineProcess({
      binary,
      args,
      timeoutMs: 10000,
      signal: controller.signal,
    });
    const text = res.recentLines.join('\n');
    if (engine === 'jmeter') {
      const m = /(?:Apache\s+JMeter\s+)?(\d+\.\d+(?:\.\d+)?)/i.exec(text);
      const version = m?.[1]
        ? `Apache JMeter ${m[1]}`
        : res.recentLines.find((l) => /\d+\.\d+/.test(l));
      if (res.exitCode === 0 || version) {
        return {
          available: true,
          engine,
          binary,
          engineVersion: version ?? 'Apache JMeter',
        };
      }
      return {
        available: false,
        engine,
        binary,
        error: `Apache JMeter binary "${binary}" exited with code ${res.exitCode} during version preflight. Verify JMeter and Java (JRE/JDK) are installed and on PATH.`,
      };
    }
    const m = /k6\s+v?(\d+\.\d+(?:\.\d+)?)/i.exec(text);
    const version = m?.[1] ? `k6 v${m[1]}` : res.recentLines[0];
    if (res.exitCode === 0 || version) {
      return {
        available: true,
        engine,
        binary,
        engineVersion: version ?? 'k6',
      };
    }
    return {
      available: false,
      engine,
      binary,
      error: `k6 binary "${binary}" exited with code ${res.exitCode} during version preflight. Install k6 (https://k6.io) and ensure it is available on PATH.`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      engine,
      binary,
      error:
        engine === 'k6'
          ? `k6 engine binary "${binary}" is unavailable: ${detail}. Install k6 or execute with --engine jmeter.`
          : `Apache JMeter engine binary "${binary}" is unavailable: ${detail}. Install Apache JMeter and ensure "${binary}" is on PATH.`,
    };
  } finally {
    if (tmpVersionLog) {
      await rm(tmpVersionLog, { force: true }).catch(() => undefined);
    }
  }
}

async function probeLocalEngineVersion(
  engine: LoadEngine,
  binary: string,
  runArtifactsDir: string,
): Promise<string | undefined> {
  const probe = await probeLocalEngineAvailability(engine, binary, runArtifactsDir);
  return probe.available ? probe.engineVersion : undefined;
}

export class LocalK6ExecutionAdapter implements LoadExecutionAdapter {
  public readonly mode: ExecutionMode = 'local_k6';
  public readonly engine: LoadEngine = 'k6';
  public readonly isDeterministicTestAdapter = false;
  private readonly binary: string;

  public constructor(binary = 'k6') {
    this.binary = binary;
  }

  public async execute(ctx: AdapterExecuteContext): Promise<AdapterExecuteResult> {
    const outFile = join(ctx.runArtifactsDir, 'k6-results.ndjson');
    await ctx.onCheckpoint?.(10, 0, 'Starting local k6 process');
    const engineVersion = await probeLocalEngineVersion('k6', this.binary, ctx.runArtifactsDir);
    const { exitCode, streamedLines, recentLines } = await runLocalEngineProcess({
      binary: this.binary,
      args: ['run', '--out', `json=${outFile}`, ctx.scriptPath],
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
      ...(ctx.ephemeralEnv ? { ephemeralEnv: ctx.ephemeralEnv } : {}),
      ...(ctx.onStreamLine ? { onLine: ctx.onStreamLine } : {}),
    });
    const raw = (await safeReadText(outFile)) ?? '';
    const summary = parseK6JsonResults(raw, ctx.thresholds);
    await ctx.onCheckpoint?.(100, summary.totalRequests, `k6 process exited with code ${exitCode}`);
    if (summary.totalRequests === 0) {
      const excerpt = recentLines.slice(-8).join(' | ');
      throw new ApeError({
        code: 'ENGINE_EXECUTION_FAILED',
        message: `k6 exited with code ${exitCode} and produced 0 request samples${excerpt ? `: ${excerpt}` : ''}`,
        details: { exitCode, recentOutput: recentLines },
      });
    }
    return {
      rawResultFile: outFile,
      resultSummary: summary,
      ...(engineVersion ? { engineVersion } : {}),
      streamedLines,
    };
  }
}

export class LocalJMeterExecutionAdapter implements LoadExecutionAdapter {
  public readonly mode: ExecutionMode = 'local_jmeter';
  public readonly engine: LoadEngine = 'jmeter';
  public readonly isDeterministicTestAdapter = false;
  private readonly binary: string;

  public constructor(binary = 'jmeter') {
    this.binary = binary;
  }

  public async execute(ctx: AdapterExecuteContext): Promise<AdapterExecuteResult> {
    const jtlFile = join(ctx.runArtifactsDir, 'jmeter-results.jtl');
    const rawJmeterLogFile = join(ctx.runArtifactsDir, '.raw-jmeter.log');
    const redactedJmeterLogFile = join(ctx.runArtifactsDir, 'jmeter.log');
    await ctx.onCheckpoint?.(10, 0, 'Starting local Apache JMeter process');
    const engineVersion = await probeLocalEngineVersion('jmeter', this.binary, ctx.runArtifactsDir);
    const args: string[] = ['-n', '-t', ctx.scriptPath, '-l', jtlFile, '-j', rawJmeterLogFile];
    const sensitiveProps: Array<readonly [string, string]> = [];
    const secretPropValues: string[] = [];

    for (const [key, value] of Object.entries(ctx.runtimeProperties ?? {})) {
      if (isSensitiveRuntimeProperty(key)) {
        sensitiveProps.push([key, value]);
        if (value.length >= 4) {
          secretPropValues.push(value);
        }
      } else {
        args.push(`-J${key}=${value}`);
      }
    }

    let ephemeralPropsPath: string | undefined;
    if (sensitiveProps.length > 0) {
      ephemeralPropsPath = join(
        ctx.runArtifactsDir,
        `.ephemeral-secrets-${randomUUID().slice(0, 8)}.properties`,
      );
      await atomicWriteFile(ephemeralPropsPath, formatJavaPropertiesFile(sensitiveProps));
      await chmod(ephemeralPropsPath, 0o600).catch(() => undefined);
      args.push('-q', ephemeralPropsPath);
    }

    const allKnownSecrets = [
      ...secretPropValues,
      ...Object.values(ctx.ephemeralEnv ?? {}).filter((v) => v.length >= 4),
    ];

    let exitCode = 1;
    let streamedLines = 0;
    let recentLines: string[] = [];
    try {
      const procRes = await runLocalEngineProcess({
        binary: this.binary,
        args,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
        ...(ctx.ephemeralEnv ? { ephemeralEnv: ctx.ephemeralEnv } : {}),
        ...(secretPropValues.length > 0 ? { extraKnownSecrets: secretPropValues } : {}),
        ...(ctx.onStreamLine ? { onLine: ctx.onStreamLine } : {}),
      });
      exitCode = procRes.exitCode;
      streamedLines = procRes.streamedLines;
      recentLines = procRes.recentLines;
    } finally {
      if (ephemeralPropsPath) {
        await rm(ephemeralPropsPath, { force: true }).catch(() => undefined);
      }
      const rawLog = await safeReadText(rawJmeterLogFile);
      if (rawLog !== null) {
        await atomicWriteFile(
          redactedJmeterLogFile,
          redactSensitiveText(rawLog, allKnownSecrets).value,
        );
      }
      await rm(rawJmeterLogFile, { force: true }).catch(() => undefined);
    }

    const raw = (await safeReadText(jtlFile)) ?? '';
    const summary = parseJMeterJtl(raw, ctx.thresholds);
    await ctx.onCheckpoint?.(100, summary.totalRequests, `JMeter exited with code ${exitCode}`);
    if (summary.totalRequests === 0) {
      const excerpt = recentLines.slice(-8).join(' | ');
      throw new ApeError({
        code: 'ENGINE_EXECUTION_FAILED',
        message: `JMeter exited with code ${exitCode} and produced 0 JTL request samples${excerpt ? `: ${excerpt}` : ''}`,
        details: { exitCode, recentOutput: recentLines },
      });
    }
    return {
      rawResultFile: jtlFile,
      resultSummary: summary,
      ...(engineVersion ? { engineVersion } : {}),
      streamedLines,
    };
  }
}

export interface BlazeMeterTransport {
  uploadScript(params: {
    baseUrl: string;
    workspaceId: string;
    projectId: string;
    scriptName: string;
    scriptContent: string;
    authHeader: string;
  }): Promise<{ testId: string }>;
  startTest(params: {
    baseUrl: string;
    testId: string;
    authHeader: string;
  }): Promise<{ masterId: string }>;
  getStatus(params: { baseUrl: string; masterId: string; authHeader: string }): Promise<{
    status: 'BOOTING' | 'RUNNING' | 'ENDED' | 'ABORTED' | 'FAILED';
    progressPct: number;
  }>;
  fetchJtlOrResults(params: {
    baseUrl: string;
    masterId: string;
    authHeader: string;
  }): Promise<{ format: 'jtl' | 'k6_ndjson'; content: string }>;
}

/**
 * BlazeMeter Cloud Execution Integration (cloud runner — NOT a scripting engine).
 * Resolves API credentials exclusively via LocalSecretProvider and supports retry recovery.
 */
export class BlazeMeterCloudAdapter implements LoadExecutionAdapter {
  public readonly mode: ExecutionMode;
  public readonly engine: LoadEngine;
  public readonly isDeterministicTestAdapter: boolean;
  private readonly config: BlazeMeterConfig;
  private readonly secretProvider: LocalSecretProvider;
  private readonly transport?: BlazeMeterTransport;

  public constructor(params: {
    config: BlazeMeterConfig;
    engine: LoadEngine;
    secretProvider: LocalSecretProvider;
    transport?: BlazeMeterTransport;
    isDeterministicTestAdapter?: boolean;
  }) {
    this.config = BlazeMeterConfigSchema.parse(params.config);
    this.engine = params.engine;
    this.secretProvider = params.secretProvider;
    if (params.transport) {
      this.transport = params.transport;
    }
    this.isDeterministicTestAdapter = Boolean(params.isDeterministicTestAdapter);
    this.mode = this.isDeterministicTestAdapter ? 'deterministic_blazemeter' : 'blazemeter_cloud';
  }

  public async execute(ctx: AdapterExecuteContext): Promise<AdapterExecuteResult> {
    const keyId = (
      await this.secretProvider.resolveRef(this.config.apiKeyIdRef)
    ).revealForTransportOnly();
    const keySecret = (
      await this.secretProvider.resolveRef(this.config.apiKeySecretRef)
    ).revealForTransportOnly();
    if (!keyId || !keySecret) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message: `BlazeMeter credentials (${this.config.apiKeyIdRef.key}, ${this.config.apiKeySecretRef.key}) are not configured in local environment/vault.`,
      });
    }

    const transport = this.transport;
    if (!transport) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message:
          'BlazeMeter live network transport is disabled in offline local-only mode. Configure an explicit live transport or use deterministic test transport.',
      });
    }

    const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
    const scriptContent = await readFile(ctx.scriptPath, 'utf8');
    await ctx.onCheckpoint?.(15, 0, 'Uploading script artifact to BlazeMeter cloud');

    const { testId } = await this.withRetry(() =>
      transport.uploadScript({
        baseUrl: this.config.baseUrl,
        workspaceId: this.config.workspaceId,
        projectId: this.config.projectId,
        scriptName: `${ctx.applicationId}-${ctx.runId}.${this.engine === 'k6' ? 'js' : 'jmx'}`,
        scriptContent,
        authHeader,
      }),
    );

    const { masterId } = await this.withRetry(() =>
      transport.startTest({ baseUrl: this.config.baseUrl, testId, authHeader }),
    );
    await ctx.onCheckpoint?.(35, 0, `BlazeMeter remote execution started (masterId=${masterId})`);

    let streamedLines = 0;
    let status: 'BOOTING' | 'RUNNING' | 'ENDED' | 'ABORTED' | 'FAILED' = 'BOOTING';
    const pollDeadlineMs = Date.now() + ctx.timeoutMs;
    while (true) {
      if (ctx.signal.aborted) {
        throw new ApeError({
          code: 'EXECUTION_CANCELLED',
          message: 'BlazeMeter execution cancelled',
        });
      }
      const st = await this.withRetry(() =>
        transport.getStatus({ baseUrl: this.config.baseUrl, masterId, authHeader }),
      );
      status = st.status;
      streamedLines += 1;
      ctx.onStreamLine?.(
        `[blazemeter:${masterId}] status=${st.status} progress=${st.progressPct}%`,
      );
      await ctx.onCheckpoint?.(
        Math.min(90, Math.max(35, st.progressPct)),
        0,
        `BlazeMeter ${st.status}`,
      );
      if (st.status === 'ENDED') {
        break;
      }
      if (st.status === 'ABORTED' || st.status === 'FAILED') {
        throw new ApeError({
          code: 'REMOTE_EXECUTION_FAILED',
          message: `BlazeMeter execution ${masterId} terminated with status ${st.status}`,
        });
      }
      const remainingMs = pollDeadlineMs - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      const sleepMs = Math.min(this.config.pollIntervalMs, remainingMs);
      await new Promise((r) => setTimeout(r, sleepMs));
    }

    if (status !== 'ENDED') {
      throw new ApeError({
        code: 'EXECUTION_TIMEOUT',
        message: `BlazeMeter execution ${masterId} did not finish within polling window`,
      });
    }

    const remoteRes = await this.withRetry(() =>
      transport.fetchJtlOrResults({ baseUrl: this.config.baseUrl, masterId, authHeader }),
    );
    const outFile = join(
      ctx.runArtifactsDir,
      remoteRes.format === 'jtl' ? 'blazemeter-results.jtl' : 'blazemeter-results.ndjson',
    );
    await atomicWriteFile(outFile, remoteRes.content);
    const resultSummary =
      remoteRes.format === 'jtl'
        ? parseJMeterJtl(remoteRes.content, ctx.thresholds)
        : parseK6JsonResults(remoteRes.content, ctx.thresholds);
    await ctx.onCheckpoint?.(
      100,
      resultSummary.totalRequests,
      'BlazeMeter results retrieved and parsed',
    );

    return {
      rawResultFile: outFile,
      resultSummary,
      remoteRunId: masterId,
      streamedLines,
    };
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt < this.config.maxRetries) {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  }
}

/**
 * Deterministic local execution test adapter for offline CI/verification.
 * Produces real k6 NDJSON or JMeter JTL result files and parses them through
 * the REAL result parsers while honoring cancellation, timeouts, and checkpoints.
 */
export class DeterministicLoadExecutionAdapter implements LoadExecutionAdapter {
  public readonly mode: ExecutionMode;
  public readonly engine: LoadEngine;
  public readonly isDeterministicTestAdapter = true;
  private readonly simulatedDelayMs: number;
  private readonly latencyMultiplier: number;
  private readonly errorEveryN: number;

  public constructor(params: {
    engine: LoadEngine;
    simulatedDelayMs?: number;
    latencyMultiplier?: number;
    errorEveryN?: number;
  }) {
    this.engine = params.engine;
    this.mode = params.engine === 'k6' ? 'deterministic_local_k6' : 'deterministic_local_jmeter';
    this.simulatedDelayMs = params.simulatedDelayMs ?? 20;
    this.latencyMultiplier = params.latencyMultiplier ?? 1;
    this.errorEveryN = params.errorEveryN ?? 0;
  }

  public async execute(ctx: AdapterExecuteContext): Promise<AdapterExecuteResult> {
    await ctx.onCheckpoint?.(10, 0, `Initialized deterministic ${this.engine} execution`);

    const stepCount = 4;
    const perStepDelay = Math.max(2, Math.floor(this.simulatedDelayMs / stepCount));
    const startWall = Date.now();
    for (let s = 1; s <= stepCount; s++) {
      if (ctx.signal.aborted) {
        throw new ApeError({ code: 'EXECUTION_CANCELLED', message: 'Execution cancelled' });
      }
      if (Date.now() - startWall > ctx.timeoutMs) {
        throw new ApeError({
          code: 'EXECUTION_TIMEOUT',
          message: `Execution timed out after ${ctx.timeoutMs}ms`,
        });
      }
      await new Promise((r) => setTimeout(r, perStepDelay));
      ctx.onStreamLine?.(`[${this.mode}] wave ${s}/${stepCount} running`);
      await ctx.onCheckpoint?.(s * 20, s * 10, `Completed deterministic wave ${s}/${stepCount}`);
    }

    const baseTs = Date.now() - 10_000;
    const sampleCount = 40;
    const endpoints = ['step-1', 'step-2'];
    let rawContent = '';
    const outFile = join(
      ctx.runArtifactsDir,
      this.engine === 'k6' ? 'k6-results.ndjson' : 'jmeter-results.jtl',
    );

    if (this.engine === 'k6') {
      const lines: string[] = [];
      for (let i = 0; i < sampleCount; i++) {
        const ep = endpoints[i % endpoints.length] ?? 'step-1';
        const baseLat = 45 + ((i * 17) % 140) + (i % 10 === 9 ? 90 : 0);
        const latency = Number((baseLat * this.latencyMultiplier).toFixed(2));
        const isErr = this.errorEveryN > 0 && (i + 1) % this.errorEveryN === 0;
        lines.push(
          JSON.stringify({
            type: 'Point',
            metric: 'http_req_duration',
            data: {
              time: new Date(baseTs + i * 250).toISOString(),
              value: latency,
              tags: {
                stepId: ep,
                status: isErr ? '500' : '200',
                expected_response: isErr ? 'false' : 'true',
              },
            },
          }),
        );
      }
      rawContent = `${lines.join('\n')}\n`;
      await atomicWriteFile(outFile, rawContent);
      const summary = parseK6JsonResults(rawContent, ctx.thresholds);
      await ctx.onCheckpoint?.(100, summary.totalRequests, 'Deterministic k6 run complete');
      return {
        rawResultFile: outFile,
        resultSummary: summary,
        engineVersion: 'deterministic-synthetic-1.0',
        streamedLines: stepCount,
      };
    }

    const csvLines = [
      'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success',
    ];
    for (let i = 0; i < sampleCount; i++) {
      const ep = endpoints[i % endpoints.length] ?? 'step-1';
      const baseLat = 48 + ((i * 19) % 150) + (i % 10 === 9 ? 95 : 0);
      const latency = Math.round(baseLat * this.latencyMultiplier);
      const isErr = this.errorEveryN > 0 && (i + 1) % this.errorEveryN === 0;
      csvLines.push(
        `${baseTs + i * 250},${latency},${ep},${isErr ? 500 : 200},${isErr ? 'Error' : 'OK'},VU-1,text,${isErr ? 'false' : 'true'}`,
      );
    }
    rawContent = `${csvLines.join('\n')}\n`;
    await atomicWriteFile(outFile, rawContent);
    const summary = parseJMeterJtl(rawContent, ctx.thresholds);
    await ctx.onCheckpoint?.(100, summary.totalRequests, 'Deterministic JMeter run complete');
    return {
      rawResultFile: outFile,
      resultSummary: summary,
      engineVersion: 'deterministic-synthetic-1.0',
      streamedLines: stepCount,
    };
  }
}

export interface SubmitExecutionRequest {
  readonly applicationId: string;
  readonly environment?: string;
  readonly scriptPath: string;
  readonly adapter: LoadExecutionAdapter;
  readonly approvedBy?: string;
  readonly workloadId?: string;
  readonly workload?: WorkloadModel;
  readonly targetUrl?: string;
  readonly testType?: PerformanceTestType;
  readonly peakVus?: number;
  readonly peakRps?: number;
  readonly durationSeconds?: number;
  readonly approvedMaxVus?: number;
  readonly extraAllowedDomains?: string[];
  readonly ephemeralEnv?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly budgetBreakdown?: WorkloadBudgetBreakdown;
  readonly abortSignal?: AbortSignal;
  readonly thresholds?: SlaThresholds;
  readonly onStreamLine?: (line: string) => void;
}

/**
 * Bounded-concurrency, policy-governed, crash-recoverable Load Execution Orchestrator.
 * Never permits uncontrolled concurrent engine processes or unapproved load execution.
 */
export class ExecutionOrchestrator {
  private readonly workspaceRoot: string;
  private readonly policyEngine: PolicyEngine;
  private readonly maxConcurrentExecutions: number;
  private activeCount = 0;
  private peakConcurrentObserved = 0;
  private readonly waitQueue: (() => void)[] = [];
  private readonly abortControllers = new Map<string, AbortController>();

  public constructor(params: {
    workspaceRoot: string;
    policyEngine: PolicyEngine;
    maxConcurrentExecutions?: number;
  }) {
    this.workspaceRoot = resolve(params.workspaceRoot);
    this.policyEngine = params.policyEngine;
    const cap = params.maxConcurrentExecutions ?? 2;
    if (!Number.isInteger(cap) || cap < 1 || cap > 8) {
      throw new ValidationError(
        `maxConcurrentExecutions (${cap}) must be an integer between 1 and 8 to prevent uncontrolled engine process storms.`,
      );
    }
    this.maxConcurrentExecutions = cap;
  }

  public getPeakConcurrentObserved(): number {
    return this.peakConcurrentObserved;
  }

  public getExecutionsStateDir(): string {
    return join(this.workspaceRoot, '.ape', 'state', 'executions');
  }

  public getRunRecordPath(runId: string): string {
    return join(this.getExecutionsStateDir(), `${runId}.json`);
  }

  public getRunCheckpointPath(runId: string): string {
    return join(this.getExecutionsStateDir(), `${runId}.checkpoint.json`);
  }

  public async submitRun(request: SubmitExecutionRequest): Promise<ExecutionRunRecord> {
    // 1. Policy governance: load execution requires explicit approval under default policy
    const approvalRequired = this.policyEngine
      .getConfig()
      .approvalRequiredActions.includes('execute_load_test');
    if (approvalRequired && !request.approvedBy) {
      throw new PolicyViolationError({
        rule: 'approval_required',
        message:
          'Load test execution ("execute_load_test") requires explicit approval (--approved-by).',
        requiresApproval: true,
        details: { applicationId: request.applicationId, scriptPath: request.scriptPath },
      });
    }

    // 1b. Enforce load-test safety bounds (allowlist, stress escalation cap, production restrictions)
    if (request.targetUrl || request.workload || request.testType) {
      const wlMetrics = request.workload ? computeWorkloadPeakMetrics(request.workload) : undefined;
      const effectiveTestType: PerformanceTestType =
        request.testType ?? request.workload?.testType ?? 'load';
      const effectivePeakVus = request.peakVus ?? wlMetrics?.peakVus ?? 1;
      const effectivePeakRps = request.peakRps ?? wlMetrics?.peakRps;
      const effectiveDurationSeconds = request.durationSeconds ?? wlMetrics?.durationSeconds ?? 1;
      const effectiveApprovedMaxVus =
        request.approvedMaxVus ?? request.workload?.safetyBounds?.approvedMaxVus;
      const effectiveTargetUrl = request.targetUrl ?? 'http://localhost';

      this.policyEngine.assertLoadTestWithinSafetyBounds({
        targetUrl: effectiveTargetUrl,
        environment: request.environment ?? request.workload?.environment ?? 'local',
        testType: effectiveTestType,
        peakVus: effectivePeakVus,
        ...(effectivePeakRps !== undefined &&
        (request.peakRps !== undefined || request.workload?.modelType === 'arrival_rate')
          ? { peakRps: effectivePeakRps }
          : {}),
        durationSeconds: effectiveDurationSeconds,
        ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
        ...(effectiveApprovedMaxVus !== undefined
          ? { approvedMaxVus: effectiveApprovedMaxVus }
          : {}),
        ...(request.extraAllowedDomains
          ? { extraAllowedDomains: request.extraAllowedDomains }
          : {}),
      });
    }

    const resolvedScript = resolve(this.workspaceRoot, request.scriptPath);
    const scriptContent = await safeReadText(resolvedScript);
    if (scriptContent === null) {
      throw new EntityNotFoundError('LoadScript', resolvedScript);
    }
    const scriptSha256 = createHash('sha256').update(scriptContent).digest('hex');

    const wlMetrics = request.workload ? computeWorkloadPeakMetrics(request.workload) : undefined;
    const budgetEngine: 'k6' | 'jmeter' | 'deterministic' = request.adapter
      .isDeterministicTestAdapter
      ? 'deterministic'
      : request.adapter.engine;
    const computedBudget: WorkloadBudgetBreakdown | undefined =
      request.budgetBreakdown ??
      (request.workload
        ? calculateWorkloadExecutionBudget({
            engine: budgetEngine,
            rampUpSeconds: request.workload.rampUpSeconds,
            steadyStateSeconds: request.workload.steadyStateSeconds,
            rampDownSeconds: request.workload.rampDownSeconds,
            ...(wlMetrics ? { stagesDurationSeconds: wlMetrics.durationSeconds } : {}),
          })
        : request.durationSeconds !== undefined
          ? calculateWorkloadExecutionBudget({
              engine: budgetEngine,
              rampUpSeconds: 0,
              steadyStateSeconds: request.durationSeconds,
              rampDownSeconds: 0,
              stagesDurationSeconds: request.durationSeconds,
            })
          : undefined);

    const resolvedTimeout = this.policyEngine.resolveTaskTimeout({
      requiredCapability: 'load-execution',
      actionType: 'execute_load_test',
      ...(request.timeoutMs !== undefined ? { explicitTaskTimeoutMs: request.timeoutMs } : {}),
      ...(computedBudget ? { workloadBudget: computedBudget } : {}),
      allowExplicitBelowBudget: request.timeoutMs !== undefined,
    });
    const timeoutMs = resolvedTimeout.effectiveTimeoutMs;
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    await mkdir(this.getExecutionsStateDir(), { recursive: true });
    const runArtifactsDir = join(
      this.workspaceRoot,
      'artifacts',
      request.applicationId,
      'runs',
      runId,
    );
    await mkdir(runArtifactsDir, { recursive: true });

    let record: ExecutionRunRecord = ExecutionRunRecordSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runId,
      applicationId: request.applicationId,
      environment: request.environment ?? 'local',
      engine: request.adapter.engine,
      executionMode: request.adapter.mode,
      isDeterministicTestAdapter: request.adapter.isDeterministicTestAdapter,
      scriptPath: resolvedScript,
      scriptSha256,
      ...(request.workloadId ? { workloadId: request.workloadId } : {}),
      status: 'queued',
      approvedBy: request.approvedBy ?? 'policy-auto',
      timeoutMs,
      plannedTimeoutMs: resolvedTimeout.plannedTimeoutMs,
      effectiveTimeoutMs: resolvedTimeout.effectiveTimeoutMs,
      timeoutSource: resolvedTimeout.source,
      ...(resolvedTimeout.budgetBreakdown
        ? { budgetBreakdown: resolvedTimeout.budgetBreakdown }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
    await this.saveRunRecord(record);

    const controller = new AbortController();
    this.abortControllers.set(runId, controller);
    let onParentAbort: (() => void) | undefined;
    if (request.abortSignal) {
      if (request.abortSignal.aborted) {
        controller.abort(request.abortSignal.reason);
      } else {
        onParentAbort = () => controller.abort(request.abortSignal?.reason);
        request.abortSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    const queueStart = Date.now();
    await this.acquireSlot();
    const queueWaitMs = Date.now() - queueStart;
    this.peakConcurrentObserved = Math.max(this.peakConcurrentObserved, this.activeCount);

    let checkpointSeq = 0;
    const writeCheckpoint = async (
      status: RunCheckpoint['status'],
      progressPct: number,
      samplesObserved: number,
      note: string,
    ): Promise<void> => {
      checkpointSeq += 1;
      const cp = RunCheckpointSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        runId,
        sequence: checkpointSeq,
        status,
        progressPct,
        samplesObserved,
        recordedAt: new Date().toISOString(),
        note,
      });
      await atomicWriteJson(this.getRunCheckpointPath(runId), cp);
    };

    const startedMs = Date.now();
    try {
      if (controller.signal.aborted) {
        throw new ApeError({ code: 'EXECUTION_CANCELLED', message: 'Run cancelled while queued' });
      }

      record = ExecutionRunRecordSchema.parse({
        ...record,
        status: 'running',
        startedAt: new Date(startedMs).toISOString(),
        telemetry: { ...record.telemetry, queueWaitMs },
        updatedAt: new Date().toISOString(),
      });
      await this.saveRunRecord(record);
      await writeCheckpoint('running', 5, 0, 'Acquired execution slot');

      const auditLogger = new TamperEvidentAuditLogger(this.workspaceRoot);
      await auditLogger
        .record({
          actor: request.approvedBy ?? 'unknown-operator',
          action: 'load_execution_started',
          resource: `run:${runId}`,
          outcome: 'allowed',
          details: {
            applicationId: request.applicationId,
            environment: request.environment ?? 'local',
            engine: request.adapter.engine,
            executionMode: request.adapter.mode,
            isDeterministicTestAdapter: request.adapter.isDeterministicTestAdapter,
            scriptSha256,
            plannedTimeoutMs: resolvedTimeout.plannedTimeoutMs,
            effectiveTimeoutMs: resolvedTimeout.effectiveTimeoutMs,
            policyCeilingMs: resolvedTimeout.policyCeilingMs,
            timeoutSource: resolvedTimeout.source,
            ...(resolvedTimeout.budgetBreakdown
              ? { workloadDurationMs: resolvedTimeout.budgetBreakdown.workloadDurationMs }
              : {}),
          },
        })
        .catch(() => undefined);

      const ephemeralSecretValues = Object.values(request.ephemeralEnv ?? {}).filter(
        (v) => v.length >= 4,
      );
      const safeOnStreamLine = request.onStreamLine
        ? (line: string): void => {
            request.onStreamLine?.(redactSensitiveText(line, ephemeralSecretValues).value);
          }
        : undefined;

      const execRes = await request.adapter.execute({
        runId,
        applicationId: request.applicationId,
        engine: request.adapter.engine,
        scriptPath: resolvedScript,
        runArtifactsDir,
        timeoutMs,
        signal: controller.signal,
        ...(request.thresholds ? { thresholds: request.thresholds } : {}),
        ...(request.ephemeralEnv ? { ephemeralEnv: request.ephemeralEnv } : {}),
        ...(safeOnStreamLine ? { onStreamLine: safeOnStreamLine } : {}),
        onCheckpoint: async (pct, samples, note) => {
          await writeCheckpoint('running', pct, samples, note);
        },
      });

      const summaryFile = join(runArtifactsDir, 'result-summary.json');
      await atomicWriteJson(summaryFile, execRes.resultSummary);

      const artifactManifest = await this.buildArtifactManifest([
        { name: 'script', filePath: resolvedScript },
        { name: 'raw_results', filePath: execRes.rawResultFile },
        { name: 'result_summary', filePath: summaryFile },
      ]);
      await atomicWriteJson(join(runArtifactsDir, 'artifact-manifest.json'), artifactManifest);

      const completedAt = new Date().toISOString();
      record = ExecutionRunRecordSchema.parse({
        ...record,
        status: 'completed',
        ...(execRes.engineVersion ? { engineVersion: execRes.engineVersion } : {}),
        completedAt,
        durationMs: Math.max(1, Date.now() - startedMs),
        ...(execRes.remoteRunId ? { remoteRunId: execRes.remoteRunId } : {}),
        rawResultFile: execRes.rawResultFile,
        resultSummary: execRes.resultSummary,
        artifactManifest,
        telemetry: {
          queueWaitMs,
          streamedLines: execRes.streamedLines,
          memoryMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
        },
        evidence: [
          EvidenceReferenceSchema.parse({
            id: `ev-${runId}`,
            type: 'artifact_file',
            source: request.adapter.mode,
            summary: `Executed ${request.adapter.engine}${execRes.engineVersion ? ` (${execRes.engineVersion})` : ''} run "${runId}": ${execRes.resultSummary.totalRequests} reqs, p95=${execRes.resultSummary.p95Ms}ms, err=${execRes.resultSummary.errorRatePct}%`,
            path: summaryFile,
            sha256: artifactManifest.find((a) => a.name === 'result_summary')?.sha256,
            capturedAt: completedAt,
          }),
        ],
        updatedAt: completedAt,
      });
      await this.saveRunRecord(record);
      await writeCheckpoint(
        'completed',
        100,
        execRes.resultSummary.totalRequests,
        'Execution completed',
      );
      await auditLogger
        .record({
          actor: request.approvedBy ?? 'unknown-operator',
          action: 'load_execution_completed',
          resource: `run:${runId}`,
          outcome: 'allowed',
          details: {
            applicationId: request.applicationId,
            engine: request.adapter.engine,
            engineVersion: execRes.engineVersion ?? null,
            executionMode: request.adapter.mode,
            totalRequests: execRes.resultSummary.totalRequests,
            errorRatePct: execRes.resultSummary.errorRatePct,
            plannedTimeoutMs: resolvedTimeout.plannedTimeoutMs,
            effectiveTimeoutMs: resolvedTimeout.effectiveTimeoutMs,
            actualDurationMs: record.durationMs ?? 0,
            timeoutSource: resolvedTimeout.source,
          },
        })
        .catch(() => undefined);
      return record;
    } catch (err) {
      const completedAt = new Date().toISOString();
      const errCode = err instanceof ApeError ? err.code : 'EXECUTION_FAILED';
      const status =
        errCode === 'EXECUTION_CANCELLED'
          ? 'cancelled'
          : errCode === 'EXECUTION_TIMEOUT'
            ? 'timed_out'
            : 'failed';
      const ephemeralSecretValues = Object.values(request.ephemeralEnv ?? {}).filter(
        (v) => v.length >= 4,
      );
      const rawErrMsg = err instanceof Error ? err.message : String(err);
      const safeErrMsg = redactSensitiveText(rawErrMsg, ephemeralSecretValues).value;
      record = ExecutionRunRecordSchema.parse({
        ...record,
        status,
        completedAt,
        durationMs: Math.max(1, Date.now() - startedMs),
        error: safeErrMsg,
        updatedAt: completedAt,
      });
      await this.saveRunRecord(record);
      await writeCheckpoint(status, 0, 0, record.error ?? status);
      await new TamperEvidentAuditLogger(this.workspaceRoot)
        .record({
          actor: request.approvedBy ?? 'unknown-operator',
          action: `load_execution_${status}`,
          resource: `run:${runId}`,
          outcome: 'error',
          details: {
            applicationId: request.applicationId,
            engine: request.adapter.engine,
            executionMode: request.adapter.mode,
            plannedTimeoutMs: resolvedTimeout.plannedTimeoutMs,
            effectiveTimeoutMs: resolvedTimeout.effectiveTimeoutMs,
            actualDurationMs: record.durationMs ?? 0,
            timeoutSource: resolvedTimeout.source,
            error: safeErrMsg,
          },
        })
        .catch(() => undefined);
      return record;
    } finally {
      if (onParentAbort && request.abortSignal) {
        request.abortSignal.removeEventListener('abort', onParentAbort);
      }
      this.abortControllers.delete(runId);
      this.releaseSlot();
    }
  }

  public async cancelRun(runId: string): Promise<ExecutionRunRecord> {
    const controller = this.abortControllers.get(runId);
    if (controller) {
      controller.abort();
    }
    const existing = await this.getRun(runId);
    if (!existing) {
      throw new EntityNotFoundError('ExecutionRun', runId);
    }
    if (existing.status === 'queued' || existing.status === 'running') {
      const updated = ExecutionRunRecordSchema.parse({
        ...existing,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
        error: 'Cancelled via ExecutionOrchestrator.cancelRun',
        updatedAt: new Date().toISOString(),
      });
      await this.saveRunRecord(updated);
      await new TamperEvidentAuditLogger(this.workspaceRoot)
        .record({
          actor: 'execution-orchestrator',
          action: 'load_execution_cancelled',
          resource: `run:${runId}`,
          outcome: 'allowed',
          details: { applicationId: updated.applicationId },
        })
        .catch(() => undefined);
      return updated;
    }
    return existing;
  }

  public async getRun(runId: string): Promise<ExecutionRunRecord | null> {
    const raw = await safeReadText(this.getRunRecordPath(runId));
    if (raw === null) {
      return null;
    }
    return ExecutionRunRecordSchema.parse(JSON.parse(raw));
  }

  public async listRuns(applicationId?: string): Promise<ExecutionRunRecord[]> {
    let files: string[];
    try {
      files = await readdir(this.getExecutionsStateDir());
    } catch {
      return [];
    }
    const runs: ExecutionRunRecord[] = [];
    for (const file of files.sort()) {
      if (!file.endsWith('.json') || file.endsWith('.checkpoint.json')) {
        continue;
      }
      const raw = await safeReadText(join(this.getExecutionsStateDir(), file));
      if (!raw) {
        continue;
      }
      try {
        const parsed = ExecutionRunRecordSchema.safeParse(JSON.parse(raw));
        if (parsed.success && (!applicationId || parsed.data.applicationId === applicationId)) {
          runs.push(parsed.data);
        }
      } catch {
        // Ignore legacy P0 execution-summary files in .ape/state/executions/
      }
    }
    return runs.sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId),
    );
  }

  public async verifyRunArtifactIntegrity(runId: string): Promise<{
    valid: boolean;
    checked: number;
    mismatches: string[];
  }> {
    const run = await this.getRun(runId);
    if (!run) {
      throw new EntityNotFoundError('ExecutionRun', runId);
    }
    const mismatches: string[] = [];
    for (const entry of run.artifactManifest) {
      const resolvedPath = this.resolveArtifactPath(entry.filePath);
      try {
        const content = await readFile(resolvedPath);
        const actualSha = createHash('sha256').update(content).digest('hex');
        if (actualSha !== entry.sha256) {
          mismatches.push(
            `${entry.name}: SHA-256 mismatch (expected ${entry.sha256}, got ${actualSha})`,
          );
        }
      } catch {
        mismatches.push(`${entry.name}: file missing at ${entry.filePath}`);
      }
    }
    return {
      valid: mismatches.length === 0,
      checked: run.artifactManifest.length,
      mismatches,
    };
  }

  public async recoverInterruptedRuns(): Promise<ExecutionRunRecord[]> {
    const runs = await this.listRuns();
    const recovered: ExecutionRunRecord[] = [];
    for (const run of runs) {
      if (
        (run.status === 'running' || run.status === 'queued') &&
        !this.abortControllers.has(run.runId)
      ) {
        const updated = ExecutionRunRecordSchema.parse({
          ...run,
          status: 'interrupted',
          error:
            run.status === 'queued'
              ? 'Queued run orphaned by unexpected process termination; recovered safely.'
              : 'Run interrupted by unexpected process termination; recovered safely from checkpoint.',
          updatedAt: new Date().toISOString(),
        });
        await this.saveRunRecord(updated);
        recovered.push(updated);
      }
    }
    return recovered;
  }

  private async saveRunRecord(record: ExecutionRunRecord): Promise<void> {
    const path = this.getRunRecordPath(record.runId);
    await withFileLock(path, async () => {
      await atomicWriteJson(path, record);
    });
  }

  private toPortableArtifactPath(absFilePath: string): string {
    const resolved = resolve(absFilePath);
    if (resolved.startsWith(`${this.workspaceRoot}${sep}`)) {
      return relative(this.workspaceRoot, resolved).replace(/\\/g, '/');
    }
    return resolved;
  }

  private resolveArtifactPath(storedFilePath: string): string {
    if (!isAbsolute(storedFilePath)) {
      return ensureSafeSubpath(this.workspaceRoot, storedFilePath);
    }
    if (existsSync(storedFilePath)) {
      return storedFilePath;
    }
    // Backward-compatible portable fallback for legacy absolute paths restored to a new workspace
    const normalized = storedFilePath.replace(/\\/g, '/');
    for (const marker of ['/artifacts/', '/.ape/']) {
      const idx = normalized.lastIndexOf(marker);
      if (idx !== -1) {
        const rel = normalized.slice(idx + 1);
        const candidate = ensureSafeSubpath(this.workspaceRoot, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return storedFilePath;
  }

  private async buildArtifactManifest(
    files: readonly { name: string; filePath: string }[],
  ): Promise<ArtifactIntegrityEntry[]> {
    const entries: ArtifactIntegrityEntry[] = [];
    for (const f of files) {
      const buf = await readFile(f.filePath);
      const st = await stat(f.filePath);
      entries.push({
        name: f.name,
        filePath: this.toPortableArtifactPath(f.filePath),
        sha256: createHash('sha256').update(buf).digest('hex'),
        bytes: st.size,
      });
    }
    return entries;
  }

  private acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrentExecutions) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolveSlot) => {
      this.waitQueue.push(() => {
        this.activeCount += 1;
        resolveSlot();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }
}
