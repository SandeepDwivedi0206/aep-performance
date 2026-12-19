# 5.3 Application Exploration

Before you can design realistic load tests, you need an accurate map of what your application actually does — its pages, API endpoints, authentication mechanisms, and how those endpoints relate to each other.

---

## 1. What Is This Feature?

**Application Exploration** (`ape discover` and `ape explore`) automatically inspects a registered target application from one or more sources — OpenAPI/Swagger JSON specs, HAR traffic captures, static source code, live HTTP crawling, and optional browser sessions — and merges everything into a clean, deduplicated **Discovery Bundle**.

- **`ape discover <appId>`** performs multi-source discovery (combining specs, HAR files, source code, live HTTP crawling, and optional browser tracing with `--with-browser`).
- **`ape explore <appId>`** focuses on interactive browser-driven exploration (`deterministic-local`, `ego-lite`, or `playwright`) starting from a target URL.

---

## 2. Why Do We Need It?

Imagine trying to plan a city traffic simulation without a street map. In real engineering teams, API documentation is often outdated, frontend apps call undocumented backend endpoints, and authentication headers vary across routes.

Application Exploration solves this by:
- **Combining multiple truths:** Merging OpenAPI specs, recorded HAR traffic, source-code routes, and live crawling gives a far more complete inventory than any single source.
- **Protecting sensitive data automatically:** Sensitive headers, cookies, and tokens are redacted before anything is written to disk.
- **Feeding downstream stages:** The resulting endpoint inventory, auth model, and topology graph directly power [API Discovery & Verification](API_DISCOVERY.md), [User Journey Discovery](USER_JOURNEY_DISCOVERY.md), and [Workload Design](WORKLOAD_DESIGNER.md).

---

## 3. How Does It Work?

The diagram below shows how APE validates target policy, collects signals from up to five discovery sources, redacts secrets, deduplicates endpoints, and saves the Discovery Bundle.

```mermaid
flowchart TD
    Start["Start Exploration\n(ape discover or ape explore)"]
    Resolve["Load Application Profile\n(config/applications/<appId>.json)"]
    PolicyCheck["Check Target Policy\n(Allowlisted Domain, SSRF, Read-Only Mode)"]
    Blocked["Block Request and Write Audit Entry"]

    subgraph Sources["Supported Exploration Inputs"]
        OpenAPI["OpenAPI / Swagger JSON Parser"]
        HAR["HAR 1.2 Traffic Importer"]
        SourceScan["Static Source-Code Route Scanner"]
        LiveHTTP["Live HTTP Crawler (Built-in Node fetch)"]
        BrowserEng["Browser Engine\n(ego-lite, Playwright, or Local Fixture)"]
    end

    Redact["Redact Sensitive Headers, Cookies, and Secrets"]
    Merge["Merge and Deduplicate Endpoints\nBuild Auth Model and Topology Graph"]
    Persist["Save Discovery Bundle\n(artifacts/<appId>/discovery/ and .ape/memory/)"]

    Start --> Resolve --> PolicyCheck
    PolicyCheck -- "Denied" --> Blocked
    PolicyCheck -- "Allowed" --> OpenAPI & HAR & SourceScan & LiveHTTP & BrowserEng
    OpenAPI & HAR & SourceScan & LiveHTTP & BrowserEng --> Redact --> Merge --> Persist
```

*(Diagram source: [`docs/diagrams/APPLICATION_EXPLORATION.mmd`](../diagrams/APPLICATION_EXPLORATION.mmd))*

In plain English: APE first loads `config/applications/<appId>.json` and asks `@ape/policy` whether the target domain is authorized and safe from SSRF (Server-Side Request Forgery). If denied, the run stops immediately and writes an audit entry. If allowed, APE gathers routes from whichever inputs you provided (OpenAPI JSON, HAR 1.2, static source code, built-in HTTP crawler, and/or browser adapter), scrubs sensitive credentials, merges duplicates, and writes structured JSON artifacts.

---

## 4. How Does APE Implement It?

APE supports **five discovery sources**, each with explicit built-in safety limits:

| Source | What It Inspects | Built-In Limits & Notes |
|---|---|---|
| **OpenAPI / Swagger Parser** | OpenAPI 3.x and Swagger 2.0 files (`--openapi <path>`) | **JSON format only** (YAML is not supported). |
| **HAR 1.2 Importer** | Browser network recordings (`--har <p1,p2>`) | Accepts comma-separated HAR 1.2 file paths; strips sensitive auth headers/cookies. |
| **Static Source Scanner** | Backend route definitions (`--source <dir>`) | Scans up to **250 files**; detects Express, Fastify, Koa, NestJS, FastAPI, Flask, and Next.js routes. |
| **Built-in Live HTTP Crawler** | Live target pages and links via Node `fetch` | `maxPages: 25`, `maxDepth: 3`, `maxRequests: 200`, `requestRateLimitRps: 5`, **2 MiB** max response body size. |
| **Browser Adapters** | Real or fixture browser navigation (`--engine`) | `deterministic-local` (offline fixture), `ego-lite` (via `ego-browser`), or `playwright` (optional npm package). Hard cap: **25 pages** and **50 interactions**. |

### Persisted Outputs (`artifacts/<appId>/discovery/`)

1. `discovery-bundle.json` — Complete merged discovery snapshot.
2. `endpoint-inventory.json` — Deduplicated list of HTTP methods, paths, parameters, and source provenance.
3. `auth-model.json` — Detected authentication schemes (cookies, bearer tokens, CSRF, login routes).
4. `topology-graph.json` — Relationships between pages, API endpoints, and navigation flows.
5. `browser-trace.json` — Optional trace created when browser exploration runs.

### Technical Reference

- CLI handlers (`discover`, `explore`): [`apps/cli/src/cli-runner.ts`](../../apps/cli/src/cli-runner.ts)
- Policy & SSRF enforcement: [`packages/policy/src/`](../../packages/policy/src/)
- Discovery adapters & crawlers: [`packages/integrations/src/`](../../packages/integrations/src/)
- Discovery specialist agents: [`packages/agents/src/`](../../packages/agents/src/)

---

## 5. How Can a User Use It?

### Multi-Source Discovery (`ape discover`)

```bash
pnpm ape discover <appId> \
  [--openapi <path>] \
  [--har <p1,p2>] \
  [--source <dir>] \
  [--env <env>] \
  [--with-browser] \
  [--engine deterministic-local|ego-lite|playwright] \
  [--allow-mutations] \
  [--approved-by <actor>] \
  [--json]
```

### Browser-Focused Exploration (`ape explore`)

```bash
pnpm ape explore <appId> \
  [--engine deterministic-local|ego-lite|playwright] \
  [--url <startUrl>] \
  [--env <env>] \
  [--max-pages <n>] \
  [--allow-mutations] \
  [--approved-by <actor>] \
  [--json]
```

---

## 6. Example Scenario

You have registered `mock-shop` (`http://127.0.0.1:4100`) and want to discover its endpoints using its OpenAPI JSON spec plus the built-in live HTTP crawler, followed by a browser exploration pass:

```bash
# Multi-source discovery (OpenAPI + live HTTP crawl)
pnpm ape discover mock-shop \
  --openapi fixtures/mock-shop/openapi.json \
  --env local

# Browser-driven exploration with ego-lite (up to 10 pages)
pnpm ape explore mock-shop \
  --engine ego-lite \
  --max-pages 10 \
  --env local
```

---

## 7. Expected Result

> Illustrative example — not captured from a real APE execution.

```text
Discovery complete for mock-shop
Sources used: openapi, live-http
Endpoints discovered: 8 (deduplicated)
Artifacts written:
  - artifacts/mock-shop/discovery/discovery-bundle.json
  - artifacts/mock-shop/discovery/endpoint-inventory.json
  - artifacts/mock-shop/discovery/auth-model.json
  - artifacts/mock-shop/discovery/topology-graph.json
```

---

## 8. Common Errors

| Error / Symptom | Likely Cause | How to Fix |
|---|---|---|
| **OpenAPI parse error** | A `.yaml` or `.yml` OpenAPI file was passed to `--openapi`. | Convert the OpenAPI spec to **JSON** before running `ape discover`. |
| **Target blocked by policy / SSRF** | Target host is not in `config/policies/default-policy.json` or resolves to a disallowed address. | Verify the domain allowlist in `config/policies/default-policy.json`. |
| **Playwright engine unavailable** | `--engine playwright` was requested, but Playwright is not installed. | Install the optional `playwright` package, or use `--engine ego-lite` or `--engine deterministic-local`. |
| **Mutating action blocked** | Exploration encountered a form submission or state-changing route in read-only mode. | Keep read-only mode for safety, or explicitly pass `--allow-mutations --approved-by <actor>` on non-production targets. |

---

## 9. Limitations

- **OpenAPI YAML is not supported:** Only OpenAPI 3.x and Swagger 2.0 **JSON** files are parsed.
- **Static source scanner caps at 250 files:** Very large monorepos should pass a narrower `--source <subdir>` path targeting the backend API folder.
- **Crawler and browser hard caps:** Live HTTP crawling caps at 25 pages / 3 depth / 200 requests / 5 RPS / 2 MiB responses; browser exploration caps at 25 pages and 50 interactions.
- **Read-only by default:** Exploration avoids destructive or state-changing actions unless `--allow-mutations` and `--approved-by` are explicitly supplied.

---

## 10. Related Capabilities

- [5.2 Application Registration](APPLICATION_REGISTRATION.md) — Registering the target before exploring
- [5.4 API Discovery](API_DISCOVERY.md) — Verifying discovered endpoints and authentication
- [5.5 User Journey Discovery](USER_JOURNEY_DISCOVERY.md) — Turning discovered endpoints and HARs into Canonical Journey IR
- [5.6 Record and Replay](RECORD_AND_REPLAY.md) — Recording live user flows directly
