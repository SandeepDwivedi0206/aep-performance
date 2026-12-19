# 7.5 Memory and Learning

When performance engineers test an application repeatedly over weeks or months, they should not have to rediscover every endpoint, re-analyze every login flow, or forget which regressions happened last sprint.

APE solves this with a **local-first, checksum-verified memory system** under `.ape/memory/` and a **structured regression fingerprint store** under `.ape/state/learning/`.

> **Honesty Note on "Learning"**: APE does **not** perform online machine learning, neural-network training, or LLM fine-tuning. Its "learning" consists of deterministic, schema-validated persistence of verified application knowledge and structured regression fingerprints on your local filesystem.

---

## Why Local Filesystem Memory Instead of a Database?

Per APE's local-first architecture (`ADR-001`), all durable knowledge lives as human-inspectable JSON and Markdown files inside `.ape/`. There is no PostgreSQL, SQLite, Redis, or external vector database to install, secure, or back up.

This gives teams three immediate advantages:
1. **Zero infrastructure overhead**: Clone or initialize a workspace and start working immediately.
2. **Full auditability**: Engineers can open any record in `.ape/memory/` and verify exactly what APE knows.
3. **Corruption detection**: Every record is validated with Zod and protected by a SHA-256 checksum on read and write.

---

## The Five Memory Categories (`LocalMemoryManager`)

`LocalMemoryManager` (`@ape/memory`) organizes all persisted knowledge into **five strict categories** under `.ape/memory/<category>/<appId>/<recordId>.{json|md}`:

| Category | Directory Path | What Gets Stored Here |
|---|---|---|
| **`applications`** | `.ape/memory/applications/<appId>/` | Application registrations, discovery bundles, route/topology maps, sanitized authentication profiles |
| **`journeys`** | `.ape/memory/journeys/<appId>/` | Canonical Journey IR definitions, step sequences, think times, recorded browser workflow metadata |
| **`correlations`** | `.ape/memory/correlations/<appId>/` | Dynamic token extraction rules (JWT, CSRF, session cookies, entity IDs) and secret-free test-data plans |
| **`engineering`** | `.ape/memory/engineering/<appId>/` | API verification reports, script generation metadata, validation diagnostics, engineering findings |
| **`performance`** | `.ape/memory/performance/<appId>/` | Workload models, historical run summaries, baselines, performance analysis reports, capacity estimates |

All records across all five categories are cataloged in a single fast lookup index at **`.ape/indexes/memory-index.json`**.

---

## Built-In Integrity & Security Safeguards

Because specialist agents are strictly forbidden from importing `node:fs` directly, every read and write flows through `AgentMemoryFacade` -> `LocalMemoryManager`, which enforces four guarantees automatically:

1. **Zod Schema Validation (Read & Write)**: Every record is checked against strict TypeScript/Zod schemas (including `schemaVersion`) before writing to disk and again when reading back.
2. **SHA-256 Checksum Verification**: Each persisted JSON record stores a SHA-256 integrity digest. If a file is truncated by a power loss or accidentally corrupted by a manual edit, APE detects the mismatch and raises `StorageCorruptionError` with the exact file path.
3. **Zero Plaintext Secrets Guard**: Before any bytes touch the disk, `LocalMemoryManager` runs `assertNoRawSecretsInSerializedData()`. Passwords, API keys, Bearer tokens, cookies, and private keys are blocked from ever being persisted in memory files.
4. **Atomic Writes & Path Containment**: File writes use atomic rename primitives and `ensureSafeSubpath` validation so external IDs can never escape `.ape/memory/` via `..` path traversal.

---

## Structured Regression Fingerprints (`RegressionPatternMemoryStore`)

In addition to the five memory categories, APE maintains a structured regression-pattern store at:

```text
.ape/state/learning/<appId>-regression-patterns.json
```

Managed by `RegressionPatternMemoryStore` (`packages/orchestrator/src/recovery/adaptive-recovery-service.ts`), this store records versioned **regression fingerprints** observed across runs — such as recurring endpoint latency tails, error-rate spikes, or saturation patterns tied to specific workload conditions.

### What It Does (and Does Not Do)

- **What it does**: Persists structured, schema-validated fingerprints of observed regressions so future analysis runs and operators can recognize repeat failure modes quickly.
- **What it does NOT do**: It does **not** train statistical ML weights, run gradient descent, call external AI models, or silently alter your workload parameters without human approval.

---

## Technical Reference

- **Local Memory Manager**: [`packages/memory/src/local-memory-manager.ts`](../../packages/memory/src/local-memory-manager.ts)
- **Memory Index Path**: `.ape/indexes/memory-index.json`
- **Regression Pattern Store**: [`packages/orchestrator/src/recovery/adaptive-recovery-service.ts`](../../packages/orchestrator/src/recovery/adaptive-recovery-service.ts)
- **Local-First Persistence ADR**: [`docs/decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md`](../decisions/ADR-001-LOCAL-FILESYSTEM-PERSISTENCE.md)

---

## Related Chapters

- [7.3 Agent Collaboration](AGENT_COLLABORATION.md)
- [7.6 Policy and Guardrails](POLICY_AND_GUARDRAILS.md)
- [7.7 Recovery and Self-Healing](RECOVERY_AND_SELF_HEALING.md)
- [7.8 AI Capabilities and Limitations](AI_CAPABILITIES_AND_LIMITATIONS.md)
