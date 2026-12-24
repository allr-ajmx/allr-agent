#!/bin/bash
# Start the local Allr stack: dashboard (9119) + front door (9500). Gateway runs separately.
set -euo pipefail
export HERMES_HOME="$HOME/AllrLocal/hermes-home"
HERMES="$HOME/Projects/mjx-hermes-agent"
export HERMES_DASHBOARD_SESSION_TOKEN="file:$HOME/AllrLocal/token"
cd "$HERMES"
case "${1:-}" in
  dashboard) exec .venv/bin/python -m hermes_cli.main dashboard --host 127.0.0.1 --port 9119 --no-open --skip-build ;;
  front)     exec .venv/bin/python "$HOME/AllrLocal/front_door.py" ;;
  gateway)   exec .venv/bin/python -m hermes_cli.main gateway run ;;
  *) echo "usage: $0 dashboard|front|gateway"; exit 2 ;;
esac
