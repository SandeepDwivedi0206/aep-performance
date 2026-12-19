# APE Application Exploration Guide

**Core Services:** `ApplicationDiscoveryService` (`packages/integrations/src/discovery-service.ts`), `LiveHttpExplorer` (`packages/integrations/src/live-http-explorer.ts`), Browser Adapters (`packages/integrations/src/browser-exploration.ts`)
**Commands:** `/explore [url] [--app <id>] [--max-pages <n>] [--max-depth <n>]`, `ape explore`, `ape discover`

---

## 1. Multi-Source Discovery Architecture

APE discovers application surfaces, pages, forms, authentication signals, and API inventories by combining multiple complementary, read-only sources under `ApplicationDiscoveryService`:

| Source                               | Implementation                                                                          | What It Discovers                                                                                                                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live HTTP Crawling**               | `LiveHttpExplorer` (`packages/integrations/src/live-http-explorer.ts`)                  | Live HTML pages, `<a href>` links, `<form>` actions/fields, embedded API URLs, OpenAPI/Swagger endpoints, JSON response schema inference, and sanitized auth observations (`SanitizedAuthObservation`). |
| **Playwright Browser Exploration**   | `PlaywrightBrowserAdapter` (`packages/integrations/src/browser-exploration.ts`)         | Real headless browser DOM navigation, UI components, safe read-only clicks/navigation, and captured XHR/fetch network calls (requires optional Playwright runtime).                                     |
| **Lightweight HTTP/DOM Adapter**     | `EgoLiteBrowserAdapter` (`packages/integrations/src/browser-exploration.ts`)            | Dependency-free HTTP/HTML exploration producing `BrowserExplorationTrace` without a full Chromium binary.                                                                                               |
| **Deterministic Fixture Adapter**    | `DeterministicLocalBrowserAdapter` (`packages/integrations/src/browser-exploration.ts`) | Offline deterministic exploration (including `authenticated_app` fixture mode with automatic redaction) for CI and unit/integration testing.                                                            |
| **OpenAPI / Swagger Specifications** | `discoverFromOpenApiDocument` (`packages/integrations/src/openapi-discovery.ts`)        | Canonical REST paths, HTTP methods, parameters, request/response schemas, and `securitySchemes`.                                                                                                        |
| **HAR Network Captures**             | `ingestHarDocument` (`packages/integrations/src/har-discovery.ts`)                      | Observed runtime API calls, status codes, content types, and sanitized auth/cookie signals with full secret redaction (`redactHarDocument`).                                                            |
| **Source-Code Intelligence**         | `packages/integrations/src/source-intelligence.ts`                                      | Static route, controller, and API handler extraction from local application repositories (`sourceRoot`).                                                                                                |

---

## 2. Exploration Boundaries (`ExplorationBoundary`)

Every live exploration run is bounded by `ExplorationBoundarySchema` (`packages/shared/src/contracts.ts`) to prevent unbounded crawling or accidental target overload:

| Field                 | Default | Purpose                                                                       |
| --------------------- | ------- | ----------------------------------------------------------------------------- |
| `maxPages`            | `25`    | Maximum HTML pages visited during a single exploration run.                   |
| `maxDepth`            | `3`     | Maximum link-traversal depth from the application `baseUrl` / seed paths.     |
| `maxRequests`         | `200`   | Hard upper bound on total outbound HTTP requests sent.                        |
| `includePathPrefixes` | `[]`    | Optional allowlist of URL path prefixes (e.g., `['/app', '/api']`).           |
| `excludePathPrefixes` | `[]`    | Optional denylist of URL path prefixes (e.g., `['/admin', '/logout']`).       |
| `readOnly`            | `true`  | Enforces strictly read-only HTTP exploration (`GET`, `HEAD`, `OPTIONS` only). |
| `requestRateLimitRps` | `5`     | Maximum outbound exploration requests per second.                             |
| `timeoutMs`           | `30000` | Per-request / exploration timeout budget in milliseconds.                     |

Boundaries can be configured per application in `config/applications/<appId>.json` under `explorationBoundaries` and overridden at runtime via `/explore --max-pages <n> --max-depth <n>`.

When a limit is reached, `LiveHttpExplorer` stops cleanly and records `truncatedByBoundary: true` in `LiveExplorationCoverageSummary`.

---

## 3. Read-Only Default Safeguards

Exploration is **read-only by default** and governed centrally by `PolicyEngine` (`assertNetworkRequestAllowed` and `validateTargetUrlSafety`):

- **Allowed Domains Only**: Every candidate link, redirect, and API probe is checked against the policy `allowedDomains` and application-level `allowedDomains`. Out-of-scope origins are never fetched and are recorded in `blockedUrls` / `blockedCount`.
- **No Unapproved Mutations**: `LiveHttpExplorer` **never** submits `POST`, `PUT`, `PATCH`, or `DELETE` forms or API calls during read-only exploration. Forms (e.g., checkout, payment, claim, delete, or login forms) are parsed passively from HTML to record their `action`, `method`, and field metadata without invoking them.
- **Dangerous Business Flows Protected**: Payment, charge, transfer, claim, purge, refund, and delete paths are classified as `destructive` by `classifyEndpointRisk` and are never invoked during exploration.
- **Secret-Free Traces**: Optional authorized read-only headers (`authHeaders` or `resolveAuthHeaders` via `LocalSecretProvider`) are used solely in transport and scrubbed via `redactHeaders`, `redactUrl`, and `redactSensitiveText` before any trace or observation is persisted.

---

## 4. Endpoint Deduplication & Epistemic Discovery Status

When `ApplicationDiscoveryService` merges endpoints from `LiveHttpExplorer`, OpenAPI, HAR, browser traces, and source scanning:

1. **Path Normalization & Canonical IDs**: Raw URLs are normalized via `normalizeEndpointPath` (e.g., `/api/orders/12345` -> `/api/orders/{id}`) and keyed by `makeEndpointId(method, normalizedPath)`.
2. **Multi-Source Merge**: Duplicate `(method, normalizedPath)` entries across sources are deduplicated into a single `ApiEndpoint` record while preserving merged `sources`, parameters, inferred schemas, `requiresAuth`, and `riskClass`.
3. **Strict Epistemic Labeling**: Discovered endpoints are **always** marked with `verificationStatus: 'discovered'` — discovery is never conflated with live API verification. Only `ApiVerificationEngine` (`/api-agent` / `ape verify-api`) transitions an endpoint to `verified`, `failed`, `blocked`, or `requires_review`.

---

## 5. Evidence Artifacts & Memory Persistence

Running `/explore` (via `live-discovery-agent`) persists structured, schema-validated, secret-free artifacts:

- `artifacts/<appId>/discovery/discovery-bundle.json` (`DiscoveryBundleSchema`): Deduplicated `endpointInventory`, `authModel`, `browserTrace`, and `evidence` references.
- `artifacts/<appId>/discovery/endpoints.json`: Normalized API inventory.
- `.ape/memory/applications/<appId>/live-discovery-<appId>.json`: Summary record in `LocalMemoryManager`.
- `.ape/memory/applications/<appId>/live-auth-observations-<appId>.json`: Sanitized `SanitizedAuthObservation[]` for downstream `/auth-agent` analysis.
