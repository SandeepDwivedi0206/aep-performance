import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@ape/shared': resolve(rootDir, 'packages/shared/src/index.ts'),
      '@ape/policy': resolve(rootDir, 'packages/policy/src/index.ts'),
      '@ape/memory': resolve(rootDir, 'packages/memory/src/index.ts'),
      '@ape/agents': resolve(rootDir, 'packages/agents/src/index.ts'),
      '@ape/orchestrator': resolve(rootDir, 'packages/orchestrator/index.ts'),
      '@ape/integrations': resolve(rootDir, 'packages/integrations/src/index.ts'),
      '@ape/runtime': resolve(rootDir, 'packages/runtime/src/index.ts'),
      '@ape/mcp': resolve(rootDir, 'packages/mcp/src/index.ts'),
      '@ape/cli': resolve(rootDir, 'apps/cli/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
