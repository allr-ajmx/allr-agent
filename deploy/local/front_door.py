"""Local single-origin front door for the Allr stack (mimics allr.os ingress).

  /plugins/*  -> Hermes gateway API server (SDK plugin routes, e.g. allr-workspace-bridge)
  /v1/*       -> Hermes gateway API server (OpenAI-compatible)
  everything  -> Hermes dashboard (/api/*, /api/ws, web UI)

Both upstreams share one bearer token, so clients use a single URL + token.
"""

import os

import aiohttp
from aiohttp import web

DASH = os.environ.get("ALLR_DASHBOARD_UPSTREAM", "http://127.0.0.1:9119")
API = os.environ.get("ALLR_API_UPSTREAM", "http://127.0.0.1:8742")
PORT = int(os.environ.get("ALLR_FRONT_PORT", "9500"))
HOST = os.environ.get("ALLR_FRONT_HOST", "127.0.0.1")
HOP = {"host", "connection", "keep-alive", "transfer-encoding", "upgrade",
       "proxy-connection", "te", "trailer", "content-length", "content-encoding"}
CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, X-Hermes-Session-Token",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
}


def upstream_for(path: str) -> str:
    return API if path.startswith(("/plugins/", "/v1/")) else DASH


_TOKEN_FILE = os.path.expanduser(os.environ.get("ALLR_TOKEN_FILE", "~/AllrLocal/token"))
try:
    INGRESS_TOKEN = open(_TOKEN_FILE, encoding="utf-8").read().strip()
except OSError:
    INGRESS_TOKEN = ""


def with_ingress_auth(request: web.Request, headers: dict, url: str) -> str:
    """Loopback-only ingress auth (stands in for Pomerium in prod): clients that send no
    credential get the stack token injected, so the app/portal need no pasted secret."""
    if not INGRESS_TOKEN:
        return url
    if "authorization" not in {k.lower() for k in headers}:
        headers["Authorization"] = f"Bearer {INGRESS_TOKEN}"
    if request.path == "/api/ws" and "token" not in request.query:
        url += ("&" if "?" in url else "?") + f"token={INGRESS_TOKEN}"
    return url


async def proxy(request: web.Request) -> web.StreamResponse:
    cors = {**CORS, "Access-Control-Allow-Origin": request.headers.get("Origin") or "*",
            "Access-Control-Allow-Credentials": "true", "Vary": "Origin"}
    if request.method == "OPTIONS":
        return web.Response(status=204, headers=cors)
    base = upstream_for(request.path)
    url = base + request.rel_url.raw_path_qs
    session: aiohttp.ClientSession = request.app["session"]
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP and k.lower() != "origin"}
    url = with_ingress_auth(request, headers, url)

    if request.headers.get("Upgrade", "").lower() == "websocket":
        ws_server = web.WebSocketResponse(protocols=request.headers.getall("Sec-WebSocket-Protocol", []) and
                                          [p.strip() for p in request.headers["Sec-WebSocket-Protocol"].split(",")])
        await ws_server.prepare(request)
        drop = {"sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"}
        wsh = {k: v for k, v in headers.items() if k.lower() not in drop}
        protos = [p.strip() for p in request.headers.get("Sec-WebSocket-Protocol", "").split(",") if p.strip()]
        async with session.ws_connect(url.replace("http", "ws", 1), headers=wsh, protocols=protos,
                                      max_msg_size=0) as ws_client:
            import asyncio

            async def c2s():
                async for msg in ws_server:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        await ws_client.send_str(msg.data)
                    elif msg.type == aiohttp.WSMsgType.BINARY:
                        await ws_client.send_bytes(msg.data)
                await ws_client.close()

            async def s2c():
                async for msg in ws_client:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        await ws_server.send_str(msg.data)
                    elif msg.type == aiohttp.WSMsgType.BINARY:
                        await ws_server.send_bytes(msg.data)
                await ws_server.close()

            await asyncio.gather(c2s(), s2c(), return_exceptions=True)
        return ws_server

    body = await request.read()
    async with session.request(request.method, url, headers=headers, data=body or None,
                               allow_redirects=False) as up:
        resp = web.StreamResponse(status=up.status)
        for k, v in up.headers.items():
            if (k.lower() not in HOP or k.lower() == "content-encoding") and not k.lower().startswith("access-control-"):
                resp.headers.add(k, v)
        resp.headers.update(cors)
        await resp.prepare(request)
        async for chunk in up.content.iter_any():
            await resp.write(chunk)
        await resp.write_eof()
        return resp


async def _startup(app: web.Application) -> None:
    app["session"] = aiohttp.ClientSession(auto_decompress=False, timeout=aiohttp.ClientTimeout(total=None))


async def _cleanup(app: web.Application) -> None:
    await app["session"].close()


def main() -> None:
    app = web.Application(client_max_size=512 * 1024 * 1024)
    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
    app.router.add_route("*", "/{tail:.*}", proxy)
    print(f"Allr front door on http://{HOST}:{PORT}  (dashboard={DASH}, api={API})", flush=True)
    web.run_app(app, host=HOST, port=PORT, print=None)


if __name__ == "__main__":
    main()
