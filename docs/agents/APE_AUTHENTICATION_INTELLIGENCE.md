# APE Authentication Intelligence & Token Correlation Guide

**Core Contracts:** `packages/shared/src/auth-contracts.ts`
**Observation & Analysis:** `packages/integrations/src/auth-traffic-observer.ts`, `packages/integrations/src/har-discovery.ts`
**Runtime Token Lifecycle:** `packages/integrations/src/token-lifecycle-manager.ts`
**Script Compilation:** `packages/integrations/src/script-generation.ts`
**Memory Persistence:** `packages/memory/src/auth-profile-memory.ts`
**Specialist Agents:** `p10-auth-intelligence-agent` (`packages/agents/src/p10-auth-intelligence-agent.ts`) & `live-auth-intelligence-agent` (`packages/runtime/src/live-agent-bindings.ts`)

---

## 1. Supported Authentication Mechanisms

`AuthMechanismTypeSchema` (`packages/shared/src/auth-contracts.ts`) models all enterprise web and API authentication patterns:

| Mechanism (`AuthMechanismType`)  | Description                                                                            | Typical Token / Session Artifacts                                       |
| -------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `form_login`                     | HTML form-based login (`application/x-www-form-urlencoded`)                            | Session cookie, optional CSRF token                                     |
| `json_login_api`                 | JSON API login (e.g., `POST /api/login`) with arbitrary nested response fields         | Access token (e.g. `$.data.session.token`), optional refresh token      |
| `bearer_jwt`                     | `Authorization: Bearer <jwt>` with JWT structural TTL (`exp`/`iat`) inspection         | Access token (JWT), optional refresh token                              |
| `oauth2_client_credentials`      | OAuth 2.0 `grant_type=client_credentials` machine-to-machine token exchange            | Access token, scopes                                                    |
| `oauth2_authorization_code_pkce` | OAuth 2.0 Authorization Code flow with PKCE (`code_challenge` / `code_verifier`)       | Access token, refresh token, scopes                                     |
| `oauth2_password`                | OAuth 2.0 Resource Owner Password Credentials grant (`grant_type=password`)            | Access token, refresh token                                             |
| `oidc`                           | OpenID Connect (`openid` scope, `id_token`, JWKS metadata)                             | Access token, `id_token`, refresh token                                 |
| `cookie_session`                 | Standard session cookie authentication                                                 | `session_cookie` (`Cookie` header propagation)                          |
| `httponly_cookie`                | `HttpOnly` / `Secure` / `SameSite` server-managed session cookies                      | `session_cookie` (metadata only; value never exposed to scripts/memory) |
| `bff_session`                    | Backend-for-Frontend session proxy where browser holds cookie and BFF holds IdP tokens | `session_cookie`, optional CSRF token                                   |
| `api_key`                        | Static or rotated API key passed in header or query parameter                          | `api_key` (`X-API-Key` or query param)                                  |
| `basic`                          | HTTP Basic authentication (`Authorization: Basic ...`)                                 | Encoded credentials from `LocalSecretProvider` / env                    |
| `csrf_form`                      | Anti-CSRF token extraction & header/form injection (`X-CSRF-Token`, `_csrf`)           | `csrf_token`                                                            |
| `hmac_signature`                 | Request signing / HMAC authentication                                                  | Secret signing key reference                                            |
| `custom` / `none`                | Custom header/token schemes or unauthenticated public surfaces                         | Custom extractors or none                                               |

---

## 2. Policy-Governed Observation (`AuthorizedAuthTrafficObserver` & HAR Redaction)

`AuthorizedAuthTrafficObserver` (`packages/integrations/src/auth-traffic-observer.ts`) inspects authentication traffic across four sources while enforcing `PolicyEngine.assertAuthOriginAllowed` on every request, response, and redirect URL:

1. **HTTP Exchanges (`observeHttpExchange`)**: Captures method, redacted URL, normalized path, status, `WWW-Authenticate` schemes, header names (never values), `Set-Cookie` attribute metadata (`name`, `httpOnly`, `secure`, `sameSite`, `path`, `domain`), nested JSON token field paths (`extractNestedTokenFieldPaths`), and OAuth2/OIDC signals (`grantType`, `hasPkce`, `hasRefreshToken`, `hasIdToken`, `scopes`).
2. **HAR Captures (`observeHar` & `redactHarDocument`)**:
   - `extractAuthObservationsFromHar` (`packages/integrations/src/har-discovery.ts`) extracts `SanitizedAuthObservation` records from HAR entries, supporting arbitrary nested token fields (e.g. `$.data.session.token`, `$.auth.jwt`, `$.access_token`) and in-memory JWT structural TTL estimation (`inspectJwtStructureInMemory` — parses claim keys and `exp - iat` without retaining the raw JWT).
   - `redactHarDocument(harJson)` strips sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`), query parameters, cookies, and secret body fields before any HAR artifact is persisted or shared.
3. **Browser Exploration Traces (`observeBrowserTrace`)**: Inspects `BrowserExplorationTrace` network calls and pages for login forms, auth redirects, and protected API calls.
4. **OpenAPI Specifications (`observeOpenApi`)**: Maps `components.securitySchemes` (`http/bearer`, `http/basic`, `apiKey`, `oauth2`, `openIdConnect`) and operation-level `security` requirements into `SanitizedAuthObservation` records.

Every observation is validated against `SanitizedAuthObservationSchema` and contains **zero raw tokens, passwords, or cookie values**.

---

## 3. `AuthenticationProfileSchema` & API Auth Dependencies

`analyzeAuthenticationProfile(...)` synthesizes observations, endpoint inventories, and `AuthFlowModel` inputs into a canonical `AuthenticationProfile` (`AuthenticationProfileSchema`):

- **`primaryMechanism` & `detectedMechanisms`**: Ranked authentication mechanism(s).
- **`allowedOrigins` & `idpOrigins`**: Explicitly authorized application and identity provider origins.
- **`authEndpoints`**: Discovered `login`, `authorize`, `token`, `refresh`, `logout`, `csrf`, and `jwks` paths.
- **`tokens` (`TokenLifecycleMetadata[]`)**: For each token (`access_token`, `refresh_token`, `id_token`, `session_cookie`, `csrf_token`, `api_key`):
  - `extractionLocation` (`json_body`, `header`, `cookie`, `regex_body`, `redirect_fragment`, `redirect_query`) & `extractionExpression` (e.g., `$.data.session.token`).
  - `injectionLocation` (`header`, `cookie`, `query`, `body`), `injectionTargetName`, and `injectionTemplate` (e.g., `Bearer {{access_token}}`).
  - `estimatedTtlSeconds`, `refreshBeforeExpirySeconds` (default `30`), `rotatesOnRefresh`, `jwtClaimKeys`, and `cookieAttributes`.
- **`endpointDependencies` (`AuthEndpointDependency[]`)**: Maps every discovered endpoint (`endpointId`, `method`, `normalizedPath`) to `requiresAuth`, `authScheme`, `tokenSource`, `requiredTokenKinds`, `requiredScopes`, `authHeaderOrCookieNames`, `cookieSessionDependency`, `refreshBehavior` (`none`, `refresh_token`, `reauthenticate`, `bff_session`), `observedChallengeStatuses`, `wwwAuthenticateSchemes`, `requiresCsrf`, `canTriggerReauth`, `verificationStatus`, and `confidence`.
- **`sessionIsolation`**: `per_vu_isolated` (default), `shared_setup_token`, `per_iteration_fresh`, or `credential_pool_per_vu`.
- **`failurePolicy`**: `failClosed: true`, `reauthOnStatuses: [401]`, `maxReauthRetriesPerIteration: 1`, `abortVuOnAuthFailure: true`.
- **`requiredSecretRefs`**: References (`env` or `local_vault_ref`) only — never raw values.

Profiles are persisted via `AuthProfileStore` (`artifacts/<appId>/auth/authentication-profile.json`) and `saveSanitizedAuthProfile` (`.ape/memory/applications/<appId>/auth-profile-<appId>.json`), both guarded by `assertNoRawSecretsInSerializedData`.

---

## 4. In-Memory `TokenLifecycleManager`

`TokenLifecycleManager` (`packages/integrations/src/token-lifecycle-manager.ts`) executes live authentication and token maintenance strictly in memory:

- **Per-VU Session Isolation**: Default session key is `${applicationId}:${environment}:${vuId}` (`per_vu_isolated`), preventing cross-VU token/cookie contamination. (`shared_setup_token` uses `${applicationId}:${environment}:shared` when explicitly configured.)
- **Proactive Expiration Tracking**: Computes `expiresAtMs` from `expires_in`/`ttl` response fields, JWT `exp` claims, or `defaultTokenTtlSeconds`, refreshing automatically before `expiresAtMs - refreshBeforeExpirySeconds * 1000`.
- **Single-Flight Refresh Coalescing**: Maintains an `inFlightRefresh` map keyed by `sessionKey` so concurrent requests for the same session coalesce into a single refresh call instead of triggering refresh stampedes.
- **Bounded `401` Re-Authentication**: On `401` responses, attempts refresh or re-login up to `failurePolicy.maxReauthRetriesPerIteration` (default `1`, max `3`), then fails closed.
- **Fail-Closed Guarantees**: Missing credentials, unauthorized target origins (`PolicyEngine.assertAuthOriginAllowed`), failed login/refresh, or calls after `dispose()` throw `ApeError` with code `AUTH_FAIL_CLOSED`.
- **Zero Raw Token Leakage**: Raw tokens and cookies exist exclusively in private in-memory `Map` buckets. `toJSON()`, `toString()`, `getRedactedDiagnostics()`, and all thrown errors emit only `RedactedSessionSnapshot` metadata (`hasAccessToken`, `cookieNames`, `refreshCount`, `reauthCount`, `expiresAtIso`) — never raw secrets.

---

## 5. Auth-Aware k6 & JMeter Script Compilation

`compileK6Script` and `compileJMeterScript` (`packages/integrations/src/script-generation.ts`) accept an optional `authProfile?: AuthenticationProfile` alongside `journey`, `correlationPlan`, and `workload`:

- **Auth Setup & Per-VU Isolation**: Generates per-VU authentication state (`vuAuth` in k6; per-thread `vars` / `CookieManager` in JMeter) initialized from environment variables (`__ENV.APE_AUTH_*` in k6; `${__P(APE_AUTH_*,)}` in JMeter).
- **Arbitrary Token Field Extraction**: Compiles JSONPath extractors from `TokenLifecycleMetadata.extractionExpression` (including deeply nested fields like `$.data.session.token`) and header/cookie extractors.
- **Propagation Across Locations**: Injects extracted tokens into `Authorization` headers, custom headers, `Cookie` headers, query parameters, or request bodies according to `injectionLocation` and `injectionTemplate`.
- **Bounded `401` Retry**: Emits `401` detection and bounded single-retry refresh/reauth logic in generated scripts, aborting/failing closed if re-authentication fails.
- **Zero Hardcoded Secrets**: `validateGeneratedScriptContent` runs static secret scanning (`secretScanPassed`) and rejects any script containing hardcoded Bearer tokens, JWTs, Basic credentials, or plaintext secrets.

---

## 6. Specialist Agents, `/auth-agent`, and Autonomous `/ape` Invocation

- **Specialist Agent (`p10-auth-intelligence-agent`)**: Registered in `packages/agents/src/p10-auth-intelligence-agent.ts` with zero `node:fs` imports. Validates origin safety via `validateOriginSafety`, checks for unredacted secrets, fails closed if `requiredSecretRefs` are missing, persists the sanitized profile via `context.memory.putJson`, and emits a `recommendedNextActions` entry for `correlation-analysis`.
- **Live Runtime Agent (`live-auth-intelligence-agent`)**: Registered in `packages/runtime/src/live-agent-bindings.ts` (`specializationWeight: 10`). Combines `AuthorizedAuthTrafficObserver`, OpenAPI, HAR, browser traces, `LiveHttpExplorer` observations, and `ApplicationContextResolver` credential checks.
- **Commands**:
  - Interactive / `ape exec`: `/auth-agent [--app <id>] [--profile <credentialProfile>]`
  - Non-interactive CLI: `ape auth analyze <appId>`, `ape auth inspect <appId>`, `ape auth validate <appId>` (all supporting `--json`).
- **Automatic `/ape` Invocation**: When `live-discovery-agent` observes authentication signals (`authObservations > 0`, `primaryStrategy !== 'none'`, or any endpoint with `requiresAuth: true`), it automatically recommends `authentication-intelligence`, and the planner schedules authentication intelligence **before** `correlation-analysis` and `script-generation`.

---

## 7. Security & Compliance Invariants

- **Origin Allowlists & Scheme Downgrade Protection**: `PolicyEngine.assertAuthOriginAllowed` and `validateOriginSafety` restrict authentication and token transmission strictly to explicitly allowed origins/domains and block HTTPS-to-HTTP scheme downgrades.
- **Cross-Origin Token Leak Prevention**: Outbound token attachment verifies the destination origin against `allowedOrigins` / `allowedDomains` before attaching `Authorization` or session cookies.
- **Fail-Closed Authentication**: Unresolved credentials, invalid origins, or failed refresh/reauth halt execution (`AUTH_FAIL_CLOSED`) rather than continuing unauthenticated.
- **Human Approval for Sensitive Auth**: `AuthenticationProfile.approvalRequiredForLiveAuth` defaults to `true`, and `PolicyEngine.assertAuthOperationAllowed` gates live authentication actions according to policy.
- **No Bypassing Security Controls**: APE operates strictly on authorized test accounts and never bypasses MFA, CAPTCHA, WAF, or access controls.
