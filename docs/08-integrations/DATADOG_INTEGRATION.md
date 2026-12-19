# 8.5 Datadog Integration Status

**Implementation Status: `PARTIALLY IMPLEMENTED` (Interface Stub Only — No Live HTTP Transport)**

APE defines clean TypeScript contracts and an adapter stub for Datadog APM telemetry (`DatadogMonitoringAdapter`, `DatadogTransport`, and `DatadogAdapterConfigSchema`), **but no live outbound HTTP transport to Datadog is enabled in APE v0.1.0**.

---

## Exact Current Behavior (Fail-Closed Local-Only Mode)

In `packages/integrations/src/performance-intelligence.ts`, `DatadogMonitoringAdapter` exists so server-side telemetry (such as peak CPU %, memory %, and database latency) *could* be correlated with load-test runs if a custom transport is supplied.

However, by default in APE's offline local-only mode:
- Calling `DatadogMonitoringAdapter` without a programmatically injected custom `DatadogTransport` **fails closed** with error code **`INTEGRATION_UNAVAILABLE`** and the message:
  > *"Datadog live monitoring transport is disabled in offline local-only mode"*
- There is **no** CLI flag or `.ape/config.json` setting that connects APE directly to `api.datadoghq.com` out of the box.
- APE never silently fabricates fake Datadog CPU/memory metrics when the adapter is unavailable.

---

## How Analysis Works Without Datadog Telemetry

APE's Performance Intelligence Engine (`analyzePerformanceRun`) works completely offline using client-side load-generator metrics (JMeter JTL / k6 NDJSON):

- **Latency, throughput, error rates, SLA checks, OLS trends, +3-run forecasts, Z-score anomalies, and baseline comparisons** run at full fidelity without Datadog.
- **Capacity estimation** transparently adjusts its confidence score:
  - **`0.82`** when real server-side telemetry (CPU/memory/DB) is supplied,
  - **`0.65`** fallback when running purely from load-generator measurements.
- **Bottleneck detection** still evaluates `error_spike` and `endpoint_latency_tail` directly from HTTP results; `cpu_saturation`, `memory_pressure`, and `database_contention` rules only fire when real telemetry fields (`peakCpuPct`, `peakMemoryPct`, `peakDbLatencyMs`) are actually provided.

---

## Programmatic Extension Boundary (For Developers)

Developers embedding `@ape/integrations` can inject a custom `DatadogTransport` implementation into `DatadogMonitoringAdapter` that conforms to `DatadogAdapterConfigSchema` (`packages/shared/src/performance-contracts.ts`). Any custom transport must:

1. Validate outbound endpoints through `PolicyEngine`,
2. Resolve API/App keys exclusively via `LocalSecretProvider` (never plaintext in config or memory), and
3. Pass all returned error messages and diagnostics through `redactSensitiveText`.

---

## Technical Reference

- **Datadog Adapter Stub**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **Datadog Config Schema**: [`packages/shared/src/performance-contracts.ts`](../../packages/shared/src/performance-contracts.ts)

---

## Related Chapters

- [8.1 Integration Overview](INTEGRATION_OVERVIEW.md)
- [8.6 External Tools and Adapters](EXTERNAL_TOOLS.md)
- [9.4 Bottleneck Identification](../09-reporting-and-analysis/BOTTLENECK_IDENTIFICATION.md)
