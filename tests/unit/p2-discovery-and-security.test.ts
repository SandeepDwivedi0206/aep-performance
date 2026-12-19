import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ApplicationRegistry,
  DeterministicLocalBrowserAdapter,
  EgoLiteBrowserAdapter,
  PlaywrightBrowserAdapter,
  buildApplicationTopology,
  buildEndpointInventory,
  discoverFromOpenApiDocument,
  ingestHarDocument,
  scanSourceCodeIntelligence,
  synthesizeAuthFlowModel,
} from '@ape/integrations';
import {
  LocalSecretProvider,
  PolicyEngine,
  REDACTED_PLACEHOLDER,
  detectUnredactedSecrets,
  redactHeaders,
  redactSensitiveText,
  redactUrl,
  validateTargetUrlSafety,
} from '@ape/policy';
import { ApeError, PolicyViolationError, ValidationError } from '@ape/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('P2 Unit & Adversarial: Security Controls, Discovery Analyzers & Browser Exploration', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-p2-unit-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('SSRF adversarial guard: blocks cloud metadata, obfuscated IPs, private nets, non-HTTP schemes, and embedded credentials', () => {
    const allowed = ['localhost', '127.0.0.1', 'staging.acme.test', '169.254.169.254'];

    // Cloud metadata MUST NEVER be allowed even if someone puts it in allowedDomains
    expect(
      validateTargetUrlSafety('http://169.254.169.254/latest/meta-data/', allowed).allowed,
    ).toBe(false);
    expect(
      validateTargetUrlSafety('http://metadata.google.internal/computeMetadata/v1/', allowed)
        .allowed,
    ).toBe(false);
    expect(
      validateTargetUrlSafety('http://[::ffff:169.254.169.254]/latest/meta-data/', allowed).allowed,
    ).toBe(false);

    // Obfuscated IPv4 encodings must be rejected
    expect(validateTargetUrlSafety('http://0x7f000001/admin', allowed).allowed).toBe(false);
    expect(validateTargetUrlSafety('http://2130706433/admin', allowed).allowed).toBe(false);
    expect(validateTargetUrlSafety('http://0177.0.0.1/admin', allowed).allowed).toBe(false);

    // Private non-allowlisted IPs & bad schemes & embedded creds
    expect(validateTargetUrlSafety('http://10.0.0.5/internal', allowed).allowed).toBe(false);
    expect(validateTargetUrlSafety('http://192.168.1.10/router', allowed).allowed).toBe(false);
    expect(validateTargetUrlSafety('file:///etc/passwd', allowed).allowed).toBe(false);
    expect(validateTargetUrlSafety('javascript:alert(1)', allowed).allowed).toBe(false);
    expect(
      validateTargetUrlSafety('https://admin:hunter2@staging.acme.test/', allowed).allowed,
    ).toBe(false);

    // Legitimate allowlisted targets pass
    expect(validateTargetUrlSafety('http://localhost:3000/api/v1/health', allowed).allowed).toBe(
      true,
    );
    expect(validateTargetUrlSafety('https://staging.acme.test/catalog', allowed).allowed).toBe(
      true,
    );
  });

  it('Redacts sensitive headers, URL query params, JSON payloads, JWTs, and known secrets with zero leakage', async () => {
    const secretVal = 'super-secret-prod-token-987654321';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.sIgNaTuRe_123456';

    const h = redactHeaders({
      Authorization: `Bearer ${jwt}`,
      Cookie: 'session=abc123; theme=dark',
      'X-CSRF-Token': 'csrf-xyz',
      'Content-Type': 'application/json',
    });
    expect(h.value['Authorization']).toBe(REDACTED_PLACEHOLDER);
    expect(h.value['Cookie']).toBe(REDACTED_PLACEHOLDER);
    expect(h.value['X-CSRF-Token']).toBe(REDACTED_PLACEHOLDER);
    expect(h.value['Content-Type']).toBe('application/json');
    expect(h.redactedCount).toBe(3);

    const u = redactUrl(
      `https://staging.acme.test/callback?token=${secretVal}&page=2&api_key=k999`,
    );
    expect(u.value).not.toContain(secretVal);
    expect(u.value).not.toContain('k999');
    expect(u.value).toContain('page=2');

    const body = redactSensitiveText(
      JSON.stringify({ username: 'alice', password: 'MyPassword!1', note: `ref ${secretVal}` }),
      [secretVal],
    );
    expect(body.value).not.toContain('MyPassword!1');
    expect(body.value).not.toContain(secretVal);
    expect(detectUnredactedSecrets(body.value, [secretVal])).toHaveLength(0);

    // LocalSecretProvider resolves env and local vault without exposing raw values in preview
    await mkdir(join(tempDir, '.ape'), { recursive: true });
    await writeFile(
      join(tempDir, '.ape', '.secrets.local.json'),
      JSON.stringify({ APP_VAULT_KEY: 'vault-secret-val-xyz' }),
      'utf8',
    );
    const provider = new LocalSecretProvider(tempDir, { TEST_ENV_KEY: secretVal });
    const envHandle = await provider.resolveRef({
      name: 'api-token',
      source: 'env',
      key: 'TEST_ENV_KEY',
      required: true,
      description: '',
    });
    expect(envHandle.present).toBe(true);
    expect(envHandle.maskedPreview).not.toContain(secretVal);
    expect(envHandle.revealForTransportOnly()).toBe(secretVal);

    const vaultHandle = await provider.resolveRef({
      name: 'vault-token',
      source: 'local_vault_ref',
      key: 'APP_VAULT_KEY',
      required: true,
      description: '',
    });
    expect(vaultHandle.present).toBe(true);
    expect(vaultHandle.maskedPreview).not.toContain('vault-secret-val-xyz');
  });

  it('Discovers endpoints & auth schemes from OpenAPI 3.x and ingests HAR with SSRF filtering & redaction', () => {
    const openApi = discoverFromOpenApiDocument(
      {
        openapi: '3.0.3',
        info: { title: 'Shop API', version: '1.0.0' },
        servers: [{ url: 'http://localhost:4000' }],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
        security: [{ bearerAuth: [] }],
        paths: {
          '/api/v1/login': {
            post: {
              summary: 'Login',
              security: [],
              responses: { '200': { description: 'OK' } },
            },
          },
          '/api/v1/orders/{orderId}': {
            get: {
              summary: 'Get Order',
              parameters: [
                { name: 'orderId', in: 'path', required: true, schema: { type: 'string' } },
              ],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      },
      'specs/shop.json',
    );
    expect(openApi.endpoints).toHaveLength(2);
    expect(openApi.detectedAuthStrategies).toContain('bearer_jwt');

    const har = ingestHarDocument(
      {
        log: {
          version: '1.2',
          entries: [
            {
              startedDateTime: '2026-12-18T10:00:00.000Z',
              time: 40,
              request: {
                method: 'POST',
                url: 'http://localhost:4000/api/v1/login',
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                postData: {
                  text: JSON.stringify({ email: 'u@test', password: 'SecretPassword123' }),
                },
              },
              response: {
                status: 200,
                headers: [
                  { name: 'Content-Type', value: 'application/json' },
                  { name: 'Set-Cookie', value: 'sid=super-secret-cookie; HttpOnly' },
                ],
                content: { text: JSON.stringify({ access_token: 'tok-live-secret-999' }) },
              },
            },
            {
              startedDateTime: '2026-12-18T10:00:01.000Z',
              time: 22,
              request: {
                method: 'GET',
                url: 'http://localhost:4000/api/v1/orders/4242',
                headers: [
                  { name: 'Authorization', value: 'Bearer tok-live-secret-999' },
                  { name: 'X-CSRF-Token', value: 'csrf-999' },
                ],
              },
              response: {
                status: 200,
                headers: [{ name: 'Content-Type', value: 'application/json' }],
                content: { text: JSON.stringify({ id: 4242, status: 'paid' }) },
              },
            },
            {
              startedDateTime: '2026-12-18T10:00:02.000Z',
              time: 10,
              request: {
                method: 'GET',
                url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
                headers: [],
              },
              response: { status: 200, headers: [], content: { text: 'aws-creds' } },
            },
          ],
        },
      },
      { allowedDomains: ['localhost'], sourceRef: 'captures/session.har' },
    );

    expect(har.transactions).toHaveLength(2);
    expect(har.blockedUrls).toHaveLength(1);
    expect(har.redactedCount).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(har.transactions)).not.toContain('SecretPassword123');
    expect(JSON.stringify(har.transactions)).not.toContain('tok-live-secret-999');
    expect(JSON.stringify(har.transactions)).not.toContain('super-secret-cookie');
    expect(har.relationships.some((r) => r.relationshipType === 'auth_token_propagation')).toBe(
      true,
    );

    const inv = buildEndpointInventory({
      applicationId: 'shop-app',
      environment: 'local',
      baseUrl: 'http://localhost:4000',
      endpointLists: [openApi.endpoints, har.endpoints],
      discoveredFrom: ['openapi:specs/shop.json', 'har:captures/session.har'],
      evidence: [...openApi.evidence, ...har.evidence],
    });
    const auth = synthesizeAuthFlowModel({
      applicationId: 'shop-app',
      environment: 'local',
      endpoints: inv.endpoints,
      detectedStrategies: [...openApi.detectedAuthStrategies, ...har.detectedAuthStrategies],
      ...(har.csrfHeaderName ? { csrfHeaderName: har.csrfHeaderName } : {}),
      evidence: [...openApi.evidence, ...har.evidence],
    });
    expect(auth.primaryStrategy).toBe('bearer_jwt');
    expect(auth.csrfProtection.detected).toBe(true);

    const topo = buildApplicationTopology({
      applicationId: 'shop-app',
      environment: 'local',
      inventory: inv,
      authModel: auth,
      relationships: har.relationships,
      evidence: [...openApi.evidence, ...har.evidence],
    });
    expect(topo.nodes.length).toBeGreaterThanOrEqual(3);
    expect(topo.edges.length).toBeGreaterThanOrEqual(1);
  });

  it('Scans source code statically for routes and rejects workspace path traversal', async () => {
    const srcDir = join(tempDir, 'sample-src', 'app', 'api', 'items', '[id]');
    await mkdir(srcDir, { recursive: true });
    await writeFile(
      join(srcDir, 'route.ts'),
      'export async function GET() { return fetch("https://payments.partner.test/v1/charge"); }\nexport async function DELETE() { return null; }\n',
      'utf8',
    );
    await writeFile(
      join(tempDir, 'sample-src', 'server.ts'),
      'import { requireAuth } from "./auth";\napp.get("/api/v1/health", handler);\nrouter.post("/api/v1/checkout", requireAuth, handler);\n',
      'utf8',
    );

    const res = await scanSourceCodeIntelligence({
      workspaceRoot: tempDir,
      sourceRoot: 'sample-src',
    });
    expect(res.scannedFiles).toBe(2);
    expect(res.endpoints.length).toBeGreaterThanOrEqual(4);
    expect(res.externalHosts).toContain('payments.partner.test');
    expect(res.authMiddlewareDetected).toBe(true);

    await expect(
      scanSourceCodeIntelligence({
        workspaceRoot: tempDir,
        sourceRoot: '../../etc',
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('Enforces browser exploration read-only default, discovery bounds, SSRF blocking, and honest unavailable-adapter errors', async () => {
    const policy = new PolicyEngine({ allowedDomains: ['localhost'] });
    const det = new DeterministicLocalBrowserAdapter(policy);

    // Reject load-generation scale page counts
    await expect(
      det.explore({
        applicationId: 'shop',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
        maxPages: 100,
      }),
    ).rejects.toThrow(ValidationError);

    // Reject unapproved state changes
    await expect(
      det.explore({
        applicationId: 'shop',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
        allowStateChanges: true,
      }),
    ).rejects.toThrow(PolicyViolationError);

    // Run deterministic read-only exploration with an injected SSRF/mutation fixture call
    const trace = await det.explore({
      applicationId: 'shop',
      environment: 'local',
      startUrl: 'http://localhost:3000',
      allowedDomains: ['localhost'],
      fixturePages: [
        {
          path: '/',
          title: 'Home',
          components: [
            {
              id: 'cmp-del',
              kind: 'button',
              label: 'Delete Account',
              selector: 'button#delete',
              triggersMutation: true,
            },
          ],
          apiCalls: [
            {
              method: 'GET',
              url: 'http://localhost:3000/api/profile?token=secret-q',
              status: 200,
              durationMs: 25,
              requestHeaders: { Authorization: 'Bearer secret-hdr-val' },
            },
            {
              method: 'DELETE',
              url: 'http://localhost:3000/api/account',
              status: 204,
              durationMs: 12,
            },
            {
              method: 'GET',
              url: 'http://169.254.169.254/latest/meta-data/',
              status: 200,
              durationMs: 5,
            },
          ],
        },
      ],
    });

    expect(trace.isDeterministicTestAdapter).toBe(true);
    expect(trace.readOnlyEnforced).toBe(true);
    expect(trace.networkCalls).toHaveLength(1);
    expect(trace.blockedUrls).toHaveLength(2);
    expect(trace.interactions[0]?.action).toBe('submit_skipped_readonly');
    expect(JSON.stringify(trace)).not.toContain('secret-q');
    expect(JSON.stringify(trace)).not.toContain('secret-hdr-val');

    // Unavailable live adapters fail explicitly with INTEGRATION_UNAVAILABLE (never fabricate live data)
    const ego = new EgoLiteBrowserAdapter(policy, 'nonexistent-ego-binary-xyz');
    await expect(
      ego.explore({
        applicationId: 'shop',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
      }),
    ).rejects.toThrow(ApeError);

    const pw = new PlaywrightBrowserAdapter(policy);
    await expect(
      pw.explore({
        applicationId: 'shop',
        environment: 'local',
        startUrl: 'http://localhost:3000',
        allowedDomains: ['localhost'],
      }),
    ).rejects.toThrow(ApeError);

    // ApplicationRegistry blocks SSRF baseUrl at registration time
    const reg = new ApplicationRegistry(tempDir);
    await expect(
      reg.registerApplication({
        id: 'evil-app',
        name: 'Evil',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
      }),
    ).rejects.toThrow(PolicyViolationError);
  });
});
