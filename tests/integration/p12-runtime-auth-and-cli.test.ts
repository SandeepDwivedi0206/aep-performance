import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_SUCCESS, runCli } from '@ape/cli';
import { TamperEvidentAuditLogger } from '@ape/integrations';
import { createApeRuntime } from '@ape/runtime';
import { AgentTaskSchema, CURRENT_SCHEMA_VERSION } from '@ape/shared';
import {
  startSyntheticTargetApp,
  type SyntheticTargetAppHandle,
} from '../helpers/synthetic-target-app.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_DIST_BIN = join(REPO_ROOT, 'apps', 'cli', 'dist', 'bin.js');

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM') && attempt < 4) {
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function execCli(
  args: string[],
  workspaceRoot: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(args, {
    cwd: workspaceRoot,
    writeOut: (msg) => {
      stdout += msg;
    },
    writeErr: (msg) => {
      stderr += msg;
    },
  });
  return { stdout, stderr, exitCode };
}

describe('P12 Integration Regressions — Unified Runtime, Live Auth, /resume, Audit & Interactive EOF', () => {
  let targetApp: SyntheticTargetAppHandle;
  let tempWorkspace: string;

  beforeAll(async () => {
    targetApp = await startSyntheticTargetApp();
  });

  afterAll(async () => {
    await targetApp.close();
  });

  beforeEach(async () => {
    tempWorkspace = await mkdtemp(join(tmpdir(), 'ape-p12-int-'));
    await execCli(['init', '--json'], tempWorkspace);
  });

  afterEach(async () => {
    await removeDirWithRetry(tempWorkspace);
  });

  // ---------------------------------------------------------------------------
  // P11-F03: Single Unified CLI Runtime (No Deterministic Fallback)
  // ---------------------------------------------------------------------------
  it('P11-F03: CLI operational mode exposes ONLY live agents and fails closed if live agent is unavailable', async () => {
    // 1. Operational `ape agent list --json` lists ONLY live-* agents (zero deterministicTestAgent: true)
    const liveList = await execCli(
      ['agent', 'list', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(liveList.exitCode).toBe(EXIT_SUCCESS);
    const livePayload = JSON.parse(liveList.stdout) as {
      agents: Array<{
        id?: string;
        deterministicTestAgent?: boolean;
        definition?: { id: string; deterministicTestAgent?: boolean };
      }>;
    };
    const getId = (a: (typeof livePayload.agents)[number]) => a.definition?.id ?? a.id ?? '';
    const isDet = (a: (typeof livePayload.agents)[number]) =>
      a.definition?.deterministicTestAgent ?? a.deterministicTestAgent;

    expect(livePayload.agents.length).toBeGreaterThanOrEqual(8);
    expect(livePayload.agents.every((a) => getId(a).startsWith('live-'))).toBe(true);
    expect(livePayload.agents.every((a) => isDet(a) === false)).toBe(true);

    // 2. Explicit --test-mode exposes deterministic test agents ONLY when requested
    const testList = await execCli(
      ['agent', 'list', '--test-mode', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(testList.exitCode).toBe(EXIT_SUCCESS);
    const testPayload = JSON.parse(testList.stdout) as {
      agents: Array<{
        id?: string;
        deterministicTestAgent?: boolean;
        definition?: { id: string; deterministicTestAgent?: boolean };
      }>;
    };
    expect(testPayload.agents.some((a) => isDet(a) === true)).toBe(true);

    // 3. Fail-closed: if live agent is unavailable, AgentRegistry NEVER silently falls back to deterministicTestAgent
    const runtime = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-f03-failclosed',
      includeDeterministicTestAgents: true,
    });
    try {
      const liveTask = AgentTaskSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 'task-live-failclosed',
        orchestrationId: 'orch-failclosed',
        title: 'Live Discovery',
        description: 'Requires live runtime agent',
        requiredCapability: 'application-discovery',
        preferredSpecialization: 'live-runtime',
        status: 'pending',
        dependencies: [],
        inputs: {},
        timestamps: {
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      });
      // selectBestAgent MUST return undefined (never falling back to deterministicTestAgent=true stubs)
      expect(runtime.registry.selectBestAgent(liveTask)).toBeUndefined();
      expect(runtime.registry.getCapabilityAvailabilityStatus(liveTask)).toBe('none_capable');
    } finally {
      await runtime.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // P11-F04, P11-F03, P11-F12, P11-F13: /ape Pause & Resume via BOTH CLI Paths
  // ---------------------------------------------------------------------------
  it('P11-F03/F04/F12/F13: /ape pause & resume works via BOTH ape orchestrate resume and ape exec "/resume ..." with live agents and audit chain', async () => {
    const rt1 = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-f12-pause',
      defaultExecutionMode: 'deterministic',
    });

    let orchId1 = '';
    try {
      const addRes = await rt1.executeInput(
        `/app add synth-shop --url ${targetApp.baseUrl} --env local`,
      );
      expect(addRes.status).toBe('completed');

      const pausedRes = await rt1.executeInput(
        '/ape Assess checkout --engine k6 --execution-mode deterministic',
      );
      expect(pausedRes.status).toBe('needs_approval');
      expect(pausedRes.orchestrationId).toBeTruthy();
      orchId1 = pausedRes.orchestrationId ?? '';
    } finally {
      await rt1.dispose();
    }

    // Resume #1 via canonical `ape exec "/resume ... --approve --approved-by <op>" --json`
    const resumeExec = await execCli(
      [
        'exec',
        `/resume --orchestration-id ${orchId1} --approve --approved-by p12-operator`,
        '--execution-mode',
        'deterministic',
        '--json',
        '--workspace',
        tempWorkspace,
      ],
      tempWorkspace,
    );
    expect(resumeExec.exitCode).toBe(EXIT_SUCCESS);
    const resumeExecJson = JSON.parse(resumeExec.stdout) as {
      status: string;
      command: string;
      orchestrationId?: string;
    };
    expect(resumeExecJson.command).toBe('/resume');
    expect(resumeExecJson.status).toBe('completed');
    expect(resumeExecJson.orchestrationId).toBe(orchId1);

    // Verify all resumed tasks executed with live-* agents (zero deterministic fallback)
    const inspect1 = await execCli(
      ['orchestrate', 'inspect', orchId1, '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    expect(inspect1.exitCode).toBe(EXIT_SUCCESS);
    const inspectPayload1 = JSON.parse(inspect1.stdout) as {
      orchestration: { status: string };
      tasks: Array<{ assignedAgentId?: string; status: string }>;
    };
    expect(inspectPayload1.orchestration.status).toBe('completed');
    for (const t of inspectPayload1.tasks) {
      if (t.assignedAgentId) {
        expect(t.assignedAgentId.startsWith('live-')).toBe(true);
      }
    }

    // Pause #2 and resume via `ape orchestrate resume <id> --approve-all --approved-by <op>`
    const rt2 = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-f03-pause2',
      defaultExecutionMode: 'deterministic',
    });
    let orchId2 = '';
    try {
      await rt2.executeInput('/app select synth-shop');
      const paused2 = await rt2.executeInput(
        '/ape Second assessment --engine k6 --execution-mode deterministic',
      );
      expect(paused2.status).toBe('needs_approval');
      orchId2 = paused2.orchestrationId ?? '';
    } finally {
      await rt2.dispose();
    }

    const cliResume = await execCli(
      [
        'orchestrate',
        'resume',
        orchId2,
        '--approve-all',
        '--approved-by',
        'cli-lead',
        '--execution-mode',
        'deterministic',
        '--json',
        '--workspace',
        tempWorkspace,
      ],
      tempWorkspace,
    );
    expect(cliResume.exitCode).toBe(EXIT_SUCCESS);
    const cliResumePayload = JSON.parse(cliResume.stdout) as {
      orchestration: { status: string };
      tasks: Array<{ assignedAgentId?: string }>;
    };
    expect(cliResumePayload.orchestration.status).toBe('completed');
    for (const t of cliResumePayload.tasks) {
      if (t.assignedAgentId) {
        expect(t.assignedAgentId.startsWith('live-')).toBe(true);
      }
    }

    // Verify tamper-evident audit trail recorded real workflow events & passes `ape security verify`
    const auditLogger = new TamperEvidentAuditLogger(tempWorkspace);
    const auditCheck = await auditLogger.verifyChain();
    expect(auditCheck.valid).toBe(true);
    expect(auditCheck.entriesChecked).toBeGreaterThanOrEqual(4);

    // Provide workspace .gitignore protecting .ape/.secrets* and verify `ape security verify`
    await writeFile(join(tempWorkspace, '.gitignore'), '.ape/.secrets*\n', 'utf8');
    const secVerify = await execCli(
      ['security', 'verify', '--json', '--workspace', tempWorkspace],
      tempWorkspace,
    );
    const secPayload = JSON.parse(secVerify.stdout) as {
      verified: boolean;
      auditEntriesChecked: number;
      vault: { legacyPlaintextDetected: boolean };
    };
    expect(secPayload.verified).toBe(true);
    expect(secPayload.auditEntriesChecked).toBeGreaterThanOrEqual(4);
    expect(secPayload.vault.legacyPlaintextDetected).toBe(false);
  }, 60_000);

  // ---------------------------------------------------------------------------
  // P11-F05: Authenticated Live Discovery & API Verification E2E
  // ---------------------------------------------------------------------------
  it('P11-F05: live-discovery-agent and live-api-verification-agent inject TokenLifecycleManager auth headers, handle 401 refresh, and fail closed on invalid credentials', async () => {
    let protectedHitsWithAuth = 0;
    let protected401ThenRefresh = 0;
    let issuedTokenCount = 0;
    const authServer: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && urlObj.pathname === '/api/auth/login') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk.toString();
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { username?: string; password?: string };
          if (parsed.username === 'valid-user' && parsed.password === 'ValidPass_123!') {
            issuedTokenCount += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: `live_tok_v${issuedTokenCount}`,
                refresh_token: `live_ref_v${issuedTokenCount}`,
                expires_in: 300,
              }),
            );
          } else {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid credentials' }));
          }
        });
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/auth/refresh') {
        issuedTokenCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `live_tok_v${issuedTokenCount}`,
            refresh_token: `live_ref_v${issuedTokenCount}`,
            expires_in: 300,
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/openapi.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            openapi: '3.0.3',
            info: { title: 'Auth API', version: '1.0.0' },
            components: {
              securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
            },
            paths: {
              '/api/auth/login': { post: { responses: { '200': { description: 'OK' } } } },
              '/api/auth/refresh': { post: { responses: { '200': { description: 'OK' } } } },
              '/api/secret-data': {
                get: {
                  security: [{ bearerAuth: [] }],
                  responses: {
                    '200': { description: 'OK' },
                    '401': { description: 'Unauthorized' },
                  },
                },
              },
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/secret-data') {
        const auth = req.headers['authorization'] ?? '';
        // Trigger a single 401 refresh on first authenticated request to prove 401 refresh works!
        if (auth === 'Bearer live_tok_v1' && protected401ThenRefresh === 0) {
          protected401ThenRefresh += 1;
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer error="invalid_token"',
          });
          res.end(JSON.stringify({ error: 'Token expired' }));
          return;
        }
        if (typeof auth === 'string' && auth.startsWith('Bearer live_tok_v')) {
          protectedHitsWithAuth += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ secretPayload: 'authorized-ok' }));
          return;
        }
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: 'Missing bearer token' }));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<html><body><a href="/api/secret-data">secret</a><script>fetch("/openapi.json");</script></body></html>',
      );
    });

    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    const addr = authServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const rt = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-f05-auth',
      defaultExecutionMode: 'deterministic',
    });

    try {
      const openApiRes = await fetch(`${baseUrl}/openapi.json`);
      await writeFile(
        join(tempWorkspace, 'auth-openapi.json'),
        JSON.stringify(await openApiRes.json(), null, 2),
        'utf8',
      );
      await rt.executeInput(
        `/app add auth-app --url ${baseUrl} --env local --openapi auth-openapi.json`,
      );
      // Initial passive explore + auth-agent discovers /api/auth/login and /api/auth/refresh
      const exp1 = await rt.executeInput('/explore');
      expect(exp1.status).toBe('completed');
      const auth1 = await rt.executeInput('/auth-agent');
      expect(auth1.status).toBe('completed');

      // Configure valid login credentials via encrypted vault
      const cfgOk = await rt.executeInput(
        '/credentials configure valid-creds --app auth-app --method json_login --username valid-user --password ValidPass_123!',
      );
      expect(cfgOk.status).toBe('completed');

      // Now run /explore and /api-agent -> MUST authenticate via TokenLifecycleManager, survive 401 refresh, and hit /api/secret-data with Bearer token!
      const exp2 = await rt.executeInput('/explore');
      expect(exp2.status).toBe('completed');
      const apiRes = await rt.executeInput('/api-agent');
      expect(apiRes.status).toBe('completed');
      expect(protected401ThenRefresh).toBeGreaterThanOrEqual(1);
      expect(protectedHitsWithAuth).toBeGreaterThanOrEqual(1);

      // Fail-closed: rotate to invalid password -> /api-agent MUST fail closed (never silently downgrade!)
      const cfgBad = await rt.executeInput(
        '/credentials configure valid-creds --app auth-app --method json_login --username valid-user --password WrongPassword_999!',
      );
      expect(cfgBad.status).toBe('completed');
      const badApiRes = await rt.executeInput('/api-agent');
      expect(badApiRes.status).toBe('failed');
    } finally {
      await rt.dispose();
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }
  }, 45_000);

  // ---------------------------------------------------------------------------
  // P11-F15: Piped stdin EOF exits cleanly without hanging
  // ---------------------------------------------------------------------------
  it('P11-F15: ape interactive exits cleanly with code 0 on piped stdin EOF without hanging', async () => {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [CLI_DIST_BIN, 'interactive', '--workspace', tempWorkspace],
          {
            cwd: tempWorkspace,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        const killer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('ape interactive hung on piped stdin EOF'));
        }, 12_000);

        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(killer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(killer);
          resolve({ code, stdout, stderr });
        });

        // Pipe commands and close stdin immediately (no /exit command!)
        child.stdin.write('/help\n/status\n');
        child.stdin.end();
      },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('/resume');
  }, 20_000);

  // ---------------------------------------------------------------------------
  // P11-F16: live-report-generation-agent reads real .validation.json (never hardcodes true)
  // ---------------------------------------------------------------------------
  it('P11-F16: /report reads actual .validation.json status and never hardcodes scriptValidationPassed=true', async () => {
    const rt = await createApeRuntime({
      workspaceRoot: tempWorkspace,
      mode: 'non_interactive',
      sessionId: 'sess-f16-prov',
      defaultExecutionMode: 'deterministic',
    });

    try {
      await rt.executeInput(`/app add prov-shop --url ${targetApp.baseUrl} --env local`);
      const apeRes = await rt.executeInput(
        '/ape Provenance audit --engine k6 --execution-mode deterministic --approve --approved-by qa-lead',
      );
      expect(apeRes.status).toBe('completed');

      // Find the generated script's .validation.json and mark valid=false to confirm /report propagates false truthfully!
      const scriptDir = join(tempWorkspace, 'artifacts', 'prov-shop', 'scripts', 'k6', 'v1');
      const files = await readdir(scriptDir);
      const valFile = files.find((f) => f.endsWith('.validation.json'));
      if (!valFile) {
        throw new Error('Expected .validation.json file to exist');
      }
      const valPath = join(scriptDir, valFile);
      const valObj = JSON.parse(await readFile(valPath, 'utf8')) as Record<string, unknown>;
      valObj['valid'] = false;
      await writeFile(valPath, JSON.stringify(valObj, null, 2), 'utf8');

      // Re-run /report -> must report validationPassed: false and include hostEnvironment + artifactChecksums!
      const repRes = await rt.executeInput('/report');
      expect(repRes.status).toBe('completed');
      const reportPath = join(
        tempWorkspace,
        'artifacts',
        'prov-shop',
        'reports',
        'consolidated-report.json',
      );
      const latestReport = JSON.parse(await readFile(reportPath, 'utf8')) as {
        generatedScriptDetails?: { validationPassed?: boolean; validationStatus?: string };
        hostEnvironment?: { platform: string; nodeVersion: string };
        artifactChecksums?: Array<{ sha256: string }>;
      };

      expect(latestReport.generatedScriptDetails?.validationPassed).toBe(false);
      expect(latestReport.generatedScriptDetails?.validationStatus).toBe('failed');
      expect(latestReport.hostEnvironment?.platform).toBe(process.platform);
      expect(latestReport.hostEnvironment?.nodeVersion).toBe(process.version);
      expect((latestReport.artifactChecksums ?? []).length).toBeGreaterThanOrEqual(1);
    } finally {
      await rt.dispose();
    }
  }, 45_000);
});
