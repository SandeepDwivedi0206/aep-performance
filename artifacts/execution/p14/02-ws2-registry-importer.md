# P14 Wave 2 (WS-2) — Performance Test Asset Registry & Script Import/Validation Engine

## Scope & Files Modified
- **Created** `packages/integrations/src/performance-asset-importer.ts`
- **Updated** `packages/integrations/src/performance-asset-registry.ts`
- **Updated** `packages/integrations/src/index.ts` (added `export * from './performance-asset-importer.js'`)

## Key Capabilities Implemented

### 1. Deep Static Script Inspection & Import Engine (`performance-asset-importer.ts`)
- **File Type Detection & Safe Path Resolution**:
  - `detectPerformanceScriptEngine()` identifies `.jmx` (JMeter) and `.k6.js` / `.js` / `.mjs` (k6), rejecting unsupported extensions.
  - Rejects empty paths, NUL bytes, path traversal outside optional `allowedBaseDir` via `ensureSafeSubpath`, binary files (NUL bytes), non-regular files, and oversized scripts (default 10 MiB ceiling).
- **Zero-Execution Deep Syntax Validation**:
  - `validateJmxXmlSyntax()`: Tag-stack XML well-formedness checker handling BOMs, XML declarations (`<?xml ...?>`), comments (`<!-- ... -->`), CDATA (`<![CDATA[...]]>`), DOCTYPE, self-closing tags, quoted attributes, mismatched/unclosed tags, unescaped `<`, and required JMeter structure (`<jmeterTestPlan>`, `<TestPlan>`, `<hashTree>`).
  - `validateK6ScriptSyntax()`: Transforms ESM `import`/`export` syntax into classic JS declarations and parses via `new vm.Script(...)` (parse/compile-only — never executed), verifying `export default` presence and recognizing `k6` / `k6/http` imports.
- **Embedded Secret Detection**:
  - Combines `detectRawSecretsInText` (`@ape/shared`), `detectUnredactedSecrets` (`@ape/policy`), and engine-specific checks for hardcoded JMX password properties (`HTTPSampler.password`, `Authorization.password`, `AuthManager.password`), JMX `HeaderManager` `Authorization` values, and k6 hardcoded `Authorization` literals (ignoring safe `${...}`, `__ENV.*`, `process.env.*`, and `[REDACTED]` placeholders).
- **Dependency Discovery & Path Containment**:
  - Extracts JMX `<CSVDataSet>` `filename`, `<IncludeController>` `includepath`, `<FileToSend>` / `HTTPFileArg` `File.path`, and k6 `open(...)` + relative `import` statements.
  - Classifies each dependency (`csv`, `include`, `import`, `open`, `other`) and flags absolute paths (`/etc/...`, `C:\...`, `\\server\...`, `file://`), `..` upward traversal, or NUL/control characters in `unsafePathReferences`.
- **External Plugin & Dangerous Construct Detection**:
  - JMX: Detects third-party plugins (`kg.apc.jmeter.*`, `com.blazemeter.*`, `bzm-*`, `jp@gc`, `com.ubikingenierie.*`), flags `JSR223*` scripting as high-risk warning, and blocks `SystemSampler`/`OSProcessSampler`, `Runtime.getRuntime().exec`/`ProcessBuilder`, `BeanShell*`, and XML `<!ENTITY>` (XXE).
  - k6: Detects `k6/x/*` extensions, blocks `k6/x/exec`, `child_process`, `eval(`, `Function(`, remote `http(s)://` module imports, and sensitive `open(...)` paths.
- **Target URL Extraction & Optional PolicyEngine Inspection**:
  - Extracts concrete target URLs from JMX `HTTPSamplerProxy` / `ConfigTestElement` and literal `http(s)://` strings (ignoring XML namespaces and `${...}` placeholders) and k6 scripts.
  - Always blocks cloud metadata / link-local hosts and embedded URL credentials; when a `PolicyEngine` is provided, evaluates every discovered URL with `validateTargetUrlSafety` against `allowedDomains` and `allowedPorts`.
- **Risk Classification & Import Workflow (`PerformanceAssetImporter`)**:
  - Classifies scripts as `low`, `medium`, `high`, or `critical`, always setting `requiresImportApproval: true` for imported scripts.
  - `inspectScriptFile()`: Static file read + SHA-256 + deep `inspectPerformanceScript`.
  - `importScriptFile()`: Fail-closed on embedded secrets (never persisted), syntax errors, path traversal, SSRF, or blocked constructs (with optional `registerBlockedOnFailure` for non-secret critical findings); registers valid imports in `IMPORTED` status with `origin: 'user-imported'`, `importApproved: false`, `requiresApproval: true`, and never executes imported scripts.
  - `approveImport()`: Delegates to `PerformanceAssetRegistry.approveAssetImport()`.

### 2. Upgraded Performance Asset Registry (`performance-asset-registry.ts`)
- **Single Source of Truth**: Delegates script inspection to `inspectPerformanceScript` from `performance-asset-importer.ts` (re-exported for direct-import compatibility).
- **Full 7-State Lifecycle + Backward Compatibility**:
  - Supports `DRAFT`, `IMPORTED`, `VALIDATING`, `VALIDATED`, `ACTIVE`, `DEPRECATED`, `BLOCKED` while remaining backward compatible with legacy lowercase statuses (`draft`, `validated`, `released`, `deprecated`).
  - Populates `lifecycleState`, `origin`, `supportedEngines`, `requiresApproval`, `riskLevel`, and `importMetadata` in manifests.
- **Strict Immutability & Atomic Concurrency**:
  - Prevents overwriting immutable/validated/active version snapshots and verifies script SHA-256 checksums before any metadata/status transition.
  - Wraps `materializeVersionToTopLevel()` and index updates in `withFileLock` with `atomicWriteFile` / `atomicWriteJson`.
- **Lifecycle & Version Management Methods**:
  - `transitionAssetStatus(assetId, version, nextState, options?)`
  - `activateAssetVersion(assetId, version)`
  - `rollbackAssetVersion(assetId, targetVersion)`
  - `compareAssetVersions(assetId, fromVersion, toVersion)`
  - `approveAssetImport(assetId, version, options)`
  - Compatibility helpers: `getAssetManifest`, `listAssetVersions`, `rebuildIndexFromManifests`, `getActiveVersion` alongside existing `registerAsset`, `saveAssetFromRecordPlay`, `getAsset`, `listAssets`, `searchAssets`, `listVersions`, `selectActiveVersion`, `deprecateAsset`, `validateAssetIntegrity`, `rebuildRegistryFromManifests`.

## Verification Results
- `pnpm --filter @ape/integrations run build`: **PASS** (exit code 0)
- `pnpm run typecheck`: **PASS** across all 9 workspace packages + `tsconfig.tests.json` (exit code 0)
- `pnpm vitest run tests/unit/p14-asset-registry-and-security.test.ts`: **PASS** (1 test file, 5/5 tests passed)
