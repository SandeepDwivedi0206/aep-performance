import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const BANNED_DEPENDENCIES = [
  'pg',
  'postgres',
  'sqlite3',
  'better-sqlite3',
  'sql.js',
  'mysql2',
  'mongodb',
  'mongoose',
  'typeorm',
  'prisma',
  '@prisma/client',
  'drizzle-orm',
  'redis',
  'ioredis',
  'chromadb',
  '@qdrant/js-client-rest',
  'pinecone',
  '@pinecone-database/pinecone',
  'express',
  'fastify',
  'react',
  'react-dom',
  'next',
];

describe('APE Sprint 0 Architecture Invariants', () => {
  it('contains zero prohibited database, vector store, or web UI dependencies', async () => {
    const packageJsonPaths = [
      join(repoRoot, 'package.json'),
      join(repoRoot, 'apps', 'cli', 'package.json'),
      join(repoRoot, 'packages', 'shared', 'package.json'),
      join(repoRoot, 'packages', 'policy', 'package.json'),
      join(repoRoot, 'packages', 'memory', 'package.json'),
      join(repoRoot, 'packages', 'agents', 'package.json'),
      join(repoRoot, 'packages', 'orchestrator', 'package.json'),
      join(repoRoot, 'packages', 'integrations', 'package.json'),
      join(repoRoot, 'packages', 'runtime', 'package.json'),
      join(repoRoot, 'packages', 'mcp', 'package.json'),
    ];

    for (const pkgPath of packageJsonPaths) {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
      ];
      for (const banned of BANNED_DEPENDENCIES) {
        expect(allDeps, `Banned package "${banned}" found in ${pkgPath}`).not.toContain(banned);
      }
    }
  });

  it('enforces TypeScript strict mode in tsconfig.base.json', async () => {
    const raw = await readFile(join(repoRoot, 'tsconfig.base.json'), 'utf8');
    const parsed = JSON.parse(raw) as { compilerOptions: Record<string, unknown> };
    expect(parsed.compilerOptions['strict']).toBe(true);
    expect(parsed.compilerOptions['noImplicitAny']).toBe(true);
    expect(parsed.compilerOptions['strictNullChecks']).toBe(true);
  });

  it('prevents specialist agents in packages/agents/src from importing node:fs directly', async () => {
    const agentsSrcDir = join(repoRoot, 'packages', 'agents', 'src');
    const files = await readdir(agentsSrcDir);
    for (const file of files) {
      if (!file.endsWith('.ts')) {
        continue;
      }
      const source = await readFile(join(agentsSrcDir, file), 'utf8');
      expect(source).not.toMatch(/from\s+['"](node:)?fs(\/promises)?['"]/);
    }
  });

  it('includes all mandatory Cursor rules, Copilot instructions, and architecture docs', async () => {
    const requiredFiles = [
      '.cursor/rules/ape-architecture.mdc',
      '.cursor/rules/ape-typescript.mdc',
      '.cursor/rules/ape-memory.mdc',
      '.cursor/rules/ape-agent-development.mdc',
      '.cursor/rules/ape-security.mdc',
      '.github/copilot-instructions.md',
      'docs/architecture/APE_FOUNDATION.md',
      'docs/architecture/APE_AGENT_CONTRACTS.md',
      'docs/architecture/APE_LOCAL_MEMORY_ARCHITECTURE.md',
      'docs/security/APE_SECURITY_MODEL.md',
      'docs/decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md',
    ];

    for (const relPath of requiredFiles) {
      const fullPath = join(repoRoot, relPath);
      const info = await stat(fullPath);
      expect(info.isFile(), `Expected file ${relPath} to exist`).toBe(true);
      expect(info.size, `Expected file ${relPath} to be non-empty`).toBeGreaterThan(100);
    }
  });
});
