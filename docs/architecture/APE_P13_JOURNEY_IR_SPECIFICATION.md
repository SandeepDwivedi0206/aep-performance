# APE Phase P13 — Canonical Journey IR v2.0.0 Specification

**IR Version:** `2.0.0` (`P13_JOURNEY_IR_VERSION`)  
**Schema Source of Truth:** `packages/shared/src/journey-contracts.ts`, `packages/shared/src/correlation-contracts.ts`, `packages/shared/src/recording-contracts.ts`

---

## 1. Purpose

The **Canonical Journey IR** is the mandatory intermediate contract between browser/API discovery and deterministic script compilation. Compilers (`compileP13JMeterJmx`, `compileP13K6Script`) accept **only** Zod-validated, deterministic-validation-passing Journey IR documents and **never** raw HAR files or raw network captures.

Backwards compatibility with Journey IR `1.0.0` (Phases P3–P12) is strictly preserved via optional v2.0.0 fields with safe defaults.

---

## 2. Top-Level Structure (`JourneyIRSchema`)

| Field | Type | Description |
|---|---|---|
| `schemaVersion` | `string` (`"1.0.0"`) | Envelope schema version |
| `irVersion` | `string` (`"2.0.0"`) | Canonical Journey IR contract version |
| `id` | `SafeIdentifier` | Deterministic journey identifier |
| `applicationId` | `SafeIdentifier` | Registered authorized application ID |
| `environment` | `string` | Target environment (`local`, `dev`, `qa`, `staging`, `uat`; `production` blocked) |
| `recordingId` | `SafeIdentifier?` | Originating recording ID under `artifacts/recordings/<app>/<rec>/` |
| `workflow` | `JourneyBusinessWorkflow?` | Business workflow name, domain, ordered stages, entry/exit criteria, expected business outcomes |
| `browserActions` | `JourneyBrowserActionRef[]` | Ordered browser actions captured during recording mapped to triggered HTTP step IDs |
| `steps` | `JourneyStep[]` | Ordered HTTP steps with parameterized paths, sanitized headers, body templates, assertions, API category, and `sourceTraceability` |
| `transactions` | `BusinessTransaction[]` | Named business workflow groups (emitted as JMeter `TransactionController` / k6 `group()`) |
| `dependencies` | `JourneyApiDependency[]` | Producer-consumer & prerequisite step dependency graph |
| `authRequirements` | `JourneyAuthRequirements?` | Detected auth mechanism (`csrf+bearer_jwt`, `bearer_jwt`, `session_cookie`, etc.), `loginStepId`, `csrfStepId`, `refreshStepId`, vault credential ref names (zero plaintext), `perVuIsolation` |
| `sessionRequirements` | `JourneySessionRequirements?` | Cookie usage, observed cookie names, `clearCookiesPerIteration`, `isolationMode: 'per_vu_isolated'` |
| `dynamicValues` | `DynamicValueCandidate[]` | Discovered dynamic tokens and entity IDs |
| `correlationCandidates` | `JourneyCorrelationCandidate[]` | Structured 8-field correlation candidates with confidence level/score and approval state |
| `testDataRequirements` | `JourneyTestDataRequirement[]` | Classified static, authentication, business, and runtime data requirements |
| `provenanceSummary` | `JourneyProvenanceSummary?` | Explicit lists separating `recordedFacts`, `aiInferences`, and `deterministicValidations` |
| `sourceTraceability` | `JourneySourceTraceability?` | Top-level mapping back to `recordingId`, `browserActionIds`, `requestIds`, `responseIds`, and `provenance` |

---

## 3. Step Assertions (`JourneyStepAssertionSchema`)

Each `JourneyStep` supports deterministic assertions compiled to JMeter `ResponseAssertion` / `JSONPathAssertion` and k6 `check()`:

- `status_in`: HTTP response code set (e.g., `[200]`, `[201]`)
- `json_path_exists`: Verifies presence of a key/field (e.g., `$.transactionId`)
- `json_path_equals`: Verifies exact JSONPath value match
- `body_contains`: Verifies expected substring in response body
- `business_state_equals`: Verifies domain state transitions (e.g., `$.status == "COMPLETED"`, `$.verified == true`)
- `header_present`: Verifies presence of a required response header

---

## 4. 8-Field Correlation Model (`CorrelationRuleSchema` & `JourneyCorrelationCandidateSchema`)

Every dynamic correlation models all 8 mandatory fields:

1. **Producer request** (`producerStepId`)
2. **Producer response location** (`producerResponseLocation`: `json_body` | `header` | `cookie` | `html_form` | `regex_body` + `extractorExpression`)
3. **Consumer request** (`injections[].stepId`)
4. **Consumer location** (`injections[].location`: `header` | `cookie` | `path` | `query` | `body`)
5. **Extraction method** (`extractorType`: `json_path` | `regex` | `header` | `cookie`)
6. **Replacement method** (`injections[].templatePattern`, e.g., `${ape_corr_transaction_id}`)
7. **Scope and lifetime** (`scope`: `vu` | `session` | `transaction` | `request` | `global`)
8. **Validation rule** (`validationRule`, e.g., `non-empty transaction_id`)

### Confidence & Approval Gating
- `confidenceLevel`: `'high' | 'medium' | 'low'` + `confidenceScore` (`0..1`)
- `highImpact`: boolean
- `approvalState`: `'auto_approved' | 'pending_approval' | 'approved' | 'rejected'`
- Any `low`-confidence or uncertain (`< 0.85`) high-impact correlation defaults to `approvalState: 'pending_approval'`, sets `CorrelationPlan.blockedByUnapprovedCorrelations = true`, and causes script compilers to refuse compilation until explicitly approved or resolved.

---

## 5. Element-Level Source Traceability

Every `JourneyStep` carries:

```json
{
  "sourceTraceability": {
    "recordingId": "rec-customer-payments-...",
    "browserActionIds": ["act-007"],
    "requestIds": ["req-0005"],
    "responseIds": ["res-0005"],
    "provenance": "recorded_fact"
  }
}
```

Compiled JMeter JMX and k6 scripts embed XML/JS traceability comments (`APE-P13-JMETER-COMPILER`, `APE-TRANSACTION`, `APE-TRACE stepId=... reqIds=...`) linking every sampler back to its Canonical Journey IR step and original recording event IDs.
