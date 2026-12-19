import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import {
  ApiEndpointSchema,
  EvidenceReferenceSchema,
  HttpMethodSchema,
  ValidationError,
  safeReadText,
  type ApiEndpoint,
  type EvidenceReference,
  type HttpMethod,
} from '@ape/shared';
import { makeEndpointId, normalizeEndpointPath } from './openapi-discovery.js';

export interface SourceIntelligenceResult {
  readonly scannedFiles: number;
  readonly endpoints: ApiEndpoint[];
  readonly externalHosts: string[];
  readonly authMiddlewareDetected: boolean;
  readonly evidence: EvidenceReference[];
}

const SCANNABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.java',
]);
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.ape',
  'artifacts',
  'coverage',
]);
const STATE_CHANGING_METHODS = new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);

const ROUTE_REGEXES: readonly RegExp[] = [
  // Express / Fastify / Koa: app.get('/api/v1/users', ...) or router.post("/orders", ...)
  /\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`\s]+)['"`]/gi,
  // NestJS decorators: @Get('users/:id')
  /@(Get|Post|Put|Patch|Delete|Head|Options)\s*\(\s*['"`]([^'"`\s]*)['"`]\s*\)/g,
  // Python FastAPI / Flask: @app.get("/items/{id}")
  /@(?:app|router|bp)\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"\s]+)['"]/gi,
];

const FETCH_CLIENT_REGEX =
  /\b(?:fetch|axios\.(?:get|post|put|patch|delete))\s*\(\s*['"`]((?:https?:\/\/|\/)[^'"`\s]+)['"`]/gi;

const AUTH_SIGNAL_REGEX =
  /\b(?:authenticate|requireAuth|jwtVerify|verifyToken|passport\.authenticate|csrfProtection|isAuthenticated|BearerStrategy)\b/i;

async function collectFiles(dir: string, maxFiles: number, out: string[]): Promise<void> {
  if (out.length >= maxFiles) {
    return;
  }
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const name of entries.sort()) {
    if (out.length >= maxFiles) {
      return;
    }
    if (IGNORED_DIRS.has(name)) {
      continue;
    }
    const full = join(dir, name);
    let info;
    try {
      info = await stat(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      await collectFiles(full, maxFiles, out);
    } else if (info.isFile() && SCANNABLE_EXTENSIONS.has(extname(name).toLowerCase())) {
      out.push(full);
    }
  }
}

/**
 * Static read-only source-code route and API intelligence scanner.
 * Enforces workspace containment to prevent path traversal outside workspaceRoot.
 */
export async function scanSourceCodeIntelligence(params: {
  workspaceRoot: string;
  sourceRoot: string;
  maxFiles?: number;
}): Promise<SourceIntelligenceResult> {
  const workspaceRoot = resolve(params.workspaceRoot);
  const resolvedSource = resolve(workspaceRoot, params.sourceRoot);

  // Enforce workspace containment
  if (resolvedSource !== workspaceRoot && !resolvedSource.startsWith(`${workspaceRoot}${sep}`)) {
    throw new ValidationError(
      `Source intelligence path "${params.sourceRoot}" escapes workspace root "${workspaceRoot}"`,
      { sourceRoot: params.sourceRoot },
    );
  }

  const now = new Date().toISOString();
  const files: string[] = [];
  await collectFiles(resolvedSource, params.maxFiles ?? 250, files);

  const endpointMap = new Map<string, ApiEndpoint>();
  const externalHosts = new Set<string>();
  let authMiddlewareDetected = false;

  const evidenceId = `ev-src-${createHash('sha256').update(resolvedSource).digest('hex').slice(0, 8)}`;

  for (const file of files) {
    const content = await safeReadText(file);
    if (!content) {
      continue;
    }

    const relFile = relative(workspaceRoot, file).replace(/\\/g, '/');
    const fileHasAuth = AUTH_SIGNAL_REGEX.test(content);
    if (fileHasAuth) {
      authMiddlewareDetected = true;
    }

    // Next.js App Router convention: app/api/**/route.ts exporting GET/POST/etc.
    if (/(?:^|\/)route\.(?:ts|js|mjs)$/.test(relFile) && relFile.includes('/api/')) {
      const apiPath =
        `/${relFile.slice(relFile.indexOf('api/')).replace(/\/route\.[^/]+$/, '')}`.replace(
          /\[([^\]]+)\]/g,
          '{$1}',
        );
      const exportMethodMatches = content.matchAll(
        /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
      );
      for (const match of exportMethodMatches) {
        const method = HttpMethodSchema.parse(match[1]);
        const normalizedPath = normalizeEndpointPath(apiPath);
        const key = `${method}:${normalizedPath}`;
        if (!endpointMap.has(key)) {
          endpointMap.set(
            key,
            ApiEndpointSchema.parse({
              id: makeEndpointId(method, normalizedPath),
              method,
              path: apiPath,
              normalizedPath,
              summary: `Discovered in Next.js route handler (${relFile})`,
              requiresAuth: fileHasAuth,
              isStateChanging: STATE_CHANGING_METHODS.has(method),
              sources: ['source_code'],
              evidenceIds: [evidenceId],
              confidence: 0.85,
            }),
          );
        }
      }
    }

    for (const regex of ROUTE_REGEXES) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const rawMethod = (match[1] ?? '').toUpperCase();
        const rawPath = match[2] ?? '/';
        const parsedMethod = HttpMethodSchema.safeParse(rawMethod);
        if (!parsedMethod.success) {
          continue;
        }
        const normalizedPath = normalizeEndpointPath(
          rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
        );
        const key = `${parsedMethod.data}:${normalizedPath}`;
        if (!endpointMap.has(key)) {
          endpointMap.set(
            key,
            ApiEndpointSchema.parse({
              id: makeEndpointId(parsedMethod.data, normalizedPath),
              method: parsedMethod.data,
              path: rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
              normalizedPath,
              summary: `Discovered statically in ${relFile}`,
              requiresAuth: fileHasAuth,
              isStateChanging: STATE_CHANGING_METHODS.has(parsedMethod.data),
              sources: ['source_code'],
              evidenceIds: [evidenceId],
              confidence: 0.82,
            }),
          );
        }
      }
    }

    FETCH_CLIENT_REGEX.lastIndex = 0;
    let clientMatch: RegExpExecArray | null;
    while ((clientMatch = FETCH_CLIENT_REGEX.exec(content)) !== null) {
      const target = clientMatch[1];
      if (!target) {
        continue;
      }
      if (/^https?:\/\//i.test(target)) {
        try {
          externalHosts.add(new URL(target).hostname.toLowerCase());
        } catch {
          // ignore malformed template literal
        }
      }
    }
  }

  const evidence: EvidenceReference[] = [
    EvidenceReferenceSchema.parse({
      id: evidenceId,
      type: 'analysis_note',
      source: relative(workspaceRoot, resolvedSource).replace(/\\/g, '/') || '.',
      summary: `Scanned ${files.length} source files and discovered ${endpointMap.size} routes`,
      capturedAt: now,
    }),
  ];

  return {
    scannedFiles: files.length,
    endpoints: Array.from(endpointMap.values()),
    externalHosts: Array.from(externalHosts).sort(),
    authMiddlewareDetected,
    evidence,
  };
}
