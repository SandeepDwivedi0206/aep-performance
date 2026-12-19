import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_SUCCESS, runCli, runInteractiveTerminal } from '@ape/cli';
import { createApeRuntime } from '@ape/runtime';
import type { RuntimeEvent } from '@ape/shared';

interface TestServerHandle {
  readonly server: Server;
  readonly baseUrl: string;
  readonly mutatingHits: string[];
  close(): Promise<void>;
}

async function startLocalTestApp(): Promise<TestServerHandle> {
  const mutatingHits: string[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Demo Shop</title></head>
  <body>
    <a href="/products">Products</a>
    <form id="order-form" action="/api/orders" method="POST">
      <input name="itemId" type="text" required />
      <input name="quantity" type="number" required />
    </form>
    <script>
      fetch('/openapi.json');
      fetch('/api/items');
      fetch('/api/protected');
    </script>
  </body>
</html>`);
      return;
    }

    if (method === 'GET' && pathname === '/products') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>Products</title></head><body><h1>Catalog</h1></body></html>`,
      );
      return;
    }

    if (method === 'GET' && pathname === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Demo Shop API', version: '1.0.0' },
          components: {
            securitySchemes: {
              bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            },
          },
          paths: {
            '/api/items': {
              get: { summary: 'List items', responses: { '200': { description: 'OK' } } },
            },
            '/api/items/{id}': {
              get: { summary: 'Get item by ID', responses: { '200': { description: 'OK' } } },
            },
            '/api/protected': {
              get: {
                summary: 'Protected profile endpoint',
                security: [{ bearerAuth: [] }],
                responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized' } },
              },
            },
            '/api/orders': {
              post: {
                summary: 'Create order',
                security: [{ bearerAuth: [] }],
                responses: { '201': { description: 'Created' } },
              },
            },
          },
        }),
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/items') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 'item-101', name: 'Widget', price: 25 }] }));
      return;
    }

    if (method === 'GET' && pathname.startsWith('/api/items/')) {
      const id = pathname.slice('/api/items/'.length);
      if (id === 'item-101') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'item-101', name: 'Widget', price: 25 }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/protected') {
      const auth = req.headers['authorization'];
      if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: 'tester', roles: ['buyer'] }));
      } else {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer realm="demo-shop"',
          'set-cookie': 'shop_sid=sess_abc123; HttpOnly; Path=/',
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/orders') {
      mutatingHits.push(`${method} ${pathname}`);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ orderId: 'ord-9001', status: 'created' }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    mutatingHits,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

async function invokeCli(argv: string[], cwd: string) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd,
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

describe('Wave 3: Unified @ape/runtime, Interactive Terminal, and CLI Parity', () => {
  let testApp: TestServerHandle;
  let tempWorkspace: string;

  beforeAll(async () => {
    testApp = await startLocalTestApp();
  });

  afterAll(async () => {
    await testApp.close();
  });

  beforeEach(async () => {
    testApp.mutatingHits.length = 0;
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p10-w3-'));
  });

  afterEach(async () => {
    await rm(tempWorkspace, { recursive: true, force: true });
  });

  it('executes full createApeRuntime lifecycle (/app, /credentials, /explore, /auth-agent, /api-agent, /ape pause & resume, /report, /status, /cancel) with zero secret leaks', async () => {
    const events: RuntimeEvent[] = [];
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-w3-e2e',
      defaultExecutionMode: 'deterministic',
    });
    const unsubscribe = runtime.eventStream.subscribe((evt) => events.push(evt));

    const secretPassword = 'UltraSecretPassword_987654!';
    const secretToken = 'tok_secret_value_abcdef1234567890';

    try {
      // 1. Register app via /app add
      const appAddRes = await runtime.executeInput(
        `/app add demo-shop --url ${testApp.baseUrl} --name "Demo Shop" --env local`,
      );
      expect(appAddRes.status).toBe('completed');

      // 2. Configure credentials via /credentials configure -> vault only, never in history/memory
      const credCfgRes = await runtime.executeInput(
        `/credentials configure shop-creds --app demo-shop --method bearer_token --username tester --password ${secretPassword} --token ${secretToken}`,
      );
      expect(credCfgRes.status).toBe('completed');

      // Verify /credentials check reports availability without exposing raw secrets
      const credCheckRes = await runtime.executeInput('/credentials check shop-creds');
      expect(credCheckRes.status).toBe('completed');
      const credCheckRendered = runtime.outputRenderer.renderCommandResult(credCheckRes, 'json');
      expect(credCheckRendered).not.toContain(secretPassword);
      expect(credCheckRendered).not.toContain(secretToken);

      // Verify session file on disk NEVER contains raw secrets
      const sessionRaw = await readFile(
        runtime.sessionManager.getSessionFilePath('sess-w3-e2e'),
        'utf8',
      );
      expect(sessionRaw).not.toContain(secretPassword);
      expect(sessionRaw).not.toContain(secretToken);

      // 3. Run /explore against live local HTTP app (read-only)
      const exploreRes = await runtime.executeInput('/explore');
      expect(exploreRes.status).toBe('completed');
      expect(exploreRes.orchestrationId).toBeTruthy();
      expect(testApp.mutatingHits).toHaveLength(0);

      // 4. Run /auth-agent
      const authRes = await runtime.executeInput('/auth-agent');
      expect(authRes.status).toBe('completed');
      const authJson = runtime.outputRenderer.renderCommandResult(authRes, 'json');
      expect(authJson).not.toContain(secretPassword);
      expect(authJson).not.toContain(secretToken);

      // 5. Run /api-agent (8-category verification; mutating POST /api/orders must remain blocked)
      const apiRes = await runtime.executeInput('/api-agent');
      expect(apiRes.status).toBe('completed');
      expect(testApp.mutatingHits).toHaveLength(0);

      // 6. Run /ape without approval -> pauses fail-closed at load-execution with durable checkpoints
      const apePausedRes = await runtime.executeInput('/ape Full performance assessment');
      expect(apePausedRes.status).toBe('needs_approval');
      const apeOrchId = apePausedRes.orchestrationId;
      expect(apeOrchId).toBeTruthy();
      if (!apeOrchId) throw new Error('Expected orchestrationId for paused /ape run');

      // 7. Resume paused orchestration with explicit operator approval -> completes execution, analysis & report
      const resumed = await runtime.facade.resumeOrchestration(
        apeOrchId,
        { approvedBy: 'perf-lead' },
        'sess-w3-e2e',
      );
      expect(resumed.orchestration.status).toBe('completed');
      expect(resumed.execution.completedTaskIds.length).toBe(resumed.tasks.length);

      // 8. Run /report -> persists JSON + Markdown consolidated report
      const reportRes = await runtime.executeInput('/report');
      expect(reportRes.status).toBe('completed');
      const jsonReportStat = await stat(
        join(tempWorkspace, 'artifacts', 'demo-shop', 'reports', 'consolidated-report.json'),
      );
      const mdReportStat = await stat(
        join(tempWorkspace, 'artifacts', 'demo-shop', 'reports', 'consolidated-report.md'),
      );
      expect(jsonReportStat.isFile()).toBe(true);
      expect(mdReportStat.isFile()).toBe(true);

      // 9. Run /status
      const statusRes = await runtime.executeInput('/status');
      expect(statusRes.status).toBe('completed');
      expect(statusRes.data?.['activeApplication']).toMatchObject({ id: 'demo-shop' });
      expect(statusRes.data?.['planView']).toBeTruthy();

      // 10. Pause a load test and cancel it cleanly via /cancel
      const loadPaused = await runtime.executeInput('/load-agent --vus 5 --duration 10s');
      expect(loadPaused.status).toBe('needs_approval');
      const loadOrchId = loadPaused.orchestrationId;
      expect(loadOrchId).toBeTruthy();
      if (!loadOrchId) throw new Error('Expected orchestrationId for paused /load-agent run');

      const cancelRes = await runtime.executeInput(
        `/cancel ${loadOrchId} --reason "Operator aborted test"`,
      );
      expect(cancelRes.status).toBe('cancelled');
      expect(cancelRes.orchestrationId).toBe(loadPaused.orchestrationId);

      // Ensure live events were streamed and zero secrets leaked in any event
      expect(events.length).toBeGreaterThan(5);
      const serializedEvents = JSON.stringify(events);
      expect(serializedEvents).not.toContain(secretPassword);
      expect(serializedEvents).not.toContain(secretToken);
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  }, 60_000);

  it('runs interactive terminal end-to-end over PassThrough streams (/help, /app add, /status, NL command, /exit)', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = '';
    output.on('data', (chunk: Buffer | string) => {
      captured += chunk.toString();
    });

    const terminalPromise = runInteractiveTerminal({
      workspaceRoot: tempWorkspace,
      sessionId: 'sess-interactive-test',
      input,
      output,
    });

    input.write('/help\n');
    input.write(`/app add interactive-app --url ${testApp.baseUrl}\n`);
    input.write('/status\n');
    input.write('show current status\n');
    input.write('/exit\n');
    input.end();

    const result = await terminalPromise;
    expect(result.sessionId).toBe('sess-interactive-test');
    expect(result.exitReason).toBe('user_exit');
    expect(result.commandsExecuted).toBe(4);

    expect(captured).toContain('APE Interactive Terminal');
    expect(captured).toContain('APE Slash Commands (34)');
    expect(captured).toContain('ape(interactive-app)>');
    expect(captured).toContain('interactive-app');
    expect(captured).toContain('Goodbye.');
  });

  it('provides non-interactive CLI parity for ape exec, ape auth, ape verify-api, and ape consolidated-report in --json mode', async () => {
    // 1. ape exec /help --json --workspace <tmpDir>
    const execHelp = await invokeCli(
      ['exec', '/help', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(execHelp.code).toBe(EXIT_SUCCESS);
    const helpPayload = JSON.parse(execHelp.stdout) as {
      status: string;
      command: string;
      data: { count: number };
    };
    expect(helpPayload.status).toBe('completed');
    expect(helpPayload.command).toBe('/help');
    expect(helpPayload.data.count).toBe(34);

    // 2. Register app via existing CLI `ape app add` and verify `ape app select`
    const appAdd = await invokeCli(
      ['app', 'add', 'cli-shop', '--url', testApp.baseUrl, '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(appAdd.code).toBe(EXIT_SUCCESS);

    const appSelect = await invokeCli(
      ['app', 'select', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(appSelect.code).toBe(EXIT_SUCCESS);

    // 3. Run `ape exec "/explore --app cli-shop" --json`
    const execExplore = await invokeCli(
      ['exec', '/explore --app cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(execExplore.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(execExplore.stdout).status).toBe('completed');

    // 4. Run `ape auth analyze|inspect|validate cli-shop --json`
    const authAnalyze = await invokeCli(
      ['auth', 'analyze', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(authAnalyze.code).toBe(EXIT_SUCCESS);
    const analyzeData = JSON.parse(authAnalyze.stdout) as {
      status: string;
      profile: { applicationId: string; primaryMechanism: string };
    };
    expect(analyzeData.status).toBe('completed');
    expect(analyzeData.profile.applicationId).toBe('cli-shop');

    const authInspect = await invokeCli(
      ['auth', 'inspect', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(authInspect.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(authInspect.stdout).profile.applicationId).toBe('cli-shop');

    const authValidate = await invokeCli(
      ['auth', 'validate', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(authValidate.code).toBe(EXIT_SUCCESS);
    const validateData = JSON.parse(authValidate.stdout) as {
      valid: boolean;
      secretsClean: boolean;
    };
    expect(validateData.valid).toBe(true);
    expect(validateData.secretsClean).toBe(true);

    // 5. Run `ape verify-api cli-shop --json` and `ape consolidated-report cli-shop --json`
    const verifyRes = await invokeCli(
      ['verify-api', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(verifyRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(verifyRes.stdout).status).toBe('completed');

    const reportRes = await invokeCli(
      ['consolidated-report', 'cli-shop', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(reportRes.code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(reportRes.stdout).status).toBe('completed');
  });
});
