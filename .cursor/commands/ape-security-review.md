# `/ape-security-review` — PolicyEngine, Redaction & Secret Hygiene Review

> **Runtime Note:** Cursor is an optional developer interface. APE's security invariants are enforced inside `@ape/policy` and `@ape/runtime` independently of Cursor.

## Objective

Audit code changes and runtime configurations against APE's mandatory security controls.

## Review Checklist

1. **PolicyEngine Enforcement (`@ape/policy`)**: Every outbound target request and task dispatch passes through `PolicyEngine` (`allowedDomains`, `readOnlyDefault`, `approvalRequiredActions`, `maxTaskAttempts`, `executionTimeouts`, `delegationLimits`).
2. **Fail-Closed Approvals**: `ApprovalInteractionHandler` denies non-interactive approvals unless `--approve --approved-by <operator>` is explicitly provided; high/critical actions are never auto-approved.
3. **Secret Hygiene & Redaction**:
   - Credential profiles store only `SecretReference` metadata; raw values live solely in `LocalSecretProvider` (`.ape/.secrets.local.json`) or environment variables.
   - All runtime events (`RuntimeEventStream`), rendered outputs (`OutputRenderer`), logs, and memory writes pass through `redactSensitiveText` / `redactUnknownValue` and `assertNoRawSecretsInSerializedData`.
4. **Filesystem Containment**: All external IDs validate against `SafeIdentifierSchema` and resolve through `ensureSafeSubpath`.
5. **CLI Verification**: Run `/credentials check <profile>` and security unit tests (`pnpm run test`).
