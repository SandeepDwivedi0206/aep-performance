# 12.2 Configuration Reference

> **Scope:** Complete schema reference for `.ape/config.json`, `config/policies/default-policy.json`, `config/applications/<appId>.json`, `.cursor/mcp.json`, environment variables, and workspace directory layout.

---

## 1. Workspace Configuration (`.ape/config.json`)

Validated by `ApeWorkspaceConfigSchema` in [`packages/shared/src/contracts.ts`](../../packages/shared/src/contracts.ts):

| Field | Type | Default | Description |
|---|---|---|---|
| `schemaVersion` | `string` | `"1.0.0"` | Persisted schema version (`CURRENT_SCHEMA_VERSION`). |
| `projectName` | `string` (non-empty) | *(required)* | Workspace display name set by `ape init --name`. |
| `createdAt` | ISO-8601 datetime | *(required)* | Workspace creation timestamp. |
| `updatedAt` | ISO-8601 datetime | *(required)* | Last update timestamp. |
| `defaultPolicyPath` | `string` | `"config/policies/default-policy.json"` | Relative path to the active security policy JSON file. |
| `applicationsDir` | `string` | `"config/applications"` | Directory containing registered application configs. |
| `artifactsDir` | `string` | `"artifacts"` | Root directory for immutable run artifacts and reports. |
| `logLevel` | `"debug" \| "info" \| "warn" \| "error" \| "silent"` | `"info"` | `StructuredLogger` verbosity level. |

---

## 2. Security Policy Configuration (`config/policies/default-policy.json`)

Validated by `SecurityPolicyConfigSchema` in [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts):

### Top-Level Fields

| Field | Type | Default | Description |
|---|---|---|---|
| `schemaVersion` | `string` | `"1.0.0"` | Schema version. |
| `id` | `SafeIdentifier` | `"default-local-policy"` | Policy identifier. |
| `name` | `string` | `"Default Local-First Safe Exploration Policy"` | Human-readable policy name. |
| `allowedDomains` | `string[]` | `["localhost", "127.0.0.1"]` | Authoritative domain allowlist. `*.suffix` excludes bare `suffix`. |
| `allowedPorts` | `number[]` (`1..65535`) | *(optional)* | Optional TCP port allowlist. |
| `maxResponseBytes` | `number` (int > 0) | `2097152` (2 MiB) | Maximum captured HTTP response payload size. |
| `readOnlyByDefault` | `boolean` | `true` | Blocks mutating actions unless explicitly approved. |
| `approvalRequiredActions` | `TaskActionType[]` | `["mutate_data", "execute_load_test", "modify_script_baseline", "external_network_write"]` | Actions that pause in `needs_approval` until `--approved-by` is recorded. |
| `maxTaskAttempts` | `number` (int > 0) | `3` | Maximum execution attempts per task across retries/recoveries. |
| `defaultTaskTimeoutMs` | `number` (int > 0) | `30000` | Fallback task timeout when no workload/explicit/agent timeout applies. |
| `maxTaskTimeoutMs` | `number` (int > 0) | `120000` | Policy ceiling for standard tasks (hard max `600000 ms`). |
| `maxLoadExecutionTimeoutMs` | `number` (int > 0) | *(optional)* | Explicit ceiling for load tasks (hard max `4200000 ms` / 70m). |
| `maxOrchestrationDurationMs` | `number` (int > 0) | `300000` | Maximum wall-clock duration for an orchestration (hard max `7200000 ms` / 2h). |
| `maxReplanIterations` | `number` (int >= 0) | `5` | Maximum dynamic replanning loops per orchestration. |

### `delegationLimits` (`DelegationLimitsSchema`)

| Field | Default | Description |
|---|---|---|
| `maxDelegationDepth` | `3` | Maximum nested agent delegation depth. |
| `maxTasksPerPlan` | `25` | Maximum tasks in a single orchestration plan. |
| `maxConcurrentTasks` | `4` | Maximum concurrent executing tasks. |
| `maxReplanIterations` | `5` | Maximum replan iterations. |
| `maxOrchestrationDurationMs` | `300000` | Maximum orchestration duration (ms). |

### `authPolicy` (`AuthPolicySchema`)

| Field | Default | Description |
|---|---|---|
| `allowedAuthOrigins` | `[]` | Explicitly permitted authentication origins. |
| `failClosedOnAuthFailure` | `true` | Halts execution on auth failure (`AUTH_FAIL_CLOSED`). |
| `requireApprovalForInteractiveAuth` | `true` | Gates interactive authentication flows. |
| `requireApprovalForCredentialExchange` | `true` | Gates credential exchange flows. |
| `allowCrossOriginTokenPropagation` | `false` | Blocks forwarding tokens/cookies across origins. |

### `loadSafetyPolicy` (`LoadSafetyPolicySchema`)

| Field | Default | Description |
|---|---|---|
| `maxConcurrentUsers` | `100` | Maximum permitted VUs. |
| `maxRequestRateRps` | `200` | Maximum permitted request rate (req/s). |
| `maxTestDurationSeconds` | `3600` | Maximum workload duration in seconds. |
| `blockProductionTargetsByDefault` | `true` | Blocks load tests targeting `environment: "production"`. |
| `requireApprovalForStressTest` | `true` | Requires approval for stress/spike/endurance escalation. |
| `requireApprovalForMutatingApiVerification` | `true` | Requires approval for non-read-only API verification. |
| `allowProductionApiVerification` | `false` | Blocks API verification against production targets. |

---

## 3. Application Configuration (`config/applications/<appId>.json`)

Validated by `ApplicationConfigSchema` in [`packages/shared/src/contracts.ts`](../../packages/shared/src/contracts.ts):

| Field | Type | Default / Required | Description |
|---|---|---|---|
| `schemaVersion` | `string` | `"1.0.0"` | Schema version. |
| `id` | `SafeIdentifier` | *(required)* | Unique application ID. |
| `name` | `string` | *(required)* | Display name. |
| `description` | `string` | `""` | Description. |
| `baseUrl` | `string` (URL) | *(required)* | Primary target base URL. |
| `environment` | `"local" \| "development" \| "staging" \| "testing" \| "production"` | *(required)* | Environment tier (used for production safety checks). |
| `allowedDomains` | `string[]` | `[]` | Application-scoped domain metadata (never expands active policy). |
| `readOnlyExploration` | `boolean` | `true` | Restricts exploration to read-only operations. |
| `tags` | `SafeIdentifier[]` | `[]` | Optional categorization tags. |
| `openApiPath` / `openApiSpecPath` | `string` | *(optional)* | Path to local OpenAPI/Swagger specification. |
| `harPaths` | `string[]` | *(optional)* | Paths to local HAR capture files. |
| `sourceRoot` | `string` | *(optional)* | Path to application source directory for static route analysis. |
| `credentialProfileName` | `SafeIdentifier` | *(optional)* | Linked credential profile name. |
| `authProfile` | `ApplicationAuthProfileConfig` | *(optional)* | Auth method (`none`, `form_login`, `json_login`, `cookie_session`, `bearer_token`, `oauth2`, `pre_authenticated_session`), URLs, and `*SecretRef` keys (never raw secrets). |
| `explorationBoundaries` | `ExplorationBoundary` | *(optional)* | `maxPages: 25`, `maxDepth: 3`, `maxRequests: 200`, `includePathPrefixes: []`, `excludePathPrefixes: []`, `readOnly: true`, `requestRateLimitRps: 5`, `timeoutMs: 30000`. |
| `requestRateLimitRps` | `number` | *(optional)* | Optional rate cap override. |
| `environments` | `Record<string, EnvTarget>` | *(optional)* | Multi-environment overrides (`baseUrl`, `allowedDomains`, `secretRefNames`, etc.). |
| `secretRefs` | `Array<{ name, source: "env" \| "local_vault_ref", key, required, description }>` | *(optional)* | Declarative secret references. |

---

## 4. Environment Variables

| Variable | Platform / Scope | Purpose |
|---|---|---|
| `APE_VAULT_KEY` | Linux / macOS (optional on Windows) | Passphrase used by `LocalSecretProvider` (`scryptSync` + AES-256-GCM) to encrypt/decrypt `.ape/.secrets.local.json`. Required on non-Windows hosts; if unset on Linux/macOS, vault writes fail closed. |
| `PATH` | All platforms | Must include directories for `jmeter` (and `java`) and/or `k6` for live local execution. *(Note: `K6_BIN` and `APE_K6_PATH` are NOT implemented in code.)* |
| `JAVA_HOME` | All platforms | Required by Apache JMeter to locate the JVM runtime. |
| `ComSpec` | Windows | Used by APE when spawning `jmeter.bat` cleanly on Windows. |
| `APE_VUS`, `APE_DURATION`, `APE_SECRET_*` | Child process env (internal) | Injected ephemerally into `k6` child process environments during runtime profile/secret execution. |

---

## 5. Workspace Directory Layout

| Path | Purpose | Commit to Git? |
|---|---|---|
| `.ape/config.json` | Workspace configuration | Optional (team preference) |
| `.ape/memory/`, `.ape/indexes/` | Durable agent memory and indexes | Optional |
| `.ape/state/` | Task graphs, checkpoints, and `audit-log.ndjson` | Typically ignored or archived |
| `.ape/.secrets.local.json`, `.ape/.secrets.key.dpapi` | Encrypted credential vault & Windows DPAPI key | **NEVER commit** (must be in `.gitignore`) |
| `config/policies/` | Security policy JSON files | Yes |
| `config/applications/` | Application definitions (secret-free) | Yes |
| `performance-tests/<appId>/<assetId>/` | Reusable versioned performance test assets | Yes |
| `artifacts/<appId>/reports/` | HTML, Markdown, and JSON performance reports | Typically ignored or archived |
| `artifacts/runs/<assetId>/<runId>/` | Immutable execution run artifacts for saved assets | Typically ignored or archived |

---

## Related Documentation

- [4.4 Configuration](../04-getting-started/CONFIGURATION.md)
- [10.2 Target Authorization](../10-security-and-reliability/TARGET_AUTHORIZATION.md)
- [10.3 Credential Management](../10-security-and-reliability/CREDENTIAL_MANAGEMENT.md)
- [12.1 CLI Command Reference](CLI_COMMAND_REFERENCE.md)
