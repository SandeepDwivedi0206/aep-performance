# `/ape-asset-import` — Inspect & Import an Existing JMeter or k6 Script

> **Runtime Note:** Delegates exclusively to the canonical `@ape/runtime` `/ape-asset-import` (`/ape-asset import`) command and has full parity with MCP tools `ape_import_asset` and `ape_approve_asset_import`.

## Objective

Safely inspect and ingest an existing user-created Apache JMeter (`.jmx`) or k6 (`.k6.js` / `.js`) performance test script into the local reusable asset registry (`performance-tests/<application-id>/<asset-id>/`) under fail-closed security controls.

## Canonical CLI / Runtime Commands

```bash
# Step 1: Inspect and import (NEVER auto-executes)
ape asset import <file-path> --application <app-id> --engine <jmeter|k6> [--asset-id <id>] [--version <ver>] [--environment <env>] [--url <baseUrl>] [--json]
# Or via runtime slash command:
pnpm ape exec "/ape-asset-import <file-path> --app <app-id> --engine <jmeter|k6>"

# Step 2: Explicitly approve after reviewing inspection findings (required before first execution)
ape asset approve-import <asset-id> --version <ver> --approved-by <actor> [--reason <text>] [--activate]
# Or via runtime slash command:
pnpm ape exec "/ape-asset approve-import <asset-id> --version <ver> --approved-by <actor>"
```

## Static Inspection Checks Displayed

Before admitting any script, `PerformanceAssetImporter` runs and reports:

1. **Syntax Validation**: JMeter XML structure (`.jmx`) or k6 JavaScript syntax check.
2. **SHA-256 Checksum**: Cryptographic digest of the script and all referenced dependencies.
3. **Embedded Secret Check**: Scans for hardcoded passwords, Bearer/JWT tokens, cookies, private keys, or API keys (blocks plaintext secrets).
4. **External Plugin & Risky Construct Detection**: Flags custom JMeter plugins, Groovy/BeanShell/OS Process samplers, external imports, or filesystem/shell primitives.
5. **Dependency & Path Containment Check**: Ensures all referenced CSV datasets and helper files remain strictly contained within the workspace (`ensureSafeSubpath`, no `..` traversal).
6. **Target URL Policy Check**: Extracts target hosts/URLs and validates them against `PolicyEngine` (`allowedDomains`, SSRF & non-production controls).
7. **Risk Classification**: Assigns an explicit risk level and records the asset in `IMPORTED` status (or `BLOCKED` if hard security checks fail).

## Fail-Closed Import Safety Policy

- **Checksum != Trust**: Computing a SHA-256 checksum verifies integrity only; it never proves a user-supplied script is safe to execute.
- **Zero Auto-Execution**: Importing a script **never** executes it automatically.
- **Mandatory Explicit Approval**: Imported scripts remain blocked from execution until an operator inspects the static findings and explicitly runs `ape asset approve-import <asset-id> --version <ver> --approved-by <actor>` (or MCP `ape_approve_asset_import`).

## MCP Tool Parity

- Import & inspect: `ape_import_asset`
- Approve inspected import: `ape_approve_asset_import`
