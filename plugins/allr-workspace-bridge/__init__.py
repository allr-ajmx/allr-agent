"""Allr workspace bridge (pure hermes_sdk plugin).

Exposes stable plugin HTTP routes under ``/plugins/allr-workspace-bridge/*``
so Allr's Tauri/WebView clients and browser-offload workspace apps can discover
runtime capabilities without patching Hermes' web server.
"""
from __future__ import annotations

import json
import os

from hermes_sdk import Plugin
from hermes_sdk.platform import RouteRequest, RouteResponse
from hermes_sdk.services import Services

PLUGIN_VERSION = "1.0.0"

plugin = Plugin()


def _json_response(payload: dict, status: int = 200) -> RouteResponse:
    return RouteResponse(status, json.dumps(payload), "application/json")


@plugin.http_route("GET", "/health")
async def health(_services: Services, _request: RouteRequest) -> RouteResponse:
    return _json_response({
        "ok": True,
        "plugin": "allr-workspace-bridge",
        "version": PLUGIN_VERSION,
    })


@plugin.http_route("GET", "/capabilities")
async def capabilities(_services: Services, _request: RouteRequest) -> RouteResponse:
    helix_enabled = bool((os.getenv("HELIX_URL") or "").strip() and (os.getenv("HELIX_TOKEN") or "").strip())
    return _json_response({
        "plugin": "allr-workspace-bridge",
        "version": PLUGIN_VERSION,
        "surfaces": {
            "browser_offload": True,
            "office_canvas": True,
            "helix_publish": helix_enabled,
        },
    })
