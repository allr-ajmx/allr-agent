"""Allr local ingress (stands in for allr.os Caddy/Pomerium).

Listeners (comma-separated HOST:PORT lists; TLS when ALLR_TLS_CERT/KEY are set):
  ALLR_FRONT_BINDS   plain HTTP, loopback (desktop app / local dev)     default 127.0.0.1:9500
  ALLR_SITE_BINDS    HTTPS workspace site: static Allr Workspace build at /,
                     /api/* + /api/ws -> dashboard, /plugins/* + /v1/* -> API server
  ALLR_PORTAL_BINDS  HTTPS Hermes web portal -> gateway Webapp listener

Auth: requests from loopback with no credential get the stack token injected (local
convenience). Remote (NetBird) clients must present the bearer token themselves; the
web portal uses its own one-use-link sign-in.
"""

import asyncio
import ipaddress
import mimetypes
import os
import ssl
from pathlib import Path

import aiohttp
from aiohttp import web

DASH = os.environ.get("ALLR_DASHBOARD_UPSTREAM", "http://127.0.0.1:9119")
API = os.environ.get("ALLR_API_UPSTREAM", "http://127.0.0.1:8742")
WEBAPP = os.environ.get("ALLR_WEBAPP_UPSTREAM", "http://127.0.0.1:9320")
FRONT_BINDS = os.environ.get("ALLR_FRONT_BINDS", "127.0.0.1:9500")
SITE_BINDS = os.environ.get("ALLR_SITE_BINDS", "")
PORTAL_BINDS = os.environ.get("ALLR_PORTAL_BINDS", "")
_static = os.environ.get("ALLR_STATIC_ROOT", "")
STATIC_ROOT = Path(os.path.expanduser(_static)).resolve() if _static else None
TLS_CERT = os.environ.get("ALLR_TLS_CERT", "")
TLS_KEY = os.environ.get("ALLR_TLS_KEY", "")
TLS_CA = os.environ.get("ALLR_TLS_CA", "")

HOP = {"host", "connection", "keep-alive", "transfer-encoding", "upgrade",
       "proxy-connection", "te", "trailer", "content-length", "content-encoding"}
CORS = {
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, X-Hermes-Session-Token",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
}
API_PREFIXES = ("/api/", "/plugins/", "/v1/", "/health")

_TOKEN_FILE = os.path.expanduser(os.environ.get("ALLR_TOKEN_FILE", "~/AllrLocal/token"))
try:
    INGRESS_TOKEN = open(_TOKEN_FILE, encoding="utf-8").read().strip()
except OSError:
    INGRESS_TOKEN = ""


def _is_loopback(request: web.Request) -> bool:
    try:
        return ipaddress.ip_address((request.remote or "").split("%")[0]).is_loopback
    except ValueError:
        return False


def api_upstream(path: str) -> str:
    return API if path.startswith(("/plugins/", "/v1/")) else DASH


def with_ingress_auth(request: web.Request, headers: dict, url: str) -> str:
    """Loopback-only: inject the stack token when the client sent none."""
    if not INGRESS_TOKEN or not _is_loopback(request):
        return url
    if "authorization" not in {k.lower() for k in headers}:
        headers["Authorization"] = f"Bearer {INGRESS_TOKEN}"
    if request.path == "/api/ws" and "token" not in request.query:
        url += ("&" if "?" in url else "?") + f"token={INGRESS_TOKEN}"
    return url


async def _pump(src, dst) -> None:
    async for msg in src:
        if msg.type == aiohttp.WSMsgType.TEXT:
            await dst.send_str(msg.data)
        elif msg.type == aiohttp.WSMsgType.BINARY:
            await dst.send_bytes(msg.data)
        else:
            break
    await dst.close()


async def forward(request: web.Request, base: str, *, keep_origin: bool, inject_auth: bool) -> web.StreamResponse:
    cors = {**CORS, "Access-Control-Allow-Origin": request.headers.get("Origin") or "*",
            "Access-Control-Allow-Credentials": "true", "Vary": "Origin"}
    if request.method == "OPTIONS" and not keep_origin:
        return web.Response(status=204, headers=cors)
    url = base + request.rel_url.raw_path_qs
    session: aiohttp.ClientSession = request.app["session"]
    headers = {k: v for k, v in request.headers.items()
               if k.lower() not in HOP and (keep_origin or k.lower() != "origin")}
    headers["X-Forwarded-Proto"] = request.scheme
    headers["X-Forwarded-Host"] = request.host
    if keep_origin:
        # Portal: the Webapp validates Host/Origin against its public_url, so pass them through.
        headers["Host"] = request.host
    if inject_auth:
        url = with_ingress_auth(request, headers, url)

    if request.headers.get("Upgrade", "").lower() == "websocket":
        protos = [p.strip() for p in request.headers.get("Sec-WebSocket-Protocol", "").split(",") if p.strip()]
        drop = {"sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"}
        wsh = {k: v for k, v in headers.items() if k.lower() not in drop}
        try:
            upstream = await session.ws_connect(url.replace("http", "ws", 1), headers=wsh,
                                                protocols=protos, max_msg_size=0)
        except aiohttp.WSServerHandshakeError as exc:
            return web.Response(status=exc.status or 502, text="upstream websocket refused")
        ws_server = web.WebSocketResponse(protocols=[upstream.protocol] if upstream.protocol else ())
        await ws_server.prepare(request)
        async with upstream:
            await asyncio.gather(_pump(ws_server, upstream), _pump(upstream, ws_server), return_exceptions=True)
        return ws_server

    body = await request.read()
    async with session.request(request.method, url, headers=headers, data=body or None,
                               allow_redirects=False) as up:
        resp = web.StreamResponse(status=up.status)
        for k, v in up.headers.items():
            lk = k.lower()
            if (lk not in HOP or lk == "content-encoding") and (keep_origin or not lk.startswith("access-control-")):
                resp.headers.add(k, v)
        if not keep_origin:
            resp.headers.update(cors)
        await resp.prepare(request)
        async for chunk in up.content.iter_any():
            await resp.write(chunk)
        await resp.write_eof()
        return resp


async def serve_static(request: web.Request) -> web.StreamResponse:
    assert STATIC_ROOT is not None
    rel = request.path.lstrip("/") or "index.html"
    target = (STATIC_ROOT / rel).resolve()
    if target != STATIC_ROOT and STATIC_ROOT not in target.parents:
        raise web.HTTPForbidden()
    if not target.is_file():
        target = STATIC_ROOT / "index.html"  # SPA fallback
    immutable = request.path.startswith("/assets/")
    ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    return web.FileResponse(target, headers={
        "Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache",
        "Content-Type": ctype,
    })


async def front_handler(request: web.Request) -> web.StreamResponse:
    return await forward(request, api_upstream(request.path), keep_origin=False, inject_auth=True)


async def site_handler(request: web.Request) -> web.StreamResponse:
    if request.path == "/server/ca.crt" and TLS_CA:
        return web.FileResponse(TLS_CA, headers={"Content-Type": "application/x-x509-ca-cert",
                                                 "Content-Disposition": 'attachment; filename="allr-local-ca.crt"'})
    if STATIC_ROOT is not None and not request.path.startswith(API_PREFIXES):
        return await serve_static(request)
    return await forward(request, api_upstream(request.path), keep_origin=False, inject_auth=True)


async def portal_handler(request: web.Request) -> web.StreamResponse:
    return await forward(request, WEBAPP, keep_origin=True, inject_auth=False)


def _app(handler) -> web.Application:
    app = web.Application(client_max_size=512 * 1024 * 1024)

    async def _startup(a):
        a["session"] = aiohttp.ClientSession(auto_decompress=False, timeout=aiohttp.ClientTimeout(total=None))

    async def _cleanup(a):
        await a["session"].close()

    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
    app.router.add_route("*", "/{tail:.*}", handler)
    return app


def _binds(spec: str) -> list[tuple[str, int]]:
    out = []
    for item in filter(None, (s.strip() for s in spec.split(","))):
        host, _, port = item.rpartition(":")
        out.append((host, int(port)))
    return out


async def _bind_with_retry(runner, host, port, ssl_ctx, label):
    """The NetBird interface may come up after us: keep retrying the bind."""
    for attempt in range(120):
        try:
            await web.TCPSite(runner, host, port, ssl_context=ssl_ctx).start()
            print(f"{label}: {'https' if ssl_ctx else 'http'}://{host}:{port}", flush=True)
            return
        except OSError as exc:
            if attempt == 0:
                print(f"{label}: waiting to bind {host}:{port} ({exc})", flush=True)
            await asyncio.sleep(5)
    print(f"{label}: gave up binding {host}:{port}", flush=True)


async def main() -> None:
    ssl_ctx = None
    if TLS_CERT and TLS_KEY:
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ssl_ctx.load_cert_chain(TLS_CERT, TLS_KEY)
    plan = [("front", front_handler, FRONT_BINDS, None)]
    if SITE_BINDS:
        plan.append(("site", site_handler, SITE_BINDS, ssl_ctx))
    if PORTAL_BINDS:
        plan.append(("portal", portal_handler, PORTAL_BINDS, ssl_ctx))
    for label, handler, spec, ctx in plan:
        runner = web.AppRunner(_app(handler))
        await runner.setup()
        for host, port in _binds(spec):
            asyncio.create_task(_bind_with_retry(runner, host, port, ctx, label))
    print(f"upstreams: dashboard={DASH} api={API} webapp={WEBAPP} static={STATIC_ROOT}", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
