# allr-agent

Isolated platform layer for Allr.OS and the Allr workspace apps — built **on top of** [`jaxmatrix/mjx-hermes-agent`](https://github.com/jaxmatrix/mjx-hermes-agent) (`mjx/release`) and [`allr-ajmx/openviking`](https://github.com/allr-ajmx/openviking) (`allr/release`), with **zero forked Hermes source files**.

## Architecture

| Repo | Responsibility |
| --- | --- |
| `jaxmatrix/mjx-hermes-agent` | Clean upstream `NousResearch/hermes-agent` mirror (`main`) + atomic, upstream-PR-ready feature branches stacked on `mjx/release`. |
| `allr-ajmx/openviking` | Forked self-hosted OpenViking + Hermes memory plugin (`examples/hermes-plugin`) with declarative `config_schema.py` (`STORAGE_PROVIDER`). |
| `allr-ajmx/allr-agent` (this repo) | Allr-only plugins (`hermes_sdk` + dashboard-auth), `ALLR_* -> HERMES_*` env shim, pinned upstream refs (`scripts/pins.env`), and Docker packaging. |
| `allr-ajmx/allr.os` | Per-user deployment stack (Caddy, Dex, Pomerium, LiteLLM, Helix, Postgres, Redis, Langfuse). |

Upgrading to a newer Hermes Agent release is a single SHA bump in `scripts/pins.env` followed by `./scripts/test.sh` — no merge conflicts against Hermes core.

## Plugins

- **`plugins/allr-prompt/`** (`hermes_sdk`) — Dynamic system-prompt sections:
  - Helix publishing guidance when `HELIX_URL` and `HELIX_TOKEN` are set.
  - Graphical desktop/mobile `MEDIA:/absolute/path` delivery guidance when `session.platform == "universal"`.
- **`plugins/allr-pomerium-auth/`** (`dashboard_auth`) — Verifies `X-Pomerium-Jwt-Assertion` (ES256, pinned PEM public keys, `aud`/`iss` pinned to public host, owner `allowed_emails`).
- **`plugins/allr-workspace-bridge/`** (`hermes_sdk`) — HTTP bridge (`/plugins/allr-workspace-bridge/{health,capabilities}`) for the Allr Tauri/WebView workspace and browser-offload office/canvas apps.

## Quick Start

```bash
# Validate plugins and run unit + integration tests against local mjx-hermes-agent checkout:
MJX_HERMES_DIR=../mjx-hermes-agent ./scripts/test.sh

# Build container image (builds pinned mjx-hermes-agent base + allr-agent overlay):
./scripts/build.sh
```
