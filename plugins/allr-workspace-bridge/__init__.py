"""Allr workspace bridge & bidirectional compute-offload hub (pure hermes_sdk plugin).

Exposes:
- HTTP routes under ``/plugins/allr-workspace-bridge/*`` for connected Allr
  Workspace clients (Tauri desktop/mobile + Browser) to register on-device
  compute capabilities, claim queued jobs, and post results back.
- Hermes SDK agent tools (``workspace_offload_status``, ``workspace_offload_run``,
  ``workspace_office_op``, ``workspace_canvas_op``) so the LLM can offload heavy
  Office (``mjx-ooxml``), CSV, and Infinite Canvas (``Quickdraw``) operations to
  the user's own hardware instead of burning remote container CPU.
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from hermes_sdk import Plugin, ToolCall
from hermes_sdk.platform import RouteRequest, RouteResponse
from hermes_sdk.services import Services

PLUGIN_VERSION = "2.0.0"
_CLIENT_STALE_SECONDS = 120.0
_MAX_RETAINED_JOBS = 200

plugin = Plugin()


@dataclass
class OffloadClient:
    client_id: str
    runtime: str
    os: str = ""
    arch: str = ""
    capabilities: dict[str, Any] = field(default_factory=dict)
    registered_at: float = field(default_factory=time.time)
    last_seen: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "client_id": self.client_id,
            "runtime": self.runtime,
            "os": self.os,
            "arch": self.arch,
            "capabilities": dict(self.capabilities),
            "last_seen_age_s": round(max(0.0, time.time() - self.last_seen), 2),
        }


@dataclass
class OffloadJob:
    job_id: str
    kind: str
    payload: dict[str, Any]
    target_client_id: str = ""
    claimed_by: str = ""
    status: str = "queued"  # queued | running | completed | failed | expired
    result: Any = None
    error: str = ""
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    done_event: threading.Event = field(default_factory=threading.Event, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "kind": self.kind,
            "payload": self.payload,
            "target_client_id": self.target_client_id,
            "claimed_by": self.claimed_by,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "created_at": self.created_at,
            "finished_at": self.finished_at,
        }


class OffloadHub:
    """Thread-safe in-memory coordinator between agent tool calls and client workers."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: dict[str, OffloadClient] = {}
        self._jobs: dict[str, OffloadJob] = {}
        self._job_order: list[str] = []

    def reset(self) -> None:
        with self._lock:
            self._clients.clear()
            self._jobs.clear()
            self._job_order.clear()

    def register_client(
        self,
        *,
        client_id: str,
        runtime: str,
        os_name: str = "",
        arch: str = "",
        capabilities: dict[str, Any] | None = None,
    ) -> OffloadClient:
        now = time.time()
        with self._lock:
            existing = self._clients.get(client_id)
            client = OffloadClient(
                client_id=client_id,
                runtime=runtime or "browser-worker",
                os=os_name,
                arch=arch,
                capabilities=dict(capabilities or {}),
                registered_at=existing.registered_at if existing else now,
                last_seen=now,
            )
            self._clients[client_id] = client
            return client

    def active_clients(self, stale_after: float = _CLIENT_STALE_SECONDS) -> list[OffloadClient]:
        cutoff = time.time() - stale_after
        with self._lock:
            stale = [cid for cid, c in self._clients.items() if c.last_seen < cutoff]
            for cid in stale:
                self._clients.pop(cid, None)
            return list(self._clients.values())

    def enqueue(
        self,
        *,
        kind: str,
        payload: dict[str, Any],
        target_client_id: str = "",
    ) -> OffloadJob:
        job = OffloadJob(
            job_id=f"job_{uuid.uuid4().hex[:12]}",
            kind=kind,
            payload=payload,
            target_client_id=target_client_id,
        )
        with self._lock:
            self._jobs[job.job_id] = job
            self._job_order.append(job.job_id)
            while len(self._job_order) > _MAX_RETAINED_JOBS:
                oldest = self._job_order.pop(0)
                if oldest != job.job_id:
                    self._jobs.pop(oldest, None)
        return job

    def claim_next(self, client_id: str) -> OffloadJob | None:
        now = time.time()
        with self._lock:
            if client_id in self._clients:
                self._clients[client_id].last_seen = now
            for jid in self._job_order:
                job = self._jobs.get(jid)
                if job is None or job.status != "queued":
                    continue
                if job.target_client_id and job.target_client_id != client_id:
                    continue
                job.status = "running"
                job.claimed_by = client_id
                return job
        return None

    def complete(
        self,
        job_id: str,
        *,
        ok: bool,
        result: Any = None,
        error: str = "",
    ) -> OffloadJob | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            job.status = "completed" if ok else "failed"
            job.result = result
            job.error = error
            job.finished_at = time.time()
            job.done_event.set()
            return job

    def get_job(self, job_id: str) -> OffloadJob | None:
        with self._lock:
            return self._jobs.get(job_id)

    def dispatch_and_wait(
        self,
        *,
        kind: str,
        payload: dict[str, Any],
        client_id: str = "",
        timeout_seconds: float = 30.0,
    ) -> dict[str, Any]:
        clients = self.active_clients()
        if not clients:
            return {
                "ok": False,
                "error": "no_offload_client_connected",
                "hint": "Connect Allr Workspace (desktop, mobile, or browser) to execute client-side compute offload.",
            }
        if client_id and all(c.client_id != client_id for c in clients):
            return {
                "ok": False,
                "error": f"client_not_connected: {client_id}",
                "connected_clients": [c.client_id for c in clients],
            }

        job = self.enqueue(kind=kind, payload=payload, target_client_id=client_id)
        clamped_timeout = max(0.1, min(float(timeout_seconds), 120.0))
        finished = job.done_event.wait(timeout=clamped_timeout)
        if not finished:
            with self._lock:
                if job.status in ("queued", "running"):
                    job.status = "expired"
                    job.error = f"timed out after {clamped_timeout}s waiting for workspace client"
                    job.finished_at = time.time()
            return {"ok": False, "job_id": job.job_id, "status": job.status, "error": job.error}

        return {
            "ok": job.status == "completed",
            "job_id": job.job_id,
            "status": job.status,
            "claimed_by": job.claimed_by,
            "result": job.result,
            "error": job.error or None,
        }

    def status_summary(self) -> dict[str, Any]:
        clients = self.active_clients()
        with self._lock:
            counts: dict[str, int] = {}
            for job in self._jobs.values():
                counts[job.status] = counts.get(job.status, 0) + 1
        return {
            "connected_count": len(clients),
            "clients": [c.to_dict() for c in clients],
            "jobs_by_status": counts,
        }


HUB = OffloadHub()


def _json_response(payload: dict[str, Any], status: int = 200) -> RouteResponse:
    return RouteResponse(status, json.dumps(payload), "application/json")


def _parse_body(request: RouteRequest) -> tuple[dict[str, Any] | None, RouteResponse | None]:
    if not request.body:
        return {}, None
    try:
        parsed = json.loads(request.body.decode("utf-8"))
    except Exception as exc:
        return None, _json_response({"error": f"invalid JSON body: {exc}"}, status=400)
    if not isinstance(parsed, dict):
        return None, _json_response({"error": "JSON body must be an object"}, status=400)
    return parsed, None


# ── HTTP Routes (/plugins/allr-workspace-bridge/*) ─────────────────────────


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
        "offload": HUB.status_summary(),
    })


@plugin.http_route("POST", "/offload/register")
async def offload_register(_services: Services, request: RouteRequest) -> RouteResponse:
    body, err = _parse_body(request)
    if err is not None:
        return err
    assert body is not None
    client_id = str(body.get("client_id") or "").strip() or f"ws_{uuid.uuid4().hex[:8]}"
    runtime = str(body.get("runtime") or "browser-worker").strip()
    client = HUB.register_client(
        client_id=client_id,
        runtime=runtime,
        os_name=str(body.get("os") or ""),
        arch=str(body.get("arch") or ""),
        capabilities=body.get("capabilities") if isinstance(body.get("capabilities"), dict) else {},
    )
    return _json_response({"ok": True, "client": client.to_dict()})


@plugin.http_route("GET", "/offload/clients")
async def offload_clients(_services: Services, _request: RouteRequest) -> RouteResponse:
    return _json_response(HUB.status_summary())


@plugin.http_route("POST", "/offload/jobs")
async def offload_create_job(_services: Services, request: RouteRequest) -> RouteResponse:
    body, err = _parse_body(request)
    if err is not None:
        return err
    assert body is not None
    kind = str(body.get("kind") or "").strip()
    if not kind:
        return _json_response({"error": "kind is required"}, status=400)
    payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}
    target = str(body.get("client_id") or "").strip()
    job = HUB.enqueue(kind=kind, payload=payload, target_client_id=target)
    return _json_response({"ok": True, "job": job.to_dict()}, status=201)


@plugin.http_route("GET", "/offload/jobs/next")
async def offload_next_job(_services: Services, request: RouteRequest) -> RouteResponse:
    client_id = str(request.query.get("client_id") or "").strip()
    if not client_id:
        return _json_response({"error": "client_id query param required"}, status=400)
    job = HUB.claim_next(client_id)
    return _json_response({"ok": True, "job": job.to_dict() if job else None})


@plugin.http_route("GET", "/offload/jobs/{job_id}")
async def offload_get_job(_services: Services, request: RouteRequest) -> RouteResponse:
    job = HUB.get_job(request.params.get("job_id", ""))
    if job is None:
        return _json_response({"error": "job not found"}, status=404)
    return _json_response({"ok": True, "job": job.to_dict()})


@plugin.http_route("POST", "/offload/jobs/{job_id}/result")
async def offload_post_result(_services: Services, request: RouteRequest) -> RouteResponse:
    body, err = _parse_body(request)
    if err is not None:
        return err
    assert body is not None
    job_id = request.params.get("job_id", "")
    ok = bool(body.get("ok", True))
    job = HUB.complete(
        job_id,
        ok=ok,
        result=body.get("result"),
        error=str(body.get("error") or ""),
    )
    if job is None:
        return _json_response({"error": "job not found"}, status=404)
    return _json_response({"ok": True, "job": job.to_dict()})


# ── Hermes SDK Agent Tools ─────────────────────────────────────────────────


@plugin.tool(
    toolset="allr-workspace",
    summary="Check connected Allr Workspace client runtimes and on-device offload capabilities.",
)
def workspace_offload_status(_call: ToolCall) -> str:
    """Return connected Allr Workspace clients (Tauri Rust / Browser WebWorker) and offload job counts."""
    return json.dumps(HUB.status_summary())


@plugin.tool(
    toolset="allr-workspace",
    summary="Dispatch a compute job to the user's connected Allr Workspace client and wait for the result.",
)
def workspace_offload_run(
    _call: ToolCall,
    kind: str,
    payload_json: str = "{}",
    client_id: str = "",
    timeout_seconds: float = 30.0,
) -> str:
    """Offload a compute job (office.*, csv.*, canvas.*) to the user's connected device instead of running on the server."""
    try:
        payload = json.loads(payload_json) if payload_json.strip() else {}
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"invalid payload_json: {exc}"})
    if not isinstance(payload, dict):
        return json.dumps({"ok": False, "error": "payload_json must decode to a JSON object"})
    return json.dumps(
        HUB.dispatch_and_wait(
            kind=kind,
            payload=payload,
            client_id=client_id,
            timeout_seconds=timeout_seconds,
        )
    )


@plugin.tool(
    toolset="allr-workspace",
    summary="Create, inspect, or edit Word/Excel/PowerPoint files via the user's on-device mjx-ooxml engine.",
)
def workspace_office_op(
    _call: ToolCall,
    operation: str,
    format: str = "pptx",
    payload_json: str = "{}",
    timeout_seconds: float = 30.0,
) -> str:
    """Run an Office operation on the user's device via the native mjx-ooxml engine.

    operation: "create_deck" | "create_document" | "create_workbook" | "inspect".
    payload_json:
      create_deck:     {"slides": [{"title": str, "body": str}], "filename"?: str}
      create_document: {"paragraphs": [str], "filename"?: str}
      create_workbook: {"rows": [[str]], "sheet_name"?: str, "filename"?: str}
      inspect:         {"base64_bytes": str}
    Creation needs the desktop (Tauri) app; browser clients can only inspect.
    Returns {"ok", "result": {"filename", "byteLen", "summary", "base64Bytes", ...}}.
    """
    try:
        payload = json.loads(payload_json) if payload_json.strip() else {}
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"invalid payload_json: {exc}"})
    if not isinstance(payload, dict):
        return json.dumps({"ok": False, "error": "payload_json must decode to a JSON object"})
    return json.dumps(
        HUB.dispatch_and_wait(
            kind=f"office.{operation}",
            payload={"format": format, **payload},
            timeout_seconds=timeout_seconds,
        )
    )


@plugin.tool(
    toolset="allr-workspace",
    summary="Mutate or inspect the user's live Quickdraw infinite canvas (notes, shapes, text, snapshot, clear).",
)
def workspace_canvas_op(
    _call: ToolCall,
    operation: str = "apply_ops",
    payload_json: str = "{}",
    timeout_seconds: float = 30.0,
) -> str:
    """Run an operation on the user's live Quickdraw infinite canvas (shown in their Allr Workspace app).

    operation: "apply_ops" | "snapshot" | "clear".
    payload_json for apply_ops: {"ops": [...], "include_snapshot": false} where each op is one of
      {"op": "add_note", "text": str, "x"?: num, "y"?: num, "color"?: "yellow"|"blue"|"green"|"red"|"orange"|"violet"}
      {"op": "add_text", "text": str, "x"?: num, "y"?: num, "size"?: "s"|"m"|"l"|"xl", "color"?: str}
      {"op": "add_geo", "geo"?: "rectangle"|"ellipse"|"diamond"|"triangle", "label"?: str,
       "x"?: num, "y"?: num, "w"?: num, "h"?: num, "color"?: str, "fill"?: "none"|"semi"|"solid"}
      {"op": "remove", "ids": [str]}
    Example: payload_json='{"ops":[{"op":"add_note","text":"Hello","color":"yellow"}]}'.
    snapshot/clear take payload_json="{}". Returns {"ok", "result": {"applied", "createdIds", "shapeCount"}}.
    """
    try:
        payload = json.loads(payload_json) if payload_json.strip() else {}
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"invalid payload_json: {exc}"})
    if not isinstance(payload, dict):
        return json.dumps({"ok": False, "error": "payload_json must decode to a JSON object"})
    return json.dumps(
        HUB.dispatch_and_wait(
            kind=f"canvas.{operation}",
            payload=payload,
            timeout_seconds=timeout_seconds,
        )
    )
