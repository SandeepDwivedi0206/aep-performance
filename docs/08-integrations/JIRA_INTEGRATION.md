# 8.2 Jira Integration Status

**Implementation Status: `NOT IMPLEMENTED`**

APE v0.1.0 does **not** include any Jira integration. There is no Jira REST API client, no Jira CLI command, no Jira MCP tool inside `@ape/mcp`, and no Jira configuration schema in `.ape/config.json`.

---

## How Teams Can Use APE Reports with Jira Today (Manual Workflow)

Even without a native Jira connector, APE automatically produces self-contained, ticket-ready artifacts for every completed performance run under `artifacts/<appId>/reports/` (and `artifacts/runs/<assetId>/<runId>/` for reusable asset runs):

1. **Copy Executive Findings from Markdown (`.md`)**: Open the generated Markdown report (`artifacts/<appId>/reports/<reportId>.md`) and paste the **Measured Facts**, **Bottlenecks**, **Baseline Regression Comparison**, and **Recommendations** sections directly into a Jira bug or performance task description.
2. **Attach the Self-Contained HTML Report (`.html`)**: Attach `artifacts/<appId>/reports/<reportId>.html` to the Jira ticket. Because the HTML report embeds all CSS and inline SVG charts with zero external CDN dependencies, any developer or manager can download and open it offline in their browser.
3. **Attach Machine-Readable JSON (`.json`)**: Attach the `.json` report if another team or triage script needs structured metrics (`p95Ms`, `p99Ms`, `errorRatePct`, `throughputRps`, `slaPassed`).
4. **Optional IDE Workflow**: If your team uses Cursor IDE with a separate third-party Atlassian/Jira MCP server configured alongside `@ape/mcp`, you can ask Cursor to read APE's generated Markdown report and draft a Jira issue for your review — while APE itself remains completely decoupled from Jira.

---

## What Would Be Required for a Future Native Jira Integration

If a future version of APE introduces native Jira support, it would need to follow APE's security and architecture rules:

- A dedicated adapter in `packages/integrations/` implementing a strict `JiraTransport` interface (failing closed when disabled or unconfigured).
- Credential storage exclusively via `LocalSecretProvider` (zero plaintext Jira API tokens in `.ape/config.json` or `.ape/memory/`).
- Outbound URL allowlist validation through `PolicyEngine` (explicitly allowing the organization's `*.atlassian.net` or self-hosted Jira domain).
- Mandatory secret redaction (`redactSensitiveText`) before sending any report excerpts or evidence to Jira.
- Explicit human approval (`requiresApproval: true` with `approvedBy`) before creating or mutating external Jira tickets.

---

## Technical Reference

- **Supported & Unsupported Feature Matrix**: [2.5 Supported and Unsupported Features](../02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md)
- **Mandatory Post-Execution Reporting**: [9.1 Reporting Overview](../09-reporting-and-analysis/REPORTING_OVERVIEW.md)

---

## Related Chapters

- [8.1 Integration Overview](INTEGRATION_OVERVIEW.md)
- [8.3 GitHub Integration](GITHUB_INTEGRATION.md)
- [8.4 CI/CD Integration Status](CI_CD_INTEGRATION.md)
