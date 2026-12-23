"""Tests for deploy/allr-env-shim.sh — ALLR_* -> HERMES_* bridging without core edits."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SHIM = REPO_ROOT / "deploy" / "allr-env-shim.sh"


def _run_shim(extra_env: dict[str, str]) -> dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "ALLR_ENV_SHIM_EXEC": sys.executable,
        **extra_env,
    }
    proc = subprocess.run(
        [
            "sh",
            str(SHIM),
            "-c",
            "import json, os; print(json.dumps(dict(os.environ)))",
        ],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def test_allr_env_vars_bridge_to_hermes_and_langfuse():
    out = _run_shim(
        {
            "ALLR_UID": "1001",
            "ALLR_GID": "1001",
            "ALLR_DASHBOARD": "1",
            "ALLR_DASHBOARD_PUBLIC_URL": "https://alice.allr.work",
            "ALLR_DASHBOARD_LOGIN": "external",
            "ALLR_DASHBOARD_BRAND_CSS": "/_allr/allr.css",
            "ALLR_DASHBOARD_OIDC_ISSUER": "https://auth.allr.work",
            "ALLR_DASHBOARD_OIDC_CLIENT_ID": "dash-alice",
            "ALLR_DASHBOARD_OIDC_ALLOWED_EMAILS": "alice@example.com",
            "ALLR_LANGFUSE_BASE_URL": "http://otel-collector:4318",
            "ALLR_LANGFUSE_ENV": "alice",
        }
    )
    assert out["HERMES_UID"] == "1001"
    assert out["HERMES_GID"] == "1001"
    assert out["HERMES_DASHBOARD"] == "1"
    assert out["HERMES_DASHBOARD_PUBLIC_URL"] == "https://alice.allr.work"
    assert out["HERMES_DASHBOARD_LOGIN"] == "external"
    assert out["HERMES_DASHBOARD_BRAND_CSS"] == "/_allr/allr.css"
    assert out["HERMES_DASHBOARD_OIDC_ISSUER"] == "https://auth.allr.work"
    assert out["HERMES_DASHBOARD_OIDC_CLIENT_ID"] == "dash-alice"
    assert out["HERMES_DASHBOARD_OIDC_ALLOWED_EMAILS"] == "alice@example.com"
    assert out["LANGFUSE_BASE_URL"] == "http://otel-collector:4318"
    assert out["LANGFUSE_TRACING_ENVIRONMENT"] == "alice"


def test_explicit_hermes_var_wins_over_allr_alias():
    out = _run_shim(
        {
            "ALLR_DASHBOARD_LOGIN": "external",
            "HERMES_DASHBOARD_LOGIN": "internal",
        }
    )
    assert out["HERMES_DASHBOARD_LOGIN"] == "internal"
