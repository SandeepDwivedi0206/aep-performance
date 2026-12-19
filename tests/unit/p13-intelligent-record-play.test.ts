import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApplicationRegistry,
  IntelligentBrowserRecorder,
  LocalK6ExecutionAdapter,
  RecordingArtifactStore,
  assertLoadExecutionGateSatisfied,
  buildJourneyIRFromRecording,
  buildP13CorrelationPlan,
  buildP13TestDataPlan,
  classifyRecordedApiCategory,
  compileP13JMeterJmx,
  compileP13K6Script,
  validateP13CompiledJmx,
  validateP13JourneyIR,
} from '@ape/integrations';
import { ApeMcpServer } from '@ape/mcp';
import { DEFAULT_SECURITY_POLICY, PolicyEngine } from '@ape/policy';
import { AgentCommandRegistry, NaturalLanguageIntentParser, createApeRuntime } from '@ape/runtime';
import { ensureApeWorkspace, type OneUserReplayReport } from '@ape/shared';

function startFeatureTestServer(): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (urlObj.pathname === '/redirect-start') {
          res.writeHead(302, {
            location: '/redirect-final',
            'set-cookie': 'REDIR_SID=secret-redir-session-999; Path=/; HttpOnly',
          });
          res.end();
          return;
        }
        if (urlObj.pathname === '/redirect-final') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'OK', redirected: true }));
          return;
        }
        if (urlObj.pathname === '/api/auth/csrf') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'XSRF-TOKEN=super-secret-csrf-val-12345; Path=/; SameSite=Strict',
          });
          res.end(JSON.stringify({ csrfToken: 'super-secret-csrf-val-12345' }));
          return;
        }
        if (urlObj.pathname === '/api/auth/login' && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'APE_SESSION=secret-session-cookie-abcde; Path=/; HttpOnly',
          });
          res.end(
            JSON.stringify({
              authenticated: true,
              accessToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
              refreshToken: 'refresh-secret-token-xyz',
            }),
          );
          return;
        }
        if (urlObj.pathname === '/api/claims' && req.method === 'POST') {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              claimId: 'clm-778899',
              workflowRef: 'wf-ref-2026',
              status: 'OPEN',
              receivedBodyLen: bodyStr.length,
            }),
          );
          return;
        }
        if (urlObj.pathname === '/api/claims/clm-778899' && req.method === 'PUT') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ claimId: 'clm-778899', status: 'UPDATED' }));
          return;
        }
        if (urlObj.pathname === '/api/claims/clm-778899' && req.method === 'PATCH') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ claimId: 'clm-778899', status: 'APPROVED' }));
          return;
        }
        if (urlObj.pathname === '/api/claims/clm-778899' && req.method === 'DELETE') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ claimId: 'clm-778899', status: 'ARCHIVED' }));
          return;
        }
        if (urlObj.pathname === '/api/form-submit' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ received: true, contentType: req.headers['content-type'] }));
          return;
        }
        if (urlObj.pathname === '/api/large') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ payload: 'A'.repeat(2000) }));
          return;
        }
        if (urlObj.pathname === '/api/binary') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(Buffer.from([0x00, 0x01, 0x02, 0x03]));
          return;
        }
        if (urlObj.pathname === '/api/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: ping\n\n');
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('P13 Intelligent Record & Play — Unit & Component Verification', () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let policyEngine: PolicyEngine;
  let appRegistry: ApplicationRegistry;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ape-p13-unit-'));
    const ws = await ensureApeWorkspace(tempDir);
    const started = await startFeatureTestServer();
    server = started.server;
    baseUrl = started.baseUrl;

    policyEngine = new PolicyEngine({
      ...DEFAULT_SECURITY_POLICY,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyByDefault: true,
    });
    appRegistry = new ApplicationRegistry(tempDir, ws.config.applicationsDir);
    await appRegistry.registerApplication({
      id: 'claims-portal',
      name: 'Synthetic Claims Portal',
      environment: 'local',
      baseUrl,
      allowedDomains: ['127.0.0.1', 'localhost'],
      readOnlyExploration: false,
    });
    await appRegistry.registerApplication({
      id: 'prod-app',
      name: 'Forbidden Production App',
      environment: 'production',
      baseUrl,
      allowedDomains: ['127.0.0.1'],
      readOnlyExploration: true,
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enforces authorization, SSRF protection, production block, and non-overwrite on recordings (P13.1)', async () => {
    const recorder = new IntelligentBrowserRecorder(policyEngine);

    // Unregistered app blocked
    await expect(
      recorder.record({
        rootDir: tempDir,
        applicationId: 'unregistered-app',
        workflowName: 'Unauthorized',
        startUrl: baseUrl,
        preferredEngine: 'controlled-http-recorder',
        applicationRegistry: appRegistry,
      }),
    ).rejects.toThrow(/not registered/i);

    // Production app blocked
    await expect(
      recorder.record({
        rootDir: tempDir,
        applicationId: 'prod-app',
        workflowName: 'Prod Blocked',
        startUrl: baseUrl,
        preferredEngine: 'controlled-http-recorder',
        applicationRegistry: appRegistry,
      }),
    ).rejects.toThrow(/production/i);

    // SSRF metadata endpoint blocked
    await expect(
      recorder.record({
        rootDir: tempDir,
        applicationId: 'claims-portal',
        workflowName: 'SSRF Blocked',
        startUrl: 'http://169.254.169.254/latest/meta-data/',
        preferredEngine: 'controlled-http-recorder',
        applicationRegistry: appRegistry,
      }),
    ).rejects.toThrow();

    // State-changing recording without approval blocked
    await expect(
      recorder.record({
        rootDir: tempDir,
        applicationId: 'claims-portal',
        workflowName: 'Unapproved Mutation',
        startUrl: baseUrl,
        preferredEngine: 'controlled-http-recorder',
        capturePolicy: { allowStateChanges: true },
        applicationRegistry: appRegistry,
      }),
    ).rejects.toThrow(/approval/i);

    // Playwright fails closed cleanly when playwright npm package is absent (no fabrication)
    await expect(
      recorder.record({
        rootDir: tempDir,
        applicationId: 'claims-portal',
        workflowName: 'Playwright Check',
        startUrl: baseUrl,
        preferredEngine: 'playwright',
        applicationRegistry: appRegistry,
      }),
    ).rejects.toThrow(/playwright/i);
  });

  it('captures GET/POST/PUT/PATCH/DELETE, forms, redirects, cookies, redacts ALL secrets, enforces body size limits, and reports unsupported cases (P13.1)', async () => {
    const recorder = new IntelligentBrowserRecorder(policyEngine);
    const rawPassword = 'UltraSecretPassword!9988';
    const rawApiKey = ['sk', 'live', 'verysecretapikey987654321'].join('_');

    const bundle = await recorder.record({
      rootDir: tempDir,
      applicationId: 'claims-portal',
      recordingId: 'rec-full-methods',
      workflowName: 'Claims CRUD + Diagnostics',
      startUrl: `${baseUrl}/redirect-start`,
      preferredEngine: 'controlled-http-recorder',
      approvedBy: 'tester@ape.local',
      knownSecrets: [rawPassword, rawApiKey],
      applicationRegistry: appRegistry,
      capturePolicy: {
        allowStateChanges: true,
        maxRequestBodyBytes: 512,
        maxResponseBodyBytes: 256,
        redactSecrets: true,
      },
      actions: [
        { actionType: 'navigate', label: 'Start Redirect', url: '/redirect-start', method: 'GET' },
        { actionType: 'api_trigger', label: 'Fetch CSRF', url: '/api/auth/csrf', method: 'GET' },
        {
          actionType: 'submit',
          label: 'Login',
          url: '/api/auth/login',
          method: 'POST',
          contentType: 'application/json',
          headers: {
            'x-csrf-token': 'super-secret-csrf-val-12345',
            'x-api-key': rawApiKey,
          },
          body: JSON.stringify({ username: 'agent1', password: rawPassword }),
        },
        {
          actionType: 'submit',
          label: 'Form Submit',
          url: '/api/form-submit',
          method: 'POST',
          contentType: 'application/x-www-form-urlencoded',
          body: `user=agent1&password=${encodeURIComponent(rawPassword)}&note=hello`,
        },
        {
          actionType: 'api_trigger',
          label: 'Create Claim',
          url: '/api/claims',
          method: 'POST',
          contentType: 'application/json',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
            'x-csrf-token': 'super-secret-csrf-val-12345',
          },
          body: JSON.stringify({ policyNo: 'POL-42', amount: 500 }),
        },
        {
          actionType: 'api_trigger',
          label: 'Update Claim PUT',
          url: '/api/claims/clm-778899',
          method: 'PUT',
          contentType: 'application/json',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
          },
          body: JSON.stringify({ amount: 550 }),
        },
        {
          actionType: 'api_trigger',
          label: 'Approve Claim PATCH',
          url: '/api/claims/clm-778899',
          method: 'PATCH',
          contentType: 'application/json',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
          },
          body: JSON.stringify({ status: 'APPROVED' }),
        },
        {
          actionType: 'api_trigger',
          label: 'Archive Claim DELETE',
          url: '/api/claims/clm-778899',
          method: 'DELETE',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
          },
        },
        { actionType: 'api_trigger', label: 'Oversized Body', url: '/api/large', method: 'GET' },
        { actionType: 'api_trigger', label: 'Binary Payload', url: '/api/binary', method: 'GET' },
        { actionType: 'api_trigger', label: 'SSE Stream', url: '/api/events', method: 'GET' },
      ],
    });

    // Verify methods & redirects captured
    const methods = new Set(bundle.networkRequests.map((r) => r.method));
    expect(methods.has('GET')).toBe(true);
    expect(methods.has('POST')).toBe(true);
    expect(methods.has('PUT')).toBe(true);
    expect(methods.has('PATCH')).toBe(true);
    expect(methods.has('DELETE')).toBe(true);
    expect(bundle.diagnostics.redirectChainsCaptured).toBeGreaterThanOrEqual(1);

    // Verify size limit truncation & unsupported cases diagnostics
    expect(bundle.diagnostics.truncatedBodiesCount).toBeGreaterThanOrEqual(1);
    expect(bundle.diagnostics.verifiedComplete).toBe(false);
    const categories = bundle.diagnostics.unsupportedCases.map((u) => u.category);
    expect(categories).toContain('oversized_body');
    expect(categories).toContain('binary_payload');
    expect(categories).toContain('sse');

    // Verify all 6 files on disk + SHA-256 manifest + ZERO secret leakage
    for (const fileEntry of bundle.manifest.files) {
      const fullPath = path.join(bundle.artifactDir, fileEntry.fileName);
      const rawBuf = await readFile(fullPath);
      expect(createHash('sha256').update(rawBuf).digest('hex')).toBe(fileEntry.sha256);
      const text = rawBuf.toString('utf8');
      expect(text).not.toContain(rawPassword);
      expect(text).not.toContain(rawApiKey);
      expect(text).not.toContain('supersecretjwt');
      expect(text).not.toContain('super-secret-csrf-val-12345');
      expect(text).not.toContain('secret-session-cookie-abcde');
      expect(text).not.toContain('refresh-secret-token-xyz');
    }

    // Verify non-overwrite protection
    const store = new RecordingArtifactStore(tempDir);
    await expect(store.save(bundle)).rejects.toThrow(/already exists/i);
    const loaded = await store.load('claims-portal', 'rec-full-methods');
    expect(loaded.manifest.manifestSha256).toBe(bundle.manifest.manifestSha256);
  });

  it('builds Canonical Journey IR, models 8-field correlations with confidence/approval gating, validates Test-Data plans, and compiles deterministic JMeter + k6 parity scripts (P13.2-P13.8)', async () => {
    expect(classifyRecordedApiCategory('POST', '/api/auth/login', 'application/json')).toBe('auth');
    expect(classifyRecordedApiCategory('GET', '/api/claims', 'application/json')).toBe('query');
    expect(classifyRecordedApiCategory('POST', '/api/claims', 'application/json')).toBe('mutation');
    expect(classifyRecordedApiCategory('GET', '/assets/app.js')).toBe('static');

    const recorder = new IntelligentBrowserRecorder(policyEngine);
    const bundle = await recorder.record({
      rootDir: tempDir,
      applicationId: 'claims-portal',
      recordingId: 'rec-claims-flow',
      workflowName: 'Claims Lifecycle',
      startUrl: `${baseUrl}/api/auth/csrf`,
      preferredEngine: 'controlled-http-recorder',
      approvedBy: 'tester@ape.local',
      applicationRegistry: appRegistry,
      capturePolicy: { allowStateChanges: true },
      actions: [
        { actionType: 'api_trigger', label: 'Get CSRF', url: '/api/auth/csrf', method: 'GET' },
        {
          actionType: 'submit',
          label: 'Sign In',
          url: '/api/auth/login',
          method: 'POST',
          contentType: 'application/json',
          headers: { 'x-csrf-token': 'super-secret-csrf-val-12345' },
          body: JSON.stringify({ username: 'claims_user', password: 'SecretPassword!1' }),
        },
        {
          actionType: 'api_trigger',
          label: 'Create Claim',
          url: '/api/claims',
          method: 'POST',
          contentType: 'application/json',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
            'x-csrf-token': 'super-secret-csrf-val-12345',
          },
          body: JSON.stringify({ policyNo: 'POL-99', amount: 150 }),
        },
        {
          actionType: 'api_trigger',
          label: 'Approve Claim',
          url: '/api/claims/clm-778899',
          method: 'PATCH',
          contentType: 'application/json',
          headers: {
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.supersecretjwt',
          },
          body: JSON.stringify({ status: 'APPROVED' }),
        },
      ],
    });

    const journey = buildJourneyIRFromRecording(bundle);
    expect(journey.irVersion).toBe('2.0.0');
    expect(journey.recordingId).toBe('rec-claims-flow');
    expect(journey.sourceTraceability?.requestIds.length).toBe(4);
    expect(journey.steps.every((s) => (s.sourceTraceability?.requestIds.length ?? 0) === 1)).toBe(
      true,
    );

    const validation = validateP13JourneyIR(journey);
    expect(validation.valid).toBe(true);

    const corrPlan = buildP13CorrelationPlan(journey);
    expect(corrPlan.validated).toBe(true);
    const categories = corrPlan.rules.map((r) => r.category);
    expect(categories).toContain('csrf_token');
    expect(categories).toContain('jwt_access_token');
    expect(categories).toContain('session_id');
    expect(categories).toContain('claim_id');

    // Low-confidence correlation must be flagged pending_approval and block compilation until explicitly approved!
    const lowConfJourney = {
      ...journey,
      correlationCandidates: [
        ...(journey.correlationCandidates ?? []),
        {
          id: 'corr-low-conf-wf',
          variableName: 'ape_corr_uncertain_ref',
          category: 'workflow_ref' as const,
          producerStepId: journey.steps[2]?.id ?? 'step-3',
          producerLocation: 'json_body' as const,
          producerExpression: '$.workflowRef',
          consumerStepIds: [journey.steps[3]?.id ?? 'step-4'],
          consumerLocation: 'header' as const,
          extractionMethod: 'jsonpath' as const,
          replacementTemplate: '${ape_corr_uncertain_ref}',
          scope: 'transaction' as const,
          confidenceLevel: 'low' as const,
          confidenceScore: 0.42,
          highImpact: true,
          approvalState: 'pending_approval' as const,
          provenance: 'ai_inference' as const,
          sourceRequestIds: [bundle.networkRequests[2]?.id ?? 'req-3'],
          rationale: 'Low-confidence inferred header flow',
        },
      ],
    };
    const gatedPlan = buildP13CorrelationPlan(lowConfJourney);
    expect(gatedPlan.blockedByUnapprovedCorrelations).toBe(true);
    expect(gatedPlan.pendingApprovalRuleIds).toContain('corr-low-conf-wf');
    await expect(
      compileP13JMeterJmx({
        journey: lowConfJourney,
        correlationPlan: gatedPlan,
        workload: { virtualUsers: 2, rampUpSeconds: 1, loops: 1 },
      }),
    ).rejects.toThrow(/unapproved correlations/i);

    // Explicit approval unlocks compilation
    const approvedPlan = buildP13CorrelationPlan(lowConfJourney, {
      approvedRuleIds: ['corr-low-conf-wf'],
      approvedBy: 'lead@ape.local',
    });
    expect(approvedPlan.blockedByUnapprovedCorrelations).toBe(false);

    // Test-Data collision & secret checks
    const collisionPlan = await buildP13TestDataPlan({
      rootDir: tempDir,
      journey,
      correlationPlan: corrPlan,
      virtualUsers: 5,
      businessRows: [
        { vuIndex: 1, paymentReference: 'dup-ref' },
        { vuIndex: 2, paymentReference: 'dup-ref' },
      ],
    });
    expect(collisionPlan.collisionRiskDetected).toBe(true);
    expect(collisionPlan.availabilityPassed).toBe(false);

    const secretColPlan = await buildP13TestDataPlan({
      rootDir: tempDir,
      journey,
      correlationPlan: corrPlan,
      virtualUsers: 2,
      businessRows: [
        { vuIndex: 1, password: 'NeverAllowThisInCsv' },
        { vuIndex: 2, password: 'NeverAllowThisInCsv2' },
      ],
    });
    expect(secretColPlan.secretsClean).toBe(false);

    const cleanDataPlan = await buildP13TestDataPlan({
      rootDir: tempDir,
      journey,
      correlationPlan: corrPlan,
      virtualUsers: 3,
    });
    expect(cleanDataPlan.secretsClean).toBe(true);
    expect(cleanDataPlan.collisionRiskDetected).toBe(false);
    expect(cleanDataPlan.bindings.map((b) => b.classification)).toEqual(
      expect.arrayContaining([
        'static_config',
        'authentication',
        'business_test_data',
        'runtime_generated',
      ]),
    );

    // Deterministic JMeter JMX compilation (byte-identical across runs)
    const jmx1 = await compileP13JMeterJmx({
      journey,
      correlationPlan: corrPlan,
      testDataPlan: cleanDataPlan,
      workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 1 },
    });
    const jmx2 = await compileP13JMeterJmx({
      journey,
      correlationPlan: corrPlan,
      testDataPlan: cleanDataPlan,
      workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 1 },
    });
    expect(jmx1.scriptSha256).toBe(jmx2.scriptSha256);
    expect(jmx1.scriptContent).toBe(jmx2.scriptContent);
    expect(validateP13CompiledJmx(jmx1.scriptContent).valid).toBe(true);
    expect(jmx1.scriptContent).toContain('<TransactionController ');
    expect(jmx1.scriptContent).toContain('<HTTPSamplerProxy ');
    expect(jmx1.scriptContent).toContain('<CookieManager ');
    expect(jmx1.scriptContent).toContain('<HeaderManager ');
    expect(jmx1.scriptContent).toContain('<JSONPostProcessor ');
    expect(jmx1.scriptContent).toContain('<RegexExtractor ');
    expect(jmx1.scriptContent).toContain('<CSVDataSet ');
    expect(jmx1.scriptContent).toContain('<UniformRandomTimer ');
    expect(jmx1.scriptContent).toContain('<ResponseAssertion ');
    expect(jmx1.scriptContent).toContain('<JSONPathAssertion ');
    expect(jmx1.scriptContent).toContain('APE-TRACE stepId=');

    // k6 compiler parity (same Journey IR + byte-identical + fail-closed when k6 absent)
    const k6_1 = await compileP13K6Script({
      journey,
      correlationPlan: corrPlan,
      testDataPlan: cleanDataPlan,
      workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 1 },
    });
    const k6_2 = await compileP13K6Script({
      journey,
      correlationPlan: corrPlan,
      testDataPlan: cleanDataPlan,
      workload: { virtualUsers: 3, rampUpSeconds: 1, loops: 1 },
    });
    expect(k6_1.scriptSha256).toBe(k6_2.scriptSha256);
    expect(k6_1.scriptContent).toContain("import http from 'k6/http';");
    expect(k6_1.scriptContent).toContain('group(');
    expect(k6_1.scriptContent).toContain('__ENV.APE_AUTH_PASSWORD');
    expect(k6_1.scriptContent).toContain('APE-TRACE stepId=');

    const k6Adapter = new LocalK6ExecutionAdapter('k6-nonexistent-binary-check');
    await expect(
      k6Adapter.execute({
        runId: 'run-k6-check',
        applicationId: 'pay-app',
        engine: 'k6',
        scriptPath: path.join(tempDir, 'missing.js'),
        runArtifactsDir: tempDir,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();

    // Hard Load Execution Gate enforcement (P13.7)
    expect(() =>
      assertLoadExecutionGateSatisfied({
        scriptSha256: jmx1.scriptSha256,
        explicitLoadApproval: true,
        approvedBy: 'lead@ape.local',
      }),
    ).toThrow(/one-user replay/i);

    const mockPassingReplay: OneUserReplayReport = {
      schemaVersion: '1.0.0',
      replayId: 'replay-1',
      applicationId: 'claims-portal',
      journeyId: journey.id,
      scriptPath: 'plan.jmx',
      scriptSha256: jmx1.scriptSha256,
      engine: 'jmeter',
      passed: true,
      authorizationVerified: true,
      authenticationPassed: true,
      correlationValidationPassed: true,
      stepOrderingValid: true,
      assertionsPassed: true,
      totalSteps: 4,
      passedSteps: 4,
      failedSteps: 0,
      failedRequests: [],
      stepResults: [],
      unresolvedPlaceholders: [],
      diagnostics: [],
      executedAt: new Date().toISOString(),
      durationMs: 120,
    };

    // Blocked without explicit approval even if replay passed
    expect(() =>
      assertLoadExecutionGateSatisfied({
        replayReport: mockPassingReplay,
        scriptSha256: jmx1.scriptSha256,
        explicitLoadApproval: false,
      }),
    ).toThrow(/approval/i);

    // Blocked if script SHA-256 changed after replay
    expect(() =>
      assertLoadExecutionGateSatisfied({
        replayReport: mockPassingReplay,
        scriptSha256: 'a'.repeat(64),
        explicitLoadApproval: true,
        approvedBy: 'lead@ape.local',
      }),
    ).toThrow(/does not match/i);

    // Passes ONLY when both replay passed for exact SHA-256 AND explicit approval granted
    expect(() =>
      assertLoadExecutionGateSatisfied({
        replayReport: mockPassingReplay,
        scriptSha256: jmx1.scriptSha256,
        explicitLoadApproval: true,
        approvedBy: 'lead@ape.local',
      }),
    ).not.toThrow();
  });

  it('registers all 10 P13 CLI commands, parses natural-language recording objectives, and routes @ape/mcp through @ape/runtime (P13.9 & P13.10)', async () => {
    const registry = new AgentCommandRegistry();
    const requiredP13Commands = [
      '/ape-record',
      '/ape-explore',
      '/ape-journey',
      '/ape-correlate',
      '/ape-data',
      '/ape-compile',
      '/ape-replay',
      '/ape-load',
      '/ape-analyze',
      '/ape-report',
    ];
    for (const cmd of requiredP13Commands) {
      expect(registry.has(cmd), `Missing P13 command ${cmd}`).toBe(true);
    }

    const parser = new NaturalLanguageIntentParser(registry);
    const nlParsed = parser.parse(
      'Record the customer payment workflow, identify the required APIs and dynamic values, generate a JMeter script, validate it with one user, and prepare it for an approved load test.',
    );
    expect(nlParsed.kind).toBe('natural_language');
    expect(nlParsed.resolvedCommand).toBe('/ape-record');

    // Verify @ape/mcp JSON-RPC 2.0 server delegates to @ape/runtime
    const runtime = await createApeRuntime({
      workspaceRoot: tempDir,
      mode: 'non_interactive',
      policyEngine,
    });
    const mcp = new ApeMcpServer(tempDir, runtime);
    try {
      const initRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      expect(initRes.result).toMatchObject({ serverInfo: { name: '@ape/mcp' } });

      const listRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const tools = (listRes.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(tools).toEqual(
        expect.arrayContaining([
          'ape_record',
          'ape_explore',
          'ape_journey',
          'ape_correlate',
          'ape_data',
          'ape_compile',
          'ape_replay',
          'ape_load',
          'ape_analyze',
          'ape_report',
          'ape_objective',
        ]),
      );

      const recCall = await mcp.callTool('ape_record', {
        applicationId: 'claims-portal',
        workflowName: 'MCP Delegated Recording',
        startUrl: `${baseUrl}/api/auth/csrf`,
        engine: 'controlled-http-recorder',
      });
      expect(recCall.isError).toBeUndefined();
      expect((recCall.data as { recordingId: string }).recordingId).toMatch(/^rec-claims-portal-/);
    } finally {
      await mcp.dispose();
    }
  });
});
