# APE Local Memory Architecture

## 1. Design Principles

`LocalMemoryManager` (`@ape/memory`) provides durable, Git-friendly knowledge persistence without external databases, SQLite, or vector stores:

- **Human-readable & Git-diffable**: Canonical key-sorted 2-space JSON (`canonicalJsonStringify`) and standard Markdown files.
- **Application isolation**: Records are partitioned by `category` and `applicationId` so multi-application workspaces never leak context across targets.
- **Atomic & concurrent-safe**: Sibling `.tmp` writes + `fsync` + atomic `rename` guarded by in-process queues and `.lock` files (`withFileLock`).
- **Self-verifying**: Every record carries `schemaVersion` (`1.0.0`) and a SHA-256 `checksum` verified on every read.

## 2. Directory & File Layout

```text
.ape/
  memory/
    applications/<applicationId>/<id>.{json|md}
    journeys/<applicationId>/<id>.{json|md}
    correlations/<applicationId>/<id>.{json|md}
    engineering/<applicationId>/<id>.{json|md}
    performance/<applicationId>/<id>.{json|md}
  indexes/
    memory-index.json
```

When `applicationId` is omitted, records default to `_global`. Search queries specifying `applicationId` strictly isolate results to that application unless `includeGlobal: true` is explicitly requested.

## 3. Dual Serialization Formats

### Structured JSON (`format: "json"`)

Stored as `<id>.json` and validated against `AgentMemoryRecordSchema` before persistence and upon retrieval.

### Markdown Knowledge Documents (`format: "markdown"`)

Stored as `<id>.md` using an HTML comment metadata envelope at the top of the file:

```markdown
<!-- ape:memory-meta
{
  "applicationId": "sample-storefront",
  "category": "journeys",
  "checksum": "...",
  "confidence": 0.82,
  ...
}
-->

# Performance Journey Hypothesis

...
```

This format renders cleanly in Markdown viewers (GitHub, Cursor) while allowing atomic single-file persistence and full Zod + SHA-256 checksum verification across both metadata and Markdown body.

## 4. Corruption Detection & Recovery

- **Missing files**: `LocalMemoryManager.get(...)` returns `null` cleanly on `ENOENT`.
- **Corrupted files**: Malformed JSON, missing/truncated Markdown metadata headers, unsupported major `schemaVersion`, directory/metadata mismatch, or SHA-256 checksum mismatch raises `StorageCorruptionError` (`recoverable: true`) containing `filePath`, `reason`, and `recoveryHint`.
- **Workspace inspection**: `LocalMemoryManager.inspect(...)` (used by `ape memory inspect` and `ape doctor`) isolates corrupted files into `corruptedFiles[]` while returning all healthy `records[]`.
- **Index rebuild**: `.ape/indexes/memory-index.json` is updated atomically on mutations and can be reconstructed deterministically from `.ape/memory/` via `rebuildIndex()`.
