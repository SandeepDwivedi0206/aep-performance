# 4.5 First Application

The fastest, safest way to learn APE is to use the **built-in mock e-commerce application** included right inside this repository (`examples/mock-ecommerce/server.mjs` and `examples/mock-ecommerce/openapi.json`). It requires zero external dependencies, runs locally on `http://127.0.0.1:4100` (already allowlisted in `default-policy.json`), and simulates realistic product browsing, login sessions, CSRF tokens, shopping carts, and checkout latencies.

In this walkthrough, you will start the mock application, register it in APE, discover its endpoints, and analyze its user journeys.

---

## Step 1: Start the Built-In Mock E-Commerce Server

Open a **dedicated terminal window** (keep it running in the background) and run:

```bash
node examples/mock-ecommerce/server.mjs
```

The server listens on `http://127.0.0.1:4100` by default.

> **Optional tuning**: You can customize the mock server using environment variables:
> - `MOCK_HOST` (default `127.0.0.1`)
> - `MOCK_PORT` (default `4100`)
> - `MOCK_LATENCY_FACTOR` (default `20`; set `MOCK_LATENCY_FACTOR=1` for a fast baseline)

---

## Step 2: Register the Application in APE

Open a **second terminal window** in the repository root and register the mock store under the ID `my-shop`:

```bash
pnpm ape app add my-shop --url http://127.0.0.1:4100 --name "My Mock Shop" --env local --openapi examples/mock-ecommerce/openapi.json
```

### What This Does

- Validates that `127.0.0.1` is permitted by `config/policies/default-policy.json`.
- Saves the application profile to `config/applications/my-shop.json`.
- Links the local OpenAPI 3.x JSON specification (`examples/mock-ecommerce/openapi.json`) for fast, structured discovery.

> Illustrative example — not captured from a real APE execution.

```text
Registered application "my-shop" (My Mock Shop)
  Base URL : http://127.0.0.1:4100
  Env      : local
  OpenAPI  : examples/mock-ecommerce/openapi.json
  Saved to : config/applications/my-shop.json
```

---

## Step 3: Discover Application Endpoints

Run APE's discovery agent against `my-shop` using the OpenAPI JSON specification:

```bash
pnpm ape discover my-shop --openapi examples/mock-ecommerce/openapi.json
```

### What Happens Under the Hood

1. `MasterSupervisor` assigns the task to `live-discovery-agent`.
2. `PolicyEngine` verifies the target URL against `allowedDomains`.
3. `live-discovery-agent` parses `examples/mock-ecommerce/openapi.json`, normalizes every HTTP route, method, parameter, and response schema, and persists the findings into `.ape/memory/`.

> **Note**: APE supports OpenAPI **JSON** (`.json`) files. OpenAPI YAML (`.yaml` / `.yml`) is not supported directly — convert YAML specs to JSON first.

---

## Step 4: Analyze User Journeys

Ask APE to group the discovered endpoints into logical multi-step user journeys and identify dynamic correlations:

```bash
pnpm ape journey analyze my-shop
```

### What Happens Under the Hood

1. `live-journey-modeling-agent` reads the discovered endpoints from `.ape/memory/` and builds ordered user journeys (for example, browsing products, logging in, adding to cart, and checking out).
2. `live-correlation-analysis-agent` identifies dynamic runtime values (such as session tokens or CSRF tokens) passed between steps.
3. APE prints the generated `<journeyId>` and saves the modeled journey in `.ape/memory/`. Note this `<journeyId>` — you will see it in the generated script filename in [4.6 First Performance Test](FIRST_PERFORMANCE_TEST.md).

---

## Common Errors and Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `ECONNREFUSED 127.0.0.1:4100` | The mock server is not running in another terminal | Start `node examples/mock-ecommerce/server.mjs` and leave it running |
| Policy blocks target domain | Target URL host is not in `allowedDomains` | Use `http://127.0.0.1:4100` or `http://localhost:4100`, or add your test host to `config/policies/default-policy.json` |
| OpenAPI file parse error | Passed a YAML file instead of JSON, or wrong relative path | Verify `examples/mock-ecommerce/openapi.json` exists from the repository root |

---

> **Technical Reference**
>
> - Mock e-commerce server: [`examples/mock-ecommerce/server.mjs`](../../examples/mock-ecommerce/server.mjs).
> - Mock OpenAPI 3.x JSON specification: [`examples/mock-ecommerce/openapi.json`](../../examples/mock-ecommerce/openapi.json).
> - Application registration and discovery agents: `live-discovery-agent`, `live-journey-modeling-agent`, `live-correlation-analysis-agent` in [`packages/agents/src/`](../../packages/agents/src/).

---

## Next Step

Your application is registered, discovered, and modeled. Proceed directly to [4.6 First Performance Test](FIRST_PERFORMANCE_TEST.md) to create a workload, generate and validate a script, run an approved test, and open your first HTML performance report.
