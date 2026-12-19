import type { PolicyEngine } from '@ape/policy';
import { SafeIdentifierSchema } from '@ape/shared';
import { z } from 'zod';

export const IntegrationMetadataSchema = z.object({
  id: SafeIdentifierSchema,
  name: z.string().min(1),
  category: z.enum([
    'http_observer',
    'openapi_loader',
    'har_importer',
    'source_scanner',
    'browser_explorer',
    'telemetry_reader',
  ]),
  readOnly: z.boolean().default(true),
});
export type IntegrationMetadata = z.infer<typeof IntegrationMetadataSchema>;

export interface PolicyGuardedHttpRequest {
  url: string;
  method?: 'GET' | 'HEAD' | 'OPTIONS' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  approvedBy?: string;
}

export interface HttpObservationResponse {
  status: number;
  headers: Record<string, string>;
  durationMs: number;
  bodyPreview: string;
}

/**
 * Provider-neutral boundary for policy-enforced target integrations.
 * All outbound checks route through `PolicyEngine` (SSRF + allowlist + read-only).
 */
export class PolicyGuardedIntegrationGateway {
  private readonly policyEngine: PolicyEngine;

  public constructor(policyEngine: PolicyEngine) {
    this.policyEngine = policyEngine;
  }

  public validateRequest(request: PolicyGuardedHttpRequest, extraAllowedDomains?: string[]): void {
    this.policyEngine.assertNetworkRequestAllowed({
      url: request.url,
      method: request.method ?? 'GET',
      ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
      ...(extraAllowedDomains ? { extraAllowedDomains } : {}),
    });
  }
}

export * from './application-registry.js';
export * from './openapi-discovery.js';
export * from './har-discovery.js';
export * from './source-intelligence.js';
export * from './browser-exploration.js';
export * from './topology-builder.js';
export * from './discovery-service.js';
export * from './journey-intelligence.js';
export * from './correlation-engine.js';
export * from './script-generation.js';
export * from './execution-engine.js';
export * from './performance-intelligence.js';
export * from './enterprise-hardening.js';
export * from './auth-traffic-observer.js';
export * from './token-lifecycle-manager.js';
export * from './workload-profiles.js';
export * from './live-http-explorer.js';
export * from './api-verification.js';
export * from './consolidated-reporting.js';
export * from './http-safety.js';
export * from './intelligent-recorder.js';
export * from './p13-record-play-intelligence.js';
export * from './p13-compiler-and-replay.js';
export * from './performance-asset-registry.js';
export * from './performance-asset-importer.js';
export * from './performance-asset-executor.js';
