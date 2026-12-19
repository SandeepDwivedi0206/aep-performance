# APE RQS-1 — Memory Integrity Qualification & Forensic Investigation Report

**Date:** 2026-12-18  
**Sprint:** APE RQS-1 — Release Qualification Sprint  
**Task ID:** `RQS1-T4` (Agent 4 — Memory Integrity Investigation)  
**Investigated Target (Strictly Untouched):** `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md`  
**Scope:** `.ape/memory/` store, `.ape/indexes/memory-index.json`, `@ape/memory` (`packages/memory/src/memory-format.ts`, `packages/memory/src/local-memory-manager.ts`), originating agent (`packages/agents/src/deterministic-agents.ts`), and CLI inspection surface (`apps/cli/src/cli-runner.ts`)  
**Explicit Disposition:** **`CORRUPTED`** _(non-malicious external Prettier 3.5.3 reformatting prior to P9 `.prettierignore` hardening; zero semantic data loss; requires operator-approved recovery; original file preserved 100% untouched)_  
**Overall Qualification Status:** **`LIVE PASS`** _(tamper detection, loader/verifier determinism, isolation, schema enforcement, atomic partial-write resilience, and recovery simulation all verified live; 0 release blockers; 4 non-blocking engineering/operational follow-ups + 1 operator recovery action documented)_

---

## Executive Summary & RQS-1 Qualification Matrix

All read-only forensic analyses were executed against the workspace `.ape/` store without modifying a single byte under `.ape/` or `artifacts/`. All mutating experiments (Prettier reproduction, CRLF/BOM/schema/corruption diagnostics, partial-write `.tmp`/`.lock` tests, and backup/recovery simulations) ran exclusively inside isolated ephemeral directories (`%TEMP%\ape-rqs1-a4-memory-*`), which were deleted immediately upon completion.

| Area                           | Verification Check                                                                        | Classification                    | Key Evidence                                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Target Forensics**           | Exact bytes, UTF-8 / BOM, LF vs CRLF, raw SHA-256                                         | **`LIVE PASS`**                   | `991` bytes, valid UTF-8, `0` BOM, `35` LF / `0` CRLF, SHA-256 `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625`                                  |
| **Checksum Algorithm**         | `computeRecordChecksum` canonicalization & key/tag order determinism                      | **`LIVE PASS`**                   | Identical digest `45715f39...` across permuted top-level/nested keys & reversed tag arrays (`keyAndTagOrderInvariant: true`)                                       |
| **Provenance Trace**           | Cross-check against `journey-blueprint-synthesizer`, task result, checkpoint, and index   | **`LIVE PASS`**                   | Reconstructed pre-Prettier 989-byte record produces exact stored checksum `ecf5458e...` matching `result-plan-3547f9f9-task-5-attempt-1.json` `evidence[0].sha256` |
| **Root-Cause Proof**           | Bit-for-bit Prettier 3.5.3 reproduction on temp copy                                      | **`LIVE PASS`**                   | Formatting reconstructed 989-byte file inserts exactly 2 `0x0a` (`\n`) bytes (offsets `633`, `817`), reproducing `991` bytes & SHA-256 `1e17968a...` bit-for-bit   |
| **Full Store & Index Audit**   | Scan all `.ape/memory/` files + `.ape/indexes/memory-index.json` drift check              | **`LIVE PASS`**                   | `2/2` JSON records valid (`surface-plan-3547f9f9-task-2.json`, `corr-plan-3547f9f9-task-4.json`); `1/1` MD record isolated as corrupted; `0` index metadata drift  |
| **CLI Inspection**             | `node apps/cli/dist/bin.js memory inspect --json` (read-only)                             | **`LIVE PASS`**                   | Exit code `1` (`EXIT_OPERATIONAL_ERROR`); returns 2 valid records + isolates 1 corrupted file with actionable `recoveryHint`                                       |
| **Isolation & Search**         | App isolation, `_global` opt-in, tag (`all`/`any`), text search, read-only facade         | **`LIVE PASS`**                   | Strict `applicationId` scoping verified; `includeGlobal` opt-in verified; tag/text filters exact; read-only facade blocks writes (`MEM-04` override caveat noted)  |
| **Corruption Diagnostics**     | Malformed JSON, tampered checksum, missing/truncated/invalid MD header, dir mismatch      | **`LIVE PASS`**                   | All 8 failure modes isolated in `inspect().corruptedFiles` as recoverable `StorageCorruptionError` without failing healthy records (`MEM-02` `get()` gap noted)    |
| **CRLF & BOM Sensitivity**     | Windows CRLF on MD header/body & JSON; UTF-8 BOM on MD/JSON                               | **`LIVE PASS`** _(defect logged)_ | MD CRLF fails header match (`MEM-01`); JSON CRLF tolerated; UTF-8 BOM rejected cleanly as `StorageCorruptionError` on both MD & JSON                               |
| **Schema Compatibility**       | Reject unsupported `schemaVersion: "2.0.0"`                                               | **`LIVE PASS`**                   | Rejected cleanly with `StorageCorruptionError: Unsupported memory schemaVersion "2.0.0" (expected 1.x)`                                                            |
| **Atomic & Recovery Behavior** | Orphan `.tmp`/`.lock` filtering, stale lock cleanup, overwrite recovery, `rebuildIndex()` | **`LIVE PASS`**                   | `.tmp`/`.lock` ignored cleanly by `inspect()`; stale lock recovered via `withFileLock`; overwrite recovery & Option A/B dry-runs verified                          |
| **Unit Test Suite**            | `pnpm exec vitest run tests/unit/memory.test.ts`                                          | **`LIVE PASS`**                   | `1` test file, `6/6` tests passed (including 35-operation concurrent write stress test)                                                                            |
| **Untouched Guarantee**        | Before vs After SHA-256 & mtime check of original `.ape/` files                           | **`LIVE PASS`**                   | Target SHA-256 `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625` & mtime `2026-12-18T05:23:42.791Z` 100% unchanged                                |

---

## 1. Exact Byte, Encoding, Line-Ending, and SHA-256 Forensics

Read-only byte-level inspection of `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md` and all companion store files yielded:

| File Path                                                                 | Size (Bytes) | Encoding / BOM                                      | Line Endings (LF / CRLF / CR) | Trailing LF  | Raw File SHA-256                                                   | Last Modified (UTC)        |
| ------------------------------------------------------------------------- | -----------: | --------------------------------------------------- | ----------------------------- | ------------ | ------------------------------------------------------------------ | -------------------------- |
| `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md`       |        `991` | Valid UTF-8, ASCII-only (`0` non-ASCII), **No BOM** | `35` LF / `0` CRLF / `0` CR   | Yes (`0x0a`) | `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625` | `2026-12-18T05:23:42.791Z` |
| `.ape/memory/applications/commerce-web/surface-plan-3547f9f9-task-2.json` |        `762` | Valid UTF-8, ASCII-only, **No BOM**                 | `21` LF / `0` CRLF / `0` CR   | Yes (`0x0a`) | `5e26292c33e96d279837bad322740720fabfd0f63cec13b27e9c6dbf1a73fef1` | `2026-12-18T05:23:42.679Z` |
| `.ape/memory/correlations/commerce-web/corr-plan-3547f9f9-task-4.json`    |        `712` | Valid UTF-8, ASCII-only, **No BOM**                 | `21` LF / `0` CRLF / `0` CR   | Yes (`0x0a`) | `87880e89f39f53e7e2a78b1a129882a56e89ef49d6d6ade135543db29538e916` | `2026-12-18T05:23:42.708Z` |
| `.ape/indexes/memory-index.json`                                          |       `1705` | Valid UTF-8, ASCII-only, **No BOM**                 | `48` LF / `0` CRLF / `0` CR   | Yes (`0x0a`) | `9f94de7dca3669bba10031b194fcd401f261f1615ff0c40705fb8145ea380ce1` | `2026-12-18T05:02:38.780Z` |

### Structural Byte Offsets in `journey-plan-3547f9f9-task-5.md`

- **Header Start Delimiter (`<!-- ape:memory-meta\n`):** Byte offset `0` (Line 1, length `21` bytes).
- **JSON Metadata Header Block:** Byte offsets `21..627` (Lines 2–22). Matches `canonicalJsonStringify(metaObj).trimEnd()` byte-for-byte (`headerJsonMatchesCanonical: true`).
- **Stored Checksum Location:** Line 5 inside the JSON metadata comment header:
  - `"checksum": "ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b"`
- **Header End Delimiter (`\n-->\n`):** Byte offsets `628..632` (Lines 22–23, length `5` bytes).
- **Markdown Body Start:** Byte offset `633` (Line 24). **Critically, byte `633` is `0x0a` (`\n`)** (`bodyStartsWithNewline: true`), whereas `serializeMarkdownRecord()` emits `# Performance Journey Hypothesis:...` immediately at byte `633`.
- **On-Disk Verification Outcome (`parseMarkdownRecord`):**
  - Throws `StorageCorruptionError` (`code: "APE_STORAGE_CORRUPTION"`, `recoverable: true`):
  - `reason`: `Checksum mismatch (expected f132a799db83fcd42256b31c3b3293dd77715aa167cd9cf4bed8334098f751f7, found ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b)`
  - `recoveryHint`: `File contents were modified outside managed API or partially corrupted; re-save via LocalMemoryManager.`

---

## 2. Checksum Canonicalization Algorithm & Determinism Verification

In `packages/memory/src/memory-format.ts:38-53`, `computeRecordChecksum()` hashes a deterministically key-sorted JSON serialization (`canonicalJsonStringify` in `packages/shared/src/fs-atomic.ts:12-32`) via SHA-256 over UTF-8:

- **Hashed Fields:** `schemaVersion`, `id`, `applicationId`, `category`, `format`, `title`, `tags` (defensively copied and lexicographically sorted via `[...record.tags].sort()`), `content` (recursively key-sorted), and `markdownBody: record.markdownBody ?? null`.
- **Excluded Fields:** `checksum`, `createdAt`, `updatedAt`, plus `sourceAgentId`, `sourceTaskId`, and `confidence` (see `MEM-03` below).

### Empirical Determinism Check

Testing `computeRecordChecksum()` with:

1. Base object: `tags: ['journey', 'blueprint']`, `content: { b: 2, a: 1, nested: { z: true, a: false } }` -> **`45715f39fee6bcd8dd849321bf5970e3070e7674a238b6250178c19c454feaa2`**
2. Permuted object (reversed top-level keys, reversed nested `content` keys, reversed `tags: ['blueprint', 'journey']`) -> **`45715f39fee6bcd8dd849321bf5970e3070e7674a238b6250178c19c454feaa2`** (`keyAndTagOrderInvariant: true`)
3. Provenance/confidence mutation check (altered `sourceAgentId`, `sourceTaskId`, `confidence: 0.01`) -> **`45715f39fee6bcd8dd849321bf5970e3070e7674a238b6250178c19c454feaa2`** (`provenanceAndConfidenceExcludedFromChecksum: true`, documented under `MEM-03`).

**Conclusion:** Checksum computation is 100% deterministic and invariant to property insertion order and tag ordering.

---

## 3. Historical Write Provenance & Millisecond Forensic Timeline

Cross-referencing `packages/agents/src/deterministic-agents.ts:270-334` (`runJourneySynthesizer`), `.ape/state/tasks/plan-3547f9f9-task-5.json`, `.ape/state/executions/result-plan-3547f9f9-task-5-attempt-1.json`, `.ape/state/checkpoints/plan-3547f9f9-task-5/chk-1797570158457-0004.json`, `.ape/indexes/memory-index.json`, and filesystem timestamps establishes an unambiguous timeline:

| UTC Timestamp                  | Artifact / Event                                | Verified Forensic Detail                                                                                                                          |
| ------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026-12-18T04:16:14.108Z`     | `.prettierrc.json`                              | Prettier config (`endOfLine: "lf"`, `printWidth: 100`, `tabWidth: 2`, `singleQuote: true`, `trailingComma: "all"`)                                |
| `2026-12-18T05:02:37.643Z`     | `surface-plan-3547f9f9-task-2.json` created     | Written by `app-surface-inspector`; stored checksum `7959c670...` matches `result-plan-3547f9f9-task-2-attempt-1.json` `evidence[0].sha256`       |
| `2026-12-18T05:02:38.156Z`     | `corr-plan-3547f9f9-task-4.json` created        | Written by `workflow-correlation-mapper`; stored checksum `9562fd7c...` matches `result-plan-3547f9f9-task-4-attempt-1.json` `evidence[0].sha256` |
| `2026-12-18T05:02:38.427Z`     | `journey-plan-3547f9f9-task-5.md` created       | Written by `journey-blueprint-synthesizer` (`989` bytes, SHA-256 `4dbdec99...`, checksum `ecf5458e...`)                                           |
| `2026-12-18T05:02:38.462Z`     | `chk-1797570158457-0004.json` saved             | Checkpoint `persisted-journey-blueprint`, `progressPercent: 100`, `memoryRecordId: "journey-plan-3547f9f9-task-5"`                                |
| `2026-12-18T05:02:38.494Z`     | `result-plan-3547f9f9-task-5-attempt-1.json`    | `status: "completed"`, `durationMs: 76`, `evidence[0].sha256: "ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b"`                 |
| `2026-12-18T05:02:38.780Z`     | `.ape/indexes/memory-index.json` updated        | Index finalized with all 3 entries (`updatedAt: "2026-12-18T05:02:38.777Z"`); never rewritten afterward                                           |
| **`2026-12-18T05:23:42.679Z`** | `surface-plan-3547f9f9-task-2.json` reformatted | **Prettier bulk pass** collapsed 2-element `"tags"` array onto 1 line (`774` -> `762` bytes)                                                      |
| **`2026-12-18T05:23:42.708Z`** | `corr-plan-3547f9f9-task-4.json` reformatted    | **Prettier bulk pass** collapsed `"correlationCandidates"` and `"tags"` arrays onto 1 line (`748` -> `712` bytes)                                 |
| **`2026-12-18T05:23:42.791Z`** | `journey-plan-3547f9f9-task-5.md` reformatted   | **Prettier bulk pass** inserted 2 `\n` bytes (`989` -> `991` bytes) — **112 ms window across all 3 `.ape/memory/` files**                         |
| `2026-12-18T08:17:27.519Z`     | `.prettierignore` hardened (P9)                 | Added `.ape/memory/` and `artifacts/` to `.prettierignore` (~2h 54m after the `05:23:42Z` formatting pass)                                        |

**Interrupted Write Ruled Out:** Task `plan-3547f9f9-task-5` completed cleanly (`status: "completed"`, checkpoint at `100%`, complete trailing LF, exact index match). The corruption occurred ~21 minutes later during a repository-wide `prettier --write .` run before `.ape/memory/` was added to `.prettierignore`.

---

## 4. Cryptographic Bit-for-Bit Prettier Reproduction Proof (Temp Copy Only)

Reconstructing the exact Markdown body emitted by `runJourneySynthesizer` (`packages/agents/src/deterministic-agents.ts:275-286`) for `task.title = "Performance Journey Modeling (5/5)"`, `applicationId = "commerce-web"`, `correlations.length = 1` and serializing it via `serializeMarkdownRecord()` in `%TEMP%\ape-rqs1-a4-memory-*\prettier-test\` produced:

1. **Pre-Prettier Reconstructed File:**
   - Size: **`989` bytes**
   - File SHA-256: **`4dbdec99fb21f8d87e94c90a4038786467bf6a8e0c5ca763bdc41c5a9b5995bc`**
   - `computeRecordChecksum()`: **`ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b`** — **100% EXACT MATCH** to stored `.checksum` and `result-plan-3547f9f9-task-5-attempt-1.json` `evidence[0].sha256`.
2. **After Running `prettier --config .prettierrc.json --write <temp-copy>` (Prettier `3.5.3`):**
   - Size: **`991` bytes** (`+2` bytes)
   - File SHA-256: **`1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625`**
   - Buffer Equality vs Untouched Disk File: **`exactBitForBitMatch: true` (100% BIT-FOR-BIT IDENTICAL)**
   - Exact 2 Byte Insertions:
     - **Disk byte offset `633`** (Line 24): inserted `0x0a` (`\n`) between `-->\n` and `# Performance Journey Hypothesis:...`
     - **Disk byte offset `817`** (Line 32): inserted `0x0a` (`\n`) between `## Steps\n` and `1. Browse landing/catalog endpoint (read-only).`

### Why the Two Companion `.json` Records Passed Despite Also Being Reformatted by Prettier

Running the exact same Prettier reproduction on `canonicalJsonStringify()` copies of both JSON records in `%TEMP%` proved:

- `surface-plan-3547f9f9-task-2.json`: `canonicalJsonStringify` = `774` bytes; after Prettier = **`762` bytes** (`surfacePostPrettierEqualsDisk: true`, bit-for-bit match to disk).
- `corr-plan-3547f9f9-task-4.json`: `canonicalJsonStringify` = `748` bytes; after Prettier = **`712` bytes** (`corrPostPrettierEqualsDisk: true`, bit-for-bit match to disk).

Both `.json` records **still passed** checksum verification (`2/2` valid) because `parseJsonRecord()` parses raw JSON into a JavaScript object (discarding JSON whitespace/array-wrapping differences) before re-canonicalizing via `canonicalJsonStringify()`. By contrast, `parseMarkdownRecord()` hashes the raw `markdownBody` string verbatim, so Prettier's 2 inserted `\n` bytes altered `markdownBody` and triggered the checksum mismatch.

---

## 5. Full `.ape/memory/` Store & `.ape/indexes/memory-index.json` Drift Audit

Live read-only verification via both `LocalMemoryManager.inspect()` and `node apps/cli/dist/bin.js memory inspect --json` (exit code `1`):

| Index Key                                                | File Exists | `inspect()` Verdict      | Stored Checksum     | Recomputed Checksum           | Index Metadata Drift             |
| -------------------------------------------------------- | ----------- | ------------------------ | ------------------- | ----------------------------- | -------------------------------- |
| `applications:commerce-web:surface-plan-3547f9f9-task-2` | Yes         | **VALID**                | `7959c670...61c58b` | `7959c670...61c58b` (Match)   | None (exact match)               |
| `correlations:commerce-web:corr-plan-3547f9f9-task-4`    | Yes         | **VALID**                | `9562fd7c...ace174` | `9562fd7c...ace174` (Match)   | None (exact match)               |
| `journeys:commerce-web:journey-plan-3547f9f9-task-5`     | Yes         | **CORRUPTED** (isolated) | `ecf5458e...4a831b` | `f132a799...751f7` (Mismatch) | None (header fields match index) |

- Total files under `.ape/memory/` (excluding `.gitkeep`): `3`. Zero unindexed files, zero orphaned index entries, zero `.tmp` or `.lock` leftovers.

---

## 6. Isolated Behavioral Verification (`%TEMP%\ape-rqs1-a4-memory-*`)

All behavioral and adversarial tests ran against isolated temporary workspaces under `%TEMP%\ape-rqs1-a4-memory-*` (deleted before completion):

| Test Category                          | Scenario Tested                                                                                                      | Observed Result                                                                                                                                                                      | Verdict                             |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| **Application Isolation**              | `search({ applicationId: 'app-alpha' })` vs `app-beta` vs `includeGlobal: true`                                      | `app-alpha` returned `['md-alpha-1', 'rec-alpha-1']`; with `includeGlobal: true` returned `['md-alpha-1', 'rec-alpha-1', 'rec-global-1']`; `app-beta` returned `['rec-beta-1']`      | **`LIVE PASS`**                     |
| **Search & Tag Filtering**             | `matchAllTags: true` (`['checkout','api']`), `matchAllTags: false` (`['journey','catalog']`), `text: 'Step 1: Cart'` | Exact matches: `['rec-alpha-1']`, `['md-alpha-1','rec-beta-1']`, `['md-alpha-1']`; case-normalized sorted tags                                                                       | **`LIVE PASS`**                     |
| **Agent Facade**                       | Default app scoping, `allowWrites: false`, explicit `applicationId` override                                         | Default scoped to `app-alpha`; `allowWrites: false` threw `ValidationError`; explicit `applicationId: 'app-beta'` returned `['rec-beta-1']` (logged as `MEM-04`)                     | **`LIVE PASS`** _(note `MEM-04`)_   |
| **Missing Record Handling**            | `get()` for non-existent ID                                                                                          | Returned `null` cleanly                                                                                                                                                              | **`LIVE PASS`**                     |
| **Windows CRLF on MD**                 | Full file converted LF -> CRLF (`\r\n`)                                                                              | `StorageCorruptionError`: `Missing APE markdown metadata header` (`MEM-01`)                                                                                                          | **`LIVE PASS`** _(logged `MEM-01`)_ |
| **Windows CRLF in MD Body Only**       | LF header + CRLF `markdownBody`                                                                                      | `StorageCorruptionError`: `Checksum mismatch` (`MEM-01`)                                                                                                                             | **`LIVE PASS`** _(logged `MEM-01`)_ |
| **Windows CRLF on JSON**               | Valid JSON file converted LF -> CRLF                                                                                 | Loaded cleanly without error (`threw: false`)                                                                                                                                        | **`LIVE PASS`**                     |
| **UTF-8 BOM**                          | `\uFEFF` prepended to valid `.md` and `.json`                                                                        | Both threw recoverable `StorageCorruptionError` (`Missing APE markdown metadata header` / `Invalid JSON syntax`)                                                                     | **`LIVE PASS`**                     |
| **Schema Version `2.0.0`**             | Synthetic valid-checksum record with `schemaVersion: "2.0.0"`                                                        | Threw recoverable `StorageCorruptionError`: `Unsupported memory schemaVersion "2.0.0" (expected 1.x)`                                                                                | **`LIVE PASS`**                     |
| **Markdown Header Corruption**         | Truncated header (missing `-->`) & invalid JSON in header                                                            | Both threw recoverable `StorageCorruptionError` with specific reasons and `recoveryHint`                                                                                             | **`LIVE PASS`**                     |
| **Directory Location Mismatch**        | `applicationId: "app-beta"` file placed under `applications/app-alpha/`                                              | `inspect()` isolated it with `Record location (applications/app-alpha) does not match internal metadata (applications/app-beta)`; `get()` did not reject (`MEM-02`)                  | **`LIVE PASS`** _(note `MEM-02`)_   |
| **Partial-Write `.tmp` & `.lock`**     | Orphan `*.tmp` and `*.lock` files placed in app dir + stale `.lock` acquisition test                                 | `inspect()` ignored `.tmp` and `.lock` with 0 false positives (`orphanTmpAndLockIgnoredByInspect: true`); `withFileLock` reclaimed expired lock cleanly (`staleLockRecovered: true`) | **`LIVE PASS`**                     |
| **Overwrite Recovery & Index Rebuild** | `putMarkdown()` over corrupted file + `rebuildIndex()`                                                               | Overwrote atomically, loaded cleanly with valid checksum; `rebuildIndex()` excluded corrupted files and indexed all healthy records (`5` entries)                                    | **`LIVE PASS`**                     |
| **Existing Unit Tests**                | `pnpm exec vitest run tests/unit/memory.test.ts`                                                                     | `6/6` tests passed (2061ms), including 35 concurrent contended/distinct writes                                                                                                       | **`LIVE PASS`**                     |

---

## 7. Defects & Operational Follow-Ups Identified

No release-blocking defects were discovered in `@ape/memory` (`releaseBlocker: false` for all findings). Four engineering/operational follow-ups and one operator recovery action are tracked below:

| ID           | Severity       | Release Blocker | Finding & Code Location                                                                                                                                                                                                                                                                                                     | Recommended Follow-Up                                                                                                                                                     |
| ------------ | -------------- | :-------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`MEM-01`** | **Medium**     |     `false`     | **Windows CRLF sensitivity in Markdown memory loader** (`packages/memory/src/memory-format.ts:16-17,80-99`). Literal `\n` delimiters (`<!-- ape:memory-meta\n`, `\n-->\n`) cause Windows Git `core.autocrlf=true` checkouts to fail with `StorageCorruptionError` on valid `.md` records; repo also lacks `.gitattributes`. | Add `.gitattributes` pinning `.ape/** -text` (or `eol=lf`), and normalize `\r\n` -> `\n` in `parseMarkdownRecord` prior to header/body parsing and checksum verification. |
| **`MEM-02`** | **Low**        |     `false`     | **Location-vs-metadata validation asymmetry between `inspect()` and `get()`** (`packages/memory/src/local-memory-manager.ts:216-243` vs `340-346`). `inspect()` verifies `record.category === category && record.applicationId === appDirName`, whereas `get()` does not; neither validates filename stem === `record.id`.  | Enforce `record.category`, `record.applicationId`, and `record.id` path consistency inside `get()` and filename stem consistency inside `inspect()`.                      |
| **`MEM-03`** | **Low**        |     `false`     | **Provenance & confidence excluded from checksum** (`packages/memory/src/memory-format.ts:38-53`). `computeRecordChecksum()` omits `sourceAgentId`, `sourceTaskId`, and `confidence` despite the parameter type only omitting `checksum                                                                                     | createdAt                                                                                                                                                                 | updatedAt`. | Document explicitly or include in v1.1/v2 checksum spec (do not change v1.0.0 hash input without a schema migration to avoid invalidating existing records). |
| **`MEM-04`** | **Low**        |     `false`     | **Agent facade allows caller `applicationId` override** (`packages/memory/src/local-memory-manager.ts:443-485`). `createAgentFacade()` falls back to `boundApp` via `??`, allowing a specialist agent to pass another `applicationId` to read/write across apps.                                                            | Enforce `boundApp` strictly (or reject cross-app overrides unless explicitly granted by policy) for strict multi-app tenant isolation.                                    |
| **`MEM-05`** | **Info (Ops)** |     `false`     | **Pre-existing Prettier-formatted record keeps `ape doctor --json` at `8/9` (`local_memory_store: fail`)** until operator-approved recovery is executed on `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md`.                                                                                             | Execute Operator-Approved Recovery Option A below (verified dry-run restores `3/3` valid memory records and `9/9` healthy status).                                        |

---

## 8. Explicit Disposition & Operator-Approved Backup + Recovery Procedure (Not Yet Applied)

- **Explicit Disposition:** **`CORRUPTED`** (external 2-byte Prettier whitespace injection; zero semantic corruption; preserved untouched per strict read-only rule).
- **Pre-Condition Verified:** `.prettierignore` already ignores `.ape/memory/`, `.ape/state/`, `.ape/indexes/`, and `artifacts/` (verified present), preventing recurrence during `pnpm format`.

### Dry-Run Comparison of Recovery Options (Verified in `%TEMP%\ape-rqs1-a4-memory-*`)

| Attribute                                                          | **Option A (RECOMMENDED): Exact Pre-Prettier Byte Restoration**                             | Option B (Not Recommended): Re-Save Formatted Body via `LocalMemoryManager.putMarkdown()`                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Backup Verified**                                                | Backup SHA-256 = `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625`         | Backup SHA-256 = `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625`                                    |
| **Post-Recovery Size & SHA-256**                                   | **`989` bytes**, **`4dbdec99fb21f8d87e94c90a4038786467bf6a8e0c5ca763bdc41c5a9b5995bc`**     | New file hash (depends on `updatedAt` timestamp)                                                                       |
| **Post-Recovery Record Checksum**                                  | **`ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b`** (Original preserved) | `f132a799db83fcd42256b31c3b3293dd77715aa167cd9cf4bed8334098f751f7` (Changed)                                           |
| **Provenance Link (`result-plan-3547f9f9-task-5-attempt-1.json`)** | **100% Preserved** (`evidence[0].sha256` matches)                                           | **Broken** (`evidence[0].sha256` diverges)                                                                             |
| **Original `createdAt` (`2026-12-18T05:02:38.427Z`)**              | **100% Preserved**                                                                          | **Lost & Reset to `now`** (because `readExistingTimestamp()` catches `StorageCorruptionError` and returns `undefined`) |
| **`LocalMemoryManager.inspect()` After**                           | **`3/3` valid, `0` corrupted**                                                              | `3/3` valid, `0` corrupted                                                                                             |

### Exact Operator-Approved Steps (Option A — Do NOT Run Without Explicit Operator Approval)

1. **Create Verified Byte-Exact Backup Outside `.ape/`:**
   - Copy `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md` to an external backup path (e.g., `backups/journey-plan-3547f9f9-task-5.md.2026-12-18.bak`).
   - Verify **Before / Backup SHA-256** equals **`1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625`** (`991` bytes).
2. **Restore the Exact Pre-Prettier 989 Bytes (Remove the 2 Prettier-Inserted `\n` Bytes):**
   - Remove the single blank line immediately after `-->\n` (disk byte offset `633`, line 24) and the single blank line immediately after `## Steps\n` (disk byte offset `817`, line 32), preserving pure LF line endings and UTF-8 without BOM.
3. **Verify Post-Recovery Cryptographic Digests & CLI Health:**
   - Verify **After File SHA-256** equals **`4dbdec99fb21f8d87e94c90a4038786467bf6a8e0c5ca763bdc41c5a9b5995bc`** (`989` bytes).
   - Run `node apps/cli/dist/bin.js memory inspect --json` -> expect exit code `0`, `3` valid records, `0` corrupted files, and `journey-plan-3547f9f9-task-5` checksum `ecf5458eea72b7a32e17480c86e4c34367ebc29f8d689f55018980ccd94a831b`.
   - Run `node apps/cli/dist/bin.js doctor --json` -> expect `local_memory_store: ok` (`3 valid memory record(s), 0 corrupted files`) and overall `healthy: true` (`9/9`).
   - Optional hardening: add `.gitattributes` containing `.ape/** -text` to prevent Windows Git CRLF conversion (`MEM-01`).

---

## 9. Final Untouched Integrity Verification

Immediately following all investigations and temp directory cleanup, all workspace `.ape/memory/` files and `.ape/indexes/memory-index.json` were re-hashed and verified 100% unmodified:

| File                                                                      | Before SHA-256                                                     | After SHA-256                                                      | Match              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------ |
| `.ape/memory/journeys/commerce-web/journey-plan-3547f9f9-task-5.md`       | `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625` | `1e17968a7cb87c33ca87bf8fec357bbfa137e798c105ac23cb31d646bb9db625` | **100% IDENTICAL** |
| `.ape/memory/applications/commerce-web/surface-plan-3547f9f9-task-2.json` | `5e26292c33e96d279837bad322740720fabfd0f63cec13b27e9c6dbf1a73fef1` | `5e26292c33e96d279837bad322740720fabfd0f63cec13b27e9c6dbf1a73fef1` | **100% IDENTICAL** |
| `.ape/memory/correlations/commerce-web/corr-plan-3547f9f9-task-4.json`    | `87880e89f39f53e7e2a78b1a129882a56e89ef49d6d6ade135543db29538e916` | `87880e89f39f53e7e2a78b1a129882a56e89ef49d6d6ade135543db29538e916` | **100% IDENTICAL** |
| `.ape/indexes/memory-index.json`                                          | `9f94de7dca3669bba10031b194fcd401f261f1615ff0c40705fb8145ea380ce1` | `9f94de7dca3669bba10031b194fcd401f261f1615ff0c40705fb8145ea380ce1` | **100% IDENTICAL** |

All ephemeral directories matching `%TEMP%\ape-rqs1-a4-memory-*` were removed cleanly (`0` remaining).
