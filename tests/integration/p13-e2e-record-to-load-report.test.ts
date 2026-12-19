import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplicationRegistry, compileP13JMeterJmx, compileP13K6Script } from '@ape/integrations';
import { DEFAULT_SECURITY_POLICY, PolicyEngine } from '@ape/policy';
import { createApeRuntime } from '@ape/runtime';
import { ensureApeWorkspace } from '@ape/shared';

interface SyntheticPaymentRecord {
  transactionId: string;
  customerId: string;
  accountId: string;
  amount: number;
  currency: string;
  status: 'CREATED' | 'COMPLETED';
  verified: boolean;
  ownerSession: string;
}

const TEST_USERNAME = 'ape_pay_user';
const TEST_PASSWORD = 'SyntheticPayPass!2026';

/**
 * Local synthetic Customer Payment business application implementing:
 *   1. Interactive HTML UI (driven live by ego(lite) Chromium!)
 *   2. Per-VU CSRF token issuance & validation
 *   3. Per-VU Login -> Session Cookie + JWT Access Token + Refresh Token
 *   4. Customer Search -> dynamic customerId & accountId
 *   5. Customer Details -> GET /api/customers/:customerId
 *   6. Create Payment -> POST /api/payments -> dynamic transactionId
 *   7. Submit Payment -> POST /api/payments/:transactionId/submit -> status=COMPLETED
 *   8. Verify Business State -> GET /api/payments/:transactionId -> verified=true
 */
function startCustomerPaymentApp(): Promise<{
  server: Server;
  baseUrl: string;
  getStats: () => {
    distinctSessions: number;
    completedPayments: number;
    totalAuthenticatedCalls: number;
  };
}> {
  return new Promise((resolve) => {
    const csrfTokens = new Set<string>();
    const sessions = new Map<
      string,
      { username: string; accessToken: string; csrfToken: string }
    >();
    const payments = new Map<string, SyntheticPaymentRecord>();
    let totalAuthenticatedCalls = 0;

    const parseCookies = (header: string | undefined): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!header) return out;
      for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      }
      return out;
    };

    const verifySessionAndJwt = (
      reqHeaders: Record<string, string | string[] | undefined>,
    ): { ok: boolean; sessionId?: string; reason?: string } => {
      const cookies = parseCookies(
        typeof reqHeaders['cookie'] === 'string' ? reqHeaders['cookie'] : undefined,
      );
      const sid = cookies['APE_SESSION'];
      if (!sid) return { ok: false, reason: 'Missing APE_SESSION cookie' };
      const sess = sessions.get(sid);
      if (!sess) return { ok: false, reason: 'Invalid APE_SESSION cookie' };
      const auth =
        typeof reqHeaders['authorization'] === 'string' ? reqHeaders['authorization'] : '';
      if (auth !== `Bearer ${sess.accessToken}`) {
        return { ok: false, reason: 'Invalid or missing Bearer JWT' };
      }
      const xSession =
        typeof reqHeaders['x-session-id'] === 'string' ? reqHeaders['x-session-id'] : '';
      if (xSession !== sid) {
        return { ok: false, reason: 'Invalid or missing x-session-id header' };
      }
      totalAuthenticatedCalls += 1;
      return { ok: true, sessionId: sid };
    };

    const htmlPage = `<!doctype html>
<html>
<head><title>APE Customer Payment Portal</title></head>
<body>
  <h1>Customer Payment Workflow</h1>
  <form id="login-form">
    <input id="username" name="username" type="text" />
    <input id="password" name="password" type="password" />
    <button id="btn-login" type="button">Sign In</button>
  </form>
  <div>
    <input id="search-input" type="text" value="Acme" />
    <button id="btn-search" type="button">Search Customer</button>
    <button id="btn-details" type="button">Open Customer Details</button>
    <button id="btn-create-payment" type="button">Create Payment</button>
    <button id="btn-submit-payment" type="button">Submit Payment</button>
    <button id="btn-verify-state" type="button">Verify Business State</button>
  </div>
  <pre id="status">READY</pre>
  <script>
    const state = { csrfToken: '', accessToken: '', sessionId: '', customerId: '', accountId: '', transactionId: '' };
    async function initCsrf() {
      const r = await fetch('/api/auth/csrf', { credentials: 'include' });
      const d = await r.json();
      state.csrfToken = d.csrfToken;
      document.getElementById('status').textContent = 'CSRF_READY';
    }
    initCsrf();

    document.getElementById('btn-login').addEventListener('click', async () => {
      const username = document.getElementById('username').value;
      const password = document.getElementById('password').value;
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-csrf-token': state.csrfToken },
        body: JSON.stringify({ username, password }),
      });
      const d = await r.json();
      state.accessToken = d.accessToken || '';
      state.sessionId = d.sessionId || '';
      document.getElementById('status').textContent = d.authenticated ? 'LOGGED_IN' : 'LOGIN_FAILED';
    });

    document.getElementById('btn-search').addEventListener('click', async () => {
      const q = document.getElementById('search-input').value || 'Acme';
      const r = await fetch('/api/customers?q=' + encodeURIComponent(q), {
        credentials: 'include',
        headers: { authorization: 'Bearer ' + state.accessToken, 'x-session-id': state.sessionId },
      });
      const d = await r.json();
      state.customerId = d.customers?.[0]?.customerId || '';
      state.accountId = d.customers?.[0]?.accountId || '';
      document.getElementById('status').textContent = 'FOUND:' + state.customerId;
    });

    document.getElementById('btn-details').addEventListener('click', async () => {
      const r = await fetch('/api/customers/' + state.customerId, {
        credentials: 'include',
        headers: { authorization: 'Bearer ' + state.accessToken, 'x-session-id': state.sessionId },
      });
      const d = await r.json();
      state.accountId = d.accountId || state.accountId;
      document.getElementById('status').textContent = 'DETAILS:' + d.status;
    });

    document.getElementById('btn-create-payment').addEventListener('click', async () => {
      const r = await fetch('/api/payments', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + state.accessToken,
          'x-session-id': state.sessionId,
          'x-csrf-token': state.csrfToken,
        },
        body: JSON.stringify({
          customerId: state.customerId,
          accountId: state.accountId,
          amount: 125.5,
          currency: 'USD',
        }),
      });
      const d = await r.json();
      state.transactionId = d.transactionId || '';
      document.getElementById('status').textContent = 'CREATED:' + state.transactionId;
    });

    document.getElementById('btn-submit-payment').addEventListener('click', async () => {
      const r = await fetch('/api/payments/' + state.transactionId + '/submit', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + state.accessToken,
          'x-session-id': state.sessionId,
          'x-csrf-token': state.csrfToken,
        },
        body: JSON.stringify({ confirm: true }),
      });
      const d = await r.json();
      document.getElementById('status').textContent = 'SUBMITTED:' + d.status;
    });

    document.getElementById('btn-verify-state').addEventListener('click', async () => {
      const r = await fetch('/api/payments/' + state.transactionId, {
        credentials: 'include',
        headers: { authorization: 'Bearer ' + state.accessToken, 'x-session-id': state.sessionId },
      });
      const d = await r.json();
      document.getElementById('status').textContent = 'VERIFIED:' + d.status;
    });
  </script>
</body>
</html>`;

    const server = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyRaw = Buffer.concat(chunks).toString('utf8');

        if (req.method === 'GET' && urlObj.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage);
          return;
        }

        if (req.method === 'GET' && urlObj.pathname === '/api/auth/csrf') {
          const token = `csrf-${randomUUID().replace(/-/g, '')}`;
          csrfTokens.add(token);
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': `APE_CSRF=${token}; Path=/; SameSite=Lax`,
          });
          res.end(JSON.stringify({ csrfToken: token }));
          return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/api/auth/login') {
          const csrfHeader =
            typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
          if (!csrfTokens.has(csrfHeader)) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_csrf_token' }));
            return;
          }
          let parsed: { username?: string; password?: string } = {};
          try {
            parsed = JSON.parse(bodyRaw) as typeof parsed;
          } catch {
            // invalid json
          }
          if (parsed.username !== TEST_USERNAME || parsed.password !== TEST_PASSWORD) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_credentials' }));
            return;
          }
          const sid = `sid-${randomUUID().replace(/-/g, '')}`;
          const accessToken = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(sid).toString('base64url')}.sig${randomUUID().slice(0, 8)}`;
          const refreshToken = `ref-${randomUUID().replace(/-/g, '')}`;
          sessions.set(sid, { username: TEST_USERNAME, accessToken, csrfToken: csrfHeader });

          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': `APE_SESSION=${sid}; Path=/; HttpOnly; SameSite=Lax`,
          });
          res.end(
            JSON.stringify({
              authenticated: true,
              sessionId: sid,
              accessToken,
              refreshToken,
              tokenType: 'Bearer',
            }),
          );
          return;
        }

        if (req.method === 'GET' && urlObj.pathname === '/api/customers') {
          const check = verifySessionAndJwt(req.headers);
          if (!check.ok) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: check.reason }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              customers: [
                {
                  customerId: 'cust-1001',
                  name: 'Acme Payments Ltd',
                  accountId: 'acct-9001',
                },
              ],
            }),
          );
          return;
        }

        const custMatch = /^\/api\/customers\/([a-z0-9_-]+)$/i.exec(urlObj.pathname);
        if (req.method === 'GET' && custMatch) {
          const check = verifySessionAndJwt(req.headers);
          if (!check.ok) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: check.reason }));
            return;
          }
          const cid = custMatch[1] ?? '';
          if (cid !== 'cust-1001') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'customer_not_found' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              customerId: 'cust-1001',
              accountId: 'acct-9001',
              status: 'ACTIVE',
            }),
          );
          return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/api/payments') {
          const check = verifySessionAndJwt(req.headers);
          if (!check.ok || !check.sessionId) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: check.reason }));
            return;
          }
          const csrfHeader =
            typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
          const sess = sessions.get(check.sessionId);
          if (!sess || csrfHeader !== sess.csrfToken) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'csrf_mismatch' }));
            return;
          }
          const body = JSON.parse(bodyRaw || '{}') as {
            customerId?: string;
            accountId?: string;
            amount?: number;
            currency?: string;
          };
          if (body.customerId !== 'cust-1001' || body.accountId !== 'acct-9001') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_customer_or_account' }));
            return;
          }
          const txnId = `txn-${randomUUID().slice(0, 10)}`;
          const rec: SyntheticPaymentRecord = {
            transactionId: txnId,
            customerId: body.customerId,
            accountId: body.accountId,
            amount: Number(body.amount ?? 125.5),
            currency: String(body.currency ?? 'USD'),
            status: 'CREATED',
            verified: false,
            ownerSession: check.sessionId,
          };
          payments.set(txnId, rec);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              transactionId: rec.transactionId,
              customerId: rec.customerId,
              accountId: rec.accountId,
              status: rec.status,
            }),
          );
          return;
        }

        const submitMatch = /^\/api\/payments\/([a-z0-9_-]+)\/submit$/i.exec(urlObj.pathname);
        if (req.method === 'POST' && submitMatch) {
          const check = verifySessionAndJwt(req.headers);
          if (!check.ok || !check.sessionId) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: check.reason }));
            return;
          }
          const rec = payments.get(submitMatch[1] ?? '');
          if (!rec || rec.ownerSession !== check.sessionId) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'transaction_not_found_or_session_isolated' }));
            return;
          }
          rec.status = 'COMPLETED';
          rec.verified = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              transactionId: rec.transactionId,
              status: rec.status,
              verified: rec.verified,
            }),
          );
          return;
        }

        const getPayMatch = /^\/api\/payments\/([a-z0-9_-]+)$/i.exec(urlObj.pathname);
        if (req.method === 'GET' && getPayMatch) {
          const check = verifySessionAndJwt(req.headers);
          if (!check.ok || !check.sessionId) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: check.reason }));
            return;
          }
          const rec = payments.get(getPayMatch[1] ?? '');
          if (!rec || rec.ownerSession !== check.sessionId) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'transaction_not_found' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              transactionId: rec.transactionId,
              customerId: rec.customerId,
              accountId: rec.accountId,
              status: rec.status,
              verified: rec.verified,
            }),
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        getStats: () => ({
          distinctSessions: sessions.size,
          completedPayments: Array.from(payments.values()).filter((p) => p.status === 'COMPLETED')
            .length,
          totalAuthenticatedCalls,
        }),
      });
    });
  });
}

describe('P13 End-to-End Acceptance: 20-Step Recording-to-Load-Report (Real ego(lite) + Real Apache JMeter 5.6.3)', () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getStats: () => {
    distinctSessions: number;
    completedPayments: number;
    totalAuthenticatedCalls: number;
  };

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ape-p13-e2e-'));
    await ensureApeWorkspace(tempDir);
    const app = await startCustomerPaymentApp();
    server = app.server;
    baseUrl = app.baseUrl;
    getStats = app.getStats;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  it('executes all 20 steps: ego(lite) live Chromium recording -> Journey IR -> 8-field Correlation -> Test Data -> JMeter/k6 Compile -> JMeter 5.6.3 1-VU Replay -> Approval Gate -> JMeter 5.6.3 Load -> Provenance Report', async () => {
    const ws = await ensureApeWorkspace(tempDir);
    const policyEngine = new PolicyEngine({
      ...DEFAULT_SECURITY_POLICY,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyByDefault: true,
    });

    // Step 1: Register authorized application
    const appRegistry = new ApplicationRegistry(tempDir, ws.config.applicationsDir);
    await appRegistry.registerApplication({
      id: 'customer-payments',
      name: 'Synthetic Customer Payment Portal',
      environment: 'local',
      baseUrl,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyExploration: false,
    });

    const runtime = await createApeRuntime({
      workspaceRoot: tempDir,
      mode: 'non_interactive',
      policyEngine,
      knownSecrets: [TEST_PASSWORD],
    });

    try {
      // Steps 2–16: Run dynamic Master Orchestrator pipeline up to load-test approval boundary
      // Driving the REAL local web UI in REAL ego(lite) Chromium!
      const pausedResult = await runtime.p13.runObjectivePipeline({
        objective:
          'Record the customer payment workflow, identify the required APIs and dynamic values, generate a JMeter script, validate it with one user, and prepare it for an approved load test.',
        applicationId: 'customer-payments',
        workflowName: 'Customer Payment Workflow',
        startUrl: `${baseUrl}/`,
        environment: 'local',
        allowedDomains: ['127.0.0.1', 'localhost'],
        preferredEngine: 'ego-lite',
        allowStateChanges: true,
        recordingApprovedBy: 'operator@ape.local',
        knownSecrets: [TEST_PASSWORD],
        compileK6Parity: true,
        executeLoadAfterReplay: false, // Step 16: MUST pause before load execution!
        workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 2, thinkTimeMs: 15 },
        runtimeProperties: {
          'ape.auth.username': TEST_USERNAME,
          'ape.auth.password': TEST_PASSWORD,
        },
        actions: [
          { actionType: 'navigate', label: 'Open Payment Portal', url: `${baseUrl}/`, waitMs: 350 },
          {
            actionType: 'fill',
            label: 'Enter Username',
            selector: '#username',
            value: TEST_USERNAME,
          },
          {
            actionType: 'fill',
            label: 'Enter Password',
            selector: '#password',
            value: TEST_PASSWORD,
            secretValue: true,
          },
          { actionType: 'click', label: 'Sign In', selector: '#btn-login', waitMs: 300 },
          { actionType: 'click', label: 'Search Customer', selector: '#btn-search', waitMs: 300 },
          {
            actionType: 'click',
            label: 'Open Customer Details',
            selector: '#btn-details',
            waitMs: 300,
          },
          {
            actionType: 'click',
            label: 'Create Payment',
            selector: '#btn-create-payment',
            waitMs: 300,
          },
          {
            actionType: 'click',
            label: 'Submit Payment',
            selector: '#btn-submit-payment',
            waitMs: 300,
          },
          {
            actionType: 'click',
            label: 'Verify Business State',
            selector: '#btn-verify-state',
            waitMs: 300,
          },
        ],
      });

      // Verify Step 16: Paused awaiting explicit operator load approval
      expect(
        pausedResult.status,
        `Blocked reason: ${pausedResult.blockedReason ?? 'none'} | diag=${JSON.stringify(pausedResult.replayReport?.diagnostics ?? [])} | replay=${JSON.stringify(pausedResult.replayReport?.failedRequests ?? [])} | steps=${pausedResult.journey.steps.map((s) => `${s.id}:${s.method}:${s.path}`).join(', ')}`,
      ).toBe('paused_for_approval');
      expect(pausedResult.planSummary.length).toBeGreaterThanOrEqual(7);

      // Verify Steps 2–5: Sanitized ego(lite) recording artifacts & checksums
      expect(pausedResult.recordingBundle.recording.engine).toBe('ego-lite');
      expect(pausedResult.recordingBundle.browserActions.length).toBe(9);
      expect(pausedResult.recordingBundle.networkRequests.length).toBeGreaterThanOrEqual(7);
      for (const f of pausedResult.recordingBundle.manifest.files) {
        const buf = await readFile(path.join(pausedResult.recordingBundle.artifactDir, f.fileName));
        expect(createHash('sha256').update(buf).digest('hex')).toBe(f.sha256);
        expect(buf.toString('utf8')).not.toContain(TEST_PASSWORD);
      }

      // Verify Steps 6–8: Canonical Journey IR v2.0.0 & deterministic validation
      expect(pausedResult.journey.irVersion).toBe('2.0.0');
      expect(pausedResult.journey.steps.length).toBe(7);
      expect(pausedResult.journeyValidation.valid).toBe(true);

      // Verify Steps 9–10: Dynamic correlations discovered (CSRF, JWT, session, customerId, accountId, transactionId)
      const corrCats = pausedResult.correlationPlan.rules.map((r) => r.category);
      expect(corrCats).toEqual(
        expect.arrayContaining([
          'csrf_token',
          'jwt_access_token',
          'session_id',
          'customer_id',
          'account_id',
          'transaction_id',
        ]),
      );

      // Verify Step 11: Test-data plan clean & secret-free
      expect(pausedResult.testDataPlan.secretsClean).toBe(true);
      expect(pausedResult.testDataPlan.collisionRiskDetected).toBe(false);
      expect(pausedResult.testDataPlan.datasetArtifacts.length).toBeGreaterThanOrEqual(1);
      for (const ds of pausedResult.testDataPlan.datasetArtifacts) {
        const csvText = await readFile(ds.filePath, 'utf8');
        expect(csvText).not.toContain(TEST_PASSWORD);
      }

      // Verify Steps 12–13: Deterministic JMeter JMX & k6 parity scripts compiled & secret-free
      const jmxScriptPath = pausedResult.jmeterCompile?.scriptPath ?? '';
      expect(jmxScriptPath).toBeTruthy();
      expect(pausedResult.k6Compile?.scriptPath).toBeTruthy();
      expect(pausedResult.jmeterCompile?.scriptContent).not.toContain(TEST_PASSWORD);
      expect(pausedResult.k6Compile?.scriptContent).not.toContain(TEST_PASSWORD);

      // Verify Steps 14–15: Real Apache JMeter 5.6.3 One-User Replay PASSED with business assertions!
      expect(pausedResult.replayReport?.passed).toBe(true);
      expect(pausedResult.replayReport?.engineVersion).toMatch(/5\.6\.3/);
      expect(pausedResult.replayReport?.authenticationPassed).toBe(true);
      expect(pausedResult.replayReport?.correlationValidationPassed).toBe(true);
      expect(pausedResult.replayReport?.stepOrderingValid).toBe(true);
      expect(pausedResult.replayReport?.assertionsPassed).toBe(true);
      expect(pausedResult.replayReport?.totalSteps).toBe(7);
      expect(pausedResult.replayReport?.passedSteps).toBe(7);

      // Step 16 negative verification: load execution MUST still throw without explicit approval
      await expect(
        runtime.p13.executeApprovedLoad({
          journey: pausedResult.journey,
          scriptPath: jmxScriptPath,
          replayReport: pausedResult.replayReport,
          workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 2 },
          explicitLoadApproval: false,
        }),
      ).rejects.toThrow(/approval/i);

      // Steps 17–19: Execute REAL Apache JMeter 5.6.3 controlled workload AFTER explicit approval!
      const loadRun = await runtime.p13.executeApprovedLoad({
        journey: pausedResult.journey,
        scriptPath: jmxScriptPath,
        replayReport: pausedResult.replayReport,
        workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 2, thinkTimeMs: 10 },
        explicitLoadApproval: true,
        approvedBy: 'perf-lead@ape.local',
        runtimeProperties: {
          'ape.auth.username': TEST_USERNAME,
          'ape.auth.password': TEST_PASSWORD,
        },
      });

      expect(loadRun.status).toBe('completed');
      expect(loadRun.engine).toBe('jmeter');
      expect(loadRun.engineVersion).toMatch(/5\.6\.3/);
      expect(loadRun.resultSummary?.totalRequests).toBe(42); // 3 VUs x 2 loops x 7 steps = 42
      expect(loadRun.resultSummary?.failedRequests).toBe(0);
      expect(loadRun.resultSummary?.errorRatePct).toBe(0);

      // Verify per-VU session isolation: 1 (ego) + 1 (replay) + 6 (3 VUs x 2 fresh iterations) = 8 distinct sessions & 8 completed payments!
      const stats = getStats();
      expect(stats.distinctSessions).toBeGreaterThanOrEqual(7);
      expect(stats.completedPayments).toBeGreaterThanOrEqual(7);

      // Step 20: Consolidated Report with 4-category provenance & verified SHA-256 checksums
      const finalReport = await runtime.p13.buildConsolidatedP13Report({
        applicationId: 'customer-payments',
        orchestrationId: pausedResult.orchestrationId,
        recordingBundle: pausedResult.recordingBundle,
        journey: pausedResult.journey,
        journeyValidation: pausedResult.journeyValidation,
        correlationPlan: pausedResult.correlationPlan,
        testDataPlan: pausedResult.testDataPlan,
        replayReport: pausedResult.replayReport,
        loadRun,
        knownSecrets: [TEST_PASSWORD],
      });

      expect(finalReport.report.recordingSummary).toBeDefined();
      expect(finalReport.report.testDataCoverage).toBeDefined();
      expect(finalReport.report.oneUserReplaySummary).toBeDefined();
      expect(finalReport.report.provenanceBreakdown?.recordedFacts.length).toBeGreaterThan(0);
      expect(finalReport.report.provenanceBreakdown?.aiInferences.length).toBeGreaterThan(0);
      expect(
        finalReport.report.provenanceBreakdown?.deterministicValidations.length,
      ).toBeGreaterThan(0);
      expect(
        finalReport.report.provenanceBreakdown?.actualExecutionEvidence.length,
      ).toBeGreaterThan(0);
      expect(finalReport.report.artifactChecksums.length).toBeGreaterThanOrEqual(7);

      const mdOnDisk = await readFile(finalReport.paths.markdownFilePath, 'utf8');
      expect(mdOnDisk).toContain('## 10d. Evidence Provenance Separation');
      expect(mdOnDisk).toContain('### Recorded Facts');
      expect(mdOnDisk).toContain('### AI-Generated Inferences');
      expect(mdOnDisk).toContain('### Deterministic Validation Results');
      expect(mdOnDisk).toContain('### Actual Execution Evidence');
      expect(mdOnDisk).not.toContain(TEST_PASSWORD);
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('Mandatory Negative E2E: detects missing auth prerequisite & unresolved dynamic producer on an intentionally incomplete journey and blocks compilation/load execution', async () => {
    const policyEngine = new PolicyEngine({
      ...DEFAULT_SECURITY_POLICY,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyByDefault: true,
    });

    const runtime = await createApeRuntime({
      workspaceRoot: tempDir,
      mode: 'non_interactive',
      policyEngine,
    });

    try {
      // Intentionally incomplete recording: calls POST /api/payments directly with Bearer token & unproduced customerId/accountId (NO login, NO CSRF, NO search!)
      const blockedResult = await runtime.p13.runObjectivePipeline({
        objective: 'Attempt to compile an intentionally incomplete payment journey',
        applicationId: 'customer-payments',
        workflowName: 'Incomplete Payment Journey',
        startUrl: `${baseUrl}/api/payments`,
        environment: 'local',
        allowedDomains: ['127.0.0.1', 'localhost'],
        preferredEngine: 'controlled-http-recorder',
        allowStateChanges: true,
        recordingApprovedBy: 'operator@ape.local',
        actions: [
          {
            actionType: 'api_trigger',
            label: 'Orphan Create Payment Without Login',
            url: '/api/payments',
            method: 'POST',
            contentType: 'application/json',
            headers: {
              authorization: 'Bearer orphan-jwt-without-login-step',
              'x-csrf-token': 'orphan-csrf-without-producer',
            },
            body: JSON.stringify({
              customerId: 'cust-9999',
              accountId: 'acct-9999',
              amount: 50,
              currency: 'USD',
            }),
          },
        ],
      });

      expect(blockedResult.status).toBe('blocked');
      expect(blockedResult.journeyValidation.valid).toBe(false);
      expect(blockedResult.journeyValidation.errors.map((e) => e.code)).toEqual(
        expect.arrayContaining(['MISSING_AUTH_PREREQUISITE', 'MISSING_CORRELATION_PRODUCER']),
      );
      expect(blockedResult.correlationPlan.blockedByUnapprovedCorrelations).toBe(true);
      expect(blockedResult.correlationPlan.unresolvedMandatoryValues.length).toBeGreaterThanOrEqual(
        2,
      );
      expect(blockedResult.jmeterCompile).toBeUndefined();
      expect(blockedResult.replayReport).toBeUndefined();
      expect(blockedResult.loadRun).toBeUndefined();

      // Direct compiler invocation MUST also hard-refuse!
      await expect(
        compileP13JMeterJmx({
          journey: blockedResult.journey,
          correlationPlan: blockedResult.correlationPlan,
          workload: { virtualUsers: 1, rampUpSeconds: 1, loops: 1 },
        }),
      ).rejects.toThrow(/invalid Canonical Journey IR/i);

      await expect(
        compileP13K6Script({
          journey: blockedResult.journey,
          correlationPlan: blockedResult.correlationPlan,
          workload: { virtualUsers: 1, rampUpSeconds: 1, loops: 1 },
        }),
      ).rejects.toThrow(/invalid Canonical Journey IR/i);
    } finally {
      await runtime.dispose();
    }
  });
});
