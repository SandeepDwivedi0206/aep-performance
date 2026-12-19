# APE P2 — Application Discovery and Browser Exploration Implementation Report

**Date**: 2026-12-18  
**Phase**: P2 (Application Discovery and Browser Exploration)  
**Decision**: **APPROVED** (Live ego(lite) and Playwright binary execution explicitly classified as environment-dependent external integrations; full adapter boundaries and deterministic verification verified)

---

## 1. Scope

Implement multi-source application discovery, policy-guarded browser exploration (ego(lite) and Playwright integration boundaries + deterministic local adapter), SSRF/secret/redaction security controls, 5 specialist agents, and CLI workflows (`ape app add/list/inspect`, `ape discover`, `ape explore`).

---

## 2. Design Decisions

- **Strict Package Boundaries**: Contracts in `@ape/shared`, SSRF/redaction/local-secret controls in `@ape/policy`, discovery/browser integrations in `@ape/integrations`, filesystem-free specialist agents in `@ape/agents`, CLI commands in `apps/cli/src/commands/p2-commands.ts`.
- **Browser Exploration Safety Ceiling**: Enforces `MAX_BROWSER_DISCOVERY_PAGES = 25` and `MAX_BROWSER_DISCOVERY_INTERACTIONS = 50`, read-only by default, requiring explicit `--approved-by` for state-changing exploration. Browser exploration is strictly bounded to discovery and never used for high-volume load generation.
- **Pre-Normalization SSRF Defense**: Raw URL authority host is parsed BEFORE WHATWG `new URL()` normalization so obfuscated IPv4 (`0x7f000001`, `2130706433`, `0177.0.0.1`), cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `::ffff:169.254.169.254`), non-HTTP schemes, and embedded credentials are unconditionally rejected.
- **Zero Secret Leakage**: `redactHeaders`, `redactUrl`, `redactSensitiveText`, `redactUnknownValue`, and `LocalSecretProvider` prevent raw credentials, tokens, cookies, or vault secrets from ever being written to `.ape/memory/` or `artifacts/<appId>/discovery/`.
- **Application Isolation**: All artifacts persist under `artifacts/<appId>/discovery/` and all memory records persist under `.ape/memory/applications/<appId>/`.

---

## 3. Files Changed

- `packages/shared/src/discovery-contracts.ts` (new), `packages/shared/src/contracts.ts`, `packages/shared/src/index.ts`
- `packages/policy/src/security-controls.ts` (new), `packages/policy/src/policy-schema.ts`, `packages/policy/src/policy-engine.ts`, `packages/policy/src/index.ts`
- `packages/integrations/src/application-registry.ts` (new)
- `packages/integrations/src/openapi-discovery.ts` (new)
- `packages/integrations/src/har-discovery.ts` (new)
- `packages/integrations/src/source-intelligence.ts` (new)
- `packages/integrations/src/browser-exploration.ts` (new)
- `packages/integrations/src/topology-builder.ts` (new)
- `packages/integrations/src/discovery-service.ts` (new), `packages/integrations/src/index.ts`
- `packages/agents/src/p2-discovery-agents.ts` (new), `packages/agents/src/index.ts`
- `apps/cli/src/commands/p2-commands.ts` (new), `apps/cli/src/cli-runner.ts`
- `tests/unit/p2-discovery-and-security.test.ts` (new)
- `tests/integration/p2-discovery-e2e.test.ts` (new)

---

## 4. Verification Results

| Gate                    | Result                                              |
| ----------------------- | --------------------------------------------------- |
| `pnpm run format:check` | PASS                                                |
| `pnpm run lint`         | PASS                                                |
| `pnpm run typecheck`    | PASS                                                |
| `pnpm run build`        | PASS                                                |
| `pnpm run test`         | PASS — **14 test files, 72 tests passed, 0 failed** |

### Adversarial & Security Coverage

- Cloud metadata SSRF (`169.254.169.254`, `metadata.google.internal`, IPv4-mapped IPv6) blocked even if explicitly listed in `allowedDomains`.
- Obfuscated IPv4 (`0x7f000001`, `2130706433`, `0177.0.0.1`), `file://`, `javascript:`, embedded `user:pass@host` blocked.
- Path traversal (`../../etc`) rejected in `scanSourceCodeIntelligence`.
- `maxPages > 25` and unapproved state-changing browser actions blocked.
- Zero raw credentials/tokens/passwords leaked in HAR artifacts, browser traces, or local memory.
- Architecture boundary test confirms zero `node:fs` imports in `packages/agents/src/`.

---

## 5. Known Limitations

- Live execution against external `ego-browser` (`ego(lite)`) and `playwright` runtimes is explicitly gated on local installation of those optional binaries/packages; when absent, adapters fail honestly with `INTEGRATION_UNAVAILABLE` rather than fabricating live results.

---

## 6. Final Decision

**APPROVED** — P2 gate closed. Proceeding to **P3 — Journey Intelligence**.
