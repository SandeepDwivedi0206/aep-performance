import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';

export const HttpMethodSchema = z.enum([
  'GET',
  'HEAD',
  'OPTIONS',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

/**
 * Secret reference contract. Stores only the lookup coordinates — never raw secret values.
 */
export const SecretReferenceSchema = z.object({
  name: SafeIdentifierSchema,
  source: z.enum(['env', 'local_vault_ref']).default('env'),
  key: z.string().min(1),
  required: z.boolean().default(true),
  description: z.string().default(''),
});
export type SecretReference = z.infer<typeof SecretReferenceSchema>;

export const ApplicationEnvironmentConfigSchema = z.object({
  baseUrl: z.string().url(),
  allowedDomains: z.array(z.string().min(1)).default([]),
  readOnlyExploration: z.boolean().default(true),
  openApiPath: z.string().min(1).optional(),
  harPaths: z.array(z.string().min(1)).default([]),
  sourceRoot: z.string().min(1).optional(),
  secretRefs: z.array(SecretReferenceSchema).default([]),
});
export type ApplicationEnvironmentConfig = z.infer<typeof ApplicationEnvironmentConfigSchema>;

export const ApiParameterSchema = z.object({
  name: z.string().min(1),
  in: z.enum(['path', 'query', 'header', 'cookie', 'body']),
  required: z.boolean().default(false),
  schemaType: z.string().default('string'),
  exampleRedacted: z.string().optional(),
});
export type ApiParameter = z.infer<typeof ApiParameterSchema>;

export const ApiEndpointRiskSchema = z.enum([
  'safe_read_only',
  'idempotent_write',
  'mutating_state_change',
  'destructive',
  'sensitive_auth',
]);
export type ApiEndpointRisk = z.infer<typeof ApiEndpointRiskSchema>;

export const ApiVerificationStatusSchema = z.enum([
  'discovered',
  'verified',
  'failed',
  'blocked',
  'requires_review',
]);
export type ApiVerificationStatus = z.infer<typeof ApiVerificationStatusSchema>;

export const ApiEndpointSchema = z.object({
  id: SafeIdentifierSchema,
  method: HttpMethodSchema,
  path: z.string().min(1),
  normalizedPath: z.string().min(1),
  summary: z.string().default(''),
  tags: z.array(z.string()).default([]),
  parameters: z.array(ApiParameterSchema).default([]),
  requestContentTypes: z.array(z.string()).default([]),
  responseStatuses: z.array(z.number().int().min(100).max(599)).default([]),
  responseContentTypes: z.array(z.string()).default([]),
  requiresAuth: z.boolean().default(false),
  authSchemes: z.array(z.string()).default([]),
  isStateChanging: z.boolean().default(false),
  sources: z.array(z.enum(['openapi', 'har', 'source_code', 'browser', 'manual'])).default([]),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
  confidence: z.number().min(0).max(1).default(0.8),
  verificationStatus: ApiVerificationStatusSchema.optional(),
  riskClass: ApiEndpointRiskSchema.optional(),
  contentType: z.string().min(1).optional(),
  correlationDependencies: z.array(z.string().min(1)).optional(),
});
export type ApiEndpoint = z.infer<typeof ApiEndpointSchema>;

export const EndpointInventorySchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  baseUrl: z.string().url(),
  endpoints: z.array(ApiEndpointSchema).default([]),
  discoveredFrom: z.array(z.string()).default([]),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type EndpointInventory = z.infer<typeof EndpointInventorySchema>;

export const AuthStrategySchema = z.enum([
  'none',
  'bearer_jwt',
  'cookie_session',
  'oauth2',
  'api_key',
  'basic',
  'csrf_form',
  'custom',
]);
export type AuthStrategy = z.infer<typeof AuthStrategySchema>;

export const AuthTokenLocationSchema = z.object({
  kind: z.enum(['header', 'cookie', 'body_field', 'query_param']),
  name: z.string().min(1),
  prefix: z.string().optional(),
  issuedByEndpoint: z.string().optional(),
});
export type AuthTokenLocation = z.infer<typeof AuthTokenLocationSchema>;

export const AuthFlowStepSchema = z.object({
  order: z.number().int().positive(),
  description: z.string().min(1),
  method: HttpMethodSchema,
  path: z.string().min(1),
  emitsTokens: z.array(z.string()).default([]),
  consumesTokens: z.array(z.string()).default([]),
});
export type AuthFlowStep = z.infer<typeof AuthFlowStepSchema>;

export const AuthFlowModelSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  strategies: z.array(AuthStrategySchema).default(['none']),
  primaryStrategy: AuthStrategySchema.default('none'),
  loginEndpoints: z.array(z.string()).default([]),
  logoutEndpoints: z.array(z.string()).default([]),
  refreshEndpoints: z.array(z.string()).default([]),
  tokenLocations: z.array(AuthTokenLocationSchema).default([]),
  csrfProtection: z
    .object({
      detected: z.boolean().default(false),
      headerName: z.string().optional(),
      cookieName: z.string().optional(),
      bodyField: z.string().optional(),
    })
    .default({ detected: false }),
  steps: z.array(AuthFlowStepSchema).default([]),
  requiredSecretRefs: z.array(SecretReferenceSchema).default([]),
  confidence: z.number().min(0).max(1).default(0.75),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type AuthFlowModel = z.infer<typeof AuthFlowModelSchema>;

export const BrowserComponentSchema = z.object({
  id: SafeIdentifierSchema,
  kind: z.enum(['link', 'button', 'form', 'input', 'table', 'nav', 'modal', 'other']),
  label: z.string().min(1),
  selector: z.string().min(1),
  targetHref: z.string().optional(),
  triggersMutation: z.boolean().default(false),
});
export type BrowserComponent = z.infer<typeof BrowserComponentSchema>;

export const BrowserInteractionSchema = z.object({
  id: SafeIdentifierSchema,
  pageUrl: z.string().url(),
  action: z.enum(['navigate', 'click', 'focus', 'scroll', 'submit_skipped_readonly', 'submit']),
  targetSelector: z.string().min(1),
  resultingUrl: z.string().url().optional(),
  triggeredRequestIds: z.array(SafeIdentifierSchema).default([]),
  blockedByPolicy: z.boolean().default(false),
  timestamp: IsoTimestampSchema,
});
export type BrowserInteraction = z.infer<typeof BrowserInteractionSchema>;

export const BrowserNetworkCallSchema = z.object({
  id: SafeIdentifierSchema,
  method: HttpMethodSchema,
  url: z.string().url(),
  normalizedPath: z.string().min(1),
  status: z.number().int().min(0).max(599),
  durationMs: z.number().nonnegative(),
  requestHeaders: z.record(z.string(), z.string()).default({}),
  responseHeaders: z.record(z.string(), z.string()).default({}),
  requestBodyPreview: z.string().optional(),
  responseBodyPreview: z.string().optional(),
  contentType: z.string().optional(),
  initiatorPageUrl: z.string().url().optional(),
  redactedFields: z.array(z.string()).default([]),
  timestamp: IsoTimestampSchema,
});
export type BrowserNetworkCall = z.infer<typeof BrowserNetworkCallSchema>;

export const BrowserPageSchema = z.object({
  id: SafeIdentifierSchema,
  url: z.string().url(),
  path: z.string().min(1),
  title: z.string().default(''),
  components: z.array(BrowserComponentSchema).default([]),
  outboundLinks: z.array(z.string()).default([]),
  networkCallIds: z.array(SafeIdentifierSchema).default([]),
  visitedAt: IsoTimestampSchema,
});
export type BrowserPage = z.infer<typeof BrowserPageSchema>;

export const BrowserExplorationEngineSchema = z.enum([
  'ego-lite',
  'playwright',
  'deterministic-local',
]);
export type BrowserExplorationEngine = z.infer<typeof BrowserExplorationEngineSchema>;

export const BrowserExplorationTraceSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  traceId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  engine: BrowserExplorationEngineSchema,
  isDeterministicTestAdapter: z.boolean().default(false),
  readOnlyEnforced: z.boolean().default(true),
  startUrl: z.string().url(),
  pages: z.array(BrowserPageSchema).default([]),
  interactions: z.array(BrowserInteractionSchema).default([]),
  networkCalls: z.array(BrowserNetworkCallSchema).default([]),
  blockedUrls: z.array(z.object({ url: z.string(), reason: z.string() })).default([]),
  redactedCount: z.number().int().nonnegative().default(0),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema,
});
export type BrowserExplorationTrace = z.infer<typeof BrowserExplorationTraceSchema>;

export const RequestResponseRelationshipSchema = z.object({
  id: SafeIdentifierSchema,
  sourceEndpoint: z.string().min(1),
  targetEndpoint: z.string().min(1),
  relationshipType: z.enum([
    'auth_token_propagation',
    'csrf_token_propagation',
    'entity_id_flow',
    'pagination_sequence',
    'page_to_api',
    'redirect_chain',
  ]),
  fieldOrHeader: z.string().min(1),
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
});
export type RequestResponseRelationship = z.infer<typeof RequestResponseRelationshipSchema>;

export const TopologyNodeSchema = z.object({
  id: SafeIdentifierSchema,
  kind: z.enum(['page', 'api_endpoint', 'auth_service', 'external_service', 'data_entity']),
  label: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type TopologyNode = z.infer<typeof TopologyNodeSchema>;

export const TopologyEdgeSchema = z.object({
  id: SafeIdentifierSchema,
  from: SafeIdentifierSchema,
  to: SafeIdentifierSchema,
  relation: z.enum([
    'navigates_to',
    'calls_api',
    'authenticates_via',
    'depends_on',
    'redirects_to',
    'feeds_data_to',
  ]),
  weight: z.number().positive().default(1),
  evidenceIds: z.array(SafeIdentifierSchema).default([]),
});
export type TopologyEdge = z.infer<typeof TopologyEdgeSchema>;

export const ApplicationTopologyGraphSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  nodes: z.array(TopologyNodeSchema).default([]),
  edges: z.array(TopologyEdgeSchema).default([]),
  relationships: z.array(RequestResponseRelationshipSchema).default([]),
  entryPoints: z.array(SafeIdentifierSchema).default([]),
  externalDependencies: z.array(z.string()).default([]),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type ApplicationTopologyGraph = z.infer<typeof ApplicationTopologyGraphSchema>;

export const DiscoveryBundleSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  endpointInventory: EndpointInventorySchema,
  authModel: AuthFlowModelSchema,
  browserTrace: BrowserExplorationTraceSchema.optional(),
  topology: ApplicationTopologyGraphSchema,
  redactedCount: z.number().int().nonnegative().default(0),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
});
export type DiscoveryBundle = z.infer<typeof DiscoveryBundleSchema>;
