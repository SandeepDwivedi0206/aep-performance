# APE API Verification Guide

**Core Engine:** `ApiVerificationEngine` (`packages/integrations/src/api-verification.ts`)
**Contracts:** `ApiVerificationCategorySchema`, `ApiVerificationReportSchema`, `ApiEndpointVerificationResultSchema` (`packages/shared/src/runtime-contracts.ts`)
**Policy Gate:** `PolicyEngine.assertApiVerificationAllowed` (`packages/policy/src/policy-engine.ts`)
**Commands:** `/api-agent [--app <id>] [--verify] [--read-only] [--approve --approved-by <op>]`, `ape verify-api <appId> [--approve --approved-by <op>] [--json]`

---

## 1. Endpoint Risk Classification (`classifyEndpointRisk`)

Before issuing any verification request, `classifyEndpointRisk` (`packages/integrations/src/api-verification.ts`) assigns every discovered endpoint one of five risk classes (`ApiEndpointRisk`):

| Risk Class              | Classification Rule                                                                                                                                                                                        | Default Read-Only Behavior                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `safe_read_only`        | `GET`, `HEAD`, `OPTIONS` on non-sensitive, non-destructive paths                                                                                                                                           | **Auto-allowed** within `allowedDomains`                                                        |
| `idempotent_write`      | `PUT` on non-sensitive, non-destructive paths                                                                                                                                                              | **Blocked** in read-only mode; requires explicit approval + controlled test data                |
| `mutating_state_change` | `POST`, `PATCH` (or unclassified non-read methods)                                                                                                                                                         | **Blocked** in read-only mode; requires explicit approval + controlled test data                |
| `destructive`           | `DELETE`, or any path matching `/delete`, `/remove`, `/charge`, `/payment`, `/pay`, `/claim`, `/transfer`, `/cancel`, `/destroy`, `/purge`, `/refund`, `/void`                                             | **Blocked** by default; requires explicit high-risk operator approval + controlled test data    |
| `sensitive_auth`        | Any path matching `/auth`, `/oauth`, `/oauth2`, `/oidc`, `/login`, `/signin`, `/logout`, `/token`, `/refresh`, `/credential`, `/password`, `/reset-password`, `/mfa`, `/totp`, `/sso`, `/saml`, `/session` | **Protected**; governed by `PolicyEngine.assertApiVerificationAllowed` and auth origin controls |

`classifyEndpointRisk` **never** defaults mutating, destructive, or sensitive authentication endpoints to `safe_read_only`.

---

## 2. Eight Verification Categories (`ApiVerificationCategory`)

`ApiVerificationEngine` evaluates each endpoint across all 8 canonical verification categories (`ApiVerificationCategorySchema`), recording per-category `passed`, `failed`, `skipped`, or `blocked` results with HTTP status, latency, detail, and evidence references:

| #   | Category               | What It Verifies                                                                                                                                                                                                                           |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `authentication`       | Validates whether protected endpoints enforce authentication (`401`/`403` without credentials, `WWW-Authenticate` challenge inspection) and succeed when authorized headers are supplied via `LocalSecretProvider` / `resolveAuthHeaders`. |
| 2   | `reachability`         | Verifies network connectivity, DNS/origin resolution within `allowedDomains`, and non-timeout HTTP response delivery.                                                                                                                      |
| 3   | `http_status`          | Verifies that returned HTTP status codes fall within expected ranges (`2xx`/`3xx` for valid requests, or explicit `expectedStatuses` for controlled mutating payloads) and flags `5xx` server failures.                                    |
| 4   | `response_schema`      | Validates response `Content-Type` and structural JSON payload compatibility against inferred or OpenAPI-declared response schemas.                                                                                                         |
| 5   | `required_parameters`  | Checks path parameter resolution (e.g., `{id}` populated from `sampleParameters` or chained list responses) and required query/header parameter handling.                                                                                  |
| 6   | `dependency`           | Chains read-only list/parent responses (extracting entity IDs such as `id`, `uuid`, `itemId`, `orderId`, `userId`, `productId`, `_id`) into dependent detail endpoints (e.g., `GET /api/orders` -> `GET /api/orders/{id}`).                |
| 7   | `error_handling`       | Verifies clean, non-5xx error responses (e.g., `400`/`404`/`422`) when probing invalid/missing IDs or malformed parameters on safe endpoints without leaking stack traces or secrets.                                                      |
| 8   | `read_only_functional` | Confirms deterministic, repeatable read-only functional behavior (consistent status and payload structure on safe read operations without unintended side effects).                                                                        |

---

## 3. Epistemic Verification Statuses (`ApiVerificationStatus`)

APE strictly separates endpoint discovery from verification using five statuses (`ApiVerificationStatusSchema`):

| Status            | Meaning                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `discovered`      | Endpoint was found during exploration (OpenAPI, HAR, live crawl, source) but has **not** been live-verified yet.                                             |
| `verified`        | Required verification checks executed and passed within policy bounds.                                                                                       |
| `failed`          | One or more executed verification checks failed (e.g., unreachable, `5xx`, unexpected status, schema mismatch, auth failure).                                |
| `blocked`         | Verification was intentionally halted by `PolicyEngine` (e.g., mutating/destructive endpoint without operator approval, or domain outside `allowedDomains`). |
| `requires_review` | Partial verification completed, but missing parameters, ambiguous auth requirements, or skipped checks require human review before load scripting.           |

Discovery alone **never** sets an endpoint to `verified`.

---

## 4. Approval & Controlled Test Data Workflow for Mutating APIs

By default, `/api-agent` and `ape verify-api` execute in **`readOnlyMode: true`**:

- All `safe_read_only` endpoints are verified automatically.
- All `idempotent_write`, `mutating_state_change`, and `destructive` endpoints are recorded as `blocked` with an explicit policy reason — zero mutating HTTP requests are sent.

To verify mutating endpoints safely:

1. **Supply Controlled Test Data (`ControlledMutatingTestData`)**: Provide explicit, non-destructive test payloads (`pathParams`, `queryParams`, `headers`, `body`, `expectedStatuses`) keyed by `"METHOD /normalizedPath"` or `endpoint.id`.
2. **Provide Explicit Operator Approval**:
   - **Interactive (`ape interactive`)**: `live-api-verification-agent` prompts via `ApprovalInteractionHandler` (`action: 'api_mutating_verification'`, `riskLevel: 'high'`), requiring operator confirmation and identity.
   - **Non-Interactive CLI**: Pass `--approve --approved-by <operator>` to `ape verify-api <appId>` or `ape exec "/api-agent --app <id> --approve --approved-by <operator>"`. Without both flags, `ApprovalInteractionHandler` fails closed and stays in read-only mode.
3. **Policy Enforcement**: `PolicyEngine.assertApiVerificationAllowed` verifies `approvedBy`, `allowedDomains`, and risk class before any mutating probe executes.

---

## 5. Persisted Report & Memory Output

`ApiVerificationEngine` persists a Zod-validated, secret-scrubbed `ApiVerificationReport` to:

- `artifacts/<appId>/verification/api-verification-report.json`
- `.ape/memory/applications/<appId>/api-verification-<appId>.json` (summary record via `live-api-verification-agent`)

Reports are automatically consumed by `ConsolidatedReportBuilder` (`/report` / `ape consolidated-report`) to populate the `apiVerificationSummary` and `measuredFacts` sections.
