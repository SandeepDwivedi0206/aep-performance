# 10.2 Target Authorization

> **Scope:** How APE restricts outbound network traffic using `allowedDomains`, port restrictions, SSRF and DNS-rebinding defenses, production-target restrictions, and authentication origin validation.

---

## Plain-English Summary

Before APE sends a single HTTP request, launches browser exploration, verifies an API, or runs a JMeter/k6 load test, it checks whether you have explicitly authorized the destination host. By default, APE only permits `localhost` and `127.0.0.1`. Even if you register an application with an external URL, **registering an application never automatically expands your security policy** — the active policy's `allowedDomains` is always the authoritative gate.

---

## Domain Allowlist (`allowedDomains`)

The domain allowlist is configured in `config/policies/default-policy.json` (validated by `SecurityPolicyConfigSchema` in [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts)).

- **Default value:** `["localhost", "127.0.0.1"]`
- **Exact host matching:** `"staging.example.com"` permits `staging.example.com` only.
- **Wildcard matching (`*.suffix`):** `"*.staging.example.com"` permits subdomains such as `api.staging.example.com` and `app.staging.example.com`, and **explicitly excludes the bare apex domain** `staging.example.com`.
- **Optional port allowlist (`allowedPorts`):** When configured (e.g., `[80, 443, 8080]`), requests to any other TCP port are denied.
- **No self-authorization by `ApplicationRegistry`:** Adding an application via `ape app add my-app --url https://staging.example.com --allowed-domains staging.example.com` records metadata in `config/applications/my-app.json`, but `ApplicationRegistry` **never** authorizes domains outside the active `PolicyEngine` `allowedDomains`. Both policy and application scope must permit the target.

---

## SSRF and DNS-Rebinding Defenses

APE implements layered Server-Side Request Forgery (SSRF) protection in [`packages/policy/src/security-controls.ts`](../../packages/policy/src/security-controls.ts) (`validateTargetUrlSafety`, `validateTargetUrlWithDns`) and [`packages/integrations/src/http-safety.ts`](../../packages/integrations/src/http-safety.ts) (`assertNetworkRequestAllowedAsync`):

| Defense Check | What Is Blocked | Notes |
|---|---|---|
| **Protocol restriction** | Any scheme other than `http:` or `https:` (e.g., `file:`, `ftp:`, `gopher:`, `data:`) | Prevents local file read and protocol smuggling. |
| **Embedded URL credentials** | `http://user:pass@host/` | Prevents credential leakage in URLs, logs, and redirect chains. |
| **Cloud metadata endpoints** | `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`, `metadata.goog`, `metadata`, `fd00:ec2::254`, `instance-data`, `*.google.internal` | **Always blocked**, even if an operator mistakenly adds them to `allowedDomains`. |
| **Link-local addresses** | IPv4 `169.254.0.0/16` and IPv6 `fe80::/10` | Always blocked. |
| **Obfuscated IPv4 literals** | Decimal integers (`2130706433`), hexadecimal (`0x7f000001`), octal (`0177.0.0.1`), POSIX shorthand (`127.1`), and IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:169.254.169.254`) | Normalized by `tryParseObfuscatedIpv4()` before allowlist and reserved-IP checks. |
| **Private & reserved IPs** | RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`), loopback (`127/8`, `::1`), unspecified (`0.0.0.0`, `::`) | Blocked unless explicitly present in `allowedDomains`. |
| **Live DNS resolution** | Hostnames that resolve at request time to cloud metadata, link-local, or unauthorized private/reserved IPs | `assertNetworkRequestAllowedAsync` performs live DNS resolution via `validateTargetUrlWithDns` to block DNS rebinding attacks. |
| **Auth downgrade & cross-origin leak** | Redirecting authenticated `https://` requests to `http://`, or sending auth tokens/cookies to a different origin | Enforced by `authPolicy` (`allowCrossOriginTokenPropagation: false`) and `validateOriginSafety`. |

---

## Production Target Restrictions

Under `loadSafetyPolicy` in [`packages/policy/src/policy-schema.ts`](../../packages/policy/src/policy-schema.ts):

- `blockProductionTargetsByDefault: true` — Applications configured with `environment: "production"` are blocked from load execution by default (policy rule: `production_target_restriction`).
- `allowProductionApiVerification: false` — API verification against production environments is blocked by default.
- `requireApprovalForMutatingApiVerification: true` — Any non-read-only API verification step requires explicit approval (`--approve --approved-by <actor>`).

---

## Authentication Origin Boundaries

Under `authPolicy`:

- `allowedAuthOrigins` (default `[]`): Restricts which origins may participate in login, token exchange, and token refresh flows.
- `failClosedOnAuthFailure: true`: If authentication fails, APE stops immediately (`AUTH_FAIL_CLOSED`) instead of continuing unauthenticated and producing misleading metrics.
- `allowCrossOriginTokenPropagation: false`: Prevents bearer tokens or session cookies obtained from Origin A from being forwarded to Origin B (`cross_origin_token_leak`).

---

## How to Authorize a New Staging or Test Target

1. Open `config/policies/default-policy.json` (or your workspace's configured policy file).
2. Add the exact hostname or `*.subdomain` pattern to `allowedDomains` (and optionally restrict `allowedPorts`).
3. Register the application with `ape app add`:
   ```bash
   ape app add billing-staging --url https://staging.billing.internal --env staging --allowed-domains staging.billing.internal
   ```
4. Verify with `ape doctor` before running discovery, recording, or load tests.

---

## Related Documentation

- [10.1 Security Overview](SECURITY_OVERVIEW.md)
- [10.3 Credential Management](CREDENTIAL_MANAGEMENT.md)
- [10.6 Operational Safety](OPERATIONAL_SAFETY.md)
- [12.2 Configuration Reference](../12-reference/CONFIGURATION_REFERENCE.md)
