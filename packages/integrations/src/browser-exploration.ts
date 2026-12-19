import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  redactHeaders,
  redactSensitiveText,
  redactUrl,
  validateTargetUrlSafety,
  type PolicyEngine,
} from '@ape/policy';
import {
  ApeError,
  BrowserExplorationTraceSchema,
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  HttpMethodSchema,
  PolicyViolationError,
  ValidationError,
  type BrowserComponent,
  type BrowserExplorationEngine,
  type BrowserExplorationTrace,
  type BrowserInteraction,
  type BrowserNetworkCall,
  type BrowserPage,
  type HttpMethod,
} from '@ape/shared';
import { normalizeEndpointPath } from './openapi-discovery.js';

const execFileAsync = promisify(execFile);

/**
 * Hard safety ceiling: browser exploration is strictly for discovering
 * application behavior and user journeys — NEVER high-volume load generation.
 */
export const MAX_BROWSER_DISCOVERY_PAGES = 25;
export const MAX_BROWSER_DISCOVERY_INTERACTIONS = 50;

export interface BrowserExplorationRequest {
  readonly applicationId: string;
  readonly environment: string;
  readonly startUrl: string;
  readonly allowedDomains: readonly string[];
  readonly maxPages?: number;
  readonly maxInteractions?: number;
  readonly allowStateChanges?: boolean;
  readonly approvedBy?: string;
  readonly knownSecrets?: readonly string[];
  /** Optional deterministic fixture mode for offline local test runs */
  readonly fixtureMode?: 'storefront' | 'authenticated_app';
  /** Optional deterministic fixture pages for offline local test runs */
  readonly fixturePages?: readonly DeterministicPageFixture[];
}

export interface DeterministicPageFixture {
  readonly path: string;
  readonly title: string;
  readonly components?: readonly BrowserComponent[];
  readonly outboundLinks?: readonly string[];
  readonly apiCalls?: readonly {
    method: HttpMethod;
    url: string;
    status: number;
    durationMs: number;
    requestHeaders?: Record<string, string>;
    responseHeaders?: Record<string, string>;
    requestBody?: string;
    responseBody?: string;
  }[];
}

export interface BrowserExplorationAdapter {
  readonly engine: BrowserExplorationEngine;
  readonly isDeterministicTestAdapter: boolean;
  explore(request: BrowserExplorationRequest): Promise<BrowserExplorationTrace>;
}

function assertDiscoveryBoundsAndPolicy(
  request: BrowserExplorationRequest,
  policyEngine: PolicyEngine,
): { maxPages: number; maxInteractions: number; effectiveAllowedDomains: string[] } {
  const maxPages = request.maxPages ?? 10;
  const maxInteractions = request.maxInteractions ?? 20;

  if (maxPages < 1 || maxPages > MAX_BROWSER_DISCOVERY_PAGES) {
    throw new ValidationError(
      `Browser exploration maxPages (${maxPages}) must be between 1 and ${MAX_BROWSER_DISCOVERY_PAGES}. Browser exploration must never be used for load generation.`,
      { maxPages, ceiling: MAX_BROWSER_DISCOVERY_PAGES },
    );
  }
  if (maxInteractions < 0 || maxInteractions > MAX_BROWSER_DISCOVERY_INTERACTIONS) {
    throw new ValidationError(
      `Browser exploration maxInteractions (${maxInteractions}) must be between 0 and ${MAX_BROWSER_DISCOVERY_INTERACTIONS}.`,
      { maxInteractions, ceiling: MAX_BROWSER_DISCOVERY_INTERACTIONS },
    );
  }

  if (request.allowStateChanges && !request.approvedBy) {
    throw new PolicyViolationError({
      rule: 'approval_required',
      message:
        'State-changing browser exploration requires explicit approval (--approved-by). Read-only exploration is enforced by default.',
      requiresApproval: true,
    });
  }

  // Enforce PolicyEngine's authorized allowedDomains strictly — request.allowedDomains can NEVER expand policy domains!
  const policyAllowedDomains = [...policyEngine.getConfig().allowedDomains];
  const effectiveAllowedDomains =
    request.allowedDomains.length > 0
      ? request.allowedDomains.filter((d) => policyEngine.isDomainAllowed(d))
      : policyAllowedDomains;

  policyEngine.assertNetworkRequestAllowed({
    url: request.startUrl,
    method: 'GET',
    ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
  });

  return {
    maxPages,
    maxInteractions,
    effectiveAllowedDomains:
      effectiveAllowedDomains.length > 0 ? effectiveAllowedDomains : policyAllowedDomains,
  };
}

function buildDefaultStorefrontFixtures(baseUrl: string): DeterministicPageFixture[] {
  const origin = new URL(baseUrl).origin;
  return [
    {
      path: '/',
      title: 'Home — Application Entry',
      components: [
        {
          id: 'cmp-nav-catalog',
          kind: 'nav',
          label: 'Browse Catalog',
          selector: 'nav a[href="/catalog"]',
          targetHref: '/catalog',
          triggersMutation: false,
        },
        {
          id: 'cmp-nav-login',
          kind: 'link',
          label: 'Sign In',
          selector: 'header a[href="/login"]',
          targetHref: '/login',
          triggersMutation: false,
        },
      ],
      outboundLinks: ['/catalog', '/login'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/health`,
          status: 200,
          durationMs: 14,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"status":"ok"}',
        },
        {
          method: 'GET',
          url: `${origin}/api/v1/featured`,
          status: 200,
          durationMs: 38,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"items":[{"id":"sku-101","name":"Starter Kit"}]}',
        },
      ],
    },
    {
      path: '/catalog',
      title: 'Product Catalog',
      components: [
        {
          id: 'cmp-search-input',
          kind: 'input',
          label: 'Search Products',
          selector: 'input[name="q"]',
          triggersMutation: false,
        },
        {
          id: 'cmp-item-detail',
          kind: 'link',
          label: 'View Item Details',
          selector: 'a[href="/catalog/sku-101"]',
          targetHref: '/catalog/sku-101',
          triggersMutation: false,
        },
        {
          id: 'cmp-add-cart',
          kind: 'button',
          label: 'Add to Cart',
          selector: 'button[data-action="add-to-cart"]',
          triggersMutation: true,
        },
      ],
      outboundLinks: ['/catalog/sku-101'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/products?page=1&limit=20`,
          status: 200,
          durationMs: 52,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"items":[{"id":"sku-101","price":49.99}],"total":1}',
        },
      ],
    },
    {
      path: '/catalog/sku-101',
      title: 'Product Detail',
      components: [
        {
          id: 'cmp-checkout-form',
          kind: 'form',
          label: 'Quick Order Form',
          selector: 'form#quick-order',
          triggersMutation: true,
        },
      ],
      outboundLinks: ['/'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/products/sku-101`,
          status: 200,
          durationMs: 29,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"id":"sku-101","stock":42}',
        },
      ],
    },
    {
      path: '/login',
      title: 'Authentication',
      components: [
        {
          id: 'cmp-login-form',
          kind: 'form',
          label: 'Login Form',
          selector: 'form#login',
          triggersMutation: true,
        },
      ],
      outboundLinks: ['/'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/auth/csrf`,
          status: 200,
          durationMs: 18,
          responseHeaders: {
            'content-type': 'application/json',
            'set-cookie': 'XSRF-TOKEN=sample-csrf-token-value; Path=/; SameSite=Lax',
          },
          responseBody: '{"csrfToken":"sample-csrf-token-value"}',
        },
      ],
    },
  ];
}

function buildAuthenticatedAppFixtures(baseUrl: string): DeterministicPageFixture[] {
  const origin = new URL(baseUrl).origin;
  return [
    {
      path: '/',
      title: 'Workspace Portal — Entry',
      components: [
        {
          id: 'cmp-auth-login-link',
          kind: 'link',
          label: 'Sign In',
          selector: 'header a[href="/login"]',
          targetHref: '/login',
          triggersMutation: false,
        },
        {
          id: 'cmp-auth-dashboard-link',
          kind: 'nav',
          label: 'Dashboard',
          selector: 'nav a[href="/dashboard"]',
          targetHref: '/dashboard',
          triggersMutation: false,
        },
      ],
      outboundLinks: ['/login', '/dashboard'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/session`,
          status: 401,
          durationMs: 12,
          responseHeaders: {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer realm="workspace"',
          },
          responseBody: '{"error":"unauthorized"}',
        },
      ],
    },
    {
      path: '/login',
      title: 'Workspace Sign In',
      components: [
        {
          id: 'cmp-auth-username',
          kind: 'input',
          label: 'Email',
          selector: 'input[name="email"]',
          triggersMutation: false,
        },
        {
          id: 'cmp-auth-login-form',
          kind: 'form',
          label: 'Sign In Form',
          selector: 'form#auth-login',
          triggersMutation: true,
        },
      ],
      outboundLinks: ['/dashboard'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/auth/csrf`,
          status: 200,
          durationMs: 15,
          responseHeaders: {
            'content-type': 'application/json',
            'set-cookie': 'XSRF-TOKEN=deterministic-csrf-token; Path=/; HttpOnly; SameSite=Strict',
          },
          responseBody: '{"csrfToken":"deterministic-csrf-token"}',
        },
      ],
    },
    {
      path: '/dashboard',
      title: 'Authenticated Dashboard',
      components: [
        {
          id: 'cmp-auth-orders-link',
          kind: 'nav',
          label: 'Orders',
          selector: 'nav a[href="/orders"]',
          targetHref: '/orders',
          triggersMutation: false,
        },
        {
          id: 'cmp-auth-profile-btn',
          kind: 'button',
          label: 'Refresh Profile',
          selector: 'button#refresh-profile',
          triggersMutation: false,
        },
      ],
      outboundLinks: ['/orders'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/me`,
          status: 200,
          durationMs: 24,
          requestHeaders: {
            authorization: 'Bearer deterministic-sample-bearer-token-1234',
          },
          responseHeaders: {
            'content-type': 'application/json',
            'set-cookie': 'SESSION_ID=deterministic-session-val; Path=/; HttpOnly; Secure',
          },
          responseBody: '{"userId":"usr-42","role":"analyst"}',
        },
        {
          method: 'GET',
          url: `${origin}/api/v1/orders?status=open`,
          status: 200,
          durationMs: 41,
          requestHeaders: {
            authorization: 'Bearer deterministic-sample-bearer-token-1234',
          },
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"orders":[{"id":"ord-1001","total":120.5}]}',
        },
      ],
    },
    {
      path: '/orders',
      title: 'Orders Management',
      components: [
        {
          id: 'cmp-auth-create-order-form',
          kind: 'form',
          label: 'Create Order',
          selector: 'form#create-order',
          triggersMutation: true,
        },
      ],
      outboundLinks: ['/dashboard'],
      apiCalls: [
        {
          method: 'GET',
          url: `${origin}/api/v1/orders/ord-1001`,
          status: 200,
          durationMs: 28,
          requestHeaders: {
            authorization: 'Bearer deterministic-sample-bearer-token-1234',
          },
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: '{"id":"ord-1001","status":"open","items":2}',
        },
      ],
    },
  ];
}

/**
 * Deterministic local browser exploration adapter for offline tests & verification.
 * Enforces the EXACT same PolicyEngine SSRF, allowlist, read-only, and redaction
 * controls as live ego(lite) and Playwright adapters.
 */
export class DeterministicLocalBrowserAdapter implements BrowserExplorationAdapter {
  public readonly engine: BrowserExplorationEngine = 'deterministic-local';
  public readonly isDeterministicTestAdapter = true;
  private readonly policyEngine: PolicyEngine;

  public constructor(policyEngine: PolicyEngine) {
    this.policyEngine = policyEngine;
  }

  public async explore(request: BrowserExplorationRequest): Promise<BrowserExplorationTrace> {
    const { maxPages, maxInteractions, effectiveAllowedDomains } = assertDiscoveryBoundsAndPolicy(
      request,
      this.policyEngine,
    );
    const startedAt = new Date().toISOString();
    const knownSecrets = request.knownSecrets ?? [];
    const readOnlyEnforced = !request.allowStateChanges;
    const baseOrigin = new URL(request.startUrl).origin;

    const defaultFixtures =
      request.fixtureMode === 'authenticated_app'
        ? buildAuthenticatedAppFixtures(request.startUrl)
        : buildDefaultStorefrontFixtures(request.startUrl);

    const fixtures = (
      request.fixturePages && request.fixturePages.length > 0
        ? request.fixturePages
        : defaultFixtures
    ).slice(0, maxPages);

    const pages: BrowserPage[] = [];
    const interactions: BrowserInteraction[] = [];
    const networkCalls: BrowserNetworkCall[] = [];
    const blockedUrls: { url: string; reason: string }[] = [];
    let totalRedacted = 0;
    let callIdx = 0;
    let interIdx = 0;

    for (let pIdx = 0; pIdx < fixtures.length; pIdx++) {
      const fx = fixtures[pIdx];
      if (!fx) {
        continue;
      }
      const pageUrl = new URL(fx.path, baseOrigin).toString();
      const pageSafety = validateTargetUrlSafety(pageUrl, effectiveAllowedDomains);
      if (!pageSafety.allowed) {
        blockedUrls.push({
          url: redactUrl(pageUrl).value,
          reason: pageSafety.reason ?? 'Blocked page URL',
        });
        continue;
      }

      const pageCallIds: string[] = [];
      for (const call of fx.apiCalls ?? []) {
        const callSafety = validateTargetUrlSafety(call.url, effectiveAllowedDomains);
        if (!callSafety.allowed) {
          blockedUrls.push({
            url: redactUrl(call.url).value,
            reason: callSafety.reason ?? 'Blocked network call',
          });
          continue;
        }
        if (
          readOnlyEnforced &&
          call.method !== 'GET' &&
          call.method !== 'HEAD' &&
          call.method !== 'OPTIONS'
        ) {
          blockedUrls.push({
            url: redactUrl(call.url).value,
            reason: `Read-only exploration blocked state-changing ${call.method} request`,
          });
          continue;
        }

        callIdx += 1;
        const callId = `bnet-${callIdx}`;
        const redUrl = redactUrl(call.url);
        const redReqH = redactHeaders(call.requestHeaders ?? {});
        const redResH = redactHeaders(call.responseHeaders ?? {});
        const redReqB = call.requestBody
          ? redactSensitiveText(call.requestBody, knownSecrets)
          : undefined;
        const redResB = call.responseBody
          ? redactSensitiveText(call.responseBody, knownSecrets)
          : undefined;

        const redactedFields = [
          ...redUrl.redactedFields,
          ...redReqH.redactedFields,
          ...redResH.redactedFields,
          ...(redReqB?.redactedFields ?? []),
          ...(redResB?.redactedFields ?? []),
        ];
        totalRedacted +=
          redUrl.redactedCount +
          redReqH.redactedCount +
          redResH.redactedCount +
          (redReqB?.redactedCount ?? 0) +
          (redResB?.redactedCount ?? 0);

        const parsedCallUrl = new URL(call.url);
        networkCalls.push({
          id: callId,
          method: HttpMethodSchema.parse(call.method),
          url: redUrl.value,
          normalizedPath: normalizeEndpointPath(parsedCallUrl.pathname),
          status: call.status,
          durationMs: call.durationMs,
          requestHeaders: redReqH.value,
          responseHeaders: redResH.value,
          ...(redReqB ? { requestBodyPreview: redReqB.value.slice(0, 400) } : {}),
          ...(redResB ? { responseBodyPreview: redResB.value.slice(0, 400) } : {}),
          ...(redResH.value['content-type'] ? { contentType: redResH.value['content-type'] } : {}),
          initiatorPageUrl: redactUrl(pageUrl).value,
          redactedFields,
          timestamp: new Date().toISOString(),
        });
        pageCallIds.push(callId);
      }

      const components = [...(fx.components ?? [])];
      for (const comp of components) {
        if (interIdx >= maxInteractions) {
          break;
        }
        interIdx += 1;
        if (comp.triggersMutation && readOnlyEnforced) {
          interactions.push({
            id: `bint-${interIdx}`,
            pageUrl: redactUrl(pageUrl).value,
            action: 'submit_skipped_readonly',
            targetSelector: comp.selector,
            triggeredRequestIds: [],
            blockedByPolicy: true,
            timestamp: new Date().toISOString(),
          });
        } else {
          const targetUrl = comp.targetHref
            ? new URL(comp.targetHref, baseOrigin).toString()
            : undefined;
          interactions.push({
            id: `bint-${interIdx}`,
            pageUrl: redactUrl(pageUrl).value,
            action: comp.kind === 'form' ? 'submit' : comp.targetHref ? 'navigate' : 'click',
            targetSelector: comp.selector,
            ...(targetUrl ? { resultingUrl: redactUrl(targetUrl).value } : {}),
            triggeredRequestIds: pageCallIds.slice(0, 1),
            blockedByPolicy: false,
            timestamp: new Date().toISOString(),
          });
        }
      }

      pages.push({
        id: `bpage-${pIdx + 1}`,
        url: redactUrl(pageUrl).value,
        path: fx.path,
        title: fx.title,
        components,
        outboundLinks: [...(fx.outboundLinks ?? [])],
        networkCallIds: pageCallIds,
        visitedAt: new Date().toISOString(),
      });
    }

    const completedAt = new Date().toISOString();
    const traceId = `btrace-${createHash('sha256')
      .update(`${request.applicationId}:${request.startUrl}:${startedAt}`)
      .digest('hex')
      .slice(0, 10)}`;

    return BrowserExplorationTraceSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      traceId,
      applicationId: request.applicationId,
      environment: request.environment,
      engine: this.engine,
      isDeterministicTestAdapter: true,
      readOnlyEnforced,
      startUrl: redactUrl(request.startUrl).value,
      pages,
      interactions,
      networkCalls,
      blockedUrls,
      redactedCount: totalRedacted,
      evidence: [
        EvidenceReferenceSchema.parse({
          id: `ev-${traceId}`,
          type: 'http_observation',
          source: `browser:${this.engine}`,
          summary: `Explored ${pages.length} pages, ${interactions.length} interactions, ${networkCalls.length} network calls (${blockedUrls.length} blocked, ${totalRedacted} redacted)`,
          capturedAt: completedAt,
        }),
      ],
      startedAt,
      completedAt,
    });
  }
}

/**
 * Policy-guarded ego(lite) browser exploration integration adapter.
 * Invokes a configured local `ego-browser` / `ego-lite` CLI bridge if present,
 * validates every emitted URL and payload through PolicyEngine & redaction,
 * and never silently fabricates live results when the binary is unavailable.
 */
export class EgoLiteBrowserAdapter implements BrowserExplorationAdapter {
  public readonly engine: BrowserExplorationEngine = 'ego-lite';
  public readonly isDeterministicTestAdapter = false;
  private readonly policyEngine: PolicyEngine;
  private readonly binaryCommand: string;

  public constructor(policyEngine: PolicyEngine, binaryCommand = 'ego-browser') {
    this.policyEngine = policyEngine;
    this.binaryCommand = binaryCommand;
  }

  public async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync(this.binaryCommand, ['--version'], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  public async explore(request: BrowserExplorationRequest): Promise<BrowserExplorationTrace> {
    const { maxPages, maxInteractions, effectiveAllowedDomains } = assertDiscoveryBoundsAndPolicy(
      request,
      this.policyEngine,
    );

    // Validate resolved DNS address before launching browser runtime
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: request.startUrl,
      method: 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
    });

    const available = await this.isAvailable();
    if (!available) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message: `ego(lite) browser runtime ("${this.binaryCommand}") is not installed or unavailable in PATH. Install ego(lite) or use --engine deterministic-local for offline verification.`,
        details: { engine: 'ego-lite', binaryCommand: this.binaryCommand },
      });
    }

    const startedAt = new Date().toISOString();
    const readOnlyEnforced = !request.allowStateChanges;
    const tempDir = await mkdtemp(join(tmpdir(), 'ape-ego-explore-'));
    const scriptPath = join(tempDir, 'explore.mjs');
    const outputPath = join(tempDir, 'trace.json');
    const spaceName = `ape-explore-${randomUUID().slice(0, 8)}`;

    const scriptConfig = {
      spaceName,
      startUrl: request.startUrl,
      maxPages,
      maxInteractions,
      readOnlyEnforced,
      allowedDomains: effectiveAllowedDomains,
      outputPath: outputPath.replace(/\\/g, '/'),
    };

    const runnerScript = `
const { writeFile } = await import('node:fs/promises');
const cfg = ${JSON.stringify(scriptConfig)};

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
const pages = [];
const interactions = [];
const networkCalls = [];
const blockedUrls = [];
let callSeq = 0;

try {
  const page = task.page('p1');
  try {
    await page.cdp('Network.enable');
  } catch {
    // Some pages/targets may already have Network enabled or restrict CDP
  }

  const queue = [cfg.startUrl];
  const visited = new Set();

  while (queue.length > 0 && pages.length < cfg.maxPages) {
    const targetUrl = queue.shift();
    if (!targetUrl || visited.has(targetUrl)) continue;
    if (!isDomainAllowed(targetUrl)) {
      blockedUrls.push({ url: targetUrl, reason: 'Blocked by allowedDomains policy' });
      continue;
    }
    visited.add(targetUrl);

    try {
      await page.events();
    } catch {
      // ignore initial event drain error
    }

    await page.goto(targetUrl);
    const currentUrl = (await page.url()) || targetUrl;
    const title = (await page.title()) || '';

    let cdpEvents = [];
    try {
      const ev = await page.events();
      if (Array.isArray(ev)) cdpEvents = ev;
    } catch {
      cdpEvents = [];
    }

    const reqById = new Map();
    const pageCallIds = [];

    for (const ev of cdpEvents) {
      const method = ev?.method || ev?.type || '';
      const params = ev?.params || ev?.data || {};
      if (method === 'Network.requestWillBeSent' && params?.requestId && params?.request?.url) {
        reqById.set(String(params.requestId), {
          url: String(params.request.url),
          method: String(params.request.method || 'GET').toUpperCase(),
          requestHeaders: params.request.headers && typeof params.request.headers === 'object'
            ? Object.fromEntries(Object.entries(params.request.headers).map(([k, v]) => [String(k).toLowerCase(), String(v)]))
            : {},
          timestamp: typeof params.timestamp === 'number' ? params.timestamp : 0,
        });
      } else if (method === 'Network.responseReceived' && params?.requestId && params?.response?.url) {
        const reqInfo = reqById.get(String(params.requestId));
        const resUrl = String(params.response.url);
        if (!resUrl.startsWith('http://') && !resUrl.startsWith('https://')) continue;
        const resHeaders = params.response.headers && typeof params.response.headers === 'object'
          ? Object.fromEntries(Object.entries(params.response.headers).map(([k, v]) => [String(k).toLowerCase(), String(v)]))
          : {};
        callSeq += 1;
        const id = 'ego-net-' + callSeq;
        const startTs = reqInfo?.timestamp || 0;
        const endTs = typeof params.timestamp === 'number' ? params.timestamp : startTs;
        const durationMs = startTs > 0 && endTs >= startTs ? Math.round((endTs - startTs) * 1000) : 0;
        networkCalls.push({
          id,
          method: reqInfo?.method || 'GET',
          url: resUrl,
          status: Number(params.response.status || 200),
          durationMs,
          requestHeaders: reqInfo?.requestHeaders || {},
          responseHeaders: resHeaders,
          initiatorPageUrl: currentUrl,
          timestamp: new Date().toISOString(),
        });
        pageCallIds.push(id);
      }
    }

    const domSnapshot = await page.evaluate(() => {
      const links = [];
      const components = [];
      let compIdx = 0;
      for (const a of document.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href');
        if (href) {
          links.push(href);
          if (components.length < 25) {
            compIdx += 1;
            components.push({
              id: 'cmp-' + compIdx,
              kind: a.closest('nav') ? 'nav' : 'link',
              label: (a.textContent || href).trim().slice(0, 80) || 'link',
              selector: 'a[href="' + href.replace(/"/g, '') + '"]',
              targetHref: href,
              triggersMutation: false,
            });
          }
        }
      }
      for (const form of document.querySelectorAll('form')) {
        if (components.length < 30) {
          compIdx += 1;
          const idAttr = form.getAttribute('id');
          components.push({
            id: 'cmp-' + compIdx,
            kind: 'form',
            label: (form.getAttribute('aria-label') || idAttr || 'form').slice(0, 80),
            selector: idAttr ? 'form#' + idAttr : 'form',
            triggersMutation: true,
          });
        }
      }
      for (const btn of document.querySelectorAll('button')) {
        if (components.length < 35) {
          compIdx += 1;
          components.push({
            id: 'cmp-' + compIdx,
            kind: 'button',
            label: (btn.textContent || 'button').trim().slice(0, 80) || 'button',
            selector: 'button',
            triggersMutation: (btn.getAttribute('type') || '').toLowerCase() === 'submit',
          });
        }
      }
      const resources = (typeof performance !== 'undefined' && performance.getEntriesByType)
        ? performance.getEntriesByType('resource').map((r) => ({
            name: String(r.name || ''),
            duration: Math.round(Number(r.duration || 0)),
          }))
        : [];
      return { links, components, resources };
    });

    // Ensure main document navigation and performance-observed resources are recorded even if CDP events were filtered
    const observedUrls = new Set(networkCalls.map((c) => c.url));
    if (!observedUrls.has(currentUrl) && (currentUrl.startsWith('http://') || currentUrl.startsWith('https://'))) {
      callSeq += 1;
      const id = 'ego-net-' + callSeq;
      networkCalls.push({
        id,
        method: 'GET',
        url: currentUrl,
        status: 200,
        durationMs: 0,
        requestHeaders: {},
        responseHeaders: {},
        initiatorPageUrl: currentUrl,
        timestamp: new Date().toISOString(),
      });
      pageCallIds.push(id);
      observedUrls.add(currentUrl);
    }
    for (const resEntry of domSnapshot.resources || []) {
      if (
        resEntry.name &&
        !observedUrls.has(resEntry.name) &&
        (resEntry.name.startsWith('http://') || resEntry.name.startsWith('https://'))
      ) {
        callSeq += 1;
        const id = 'ego-net-' + callSeq;
        networkCalls.push({
          id,
          method: 'GET',
          url: resEntry.name,
          status: 200,
          durationMs: Math.max(0, Number(resEntry.duration || 0)),
          requestHeaders: {},
          responseHeaders: {},
          initiatorPageUrl: currentUrl,
          timestamp: new Date().toISOString(),
        });
        pageCallIds.push(id);
        observedUrls.add(resEntry.name);
      }
    }

    const outboundLinks = [];
    for (const href of domSnapshot.links || []) {
      try {
        const resolved = new URL(href, currentUrl);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
        const full = resolved.toString();
        if (isDomainAllowed(full)) {
          outboundLinks.push(resolved.pathname);
          if (!visited.has(full) && queue.length + visited.size < cfg.maxPages) {
            queue.push(full);
          }
        } else {
          blockedUrls.push({ url: full, reason: 'Outbound link outside allowedDomains' });
        }
      } catch {
        // ignore invalid href
      }
    }

    pages.push({
      id: 'ego-page-' + (pages.length + 1),
      url: currentUrl,
      path: new URL(currentUrl).pathname,
      title,
      components: domSnapshot.components || [],
      outboundLinks: Array.from(new Set(outboundLinks)),
      networkCallIds: pageCallIds,
      visitedAt: new Date().toISOString(),
    });
  }
} finally {
  try {
    await task.finish({ keep: [] });
  } catch {
    // best-effort cleanup
  }
}

await writeFile(cfg.outputPath, JSON.stringify({ pages, interactions, networkCalls, blockedUrls }), 'utf8');
`;

    let raw: {
      pages?: BrowserPage[];
      interactions?: BrowserInteraction[];
      networkCalls?: Array<{
        id: string;
        method: string;
        url: string;
        status: number;
        durationMs: number;
        requestHeaders?: Record<string, string>;
        responseHeaders?: Record<string, string>;
        requestBodyPreview?: string;
        responseBodyPreview?: string;
        initiatorPageUrl?: string;
        timestamp?: string;
      }>;
      blockedUrls?: { url: string; reason: string }[];
    };

    try {
      await writeFile(scriptPath, runnerScript, 'utf8');
      const importExpr = `await import(${JSON.stringify(pathToFileURL(scriptPath).href)})`;
      await execFileAsync(this.binaryCommand, ['nodejs', '-e', importExpr], {
        timeout: this.policyEngine.getConfig().maxTaskTimeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      });
      const rawJson = await readFile(outputPath, 'utf8');
      raw = JSON.parse(rawJson) as typeof raw;
    } catch (err) {
      if (err instanceof ApeError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new ApeError({
        code: 'BROWSER_EXPLORATION_FAILED',
        message: `ego(lite) live browser exploration failed: ${message}`,
        details: { engine: 'ego-lite', binaryCommand: this.binaryCommand },
        cause: err,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }

    const knownSecrets = request.knownSecrets ?? [];
    const blockedUrls: { url: string; reason: string }[] = (raw.blockedUrls ?? []).map((b) => ({
      url: redactUrl(b.url).value,
      reason: b.reason,
    }));
    let redactedCount = 0;

    const sanitizedCalls: BrowserNetworkCall[] = [];
    for (const call of raw.networkCalls ?? []) {
      const safety = validateTargetUrlSafety(call.url, effectiveAllowedDomains);
      if (!safety.allowed) {
        blockedUrls.push({
          url: redactUrl(call.url).value,
          reason: safety.reason ?? 'Blocked by PolicyEngine',
        });
        continue;
      }
      const parsedMethod = HttpMethodSchema.safeParse(call.method.toUpperCase());
      if (!parsedMethod.success) {
        continue;
      }
      if (
        readOnlyEnforced &&
        parsedMethod.data !== 'GET' &&
        parsedMethod.data !== 'HEAD' &&
        parsedMethod.data !== 'OPTIONS'
      ) {
        blockedUrls.push({
          url: redactUrl(call.url).value,
          reason: `Read-only exploration flagged state-changing ${parsedMethod.data} request`,
        });
        continue;
      }
      const rUrl = redactUrl(call.url);
      const rReq = redactHeaders(call.requestHeaders ?? {});
      const rRes = redactHeaders(call.responseHeaders ?? {});
      const rReqB = call.requestBodyPreview
        ? redactSensitiveText(call.requestBodyPreview, knownSecrets)
        : undefined;
      const rResB = call.responseBodyPreview
        ? redactSensitiveText(call.responseBodyPreview, knownSecrets)
        : undefined;
      const redactedFields = [
        ...rUrl.redactedFields,
        ...rReq.redactedFields,
        ...rRes.redactedFields,
        ...(rReqB?.redactedFields ?? []),
        ...(rResB?.redactedFields ?? []),
      ];
      redactedCount +=
        rUrl.redactedCount +
        rReq.redactedCount +
        rRes.redactedCount +
        (rReqB?.redactedCount ?? 0) +
        (rResB?.redactedCount ?? 0);

      sanitizedCalls.push({
        id: call.id,
        method: parsedMethod.data,
        url: rUrl.value,
        normalizedPath: normalizeEndpointPath(new URL(call.url).pathname),
        status: call.status,
        durationMs: Math.max(0, call.durationMs),
        requestHeaders: rReq.value,
        responseHeaders: rRes.value,
        ...(rReqB ? { requestBodyPreview: rReqB.value.slice(0, 400) } : {}),
        ...(rResB ? { responseBodyPreview: rResB.value.slice(0, 400) } : {}),
        ...(rRes.value['content-type'] ? { contentType: rRes.value['content-type'] } : {}),
        ...(call.initiatorPageUrl
          ? { initiatorPageUrl: redactUrl(call.initiatorPageUrl).value }
          : {}),
        redactedFields,
        timestamp: call.timestamp ?? new Date().toISOString(),
      });
    }

    const sanitizedPages: BrowserPage[] = (raw.pages ?? []).map((p) => {
      const rPageUrl = redactUrl(p.url);
      redactedCount += rPageUrl.redactedCount;
      return {
        ...p,
        url: rPageUrl.value,
      };
    });

    const completedAt = new Date().toISOString();
    const traceId = `btrace-ego-${createHash('sha256')
      .update(`${request.applicationId}:${startedAt}`)
      .digest('hex')
      .slice(0, 8)}`;

    return BrowserExplorationTraceSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      traceId,
      applicationId: request.applicationId,
      environment: request.environment,
      engine: 'ego-lite',
      isDeterministicTestAdapter: false,
      readOnlyEnforced,
      startUrl: redactUrl(request.startUrl).value,
      pages: sanitizedPages,
      interactions: raw.interactions ?? [],
      networkCalls: sanitizedCalls,
      blockedUrls,
      redactedCount,
      evidence: [
        EvidenceReferenceSchema.parse({
          id: `ev-${traceId}`,
          type: 'http_observation',
          source: 'browser:ego-lite',
          summary: `ego(lite) explored ${sanitizedPages.length} pages and ${sanitizedCalls.length} network calls`,
          capturedAt: completedAt,
        }),
      ],
      startedAt,
      completedAt,
    });
  }
}

/**
 * Safely summarizes multiple Set-Cookie headers into attribute-only metadata
 * without ever preserving cookie values.
 */
function summarizeSetCookieHeaderNames(values: readonly string[]): string {
  const summaries: string[] = [];
  for (const raw of values) {
    const parts = raw.split(';').map((p) => p.trim());
    const first = parts[0] ?? '';
    const eqIdx = first.indexOf('=');
    const cookieName = (eqIdx >= 0 ? first.slice(0, eqIdx) : first).trim();
    if (!cookieName) {
      continue;
    }
    const attrs = parts
      .slice(1)
      .filter((a) => /^(httponly|secure|samesite=|path=|domain=)/i.test(a))
      .map((a) => a.trim());
    summaries.push(
      attrs.length > 0
        ? `${cookieName}=[REDACTED]; ${attrs.join('; ')}`
        : `${cookieName}=[REDACTED]`,
    );
  }
  return summaries.join(', ');
}

interface PlaywrightRequestLike {
  url: () => string;
  method: () => string;
  headers: () => Record<string, string>;
  redirectedFrom?: () => PlaywrightRequestLike | null;
}

interface PlaywrightResponseLike {
  url: () => string;
  status: () => number;
  headers: () => Record<string, string>;
  headersArray?: () => Promise<Array<{ name: string; value: string }>>;
  request: () => PlaywrightRequestLike;
}

interface PlaywrightPageLike {
  route: (
    pattern: string,
    handler: (route: {
      request: () => PlaywrightRequestLike;
      abort: () => Promise<void>;
      continue: () => Promise<void>;
    }) => Promise<void>,
  ) => Promise<void>;
  on: (event: string, listener: (payload: unknown) => void) => void;
  goto: (url: string, opts: { waitUntil: string; timeout: number }) => Promise<void>;
  url?: () => string;
  title: () => Promise<string>;
  evaluate: <T>(fn: () => T) => Promise<T>;
}

/**
 * Policy-guarded Playwright deterministic browser automation adapter.
 * Dynamically imports `playwright` when installed and intercepts every network
 * request through PolicyEngine SSRF + allowlist + read-only controls.
 */
export class PlaywrightBrowserAdapter implements BrowserExplorationAdapter {
  public readonly engine: BrowserExplorationEngine = 'playwright';
  public readonly isDeterministicTestAdapter = false;
  private readonly policyEngine: PolicyEngine;

  public constructor(policyEngine: PolicyEngine) {
    this.policyEngine = policyEngine;
  }

  public async explore(request: BrowserExplorationRequest): Promise<BrowserExplorationTrace> {
    const { maxPages, maxInteractions, effectiveAllowedDomains } = assertDiscoveryBoundsAndPolicy(
      request,
      this.policyEngine,
    );

    // Validate resolved DNS address before launching Playwright browser
    await this.policyEngine.assertNetworkRequestAllowedAsync({
      url: request.startUrl,
      method: 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
    });

    let playwrightModule: {
      chromium?: {
        launch: (opts: { headless: boolean }) => Promise<{
          newContext: () => Promise<{
            newPage: () => Promise<PlaywrightPageLike>;
          }>;
          close: () => Promise<void>;
        }>;
      };
    };

    try {
      const moduleName = 'playwright';
      playwrightModule = (await import(moduleName)) as typeof playwrightModule;
    } catch {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message:
          'Playwright package is not installed in this local environment. Install `playwright` for live browser exploration or use --engine deterministic-local for offline verification.',
        details: { engine: 'playwright' },
      });
    }

    if (!playwrightModule.chromium) {
      throw new ApeError({
        code: 'INTEGRATION_UNAVAILABLE',
        message: 'Playwright chromium launcher is unavailable.',
        details: { engine: 'playwright' },
      });
    }

    const startedAt = new Date().toISOString();
    const readOnlyEnforced = !request.allowStateChanges;
    const knownSecrets = request.knownSecrets ?? [];
    const browser = await playwrightModule.chromium.launch({ headless: true });
    const pages: BrowserPage[] = [];
    const interactions: BrowserInteraction[] = [];
    const networkCalls: BrowserNetworkCall[] = [];
    const blockedUrls: { url: string; reason: string }[] = [];
    const requestStartTimes = new WeakMap<object, number>();
    const pendingResponseTasks: Promise<void>[] = [];
    let currentPageUrl = request.startUrl;
    let totalRedacted = 0;
    let interIdx = 0;

    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = req.url();
        const method = req.method().toUpperCase();
        const safety = validateTargetUrlSafety(url, effectiveAllowedDomains);
        if (!safety.allowed) {
          blockedUrls.push({ url: redactUrl(url).value, reason: safety.reason ?? 'Policy denied' });
          await route.abort();
          return;
        }
        if (readOnlyEnforced && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          blockedUrls.push({
            url: redactUrl(url).value,
            reason: `Read-only exploration blocked ${method} request`,
          });
          await route.abort();
          return;
        }
        requestStartTimes.set(req as object, Date.now());
        await route.continue();
      });

      page.on('request', (payload) => {
        if (payload && typeof payload === 'object') {
          const reqObj = payload as PlaywrightRequestLike;
          if (!requestStartTimes.has(reqObj as object)) {
            requestStartTimes.set(reqObj as object, Date.now());
          }
        }
      });

      page.on('response', (payload) => {
        if (!payload || typeof payload !== 'object') {
          return;
        }
        const resp = payload as PlaywrightResponseLike;
        const initiatorSnapshot = currentPageUrl;

        const task = (async () => {
          const rawUrl = resp.url();
          const req = resp.request();
          const parsedMethod = HttpMethodSchema.safeParse(req.method().toUpperCase());
          if (!parsedMethod.success) {
            return;
          }

          const startedMs = requestStartTimes.get(req as object);
          const durationMs = startedMs !== undefined ? Math.max(0, Date.now() - startedMs) : 0;

          // Collect response headers via headersArray() when available to safely handle multi-value Set-Cookie & WWW-Authenticate
          const rawResHeaders: Record<string, string> = {};
          const setCookieValues: string[] = [];
          const wwwAuthValues: string[] = [];

          if (typeof resp.headersArray === 'function') {
            try {
              const entries = await resp.headersArray();
              for (const entry of entries) {
                const lowerName = entry.name.toLowerCase();
                if (lowerName === 'set-cookie' || lowerName === 'set-cookie2') {
                  setCookieValues.push(entry.value);
                } else if (lowerName === 'www-authenticate') {
                  wwwAuthValues.push(entry.value);
                } else {
                  rawResHeaders[lowerName] = entry.value;
                }
              }
            } catch {
              Object.assign(rawResHeaders, resp.headers());
            }
          } else {
            for (const [k, v] of Object.entries(resp.headers())) {
              const lowerName = k.toLowerCase();
              if (lowerName === 'set-cookie' || lowerName === 'set-cookie2') {
                setCookieValues.push(v);
              } else if (lowerName === 'www-authenticate') {
                wwwAuthValues.push(v);
              } else {
                rawResHeaders[lowerName] = v;
              }
            }
          }

          // Count redirect hops safely
          let redirectHops = 0;
          let prev = typeof req.redirectedFrom === 'function' ? req.redirectedFrom() : null;
          while (prev) {
            redirectHops += 1;
            prev = typeof prev.redirectedFrom === 'function' ? prev.redirectedFrom() : null;
          }
          if (redirectHops > 0) {
            rawResHeaders['x-ape-redirect-hops'] = String(redirectHops);
          }

          const rUrl = redactUrl(rawUrl);
          const rReqH = redactHeaders(req.headers());
          const rResH = redactHeaders(rawResHeaders);
          const extraRedactedFields: string[] = [];
          let extraRedactedCount = 0;

          if (setCookieValues.length > 0) {
            rResH.value['set-cookie'] = summarizeSetCookieHeaderNames(setCookieValues);
            extraRedactedFields.push('header:set-cookie');
            extraRedactedCount += setCookieValues.length;
          }
          if (wwwAuthValues.length > 0) {
            // Preserve only the auth scheme name (e.g. Bearer, Basic), never challenge tokens
            const sanitizedSchemes = wwwAuthValues.map((val) => {
              const scheme = val.trim().split(/\s+/)[0] ?? 'Unknown';
              return redactSensitiveText(scheme, knownSecrets).value;
            });
            rResH.value['www-authenticate'] = sanitizedSchemes.join(', ');
            extraRedactedFields.push('header:www-authenticate');
            extraRedactedCount += wwwAuthValues.length;
          }

          totalRedacted +=
            rUrl.redactedCount + rReqH.redactedCount + rResH.redactedCount + extraRedactedCount;

          const status = resp.status();
          const contentType = rResH.value['content-type'];
          networkCalls.push({
            id: `pw-net-${networkCalls.length + 1}`,
            method: parsedMethod.data,
            url: rUrl.value,
            normalizedPath: normalizeEndpointPath(new URL(rawUrl).pathname),
            status,
            durationMs,
            requestHeaders: rReqH.value,
            responseHeaders: rResH.value,
            ...(contentType ? { contentType } : {}),
            initiatorPageUrl: redactUrl(initiatorSnapshot).value,
            redactedFields: [
              ...rUrl.redactedFields,
              ...rReqH.redactedFields,
              ...rResH.redactedFields,
              ...extraRedactedFields,
            ],
            timestamp: new Date().toISOString(),
          });
        })();

        pendingResponseTasks.push(task);
      });

      const queue: string[] = [request.startUrl];
      const visited = new Set<string>();

      while (queue.length > 0 && pages.length < maxPages) {
        const target = queue.shift();
        if (!target || visited.has(target)) {
          continue;
        }
        const safety = validateTargetUrlSafety(target, effectiveAllowedDomains);
        if (!safety.allowed) {
          blockedUrls.push({
            url: redactUrl(target).value,
            reason: safety.reason ?? 'Policy denied',
          });
          continue;
        }
        visited.add(target);
        currentPageUrl = target;
        const callStartIndex = networkCalls.length;

        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await Promise.allSettled(pendingResponseTasks.splice(0, pendingResponseTasks.length));

        const resolvedPageUrl = typeof page.url === 'function' ? page.url() || target : target;
        const title = await page.title();
        const domSnapshot = await page.evaluate(() => {
          const doc = (
            globalThis as {
              document?: {
                querySelectorAll: (s: string) => Iterable<{
                  getAttribute: (a: string) => string | null;
                  textContent?: string | null;
                  closest?: (sel: string) => unknown;
                }>;
              };
            }
          ).document;
          if (!doc) {
            return { links: [] as string[], components: [] as BrowserComponent[] };
          }
          const links: string[] = [];
          const components: BrowserComponent[] = [];
          let compIdx = 0;

          for (const el of doc.querySelectorAll('a[href]')) {
            const href = el.getAttribute('href');
            if (href) {
              links.push(href);
              if (components.length < 25) {
                compIdx += 1;
                components.push({
                  id: `pw-cmp-${compIdx}`,
                  kind: el.closest && el.closest('nav') ? 'nav' : 'link',
                  label: (el.textContent ?? href).trim().slice(0, 80) || 'link',
                  selector: `a[href="${href.replace(/"/g, '')}"]`,
                  targetHref: href,
                  triggersMutation: false,
                });
              }
            }
          }

          for (const form of doc.querySelectorAll('form')) {
            if (components.length < 35) {
              compIdx += 1;
              const idAttr = form.getAttribute('id');
              const actionAttr = form.getAttribute('action') ?? undefined;
              const methodAttr = (form.getAttribute('method') ?? 'GET').toUpperCase();
              components.push({
                id: `pw-cmp-${compIdx}`,
                kind: 'form',
                label: (form.getAttribute('aria-label') ?? idAttr ?? actionAttr ?? 'form').slice(
                  0,
                  80,
                ),
                selector: idAttr ? `form#${idAttr}` : 'form',
                ...(actionAttr ? { targetHref: actionAttr } : {}),
                triggersMutation: methodAttr !== 'GET' && methodAttr !== 'HEAD',
              });
            }
          }

          for (const input of doc.querySelectorAll('input[name], select[name], textarea[name]')) {
            if (components.length < 45) {
              compIdx += 1;
              const nameAttr = input.getAttribute('name') ?? `field-${compIdx}`;
              components.push({
                id: `pw-cmp-${compIdx}`,
                kind: 'input',
                label: (input.getAttribute('aria-label') ?? nameAttr).slice(0, 80),
                selector: `[name="${nameAttr.replace(/"/g, '')}"]`,
                triggersMutation: false,
              });
            }
          }

          for (const btn of doc.querySelectorAll('button')) {
            if (components.length < 55) {
              compIdx += 1;
              const typeAttr = (btn.getAttribute('type') ?? '').toLowerCase();
              components.push({
                id: `pw-cmp-${compIdx}`,
                kind: 'button',
                label: (btn.textContent ?? 'button').trim().slice(0, 80) || 'button',
                selector: 'button',
                triggersMutation:
                  typeAttr === 'submit' || Boolean(btn.closest && btn.closest('form')),
              });
            }
          }

          return { links, components };
        });

        const pageCallIds = networkCalls.slice(callStartIndex).map((c) => c.id);
        const redactedPageUrl = redactUrl(resolvedPageUrl).value;

        for (const comp of domSnapshot.components) {
          if (interIdx >= maxInteractions) {
            break;
          }
          interIdx += 1;
          if (comp.triggersMutation && readOnlyEnforced) {
            interactions.push({
              id: `pw-int-${interIdx}`,
              pageUrl: redactedPageUrl,
              action: 'submit_skipped_readonly',
              targetSelector: comp.selector,
              triggeredRequestIds: [],
              blockedByPolicy: true,
              timestamp: new Date().toISOString(),
            });
          } else {
            let resultingUrl: string | undefined;
            if (comp.targetHref) {
              try {
                resultingUrl = redactUrl(
                  new URL(comp.targetHref, resolvedPageUrl).toString(),
                ).value;
              } catch {
                resultingUrl = undefined;
              }
            }
            interactions.push({
              id: `pw-int-${interIdx}`,
              pageUrl: redactedPageUrl,
              action: comp.kind === 'form' ? 'submit' : comp.targetHref ? 'navigate' : 'click',
              targetSelector: comp.selector,
              ...(resultingUrl ? { resultingUrl } : {}),
              triggeredRequestIds: pageCallIds.slice(0, 1),
              blockedByPolicy: false,
              timestamp: new Date().toISOString(),
            });
          }
        }

        const resolvedLinks: string[] = [];
        for (const href of domSnapshot.links) {
          try {
            const full = new URL(href, resolvedPageUrl).toString();
            if (validateTargetUrlSafety(full, effectiveAllowedDomains).allowed) {
              resolvedLinks.push(new URL(full).pathname);
              if (!visited.has(full) && queue.length + visited.size < maxPages) {
                queue.push(full);
              }
            }
          } catch {
            // ignore invalid href
          }
        }

        pages.push({
          id: `pw-page-${pages.length + 1}`,
          url: redactedPageUrl,
          path: new URL(resolvedPageUrl).pathname,
          title,
          components: domSnapshot.components,
          outboundLinks: Array.from(new Set(resolvedLinks)),
          networkCallIds: pageCallIds,
          visitedAt: new Date().toISOString(),
        });
      }

      await Promise.allSettled(pendingResponseTasks);
    } finally {
      await browser.close();
    }

    const completedAt = new Date().toISOString();
    const traceId = `btrace-pw-${createHash('sha256')
      .update(`${request.applicationId}:${startedAt}`)
      .digest('hex')
      .slice(0, 8)}`;

    return BrowserExplorationTraceSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      traceId,
      applicationId: request.applicationId,
      environment: request.environment,
      engine: 'playwright',
      isDeterministicTestAdapter: false,
      readOnlyEnforced,
      startUrl: redactUrl(request.startUrl).value,
      pages,
      interactions,
      networkCalls,
      blockedUrls,
      redactedCount: totalRedacted,
      evidence: [
        EvidenceReferenceSchema.parse({
          id: `ev-${traceId}`,
          type: 'http_observation',
          source: 'browser:playwright',
          summary: `Playwright explored ${pages.length} pages, ${interactions.length} interactions, and ${networkCalls.length} network calls`,
          capturedAt: completedAt,
        }),
      ],
      startedAt,
      completedAt,
    });
  }
}

export function createBrowserExplorationAdapter(
  engine: BrowserExplorationEngine,
  policyEngine: PolicyEngine,
): BrowserExplorationAdapter {
  switch (engine) {
    case 'ego-lite':
      return new EgoLiteBrowserAdapter(policyEngine);
    case 'playwright':
      return new PlaywrightBrowserAdapter(policyEngine);
    case 'deterministic-local':
      return new DeterministicLocalBrowserAdapter(policyEngine);
  }
}
