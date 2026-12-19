# 5.5 User Journey Discovery

Real users do not hit isolated API endpoints at random — they follow ordered workflows like "browse catalog -> view product -> add to cart -> checkout". **User Journey Discovery** turns raw endpoints and traffic recordings into structured, engine-independent blueprints called **Canonical Journey IR**.

---

## 1. What Is This Feature?

**User Journey Discovery** (`ape journey`) analyzes your application's discovery bundle and/or HAR traffic recordings to extract realistic multi-step user workflows and store them as **Canonical Journey IR** JSON files under `artifacts/<appId>/journeys/`.

APE supports two schema versions of Canonical Journey IR:
- **Journey IR `v1.0.0`** — Produced by discovery-based journey analysis (`ape journey analyze`).
- **Journey IR `v2.0.0`** — Produced by P13 intelligent recording (`/journey-agent` / `ape_build_journey`), adding explicit business transactions, provenance links, correlation candidates, and parameterization bindings.

---

## 2. Why Do We Need It?

Think of a Canonical Journey IR like an architectural blueprint for a house: you can hand the exact same blueprint to a JMeter builder or a k6 builder, and both will construct the exact same workflow.

- **Engine independence:** Because Journey IR strictly forbids k6-specific or JMeter-specific tokens, you never have to re-record or re-author a workflow just to switch between Apache JMeter and Grafana k6.
- **Causal ordering:** APE checks that dependent steps appear in the right order (for example, `GET /api/products` runs before `GET /api/products/{id}` uses an extracted `id`).
- **Auditability:** Every journey is inspectable and schema-validated before a single line of load-test code is compiled.

---

## 3. How Does It Work?

1. **Analyze (`ape journey analyze`):** APE reads your application's discovery artifacts (and optional `--har <path>` recording) and groups related HTTP requests into logical user journeys with ordered steps, assertions, and dependencies.
2. **Persist:** Validated journeys are written under `artifacts/<appId>/journeys/`.
3. **List & Inspect (`ape journey list`, `ape journey inspect`):** Operators can review every discovered journey, its step sequence, HTTP methods, URLs, and detected dynamic variables.
4. **Validate (`ape journey validate`):** APE checks schema validity, causal step order, authentication prerequisites, and **engine independence** (rejecting any k6 or JMeter engine syntax leaked into the IR).

---

## 4. How Does APE Implement It?

- **Strict Engine-Independence Gate:** Journey validation explicitly rejects JMeter-specific expressions (like `${__P(...)}`) or k6-specific tokens (`import http from 'k6/http'`, `__ENV`) inside the Canonical Journey IR so the IR remains portable across engines.
- **Schema Versions:** Discovery-driven journeys conform to **Canonical Journey IR `v1.0.0`**; P13 recorded journeys conform to **Canonical Journey IR `v2.0.0`**.
- **Storage Location:** Saved under `artifacts/<appId>/journeys/` and indexed in local `.ape/memory/journeys/` for reuse across sessions.

### Technical Reference

- CLI handlers (`journey analyze`, `list`, `inspect`, `validate`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Journey IR specification: [`docs/architecture/APE_P13_JOURNEY_IR_SPECIFICATION.md`](../architecture/APE_P13_JOURNEY_IR_SPECIFICATION.md)
- Journey schemas & validators: [`packages/shared/src/`](../../packages/shared/src/)
- Journey discovery & modeling agents: [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

```bash
# Analyze discovery artifacts (and optional HAR file) to build journeys
pnpm ape journey analyze <appId> [--har <path>] [--env <env>]

# List discovered journeys (optionally filtered by application)
pnpm ape journey list [--app <appId>]

# Inspect a specific journey's steps, assertions, and dependencies
pnpm ape journey inspect <journeyId> [--app <appId>]

# Validate a journey before workload design and script generation
pnpm ape journey validate <journeyId> [--app <appId>]
```

---

## 6. Example Scenario

After discovering `mock-shop`, you generate journeys from discovery + a HAR recording, list them, and validate the main catalog browsing journey:

```bash
pnpm ape journey analyze mock-shop --har fixtures/mock-shop/browse.har --env local
pnpm ape journey list --app mock-shop
pnpm ape journey inspect journey-browse-catalog --app mock-shop
pnpm ape journey validate journey-browse-catalog --app mock-shop
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Journey validation passed: journey-browse-catalog
Schema version: 1.0.0
Steps: 2
  1. GET /api/products (extracts: productId)
  2. GET /api/products/{id} (uses: productId)
Engine independence check: PASSED (zero k6/JMeter tokens)
Saved: artifacts/mock-shop/journeys/journey-browse-catalog.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **No endpoints available to build journeys** | `ape discover <appId>` was not run and no `--har` file was passed. | Run `pnpm ape discover <appId>` first or supply `--har <path>`. |
| **Engine-independence validation failed** | Manually edited Journey IR contains k6 (`__ENV`, `k6/http`) or JMeter syntax. | Remove engine-specific tokens and use canonical IR placeholders instead. |
| **Causal ordering error** | A step references a dynamic variable before any earlier step extracts it. | Reorder steps or add the missing producer step/extractor before re-validating. |

---

## 9. Limitations

- **Discovery-only journeys may miss rich UI sequences:** OpenAPI specs alone describe endpoints, not the exact order users click through pages. For complex multi-step flows with CSRF tokens or chained IDs, supply a HAR capture or use [5.6 Record and Replay](RECORD_AND_REPLAY.md).
- **No direct execution of Journey IR:** A Journey IR is a blueprint, not a runnable script. You must pair it with a [Workload Profile](WORKLOAD_DESIGNER.md) and compile it via [Script Generation](SCRIPT_GENERATION.md).

---

## 10. Related Capabilities

- [5.3 Application Exploration](APPLICATION_EXPLORATION.md) — Producing the endpoint inventory used by journey analysis
- [5.6 Record and Replay](RECORD_AND_REPLAY.md) — Building Canonical Journey IR v2.0.0 from live recordings
- [5.7 Workload Designer](WORKLOAD_DESIGNER.md) — Attaching traffic models and SLAs to a journey
- [5.8 Script Generation](SCRIPT_GENERATION.md) — Compiling Journey IR into k6 and JMeter scripts
