"""Tests for plugins/allr-workspace-bridge — HTTP route handlers and SDK structure."""
from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

from hermes_sdk.platform import RouteRequest

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_PATH = REPO_ROOT / "plugins" / "allr-workspace-bridge" / "__init__.py"


def _load_bridge():
    spec = importlib.util.spec_from_file_location("_test_allr_workspace_bridge", PLUGIN_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_health_and_capabilities_routes(monkeypatch):
    mod = _load_bridge()
    routes = {(r.method, r.path): r.callback for r in mod.plugin.endpoints}
    assert ("GET", "/health") in routes
    assert ("GET", "/capabilities") in routes

    req = RouteRequest(method="GET", path="/health", params={}, query={}, body=b"", content_type="")
    services = SimpleNamespace()

    health_resp = asyncio.run(routes[("GET", "/health")](services, req))
    assert health_resp.status == 200
    assert json.loads(health_resp.body)["ok"] is True

    monkeypatch.delenv("HELIX_URL", raising=False)
    monkeypatch.delenv("HELIX_TOKEN", raising=False)
    cap_off = json.loads(asyncio.run(routes[("GET", "/capabilities")](services, req)).body)
    assert cap_off["surfaces"]["browser_offload"] is True
    assert cap_off["surfaces"]["office_canvas"] is True
    assert cap_off["surfaces"]["helix_publish"] is False

    monkeypatch.setenv("HELIX_URL", "http://helix:9111")
    monkeypatch.setenv("HELIX_TOKEN", "tok")
    cap_on = json.loads(asyncio.run(routes[("GET", "/capabilities")](services, req)).body)
    assert cap_on["surfaces"]["helix_publish"] is True
