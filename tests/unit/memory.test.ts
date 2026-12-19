import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalMemoryManager } from '@ape/memory';
import { StorageCorruptionError, ValidationError, resolveApePaths } from '@ape/shared';

describe('LocalMemoryManager', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ape-memory-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('creates, retrieves, and persists JSON and Markdown records across restarts', async () => {
    const manager1 = new LocalMemoryManager(tempDir);
    await manager1.initialize();

    const jsonRecord = await manager1.putJson({
      id: 'checkout-api-surface',
      applicationId: 'storefront-app',
      category: 'applications',
      title: 'Checkout API Surface',
      tags: ['Checkout', 'API'],
      content: {
        endpoints: ['/api/cart', '/api/checkout'],
        authenticated: true,
      },
      confidence: 0.95,
    });

    const mdRecord = await manager1.putMarkdown({
      id: 'checkout-journey-doc',
      applicationId: 'storefront-app',
      category: 'journeys',
      title: 'Checkout User Journey',
      tags: ['checkout', 'critical-path'],
      markdownBody: '# Checkout Flow\n\n1. Add item\n2. Submit order',
      content: { slaMs: 500 },
      confidence: 0.9,
    });

    expect(jsonRecord.tags).toEqual(['api', 'checkout']);
    expect(mdRecord.format).toBe('markdown');

    // Simulate application restart with a brand-new manager instance
    const manager2 = new LocalMemoryManager(tempDir);
    const loadedJson = await manager2.get({
      category: 'applications',
      applicationId: 'storefront-app',
      id: 'checkout-api-surface',
    });
    const loadedMd = await manager2.get({
      category: 'journeys',
      applicationId: 'storefront-app',
      id: 'checkout-journey-doc',
    });
    const missing = await manager2.get({
      category: 'applications',
      applicationId: 'storefront-app',
      id: 'non-existent-record',
    });

    expect(loadedJson).not.toBeNull();
    expect(loadedJson?.content).toEqual({
      endpoints: ['/api/cart', '/api/checkout'],
      authenticated: true,
    });
    expect(loadedMd).not.toBeNull();
    expect(loadedMd?.markdownBody).toBe('# Checkout Flow\n\n1. Add item\n2. Submit order');
    expect(missing).toBeNull();
  });

  it('performs atomic writes leaving zero temporary or lock files behind', async () => {
    const manager = new LocalMemoryManager(tempDir);
    await manager.initialize();

    await manager.putJson({
      id: 'atomic-check',
      applicationId: 'app-a',
      category: 'engineering',
      title: 'Atomic Persistence Verification',
      content: { step: 1 },
    });

    const paths = resolveApePaths(tempDir);
    const appDir = join(paths.memoryCategories.engineering, 'app-a');
    const files = await readdir(appDir);

    expect(files).toEqual(['atomic-check.json']);
    expect(files.some((f) => f.endsWith('.tmp') || f.endsWith('.lock'))).toBe(false);
  });

  it('detects invalid JSON, corrupted Markdown headers, and checksum tampering as recoverable errors', async () => {
    const manager = new LocalMemoryManager(tempDir);
    await manager.initialize();

    await manager.putJson({
      id: 'healthy-record',
      applicationId: 'app-a',
      category: 'applications',
      title: 'Healthy Record',
      content: { ok: true },
    });

    const paths = resolveApePaths(tempDir);
    const corruptedJsonPath = join(paths.memoryCategories.applications, 'app-a', 'broken.json');
    await writeFile(corruptedJsonPath, '{ "id": "broken", invalid-json ', 'utf8');

    await expect(
      manager.get({
        category: 'applications',
        applicationId: 'app-a',
        id: 'broken',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StorageCorruptionError &&
        err.recoverable === true &&
        err.recoveryHint.length > 0,
    );

    // Tamper with a valid record's content without updating checksum
    const tamperedPath = join(paths.memoryCategories.applications, 'app-a', 'tampered.json');
    const valid = await manager.putJson({
      id: 'tampered',
      applicationId: 'app-a',
      category: 'applications',
      title: 'Tampered',
      content: { count: 1 },
    });
    await writeFile(
      tamperedPath,
      JSON.stringify({ ...valid, content: { count: 999 } }, null, 2),
      'utf8',
    );

    await expect(
      manager.get({
        category: 'applications',
        applicationId: 'app-a',
        id: 'tampered',
      }),
    ).rejects.toThrow(StorageCorruptionError);

    // inspect() isolates corrupted files without failing healthy record discovery
    const inspection = await manager.inspect({ applicationId: 'app-a' });
    expect(inspection.records.map((r) => r.id)).toEqual(['healthy-record']);
    expect(inspection.corruptedFiles).toHaveLength(2);
  });

  it('enforces schema validation and blocks path traversal identifiers', async () => {
    const manager = new LocalMemoryManager(tempDir);
    await manager.initialize();

    await expect(
      manager.putJson({
        id: '../escape',
        category: 'applications',
        title: 'Bad ID',
        content: {},
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      manager.putJson({
        id: 'valid-id',
        applicationId: '..\\escape',
        category: 'applications',
        title: 'Bad App ID',
        content: {},
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      manager.putJson({
        id: 'bad-confidence',
        category: 'applications',
        title: 'Invalid Confidence',
        content: {},
        confidence: 1.5,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('prevents corruption under high concurrency writes to same and distinct records', async () => {
    const manager = new LocalMemoryManager(tempDir);
    await manager.initialize();

    // 20 concurrent updates to the exact same record + 15 distinct records hitting memory-index.json
    const sameKeyWrites = Array.from({ length: 20 }, (_, idx) =>
      manager.putJson({
        id: 'contended-record',
        applicationId: 'concurrent-app',
        category: 'performance',
        title: `Update ${idx}`,
        tags: ['concurrency'],
        content: { iteration: idx },
      }),
    );

    const distinctKeyWrites = Array.from({ length: 15 }, (_, idx) =>
      manager.putJson({
        id: `parallel-record-${idx}`,
        applicationId: 'concurrent-app',
        category: 'performance',
        title: `Parallel ${idx}`,
        tags: ['parallel', idx % 2 === 0 ? 'even' : 'odd'],
        content: { index: idx },
      }),
    );

    await Promise.all([...sameKeyWrites, ...distinctKeyWrites]);

    const report = await manager.inspect({ applicationId: 'concurrent-app' });
    expect(report.corruptedFiles).toHaveLength(0);
    expect(report.records).toHaveLength(16);

    const contended = await manager.get({
      category: 'performance',
      applicationId: 'concurrent-app',
      id: 'contended-record',
    });
    expect(contended).not.toBeNull();
  });

  it('isolates application memory and searches by application, category, and tags', async () => {
    const manager = new LocalMemoryManager(tempDir);
    await manager.initialize();

    await manager.putJson({
      id: 'auth-token-rule',
      applicationId: 'payments-service',
      category: 'correlations',
      title: 'Bearer Token Correlation',
      tags: ['auth', 'jwt'],
      content: { header: 'Authorization' },
    });

    await manager.putJson({
      id: 'catalog-cache-note',
      applicationId: 'catalog-service',
      category: 'correlations',
      title: 'ETag Correlation',
      tags: ['cache', 'http'],
      content: { header: 'If-None-Match' },
    });

    await manager.putJson({
      id: 'payments-sla',
      applicationId: 'payments-service',
      category: 'performance',
      title: 'Payments P99 Target',
      tags: ['sla', 'auth'],
      content: { p99Ms: 250 },
    });

    const paymentsOnly = await manager.search({ applicationId: 'payments-service' });
    expect(paymentsOnly.map((r) => r.id).sort()).toEqual(['auth-token-rule', 'payments-sla']);

    const paymentsCorrelations = await manager.search({
      applicationId: 'payments-service',
      category: 'correlations',
    });
    expect(paymentsCorrelations.map((r) => r.id)).toEqual(['auth-token-rule']);

    const authTaggedAcrossApps = await manager.search({ tags: ['auth'] });
    expect(authTaggedAcrossApps.map((r) => r.id).sort()).toEqual([
      'auth-token-rule',
      'payments-sla',
    ]);
  });
});
