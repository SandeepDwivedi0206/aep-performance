import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ApplicationRegistry,
  DeterministicLocalBrowserAdapter,
  discoverFromOpenApiDocument,
} from '@ape/integrations';
import { PolicyEngine, detectUnredactedSecrets } from '@ape/policy';
import {
  ApiVerificationReportSchema,
  CURRENT_SCHEMA_VERSION,
  ConsolidatedPerformanceReportSchema,
  PerformanceAnalysisReportSchema,
  type ApiEndpoint,
} from '@ape/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiVerificationEngine,
  classifyEndpointRisk,
} from '../../packages/integrations/src/api-verification.js';
import {
  ConsolidatedReportBuilder,
  buildConsolidatedPerformanceReport,
  renderConsolidatedReportMarkdown,
} from '../../packages/integrations/src/consolidated-reporting.js';
import {
  ApplicationDiscoveryService,
  deduplicateDiscoveredEndpoints,
} from '../../packages/integrations/src/discovery-service.js';
import { LiveHttpExplorer } from '../../packages/integrations/src/live-http-explorer.js';

const TEST_BEARER_TOKEN = 'test-secret-token-p10-2b-987654321';

interface ServerCounters {
  postOrders: number;
  deleteOrders: number;
  getItems: number;
  getItemDetail: number;
  getSecure: number;
}

describe('P10 Wave 2B — Explore, Deduplicate, Verify (8 categories), and Consolidated Reporting', () => {
  let server: Server;
  let baseUrl: string;
  let tempWorkspace: string;
  const counters: ServerCounters = {
    postOrders: 0,
    deleteOrders: 0,
    getItems: 0,
    getItemDetail: 0,
    getSecure: 0,
  };

  const createdOrders = new Map<string, { id: string; itemId: string; quantity: number }>([
    ['ord-900', { id: 'ord-900', itemId: 'item-101', quantity: 1 }],
  ]);

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (method === 'GET' && path === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'APE_SESSION=super-secret-cookie-value-xyz; Path=/; HttpOnly; SameSite=Lax',
      });
      res.end(`<!doctype html>
<html>
  <head><title>APE Test Portal</title></head>
  <body>
    <nav>
      <a href="/items">Browse Items</a>
      <a href="/orders">Manage Orders</a>
    </nav>
    <script>
      fetch('/api/items');
      fetch('/api/secure');
    </script>
  </body>
</html>`);
      return;
    }

    if (method === 'GET' && path === '/items') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Items Catalog</title></head>
  <body>
    <a href="/">Home</a>
    <script>fetch('/api/items');</script>
  </body>
</html>`);
      return;
    }

    if (method === 'GET' && path === '/orders') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Orders Page</title></head>
  <body>
    <form id="create-order-form" action="/api/orders" method="POST">
      <input type="text" name="itemId" required />
      <input type="number" name="quantity" required />
      <input type="hidden" name="csrfToken" value="sample-csrf" />
      <button type="submit">Create Order</button>
    </form>
  </body>
</html>`);
      return;
    }

    if (method === 'GET' && path === '/api/items') {
      counters.getItems += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          items: [
            { id: 'item-101', name: 'Widget Alpha', price: 29.99 },
            { id: 'item-102', name: 'Gadget Beta', price: 49.5 },
          ],
          total: 2,
        }),
      );
      return;
    }

    if (method === 'GET' && path.startsWith('/api/items/')) {
      counters.getItemDetail += 1;
      const itemId = decodeURIComponent(path.slice('/api/items/'.length));
      if (itemId === 'item-101' || itemId === 'item-102') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: itemId, name: 'Widget Alpha', stock: 12 }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Item not found', itemId }));
      }
      return;
    }

    if (method === 'GET' && path === '/api/secure') {
      counters.getSecure += 1;
      const auth = req.headers.authorization;
      if (auth === `Bearer ${TEST_BEARER_TOKEN}`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: 'analyst-1', scope: 'read:perf' }));
      } else {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer realm="ape-test"',
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      return;
    }

    if (method === 'POST' && path === '/api/orders') {
      counters.postOrders += 1;
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}') as { itemId?: string; quantity?: number };
          const id = `ord-${Date.now()}`;
          const order = {
            id,
            itemId: parsed.itemId ?? 'item-101',
            quantity: parsed.quantity ?? 1,
          };
          createdOrders.set(id, order);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify(order));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
      });
      return;
    }

    if (method === 'DELETE' && path.startsWith('/api/orders/')) {
      counters.deleteOrders += 1;
      const orderId = decodeURIComponent(path.slice('/api/orders/'.length));
      if (createdOrders.has(orderId)) {
        createdOrders.delete(orderId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ deleted: true, orderId }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Order not found' }));
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  };

  beforeAll(async () => {
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p10-2b-'));
    server = createServer(handleRequest);
    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    await rm(tempWorkspace, { recursive: true, force: true });
  });

  beforeEach(() => {
    counters.postOrders = 0;
    counters.deleteOrders = 0;
    counters.getItems = 0;
    counters.getItemDetail = 0;
    counters.getSecure = 0;
    createdOrders.set('ord-900', { id: 'ord-900', itemId: 'item-101', quantity: 1 });
  });

  function makePolicy(): PolicyEngine {
    return new PolicyEngine({
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyByDefault: true,
    });
  }

  it('LiveHttpExplorer discovers pages, links, forms, and APIs strictly in read-only mode without invoking POST/DELETE', async () => {
    const policy = makePolicy();
    const explorer = new LiveHttpExplorer(policy);

    const result = await explorer.explore({
      applicationId: 'portal-app',
      environment: 'local',
      baseUrl,
      allowedDomains: ['127.0.0.1'],
      boundary: {
        maxPages: 10,
        maxDepth: 2,
        maxRequests: 25,
        readOnly: true,
        requestRateLimitRps: 100,
      },
      knownSecrets: ['super-secret-cookie-value-xyz'],
    });

    // Strict read-only invariant: zero mutating calls
    expect(counters.postOrders).toBe(0);
    expect(counters.deleteOrders).toBe(0);

    // Discovered HTML pages, forms, links, and APIs
    expect(result.coverage.pagesVisited).toBeGreaterThanOrEqual(3);
    expect(result.coverage.formsDiscovered).toBeGreaterThanOrEqual(1);
    expect(result.coverage.readOnlyEnforced).toBe(true);
    expect(
      result.trace.interactions.some(
        (i) => i.action === 'submit_skipped_readonly' && i.blockedByPolicy,
      ),
    ).toBe(true);

    const endpointKeys = result.endpoints.map((e) => `${e.method} ${e.normalizedPath}`);
    expect(endpointKeys).toContain('GET /api/items');
    expect(endpointKeys).toContain('GET /api/secure');
    expect(endpointKeys).toContain('POST /api/orders');

    // Every discovered endpoint starts as 'discovered' — never 'verified'
    for (const ep of result.endpoints) {
      expect(ep.verificationStatus).toBe('discovered');
    }

    // Auth observations captured Set-Cookie metadata & 401 WWW-Authenticate without raw secrets
    expect(result.authObservations.some((o) => o.status === 401)).toBe(true);
    expect(
      result.authObservations.some((o) =>
        o.setCookieMetadata.some((c) => c.name === 'APE_SESSION' && c.httpOnly),
      ),
    ).toBe(true);
    expect(
      detectUnredactedSecrets(JSON.stringify(result), ['super-secret-cookie-value-xyz']),
    ).toEqual([]);
  });

  it('deduplicates endpoints across LiveHttpExplorer + OpenAPI and keeps verificationStatus="discovered"', async () => {
    const policy = makePolicy();
    const explorer = new LiveHttpExplorer(policy);
    const liveRes = await explorer.explore({
      applicationId: 'portal-app',
      environment: 'local',
      baseUrl,
      boundary: { maxPages: 10, maxDepth: 2, maxRequests: 25, requestRateLimitRps: 100 },
    });

    const openApiSpec = {
      openapi: '3.0.3',
      info: { title: 'Portal API', version: '1.0.0' },
      paths: {
        '/api/items': {
          get: {
            summary: 'List items',
            responses: { '200': { description: 'OK', content: { 'application/json': {} } } },
          },
        },
        '/api/items/{id}': {
          get: {
            summary: 'Get item by ID',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' }, '404': { description: 'Not Found' } },
          },
        },
        '/api/secure': {
          get: {
            summary: 'Protected endpoint',
            security: [{ bearerAuth: [] }],
            responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized' } },
          },
        },
        '/api/orders': {
          post: {
            summary: 'Create order',
            responses: { '201': { description: 'Created' } },
          },
        },
        '/api/orders/{id}': {
          delete: {
            summary: 'Delete order',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'Deleted' } },
          },
        },
      },
    };

    const oa = discoverFromOpenApiDocument(openApiSpec, 'portal-openapi.json');
    const merged = deduplicateDiscoveredEndpoints([liveRes.endpoints, oa.endpoints]);

    // Deduplicated GET /api/items merges both 'browser' and 'openapi' sources
    const itemsEp = merged.find((e) => e.method === 'GET' && e.normalizedPath === '/api/items');
    expect(itemsEp).toBeDefined();
    expect(itemsEp?.sources).toContain('browser');
    expect(itemsEp?.sources).toContain('openapi');
    expect(itemsEp?.verificationStatus).toBe('discovered');
    expect(itemsEp?.riskClass).toBe('safe_read_only');

    // Risk classifications
    expect(
      classifyEndpointRisk({ method: 'GET', normalizedPath: '/api/items', path: '/api/items' }),
    ).toBe('safe_read_only');
    expect(
      classifyEndpointRisk({ method: 'POST', normalizedPath: '/api/orders', path: '/api/orders' }),
    ).toBe('mutating_state_change');
    expect(
      classifyEndpointRisk({
        method: 'DELETE',
        normalizedPath: '/api/orders/{id}',
        path: '/api/orders/{id}',
      }),
    ).toBe('destructive');
    expect(
      classifyEndpointRisk({
        method: 'POST',
        normalizedPath: '/api/auth/login',
        path: '/api/auth/login',
      }),
    ).toBe('sensitive_auth');

    // Never equate discovery with verification
    for (const ep of merged) {
      expect(ep.verificationStatus).toBe('discovered');
    }

    // Also verify end-to-end ApplicationDiscoveryService integration with LiveHttpExplorer + OpenAPI
    const specFile = join(tempWorkspace, 'portal-openapi.json');
    await writeFile(specFile, JSON.stringify(openApiSpec, null, 2), 'utf8');
    const registry = new ApplicationRegistry(tempWorkspace);
    await registry.registerApplication({
      id: 'portal-app',
      name: 'Portal Test App',
      description: 'Local HTTP test portal',
      baseUrl,
      environment: 'local',
      allowedDomains: ['127.0.0.1'],
      readOnlyExploration: true,
      tags: ['test'],
      openApiPath: 'portal-openapi.json',
    });

    const discoveryService = new ApplicationDiscoveryService({
      workspaceRoot: tempWorkspace,
      policyEngine: policy,
      appRegistry: registry,
    });
    const discResult = await discoveryService.runDiscovery({
      applicationId: 'portal-app',
      includeLiveHttpExploration: true,
      explorationBoundary: { maxPages: 10, maxDepth: 2, maxRequests: 25, requestRateLimitRps: 100 },
    });
    expect(discResult.liveExplorationCoverage?.pagesVisited).toBeGreaterThanOrEqual(3);
    expect(
      discResult.bundle.endpointInventory.endpoints.every(
        (e) => e.verificationStatus === 'discovered',
      ),
    ).toBe(true);
  });

  it('ApiVerificationEngine verifies 8 categories on safe GETs, chains dependencies, blocks unapproved mutations, and allows approved controlled mutations', async () => {
    const policy = makePolicy();
    const engine = new ApiVerificationEngine(policy);

    const endpoints: ApiEndpoint[] = discoverFromOpenApiDocument(
      {
        openapi: '3.0.3',
        info: { title: 'Portal API', version: '1.0.0' },
        paths: {
          '/api/items': {
            get: {
              summary: 'List items',
              responses: { '200': { description: 'OK', content: { 'application/json': {} } } },
            },
          },
          '/api/items/{id}': {
            get: {
              summary: 'Get item by ID',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              responses: { '200': { description: 'OK' } },
            },
          },
          '/api/secure': {
            get: {
              summary: 'Protected API',
              security: [{ bearerAuth: [] }],
              responses: { '200': { description: 'OK' } },
            },
          },
          '/api/orders': {
            post: {
              summary: 'Create order',
              responses: { '201': { description: 'Created' } },
            },
          },
          '/api/orders/{id}': {
            delete: {
              summary: 'Delete order',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              responses: { '200': { description: 'Deleted' } },
            },
          },
        },
      },
      'spec.json',
    ).endpoints;

    // Phase A: Default read-only mode (no approval) — safe GETs verified, POST/DELETE blocked!
    const readOnlyRun = await engine.verifyEndpoints({
      applicationId: 'portal-app',
      targetBaseUrl: baseUrl,
      endpoints,
      allowedDomains: ['127.0.0.1'],
      readOnlyMode: true,
      authHeaders: { authorization: `Bearer ${TEST_BEARER_TOKEN}` },
      knownSecrets: [TEST_BEARER_TOKEN],
      workspaceRoot: tempWorkspace,
    });

    const reportA = ApiVerificationReportSchema.parse(readOnlyRun.report);
    expect(reportA.summary.verified).toBe(3); // /api/items, /api/items/{id}, /api/secure
    expect(reportA.summary.blocked).toBe(2); // POST /api/orders, DELETE /api/orders/{id}
    expect(reportA.summary.failed).toBe(0);

    // Mutating endpoints were NEVER called on the server
    expect(counters.postOrders).toBe(0);
    expect(counters.deleteOrders).toBe(0);

    // Verify all 8 categories ran on /api/items/{id} including dependency chaining from /api/items
    const detailRes = reportA.results.find(
      (r) => r.method === 'GET' && r.normalizedPath === '/api/items/{id}',
    );
    expect(detailRes?.verificationStatus).toBe('verified');
    expect(detailRes?.checks.map((c) => c.category).sort()).toEqual([
      'authentication',
      'dependency',
      'error_handling',
      'http_status',
      'reachability',
      'read_only_functional',
      'required_parameters',
      'response_schema',
    ]);
    const depCheck = detailRes?.checks.find((c) => c.category === 'dependency');
    expect(depCheck?.status).toBe('passed');
    expect(depCheck?.detail).toContain('/api/items');
    expect(detailRes?.checks.find((c) => c.category === 'error_handling')?.status).toBe('passed');

    // Verify /api/secure passed authentication check (401 unauthenticated -> 200 authenticated)
    const secureRes = reportA.results.find(
      (r) => r.method === 'GET' && r.normalizedPath === '/api/secure',
    );
    expect(secureRes?.verificationStatus).toBe('verified');
    expect(secureRes?.authRequired).toBe(true);
    expect(secureRes?.checks.find((c) => c.category === 'authentication')?.detail).toContain('401');

    // Verify zero secrets leaked in persisted report file
    expect(readOnlyRun.reportFilePath).toBeDefined();
    const persistedJson = await readFile(readOnlyRun.reportFilePath ?? '', 'utf8');
    expect(detectUnredactedSecrets(persistedJson, [TEST_BEARER_TOKEN])).toEqual([]);

    // Phase B: Approved WITHOUT controlled test data -> marked requires_review (still never invoked blindly!)
    const noDataRun = await engine.verifyEndpoints({
      applicationId: 'portal-app',
      targetBaseUrl: baseUrl,
      endpoints: endpoints.filter((e) => e.method === 'POST' || e.method === 'DELETE'),
      allowedDomains: ['127.0.0.1'],
      readOnlyMode: false,
      approvedBy: 'qa-lead',
    });
    expect(noDataRun.report.summary.requiresReview).toBe(2);
    expect(counters.postOrders).toBe(0);
    expect(counters.deleteOrders).toBe(0);

    // Phase C: Approved WITH controlled test data -> executes guarded verification
    const approvedRun = await engine.verifyEndpoints({
      applicationId: 'portal-app',
      targetBaseUrl: baseUrl,
      endpoints: endpoints.filter((e) => e.method === 'POST' || e.method === 'DELETE'),
      allowedDomains: ['127.0.0.1'],
      readOnlyMode: false,
      approvedBy: 'qa-lead',
      mutatingTestData: {
        'POST /api/orders': {
          body: { itemId: 'item-101', quantity: 2 },
          expectedStatuses: [201],
        },
        'DELETE /api/orders/{id}': {
          pathParams: { id: 'ord-900' },
          expectedStatuses: [200],
        },
      },
    });
    expect(approvedRun.report.summary.verified).toBe(2);
    expect(counters.postOrders).toBe(1);
    expect(counters.deleteOrders).toBe(1);
  });

  it('ConsolidatedReportBuilder generates secret-free JSON and Markdown with strict epistemic separation', async () => {
    const now = new Date().toISOString();
    const perfAnalysis = PerformanceAnalysisReportSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      reportId: 'pa-p10-01',
      applicationId: 'portal-app',
      runId: 'run-p10-01',
      resultSummary: {
        totalRequests: 1200,
        failedRequests: 6,
        errorRatePct: 0.5,
        durationSeconds: 60,
        throughputRps: 20,
        minMs: 8,
        avgMs: 42,
        p50Ms: 35,
        p90Ms: 78,
        p95Ms: 112,
        p99Ms: 185,
        maxMs: 240,
        perEndpoint: [],
        slaEvaluation: {
          passed: true,
          violations: [],
          thresholds: { p95Ms: 500, p99Ms: 1000, maxErrorRatePct: 1, minThroughputRps: 5 },
        },
      },
      slaPassed: true,
      slaBreaches: [],
      bottlenecks: [],
      capacityEstimate: {
        observedThroughputRps: 20,
        estimatedMaxSustainableRps: 45,
        kneeOfCurveRps: 36,
        headroomPct: 125,
        saturationDetected: false,
        limitingFactor: 'database_connection_pool',
        confidence: 0.78,
      },
      anomalies: [],
      trends: [],
      forecast: {
        horizonRuns: 5,
        projectedP95Ms: 130,
        projectedErrorRatePct: 0.6,
        projectedThroughputRps: 22,
        confidence: 0.75,
        basis: 'linear_trend',
      },
      rca: {
        measuredFacts: [
          {
            id: 'fact-p95',
            statement: 'Observed p95 latency was 112ms at 20 RPS.',
            metric: 'p95_ms',
            value: 112,
            unit: 'ms',
            evidenceRef: 'run-p10-01',
          },
        ],
        statisticalInferences: [
          {
            id: 'inf-headroom',
            statement: 'Latency variance remains stable below 36 RPS.',
            method: 'percentile_dispersion',
            confidence: 0.82,
            supportingFactIds: ['fact-p95'],
          },
        ],
        hypotheses: [
          {
            id: 'hyp-pool',
            hypothesis: 'Tail latency at p99 may be influenced by DB pool queueing under burst.',
            status: 'unverified_hypothesis',
            confidence: 0.65,
            supportingFactIds: ['fact-p95'],
            supportingInferenceIds: ['inf-headroom'],
            verificationStepsRequired: ['Inspect DB connection pool wait metrics under load'],
          },
        ],
        recommendations: [
          {
            id: 'rec-pool',
            title: 'Monitor DB pool saturation',
            priority: 'medium',
            action: 'Instrument active/idle DB pool metrics during next staging stress test.',
            requiresHumanApproval: true,
            expectedImpact: 'Confirms or falsifies connection pool queueing hypothesis.',
            linkedHypothesisIds: ['hyp-pool'],
            evidenceRefs: ['run-p10-01'],
          },
        ],
      },
      evidence: [],
      generatedAt: now,
    });

    const apiVerificationReport = ApiVerificationReportSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      id: 'apiver-01',
      applicationId: 'portal-app',
      targetBaseUrl: baseUrl,
      readOnlyMode: true,
      summary: {
        totalEndpoints: 5,
        discovered: 0,
        verified: 3,
        failed: 0,
        blocked: 2,
        requiresReview: 0,
      },
      results: [],
      generatedAt: now,
    });

    const builder = new ConsolidatedReportBuilder(tempWorkspace);
    const { report, markdown, paths } = await builder.buildAndSave({
      applicationId: 'portal-app',
      orchestrationId: 'orch-p10-2b',
      apiVerificationReport,
      performanceAnalysis: perfAnalysis,
      knownSecrets: [TEST_BEARER_TOKEN],
    });

    const parsed = ConsolidatedPerformanceReportSchema.parse(report);
    expect(parsed.measuredFacts.length).toBeGreaterThan(0);
    expect(parsed.statisticalInferences.length).toBeGreaterThan(0);
    expect(parsed.rcaHypotheses.length).toBeGreaterThan(0);
    expect(parsed.recommendations.length).toBeGreaterThan(0);
    expect(parsed.limitations.length).toBeGreaterThan(0);
    expect(parsed.limitations.some((l) => l.includes('blocked by read-only policy'))).toBe(true);

    // Markdown sections preserve epistemic separation
    expect(markdown).toContain('## 11. Measured Facts');
    expect(markdown).toContain('## 12. Statistical Inferences');
    expect(markdown).toContain('## 13. Root Cause Analysis (RCA) Hypotheses');
    expect(markdown).toContain('## 14. Prioritized Recommendations');
    expect(markdown).toContain('## 15. Limitations & Coverage Gaps');

    // Persisted files exist and contain zero secrets
    const savedJson = await readFile(paths.jsonFilePath, 'utf8');
    const savedMd = await readFile(paths.markdownFilePath, 'utf8');
    expect(detectUnredactedSecrets(savedJson, [TEST_BEARER_TOKEN])).toEqual([]);
    expect(detectUnredactedSecrets(savedMd, [TEST_BEARER_TOKEN])).toEqual([]);

    // Also verify functional helpers directly
    const standalone = buildConsolidatedPerformanceReport({
      applicationId: 'portal-app',
      apiVerificationReport,
    });
    expect(renderConsolidatedReportMarkdown(standalone)).toContain('portal-app');
  });

  it('DeterministicLocalBrowserAdapter supports authenticated_app fixture mode with redaction', async () => {
    const policy = makePolicy();
    const adapter = new DeterministicLocalBrowserAdapter(policy);
    const trace = await adapter.explore({
      applicationId: 'portal-app',
      environment: 'local',
      startUrl: baseUrl,
      allowedDomains: ['127.0.0.1'],
      fixtureMode: 'authenticated_app',
    });

    expect(trace.pages.length).toBeGreaterThanOrEqual(4);
    expect(trace.networkCalls.some((c) => c.status === 401)).toBe(true);
    expect(trace.redactedCount).toBeGreaterThan(0);
    expect(detectUnredactedSecrets(JSON.stringify(trace))).toEqual([]);
  });
});
