import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  redactHeaders,
  redactSensitiveText,
  redactUnknownValue,
  redactUrl,
  validateTargetUrlSafety,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApeError,
  CaptureDiagnosticsSchema,
  CaptureManifestSchema,
  CapturePolicySchema,
  CURRENT_SCHEMA_VERSION,
  atomicWriteJson,
  HttpMethodSchema,
  P13_RECORDING_SCHEMA_VERSION,
  RecordedBrowserActionSchema,
  RecordedHttpRequestSchema,
  RecordedHttpResponseSchema,
  RecordingMetadataSchema,
  type BodyCaptureMetadata,
  type CaptureDiagnostics,
  type CaptureManifest,
  type CapturePolicy,
  type HttpMethod,
  type NavigationApiDependency,
  type RecordedApiCategory,
  type RecordedBrowserAction,
  type RecordedHttpRequest,
  type RecordedHttpResponse,
  type RecordedSetCookie,
  type RecordingEngine,
  type RecordingMetadata,
  type RedirectHop,
  type UnsupportedCaptureCase,
} from '@ape/shared';
import type { ApplicationRegistry } from './application-registry.js';
import { normalizeEndpointPath } from './openapi-discovery.js';

const execFileAsync = promisify(execFile);

export interface WorkflowActionInstruction {
  actionType: 'navigate' | 'fill' | 'click' | 'submit' | 'select' | 'wait' | 'api_trigger';
  label: string;
  url?: string;
  selector?: string;
  value?: string;
  secretValue?: boolean;
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  waitMs?: number;
}

export interface IntelligentRecordingRequest {
  rootDir: string;
  applicationId: string;
  recordingId?: string;
  environment?: string;
  workflowName: string;
  startUrl: string;
  allowedDomains?: string[];
  preferredEngine?: RecordingEngine;
  capturePolicy?: Partial<CapturePolicy>;
  actions?: WorkflowActionInstruction[];
  approvedBy?: string;
  knownSecrets?: string[];
  applicationRegistry?: ApplicationRegistry;
  egoBinaryCommand?: string;
}

export interface RecordingBundle {
  recording: RecordingMetadata;
  browserActions: RecordedBrowserAction[];
  networkRequests: RecordedHttpRequest[];
  networkResponses: RecordedHttpResponse[];
  diagnostics: CaptureDiagnostics;
  manifest: CaptureManifest;
  artifactDir: string;
}

const SENSITIVE_FIELD_REGEX =
  /(password|passwd|pwd|secret|token|access_?token|refresh_?token|id_?token|api_?key|apikey|authorization|auth_?token|csrf|xsrf|session|cookie|credential|private_?key|client_?secret|bearer|jwt)/i;

const BINARY_CONTENT_TYPE_REGEX =
  /^(image|audio|video|font)\/|application\/(octet-stream|pdf|zip|gzip|wasm|vnd\.|x-protobuf)/i;

const STATIC_PATH_REGEX = /\.(css|js|mjs|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)(\?|$)/i;

function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function classifyRecordedApiCategory(
  method: HttpMethod,
  pathname: string,
  contentType?: string,
): RecordedApiCategory {
  const lowerPath = pathname.toLowerCase();
  if (STATIC_PATH_REGEX.test(lowerPath)) {
    return 'static';
  }
  if (
    /\/(auth|login|logout|signin|signout|oauth|token|session|csrf|refresh)(\/|$)/i.test(lowerPath)
  ) {
    return 'auth';
  }
  if (method === 'GET' && contentType && contentType.toLowerCase().includes('text/html')) {
    return 'navigation';
  }
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    return 'mutation';
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return lowerPath.includes('/api/') || (contentType?.toLowerCase().includes('json') ?? false)
      ? 'query'
      : 'navigation';
  }
  return 'unknown';
}

function scrubJsonSecrets(value: unknown, redactedFields: string[], prefix = '$'): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => scrubJsonSecrets(item, redactedFields, `${prefix}[${idx}]`));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const pathKey = `${prefix}.${key}`;
      if (
        SENSITIVE_FIELD_REGEX.test(key) &&
        val !== null &&
        val !== undefined &&
        typeof val !== 'object'
      ) {
        redactedFields.push(pathKey);
        out[key] = '[REDACTED]';
      } else {
        out[key] = scrubJsonSecrets(val, redactedFields, pathKey);
      }
    }
    return out;
  }
  return value;
}

function sanitizeBody(
  rawBody: string | undefined,
  contentType: string | undefined,
  maxBytes: number,
  knownSecrets: string[],
  redactSecrets: boolean,
): {
  body?: string;
  metadata: BodyCaptureMetadata;
  redactedFields: string[];
  redactedCount: number;
} {
  if (rawBody === undefined || rawBody === '') {
    return {
      metadata: {
        captured: false,
        truncated: false,
        originalBytes: 0,
        capturedBytes: 0,
        maxBytes,
        ...(contentType ? { contentType } : {}),
        isBinary: false,
      },
      redactedFields: [],
      redactedCount: 0,
    };
  }

  if (contentType && BINARY_CONTENT_TYPE_REGEX.test(contentType)) {
    const originalBytes = Buffer.byteLength(rawBody, 'utf8');
    return {
      metadata: {
        captured: false,
        truncated: false,
        originalBytes,
        capturedBytes: 0,
        maxBytes,
        contentType,
        isBinary: true,
        omittedReason: `Binary content-type (${contentType}) omitted by capture policy`,
      },
      redactedFields: [],
      redactedCount: 0,
    };
  }

  const redactedFields: string[] = [];
  let working = rawBody;
  let redactedCount = 0;

  if (redactSecrets) {
    const trimmed = working.trim();
    if (
      (contentType?.toLowerCase().includes('json') ||
        trimmed.startsWith('{') ||
        trimmed.startsWith('[')) &&
      trimmed.length > 0
    ) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const scrubbed = scrubJsonSecrets(parsed, redactedFields);
        working = JSON.stringify(scrubbed);
        redactedCount += redactedFields.length;
      } catch {
        // Fall through to text redaction
      }
    } else if (contentType?.toLowerCase().includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(working);
      const next = new URLSearchParams();
      for (const [k, v] of params.entries()) {
        if (SENSITIVE_FIELD_REGEX.test(k)) {
          next.append(k, '[REDACTED]');
          redactedFields.push(`form.${k}`);
          redactedCount += 1;
        } else {
          next.append(k, v);
        }
      }
      working = next.toString();
    } else if (contentType?.toLowerCase().includes('multipart/form-data')) {
      working = '[MULTIPART_METADATA_ONLY]';
      redactedFields.push('multipart.body');
    }

    const textRedacted = redactSensitiveText(working, knownSecrets);
    working = textRedacted.value;
    redactedCount += textRedacted.redactedCount;
    for (const f of textRedacted.redactedFields) {
      if (!redactedFields.includes(f)) {
        redactedFields.push(f);
      }
    }
  }

  const originalBytes = Buffer.byteLength(working, 'utf8');
  let truncated = false;
  if (originalBytes > maxBytes) {
    truncated = true;
    working = Buffer.from(working, 'utf8').subarray(0, maxBytes).toString('utf8');
  }
  const capturedBytes = Buffer.byteLength(working, 'utf8');

  return {
    body: working,
    metadata: {
      captured: true,
      truncated,
      originalBytes,
      capturedBytes,
      maxBytes,
      ...(contentType ? { contentType } : {}),
      isBinary: false,
    },
    redactedFields,
    redactedCount,
  };
}

function parseCookieHeaderSanitized(cookieHeader: string | undefined): {
  cookies: Record<string, string>;
  redactedCount: number;
} {
  const cookies: Record<string, string> = {};
  let redactedCount = 0;
  if (!cookieHeader) {
    return { cookies, redactedCount };
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    cookies[name] = '[REDACTED]';
    redactedCount += 1;
  }
  return { cookies, redactedCount };
}

function parseSetCookieHeadersSanitized(rawSetCookies: string[]): {
  setCookies: RecordedSetCookie[];
  redactedCount: number;
} {
  const setCookies: RecordedSetCookie[] = [];
  let redactedCount = 0;
  for (const raw of rawSetCookies) {
    const segments = raw.split(';').map((s) => s.trim());
    const first = segments[0];
    if (!first) continue;
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    if (!name) continue;
    let httpOnly = false;
    let secure = false;
    let sameSite: string | undefined;
    let cookiePath: string | undefined;
    for (const attr of segments.slice(1)) {
      const lower = attr.toLowerCase();
      if (lower === 'httponly') httpOnly = true;
      else if (lower === 'secure') secure = true;
      else if (lower.startsWith('samesite=')) sameSite = attr.slice('samesite='.length);
      else if (lower.startsWith('path=')) cookiePath = attr.slice('path='.length);
    }
    setCookies.push({
      name,
      valueRedacted: '[REDACTED]',
      httpOnly,
      secure,
      ...(sameSite ? { sameSite } : {}),
      ...(cookiePath ? { path: cookiePath } : {}),
    });
    redactedCount += 1;
  }
  return { setCookies, redactedCount };
}

function sanitizeHeaders(
  headers: Record<string, string>,
  knownSecrets: string[],
): {
  headers: Record<string, string>;
  redactedFields: string[];
  redactedCount: number;
} {
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  const base = redactHeaders(lowerHeaders);
  const finalHeaders: Record<string, string> = {};
  const redactedFields = [...base.redactedFields];
  let redactedCount = base.redactedCount;

  for (const [k, v] of Object.entries(base.value)) {
    if (k === 'authorization' || k === 'proxy-authorization') {
      const rawAuth = lowerHeaders[k] ?? v;
      const scheme = rawAuth.toLowerCase().startsWith('bearer ')
        ? 'Bearer [REDACTED]'
        : '[REDACTED]';
      finalHeaders[k] = scheme;
      if (!redactedFields.includes(`header.${k}`)) {
        redactedFields.push(`header.${k}`);
        redactedCount += 1;
      }
      continue;
    }
    if (k === 'cookie' || k === 'set-cookie' || SENSITIVE_FIELD_REGEX.test(k)) {
      finalHeaders[k] = '[REDACTED]';
      if (!redactedFields.includes(`header.${k}`)) {
        redactedFields.push(`header.${k}`);
        redactedCount += 1;
      }
      continue;
    }
    const textRed = redactSensitiveText(v, knownSecrets);
    finalHeaders[k] = textRed.value;
    redactedCount += textRed.redactedCount;
    for (const f of textRed.redactedFields) {
      if (!redactedFields.includes(f)) redactedFields.push(f);
    }
  }
  return { headers: finalHeaders, redactedFields, redactedCount };
}

function extractQueryParamsSanitized(rawUrl: string): {
  params: Record<string, string>;
  redactedFields: string[];
  redactedCount: number;
} {
  const params: Record<string, string> = {};
  const redactedFields: string[] = [];
  let redactedCount = 0;
  try {
    const u = new URL(rawUrl);
    for (const [k, v] of u.searchParams.entries()) {
      if (SENSITIVE_FIELD_REGEX.test(k)) {
        params[k] = '[REDACTED]';
        redactedFields.push(`query.${k}`);
        redactedCount += 1;
      } else {
        params[k] = v;
      }
    }
  } catch {
    // ignore invalid URL
  }
  return { params, redactedFields, redactedCount };
}

interface RawCapturedExchange {
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  status: number;
  statusText?: string;
  responseHeaders: Record<string, string>;
  setCookieHeaders: string[];
  responseBody?: string;
  durationMs: number;
  timestamp: string;
  initiatorActionId?: string;
  initiatorPageUrl?: string;
  redirects: RedirectHop[];
}

interface RawEngineOutput {
  engine: RecordingEngine;
  browserVersion?: string;
  actions: RecordedBrowserAction[];
  exchanges: RawCapturedExchange[];
  unsupportedCases: UnsupportedCaptureCase[];
  warnings: string[];
}

async function runEgoLiteRecorder(params: {
  startUrl: string;
  allowedDomains: string[];
  actions: WorkflowActionInstruction[];
  policy: CapturePolicy;
  binaryCommand: string;
  timeoutMs: number;
}): Promise<RawEngineOutput> {
  let browserVersion = 'ego-browser';
  try {
    const ver = await execFileAsync(params.binaryCommand, ['--version'], { timeout: 10_000 });
    const text = (ver.stdout || ver.stderr || '').trim();
    if (text) browserVersion = text;
  } catch (err) {
    throw new ApeError({
      code: 'INTEGRATION_UNAVAILABLE',
      message: `ego(lite) browser binary "${params.binaryCommand}" is unavailable for live recording.`,
      details: { binaryCommand: params.binaryCommand },
      cause: err,
    });
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ape-p13-ego-rec-'));
  const scriptPath = path.join(tempDir, 'record.mjs');
  const outputPath = path.join(tempDir, 'output.json');

  const cfg = {
    startUrl: params.startUrl,
    allowedDomains: params.allowedDomains,
    actions: params.actions,
    maxActions: params.policy.maxActions,
    maxRedirects: params.policy.maxRedirects,
    allowStateChanges: params.policy.allowStateChanges,
    captureStaticAssets: params.policy.captureStaticAssets,
    spaceName: `ape-p13-rec-${Date.now()}`,
    outputPath,
  };

  const runnerScript = `
const { writeFile } = await import('node:fs/promises');
const cfg = ${JSON.stringify(cfg)};

function isDomainAllowed(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\\.+$/, '');
    const metadataHosts = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200', 'metadata.google.internal', 'metadata.goog', 'metadata', 'fd00:ec2::254', 'instance-data']);
    if (metadataHosts.has(host) || host.endsWith('.google.internal') || host.startsWith('169.254.') || host.startsWith('fe80:')) return false;
    return cfg.allowedDomains.some((pat) => {
      const p = String(pat).trim().toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\\.+$/, '');
      if (!p) return false;
      if (p.startsWith('*.')) {
        const suffix = p.slice(2);
        return suffix.length > 0 && host.endsWith('.' + suffix) && host !== suffix;
      }
      return host === p;
    });
  } catch {
    return false;
  }
}

const task = await createTaskSpace(cfg.spaceName);
const actions = [];
const exchanges = [];
const unsupportedCases = [];
const warnings = [];
const knownCookieNames = new Set();
let cookieReadRestrictedLogged = false;
let actionSeq = 0;

async function drainNetworkEvents(page, actionId, currentPageUrl) {
  let cdpEvents = [];
  try {
    const ev = await page.events();
    if (Array.isArray(ev)) cdpEvents = ev;
  } catch {
    cdpEvents = [];
  }
  const cookiesBeforeAction = Array.from(knownCookieNames);
  const reqById = new Map();
  const reqExtraHeadersById = new Map();
  const resExtraSetCookiesById = new Map();
  const resExtraHeadersById = new Map();
  const redirectsById = new Map();
  const capturedIds = [];

  for (const ev of cdpEvents) {
    const method = ev?.method || ev?.type || '';
    const p = ev?.params || ev?.data || {};
    if (method === 'Network.requestWillBeSentExtraInfo' && p?.requestId && p?.headers && typeof p.headers === 'object') {
      const rid = String(p.requestId);
      const existing = reqExtraHeadersById.get(rid) || {};
      for (const [k, v] of Object.entries(p.headers)) {
        existing[String(k).toLowerCase()] = String(v);
      }
      reqExtraHeadersById.set(rid, existing);
    } else if (method === 'Network.responseReceivedExtraInfo' && p?.requestId && p?.headers && typeof p.headers === 'object') {
      const rid = String(p.requestId);
      const existing = resExtraHeadersById.get(rid) || {};
      const sc = resExtraSetCookiesById.get(rid) || [];
      for (const [k, v] of Object.entries(p.headers)) {
        const lk = String(k).toLowerCase();
        const sv = String(v);
        existing[lk] = sv;
        if (lk === 'set-cookie') {
          for (const line of sv.split(/\\r?\\n/)) {
            if (line.trim() && !sc.includes(line.trim())) sc.push(line.trim());
          }
        }
      }
      resExtraHeadersById.set(rid, existing);
      resExtraSetCookiesById.set(rid, sc);
    }
  }

  for (const ev of cdpEvents) {
    const method = ev?.method || ev?.type || '';
    const p = ev?.params || ev?.data || {};
    if (method === 'Network.webSocketCreated') {
      unsupportedCases.push({
        category: 'websocket',
        url: String(p?.url || ''),
        detail: 'WebSocket connection detected during recording; full WebSocket frame replay is unsupported.',
        impact: 'medium',
      });
      continue;
    }
    if (method === 'Network.requestWillBeSent' && p?.requestId && p?.request?.url) {
      const rid = String(p.requestId);
      if (p.redirectResponse && p.redirectResponse.url) {
        const list = redirectsById.get(rid) || [];
        list.push({
          sequence: list.length + 1,
          fromUrl: String(p.redirectResponse.url),
          toUrl: String(p.request.url),
          status: Number(p.redirectResponse.status || 302),
          timestamp: new Date().toISOString(),
        });
        redirectsById.set(rid, list);
      }
      const reqHeaders = p.request.headers && typeof p.request.headers === 'object'
        ? Object.fromEntries(Object.entries(p.request.headers).map(([k, v]) => [String(k).toLowerCase(), String(v)]))
        : {};
      const extraReqHeaders = reqExtraHeadersById.get(rid) || {};
      reqById.set(rid, {
        url: String(p.request.url),
        method: String(p.request.method || 'GET').toUpperCase(),
        headers: { ...extraReqHeaders, ...reqHeaders },
        postData: typeof p.request.postData === 'string' ? p.request.postData : undefined,
        timestamp: typeof p.timestamp === 'number' ? p.timestamp : 0,
      });
    } else if (method === 'Network.responseReceived' && p?.requestId && p?.response?.url) {
      const rid = String(p.requestId);
      const reqInfo = reqById.get(rid);
      const resUrl = String(p.response.url);
      if (!resUrl.startsWith('http://') && !resUrl.startsWith('https://')) continue;
      if (!isDomainAllowed(resUrl)) {
        unsupportedCases.push({
          category: 'cross_origin',
          url: resUrl,
          detail: 'Cross-origin network request outside allowedDomains excluded from capture.',
          impact: 'low',
        });
        continue;
      }
      const resHeaders = { ...(resExtraHeadersById.get(rid) || {}) };
      const setCookieHeaders = [...(resExtraSetCookiesById.get(rid) || [])];
      if (p.response.headers && typeof p.response.headers === 'object') {
        for (const [k, v] of Object.entries(p.response.headers)) {
          const lk = String(k).toLowerCase();
          const sv = String(v);
          resHeaders[lk] = sv;
          if (lk === 'set-cookie') {
            for (const line of sv.split(/\\r?\\n/)) {
              if (line.trim() && !setCookieHeaders.includes(line.trim())) setCookieHeaders.push(line.trim());
            }
          }
        }
      }
      const ct = String(resHeaders['content-type'] || '');
      if (ct.toLowerCase().includes('text/event-stream')) {
        unsupportedCases.push({
          category: 'sse',
          url: resUrl,
          detail: 'Server-Sent Events (SSE) stream detected; streaming body replay is unsupported.',
          impact: 'medium',
        });
      }

      let responseBody = undefined;
      try {
        const bodyRes = await page.cdp('Network.getResponseBody', { requestId: rid });
        if (bodyRes && typeof bodyRes.body === 'string') {
          responseBody = bodyRes.base64Encoded ? undefined : bodyRes.body;
        }
      } catch {
        // Response body unavailable (e.g. redirect or empty 204)
      }

      const startTs = reqInfo?.timestamp || 0;
      const endTs = typeof p.timestamp === 'number' ? p.timestamp : startTs;
      const durationMs = startTs > 0 && endTs >= startTs ? Math.round((endTs - startTs) * 1000) : 0;

      const mergedReqHeaders = { ...(reqInfo?.headers || {}) };
      if (cookiesBeforeAction.length > 0 && !mergedReqHeaders.cookie) {
        mergedReqHeaders.cookie = cookiesBeforeAction.map((n) => n + '=[REDACTED]').join('; ');
      }

      const idx = exchanges.length;
      exchanges.push({
        method: reqInfo?.method || 'GET',
        url: resUrl,
        requestHeaders: mergedReqHeaders,
        requestBody: reqInfo?.postData,
        status: Number(p.response.status || 200),
        statusText: typeof p.response.statusText === 'string' ? p.response.statusText : undefined,
        responseHeaders: resHeaders,
        setCookieHeaders,
        responseBody,
        durationMs,
        timestamp: new Date().toISOString(),
        initiatorActionId: actionId,
        initiatorPageUrl: currentPageUrl,
        redirects: redirectsById.get(rid) || [],
      });
      capturedIds.push(idx);
    }
  }

  // Sync browser cookie jar via CDP Network.getCookies (never emit raw cookie values)
  try {
    const jarRes = await page.cdp('Network.getCookies', currentPageUrl ? { urls: [currentPageUrl] } : {});
    const jarCookies = Array.isArray(jarRes?.cookies) ? jarRes.cookies : [];
    const newlyAdded = [];
    for (const ck of jarCookies) {
      if (ck && typeof ck.name === 'string' && ck.name.length > 0 && !knownCookieNames.has(ck.name)) {
        knownCookieNames.add(ck.name);
        newlyAdded.push(ck);
      }
    }
    if (newlyAdded.length > 0 && capturedIds.length > 0) {
      const targetEx = exchanges[capturedIds[capturedIds.length - 1]];
      if (targetEx) {
        for (const ck of newlyAdded) {
          const already = targetEx.setCookieHeaders.some((s) => s.toLowerCase().startsWith(ck.name.toLowerCase() + '='));
          if (!already) {
            const parts = [ck.name + '=[REDACTED]', 'Path=' + (ck.path || '/')];
            if (ck.httpOnly) parts.push('HttpOnly');
            if (ck.secure) parts.push('Secure');
            if (ck.sameSite) parts.push('SameSite=' + ck.sameSite);
            targetEx.setCookieHeaders.push(parts.join('; '));
          }
        }
      }
    }
  } catch (ckErr) {
    const msg = ckErr && ckErr.message ? String(ckErr.message) : '';
    if (!cookieReadRestrictedLogged && msg.toLowerCase().includes('cookie')) {
      cookieReadRestrictedLogged = true;
      warnings.push(
        'ego(lite) privacy guard restricted CDP Network.getCookies (HttpOnly cookies remain managed by JMeter CookieManager during replay/load; enable ego://flags/#allow-ego-node-cdp-cookie-reads if raw cookie inspection is required).',
      );
    }
  }

  return capturedIds;
}

try {
  const page = task.page('p1');
  try {
    await page.cdp('Network.enable');
  } catch {
    warnings.push('CDP Network.enable returned a warning; network capture may be partial.');
  }

  const instructions = cfg.actions.length > 0
    ? cfg.actions
    : [{ actionType: 'navigate', label: 'Open Start Page', url: cfg.startUrl }];

  let currentPageUrl = cfg.startUrl;
  for (const instr of instructions.slice(0, cfg.maxActions)) {
    actionSeq += 1;
    const actionId = 'act-' + String(actionSeq).padStart(3, '0');
    const startedMs = Date.now();
    try { await page.events(); } catch {}

    let blocked = false;
    let notes = undefined;
    let resultingUrl = currentPageUrl;

    if (instr.actionType === 'navigate') {
      const target = instr.url || cfg.startUrl;
      if (!isDomainAllowed(target)) {
        blocked = true;
        notes = 'Blocked by allowedDomains policy';
      } else {
        await page.goto(target);
        await new Promise((r) => setTimeout(r, instr.waitMs || 150));
        resultingUrl = (await page.url()) || target;
        currentPageUrl = resultingUrl;
      }
    } else if (instr.actionType === 'fill' && instr.selector) {
      await page.evaluate((payload) => {
        const el = document.querySelector(payload.sel);
        if (!el) throw new Error('Selector not found: ' + payload.sel);
        el.focus();
        el.value = payload.val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, { sel: instr.selector, val: instr.value || '' });
      await new Promise((r) => setTimeout(r, instr.waitMs || 50));
    } else if (instr.actionType === 'select' && instr.selector) {
      await page.evaluate((payload) => {
        const el = document.querySelector(payload.sel);
        if (!el) throw new Error('Selector not found: ' + payload.sel);
        el.value = payload.val;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, { sel: instr.selector, val: instr.value || '' });
      await new Promise((r) => setTimeout(r, instr.waitMs || 50));
    } else if ((instr.actionType === 'click' || instr.actionType === 'submit') && instr.selector) {
      await page.evaluate((payload) => {
        const el = document.querySelector(payload.sel);
        if (!el) throw new Error('Selector not found: ' + payload.sel);
        if (payload.isSubmit && typeof el.requestSubmit === 'function') {
          el.requestSubmit();
        } else {
          el.click();
        }
      }, { sel: instr.selector, isSubmit: instr.actionType === 'submit' });
      await new Promise((r) => setTimeout(r, instr.waitMs || 250));
      resultingUrl = (await page.url()) || currentPageUrl;
      currentPageUrl = resultingUrl;
    } else if (instr.actionType === 'wait') {
      await new Promise((r) => setTimeout(r, instr.waitMs || 200));
      resultingUrl = (await page.url()) || currentPageUrl;
    } else if (instr.actionType === 'api_trigger' && instr.url) {
      const target = new URL(instr.url, currentPageUrl).toString();
      if (!isDomainAllowed(target)) {
        blocked = true;
        notes = 'Blocked by allowedDomains policy';
      } else {
        await page.evaluate(async (payload) => {
          await fetch(payload.u, {
            method: payload.m || 'GET',
            headers: payload.h || {},
            body: payload.b || undefined,
            credentials: 'include',
          });
        }, { u: target, m: instr.method || 'GET', h: instr.headers || {}, b: instr.body || '' });
        await new Promise((r) => setTimeout(r, instr.waitMs || 150));
      }
    }

    await drainNetworkEvents(page, actionId, currentPageUrl);
    actions.push({
      id: actionId,
      sequence: actionSeq,
      timestamp: new Date().toISOString(),
      actionType: blocked ? 'blocked_action' : instr.actionType,
      pageUrl: currentPageUrl,
      ...(instr.selector ? { selector: instr.selector } : {}),
      label: instr.label,
      ...(instr.value !== undefined
        ? { valuePreview: instr.secretValue ? '[REDACTED]' : String(instr.value).slice(0, 80) }
        : {}),
      resultingUrl,
      triggeredRequestIds: [],
      durationMs: Math.max(1, Date.now() - startedMs),
      blockedByPolicy: blocked,
      ...(notes ? { notes } : {}),
    });
  }
} finally {
  try {
    await task.finish({ keep: [] });
  } catch {
    // ignore cleanup error
  }
}

await writeFile(cfg.outputPath, JSON.stringify({ actions, exchanges, unsupportedCases, warnings }), 'utf8');
`;

  try {
    await writeFile(scriptPath, runnerScript, 'utf8');
    const importExpr = `await import(${JSON.stringify(pathToFileURL(scriptPath).href)})`;
    await execFileAsync(params.binaryCommand, ['nodejs', '-e', importExpr], {
      timeout: Math.max(params.timeoutMs, 45_000),
      maxBuffer: 20 * 1024 * 1024,
    });
    const rawText = await readFile(outputPath, 'utf8');
    const parsed = JSON.parse(rawText) as {
      actions: RecordedBrowserAction[];
      exchanges: RawCapturedExchange[];
      unsupportedCases: UnsupportedCaptureCase[];
      warnings: string[];
    };
    return {
      engine: 'ego-lite',
      browserVersion,
      actions: parsed.actions ?? [],
      exchanges: parsed.exchanges ?? [],
      unsupportedCases: parsed.unsupportedCases ?? [],
      warnings: parsed.warnings ?? [],
    };
  } catch (err) {
    if (err instanceof ApeError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new ApeError({
      code: 'BROWSER_RECORDING_FAILED',
      message: `ego(lite) browser recording failed: ${message}`,
      details: { engine: 'ego-lite', binaryCommand: params.binaryCommand },
      cause: err,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runPlaywrightRecorder(params: {
  startUrl: string;
  allowedDomains: string[];
  actions: WorkflowActionInstruction[];
  policy: CapturePolicy;
}): Promise<RawEngineOutput> {
  // Dynamically attempt to load Playwright; fail closed with clear diagnostics if not installed.
  let playwrightMod: unknown;
  try {
    const modName = 'playwright';
    playwrightMod = await import(modName);
  } catch (err) {
    throw new ApeError({
      code: 'INTEGRATION_UNAVAILABLE',
      message:
        'Playwright npm package ("playwright") is not installed in this workspace. Install playwright or use ego(lite) as the primary browser recorder.',
      details: { engine: 'playwright' },
      cause: err,
    });
  }

  const pw = playwrightMod as {
    chromium?: {
      launch: (opts: { headless: boolean }) => Promise<{
        version: () => string;
        newContext: () => Promise<{
          newPage: () => Promise<{
            on: (event: string, listener: (...args: unknown[]) => void) => void;
            goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
            url: () => string;
            fill: (selector: string, value: string) => Promise<void>;
            click: (selector: string) => Promise<void>;
            selectOption: (selector: string, value: string) => Promise<void>;
            waitForTimeout: (ms: number) => Promise<void>;
          }>;
          close: () => Promise<void>;
        }>;
        close: () => Promise<void>;
      }>;
    };
  };

  if (!pw.chromium) {
    throw new ApeError({
      code: 'INTEGRATION_UNAVAILABLE',
      message: 'Playwright chromium launcher is unavailable.',
    });
  }

  const browser = await pw.chromium.launch({ headless: true });
  const browserVersion = `playwright-chromium-${browser.version()}`;
  const context = await browser.newContext();
  const page = await context.newPage();

  const actions: RecordedBrowserAction[] = [];
  const exchanges: RawCapturedExchange[] = [];
  const unsupportedCases: UnsupportedCaptureCase[] = [];
  const warnings: string[] = [];
  let activeActionId = 'act-001';
  let currentPageUrl = params.startUrl;

  page.on('websocket', (ws: unknown) => {
    const wsUrl =
      ws &&
      typeof ws === 'object' &&
      'url' in ws &&
      typeof (ws as { url: () => string }).url === 'function'
        ? (ws as { url: () => string }).url()
        : undefined;
    unsupportedCases.push({
      category: 'websocket',
      ...(wsUrl ? { url: wsUrl } : {}),
      detail: 'WebSocket connection detected in Playwright session; replay unsupported.',
      impact: 'medium',
    });
  });

  page.on('response', async (resObj: unknown) => {
    const res = resObj as {
      url: () => string;
      status: () => number;
      statusText: () => string;
      headers: () => Record<string, string>;
      text: () => Promise<string>;
      request: () => {
        method: () => string;
        headers: () => Record<string, string>;
        postData: () => string | null;
      };
    };
    try {
      const url = res.url();
      const safety = validateTargetUrlSafety(url, params.allowedDomains);
      if (!safety.allowed) {
        unsupportedCases.push({
          category: 'cross_origin',
          url: redactUrl(url).value,
          detail: safety.reason ?? 'Cross-origin request excluded.',
          impact: 'low',
        });
        return;
      }
      const req = res.request();
      const resHeaders = res.headers();
      let body: string | undefined;
      try {
        body = await res.text();
      } catch {
        body = undefined;
      }
      exchanges.push({
        method: req.method(),
        url,
        requestHeaders: req.headers(),
        ...(req.postData() ? { requestBody: req.postData() ?? undefined } : {}),
        status: res.status(),
        statusText: res.statusText(),
        responseHeaders: resHeaders,
        setCookieHeaders: resHeaders['set-cookie'] ? resHeaders['set-cookie'].split(/\r?\n/) : [],
        ...(body !== undefined ? { responseBody: body } : {}),
        durationMs: 0,
        timestamp: new Date().toISOString(),
        initiatorActionId: activeActionId,
        initiatorPageUrl: currentPageUrl,
        redirects: [],
      });
    } catch {
      // ignore closed page response error
    }
  });

  try {
    const instructions =
      params.actions.length > 0
        ? params.actions
        : [{ actionType: 'navigate' as const, label: 'Open Start Page', url: params.startUrl }];

    let seq = 0;
    for (const instr of instructions.slice(0, params.policy.maxActions)) {
      seq += 1;
      activeActionId = `act-${String(seq).padStart(3, '0')}`;
      const startedMs = Date.now();
      if (instr.actionType === 'navigate') {
        await page.goto(instr.url ?? params.startUrl, { waitUntil: 'networkidle' });
        currentPageUrl = page.url();
      } else if (instr.actionType === 'fill' && instr.selector) {
        await page.fill(instr.selector, instr.value ?? '');
      } else if (instr.actionType === 'select' && instr.selector) {
        await page.selectOption(instr.selector, instr.value ?? '');
      } else if (
        (instr.actionType === 'click' || instr.actionType === 'submit') &&
        instr.selector
      ) {
        await page.click(instr.selector);
        await page.waitForTimeout(instr.waitMs ?? 200);
        currentPageUrl = page.url();
      } else if (instr.actionType === 'wait') {
        await page.waitForTimeout(instr.waitMs ?? 200);
      }
      actions.push({
        id: activeActionId,
        sequence: seq,
        timestamp: new Date().toISOString(),
        actionType: instr.actionType,
        pageUrl: currentPageUrl,
        ...(instr.selector ? { selector: instr.selector } : {}),
        label: instr.label,
        ...(instr.value !== undefined
          ? { valuePreview: instr.secretValue ? '[REDACTED]' : instr.value.slice(0, 80) }
          : {}),
        resultingUrl: page.url(),
        triggeredRequestIds: [],
        durationMs: Math.max(1, Date.now() - startedMs),
        blockedByPolicy: false,
      });
    }
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }

  return {
    engine: 'playwright',
    browserVersion,
    actions,
    exchanges,
    unsupportedCases,
    warnings,
  };
}

async function runControlledHttpRecorder(params: {
  startUrl: string;
  allowedDomains: string[];
  actions: WorkflowActionInstruction[];
  policy: CapturePolicy;
  policyEngine: PolicyEngine;
  approvedBy?: string;
}): Promise<RawEngineOutput> {
  const actions: RecordedBrowserAction[] = [];
  const exchanges: RawCapturedExchange[] = [];
  const unsupportedCases: UnsupportedCaptureCase[] = [];
  const warnings: string[] = [];
  const cookieJar = new Map<string, string>();
  let currentPageUrl = params.startUrl;
  let seq = 0;

  const instructions: WorkflowActionInstruction[] =
    params.actions.length > 0
      ? params.actions
      : [{ actionType: 'navigate', label: 'Open Start Page', url: params.startUrl, method: 'GET' }];

  for (const instr of instructions.slice(0, params.policy.maxActions)) {
    seq += 1;
    const actionId = `act-${String(seq).padStart(3, '0')}`;
    const startedMs = Date.now();
    const rawTarget = instr.url ? new URL(instr.url, currentPageUrl).toString() : currentPageUrl;
    const method: HttpMethod = instr.method ?? (instr.actionType === 'submit' ? 'POST' : 'GET');

    const safety = validateTargetUrlSafety(rawTarget, params.allowedDomains);
    if (!safety.allowed) {
      unsupportedCases.push({
        category: 'blocked_by_policy',
        url: redactUrl(rawTarget).value,
        detail: safety.reason ?? 'Blocked by target safety policy',
        impact: 'high',
      });
      actions.push({
        id: actionId,
        sequence: seq,
        timestamp: new Date().toISOString(),
        actionType: 'blocked_action',
        pageUrl: currentPageUrl,
        label: instr.label,
        triggeredRequestIds: [],
        durationMs: Math.max(1, Date.now() - startedMs),
        blockedByPolicy: true,
        notes: safety.reason ?? 'Blocked by policy',
      });
      continue;
    }

    if (
      !params.policy.allowStateChanges &&
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS'
    ) {
      unsupportedCases.push({
        category: 'blocked_by_policy',
        url: redactUrl(rawTarget).value,
        detail: `State-changing ${method} request blocked because capturePolicy.allowStateChanges is false.`,
        impact: 'high',
      });
      actions.push({
        id: actionId,
        sequence: seq,
        timestamp: new Date().toISOString(),
        actionType: 'blocked_action',
        pageUrl: currentPageUrl,
        label: instr.label,
        triggeredRequestIds: [],
        durationMs: Math.max(1, Date.now() - startedMs),
        blockedByPolicy: true,
        notes: `State-changing ${method} blocked in read-only capture mode`,
      });
      continue;
    }

    params.policyEngine.assertNetworkRequestAllowed({
      url: rawTarget,
      method,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      extraAllowedDomains: params.allowedDomains,
    });

    if (instr.actionType === 'wait') {
      await new Promise((r) => setTimeout(r, Math.min(instr.waitMs ?? 50, 2000)));
      actions.push({
        id: actionId,
        sequence: seq,
        timestamp: new Date().toISOString(),
        actionType: 'wait',
        pageUrl: currentPageUrl,
        label: instr.label,
        triggeredRequestIds: [],
        durationMs: Math.max(1, Date.now() - startedMs),
        blockedByPolicy: false,
      });
      continue;
    }

    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(instr.headers ?? {})) {
      reqHeaders[k.toLowerCase()] = v;
    }
    if (instr.contentType && !reqHeaders['content-type']) {
      reqHeaders['content-type'] = instr.contentType;
    }
    if (cookieJar.size > 0 && !reqHeaders['cookie']) {
      reqHeaders['cookie'] = Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    let hopUrl = rawTarget;
    let hopMethod = method;
    let hopBody = instr.body;
    const redirects: RedirectHop[] = [];
    let finalRes: Response | undefined;
    let finalHeaders: Record<string, string> = {};
    let finalSetCookies: string[] = [];

    for (let hop = 0; hop <= params.policy.maxRedirects; hop += 1) {
      const hopSafety = validateTargetUrlSafety(hopUrl, params.allowedDomains);
      if (!hopSafety.allowed) {
        unsupportedCases.push({
          category: 'cross_origin',
          url: redactUrl(hopUrl).value,
          detail: hopSafety.reason ?? 'Redirect target outside allowedDomains',
          impact: 'high',
        });
        break;
      }

      const fetchInit: RequestInit = {
        method: hopMethod,
        headers: reqHeaders,
        redirect: 'manual',
      };
      if (hopBody !== undefined && hopMethod !== 'GET' && hopMethod !== 'HEAD') {
        fetchInit.body = hopBody;
      }

      const res = await fetch(hopUrl, fetchInit);
      finalRes = res;
      finalHeaders = {};
      res.headers.forEach((v, k) => {
        finalHeaders[k.toLowerCase()] = v;
      });
      finalSetCookies =
        typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie ===
        'function'
          ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
          : finalHeaders['set-cookie']
            ? [finalHeaders['set-cookie']]
            : [];

      for (const sc of finalSetCookies) {
        const first = sc.split(';')[0];
        if (!first) continue;
        const eq = first.indexOf('=');
        if (eq > 0) {
          cookieJar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
        }
      }

      if (res.status >= 300 && res.status < 400 && finalHeaders['location']) {
        const nextUrl = new URL(finalHeaders['location'], hopUrl).toString();
        redirects.push({
          sequence: redirects.length + 1,
          fromUrl: hopUrl,
          toUrl: nextUrl,
          status: res.status,
          timestamp: new Date().toISOString(),
        });
        hopUrl = nextUrl;
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          hopMethod = 'GET';
          hopBody = undefined;
        }
        if (cookieJar.size > 0) {
          reqHeaders['cookie'] = Array.from(cookieJar.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
        }
        continue;
      }
      break;
    }

    if (finalRes) {
      const ct = finalHeaders['content-type'] ?? '';
      if (ct.toLowerCase().includes('text/event-stream')) {
        unsupportedCases.push({
          category: 'sse',
          url: redactUrl(hopUrl).value,
          detail: 'Server-Sent Events (SSE) stream detected; streaming body replay unsupported.',
          impact: 'medium',
        });
      }
      let responseBody: string | undefined;
      if (!ct.toLowerCase().includes('text/event-stream')) {
        try {
          responseBody = await finalRes.text();
        } catch {
          responseBody = undefined;
        }
      }

      exchanges.push({
        method,
        url: rawTarget,
        requestHeaders: reqHeaders,
        ...(instr.body !== undefined ? { requestBody: instr.body } : {}),
        status: finalRes.status,
        statusText: finalRes.statusText,
        responseHeaders: finalHeaders,
        setCookieHeaders: finalSetCookies,
        ...(responseBody !== undefined ? { responseBody } : {}),
        durationMs: Math.max(1, Date.now() - startedMs),
        timestamp: new Date().toISOString(),
        initiatorActionId: actionId,
        initiatorPageUrl: currentPageUrl,
        redirects,
      });

      if (instr.actionType === 'navigate' || redirects.length > 0) {
        currentPageUrl = hopUrl;
      }
    }

    actions.push({
      id: actionId,
      sequence: seq,
      timestamp: new Date().toISOString(),
      actionType: instr.actionType,
      pageUrl: currentPageUrl,
      ...(instr.selector ? { selector: instr.selector } : {}),
      label: instr.label,
      ...(instr.value !== undefined
        ? { valuePreview: instr.secretValue ? '[REDACTED]' : instr.value.slice(0, 80) }
        : {}),
      resultingUrl: hopUrl,
      triggeredRequestIds: [],
      durationMs: Math.max(1, Date.now() - startedMs),
      blockedByPolicy: false,
    });
  }

  return {
    engine: 'controlled-http-recorder',
    browserVersion: `node-fetch-${process.version}`,
    actions,
    exchanges,
    unsupportedCases,
    warnings,
  };
}

/**
 * P13.1 Artifact Store managing `artifacts/recordings/<application-id>/<recording-id>/`
 * with SHA-256 manifests and strict non-overwrite protection.
 */
export class RecordingArtifactStore {
  private readonly rootDir: string;

  public constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  public getRecordingDir(applicationId: string, recordingId: string): string {
    return path.join(this.rootDir, 'artifacts', 'recordings', applicationId, recordingId);
  }

  public async save(
    bundle: Omit<RecordingBundle, 'manifest' | 'artifactDir'>,
  ): Promise<RecordingBundle> {
    const dir = this.getRecordingDir(bundle.recording.applicationId, bundle.recording.recordingId);
    try {
      await stat(dir);
      throw new ApeError({
        code: 'RECORDING_ALREADY_EXISTS',
        message: `Recording "${bundle.recording.recordingId}" already exists at ${dir}; refusing to overwrite existing artifact.`,
        details: {
          applicationId: bundle.recording.applicationId,
          recordingId: bundle.recording.recordingId,
        },
      });
    } catch (err) {
      if (err instanceof ApeError) throw err;
    }

    await mkdir(dir, { recursive: true });

    const payloadFiles: Array<{ fileName: string; data: unknown }> = [
      { fileName: 'recording.json', data: bundle.recording },
      { fileName: 'browser-actions.json', data: bundle.browserActions },
      { fileName: 'network-requests.json', data: bundle.networkRequests },
      { fileName: 'network-responses.json', data: bundle.networkResponses },
      { fileName: 'capture-diagnostics.json', data: bundle.diagnostics },
    ];

    const entries: CaptureManifest['files'] = [];
    for (const file of payloadFiles) {
      const fullPath = path.join(dir, file.fileName);
      await atomicWriteJson(fullPath, file.data);
      const raw = await readFile(fullPath);
      entries.push({
        fileName: file.fileName,
        relativePath: path.posix.join(
          'artifacts',
          'recordings',
          bundle.recording.applicationId,
          bundle.recording.recordingId,
          file.fileName,
        ),
        sha256: sha256Buffer(raw),
        bytes: raw.byteLength,
      });
    }

    const manifestSha256 = sha256Buffer(entries.map((e) => `${e.fileName}:${e.sha256}`).join('\n'));

    const manifest = CaptureManifestSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      recordingId: bundle.recording.recordingId,
      applicationId: bundle.recording.applicationId,
      createdAt: new Date().toISOString(),
      files: entries,
      manifestSha256,
    });

    await atomicWriteJson(path.join(dir, 'capture-manifest.json'), manifest);

    return {
      ...bundle,
      manifest,
      artifactDir: dir,
    };
  }

  public async load(applicationId: string, recordingId: string): Promise<RecordingBundle> {
    const dir = this.getRecordingDir(applicationId, recordingId);
    const readJson = async (fileName: string): Promise<unknown> =>
      JSON.parse(await readFile(path.join(dir, fileName), 'utf8')) as unknown;

    const recording = RecordingMetadataSchema.parse(await readJson('recording.json'));
    const browserActions = ((await readJson('browser-actions.json')) as unknown[]).map((a) =>
      RecordedBrowserActionSchema.parse(a),
    );
    const networkRequests = ((await readJson('network-requests.json')) as unknown[]).map((r) =>
      RecordedHttpRequestSchema.parse(r),
    );
    const networkResponses = ((await readJson('network-responses.json')) as unknown[]).map((r) =>
      RecordedHttpResponseSchema.parse(r),
    );
    const diagnostics = CaptureDiagnosticsSchema.parse(await readJson('capture-diagnostics.json'));
    const manifest = CaptureManifestSchema.parse(await readJson('capture-manifest.json'));

    return {
      recording,
      browserActions,
      networkRequests,
      networkResponses,
      diagnostics,
      manifest,
      artifactDir: dir,
    };
  }

  public async list(applicationId: string): Promise<RecordingMetadata[]> {
    const appDir = path.join(this.rootDir, 'artifacts', 'recordings', applicationId);
    let dirs: string[];
    try {
      dirs = await readdir(appDir);
    } catch {
      return [];
    }
    const items: RecordingMetadata[] = [];
    for (const recId of dirs.sort()) {
      try {
        const raw = JSON.parse(
          await readFile(path.join(appDir, recId, 'recording.json'), 'utf8'),
        ) as unknown;
        items.push(RecordingMetadataSchema.parse(raw));
      } catch {
        // skip invalid folders
      }
    }
    return items;
  }
}

/**
 * P13.1 Intelligent Browser Recording Service.
 * Uses ego(lite) as primary browser capture engine, supports Playwright where installed,
 * enforces PolicyEngine + SSRF + ApplicationRegistry authorization + secret redaction + bounded bodies,
 * and persists verified SHA-256 recording bundles under `artifacts/recordings/<app-id>/<recording-id>/`.
 */
export class IntelligentBrowserRecorder {
  private readonly policyEngine: PolicyEngine;

  public constructor(policyEngine: PolicyEngine) {
    this.policyEngine = policyEngine;
  }

  public async record(request: IntelligentRecordingRequest): Promise<RecordingBundle> {
    const startedAt = new Date().toISOString();
    const policy = CapturePolicySchema.parse(request.capturePolicy ?? {});
    const engine: RecordingEngine = request.preferredEngine ?? 'ego-lite';

    // 1 & 2. Application target selection & authorization verification
    let registeredAllowedDomains: string[] = [];
    if (request.applicationRegistry) {
      const app = await request.applicationRegistry.getApplication(request.applicationId);
      if (!app) {
        throw new ApeError({
          code: 'UNAUTHORIZED_TARGET',
          message: `Application "${request.applicationId}" is not registered as an authorized target.`,
          details: { applicationId: request.applicationId },
        });
      }
      if (app.environment === 'production') {
        throw new ApeError({
          code: 'POLICY_VIOLATION',
          message: `Recording against production application "${request.applicationId}" is prohibited.`,
          details: { applicationId: request.applicationId, environment: app.environment },
        });
      }
      registeredAllowedDomains = app.allowedDomains;
    }

    const parsedStart = new URL(request.startUrl);
    const effectiveAllowedDomains = Array.from(
      new Set([
        ...(request.allowedDomains ?? []),
        ...registeredAllowedDomains,
        parsedStart.hostname,
      ]),
    );

    const startSafety = validateTargetUrlSafety(request.startUrl, effectiveAllowedDomains);
    if (!startSafety.allowed) {
      throw new ApeError({
        code: 'POLICY_VIOLATION',
        message: startSafety.reason ?? 'Target URL failed SSRF/allowlist authorization check.',
        details: { startUrl: redactUrl(request.startUrl).value },
      });
    }

    this.policyEngine.assertNetworkRequestAllowed({
      url: request.startUrl,
      method: 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      extraAllowedDomains: effectiveAllowedDomains,
    });

    if (policy.allowStateChanges && !request.approvedBy) {
      throw new ApeError({
        code: 'APPROVAL_REQUIRED',
        message:
          'State-changing browser recording (POST/PUT/PATCH/DELETE) requires explicit operator approval (approvedBy).',
        details: { applicationId: request.applicationId },
      });
    }

    // 3-13. Execute real capture engine
    let rawOutput: RawEngineOutput;
    if (engine === 'ego-lite') {
      rawOutput = await runEgoLiteRecorder({
        startUrl: request.startUrl,
        allowedDomains: effectiveAllowedDomains,
        actions: request.actions ?? [],
        policy,
        binaryCommand: request.egoBinaryCommand ?? 'ego-browser',
        timeoutMs: this.policyEngine.getConfig().maxTaskTimeoutMs,
      });
    } else if (engine === 'playwright') {
      rawOutput = await runPlaywrightRecorder({
        startUrl: request.startUrl,
        allowedDomains: effectiveAllowedDomains,
        actions: request.actions ?? [],
        policy,
      });
    } else {
      rawOutput = await runControlledHttpRecorder({
        startUrl: request.startUrl,
        allowedDomains: effectiveAllowedDomains,
        actions: request.actions ?? [],
        policy,
        policyEngine: this.policyEngine,
        ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      });
    }

    // Sanitize EVERY captured exchange BEFORE persistence
    const knownSecrets = [...(request.knownSecrets ?? [])];
    for (const instr of request.actions ?? []) {
      if (instr.secretValue && instr.value) {
        knownSecrets.push(instr.value);
      }
    }

    const recordingId =
      request.recordingId ??
      `rec-${request.applicationId}-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const sessionId = `sess-${randomUUID().slice(0, 12)}`;

    const networkRequests: RecordedHttpRequest[] = [];
    const networkResponses: RecordedHttpResponse[] = [];
    const unsupportedCases: UnsupportedCaptureCase[] = [...rawOutput.unsupportedCases];
    const warnings: string[] = [...rawOutput.warnings];

    let redactedSecretsCount = 0;
    let truncatedBodiesCount = 0;
    let blockedRequestsCount = 0;
    let redirectChainsCaptured = 0;

    const actionTriggeredMap = new Map<string, string[]>();
    let seq = 0;

    for (const ex of rawOutput.exchanges) {
      const parsedMethod = HttpMethodSchema.safeParse(ex.method.toUpperCase());
      if (!parsedMethod.success) {
        warnings.push(
          `Skipped unsupported HTTP method "${ex.method}" for ${redactUrl(ex.url).value}`,
        );
        continue;
      }
      const method = parsedMethod.data;
      const safety = validateTargetUrlSafety(ex.url, effectiveAllowedDomains);
      if (!safety.allowed) {
        blockedRequestsCount += 1;
        unsupportedCases.push({
          category: 'blocked_by_policy',
          url: redactUrl(ex.url).value,
          detail: safety.reason ?? 'Blocked by target safety policy',
          impact: 'medium',
        });
        continue;
      }

      const urlObj = new URL(ex.url);
      const reqContentType = ex.requestHeaders['content-type'];
      const resContentType = ex.responseHeaders['content-type'];
      const apiCategory = classifyRecordedApiCategory(method, urlObj.pathname, resContentType);

      if (!policy.captureStaticAssets && apiCategory === 'static') {
        continue;
      }

      const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      if (!policy.allowStateChanges && isMutating) {
        blockedRequestsCount += 1;
        unsupportedCases.push({
          category: 'blocked_by_policy',
          url: redactUrl(ex.url).value,
          detail: `State-changing ${method} request excluded because readOnlyEnforced=true`,
          impact: 'high',
        });
        continue;
      }

      seq += 1;
      const reqId = `req-${String(seq).padStart(4, '0')}`;
      const resId = `res-${String(seq).padStart(4, '0')}`;

      const rUrl = redactUrl(ex.url);
      const qSan = extractQueryParamsSanitized(ex.url);
      const reqHSan = sanitizeHeaders(ex.requestHeaders, knownSecrets);
      const reqCookies = parseCookieHeaderSanitized(ex.requestHeaders['cookie']);
      const reqBSan = sanitizeBody(
        ex.requestBody,
        reqContentType,
        policy.maxRequestBodyBytes,
        knownSecrets,
        policy.redactSecrets,
      );

      const resHSan = sanitizeHeaders(ex.responseHeaders, knownSecrets);
      const setCookiesSan = parseSetCookieHeadersSanitized(ex.setCookieHeaders);
      const resBSan = sanitizeBody(
        ex.responseBody,
        resContentType,
        policy.maxResponseBodyBytes,
        knownSecrets,
        policy.redactSecrets,
      );

      redactedSecretsCount +=
        rUrl.redactedCount +
        qSan.redactedCount +
        reqHSan.redactedCount +
        reqCookies.redactedCount +
        reqBSan.redactedCount +
        resHSan.redactedCount +
        setCookiesSan.redactedCount +
        resBSan.redactedCount;

      if (reqBSan.metadata.truncated) {
        truncatedBodiesCount += 1;
        unsupportedCases.push({
          category: 'oversized_body',
          requestId: reqId,
          url: rUrl.value,
          detail: `Request body truncated from ${reqBSan.metadata.originalBytes} to ${reqBSan.metadata.capturedBytes} bytes.`,
          impact: 'medium',
        });
      }
      if (resBSan.metadata.truncated) {
        truncatedBodiesCount += 1;
        unsupportedCases.push({
          category: 'oversized_body',
          requestId: reqId,
          url: rUrl.value,
          detail: `Response body truncated from ${resBSan.metadata.originalBytes} to ${resBSan.metadata.capturedBytes} bytes.`,
          impact: 'medium',
        });
      }
      if (reqBSan.metadata.isBinary || resBSan.metadata.isBinary) {
        unsupportedCases.push({
          category: 'binary_payload',
          requestId: reqId,
          url: rUrl.value,
          detail: `Binary payload omitted (${resBSan.metadata.contentType ?? reqBSan.metadata.contentType ?? 'binary'}).`,
          impact: 'low',
        });
      }

      const sanitizedRedirects: RedirectHop[] = ex.redirects.map((hop) => ({
        ...hop,
        fromUrl: redactUrl(hop.fromUrl).value,
        toUrl: redactUrl(hop.toUrl).value,
      }));
      if (sanitizedRedirects.length > 0) {
        redirectChainsCaptured += 1;
      }

      const reqRedactedFields = Array.from(
        new Set([
          ...rUrl.redactedFields,
          ...qSan.redactedFields,
          ...reqHSan.redactedFields,
          ...reqBSan.redactedFields,
        ]),
      );
      const resRedactedFields = Array.from(
        new Set([...resHSan.redactedFields, ...resBSan.redactedFields]),
      );

      const recordedReq = RecordedHttpRequestSchema.parse({
        id: reqId,
        sequence: seq,
        timestamp: ex.timestamp,
        method,
        url: rUrl.value,
        path: urlObj.pathname,
        normalizedPath: normalizeEndpointPath(urlObj.pathname),
        queryParams: qSan.params,
        headers: reqHSan.headers,
        cookies: reqCookies.cookies,
        ...(reqBSan.body !== undefined ? { body: reqBSan.body } : {}),
        bodyMetadata: reqBSan.metadata,
        ...(reqContentType ? { contentType: reqContentType } : {}),
        ...(ex.initiatorActionId ? { initiatorActionId: ex.initiatorActionId } : {}),
        ...(ex.initiatorPageUrl ? { initiatorPageUrl: redactUrl(ex.initiatorPageUrl).value } : {}),
        apiCategory,
        redactedFields: reqRedactedFields,
        blockedByPolicy: false,
      });

      const recordedRes = RecordedHttpResponseSchema.parse({
        id: resId,
        requestId: reqId,
        sequence: seq,
        timestamp: ex.timestamp,
        status: ex.status,
        ...(ex.statusText ? { statusText: ex.statusText } : {}),
        durationMs: Math.max(0, ex.durationMs),
        headers: resHSan.headers,
        setCookies: setCookiesSan.setCookies,
        ...(resBSan.body !== undefined ? { body: resBSan.body } : {}),
        bodyMetadata: resBSan.metadata,
        ...(resContentType ? { contentType: resContentType } : {}),
        redirects: sanitizedRedirects,
        redactedFields: resRedactedFields,
      });

      networkRequests.push(recordedReq);
      networkResponses.push(recordedRes);

      if (ex.initiatorActionId) {
        const list = actionTriggeredMap.get(ex.initiatorActionId) ?? [];
        list.push(reqId);
        actionTriggeredMap.set(ex.initiatorActionId, list);
      }
    }

    // Associate browser actions with captured request IDs and sanitize previews
    const browserActions: RecordedBrowserAction[] = rawOutput.actions.map((act) => {
      const sanitizedPreview =
        act.valuePreview !== undefined
          ? redactSensitiveText(act.valuePreview, knownSecrets).value
          : undefined;
      return RecordedBrowserActionSchema.parse({
        ...act,
        pageUrl: redactUrl(act.pageUrl).value,
        ...(act.resultingUrl ? { resultingUrl: redactUrl(act.resultingUrl).value } : {}),
        ...(sanitizedPreview !== undefined ? { valuePreview: sanitizedPreview } : {}),
        triggeredRequestIds: actionTriggeredMap.get(act.id) ?? [],
      });
    });

    // 14. Build navigation & API dependency relationships
    const dependencies: NavigationApiDependency[] = [];
    for (let i = 1; i < networkRequests.length; i += 1) {
      const prev = networkRequests[i - 1];
      const curr = networkRequests[i];
      if (!prev || !curr) continue;
      const prevRes = networkResponses[i - 1];
      if (prev.apiCategory === 'auth' && curr.apiCategory !== 'auth') {
        dependencies.push({
          ...(curr.initiatorActionId ? { fromActionId: curr.initiatorActionId } : {}),
          fromRequestId: prev.id,
          toRequestId: curr.id,
          relationship: 'auth_dependency',
          evidence: `${prev.method} ${prev.path} establishes auth/session context used by ${curr.method} ${curr.path}`,
        });
      } else if (prevRes && prevRes.redirects.length > 0) {
        dependencies.push({
          fromRequestId: prev.id,
          toRequestId: curr.id,
          relationship: 'redirect',
          evidence: `Redirect chain from ${prev.path} led into ${curr.path}`,
        });
      } else if (curr.initiatorActionId && curr.initiatorActionId === prev.initiatorActionId) {
        dependencies.push({
          fromActionId: curr.initiatorActionId,
          fromRequestId: prev.id,
          toRequestId: curr.id,
          relationship: 'action_triggered',
          evidence: `Co-triggered by browser action ${curr.initiatorActionId}`,
        });
      } else {
        dependencies.push({
          ...(curr.initiatorActionId ? { fromActionId: curr.initiatorActionId } : {}),
          fromRequestId: prev.id,
          toRequestId: curr.id,
          relationship: prev.apiCategory === 'navigation' ? 'page_load' : 'data_flow',
          evidence: `Sequential workflow transition ${prev.path} -> ${curr.path}`,
        });
      }
    }

    // 15. Compute Capture Completeness Diagnostics (never falsely claim complete!)
    const hasHighImpactUnsupported = unsupportedCases.some((u) => u.impact === 'high');
    const hasMediumUnsupported = unsupportedCases.some((u) => u.impact === 'medium');
    const completenessStatus: CaptureDiagnostics['completenessStatus'] =
      networkRequests.length === 0 || hasHighImpactUnsupported
        ? 'degraded'
        : hasMediumUnsupported || truncatedBodiesCount > 0 || blockedRequestsCount > 0
          ? 'partial'
          : 'complete';

    const verifiedComplete =
      completenessStatus === 'complete' &&
      networkRequests.length > 0 &&
      networkRequests.length === networkResponses.length &&
      unsupportedCases.length === 0;

    const completedAt = new Date().toISOString();

    const recording = RecordingMetadataSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      recordingSchemaVersion: P13_RECORDING_SCHEMA_VERSION,
      recordingId,
      applicationId: request.applicationId,
      environment: request.environment ?? 'local',
      workflowName: request.workflowName,
      startUrl: redactUrl(request.startUrl).value,
      engine: rawOutput.engine,
      ...(rawOutput.browserVersion ? { browserVersion: rawOutput.browserVersion } : {}),
      sessionId,
      authorizedTargetVerified: true,
      readOnlyEnforced: !policy.allowStateChanges,
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      capturePolicy: policy,
      actionCount: browserActions.length,
      requestCount: networkRequests.length,
      responseCount: networkResponses.length,
      dependencies,
      completenessStatus,
      startedAt,
      completedAt,
    });

    const diagnostics = CaptureDiagnosticsSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      recordingId,
      applicationId: request.applicationId,
      engine: rawOutput.engine,
      completenessStatus,
      verifiedComplete,
      totalActionsCaptured: browserActions.length,
      totalRequestsCaptured: networkRequests.length,
      totalResponsesCaptured: networkResponses.length,
      redirectChainsCaptured,
      redactedSecretsCount,
      truncatedBodiesCount,
      blockedRequestsCount,
      unsupportedCases: redactUnknownValue(unsupportedCases).value as UnsupportedCaptureCase[],
      warnings,
      generatedAt: completedAt,
    });

    const store = new RecordingArtifactStore(request.rootDir);
    return store.save({
      recording,
      browserActions,
      networkRequests,
      networkResponses,
      diagnostics,
    });
  }
}
