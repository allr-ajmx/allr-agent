"""E2E smoke: front door -> dashboard /api/ws JSON-RPC -> real agent turn (Gemini)."""
import asyncio
import json
import pathlib
import sys

import aiohttp

TOKEN = pathlib.Path.home().joinpath("AllrLocal/token").read_text().strip()
BASE = "http://127.0.0.1:9500"
PROMPT = sys.argv[1] if len(sys.argv) > 1 else "Reply with exactly: ALLR STACK ONLINE"


async def main():
    async with aiohttp.ClientSession() as s:
        async with s.get(f"{BASE}/api/status", headers={"Authorization": f"Bearer {TOKEN}"}) as r:
            st = await r.json()
            print("status", r.status, "gateway_state", st.get("gateway_state"))
        url = BASE.replace("http", "ws", 1) + f"/api/ws?token={TOKEN}"
        async with s.ws_connect(url) as ws:
            nid = 0

            async def call(method, params):
                nonlocal nid
                nid += 1
                await ws.send_str(json.dumps({"jsonrpc": "2.0", "id": nid, "method": method, "params": params}))
                return nid

            cid = await call("session.create", {})
            sid = None
            text = ""
            deadline = asyncio.get_event_loop().time() + 150
            while asyncio.get_event_loop().time() < deadline:
                msg = await ws.receive(timeout=150)
                if msg.type != aiohttp.WSMsgType.TEXT:
                    print("ws", msg.type)
                    break
                f = json.loads(msg.data)
                if f.get("id") == cid:
                    if "error" in f:
                        print("create error", f["error"])
                        return
                    sid = f["result"].get("session_id")
                    print("session", sid)
                    await call("prompt.submit", {"session_id": sid,
                                                 "text": PROMPT})
                    continue
                if "error" in f:
                    print("rpc error", f["error"])
                p = f.get("params") or {}
                t = p.get("type")
                if t == "message.delta":
                    text += (p.get("payload") or {}).get("text", "")
                elif t == "message.complete":
                    pl = p.get("payload") or {}
                    print("complete status", pl.get("status"), "| text:", (pl.get("text") or text)[:200])
                    return
                elif t and t.startswith("tool."):
                    pl = p.get("payload") or {}
                    print(t, pl.get("name") or pl.get("tool_name"), str(pl.get("preview") or pl.get("summary") or "")[:160])
                elif t in ("error",):
                    print("event error", p)
            print("timeout; partial:", text[:200])


asyncio.run(main())
