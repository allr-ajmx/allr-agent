#!/bin/bash
# Allr local stack launcher.  Usage: run.sh llama|gateway|dashboard|ingress|portal-link
set -euo pipefail
export HERMES_HOME="$HOME/AllrLocal/hermes-home"
export HERMES_DASHBOARD_SESSION_TOKEN="file:$HOME/AllrLocal/token"
HERMES="$HOME/Projects/mjx-hermes-agent"
S="$HOME/Library/Application Support/Allr Local"
NB_IP="${ALLR_NETBIRD_IP:-100.113.143.244}"
MODEL="${ALLR_MODEL_GGUF:-$HOME/Models/Muse-Glimmer-1.5-30B-Uncensored/Muse-Glimmer-1.5-30B-Uncensored-Q8_0.gguf}"
cd "$HERMES"
case "${1:-}" in
  llama)
    exec /opt/homebrew/bin/llama-server -m "$MODEL" --host 127.0.0.1 --port 8090 -c 65536 -ngl 999 \
      --jinja --alias muse-glimmer-30b -fa on ;;
  gateway)   exec .venv/bin/python -m hermes_cli.main gateway run ;;
  dashboard) exec .venv/bin/python -m hermes_cli.main dashboard --host 127.0.0.1 --port 9119 --no-open --skip-build ;;
  ingress)
    export ALLR_FRONT_BINDS="127.0.0.1:9500"
    export ALLR_SITE_BINDS="$NB_IP:9443,127.0.0.1:9443"
    export ALLR_PORTAL_BINDS="$NB_IP:9444,127.0.0.1:9444"
    export ALLR_STATIC_ROOT="$S/web"
    export ALLR_TLS_CERT="$S/tls/server.crt" ALLR_TLS_KEY="$S/tls/server.key" ALLR_TLS_CA="$S/tls/ca.crt"
    exec .venv/bin/python "$S/bin/front_door.py" ;;
  portal-link)
    .venv/bin/python -m hermes_cli.main webapp --no-open --skip-build 2>&1 | grep -Eo 'https?://[^ ]+/webapp/launch#[^ ]+' ;;
  *) echo "usage: $0 llama|gateway|dashboard|ingress|portal-link"; exit 2 ;;
esac
