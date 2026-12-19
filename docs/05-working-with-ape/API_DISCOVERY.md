# 5.4 API Discovery

Knowing that an API endpoint *exists* is only half the battle. Before putting hundreds of Virtual Users against an endpoint, you need to confirm that it is reachable, understands your authentication, returns valid schemas, and behaves predictably — without accidentally deleting data.

---

## 1. What Is This Feature?

**API Discovery and Verification** (`ape verify-api` and `ape auth`) inspects every endpoint in your discovered inventory, classifies its risk level, validates authentication flows, and runs an **8-category safety-aware verification suite** against the target application.

- **`ape auth <analyze|inspect|validate> <appId>`** analyzes, inspects, and validates how the application handles login, cookies, Bearer/JWT tokens, and CSRF tokens, saving `artifacts/<appId>/auth/auth-profile.json`.
- **`ape verify-api <appId>`** classifies endpoints into 5 risk classes, runs safe read-only checks first (harvesting entity IDs for chained routes), and saves `artifacts/<appId>/verification/api-verification-report.json`.

---

## 2. Why Do We Need It?

Imagine sending 50 Virtual Users to `GET /api/products/{id}` only to discover 10 minutes later that the endpoint returns `401 Unauthorized` because a session header was missing, or `404 Not Found` because `{id}` was never populated.

API Verification catches these issues **before** load testing:
- **Zero-surprise load scripts:** Confirms endpoints actually work with real status codes and schemas.
- **Entity ID harvesting:** Safe `GET` collection routes (such as `GET /api/products`) run first so APE can harvest real IDs to verify dependent detail routes (`GET /api/products/{id}`).
- **Strict mutation safety:** Mutating, destructive, and sensitive auth endpoints are blocked by default unless an operator explicitly approves them.

---

## 3. How Does It Work?

The diagram below shows how APE classifies each endpoint by risk, enforces approval on non-read-only routes, acquires in-memory tokens, harvests entity IDs, and executes the 8 verification categories.

```mermaid
flowchart TD
    Inventory["Discovered Endpoint Inventory\n(artifacts/<appId>/discovery/endpoint-inventory.json)"]
    Classify["Classify Endpoint Risk\n(Safe Read-Only vs Mutating vs Destructive vs Sensitive Auth)"]
    SafeBranch{"Is Endpoint\nSafe Read-Only?"}
    ApprovalCheck{"Operator Approval and\nControlled Test Data Provided?"}
    BlockStep["Mark Endpoint Blocked or Requires Review"]
    AuthFetch["Acquire In-Memory Session Token\n(Token Lifecycle Manager)"]
    Harvest["Run Safe GET Endpoints First\nHarvest Entity IDs for Chained Routes"]

    subgraph Checks["8-Category API Verification Checks"]
        C1["1. Authentication"]
        C2["2. Reachability"]
        C3["3. HTTP Status"]
        C4["4. Response Schema"]
        C5["5. Required Parameters"]
        C6["6. Entity Dependency"]
        C7["7. Error Handling"]
        C8["8. Read-Only Repeatability"]
    end

    Report["Secret Scan and Save Report\n(artifacts/<appId>/verification/api-verification-report.json)"]

    Inventory --> Classify --> SafeBranch
    SafeBranch -- "Yes" --> AuthFetch --> Harvest --> Checks
    SafeBranch -- "No" --> ApprovalCheck
    ApprovalCheck -- "No" --> BlockStep --> Report
    ApprovalCheck -- "Yes" --> AuthFetch
    Checks --> Report
```

*(Diagram source: [`docs/diagrams/API_DISCOVERY.mmd`](../diagrams/API_DISCOVERY.mmd))*

In plain English: APE reads `endpoint-inventory.json` and labels every route with one of five risk classes. Safe read-only endpoints proceed directly using an in-memory session token; APE runs collection `GET` calls first to gather real IDs for chained routes, then executes all 8 check categories. Any mutating, destructive, or sensitive auth endpoint is blocked unless explicit operator approval is provided. Finally, APE scans the output to ensure zero secrets leaked and writes `api-verification-report.json`.

---

## 4. How Does APE Implement It?

### The 5 Endpoint Risk Classes

| Risk Class | Examples | Default Behavior |
|---|---|---|
| `safe_read_only` | `GET /api/products`, `HEAD /health` | Runs automatically without mutation approval. |
| `idempotent_write` | `PUT /api/preferences` | Requires explicit operator approval (`--approve --approved-by`). |
| `mutating_state_change` | `POST /api/orders`, `PATCH /api/cart` | Blocked by default; requires approval + controlled test data. |
| `destructive` | `DELETE /api/users/{id}` | Blocked by default; flagged high-risk. |
| `sensitive_auth` | `POST /api/login`, `POST /api/password-reset` | Handled through dedicated auth validation, not arbitrary fuzzing. |

### The 8 Verification Categories

1. **`authentication`** — Verifies protected routes reject unauthenticated calls and accept valid session/Bearer credentials.
2. **`reachability`** — Confirms the endpoint responds over the network without DNS/TCP/timeout failures.
3. **`http_status`** — Checks returned HTTP status codes match expected success/client-error semantics.
4. **`response_schema`** — Validates response JSON structure against discovered/OpenAPI schemas.
5. **`required_parameters`** — Checks behavior when required query/path/body parameters are supplied or omitted.
6. **`dependency`** — Verifies chained routes (like `/api/products/{id}`) using IDs harvested from parent routes.
7. **`error_handling`** — Confirms invalid IDs or malformed inputs return clean 4xx responses rather than 500 crashes.
8. **`read_only_functional`** — Verifies repeatable read-only behavior across consecutive calls.

### Technical Reference

- CLI handlers (`verify-api`, `auth`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Authentication profile output: `artifacts/<appId>/auth/auth-profile.json`
- Verification report output: `artifacts/<appId>/verification/api-verification-report.json`
- Secret redaction & policy checks: [`packages/policy/src/`](../../packages/policy/src/)
- Verification & auth agents: [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

### Analyze and Validate Authentication

```bash
# Analyze detected authentication flows from discovery
pnpm ape auth analyze <appId>

# Inspect the saved auth profile
pnpm ape auth inspect <appId>

# Validate live authentication token acquisition
pnpm ape auth validate <appId>
```

### Verify Discovered APIs

```bash
# Safe read-only verification (no mutations)
pnpm ape verify-api <appId>

# Approved verification including non-read-only endpoints (non-production only)
pnpm ape verify-api <appId> --approve --approved-by <actor> --json
```

---

## 6. Example Scenario

After running `ape discover mock-shop`, you validate authentication and run a safe read-only API verification pass:

```bash
pnpm ape auth analyze mock-shop
pnpm ape auth inspect mock-shop
pnpm ape verify-api mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
API verification complete for mock-shop
Endpoints checked: 8
  safe_read_only: 5 passed
  mutating_state_change: 2 blocked (approval required)
  sensitive_auth: 1 delegated to auth profile
Report saved: artifacts/mock-shop/verification/api-verification-report.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **Endpoint inventory not found** | `ape discover <appId>` has not been run yet. | Run `pnpm ape discover <appId>` first to generate `endpoint-inventory.json`. |
| **All protected endpoints fail `authentication`** | Credentials are missing from the vault or environment variables. | Configure credentials safely (see [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md)) and run `ape auth validate <appId>`. |
| **Mutating endpoints marked `blocked`** | `--approve --approved-by <actor>` was not supplied. | Keep them blocked if you only want read-only checks, or pass `--approve --approved-by <name>` on a safe test environment. |

---

## 9. Limitations

- **Depends on prior discovery:** `ape verify-api` reads `artifacts/<appId>/discovery/endpoint-inventory.json`; undiscovered endpoints are not verified.
- **No blind destructive testing:** Destructive routes (`DELETE`) are never executed automatically without explicit approval and controlled test data.
- **In-memory tokens only:** Acquired session tokens stay in memory during verification and are scrubbed before writing `api-verification-report.json`.

---

## 10. Related Capabilities

- [5.3 Application Exploration](APPLICATION_EXPLORATION.md) — Generating the endpoint inventory
- [5.5 User Journey Discovery](USER_JOURNEY_DISCOVERY.md) — Assembling verified APIs into multi-step journeys
- [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md) — Managing login credentials securely
