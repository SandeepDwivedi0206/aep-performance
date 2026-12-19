import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  EvidenceReferenceSchema,
  IsoTimestampSchema,
  SafeIdentifierSchema,
} from './contracts.js';
import { HttpMethodSchema, SecretReferenceSchema } from './discovery-contracts.js';

export const AuthMechanismTypeSchema = z.enum([
  'none',
  'form_login',
  'json_login_api',
  'bearer_jwt',
  'oauth2_client_credentials',
  'oauth2_authorization_code_pkce',
  'oauth2_password',
  'oidc',
  'cookie_session',
  'httponly_cookie',
  'bff_session',
  'api_key',
  'basic',
  'csrf_form',
  'hmac_signature',
  'custom',
]);
export type AuthMechanismType = z.infer<typeof AuthMechanismTypeSchema>;

export const TokenKindSchema = z.enum([
  'access_token',
  'refresh_token',
  'id_token',
  'session_cookie',
  'csrf_token',
  'api_key',
]);
export type TokenKind = z.infer<typeof TokenKindSchema>;

export const CookieAttributesMetadataSchema = z.object({
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  domain: z.string().min(1).optional(),
});
export type CookieAttributesMetadata = z.infer<typeof CookieAttributesMetadataSchema>;

export const TokenLifecycleMetadataSchema = z.object({
  tokenKind: TokenKindSchema,
  extractionLocation: z.enum([
    'json_body',
    'header',
    'cookie',
    'regex_body',
    'redirect_fragment',
    'redirect_query',
  ]),
  extractionExpression: z.string().min(1),
  injectionLocation: z.enum(['header', 'cookie', 'query', 'body']),
  injectionTargetName: z.string().min(1),
  injectionTemplate: z.string().min(1),
  estimatedTtlSeconds: z.number().int().positive().optional(),
  refreshBeforeExpirySeconds: z.number().int().nonnegative().default(30),
  rotatesOnRefresh: z.boolean().default(false),
  jwtClaimKeys: z.array(z.string().min(1)).default([]),
  cookieAttributes: CookieAttributesMetadataSchema.optional(),
});
export type TokenLifecycleMetadata = z.infer<typeof TokenLifecycleMetadataSchema>;

export const AuthEndpointDependencySchema = z.object({
  endpointId: SafeIdentifierSchema,
  method: HttpMethodSchema,
  normalizedPath: z.string().min(1),
  requiresAuth: z.boolean().default(false),
  authScheme: z.string().min(1).optional(),
  tokenSource: z.string().min(1).optional(),
  requiredTokenKinds: z.array(TokenKindSchema).default([]),
  requiredScopes: z.array(z.string().min(1)).default([]),
  authHeaderOrCookieNames: z.array(z.string().min(1)).default([]),
  cookieSessionDependency: z.boolean().default(false),
  refreshBehavior: z
    .enum(['none', 'refresh_token', 'reauthenticate', 'bff_session'])
    .default('none'),
  observedChallengeStatuses: z.array(z.number().int().min(100).max(599)).default([]),
  wwwAuthenticateSchemes: z.array(z.string().min(1)).default([]),
  requiresCsrf: z.boolean().default(false),
  canTriggerReauth: z.boolean().default(false),
  verificationStatus: z
    .enum(['discovered', 'verified', 'failed', 'blocked', 'requires_review'])
    .default('discovered'),
  confidence: z.number().min(0).max(1).default(0.75),
});
export type AuthEndpointDependency = z.infer<typeof AuthEndpointDependencySchema>;

export const SessionIsolationModeSchema = z.enum([
  'per_vu_isolated',
  'shared_setup_token',
  'per_iteration_fresh',
  'credential_pool_per_vu',
]);
export type SessionIsolationMode = z.infer<typeof SessionIsolationModeSchema>;

export const AuthFailurePolicySchema = z.object({
  failClosed: z.boolean().default(true),
  reauthOnStatuses: z.array(z.number().int().min(100).max(599)).default([401]),
  maxReauthRetriesPerIteration: z.number().int().min(0).max(3).default(1),
  abortVuOnAuthFailure: z.boolean().default(true),
});
export type AuthFailurePolicy = z.infer<typeof AuthFailurePolicySchema>;

export const SetCookieObservationMetadataSchema = z.object({
  name: z.string().min(1),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  domain: z.string().min(1).optional(),
});
export type SetCookieObservationMetadata = z.infer<typeof SetCookieObservationMetadataSchema>;

export const TokenFieldPathObservationSchema = z.object({
  path: z.string().min(1),
  fieldName: z.string().min(1),
  looksLikeJwt: z.boolean().default(false),
  estimatedTtlSeconds: z.number().int().positive().optional(),
});
export type TokenFieldPathObservation = z.infer<typeof TokenFieldPathObservationSchema>;

export const OAuthObservationSignalsSchema = z.object({
  grantType: z.string().min(1).optional(),
  hasPkce: z.boolean().optional(),
  hasRefreshToken: z.boolean().optional(),
  hasIdToken: z.boolean().optional(),
  scopes: z.array(z.string().min(1)).optional(),
});
export type OAuthObservationSignals = z.infer<typeof OAuthObservationSignalsSchema>;

export const SanitizedAuthObservationSchema = z.object({
  method: HttpMethodSchema,
  redactedUrl: z.string().min(1),
  origin: z.string().min(1),
  normalizedPath: z.string().min(1),
  status: z.number().int().min(0).max(599),
  wwwAuthenticate: z.string().optional(),
  requestHeaderNames: z.array(z.string().min(1)).default([]),
  responseHeaderNames: z.array(z.string().min(1)).default([]),
  setCookieMetadata: z.array(SetCookieObservationMetadataSchema).default([]),
  tokenFieldPaths: z.array(TokenFieldPathObservationSchema).default([]),
  oauthSignals: OAuthObservationSignalsSchema.optional(),
  redirectTargetOrigin: z.string().min(1).optional(),
  timestamp: IsoTimestampSchema,
  source: z.enum(['browser', 'har', 'openapi', 'http_probe']),
});
export type SanitizedAuthObservation = z.infer<typeof SanitizedAuthObservationSchema>;

export const AuthenticationProfileEndpointsSchema = z.object({
  login: z.string().min(1).optional(),
  authorize: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  refresh: z.string().min(1).optional(),
  logout: z.string().min(1).optional(),
  csrf: z.string().min(1).optional(),
  jwks: z.string().min(1).optional(),
});
export type AuthenticationProfileEndpoints = z.infer<typeof AuthenticationProfileEndpointsSchema>;

export const CsrfProtectionMetadataSchema = z.object({
  enabled: z.boolean().default(false),
  headerName: z.string().min(1).optional(),
  fieldName: z.string().min(1).optional(),
  cookieName: z.string().min(1).optional(),
  sourceEndpoint: z.string().min(1).optional(),
});
export type CsrfProtectionMetadata = z.infer<typeof CsrfProtectionMetadataSchema>;

export const AuthenticationProfileSchema = z.object({
  schemaVersion: z.string().default(CURRENT_SCHEMA_VERSION),
  id: SafeIdentifierSchema,
  applicationId: SafeIdentifierSchema,
  environment: z.string().min(1).default('local'),
  primaryMechanism: AuthMechanismTypeSchema.default('none'),
  detectedMechanisms: z.array(AuthMechanismTypeSchema).default([]),
  allowedOrigins: z.array(z.string().min(1)).default([]),
  idpOrigins: z.array(z.string().min(1)).default([]),
  authEndpoints: AuthenticationProfileEndpointsSchema.default({}),
  tokens: z.array(TokenLifecycleMetadataSchema).default([]),
  csrfProtection: CsrfProtectionMetadataSchema.optional(),
  endpointDependencies: z.array(AuthEndpointDependencySchema).default([]),
  sessionIsolation: SessionIsolationModeSchema.default('per_vu_isolated'),
  failurePolicy: AuthFailurePolicySchema.default({}),
  requiredSecretRefs: z.array(SecretReferenceSchema).default([]),
  approvalRequiredForLiveAuth: z.boolean().default(true),
  confidence: z.number().min(0).max(1).default(0.75),
  evidence: z.array(EvidenceReferenceSchema).default([]),
  generatedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type AuthenticationProfile = z.infer<typeof AuthenticationProfileSchema>;
