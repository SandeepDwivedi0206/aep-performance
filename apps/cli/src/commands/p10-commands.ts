import { resolve } from 'node:path';
import { AuthProfileStore } from '@ape/integrations';
import { loadSanitizedAuthProfile } from '@ape/memory';
import { detectUnredactedSecrets } from '@ape/policy';
import { createApeRuntime, type RuntimeExecutionMode } from '@ape/runtime';
import { AuthenticationProfileSchema, ValidationError } from '@ape/shared';
import { runInteractiveTerminal } from '../interactive-shell.js';
import type { CliFlags, CommandIo } from './p2-commands.js';

function getStr(flags: CliFlags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function parseExecutionModeFlag(flags: CliFlags): RuntimeExecutionMode | undefined {
  const raw = getStr(flags, 'execution-mode');
  if (raw === 'local' || raw === 'local_k6' || raw === 'local_jmeter' || raw === 'deterministic') {
    return raw;
  }
  return undefined;
}

function parseEngineFlag(flags: CliFlags): 'k6' | 'jmeter' | undefined {
  const raw = (getStr(flags, 'engine') ?? getStr(flags, 'tool'))?.toLowerCase();
  if (raw === 'jmeter') return 'jmeter';
  if (raw === 'k6') return 'k6';
  return undefined;
}

function quoteShellToken(value: string): string {
  if (/^[a-zA-Z0-9._:/@+-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function resolveWorkspaceDir(io: CommandIo, flags: CliFlags): string {
  const ws = getStr(flags, 'workspace') ?? getStr(flags, 'cwd');
  return ws ? resolve(ws) : io.cwd;
}

function buildNonInteractiveApproval(flags: CliFlags) {
  if (flags['approve'] !== true) {
    return undefined;
  }
  const approvedBy = getStr(flags, 'approved-by') ?? getStr(flags, 'approve-by');
  return {
    approved: true,
    ...(approvedBy ? { approvedBy } : {}),
  };
}

export async function handleInteractiveCommand(
  io: CommandIo,
  flags: CliFlags,
  cliVersion: string,
): Promise<number> {
  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const sessionId = getStr(flags, 'session');
  const applicationId = getStr(flags, 'app');
  const defaultExecutionMode = parseExecutionModeFlag(flags);
  const defaultEngine = parseEngineFlag(flags);

  await runInteractiveTerminal({
    workspaceRoot,
    ...(sessionId ? { sessionId } : {}),
    ...(applicationId ? { applicationId } : {}),
    ...(defaultExecutionMode ? { defaultExecutionMode } : {}),
    ...(defaultEngine ? { defaultEngine } : {}),
    cliVersion,
  });
  return 0;
}

export async function handleExecCommand(
  io: CommandIo,
  positionalRest: readonly string[],
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  const rawInput = positionalRest.join(' ').trim();
  if (!rawInput) {
    io.writeErr(
      'Usage: ape exec "<slash-command-or-nl-instruction>" [--app <appId>] [--session <id>] [--engine <k6|jmeter>] [--execution-mode <local|local_k6|local_jmeter|deterministic>] [--approve --approved-by <op>] [--workspace <dir>] [--json]\n',
    );
    return 2;
  }

  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const sessionId = getStr(flags, 'session');
  const appId = getStr(flags, 'app');
  const profile = getStr(flags, 'profile');
  const nonInteractiveApproval = buildNonInteractiveApproval(flags);
  const defaultExecutionMode = parseExecutionModeFlag(flags);
  const defaultEngine = parseEngineFlag(flags);
  const includeDeterministicTestAgents =
    flags['test-mode'] === true || flags['deterministic-agents'] === true;

  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    ...(sessionId ? { sessionId } : {}),
    defaultOutputMode: jsonOutput ? 'json' : 'text',
    ...(defaultExecutionMode ? { defaultExecutionMode } : {}),
    ...(defaultEngine ? { defaultEngine } : {}),
    includeDeterministicTestAgents,
    ...(nonInteractiveApproval ? { nonInteractiveApproval } : {}),
  });

  try {
    const result = await runtime.executeInput(rawInput, {
      mode: 'non_interactive',
      ...(sessionId ? { sessionId } : {}),
      ...(appId ? { applicationId: appId } : {}),
      ...(profile ? { credentialProfile: profile } : {}),
      ...(nonInteractiveApproval ? { nonInteractiveApproval } : {}),
    });

    io.writeOut(
      `${runtime.outputRenderer.renderCommandResult(result, jsonOutput ? 'json' : 'text')}\n`,
    );

    if (result.status === 'validation_error') {
      return 2;
    }
    if (result.status === 'completed' || result.status === 'cancelled') {
      return 0;
    }
    return 1;
  } finally {
    await runtime.dispose();
  }
}

export async function handleAuthCommand(
  io: CommandIo,
  subcmd: string | undefined,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!subcmd || !['analyze', 'inspect', 'validate'].includes(subcmd)) {
    io.writeErr(
      'Usage: ape auth <analyze|inspect|validate> <appId> [--har <path>] [--openapi <path>] [--env <env>] [--profile <name>] [--json]\n',
    );
    return 2;
  }
  if (!appId) {
    io.writeErr(`Missing required <appId>. Usage: ape auth ${subcmd} <appId> [--json]\n`);
    return 2;
  }

  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    defaultOutputMode: jsonOutput ? 'json' : 'text',
  });

  try {
    if (subcmd === 'analyze') {
      const tokens = ['/auth-agent', '--app', quoteShellToken(appId)];
      const har = getStr(flags, 'har');
      const openApi = getStr(flags, 'openapi');
      const env = getStr(flags, 'env');
      const profile = getStr(flags, 'profile');
      if (har) tokens.push('--har', quoteShellToken(har));
      if (openApi) tokens.push('--openapi', quoteShellToken(openApi));
      if (env) tokens.push('--env', quoteShellToken(env));
      if (profile) tokens.push('--profile', quoteShellToken(profile));

      const result = await runtime.executeInput(tokens.join(' '), {
        mode: 'non_interactive',
        applicationId: appId,
      });

      const store = new AuthProfileStore(workspaceRoot);
      const authProfile =
        (await store.loadProfile(appId)) ?? (await loadSanitizedAuthProfile(runtime.memory, appId));

      if (jsonOutput) {
        io.writeOut(
          `${JSON.stringify({ status: result.status, orchestrationId: result.orchestrationId, profile: authProfile, result }, null, 2)}\n`,
        );
      } else if (authProfile) {
        io.writeOut(
          `${runtime.outputRenderer.renderAuthSummary(
            {
              applicationId: authProfile.applicationId,
              authMethod: authProfile.primaryMechanism,
              loginDetected: Boolean(
                authProfile.authEndpoints.login ?? authProfile.authEndpoints.token,
              ),
              tokenTypes: authProfile.tokens.map((t) => t.tokenKind),
              refreshDetected: Boolean(
                authProfile.authEndpoints.refresh ||
                authProfile.tokens.some((t) => t.tokenKind === 'refresh_token'),
              ),
              protectedEndpointCount: authProfile.endpointDependencies.filter((d) => d.requiresAuth)
                .length,
            },
            'text',
          )}\n`,
        );
      } else {
        io.writeOut(`${runtime.outputRenderer.renderCommandResult(result, 'text')}\n`);
      }
      return result.status === 'completed' ? 0 : 1;
    }

    const store = new AuthProfileStore(workspaceRoot);
    const profile =
      (await store.loadProfile(appId)) ?? (await loadSanitizedAuthProfile(runtime.memory, appId));

    if (!profile) {
      io.writeErr(
        `No AuthenticationProfile found for "${appId}". Run "ape auth analyze ${appId}" first.\n`,
      );
      return 2;
    }

    if (subcmd === 'inspect') {
      if (jsonOutput) {
        io.writeOut(`${JSON.stringify({ applicationId: appId, profile }, null, 2)}\n`);
      } else {
        io.writeOut(
          `${runtime.outputRenderer.renderAuthSummary(
            {
              applicationId: profile.applicationId,
              authMethod: profile.primaryMechanism,
              loginDetected: Boolean(profile.authEndpoints.login ?? profile.authEndpoints.token),
              tokenTypes: profile.tokens.map((t) => t.tokenKind),
              refreshDetected: Boolean(
                profile.authEndpoints.refresh ||
                profile.tokens.some((t) => t.tokenKind === 'refresh_token'),
              ),
              protectedEndpointCount: profile.endpointDependencies.filter((d) => d.requiresAuth)
                .length,
              notes: [
                `Profile ID: ${profile.id}`,
                `Session Isolation: ${profile.sessionIsolation}`,
              ],
            },
            'text',
          )}\n`,
        );
      }
      return 0;
    }

    // validate
    const schemaCheck = AuthenticationProfileSchema.safeParse(profile);
    const leakedPatterns = detectUnredactedSecrets(JSON.stringify(profile));
    const secretRefsMap = Object.fromEntries(
      profile.requiredSecretRefs.map((ref) => [ref.name, ref]),
    );
    const secretAvailability = await runtime.secretProvider.checkAvailability(
      secretRefsMap,
      `auth:${appId}`,
    );

    const valid = schemaCheck.success && leakedPatterns.length === 0;
    const payload = {
      applicationId: appId,
      profileId: profile.id,
      valid,
      schemaValid: schemaCheck.success,
      secretsClean: leakedPatterns.length === 0,
      leakedPatterns,
      credentialAvailability: secretAvailability,
    };

    if (jsonOutput) {
      io.writeOut(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      io.writeOut(
        `Auth Profile Validation [${valid ? 'PASS' : 'FAIL'}]: ${profile.id} (mechanism=${profile.primaryMechanism})\n`,
      );
      io.writeOut(`  Schema Valid:  ${String(schemaCheck.success)}\n`);
      io.writeOut(`  Secrets Clean: ${String(leakedPatterns.length === 0)}\n`);
      io.writeOut(
        `  Credentials:   available=${String(secretAvailability.available)}, missing=${secretAvailability.missingKeys.length}\n`,
      );
    }
    return valid ? 0 : 1;
  } finally {
    await runtime.dispose();
  }
}

export async function handleAppSelectCommand(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr('Usage: ape app select <appId> [--session <id>] [--json]\n');
    return 2;
  }
  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const sessionId = getStr(flags, 'session') ?? 'default';

  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    sessionId,
    defaultOutputMode: jsonOutput ? 'json' : 'text',
  });

  try {
    const result = await runtime.executeInput(`/app select ${quoteShellToken(appId)}`, {
      mode: 'non_interactive',
      sessionId,
    });
    io.writeOut(
      `${runtime.outputRenderer.renderCommandResult(result, jsonOutput ? 'json' : 'text')}\n`,
    );
    return result.status === 'completed' ? 0 : result.status === 'validation_error' ? 2 : 1;
  } finally {
    await runtime.dispose();
  }
}

export async function handleCredentialsCommand(
  io: CommandIo,
  subcmd: string | undefined,
  positionalRest: readonly string[],
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!subcmd || !['configure', 'check', 'rotate', 'delete', 'list'].includes(subcmd)) {
    io.writeErr(
      'Usage: ape credentials <configure|check|rotate|delete|list> [profileName] [options] [--json]\n',
    );
    return 2;
  }

  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const sessionId = getStr(flags, 'session');

  const tokens = ['/credentials', subcmd, ...positionalRest.map(quoteShellToken)];
  const forwardedFlags = [
    'app',
    'method',
    'username',
    'password',
    'token',
    'client-id',
    'client-secret',
    'api-key',
    'key',
    'value',
    'profile',
  ];
  for (const key of forwardedFlags) {
    const val = getStr(flags, key);
    if (val !== undefined) {
      tokens.push(`--${key}`, quoteShellToken(val));
    }
  }

  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    ...(sessionId ? { sessionId } : {}),
    defaultOutputMode: jsonOutput ? 'json' : 'text',
  });

  try {
    const result = await runtime.executeInput(tokens.join(' '), {
      mode: 'non_interactive',
      ...(sessionId ? { sessionId } : {}),
    });
    io.writeOut(
      `${runtime.outputRenderer.renderCommandResult(result, jsonOutput ? 'json' : 'text')}\n`,
    );
    return result.status === 'completed' ? 0 : result.status === 'validation_error' ? 2 : 1;
  } finally {
    await runtime.dispose();
  }
}

export async function handleVerifyApiCommand(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr('Usage: ape verify-api <appId> [--approve --approved-by <op>] [--json]\n');
    return 2;
  }

  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const nonInteractiveApproval = buildNonInteractiveApproval(flags);
  const tokens = ['/api-agent', '--app', quoteShellToken(appId)];
  if (flags['approve'] === true) {
    const approvedBy = getStr(flags, 'approved-by') ?? getStr(flags, 'approve-by');
    if (!approvedBy) {
      throw new ValidationError('--approve requires --approved-by <operator>');
    }
    tokens.push('--approve', '--approved-by', quoteShellToken(approvedBy));
  }

  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    defaultOutputMode: jsonOutput ? 'json' : 'text',
    ...(nonInteractiveApproval ? { nonInteractiveApproval } : {}),
  });

  try {
    const result = await runtime.executeInput(tokens.join(' '), {
      mode: 'non_interactive',
      applicationId: appId,
      ...(nonInteractiveApproval ? { nonInteractiveApproval } : {}),
    });
    io.writeOut(
      `${runtime.outputRenderer.renderCommandResult(result, jsonOutput ? 'json' : 'text')}\n`,
    );
    return result.status === 'completed' ? 0 : 1;
  } finally {
    await runtime.dispose();
  }
}

export async function handleConsolidatedReportCommand(
  io: CommandIo,
  appId: string | undefined,
  flags: CliFlags,
  jsonOutput: boolean,
): Promise<number> {
  if (!appId) {
    io.writeErr('Usage: ape consolidated-report <appId> [--orchestration <id>] [--json]\n');
    return 2;
  }

  const workspaceRoot = resolveWorkspaceDir(io, flags);
  const orch = getStr(flags, 'orchestration');
  const runId = getStr(flags, 'run') ?? getStr(flags, 'run-id');
  const tokens = ['/report', '--app', quoteShellToken(appId)];
  if (orch) {
    tokens.push('--orchestration', quoteShellToken(orch));
  }
  if (runId) {
    tokens.push('--run', quoteShellToken(runId));
  }

  const runtime = await createApeRuntime({
    workspaceRoot,
    mode: 'non_interactive',
    defaultOutputMode: jsonOutput ? 'json' : 'text',
  });

  try {
    const result = await runtime.executeInput(tokens.join(' '), {
      mode: 'non_interactive',
      applicationId: appId,
    });
    io.writeOut(
      `${runtime.outputRenderer.renderCommandResult(result, jsonOutput ? 'json' : 'text')}\n`,
    );
    return result.status === 'completed' ? 0 : 1;
  } finally {
    await runtime.dispose();
  }
}
