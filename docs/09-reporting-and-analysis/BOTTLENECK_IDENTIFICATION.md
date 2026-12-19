# 9.4 Bottleneck Identification

A **bottleneck** is the narrowest part of your system — the single component (CPU, memory, database, network, or slow endpoint handler) that limits overall speed even when everything else has plenty of spare capacity.

APE identifies bottlenecks using **five explicit, deterministic rules** inside `packages/integrations/src/performance-intelligence.ts`. Every detected bottleneck cites the exact observed metric and threshold that triggered it so engineers never have to guess why an alert fired.

---

## Exact Code-Enforced Bottleneck Rules

| Bottleneck Category | Measured Signal | `high` Severity Trigger | `critical` Severity Trigger | Data Source Required |
|---|---|---|---|---|
| **`cpu_saturation`** | `peakCpuPct` | **`>= 85%`** | **`>= 95%`** | Server-side telemetry |
| **`memory_pressure`** | `peakMemoryPct` | **`>= 85%`** | **`>= 95%`** | Server-side telemetry |
| **`database_contention`** | `peakDbLatencyMs` | **`>= 150 ms`** | **`>= 400 ms`** | Server-side telemetry |
| **`error_spike`** | `errorRatePct` | **`>= 2%`** | **`>= 5%`** | Load-generator HTTP results (always available) |
| **`endpoint_latency_tail`** | Per-endpoint `p95Ms` or `p95 / p50` skew ratio | **`p95Ms >= 500 ms`** OR **`p95 / p50 >= 3.0`** | **`p95Ms >= 1000 ms`** | Load-generator HTTP results (always available) |

---

## Plain-English Guide to Each Bottleneck Type

### 1. `cpu_saturation` (`peakCpuPct >= 85%` / `>= 95%`)
- **What it means**: Application or host processors are spending nearly all their cycles executing code or garbage collection, causing incoming requests to wait in the OS run queue.
- **Typical symptoms**: Throughput flattens out while `p95` and `p99` latencies climb steeply.

### 2. `memory_pressure` (`peakMemoryPct >= 85%` / `>= 95%`)
- **What it means**: Available RAM is nearly exhausted, risking heavy garbage-collection pauses, OS swapping, or Out-Of-Memory (OOM) container kills.
- **Typical symptoms**: Periodic latency spikes ("sawtooth" pauses) followed by sudden connection drops or `502`/`503` errors.

### 3. `database_contention` (`peakDbLatencyMs >= 150 ms` / `>= 400 ms`)
- **What it means**: Database queries are queuing on connection pools, row/table locks, or missing indexes.
- **Typical symptoms**: Write-heavy or search endpoints slow down dramatically as virtual user concurrency rises, even while web-server CPU stays moderate.

### 4. `error_spike` (`errorRatePct >= 2%` / `>= 5%`)
- **What it means**: A meaningful percentage of HTTP requests failed with `4xx`/`5xx` status codes, timeouts, or connection resets.
- **Important beginner tip**: Always check `error_spike` *first*. Fast `500 Internal Server Error` or `429 Too Many Requests` responses can artificially make average latency look fast while the application is actually failing!

### 5. `endpoint_latency_tail` (`p95Ms >= 500 ms` OR `p95/p50 >= 3`, critical at `>= 1000 ms`)
- **What it means**: Either an endpoint's 95th-percentile latency is objectively slow (`>= 500 ms` high, `>= 1000 ms` critical), **or** its tail is severely skewed relative to its median (`p95 / p50 >= 3.0`), meaning typical requests are fast while 5% of users hit heavy queueing, cold caches, or lock contention.

---

## Behavior With vs. Without Server-Side Telemetry

Because APE runs local-first and Datadog live HTTP transport is disabled in offline mode (see [8.5 Datadog Integration Status](../08-integrations/DATADOG_INTEGRATION.md)):

- **`error_spike` and `endpoint_latency_tail`** run automatically on **every** JMeter and k6 execution using parsed HTTP results.
- **`cpu_saturation`, `memory_pressure`, and `database_contention`** fire whenever real telemetry fields (`peakCpuPct`, `peakMemoryPct`, `peakDbLatencyMs`) are provided to the analysis input. When telemetry is absent, APE does **not** guess or fabricate CPU/memory numbers — instead, it flags latency/error bottlenecks as measured facts and lists server telemetry verification in its unverified hypotheses.

---

## Technical Reference

- **Bottleneck Detection Rules**: [`packages/integrations/src/performance-intelligence.ts`](../../packages/integrations/src/performance-intelligence.ts)
- **Bottleneck Schemas**: [`packages/shared/src/performance-contracts.ts`](../../packages/shared/src/performance-contracts.ts)

---

## Related Chapters

- [9.3 Performance Analysis](PERFORMANCE_ANALYSIS.md)
- [9.5 Recommendations](RECOMMENDATIONS.md)
- [8.5 Datadog Integration Status](../08-integrations/DATADOG_INTEGRATION.md)
