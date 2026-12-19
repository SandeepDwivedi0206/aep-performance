# ADR-001: Local Filesystem Persistence Without External Databases

- **Status**: Accepted
- **Date**: 2026-12-18
- **Deciders**: APE Architecture Team (Sprint 0)

## Context

APE requires durable storage for:

1. Application knowledge, API correlations, engineering notes, and performance journey blueprints.
2. Agent task lifecycles, dependency graphs, execution summaries, and crash-recovery checkpoints.
3. Searchable metadata indexes across applications, categories, and tags.

Conventional platforms often introduce PostgreSQL, SQLite, Redis, or vector databases early. However, APE is designed as a **local-first, CLI-centric engineering tool** used alongside Git, Cursor, and GitHub Copilot where the repository itself must serve as the single source of truth.

## Decision

Persist all APE memory, state, checkpoints, and indexes **exclusively in the local filesystem** under `.ape/` using:

- Canonical, schema-versioned JSON files (`.json`) for structured records, task states, checkpoints, and indexes.
- Standard Markdown files (`.md`) with embedded JSON metadata headers (`<!-- ape:memory-meta ... -->`) for human-readable knowledge documents.
- Zod validation before writes and after reads, paired with SHA-256 checksums on memory records.
- Atomic writes via sibling temporary files (`<target>.<pid>.<uuid>.tmp`), `fsync`, and atomic `rename`, serialized by in-process queues and `.lock` files (`withFileLock`).

PostgreSQL, SQLite, external databases, and vector stores are explicitly prohibited in Sprint 0.

## Consequences

### Positive

- **Zero infrastructure & native binary friction**: Runs anywhere Node.js >= 20 runs without Docker containers or C++ native addon compilation issues across Windows, macOS, and Linux.
- **Git-friendly collaboration**: Knowledge documents and application models produce deterministic, human-readable diffs in pull requests.
- **Transparent debugging**: Engineers and AI coding assistants can inspect `.ape/` directly via `ape memory inspect`, `ape task inspect`, or standard file viewers.
- **Strong crash safety**: Temp-file + `fsync` + `rename` prevents half-written JSON files on process termination.

### Negative / Risks & Mitigations

- **Query throughput at massive scale**: Full directory scans do not scale to hundreds of thousands of files. _Mitigation_: Partition by `<category>/<applicationId>/` and maintain `.ape/indexes/memory-index.json`.
- **Windows file rename contention**: Rapid concurrent renames on Windows can transiently raise `EPERM`/`EACCES`. _Mitigation_: Serialize writes through `withFileLock` and apply bounded retry on transient rename errors.
