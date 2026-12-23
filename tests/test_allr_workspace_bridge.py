"""Tests for plugins/allr-workspace-bridge — HTTP routes, bidirectional offload queue, and SDK tools."""
from __future__ import annotations

import asyncio
import importlib.util
import json
import threading
import time
from pathlib import Path
from types import SimpleNamespace

from hermes_sdk.platform import RouteRequest

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_PATH = REPO_ROOT / "plugins" / "allr-workspace-bridge" / "__init__.py"


def _load_bridge():
    import sys

    spec = importlib.util.spec_from_file_location("_test_allr_workspace_bridge", PLUGIN_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _req(
    method: str,
    path: str,
    *,
    body: dict | None = None,
    query: dict[str, str] | None = None,
    params: dict[str, str] | None = None,
) -> RouteRequest:
    raw = json.dumps(body).encode("utf-8") if body is not None else b""
    return RouteRequest(
        method=method,
        path=path,
        params=params or {},
        query=query or {},
        body=raw,
        content_type="application/json" if body is not None else "",
    )


def test_health_and_capabilities_routes(monkeypatch):
    mod = _load_bridge()
    mod.HUB.reset()
    routes = {(r.method, r.path): r.callback for r in mod.plugin.endpoints}
    assert ("GET", "/health") in routes
    assert ("GET", "/capabilities") in routes
    assert ("POST", "/offload/register") in routes
    assert ("GET", "/offload/jobs/next") in routes
    assert ("POST", "/offload/jobs/{job_id}/result") in routes

    services = SimpleNamespace()
    health_resp = asyncio.run(routes[("GET", "/health")](services, _req("GET", "/health")))
    assert health_resp.status == 200
    assert json.loads(health_resp.body)["version"] == "2.0.0"

    monkeypatch.delenv("HELIX_URL", raising=False)
    monkeypatch.delenv("HELIX_TOKEN", raising=False)
    cap_off = json.loads(asyncio.run(routes[("GET", "/capabilities")](services, _req("GET", "/capabilities"))).body)
    assert cap_off["surfaces"]["browser_offload"] is True
    assert cap_off["surfaces"]["office_canvas"] is True
    assert cap_off["surfaces"]["helix_publish"] is False

    monkeypatch.setenv("HELIX_URL", "http://helix:9111")
    monkeypatch.setenv("HELIX_TOKEN", "tok")
    cap_on = json.loads(asyncio.run(routes[("GET", "/capabilities")](services, _req("GET", "/capabilities"))).body)
    assert cap_on["surfaces"]["helix_publish"] is True


def test_bidirectional_offload_tool_round_trip():
    """Agent calls workspace_office_op -> client claims over HTTP -> posts result -> tool wakes up."""
    mod = _load_bridge()
    mod.HUB.reset()
    routes = {(r.method, r.path): r.callback for r in mod.plugin.endpoints}
    services = SimpleNamespace()

    # Without any client connected, offload fails fast with clear hint.
    no_client = json.loads(mod.workspace_office_op(SimpleNamespace(), "create_deck", "pptx", '{"slides": []}'))
    assert no_client["ok"] is False
    assert no_client["error"] == "no_offload_client_connected"

    # Register a client (mimics Allr Workspace connecting on startup).
    reg = asyncio.run(
        routes[("POST", "/offload/register")](
            services,
            _req(
                "POST",
                "/offload/register",
                body={
                    "client_id": "mac-studio-1",
                    "runtime": "tauri-rust",
                    "os": "macos",
                    "arch": "aarch64",
                    "capabilities": {"mjx_ooxml": True, "quickdraw": True},
                },
            ),
        )
    )
    assert reg.status == 200
    status = json.loads(mod.workspace_offload_status(SimpleNamespace()))
    assert status["connected_count"] == 1
    assert status["clients"][0]["runtime"] == "tauri-rust"

    # Spawn a simulated client worker thread claiming the job and posting back a result.
    def client_worker():
        deadline = time.time() + 5.0
        while time.time() < deadline:
            nxt = asyncio.run(
                routes[("GET", "/offload/jobs/next")](
                    services,
                    _req("GET", "/offload/jobs/next", query={"client_id": "mac-studio-1"}),
                )
            )
            job = json.loads(nxt.body)["job"]
            if job is not None:
                assert job["kind"] == "office.create_deck"
                assert job["payload"]["format"] == "pptx"
                asyncio.run(
                    routes[("POST", "/offload/jobs/{job_id}/result")](
                        services,
                        _req(
                            "POST",
                            f"/offload/jobs/{job['job_id']}/result",
                            params={"job_id": job["job_id"]},
                            body={"ok": True, "result": {"slideCount": 2, "engine": "mjx-ooxml"}},
                        ),
                    )
                )
                return
            time.sleep(0.02)

    worker = threading.Thread(target=client_worker, daemon=True)
    worker.start()

    tool_out = json.loads(
        mod.workspace_office_op(
            SimpleNamespace(),
            "create_deck",
            "pptx",
            json.dumps({"slides": [{"title": "Q4"}, {"title": "Roadmap"}]}),
            5.0,
        )
    )
    worker.join(timeout=2.0)

    assert tool_out["ok"] is True
    assert tool_out["claimed_by"] == "mac-studio-1"
    assert tool_out["result"] == {"slideCount": 2, "engine": "mjx-ooxml"}


def test_canvas_op_tool_timeout_marks_job_expired():
    mod = _load_bridge()
    mod.HUB.reset()
    mod.HUB.register_client(client_id="web-1", runtime="browser-worker")

    out = json.loads(
        mod.workspace_canvas_op(
            SimpleNamespace(),
            "apply_ops",
            json.dumps({"ops": [{"op": "add_note", "text": "Hello"}]}),
            0.15,
        )
    )
    assert out["ok"] is False
    assert out["status"] == "expired"
