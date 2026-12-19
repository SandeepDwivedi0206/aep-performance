import { z } from 'zod';
import { CURRENT_SCHEMA_VERSION, IsoTimestampSchema, SafeIdentifierSchema } from './contracts.js';
import { HttpMethodSchema } from './discovery-contracts.js';

export const P13_RECORDING_SCHEMA_VERSION = '1.0.0' as const;

export const RecordingEngineSchema = z.enum(['ego-lite', 'playwright', 'controlled-http-recorder']);
export type RecordingEngine = z.infer<typeof RecordingEngineSchema>;

export const CapturePolicySchema = z.object({
  maxRequestBodyBytes: z.number().int().positive().default(65_536),
  maxResponseBodyBytes: z.number().int().positive().default(131_072),
  redactSecrets: z.boolean().default(true),
  allowStateChanges: z.boolean().default(false),
  maxActions: z.number().int().positive().default(100),
  maxRedirects: z.number().int().nonnegative().default(10),
  captureStaticAssets: z.boolean().default(false),
});
export type CapturePolicy = z.infer<typeof CapturePolicySchema>;

export const BrowserActionTypeSchema = z.enum([
  'navigate',
  'click',
  'fill',
  'submit',
  'select',
  'wait',
  'assert',
  'api_trigger',
  'redirect',
  'blocked_action',
]);
export type BrowserActionType = z.infer<typeof BrowserActionTypeSchema>;

export const RecordedBrowserActionSchema = z.object({
  id: SafeIdentifierSchema,
  sequence: z.number().int().positive(),
  timestamp: IsoTimestampSchema,
  actionType: BrowserActionTypeSchema,
  pageUrl: z.string().min(1),
  selector: z.string().optional(),
  label: z.string().min(1),
  valuePreview: z.string().optional(),
  resultingUrl: z.string().optional(),
  triggeredRequestIds: z.array(SafeIdentifierSchema).default([]),
  durationMs: z.number().nonnegative().default(0),
  blockedByPolicy: z.boolean().default(false),
  notes: z.string().optional(),
});
export type RecordedBrowserAction = z.infer<typeof RecordedBrowserActionSchema>;

export const RedirectHopSchema = z.object({
  sequence: z.number().int().positive(),
  fromUrl: z.string().min(1),
  toUrl: z.string().min(1),
  status: z.number().int().min(300).max(399),
  timestamp: IsoTimestampSchema,
});
export type RedirectHop = z.infer<typeof RedirectHopSchema>;

export const BodyCaptureMetadataSchema = z.object({
  captured: z.boolean(),
  truncated: z.boolean().default(false),
  originalBytes: z.number().int().nonnegative().default(0),
  capturedBytes: z.number().int().nonnegative().default(0),
  maxBytes: z.number().int().positive(),
  contentType: z.string().optional(),
  isBinary: z.boolean().default(false),
  omittedReason: z.string().optional(),
});
export type BodyCaptureMetadata = z.infer<typeof BodyCaptureMetadataSchema>;

export const RecordedApiCategorySchema = z.enum([
  'auth',
  'query',
  'mutation',
  'static',
  'navigation',
  'unknown',
]);
export type RecordedApiCategory = z.infer<typeof RecordedApiCategorySchema>;

export const RecordedHttpRequestSchema = z.object({
  id: SafeIdentifierSchema,
  sequence: z.number().int().positive(),
  timestamp: IsoTimestampSchema,
  method: HttpMethodSchema,
  url: z.string().url(),
  path: z.string().min(1),
  normalizedPath: z.string().min(1),
  queryParams: z.record(z.string(), z.string()).default({}),
  headers: z.record(z.string(), z.string()).default({}),
  cookies: z.record(z.string(), z.string()).default({}),
  body: z.string().optional(),
  bodyMetadata: BodyCaptureMetadataSchema,
  contentType: z.string().optional(),
  initiatorActionId: SafeIdentifierSchema.optional(),
  initiatorPageUrl: z.string().optional(),
  apiCategory: RecordedApiCategorySchema.default('unknown'),
  redactedFields: z.array(z.string()).default([]),
  blockedByPolicy: z.boolean().default(false),
});
export type RecordedHttpRequest = z.infer<typeof RecordedHttpRequestSchema>;

export const RecordedSetCookieSchema = z.object({
  name: z.string().min(1),
  valueRedacted: z.literal('[REDACTED]').default('[REDACTED]'),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.string().optional(),
  path: z.string().optional(),
});
export type RecordedSetCookie = z.infer<typeof RecordedSetCookieSchema>;

export const RecordedHttpResponseSchema = z.object({
  id: SafeIdentifierSchema,
  requestId: SafeIdentifierSchema,
  sequence: z.number().int().positive(),
  timestamp: IsoTimestampSchema,
  status: z.number().int().min(100).max(599),
  statusText: z.string().optional(),
  durationMs: z.number().nonnegative().default(0),
  headers: z.record(z.string(), z.string()).default({}),
  setCookies: z.array(RecordedSetCookieSchema).default([]),
  body: z.string().optional(),
  bodyMetadata: BodyCaptureMetadataSchema,
  contentType: z.string().optional(),
  redirects: z.array(RedirectHopSchema).default([]),
  redactedFields: z.array(z.string()).default([]),
});
export type RecordedHttpResponse = z.infer<typeof RecordedHttpResponseSchema>;

export const NavigationApiDependencySchema = z.object({
  fromActionId: SafeIdentifierSchema.optional(),
  fromRequestId: SafeIdentifierSchema,
  toRequestId: SafeIdentifierSchema,
  relationship: z.enum([
    'redirect',
    'action_triggered',
    'page_load',
    'data_flow',
    'auth_dependency',
  ]),
  evidence: z.string().optional(),
});
export type NavigationApiDependency = z.infer<typeof NavigationApiDependencySchema>;

export const UnsupportedCaptureCaseSchema = z.object({
  category: z.enum([
    'websocket',
    'sse',
    'binary_payload',
    'oversized_body',
    'cross_origin',
    'blocked_by_policy',
    'browser_unavailable',
    'other',
  ]),
  url: z.string().optional(),
  requestId: SafeIdentifierSchema.optional(),
  detail: z.string().min(1),
  impact: z.enum(['low', 'medium', 'high']).default('medium'),
});
export type UnsupportedCaptureCase = z.infer<typeof UnsupportedCaptureCaseSchema>;

export const CaptureCompletenessStatusSchema = z.enum(['complete', 'partial', 'degraded']);
export type CaptureCompletenessStatus = z.infer<typeof CaptureCompletenessStatusSchema>;

export const CaptureDiagnosticsSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  recordingId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  engine: RecordingEngineSchema,
  completenessStatus: CaptureCompletenessStatusSchema,
  verifiedComplete: z.boolean(),
  totalActionsCaptured: z.number().int().nonnegative(),
  totalRequestsCaptured: z.number().int().nonnegative(),
  totalResponsesCaptured: z.number().int().nonnegative(),
  redirectChainsCaptured: z.number().int().nonnegative().default(0),
  redactedSecretsCount: z.number().int().nonnegative().default(0),
  truncatedBodiesCount: z.number().int().nonnegative().default(0),
  blockedRequestsCount: z.number().int().nonnegative().default(0),
  unsupportedCases: z.array(UnsupportedCaptureCaseSchema).default([]),
  warnings: z.array(z.string()).default([]),
  generatedAt: IsoTimestampSchema,
});
export type CaptureDiagnostics = z.infer<typeof CaptureDiagnosticsSchema>;

export const CaptureManifestEntrySchema = z.object({
  fileName: z.string().min(1),
  relativePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
});
export type CaptureManifestEntry = z.infer<typeof CaptureManifestEntrySchema>;

export const CaptureManifestSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  recordingId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  createdAt: IsoTimestampSchema,
  files: z.array(CaptureManifestEntrySchema).default([]),
  manifestSha256: z.string().length(64),
});
export type CaptureManifest = z.infer<typeof CaptureManifestSchema>;

export const RecordingMetadataSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  recordingSchemaVersion: z.string().default(P13_RECORDING_SCHEMA_VERSION),
  recordingId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  workflowName: z.string().min(1),
  startUrl: z.string().url(),
  engine: RecordingEngineSchema,
  browserVersion: z.string().optional(),
  sessionId: SafeIdentifierSchema,
  authorizedTargetVerified: z.boolean(),
  readOnlyEnforced: z.boolean().default(true),
  approvedBy: z.string().optional(),
  capturePolicy: CapturePolicySchema,
  actionCount: z.number().int().nonnegative(),
  requestCount: z.number().int().nonnegative(),
  responseCount: z.number().int().nonnegative(),
  dependencies: z.array(NavigationApiDependencySchema).default([]),
  completenessStatus: CaptureCompletenessStatusSchema,
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema,
});
export type RecordingMetadata = z.infer<typeof RecordingMetadataSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// P13.5 Test-Data Intelligence Contracts
// ─────────────────────────────────────────────────────────────────────────────

export const TestDataClassificationSchema = z.enum([
  'static_config',
  'authentication',
  'business_test_data',
  'runtime_generated',
]);
export type TestDataClassification = z.infer<typeof TestDataClassificationSchema>;

export const TestDataCleanupPolicySchema = z.enum([
  'unique_per_vu',
  'recycle',
  'stop_thread',
  'cleanup_after_run',
]);
export type TestDataCleanupPolicy = z.infer<typeof TestDataCleanupPolicySchema>;

export const TestDataBindingSchema = z.object({
  id: SafeIdentifierSchema,
  name: SafeIdentifierSchema,
  classification: TestDataClassificationSchema,
  columnNames: z.array(z.string().min(1)).default([]),
  csvFilePath: z.string().optional(),
  secretRefName: SafeIdentifierSchema.optional(),
  envVarName: z.string().optional(),
  allocationPolicy: z.enum([
    'unique_per_vu',
    'per_iteration',
    'shared_read_only',
    'runtime_extracted',
  ]),
  cleanupPolicy: TestDataCleanupPolicySchema,
  rowCount: z.number().int().nonnegative().default(0),
  minRequiredRows: z.number().int().nonnegative().default(0),
  uniquePerVu: z.boolean().default(false),
  usedInStepIds: z.array(SafeIdentifierSchema).default([]),
  validated: z.boolean().default(false),
});
export type TestDataBinding = z.infer<typeof TestDataBindingSchema>;

export const TestDataDatasetArtifactSchema = z.object({
  name: z.string().min(1),
  filePath: z.string().min(1),
  sha256: z.string().length(64),
  rowCount: z.number().int().nonnegative(),
  columns: z.array(z.string().min(1)),
});
export type TestDataDatasetArtifact = z.infer<typeof TestDataDatasetArtifactSchema>;

export const TestDataPlanSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  journeyId: SafeIdentifierSchema,
  virtualUsers: z.number().int().positive().default(1),
  bindings: z.array(TestDataBindingSchema).default([]),
  datasetArtifacts: z.array(TestDataDatasetArtifactSchema).default([]),
  collisionRiskDetected: z.boolean().default(false),
  availabilityPassed: z.boolean().default(true),
  secretsClean: z.boolean().default(true),
  validationErrors: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  generatedAt: IsoTimestampSchema,
});
export type TestDataPlan = z.infer<typeof TestDataPlanSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// P13.7 One-User Replay & Validation Contracts
// ─────────────────────────────────────────────────────────────────────────────

export const ReplayStepResultSchema = z.object({
  stepId: SafeIdentifierSchema.optional(),
  label: z.string().min(1),
  method: z.string().optional(),
  url: z.string().optional(),
  statusCode: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  success: z.boolean(),
  assertionPassed: z.boolean(),
  correlationValid: z.boolean(),
  unresolvedPlaceholders: z.array(z.string()).default([]),
  failureReason: z.string().optional(),
});
export type ReplayStepResult = z.infer<typeof ReplayStepResultSchema>;

export const OneUserReplayReportSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  replayId: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  journeyId: SafeIdentifierSchema,
  scriptPath: z.string().min(1),
  scriptSha256: z.string().length(64),
  engine: z.enum(['jmeter', 'k6']),
  engineVersion: z.string().optional(),
  passed: z.boolean(),
  authorizationVerified: z.boolean(),
  authenticationPassed: z.boolean(),
  correlationValidationPassed: z.boolean(),
  stepOrderingValid: z.boolean(),
  assertionsPassed: z.boolean(),
  totalSteps: z.number().int().nonnegative(),
  passedSteps: z.number().int().nonnegative(),
  failedSteps: z.number().int().nonnegative(),
  failedRequests: z.array(ReplayStepResultSchema).default([]),
  stepResults: z.array(ReplayStepResultSchema).default([]),
  unresolvedPlaceholders: z.array(z.string()).default([]),
  jtlPath: z.string().optional(),
  jtlSha256: z.string().length(64).optional(),
  reportJsonPath: z.string().optional(),
  reportMarkdownPath: z.string().optional(),
  reportSha256: z.string().length(64).optional(),
  diagnostics: z.array(z.string()).default([]),
  executedAt: IsoTimestampSchema,
  durationMs: z.number().nonnegative(),
});
export type OneUserReplayReport = z.infer<typeof OneUserReplayReportSchema>;
