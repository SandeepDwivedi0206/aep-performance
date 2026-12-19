# APE Phase P13 — Intelligent Record & Play Architecture

**Version:** 1.0.0  
**Scope:** `@ape/shared`, `@ape/policy`, `@ape/memory`, `@ape/agents`, `@ape/orchestrator`, `@ape/integrations`, `@ape/runtime`, `@ape/cli`, `@ape/mcp`, `.cursor/`

---

## 1. Architectural Principle

APE Phase P13 implements **Intelligent Record & Play** as a layered, local-first, policy-guarded pipeline where **raw browser/network captures are never compiled directly into load scripts**. Every stage passes through strict Zod contracts, deterministic validation, secret redaction, and explicit human approval gates.

```
Authorized App
     │
     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ P13.1 Intelligent Browser Recorder (@ape/integrations)                  │
│  • Primary: ego(lite) real Chromium + CDP Network capture               │
│  • Optional: Playwright adapter (fail-closed if package absent)         │
│  • Controlled HTTP Recorder (deterministic local/CI verification)       │
│  • Pre-persistence Secret Redaction + Bounded Bodies + SSRF Guard       │
│  → artifacts/recordings/<app-id>/<recording-id>/ (6 files + SHA-256)    │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ P13.2–P13.5 Intelligence & Validation Layer                             │
│  • Dynamic MasterSupervisor + AgentRegistry + live-p13-* agents         │
│  • Canonical Journey IR v2.0.0 (100% source traceability)               │
│  • 8-Field Correlation Plan + Confidence & Approval Gating              │
│  • Test-Data Plan (4 classes, per-VU CSV, zero plaintext secrets)       │
│  • Deterministic Validation Agent (hard block on incomplete IR)         │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ P13.6 & P13.8 Deterministic Script Compilers                            │
│  • Apache JMeter JMX Compiler (ThreadGroup, TransactionController,      │
│    CookieManager, HeaderManager, JSONPostProcessor, RegexExtractor,     │
│    CSVDataSet, Timers, Assertions, ${__P(...)} secret refs)             │
│  • k6 JS Compiler Parity (group(), extractors, checks, __ENV refs)      │
│  • Byte-identical determinism; zero unchecked AI XML generation         │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ P13.7 One-User Replay Validation & Hard Load Gate                       │
│  • Real Apache JMeter 5.6.3 (1 VU × 1 iteration)                        │
│  • Validates Auth, Correlations, Step Ordering, Business Assertions     │
│  • Produces replay-report.json + replay-report.md                       │
│  • HARD GATE: Load blocked until Replay PASSES AND explicit approval    │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ P13.11 Approved Load Execution & Consolidated Provenance Reporting      │
│  • Real Apache JMeter 5.6.3 controlled workload + JTL analysis          │
│  • Consolidated Report (JSON + Markdown) with SHA-256 checksums &       │
│    4-category provenance separation                                     │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Package Separation of Concerns

| Package | P13 Responsibility | Strict Invariants |
|---|---|---|
| `@ape/shared` | `recording-contracts.ts`, Journey IR v2.0.0 (`journey-contracts.ts`), 8-field `correlation-contracts.ts`, P13 report extensions (`runtime-contracts.ts`) | Pure Zod schemas & types; zero runtime side effects |
| `@ape/policy` | SSRF (`validateTargetUrlSafety`), allowlists, redaction, `detectUnredactedSecrets` (safe template placeholder recognition) | Fail-closed security boundary |
| `@ape/memory` | `.ape/memory/` durable persistence for journeys, correlations, validation, reports | Local filesystem only; no external DB |
| `@ape/agents` | `live-p13-recording-agent`, `live-p13-test-data-agent`, `live-p13-validation-agent`, `live-p13-compiler-agent`, `live-p13-replay-agent` | **Zero `node:fs` imports**; emits `recommendedNextActions` for dynamic planning |
| `@ape/orchestrator` | `MasterSupervisor`, `DeterministicPlannerAdapter`, `TaskGraph` (including `P12.7-F01` diamond-DAG fix) | Dynamic wave planning; no hardcoded static workflows |
| `@ape/integrations` | `IntelligentBrowserRecorder`, `RecordingArtifactStore`, `buildJourneyIRFromRecording`, `validateP13JourneyIR`, `buildP13CorrelationPlan`, `buildP13TestDataPlan`, `compileP13JMeterJmx`, `compileP13K6Script`, `executeOneUserJMeterReplay`, `ConsolidatedReportBuilder` | Policy-guarded I/O, JMeter/ego(lite) subprocess isolation |
| `@ape/runtime` | `P13RecordPlayService` (`runtime.p13`), `AgentCommandRegistry` (24 built-in commands + P13 aliases), `NaturalLanguageIntentParser`, `MasterOrchestratorFacade` | Single canonical control plane |
| `@ape/cli` | `record`, `data`, `compile`, `replay` subcommands + interactive slash commands & NL input | Thin adapter over `@ape/runtime` |
| `@ape/mcp` | `ApeMcpServer` (JSON-RPC 2.0 / stdio) exposing P13 & platform tools | Delegates 100% to `@ape/runtime`; zero duplicated logic |

---

## 3. Recording Artifact Layout

All browser recordings persist atomically under:

```
artifacts/recordings/<application-id>/<recording-id>/
├── recording.json           # Target, engine, timing, counts, policy summary
├── browser-actions.json     # Ordered UI action timeline + triggered request IDs
├── network-requests.json    # Redacted requests, API categories, initiator links
├── network-responses.json   # Redacted responses, bounded bodies, truncation flags
├── capture-diagnostics.json # Completeness flags, unsupported cases, redaction counts
└── capture-manifest.json    # File list + per-file SHA-256 + manifest SHA-256
```

Existing recording directories are never overwritten (`RECORDING_ALREADY_EXISTS`).

---

## 4. Dynamic Orchestration & Single Runtime Surface

All three operator entry points route through the exact same `createApeRuntime()` / `P13RecordPlayService` + `MasterSupervisor` boundary:

1. **Standalone CLI (`@ape/cli`)**: `/ape-record`, `/ape-explore`, `/ape-journey`, `/ape-correlate`, `/ape-data`, `/ape-compile`, `/ape-replay`, `/ape-load`, `/ape-analyze`, `/ape-report`, plus natural-language instructions.
2. **Cursor Commands (`.cursor/commands/ape-*.md` & `.cursor/agents/ape-performance-engineer.md`)**: Delegate directly to canonical `@ape/cli` commands.
3. **MCP Server (`@ape/mcp`)**: Exposes `ape_record`, `ape_journey`, `ape_correlate`, `ape_data`, `ape_compile`, `ape_replay`, `ape_load`, `ape_report`, `ape_p13_pipeline`, and `ape_exec` backed directly by `@ape/runtime`.
