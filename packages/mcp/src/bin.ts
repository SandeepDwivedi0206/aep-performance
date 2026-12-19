#!/usr/bin/env node
import { resolve } from 'node:path';
import { redactSensitiveText } from '@ape/policy';
import { ApeMcpServer } from './index.js';

function parseCliArgs(argv: readonly string[]): {
  readonly workspaceRoot: string;
  readonly sessionId?: string;
} {
  let workspaceRoot = process.env['APE_WORKSPACE_ROOT'] ?? process.cwd();
  let sessionId = process.env['APE_SESSION_ID'];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      workspaceRoot = argv[i + 1] ?? workspaceRoot;
      i += 1;
    } else if (arg?.startsWith('--workspace=')) {
      workspaceRoot = arg.slice('--workspace='.length);
    } else if ((arg === '--session' || arg === '-s') && argv[i + 1]) {
      sessionId = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith('--session=')) {
      sessionId = arg.slice('--session='.length);
    }
  }

  return {
    workspaceRoot: resolve(workspaceRoot),
    ...(sessionId && sessionId.trim().length > 0 ? { sessionId: sessionId.trim() } : {}),
  };
}

function logStderr(message: string): void {
  const safe = redactSensitiveText(message).value;
  process.stderr.write(`[ape-mcp] ${safe}\n`);
}

function main(): void {
  const { workspaceRoot, sessionId } = parseCliArgs(process.argv.slice(2));
  const server = new ApeMcpServer(workspaceRoot, {
    ...(sessionId ? { sessionId } : {}),
  });

  let shuttingDown = false;
  let stopStdio: () => void = () => {};
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logStderr(`Received ${signal}; shutting down cleanly...`);
    stopStdio();
    void server
      .dispose()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        logStderr(`Error during shutdown: ${msg}`);
      })
      .finally(() => {
        process.exit(0);
      });
  };

  stopStdio = server.startStdio({
    onClose: () => shutdown('stdin-eof'),
  });
  logStderr(
    `Started @ape/mcp stdio JSON-RPC 2.0 server (workspace=${workspaceRoot}${sessionId ? `, session=${sessionId}` : ''})`,
  );

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
