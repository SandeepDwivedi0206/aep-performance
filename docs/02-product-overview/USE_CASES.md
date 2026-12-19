# 2.4 Use Cases

APE is designed for real-world engineering and Quality Assurance (QA) workflows where safety, repeatability, and clear reporting matter. Below are the most common ways teams use APE today.

---

## Use Case 1: Running Your First Local Performance Baseline

**Who**: A developer or QA engineer who has never written a JMeter or k6 script before.

**Scenario**: You want to verify how a local or staging web service behaves under 5–20 concurrent users before opening a pull request or promoting a build.

**How APE helps**:
1. Register the application once (`pnpm ape app add`).
2. Discover endpoints from an OpenAPI JSON file or live HTTP crawl (`pnpm ape discover`).
3. Analyze journeys and create a lightweight load workload (`pnpm ape journey analyze`, `pnpm ape workload create`).
4. Generate and validate a JMeter or k6 script (`pnpm ape generate`, `pnpm ape validate`).
5. Approve and execute the test (`pnpm ape run ... --approved-by <your-name>`), receiving a complete HTML report automatically.

**Outcome**: A repeatable local baseline with measured `p50`/`p90`/`p95`/`p99` latencies, throughput, error rate, and an SLA verdict in minutes.

---

## Use Case 2: Turning Existing Legacy JMeter or k6 Scripts into Governed Assets

**Who**: A performance engineering team that already maintains dozens of `.jmx` or `.k6.js` scripts scattered across folders and wikis.

**Scenario**: Different engineers run slightly different copies of an older JMeter script, credentials are sometimes hardcoded inside XML files, and nobody can tell which run produced which spreadsheet.

**How APE helps**:
1. Import each script into APE's versioned asset registry (`pnpm ape asset import`).
2. Let APE compute SHA-256 digests and run static inspection to catch hardcoded secrets, risky plugins, or unauthorized target URLs.
3. Review the inspection report and explicitly approve the import (`pnpm ape asset approve-import`).
4. Activate the validated version and execute repeatable runs (`pnpm ape asset run`) that store immutable artifacts under `artifacts/runs/<asset-id>/<run-id>/` and generate standardized HTML/Markdown/JSON reports.

**Outcome**: Centralized version governance, import security hygiene, and zero re-recording overhead.

---

## Use Case 3: Pre-Release Regression Checks Against a Baseline

**Who**: A QA lead or release engineer preparing a staging build for deployment.

**Scenario**: Last sprint's release had a `p95` latency of `423ms` and `0%` errors under load. A new database query was added this sprint, and you need proof it did not introduce a slowdown.

**How APE helps**:
1. Re-run the active performance test asset against the updated staging target using the exact same workload profile.
2. Review the automatically generated HTML report's **Baseline Comparison** section to inspect latency, throughput, and error-rate deltas.
3. Inspect the per-endpoint breakdown and bottleneck section to pinpoint which API route regressed.

**Outcome**: Objective, evidence-backed release readiness decisions backed by archived run artifacts.

---

## Use Case 4: Stress, Spike, and Soak Testing in Staging

**Who**: A performance engineer validating resilience before a product launch or seasonal traffic event.

**Scenario**: You need to know how the application responds to gradual overload (stress), sudden bursts (spike), and prolonged steady load (soak/endurance) without accidentally targeting production or exceeding safe lab limits.

**How APE helps**:
1. Keep `blockProductionTargetsByDefault: true` and strict `allowedDomains` in `config/policies/default-policy.json`.
2. Define separate workload profiles for load, stress, spike, and soak tests within policy safety caps (`maxConcurrentUsers`, `maxRequestRateRps`, `maxTestDurationSeconds`).
3. Execute each approved suite and review the individual HTML reports for each run ID, comparing saturation behavior, anomaly spikes, and estimated capacity limits.

**Outcome**: Controlled resilience testing with policy-enforced blast-radius limits.

---

## Use Case 5: Interactive Performance Engineering Inside Cursor IDE

**Who**: Developers and QA engineers working inside Cursor who want guided assistance without leaving their editor.

**Scenario**: You want to inspect registered applications, validate a script, check asset lifecycle status, or trigger an approved run directly from Cursor using natural prompts or slash commands.

**How APE helps**:
1. Cursor connects to `@ape/mcp` via `.cursor/mcp.json` over local `stdio` JSON-RPC.
2. All 36 MCP tools route through the exact same `MasterOrchestratorFacade` and `PolicyEngine` as the CLI — no parallel logic, no bypassed approvals, and automatic secret scrubbing on every tool response.
3. Use `/ape-github` for read-only local repository status checks alongside your performance test assets.

**Outcome**: Seamless IDE workflow with identical security and audit guarantees as the terminal CLI.

---

## Use Case 6: Safe Offline Training and Pipeline Verification

**Who**: New team members onboarding onto APE, or engineers verifying workflow changes without JMeter/k6 installed.

**Scenario**: You want to practice the full discovery-to-reporting workflow on a laptop without external dependencies or live network risk.

**How APE helps**:
1. Use the bundled zero-dependency mock e-commerce application (`examples/mock-ecommerce/server.mjs`) listening on `http://127.0.0.1:4100`.
2. Run with `--mode local` if JMeter or k6 is installed, or `--mode deterministic` for a completely offline synthetic run that exercises the real parsers and report generator while clearly labeling the engine as `deterministic_local`.

**Outcome**: Zero-risk hands-on onboarding in under 15 minutes.

---

> **Technical Reference**
>
> - Mock target server and OpenAPI spec: [`examples/mock-ecommerce/server.mjs`](../../examples/mock-ecommerce/server.mjs), [`examples/mock-ecommerce/openapi.json`](../../examples/mock-ecommerce/openapi.json).
> - Cursor MCP configuration: [`.cursor/mcp.json`](../../.cursor/mcp.json) and [`packages/mcp/src/`](../../packages/mcp/src/).
> - Reusable asset architecture: [`docs/architecture/APE_PERFORMANCE_TEST_ASSET_ARCHITECTURE.md`](../architecture/APE_PERFORMANCE_TEST_ASSET_ARCHITECTURE.md).

---

## Related Documentation

- [2.1 Product Overview](PRODUCT_OVERVIEW.md)
- [2.5 Supported and Unsupported Features](SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
- [4.5 First Application](../04-getting-started/FIRST_APPLICATION.md)
- [4.6 First Performance Test](../04-getting-started/FIRST_PERFORMANCE_TEST.md)
- [6.2 Load Testing](../06-performance-testing/LOAD_TESTING.md)
