#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MJX_DIR="${MJX_HERMES_DIR:-${ROOT_DIR}/../mjx-hermes-agent}"
PYTHON_BIN="${MJX_PYTHON:-${MJX_DIR}/.venv/bin/python}"

if [ ! -x "${PYTHON_BIN}" ]; then
    echo "ERROR: Python environment not found at ${PYTHON_BIN}. Set MJX_HERMES_DIR or MJX_PYTHON." >&2
    exit 1
fi

echo "=== 1. Validate SDK plugins (--require-sdk) ==="
PYTHONPATH="${MJX_DIR}" "${PYTHON_BIN}" -m hermes_cli.main plugins validate --require-sdk "${ROOT_DIR}/plugins/allr-prompt"
PYTHONPATH="${MJX_DIR}" "${PYTHON_BIN}" -m hermes_cli.main plugins validate --require-sdk "${ROOT_DIR}/plugins/allr-workspace-bridge"

echo "=== 2. Validate dashboard-auth plugin ==="
PYTHONPATH="${MJX_DIR}" "${PYTHON_BIN}" -m hermes_cli.main plugins validate "${ROOT_DIR}/plugins/allr-pomerium-auth"

echo "=== 3. Lint allr-agent plugins & tests ==="
if [ -x "${MJX_DIR}/.venv/bin/ruff" ]; then
    "${MJX_DIR}/.venv/bin/ruff" check "${ROOT_DIR}/plugins" "${ROOT_DIR}/tests"
fi

echo "=== 4. Run Python pytest ==="
PYTHONPATH="${MJX_DIR}:${ROOT_DIR}" "${PYTHON_BIN}" -m pytest "${ROOT_DIR}/tests" -q

if [ -d "${ROOT_DIR}/app" ]; then
    echo "=== 5. Run Workspace App (TypeScript + Vitest + Vite build) ==="
    (cd "${ROOT_DIR}/app" && pnpm run typecheck && pnpm run test && pnpm run build)

    echo "=== 6. Run Workspace Rust Core (cargo test) ==="
    cargo test --manifest-path "${ROOT_DIR}/app/src-tauri/Cargo.toml" -q
fi
