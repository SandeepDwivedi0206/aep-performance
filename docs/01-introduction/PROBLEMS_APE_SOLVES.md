# 1.4 Problems APE Solves

This section maps concrete day-to-day engineering pain points directly to how APE addresses them in the current codebase.

---

## Problem 1: "We Don't Even Know All the APIs Our Application Calls"

- **The Pain**: OpenAPI documentation is often incomplete or outdated, while single-page web applications trigger hidden backend calls behind the scenes.
- **How APE Solves It**: `ape discover` and `ape explore` combine multiple discovery sources — OpenAPI/Swagger JSON documents, HTTP Archive (HAR 1.2) captures, static source-code route scanning, a built-in policy-guarded Live HTTP crawler, and optional browser exploration (`ego-lite` or `playwright`) — into a unified, deduplicated endpoint inventory and application topology graph.

## Problem 2: "Authentication and Dynamic Tokens Break Every Replay"

- **The Pain**: Recorded HTTP traffic expires within minutes because session cookies, JSON Web Tokens (JWTs), Cross-Site Request Forgery (CSRF) tokens, and newly created resource IDs change on every login or checkout.
- **How APE Solves It**: APE's Authentication Intelligence analyzes login endpoints, cookie attributes, and token lifecycles into a sanitized `AuthenticationProfile` (without saving raw secrets). Its correlation engine maps producer-to-consumer token and entity-ID flows and blocks script generation if mandatory correlations remain unresolved.

## Problem 3: "Passwords and Tokens Leak Into Test Scripts and Logs"

- **The Pain**: Engineers often hardcode credentials inside `.jmx` files, `.js` scripts, CSV files, or command-line flags (where they appear in shell history and process lists).
- **How APE Solves It**:
  - Credentials are stored in an encrypted local vault (`.ape/.secrets.local.json`), never in scripts, manifests, memory records, or CSV test-data files.
  - Generated k6 scripts read secrets exclusively from runtime environment variables (`__ENV.*`); generated JMeter scripts use `System.getenv(...)` or ephemeral `0600` `-q` properties files deleted immediately after execution.
  - Both `@ape/policy` and `@ape/shared` scan serialized files and logs to block raw secrets from ever reaching disk.

## Problem 4: "Running Load Tests Accidentally Hits Wrong Targets or Exceeds Safe Limits"

- **The Pain**: One typo in a URL or virtual user count can overload a shared staging server or accidentally target production.
- **How APE Solves It**: `PolicyEngine` enforces domain allowlists, blocks cloud metadata and unauthorized private IP ranges (including DNS rebinding checks), blocks production targets by default, enforces upper bounds on virtual users (`maxConcurrentUsers: 100`), request rates (`maxRequestRateRps: 200`), and duration (`maxTestDurationSeconds: 3600`), and requires explicit human approval before executing load tests.

## Problem 5: "We Already Have JMeter and k6 Scripts, and We Don't Want to Re-Record Them Every Time"

- **The Pain**: Teams either abandon existing scripts when adopting a new platform, or waste time re-opening browsers and re-recording every time they want to repeat a test.
- **How APE Solves It**: APE's Reusable Performance Test Asset subsystem (`ape asset`) lets you register APE-compiled scripts or import existing `.jmx` and `.k6.js` files. Imported scripts undergo strict static security inspection (XML/JS syntax, secret scan, XXE/BeanShell/`eval` detection, path containment, target URL check) and require explicit operator approval (`ape asset approve-import`) before execution. Once approved, `ape asset run` executes them directly via JMeter or k6 with zero browser or discovery overhead.

## Problem 6: "Long-Running Orchestrations Crash Mid-Way and Lose Progress"

- **The Pain**: If a terminal closes, a target times out, or an operator steps away during an approval prompt, multi-step test pipelines often must be restarted from zero.
- **How APE Solves It**: APE persists every task, checkpoint, shared context snapshot, conflict record, and orchestration event atomically to `.ape/state/`. Operators can inspect workspace readiness with `ape doctor` and resume paused orchestrations (`ape orchestrate resume`) or paused asset runs (`ape asset resume`) safely.

## Problem 7: "Performance Reports Are Raw Tables That Nobody Can Act On"

- **The Pain**: Raw `.jtl` or NDJSON files do not tell a product manager whether the application met its Service Level Agreement (SLA), where the slowest endpoint is, how much traffic headroom remains, or whether today's release regressed compared to last week.
- **How APE Solves It**: Every completed `ape run` automatically generates detailed HTML, Markdown, and JSON reports with latency percentiles (`p50`, `p90`, `p95`, `p99`), per-endpoint breakdowns, bottleneck alerts, capacity estimates, 3-run trend forecasts, baseline regression comparisons, and clearly separated facts vs. unverified hypotheses.

---

## Related Chapters

- [1.5 Key Concepts](KEY_CONCEPTS.md)
- [2.5 Supported and Unsupported Features](../02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
- [10.6 Operational Safety](../10-security-and-reliability/OPERATIONAL_SAFETY.md)
