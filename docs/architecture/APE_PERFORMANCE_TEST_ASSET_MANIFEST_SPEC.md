# APE Performance Test Asset Manifest & Contract Specification (P14)

All P14 reusable asset, inspection, integrity, execution, checkpoint, comparison, and registry contracts are defined with strict Zod schemas in `packages/shared/src/asset-contracts.ts` and validated **both before writing and after reading**. Every persisted record includes `schemaVersion` (default `CURRENT_SCHEMA_VERSION = "1.0.0"`).

---

## 1. Shared Primitive & Enum Schemas

| Schema                         | Validation Rule / Allowed Values                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SafeIdentifierSchema`         | `string`, length `1..128`, matches `/^(_global\|[a-zA-Z0-9][a-zA-Z0-9._-]*)$/`, rejects `..`                                                                          |
| `SemverStringSchema`           | `string`, matches `/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/`                                                                                        |
| `Sha256HexSchema`              | `string`, matches `/^[a-f0-9]{64}$/i` (64-character hex SHA-256 digest)                                                                                               |
| `IsoTimestampSchema`           | ISO-8601 datetime string with timezone offset (`z.string().datetime({ offset: true })`)                                                                               |
| `AssetLifecycleStateSchema`    | `'DRAFT' \| 'IMPORTED' \| 'VALIDATING' \| 'VALIDATED' \| 'ACTIVE' \| 'DEPRECATED' \| 'BLOCKED'`                                                                       |
| `PerformanceAssetStatusSchema` | All 7 canonical uppercase states plus legacy lowercase: `'draft' \| 'imported' \| 'validating' \| 'validated' \| 'released' \| 'active' \| 'deprecated' \| 'blocked'` |
| `AssetRiskLevelSchema`         | `'low' \| 'medium' \| 'high' \| 'critical'`                                                                                                                           |
| `AssetOriginSchema`            | `'ape-generated' \| 'user-imported'`                                                                                                                                  |
| `AssetEngineTypeSchema`        | `'jmeter' \| 'k6'`                                                                                                                                                    |
| `WorkloadProfileNameSchema`    | `'smoke' \| 'load' \| 'stress' \| 'spike' \| 'endurance' \| 'custom'`                                                                                                 |
| `AssetRunStatusSchema`         | `'planned' \| 'awaiting_approval' \| 'running' \| 'completed' \| 'failed' \| 'blocked' \| 'cancelled' \| 'rejected'`                                                  |

---

## 2. `AssetManifestBodySchema` & `AssetManifestSchema` (`manifest.json`)

`AssetManifestSchema` extends `AssetManifestBodySchema` with the `manifestChecksum` field.

| Field                   | Type / Schema                      | Required                    | Default   | Description                                                                 |
| ----------------------- | ---------------------------------- | --------------------------- | --------- | --------------------------------------------------------------------------- |
| `schemaVersion`         | `string` (min 1)                   | No                          | `"1.0.0"` | APE contract schema version.                                                |
| `assetId`               | `SafeIdentifierSchema`             | Yes                         | —         | Path-safe unique asset identifier.                                          |
| `applicationId`         | `SafeIdentifierSchema`             | Yes                         | —         | Owning application identifier.                                              |
| `name`                  | `string` (min 1)                   | Yes                         | —         | Human-readable asset display name.                                          |
| `description`           | `string` (min 1)                   | Yes                         | —         | Asset purpose and covered workflow.                                         |
| `version`               | `SemverStringSchema`               | Yes                         | —         | Immutable semantic version (e.g., `"1.0.0"`).                               |
| `status`                | `PerformanceAssetStatusSchema`     | Yes                         | —         | Lifecycle status (canonical uppercase or legacy lowercase).                 |
| `lifecycleState`        | `AssetLifecycleStateSchema`        | No                          | —         | Explicit canonical 7-state lifecycle value.                                 |
| `immutable`             | `boolean`                          | Yes                         | —         | `true` for `VALIDATED`/`ACTIVE` versions; blocks in-place overwrites.       |
| `tags`                  | `string[]` (min 1 each)            | No                          | `[]`      | Search and filter tags.                                                     |
| `origin`                | `AssetOriginSchema`                | No                          | —         | `'ape-generated'` or `'user-imported'`.                                     |
| `provenance`            | `AssetProvenanceSchema`            | Yes                         | —         | Authoring, source, and trust provenance (Section 3).                        |
| `compilerVersion`       | `string` (min 1)                   | Yes                         | —         | Compiler identifier/version (e.g., `"ape-p14-compiler-1.0.0"`).             |
| `journeyId`             | `string` (min 1)                   | No                          | —         | Optional top-level Journey IR identifier.                                   |
| `journeyIrVersion`      | `string` (min 1)                   | Yes                         | —         | Canonical Journey IR version (e.g., `"2.0.0"`).                             |
| `journeyIRVersion`      | `string` (min 1)                   | No                          | —         | Optional alias for Journey IR version compatibility.                        |
| `engines`               | `AssetEngineTypeSchema[]` (min 1)  | Yes                         | —         | Supported engines present in `scripts`.                                     |
| `supportedEngines`      | `AssetEngineTypeSchema[]` (min 1)  | No                          | —         | Optional explicit supported engines mirror.                                 |
| `engineVersions`        | `Record<string, string>`           | No                          | —         | Optional tested engine version map (e.g., `{ "jmeter": "5.6.3" }`).         |
| `authenticationProfile` | `AssetAuthenticationProfileSchema` | No                          | —         | Optional authentication profile reference (Section 6).                      |
| `replayValidation`      | `AssetReplayValidationSchema`      | No                          | —         | Optional detailed replay validation block (Section 5).                      |
| `requiresApproval`      | `boolean`                          | No                          | —         | When `true`, forces approval gate before execution.                         |
| `riskLevel`             | `AssetRiskLevelSchema`             | No                          | —         | Highest static inspection risk classification (`low`..`critical`).          |
| `importMetadata`        | `AssetImportMetadataSchema`        | No                          | —         | Import provenance & approval metadata for user-imported assets (Section 4). |
| `scripts`               | `AssetScriptEntrySchema[]` (min 1) | Yes                         | —         | Registered JMX/k6 script entries (Section 2.1).                             |
| `dependencies`          | `AssetDependencyEntrySchema[]`     | No                          | `[]`      | Associated snapshot files with SHA-256 digests (Section 2.2).               |
| `target`                | `AssetTargetConfigSchema`          | Yes                         | —         | Environment target definitions (Section 2.3).                               |
| `validation`            | `AssetValidationStateSchema`       | Yes                         | —         | Replay & static inspection summary (Section 2.4).                           |
| `deprecationReason`     | `string` (min 1)                   | No                          | —         | Operator-provided deprecation rationale.                                    |
| `deprecatedAt`          | `IsoTimestampSchema`               | No                          | —         | Timestamp when version was deprecated.                                      |
| `manifestChecksum`      | `Sha256HexSchema`                  | Yes (`AssetManifestSchema`) | —         | SHA-256 digest of canonicalized `AssetManifestBody` (Section 14).           |

### 2.1 `AssetScriptEntrySchema`

| Field          | Type               | Required | Description                                                                          |
| -------------- | ------------------ | -------- | ------------------------------------------------------------------------------------ |
| `engine`       | `'jmeter' \| 'k6'` | Yes      | Target load generator engine.                                                        |
| `relativePath` | `string` (min 1)   | Yes      | POSIX relative path under asset/version root (e.g., `"scripts/checkout.jmx"`).       |
| `sha256`       | `Sha256HexSchema`  | Yes      | SHA-256 hex digest of the script file contents.                                      |
| `inspected`    | `boolean`          | Yes      | Whether static security inspection passed (and import approval granted if imported). |
| `validated`    | `boolean`          | Yes      | Whether script passed both inspection and replay validation.                         |

### 2.2 `AssetDependencyEntrySchema`

| Field          | Type                                                                                              | Required | Description                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `kind`         | `'journey_ir' \| 'correlation_rules' \| 'profile' \| 'data_template' \| 'validation' \| 'readme'` | Yes      | Dependency category.                                                                                        |
| `relativePath` | `string` (min 1)                                                                                  | Yes      | POSIX relative path under asset/version root.                                                               |
| `sha256`       | `Sha256HexSchema`                                                                                 | Yes      | SHA-256 hex digest of the dependency file.                                                                  |
| `required`     | `boolean`                                                                                         | Yes      | Missing required dependencies fail `validateAssetIntegrity()`; missing optional dependencies emit warnings. |

### 2.3 `AssetTargetConfigSchema` & `AssetEnvironmentTargetSchema`

- **`AssetTargetConfigSchema`:**
  - `defaultEnvironment`: `string` (min 1, required) — key present in `environments`.
  - `baseUrlTemplate`: `string` (min 1, optional).
  - `environments`: `Record<string, AssetEnvironmentTargetSchema>` (required, non-empty).
- **`AssetEnvironmentTargetSchema`:**
  - `baseUrl`: valid URL string (required; never embed plaintext credentials).
  - `authVaultRef`: `string` (min 1, optional) — secret-free reference resolved at runtime via `LocalSecretProvider`.
  - `allowedDomains`: `string[]` (optional) — documented domains for the environment.

### 2.4 `AssetValidationStateSchema`

| Field                    | Type                                    | Required | Default | Description                                            |
| ------------------------ | --------------------------------------- | -------- | ------- | ------------------------------------------------------ |
| `status`                 | `'unvalidated' \| 'passed' \| 'failed'` | Yes      | —       | Aggregate validation status.                           |
| `replayVerified`         | `boolean`                               | Yes      | —       | `true` if a passing 1-user replay report was recorded. |
| `replayRunId`            | `string` (min 1)                        | No       | —       | Replay verification run identifier.                    |
| `replayVerifiedAt`       | `IsoTimestampSchema`                    | No       | —       | Timestamp of passing replay run.                       |
| `maxReplayAgeHours`      | `number` (> 0)                          | No       | `168`   | Replay freshness threshold in hours (7 days default).  |
| `scriptInspectionPassed` | `boolean`                               | Yes      | —       | Whether static inspection passed under trust rules.    |
| `inspectedAt`            | `IsoTimestampSchema`                    | No       | —       | Timestamp of static inspection.                        |
| `issues`                 | `string[]`                              | No       | `[]`    | Recorded inspection or approval issues.                |

---

## 3. `AssetProvenanceSchema`

| Field                  | Type                                            | Required | Description                                                         |
| ---------------------- | ----------------------------------------------- | -------- | ------------------------------------------------------------------- |
| `createdAt`            | `IsoTimestampSchema`                            | Yes      | Creation timestamp.                                                 |
| `createdBy`            | `string` (min 1)                                | Yes      | Operator or agent identity that registered the version.             |
| `source`               | `'record_and_play' \| 'imported' \| 'compiled'` | Yes      | Creation channel.                                                   |
| `origin`               | `'ape-generated' \| 'user-imported'`            | No       | Origin classification.                                              |
| `recordingId`          | `string` (min 1)                                | No       | Source P13 recording identifier.                                    |
| `journeyId`            | `string` (min 1)                                | No       | Source Canonical Journey IR identifier.                             |
| `correlationPlanId`    | `string` (min 1)                                | No       | Source `CorrelationPlan` identifier.                                |
| `testDataPlanId`       | `string` (min 1)                                | No       | Source `TestDataPlan` identifier.                                   |
| `importedFromFileName` | `string` (min 1)                                | No       | Original basename of imported script file.                          |
| `importApprovedBy`     | `string` (min 1)                                | No       | Operator who explicitly approved an imported asset.                 |
| `importApprovedAt`     | `IsoTimestampSchema`                            | No       | Timestamp of import approval.                                       |
| `trusted`              | `boolean`                                       | Yes      | `true` for APE-generated assets; `false` for user-imported scripts. |

---

## 4. `AssetImportMetadataSchema` & `DiscoveredScriptDependencySchema`

- **`DiscoveredScriptDependencySchema`:**
  - `path`: `string` (min 1, required) — raw referenced file path.
  - `kind`: `'csv' | 'include' | 'import' | 'open' | 'other'` (required).
  - `safe`: `boolean` (required) — `false` if path traverses outside workspace/asset root or uses `file://`/UNC/disallowed absolute paths.
  - `reason`: `string` (min 1, optional) — explanation when `safe: false`.
- **`AssetImportMetadataSchema`:**

| Field                    | Type                                 | Default    | Description                                                             |
| ------------------------ | ------------------------------------ | ---------- | ----------------------------------------------------------------------- |
| `importedFromFileName`   | `string?`                            | —          | Basename of original user-supplied script.                              |
| `importedAt`             | `IsoTimestampSchema?`                | —          | Timestamp of import ingestion.                                          |
| `importApproved`         | `boolean`                            | `false`    | Must be `true` (via `approve-import`) before imported script execution. |
| `importApprovedBy`       | `string?`                            | —          | Approving operator identity.                                            |
| `importApprovedAt`       | `IsoTimestampSchema?`                | —          | Approval timestamp.                                                     |
| `importApprovalReason`   | `string?`                            | —          | Operator-provided approval rationale.                                   |
| `riskLevel`              | `AssetRiskLevelSchema`               | `'medium'` | Risk level from static inspection.                                      |
| `detectedPlugins`        | `string[]`                           | `[]`       | Detected JMeter plugins or k6 `k6/x/*` extensions.                      |
| `discoveredTargetUrls`   | `string[]`                           | `[]`       | Target `http(s)://` URLs statically extracted from the script.          |
| `discoveredDependencies` | `DiscoveredScriptDependencySchema[]` | `[]`       | File dependencies discovered during inspection.                         |

---

## 5. `AssetReplayValidationSchema`

| Field                 | Type                                               | Required | Default | Description                                 |
| --------------------- | -------------------------------------------------- | -------- | ------- | ------------------------------------------- |
| `status`              | `'unvalidated' \| 'passed' \| 'failed' \| 'stale'` | Yes      | —       | Replay verification verdict.                |
| `replayRunId`         | `string` (min 1)                                   | No       | —       | Replay run identifier.                      |
| `validatedAt`         | `IsoTimestampSchema`                               | No       | —       | Timestamp of replay execution.              |
| `evidencePath`        | `string` (min 1)                                   | No       | —       | Relative path to replay evidence artifact.  |
| `freshnessSeconds`    | `int >= 0`                                         | No       | —       | Observed age of replay evidence in seconds. |
| `maxFreshnessSeconds` | `int > 0`                                          | No       | —       | Maximum allowed replay age in seconds.      |
| `passedChecks`        | `int >= 0`                                         | No       | —       | Number of passing replay assertions.        |
| `totalChecks`         | `int >= 0`                                         | No       | —       | Total replay assertions evaluated.          |
| `notes`               | `string[]`                                         | No       | `[]`    | Supplementary diagnostic notes.             |

---

## 6. `AssetAuthenticationProfileSchema`

Union of either a simple profile name string (`z.string().min(1)`) or a structured object:

| Field         | Type             | Required | Default | Description                                                   |
| ------------- | ---------------- | -------- | ------- | ------------------------------------------------------------- |
| `profileName` | `string` (min 1) | Yes      | —       | Credential profile identifier.                                |
| `method`      | `string` (min 1) | No       | —       | Auth mechanism (e.g., `bearer`, `cookie`, `oauth2`, `basic`). |
| `vaultRef`    | `string` (min 1) | No       | —       | Secret-free vault reference key (never raw credentials).      |
| `required`    | `boolean`        | No       | `false` | Whether credentials must resolve at execution time.           |

---

## 7. `AssetWorkloadProfileSchema` (`profiles/*.json`)

| Field               | Type                         | Required | Default   | Description                                                             |
| ------------------- | ---------------------------- | -------- | --------- | ----------------------------------------------------------------------- |
| `schemaVersion`     | `string` (min 1)             | No       | `"1.0.0"` | Schema version.                                                         |
| `name`              | `WorkloadProfileNameSchema`  | Yes      | —         | `'smoke' \| 'load' \| 'stress' \| 'spike' \| 'endurance' \| 'custom'`.  |
| `description`       | `string` (min 1)             | Yes      | —         | Workload profile intent.                                                |
| `vus`               | `int > 0`                    | Yes      | —         | Concurrent virtual users (`ape.vu` / `APE_VUS`).                        |
| `rampUpSeconds`     | `int >= 0`                   | No       | `1`       | Ramp-up period in seconds (`ape.rampUpSeconds` / `APE_RAMP_UP`).        |
| `durationSeconds`   | `int >= 0`                   | No       | `0`       | Scheduler duration in seconds (`ape.durationSeconds` / `APE_DURATION`). |
| `iterations`        | `int > 0`                    | No       | —         | Iterations per VU (`ape.loops` / `APE_ITERATIONS`).                     |
| `thinkTimeMs`       | `int >= 0`                   | No       | `100`     | Base think time in ms (`ape.thinkTimeMs` / `APE_THINK_TIME_MS`).        |
| `thinkTimeJitterMs` | `int >= 0`                   | No       | `25`      | Random jitter in ms (`ape.thinkTimeJitterMs`).                          |
| `stages`            | `AssetWorkloadStageSchema[]` | No       | —         | Array of `{ duration: string, target: int >= 0 }` (`APE_STAGES`).       |
| `targetRps`         | `number > 0`                 | No       | —         | Optional target requests-per-second rate.                               |
| `requiresApproval`  | `boolean`                    | Yes      | —         | `false` for `smoke`; `true` for `load`, `stress`, `spike`, `endurance`. |
| `runtimeProperties` | `Record<string, string>`     | No       | `{}`      | Additional non-secret JMeter `-J` overrides.                            |
| `envOverrides`      | `Record<string, string>`     | No       | `{}`      | Additional non-secret k6 `__ENV` overrides.                             |

---

## 8. `ScriptInspectionReportSchema` (`validation/script-inspection.json`)

- **`ScriptInspectionIssueSchema`:** `{ code: string, severity: 'error' | 'warning', message: string }`.
- **`ScriptInspectionReportSchema`:**

| Field                    | Type                                 | Default   | Description                                          |
| ------------------------ | ------------------------------------ | --------- | ---------------------------------------------------- |
| `schemaVersion`          | `string`                             | `"1.0.0"` | Schema version.                                      |
| `engine`                 | `'jmeter' \| 'k6'`                   | —         | Inspected script engine.                             |
| `passed`                 | `boolean`                            | —         | `true` iff zero `severity === 'error'` issues exist. |
| `inspectedAt`            | `IsoTimestampSchema`                 | —         | Inspection timestamp.                                |
| `sha256`                 | `Sha256HexSchema`                    | —         | SHA-256 digest of inspected script text.             |
| `issues`                 | `ScriptInspectionIssueSchema[]`      | —         | All error and warning findings.                      |
| `syntaxValid`            | `boolean`                            | `true`    | Result of static XML/JS syntax validation.           |
| `syntaxErrors`           | `string[]`                           | `[]`      | Detailed syntax error messages.                      |
| `discoveredDependencies` | `DiscoveredScriptDependencySchema[]` | `[]`      | Discovered CSV/include/import/open dependencies.     |
| `detectedPlugins`        | `string[]`                           | `[]`      | Detected external JMeter plugins or xk6 extensions.  |
| `discoveredTargetUrls`   | `string[]`                           | `[]`      | Extracted `http(s)://` target URLs.                  |
| `unsafePathReferences`   | `string[]`                           | `[]`      | Dependency paths failing containment checks.         |
| `riskLevel`              | `AssetRiskLevelSchema`               | `'low'`   | Highest classified risk level (`low`..`critical`).   |
| `riskReasons`            | `string[]`                           | `[]`      | Deduplicated explanations for assigned risk level.   |
| `requiresImportApproval` | `boolean`                            | `false`   | `true` for user-imported scripts.                    |

---

## 9. `AssetIntegrityReportSchema`

- **`AssetIntegrityCheckSchema`:** `{ name: string, passed: boolean, detail: string }`.
- **`AssetIntegrityReportSchema`:** `{ schemaVersion, assetId, version, valid, checkedAt, manifestChecksumValid, checks: AssetIntegrityCheck[], errors: string[], warnings: string[] }`.

---

## 10. `AssetRunRecordSchema` (`artifacts/runs/<asset-id>/<run-id>/execution.json`)

| Field                      | Type / Schema                      | Required | Description                                                                                                                                                                   |
| -------------------------- | ---------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`            | `string` (default `"1.0.0"`)       | No       | Schema version.                                                                                                                                                               |
| `runId`                    | `SafeIdentifierSchema`             | Yes      | Unique immutable run ID (`run-<assetId>-<ts>-<hex>`).                                                                                                                         |
| `assetId`                  | `SafeIdentifierSchema`             | Yes      | Executed asset identifier.                                                                                                                                                    |
| `applicationId`            | `SafeIdentifierSchema`             | Yes      | Owning application identifier.                                                                                                                                                |
| `assetVersion`             | `SemverStringSchema`               | Yes      | Executed immutable asset semver.                                                                                                                                              |
| `manifestChecksum`         | `Sha256HexSchema`                  | Yes      | Verified manifest SHA-256 at run time.                                                                                                                                        |
| `scriptChecksum`           | `Sha256HexSchema`                  | No       | Verified executed script SHA-256.                                                                                                                                             |
| `engine`                   | `'jmeter' \| 'k6'`                 | Yes      | Load engine used.                                                                                                                                                             |
| `engineVersion`            | `string` (min 1)                   | Yes      | Probed engine version string (e.g., `"Apache JMeter 5.6.3"`).                                                                                                                 |
| `profile`                  | `AssetWorkloadProfileSchema`       | Yes      | Exact resolved workload profile.                                                                                                                                              |
| `environment`              | `string` (min 1)                   | Yes      | Target environment name.                                                                                                                                                      |
| `targetUrl`                | `string` (min 1)                   | Yes      | Redacted target URL.                                                                                                                                                          |
| `sanitizedExecutionConfig` | `Record<string, unknown>`          | Yes      | Secret-redacted execution configuration snapshot.                                                                                                                             |
| `approvalReference`        | `AssetRunApprovalReferenceSchema`  | Yes      | `{ approved, approvedBy?, approvedAt?, reason?, auditEntryId? }`.                                                                                                             |
| `approvalRequestId`        | `SafeIdentifierSchema`             | No       | Linked approval request ID for paused/resumed runs.                                                                                                                           |
| `status`                   | `AssetRunStatusSchema`             | Yes      | Current or terminal run status.                                                                                                                                               |
| `startedAt`                | `IsoTimestampSchema`               | Yes      | Execution start timestamp.                                                                                                                                                    |
| `completedAt`              | `IsoTimestampSchema`               | No       | Completion/terminal timestamp.                                                                                                                                                |
| `cancelledAt`              | `IsoTimestampSchema`               | No       | Cancellation timestamp.                                                                                                                                                       |
| `cancelledBy`              | `string` (min 1)                   | No       | Cancelling operator identity.                                                                                                                                                 |
| `cancellationReason`       | `string` (min 1)                   | No       | Cancellation reason.                                                                                                                                                          |
| `resumedAt`                | `IsoTimestampSchema`               | No       | Resume timestamp (from `awaiting_approval`).                                                                                                                                  |
| `resumedBy`                | `string` (min 1)                   | No       | Operator who resumed the run.                                                                                                                                                 |
| `durationMs`               | `int >= 0`                         | Yes      | Wall-clock run duration in milliseconds.                                                                                                                                      |
| `artifacts`                | `AssetRunArtifactsSchema`          | Yes      | `{ resultsPath, engineLogPath, reportJsonPath, reportMarkdownPath, executionJsonPath, checksumsJsonPath? }`.                                                                  |
| `artifactChecksumsPath`    | `string` (min 1)                   | No       | Path to `checksums.json`.                                                                                                                                                     |
| `artifactChecksums`        | `Record<string, Sha256HexSchema>`  | Yes      | Map of relative artifact filenames to SHA-256 digests.                                                                                                                        |
| `metricsSummary`           | `AssetRunMetricsSummarySchema`     | No       | `{ samples, failedSamples, errorRate, minMs, avgMs, p50Ms, p90Ms, p95Ms, p99Ms, maxMs, rps, durationSeconds }`.                                                               |
| `baselineRunId`            | `SafeIdentifierSchema`             | No       | Baseline run ID used for comparison.                                                                                                                                          |
| `baselineComparison`       | `AssetRunBaselineComparisonSchema` | No       | `{ status: 'no_baseline' \| 'improved' \| 'stable' \| 'regressed', baselineRunId?, deltas?: { p95DeltaPct, p99DeltaPct, errorRateDeltaPct, rpsDeltaPct }, regressionFlags }`. |
| `executionIndependence`    | `AssetExecutionIndependenceSchema` | Yes      | All five fields strictly typed as `z.literal(false)`: `browserSessionUsed`, `recordingActive`, `egoLiteInvoked`, `journeyReconstructed`, `aiProviderRequired`.                |
| `errorMessage`             | `string` (min 1)                   | No       | Secret-redacted failure message when `status === 'failed'`.                                                                                                                   |

---

## 11. `AssetRunCheckpointSchema` (`artifacts/runs/<asset-id>/<run-id>/checkpoint.json`)

Persisted exclusively for approval-gated runs paused in `awaiting_approval`. Contains **only sanitized configuration and references — never raw secrets**:

| Field                                            | Type                                                           | Required | Default   | Description                                                   |
| ------------------------------------------------ | -------------------------------------------------------------- | -------- | --------- | ------------------------------------------------------------- |
| `schemaVersion`                                  | `string`                                                       | No       | `"1.0.0"` | Schema version.                                               |
| `checkpointId`                                   | `SafeIdentifierSchema`                                         | Yes      | —         | Unique checkpoint ID (`chk-<hex>`).                           |
| `runId`                                          | `SafeIdentifierSchema`                                         | Yes      | —         | Associated paused run ID.                                     |
| `approvalRequestId`                              | `SafeIdentifierSchema`                                         | No       | —         | Associated approval request ID (`apr-<hex>`).                 |
| `assetId`                                        | `SafeIdentifierSchema`                                         | Yes      | —         | Target asset ID.                                              |
| `applicationId`                                  | `SafeIdentifierSchema`                                         | Yes      | —         | Owning application ID.                                        |
| `assetVersion`                                   | `SemverStringSchema`                                           | Yes      | —         | Target immutable asset version.                               |
| `manifestChecksum`                               | `Sha256HexSchema`                                              | Yes      | —         | Verified manifest checksum at pause time.                     |
| `engine`                                         | `'jmeter' \| 'k6'`                                             | Yes      | —         | Target execution engine.                                      |
| `profile`                                        | `AssetWorkloadProfileSchema`                                   | Yes      | —         | Resolved workload profile.                                    |
| `environment`                                    | `string` (min 1)                                               | Yes      | —         | Target environment name.                                      |
| `targetUrl`                                      | `string` (min 1)                                               | Yes      | —         | Sanitized target URL.                                         |
| `sanitizedRuntimeProperties`                     | `Record<string, string>`                                       | No       | `{}`      | Redacted JMeter properties (`[REDACTED]` for sensitive keys). |
| `sanitizedEnvOverrides`                          | `Record<string, string>`                                       | No       | `{}`      | Redacted k6 env overrides (`[REDACTED]` for sensitive keys).  |
| `status`                                         | `'awaiting_approval' \| 'resumed' \| 'cancelled' \| 'expired'` | Yes      | —         | Checkpoint lifecycle state.                                   |
| `createdAt`, `updatedAt`                         | `IsoTimestampSchema`                                           | Yes      | —         | Audit timestamps.                                             |
| `expiresAt`, `resumedAt`, `cancelledAt`          | `IsoTimestampSchema`                                           | No       | —         | Optional lifecycle timestamps.                                |
| `resumedBy`, `cancelledBy`, `cancellationReason` | `string` (min 1)                                               | No       | —         | Optional operator attribution.                                |

---

## 12. `AssetVersionComparisonSchema`

- **`AssetVersionDiffEntrySchema`:** `{ field: string, changeType: 'added' | 'removed' | 'modified', fromValue?: unknown, toValue?: unknown, detail?: string }`.
- **`AssetVersionComparisonSchema`:** `{ schemaVersion, assetId, fromVersion, toVersion, comparedAt, manifestChecksumChanged, statusChanged, fromStatus, toStatus, enginesAdded, enginesRemoved, scriptsChanged, profilesChanged, dependenciesChanged, differences: AssetVersionDiffEntry[], summary }`.

---

## 13. `AssetRegistryIndexSchema` (`.ape/registry/assets-index.json`)

- **`AssetRegistryEntrySchema`:** `{ assetId, applicationId, activeVersion, latestVersion, versions: SemverString[] (min 1), status, engines: AssetEngineType[] (min 1), tags: string[], assetRootRelativePath, manifestChecksum, updatedAt }`.
- **`AssetRegistryIndexSchema`:** `{ schemaVersion, updatedAt, entries: Record<string, AssetRegistryEntry> }`.

---

## 14. Canonical SHA-256 Manifest Checksum Algorithm & Integrity vs. Trust

### 14.1 `computeManifestChecksum(body: AssetManifestBody)`

Defined in `packages/integrations/src/performance-asset-registry.ts`:

1. Validate `body` (everything in `manifest.json` **except** `manifestChecksum`) using `AssetManifestBodySchema.parse(body)` so Zod defaults are materialized deterministically.
2. Recursively canonicalize the parsed object via `canonicalizeValue(value)`:
   - **Arrays:** Preserve element order; recursively canonicalize each item.
   - **Plain objects:** Sort `Object.keys(record)` lexicographically (`Array.prototype.sort()`), omit any key whose value is `undefined`, and recursively canonicalize each value.
   - **Primitives / `null`:** Return unchanged.
3. Serialize with compact `JSON.stringify(canonicalized)` (no whitespace).
4. Compute lowercase hexadecimal SHA-256: `createHash('sha256').update(json).digest('hex')`.

### 14.2 Tamper Detection & Integrity != Trust

- During `validateAssetIntegrity()` and before every execution (Step 5 of `PerformanceAssetExecutor`), APE strips `manifestChecksum`, recomputes `computeManifestChecksum(body)`, and compares it against the stored digest. It simultaneously recomputes SHA-256 for every script and dependency file on disk. Any mismatch fails closed with `PolicyViolationError('asset_integrity_failed')`.
- **Integrity != Trust:** A valid `manifestChecksum` and valid script SHA-256 prove only that bytes have **not been modified** since registration or import. They **never** establish trust for user-imported scripts. Imported scripts remain quarantined in `IMPORTED` status with `provenance.trusted: false` and `importMetadata.importApproved: false` until static security inspection passes and an operator records explicit approval via `approve-import`.

---

## 15. Valid Manifest JSON Examples (Zero Secrets)

### 15.1 APE-Generated Active Manifest (`ape-generated`)

```json
{
  "schemaVersion": "1.0.0",
  "assetId": "customer-checkout",
  "applicationId": "shop-web",
  "name": "Customer Checkout Journey",
  "description": "Reusable performance test asset saved from Record & Play journey \"jrny-checkout-01\"",
  "version": "1.0.0",
  "status": "ACTIVE",
  "lifecycleState": "ACTIVE",
  "immutable": true,
  "tags": ["record-and-play", "shop-web", "checkout"],
  "origin": "ape-generated",
  "provenance": {
    "createdAt": "2026-12-18T10:15:00.000Z",
    "createdBy": "ape-operator",
    "source": "record_and_play",
    "origin": "ape-generated",
    "recordingId": "rec-shop-checkout-01",
    "journeyId": "jrny-checkout-01",
    "correlationPlanId": "corr-checkout-01",
    "testDataPlanId": "tdata-checkout-01",
    "trusted": true
  },
  "compilerVersion": "ape-p14-compiler-1.0.0",
  "journeyId": "jrny-checkout-01",
  "journeyIrVersion": "2.0.0",
  "engines": ["jmeter", "k6"],
  "supportedEngines": ["jmeter", "k6"],
  "authenticationProfile": {
    "profileName": "qa-shopper-profile",
    "method": "bearer",
    "vaultRef": "shop-web.qa.shopper",
    "required": true
  },
  "requiresApproval": false,
  "riskLevel": "low",
  "scripts": [
    {
      "engine": "jmeter",
      "relativePath": "scripts/customer-checkout.jmx",
      "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
      "inspected": true,
      "validated": true
    },
    {
      "engine": "k6",
      "relativePath": "scripts/customer-checkout.k6.js",
      "sha256": "2222222222222222222222222222222222222222222222222222222222222222",
      "inspected": true,
      "validated": true
    }
  ],
  "dependencies": [
    {
      "kind": "journey_ir",
      "relativePath": "journey/journey-ir.json",
      "sha256": "3333333333333333333333333333333333333333333333333333333333333333",
      "required": true
    },
    {
      "kind": "correlation_rules",
      "relativePath": "journey/correlation-rules.json",
      "sha256": "4444444444444444444444444444444444444444444444444444444444444444",
      "required": true
    },
    {
      "kind": "profile",
      "relativePath": "profiles/smoke.json",
      "sha256": "5555555555555555555555555555555555555555555555555555555555555555",
      "required": true
    },
    {
      "kind": "profile",
      "relativePath": "profiles/load.json",
      "sha256": "6666666666666666666666666666666666666666666666666666666666666666",
      "required": true
    },
    {
      "kind": "validation",
      "relativePath": "validation/script-inspection.json",
      "sha256": "7777777777777777777777777777777777777777777777777777777777777777",
      "required": true
    },
    {
      "kind": "validation",
      "relativePath": "validation/replay-evidence.json",
      "sha256": "8888888888888888888888888888888888888888888888888888888888888888",
      "required": true
    },
    {
      "kind": "readme",
      "relativePath": "README.md",
      "sha256": "9999999999999999999999999999999999999999999999999999999999999999",
      "required": false
    }
  ],
  "target": {
    "defaultEnvironment": "qa",
    "environments": {
      "qa": {
        "baseUrl": "https://qa.shop.example.internal",
        "authVaultRef": "shop-web.qa.shopper",
        "allowedDomains": ["qa.shop.example.internal"]
      }
    }
  },
  "validation": {
    "status": "passed",
    "replayVerified": true,
    "replayRunId": "replay-checkout-01",
    "replayVerifiedAt": "2026-12-18T10:14:30.000Z",
    "maxReplayAgeHours": 168,
    "scriptInspectionPassed": true,
    "inspectedAt": "2026-12-18T10:15:00.000Z",
    "issues": []
  },
  "manifestChecksum": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

### 15.2 User-Imported Approved Manifest (`user-imported`)

```json
{
  "schemaVersion": "1.0.0",
  "assetId": "legacy-payments-jmx",
  "applicationId": "payments-api",
  "name": "Legacy Payments JMX Plan",
  "description": "Imported jmeter performance test script from \"payments-plan.jmx\" (approved after static inspection)",
  "version": "1.0.0",
  "status": "VALIDATED",
  "lifecycleState": "VALIDATED",
  "immutable": true,
  "tags": ["user-imported", "jmeter", "payments"],
  "origin": "user-imported",
  "provenance": {
    "createdAt": "2026-12-18T11:00:00.000Z",
    "createdBy": "perf-lead",
    "source": "imported",
    "origin": "user-imported",
    "importedFromFileName": "payments-plan.jmx",
    "importApprovedBy": "security-reviewer",
    "importApprovedAt": "2026-12-18T11:05:00.000Z",
    "trusted": false
  },
  "compilerVersion": "ape-p14-compiler-1.0.0",
  "journeyIrVersion": "2.0.0",
  "engines": ["jmeter"],
  "supportedEngines": ["jmeter"],
  "requiresApproval": false,
  "riskLevel": "medium",
  "importMetadata": {
    "importedFromFileName": "payments-plan.jmx",
    "importedAt": "2026-12-18T11:00:00.000Z",
    "importApproved": true,
    "importApprovedBy": "security-reviewer",
    "importApprovedAt": "2026-12-18T11:05:00.000Z",
    "importApprovalReason": "Verified XML syntax, zero embedded secrets, and allowlisted QA endpoint.",
    "riskLevel": "medium",
    "detectedPlugins": [],
    "discoveredTargetUrls": ["https://qa.payments.example.internal/v1/health"],
    "discoveredDependencies": []
  },
  "scripts": [
    {
      "engine": "jmeter",
      "relativePath": "scripts/payments-plan.jmx",
      "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "inspected": true,
      "validated": false
    }
  ],
  "dependencies": [
    {
      "kind": "profile",
      "relativePath": "profiles/smoke.json",
      "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "required": true
    },
    {
      "kind": "profile",
      "relativePath": "profiles/load.json",
      "sha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      "required": true
    },
    {
      "kind": "validation",
      "relativePath": "validation/script-inspection.json",
      "sha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      "required": true
    },
    {
      "kind": "readme",
      "relativePath": "README.md",
      "sha256": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "required": false
    }
  ],
  "target": {
    "defaultEnvironment": "qa",
    "environments": {
      "qa": {
        "baseUrl": "https://qa.payments.example.internal",
        "authVaultRef": "payments-api.qa.service",
        "allowedDomains": ["qa.payments.example.internal"]
      }
    }
  },
  "validation": {
    "status": "unvalidated",
    "replayVerified": false,
    "maxReplayAgeHours": 168,
    "scriptInspectionPassed": true,
    "inspectedAt": "2026-12-18T11:05:00.000Z",
    "issues": []
  },
  "manifestChecksum": "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
}
```
