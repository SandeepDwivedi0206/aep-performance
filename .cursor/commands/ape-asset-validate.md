# `/ape-asset-validate` — Validate Asset Integrity & Security

> **Runtime Note:** Delegates directly to the canonical `@ape/runtime` `/ape-asset validate` command.

## Canonical CLI / Runtime Command

```bash
ape exec "/ape-asset validate <assetId> [--version <ver>]"
# or directly:
ape asset validate <assetId> [--version <ver>] [--json]
```

## Guardrails

- Verifies manifest schema & SHA-256 checksum, script/dependency SHA-256 digests, secret hygiene, script inspection gate, and replay freshness.
