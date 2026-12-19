# 2.3 Capabilities

This chapter explains **what APE can actually accomplish** across the performance engineering lifecycle, organized by the practical outcomes teams care about.

---

## 1. Automated Application Understanding

Before you can simulate realistic traffic, you need to know which endpoints exist, what methods and payloads they expect, and how authentication works.

APE can gather this understanding from multiple complementary sources:

- **OpenAPI 3.x JSON specifications**: Parses structured endpoint definitions, request schemas, parameters, and response shapes directly from a local JSON file (such as `examples/mock-ecommerce/openapi.json`).
- **HAR (HTTP Archive) captures**: Extracts real HTTP requests and headers recorded from a browser session.
- **Source-code route scanning**: Scans local project repositories to identify application routes without sending network traffic.
- **Live HTTP crawling**: Sends read-only HTTP probes to allowlisted domains to confirm reachable routes.
- **Browser exploration**: Uses `ego-lite` (when `ego-browser` is installed on `PATH`) or the optional Playwright adapter to walk through interactive web pages.

All discovered endpoints are normalized and stored in local memory under `.ape/memory/`, making them immediately available to downstream agents.

---

## 2. Authentication and Safe API Verification

Modern applications rarely expose their most important workflows without login. APE's authentication intelligence and API verification capabilities let you:

- Inspect authentication flows (session cookies, bearer tokens, login endpoints, CSRF tokens) without storing plaintext secrets in scripts or logs.
- Store credentials once in the encrypted local vault (`.ape/.secrets.local.json`) and reference them safely by name.
- Run risk-classified API verification checks across 8 categories (functional status, schema/content checks, authentication enforcement, error handling, and boundary behavior) before investing time in load scripts.
- Keep verification safe by enforcing `readOnlyByDefault: true` unless an operator explicitly approves state-changing requests.

---

## 3. Intelligent User Journey Modeling and Correlation

A real user does not hit one isolated URL repeatedly. A shopper logs in, searches products, views an item, adds it to a cart, and checks out — carrying dynamic tokens and IDs from step to step.

APE models these multi-step flows in two ways:

1. **Discovery-driven modeling (`ape journey analyze`)**: Groups discovered endpoints into logical journeys and identifies correlation candidates (values returned by step *N* that are required by step *N+1*).
2. **P13 Record-and-Replay**: Records an end-to-end journey (using the built-in `controlled-http-recorder` or a browser adapter) into **Canonical Journey IR v2**, automatically attaches parameterized test datasets, validates correlation completeness, compiles executable scripts, and verifies the compiled JMeter script with a single-user (1-VU) replay check before scaling up.

---

## 4. Flexible Workload Modeling and Dual-Engine Script Generation

APE translates business traffic goals into executable load test definitions:

- **Workload models**: Configure concurrency-based (virtual users) or rate-based workloads with explicit ramp-up, steady-state duration, ramp-down, and SLA thresholds (such as `p95 <= 800ms`).
- **Dual-engine compilation**: Compile the same modeled journey and workload into **Apache JMeter 5.6.3 (`.jmx`)**, **Grafana k6 (`.k6.js`)**, or **both** (`--engine both`).
- **Static validation gate (`ape validate`)**: Catch broken XML/JavaScript syntax, accidentally hardcoded secrets, risky constructs, or disallowed target URLs before launching a single virtual user.

---

## 5. Governed Reusable Performance Test Assets

In enterprise teams, performance tests must be versioned, reviewed, shared, and re-run across releases. APE provides a full reusable asset subsystem (`performance-tests/<application-id>/<asset-id>/`):

- **Publish and version**: Promote generated scripts or import existing `.jmx` / `.k6.js` scripts into semantic versions without overwriting previously validated versions.
- **7-state lifecycle governance**: Track each version through `DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, and `BLOCKED`, with controlled `activate`, `rollback`, and `deprecate` operations.
- **Untrusted import quarantine**: Because a SHA-256 checksum proves file integrity rather than trustworthiness, every imported script undergoes static inspection and requires explicit operator approval (`ape asset approve-import`) before first execution.
- **Fast, independent re-runs**: Once active, an asset executes directly through JMeter or k6 without browser recording, discovery, Journey IR reconstruction, or recompilation.

---

## 6. Policy-Guarded Execution and Resilience

When running load tests, APE protects both your target environment and your local workstation:

- **Fail-closed approval gate**: Every load test requires explicit human approval (`--approved-by <actor>` or interactive confirmation).
- **Automatic timeout budgeting**: Calculates realistic execution timeouts from workload duration plus engine startup, result collection, and safety buffers so long tests do not terminate prematurely.
- **Durable checkpoints and recovery**: Persists task state, checkpoints, and execution manifests under `.ape/` and `artifacts/runs/`, enabling inspection, auditability, and controlled resumption after approval pauses or interruptions.
- **Offline deterministic verification**: When JMeter or k6 is not installed (for example, on a fresh laptop or restricted environment), `--mode deterministic` exercises the full execution, parsing, analytics, and reporting pipeline offline while clearly labeling results as `deterministic_local`.

---

## 7. Evidence-Backed Performance Analysis and Reporting

Raw JTL or NDJSON files are hard to interpret quickly. APE's analysis and reporting agents automatically transform raw sample data into decision-ready artifacts:

- **Core metrics**: Total requests, failure count and error rate, throughput (RPS), and latency distribution (`p50`, `p90`, `p95`, `p99`, `max`).
- **SLA evaluation**: Clear `PASS` or `FAIL` verdict against configured latency and error thresholds.
- **Diagnostic insights**: Per-endpoint breakdowns, anomaly detection, bottleneck classification, capacity and scaling estimates (explicitly labeled as estimates), and baseline comparisons when a prior run exists.
- **Epistemic honesty**: Reports separate **measured evidence** from **inferred patterns** and **unverified hypotheses**, so engineers and managers never confuse a guess with a measurement.

---

> **Technical Reference**
>
> - Live specialist agents (16): registered in [`packages/agents/src/`](../../packages/agents/src/) and bootstrapped via [`packages/runtime/src/runtime-bootstrap.ts`](../../packages/runtime/src/runtime-bootstrap.ts).
> - Policy and load safety enforcement: [`packages/policy/src/`](../../packages/policy/src/).
> - Load execution adapters (`LocalJMeterExecutionAdapter`, `LocalK6ExecutionAdapter`, deterministic adapter) and report generators: [`packages/integrations/src/`](../../packages/integrations/src/).

---

## Related Documentation

- [2.2 Feature Catalog](FEATURE_CATALOG.md)
- [2.4 Use Cases](USE_CASES.md)
- [2.5 Supported and Unsupported Features](SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
- [6.1 Performance Testing Basics](../06-performance-testing/PERFORMANCE_TESTING_BASICS.md)
- [9.1 Reporting Overview](../09-reporting-and-analysis/REPORTING_OVERVIEW.md)
