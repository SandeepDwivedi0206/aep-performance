# 4.1 System Requirements

Before installing **Agentic Performance Engineering (APE)**, review the required and optional software listed below. APE is local-first: you do **not** need a database server, Docker cluster, cloud account, or Large Language Model (LLM) API key to install and run it.

---

## Mandatory Core Requirements

| Component | Required Version | Purpose |
|---|---|---|
| **Operating System** | Windows 10/11, macOS, or Linux | Local CLI, Interactive Shell, and MCP server execution |
| **Node.js** | `>= 20.0.0` (verified up to Node.js `v25.2.1`) | Runs the TypeScript-compiled CLI, runtime, agents, and built-in mock e-commerce target |
| **pnpm** | `>= 9.0.0` | Workspace package manager for installing dependencies and building the 9 monorepo packages |

### Check Your Core Versions

Run these two commands in your terminal (PowerShell, macOS Terminal, or Linux shell):

```bash
node --version
pnpm --version
```

Expected: `node` prints `v20.x.x` or higher, and `pnpm` prints `9.x.x` or higher.

---

## Optional External Engines and Tools

You only need the external tools that match the workflows you plan to run:

| Tool | Required For | How APE Locates It | Notes |
|---|---|---|---|
| **Apache JMeter** (5.6.3 XML format compatible, requires Java Runtime Environment) | Real local JMeter load execution (`--engine jmeter --mode local`) and P13 1-VU replay verification | `jmeter` (Linux/macOS) or `jmeter.bat` (Windows) on your system `PATH` | Verify with `jmeter --version` |
| **Grafana k6** | Real local k6 load execution (`--engine k6 --mode local`) | `k6` directly on your system `PATH` | Verify with `k6 version`. **Important**: `K6_BIN` and `APE_K6_PATH` environment variables are **not** implemented in code — `k6` must be on `PATH`. |
| **`ego-browser`** | Browser exploration and recording using the `ego-lite` adapter | `ego-browser` on your system `PATH` | Optional. Native Live HTTP crawling and `controlled-http-recorder` work with zero browser binaries. |
| **`playwright`** (npm package) | Optional Playwright browser adapter | Externally installed npm package | Not bundled in root `package.json`. Install separately only if you use the Playwright adapter. |
| **Git** | Local read-only `/ape-github` status check and standard source control | `git` on your system `PATH` | Optional for running performance tests |

> **No JMeter or k6 installed yet?** You can still complete installation, discovery, journey modeling, workload design, script generation, static validation, and full offline test runs using `--mode deterministic`.

---

## Local Secret Vault Requirements by Operating System

APE encrypts stored credentials in `.ape/.secrets.local.json` using **AES-256-GCM**:

- **Windows**: Supports Windows Data Protection API (DPAPI) automatically, or you can set `APE_VAULT_KEY`.
- **Linux and macOS**: You **must** set the `APE_VAULT_KEY` environment variable whenever using the encrypted local credential vault.

---

## What You Do NOT Need

- No PostgreSQL, SQLite, Redis, or vector database
- No external web server or dashboard container
- No OpenAI, Anthropic, or Ollama API keys (APE's planner and natural-language command parser are deterministic and zero-LLM)

---

## Common Prerequisite Issues

| Symptom | Cause | Fix |
|---|---|---|
| `node: command not found` or Node `< 20` | Node.js is missing or outdated | Install Node.js 20 LTS or newer from [nodejs.org](https://nodejs.org/) |
| `pnpm: command not found` | pnpm is not installed or Corepack is disabled | Run `corepack enable` or install pnpm `>= 9.0.0` via `npm install -g pnpm` |
| `k6` not found during `--mode local` | `k6` is not on `PATH` (setting `K6_BIN` does not work) | Add the directory containing `k6` / `k6.exe` to your system `PATH` and open a new terminal |
| `jmeter` not found during `--mode local` | `jmeter` / `jmeter.bat` is not on `PATH` or Java is missing | Install Java + Apache JMeter and add JMeter's `bin/` directory to `PATH` |

---

> **Technical Reference**
>
> - Engine constraints and devDependencies (TypeScript `5.8.2`, Zod `3.24.2`, Vitest `3.0.9`): [`package.json`](../../package.json).
> - k6 adapter implementation: [`packages/integrations/src/`](../../packages/integrations/src/) (`LocalK6ExecutionAdapter`).

---

## Related Documentation

- [4.2 Installation](INSTALLATION.md)
- [4.3 Initial Setup](INITIAL_SETUP.md)
- [6.7 Apache JMeter Guide](../06-performance-testing/JMETER_GUIDE.md)
- [6.8 Grafana k6 Guide](../06-performance-testing/K6_GUIDE.md)
