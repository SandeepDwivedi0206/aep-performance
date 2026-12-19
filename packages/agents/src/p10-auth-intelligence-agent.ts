import { detectUnredactedSecrets, redactUnknownValue, validateOriginSafety } from '@ape/policy';
import {
  AgentDefinitionSchema,
  AgentResultSchema,
  AuthFlowModelSchema,
  AuthenticationProfileSchema,
  CURRENT_SCHEMA_VERSION,
  EndpointInventorySchema,
  SanitizedAuthObservationSchema,
  assertNoRawSecretsInSerializedData,
  type AgentBlocker,
  type AgentContext,
  type AgentDefinition,
  type AgentFinding,
  type AgentTask,
  type AuthEndpointDependency,
  type AuthMechanismType,
  type AuthenticationProfile,
  type EvidenceReference,
  type RecommendedNextAction,
  type SanitizedAuthObservation,
  type TokenKind,
  type TokenLifecycleMetadata,
  type ValidatedAgentResult,
} from '@ape/shared';
import type { AgentRegistry } from './agent-registry.js';

function nowIso(): string {
  return new Date().toISOString();
}

export const P10_AUTH_INTELLIGENCE_AGENT_DEFINITION: AgentDefinition = AgentDefinitionSchema.parse({
  id: 'p10-auth-intelligence-agent',
  name: 'Authentication Intelligence Agent',
  version: '1.0.0',
  description:
    'Discovers, validates, and models enterprise authentication mechanisms (JSON/form login, Bearer/JWT, OAuth 2.0, OIDC, session/HttpOnly cookies, refresh tokens, BFF sessions) into a sanitized AuthenticationProfile with strict origin enforcement and zero raw secret persistence.',
  capabilities: [
    {
      id: 'authentication-intelligence',
      name: 'Authentication Intelligence',
      category: 'discovery',
      description:
        'Analyze sanitized auth traffic, OpenAPI security schemes, and endpoint inventories into a verified AuthenticationProfile.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 10,
    },
    {
      id: 'auth-discovery',
      name: 'Authentication Flow Discovery',
      category: 'discovery',
      description:
        'Discover authentication flows, token field paths, cookie attributes, refresh mechanics, and secret references.',
      readOnly: true,
      requiresApproval: false,
      specializationWeight: 9,
    },
  ],
  specializationTags: [
    'authentication',
    'oauth2',
    'oidc',
    'jwt',
    'httponly-cookie',
    'bff-session',
    'token-lifecycle',
  ],
  tags: ['p10', 'auth', 'authentication-intelligence', 'security'],
  readOnlyByDefault: true,
  requiresApproval: false,
  maxConcurrency: 2,
  deterministicTestAgent: true,
});

function buildBlockedResult(params: {
  task: AgentTask;
  startedAt: string;
  summary: string;
  blockers: AgentBlocker[];
  findings?: AgentFinding[];
}): ValidatedAgentResult {
  const completedAt = nowIso();
  return AgentResultSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    taskId: params.task.id,
    agentId: P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id,
    status: 'blocked',
    summary: params.summary,
    output: {},
    findings: params.findings ?? [],
    evidence: [],
    blockers: params.blockers,
    missingInformation: [],
    investigationRequests: [],
    recommendedNextActions: [],
    memoryRecordIds: [],
    confidence: 0.95,
    timestamps: {
      startedAt: params.startedAt,
      completedAt,
      durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(params.startedAt)),
    },
  });
}

function synthesizeProfileFromInputs(params: {
  appId: string;
  environment: string;
  baseUrl: string;
  observations: readonly SanitizedAuthObservation[];
  taskInput: Record<string, unknown>;
  now: string;
}): AuthenticationProfile {
  const { appId, environment, baseUrl, observations, taskInput, now } = params;
  const origin = new URL(baseUrl).origin.toLowerCase();

  const parsedInventory = EndpointInventorySchema.safeParse(taskInput['endpointInventory']);
  const parsedAuthModel = AuthFlowModelSchema.safeParse(taskInput['authModel']);

  const detected = new Set<AuthMechanismType>();
  const tokens: TokenLifecycleMetadata[] = [];
  const seenTokens = new Set<string>();
  const authEndpoints: AuthenticationProfile['authEndpoints'] = {};

  for (const obs of observations) {
    if (obs.method === 'POST' && /\/(?:login|signin|sign-in)\b/i.test(obs.normalizedPath)) {
      authEndpoints.login = authEndpoints.login ?? obs.normalizedPath;
    }
    if (obs.method === 'POST' && /\/(?:oauth2?\/)?token\b/i.test(obs.normalizedPath)) {
      authEndpoints.token = authEndpoints.token ?? obs.normalizedPath;
    }
    if (obs.method === 'POST' && /\/refresh\b/i.test(obs.normalizedPath)) {
      authEndpoints.refresh = authEndpoints.refresh ?? obs.normalizedPath;
    }
    if (obs.oauthSignals) {
      if (obs.oauthSignals.hasIdToken || obs.oauthSignals.scopes?.includes('openid')) {
        detected.add('oidc');
      } else if (obs.oauthSignals.grantType === 'client_credentials') {
        detected.add('oauth2_client_credentials');
      } else if (obs.oauthSignals.hasPkce) {
        detected.add('oauth2_authorization_code_pkce');
      } else if (obs.oauthSignals.grantType === 'password') {
        detected.add('oauth2_password');
      }
    }
    for (const c of obs.setCookieMetadata) {
      detected.add(c.httpOnly ? 'httponly_cookie' : 'cookie_session');
      const key = `cookie:${c.name}`;
      if (!seenTokens.has(key)) {
        seenTokens.add(key);
        tokens.push({
          tokenKind: 'session_cookie',
          extractionLocation: 'cookie',
          extractionExpression: c.name,
          injectionLocation: 'cookie',
          injectionTargetName: c.name,
          injectionTemplate: `${c.name}={{${c.name}}}`,
          refreshBeforeExpirySeconds: 30,
          rotatesOnRefresh: false,
          jwtClaimKeys: [],
          cookieAttributes: {
            httpOnly: c.httpOnly,
            secure: c.secure,
            ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            ...(c.path ? { path: c.path } : {}),
            ...(c.domain ? { domain: c.domain } : {}),
          },
        });
      }
    }
    for (const t of obs.tokenFieldPaths) {
      if (/^(?:expires[_-]?in|ttl)$/i.test(t.fieldName)) continue;
      const kind: TokenKind = /refresh/i.test(t.fieldName)
        ? 'refresh_token'
        : /id[_-]?token/i.test(t.fieldName)
          ? 'id_token'
          : /csrf|xsrf/i.test(t.fieldName)
            ? 'csrf_token'
            : 'access_token';
      if (kind === 'access_token') {
        detected.add(t.looksLikeJwt ? 'bearer_jwt' : 'json_login_api');
      }
      const key = `json:${kind}:${t.path}`;
      if (!seenTokens.has(key)) {
        seenTokens.add(key);
        tokens.push({
          tokenKind: kind,
          extractionLocation: 'json_body',
          extractionExpression: t.path,
          injectionLocation: kind === 'refresh_token' ? 'body' : 'header',
          injectionTargetName:
            kind === 'refresh_token'
              ? t.fieldName
              : kind === 'csrf_token'
                ? 'X-CSRF-Token'
                : 'Authorization',
          injectionTemplate:
            kind === 'access_token' ? `Bearer {{${t.fieldName}}}` : `{{${t.fieldName}}}`,
          ...(t.estimatedTtlSeconds ? { estimatedTtlSeconds: t.estimatedTtlSeconds } : {}),
          refreshBeforeExpirySeconds: 30,
          rotatesOnRefresh: kind === 'refresh_token',
          jwtClaimKeys: [],
        });
      }
    }
  }

  if (parsedAuthModel.success) {
    const fm = parsedAuthModel.data;
    if (fm.loginEndpoints[0] && !authEndpoints.login) authEndpoints.login = fm.loginEndpoints[0];
    if (fm.refreshEndpoints[0] && !authEndpoints.refresh)
      authEndpoints.refresh = fm.refreshEndpoints[0];
    for (const s of fm.strategies) {
      if (s === 'bearer_jwt') detected.add('bearer_jwt');
      else if (s === 'cookie_session') detected.add('cookie_session');
      else if (s === 'oauth2') detected.add('oauth2_client_credentials');
      else if (s === 'api_key') detected.add('api_key');
      else if (s === 'basic') detected.add('basic');
    }
  }

  const endpointDependencies: AuthEndpointDependency[] = [];
  if (parsedInventory.success) {
    for (const ep of parsedInventory.data.endpoints) {
      if (ep.requiresAuth) {
        if (detected.size === 0) {
          detected.add('bearer_jwt');
        }
        endpointDependencies.push({
          endpointId: ep.id,
          method: ep.method,
          normalizedPath: ep.normalizedPath,
          requiresAuth: true,
          requiredTokenKinds: ['access_token'],
          requiredScopes: [],
          authHeaderOrCookieNames: ['Authorization'],
          cookieSessionDependency: false,
          refreshBehavior: authEndpoints.refresh ? 'refresh_token' : 'reauthenticate',
          observedChallengeStatuses: [],
          wwwAuthenticateSchemes: [],
          requiresCsrf: false,
          canTriggerReauth: true,
          verificationStatus: 'discovered',
          confidence: 0.8,
        });
      }
    }
  }

  const mechanismsList: AuthMechanismType[] = detected.size > 0 ? Array.from(detected) : ['none'];
  const primaryMechanism = mechanismsList[0] ?? 'none';

  const requiredSecretRefs =
    parsedAuthModel.success && parsedAuthModel.data.requiredSecretRefs.length > 0
      ? parsedAuthModel.data.requiredSecretRefs
      : primaryMechanism !== 'none'
        ? [
            {
              name: 'auth-username',
              source: 'env' as const,
              key: 'APE_AUTH_USERNAME',
              required: true,
              description: 'Test account username reference',
            },
            {
              name: 'auth-password',
              source: 'env' as const,
              key: 'APE_AUTH_PASSWORD',
              required: true,
              description: 'Test account password reference',
            },
          ]
        : [];

  return AuthenticationProfileSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: `authprof-${appId}`,
    applicationId: appId,
    environment,
    primaryMechanism,
    detectedMechanisms: mechanismsList,
    allowedOrigins: [origin],
    idpOrigins: [],
    authEndpoints,
    tokens,
    endpointDependencies,
    sessionIsolation: 'per_vu_isolated',
    failurePolicy: {
      failClosed: true,
      reauthOnStatuses: [401],
      maxReauthRetriesPerIteration: 1,
      abortVuOnAuthFailure: true,
    },
    requiredSecretRefs,
    approvalRequiredForLiveAuth: true,
    confidence: observations.length > 0 ? 0.9 : 0.75,
    evidence: [],
    generatedAt: now,
    updatedAt: now,
  });
}

/**
 * Registers the P10 Authentication Intelligence specialist agent.
 * Strictly filesystem-free: persists exclusively via `context.memory.putJson`.
 */
export function registerP10AuthIntelligenceAgent(registry: AgentRegistry): void {
  registry.register(
    P10_AUTH_INTELLIGENCE_AGENT_DEFINITION,
    async (task: AgentTask, context: AgentContext): Promise<ValidatedAgentResult> => {
      const startedAt = nowIso();
      const appId = task.applicationId ?? String(task.input['applicationId'] ?? 'default-app');
      const environment = String(task.input['environment'] ?? 'local');
      const baseUrl = String(task.input['baseUrl'] ?? task.targetUrl ?? 'http://localhost:3000');

      const allowedOrigins = Array.isArray(task.input['allowedOrigins'])
        ? (task.input['allowedOrigins'] as string[])
        : [];
      const allowedDomains = Array.isArray(task.input['allowedDomains'])
        ? (task.input['allowedDomains'] as string[])
        : ['localhost', '127.0.0.1'];

      // 1. Validate target origin safety via @ape/policy (fail-closed)
      const originCheck = validateOriginSafety(baseUrl, allowedOrigins, allowedDomains);
      if (!originCheck.safe) {
        return buildBlockedResult({
          task,
          startedAt,
          summary: `Authentication intelligence blocked: target origin "${baseUrl}" failed origin safety validation.`,
          blockers: [
            {
              code: 'AUTH_ORIGIN_UNAUTHORIZED',
              reason: originCheck.reason ?? `Unauthorized authentication origin "${baseUrl}"`,
              recoverable: false,
              requiresApproval: false,
            },
          ],
        });
      }

      // 2. Parse explicit AuthenticationProfile or synthesize from sanitized observations/inputs
      const rawObservations = Array.isArray(task.input['authObservations'])
        ? task.input['authObservations']
            .map((item) => SanitizedAuthObservationSchema.safeParse(item))
            .filter((r) => r.success)
            .map((r) => r.data)
        : [];

      // Validate every observation origin against allowedOrigins/allowedDomains
      for (const obs of rawObservations) {
        const obsCheck = validateOriginSafety(obs.redactedUrl, allowedOrigins, allowedDomains);
        if (!obsCheck.safe) {
          return buildBlockedResult({
            task,
            startedAt,
            summary: `Authentication intelligence blocked: observed auth traffic origin "${obs.origin}" is unauthorized.`,
            blockers: [
              {
                code: 'AUTH_ORIGIN_UNAUTHORIZED',
                reason: obsCheck.reason ?? `Unauthorized observed auth origin "${obs.origin}"`,
                recoverable: false,
                requiresApproval: false,
              },
            ],
          });
        }
      }

      const parsedExplicit = AuthenticationProfileSchema.safeParse(task.input['authProfile']);
      const profile: AuthenticationProfile = parsedExplicit.success
        ? parsedExplicit.data
        : synthesizeProfileFromInputs({
            appId,
            environment,
            baseUrl,
            observations: rawObservations,
            taskInput: task.input,
            now: startedAt,
          });

      // 3. Fail-closed checks: zero raw secrets & mandatory secret refs when auth is required
      const serialized = JSON.stringify(profile);
      const leaked = detectUnredactedSecrets(serialized);
      if (leaked.length > 0) {
        return buildBlockedResult({
          task,
          startedAt,
          summary: `Authentication intelligence blocked: detected potential unredacted secret patterns (${leaked.join(', ')}).`,
          blockers: [
            {
              code: 'AUTH_UNREDACTED_SECRET_BLOCKED',
              reason: `Refused to persist AuthenticationProfile containing raw secret patterns: ${leaked.join(', ')}`,
              recoverable: false,
              requiresApproval: false,
            },
          ],
        });
      }
      assertNoRawSecretsInSerializedData(profile, `p10-auth-intelligence-agent(${appId})`);

      if (
        profile.primaryMechanism !== 'none' &&
        profile.failurePolicy.failClosed &&
        profile.requiredSecretRefs.length === 0
      ) {
        return buildBlockedResult({
          task,
          startedAt,
          summary: `Authentication intelligence failed closed for "${appId}": mechanism "${profile.primaryMechanism}" has no requiredSecretRefs configured.`,
          blockers: [
            {
              code: 'AUTH_UNRESOLVED_SECRETS',
              reason: `Mechanism "${profile.primaryMechanism}" requires secret references (env or local vault) before correlation/script generation.`,
              recoverable: true,
              requiresApproval: false,
              missingKeys: ['requiredSecretRefs'],
            },
          ],
        });
      }

      // 4. Persist sanitized AuthenticationProfile into local memory under 'applications'
      const memoryRecord = await context.memory.putJson({
        id: `auth-profile-${appId}`,
        applicationId: appId,
        category: 'applications',
        title: `Authentication Profile: ${appId} (${profile.primaryMechanism})`,
        tags: ['p10', 'auth-profile', profile.primaryMechanism, environment],
        content: redactUnknownValue(profile).value as Record<string, unknown>,
        confidence: profile.confidence,
      });

      const completedAt = nowIso();
      const protectedCount = profile.endpointDependencies.filter((d) => d.requiresAuth).length;

      const findings: AgentFinding[] = [
        {
          id: `find-p10-auth-${task.id}`,
          category: 'authentication-intelligence',
          summary: `Discovered primary authentication mechanism "${profile.primaryMechanism}" (${profile.tokens.length} token extractor(s), ${protectedCount} protected endpoint(s), isolation=${profile.sessionIsolation})`,
          severity: 'info',
          subject: `app:${appId}`,
          attribute: 'authenticationProfile',
          value: profile.primaryMechanism,
          details: {
            profileId: profile.id,
            detectedMechanisms: profile.detectedMechanisms,
            tokenCount: profile.tokens.length,
            protectedEndpointCount: protectedCount,
            sessionIsolation: profile.sessionIsolation,
            requiredSecretRefCount: profile.requiredSecretRefs.length,
          },
        },
      ];

      const evidence: EvidenceReference[] = [
        ...profile.evidence,
        {
          id: `ev-p10-auth-${task.id}`,
          type: 'memory_record',
          source: P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id,
          summary: `Persisted sanitized AuthenticationProfile "${profile.id}" for "${appId}" with zero raw secrets`,
          capturedAt: completedAt,
          sourceTaskId: task.id,
          sourceAgentId: P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id,
        },
      ];

      const recommendedNextActions: RecommendedNextAction[] = [
        {
          actionId: `act-corr-from-auth-${task.id}`,
          title: `Run auth-aware correlation analysis for ${appId}`,
          requiredCapability: 'correlation-analysis',
          rationale: `AuthenticationProfile (${profile.primaryMechanism}) is ready for dynamic token/cookie correlation planning.`,
          priority: 8,
          input: {
            applicationId: appId,
            environment,
            authProfileId: profile.id,
            authProfileMemoryId: memoryRecord.id,
          },
        },
      ];

      return AgentResultSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        taskId: task.id,
        agentId: P10_AUTH_INTELLIGENCE_AGENT_DEFINITION.id,
        status: 'completed',
        summary: `Modeled AuthenticationProfile for "${appId}": primary=${profile.primaryMechanism}, tokens=${profile.tokens.length}, protectedEndpoints=${protectedCount}, isolation=${profile.sessionIsolation}.`,
        output: redactUnknownValue({
          applicationId: appId,
          profileId: profile.id,
          primaryMechanism: profile.primaryMechanism,
          detectedMechanisms: profile.detectedMechanisms,
          tokenCount: profile.tokens.length,
          protectedEndpointCount: protectedCount,
          sessionIsolation: profile.sessionIsolation,
          memoryRecordId: memoryRecord.id,
        }).value as Record<string, unknown>,
        findings,
        evidence,
        blockers: [],
        missingInformation: [],
        investigationRequests: [],
        recommendedNextActions,
        memoryRecordIds: [memoryRecord.id],
        confidence: profile.confidence,
        timestamps: {
          startedAt,
          completedAt,
          durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
        },
      });
    },
  );
}
