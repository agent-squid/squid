"""Short-lived, single-port grants for opaque-origin preview frames."""
import asyncio
from contextvars import ContextVar
from dataclasses import dataclass, field
import inspect
import logging
import os
from pathlib import Path
import re
import secrets
import subprocess
import time
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request, Response, WebSocket
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from . import instance_auth
from .config import _cfg
from .memory import topic_memory_squid_config

router = APIRouter()

# HTTPX logs the full upstream URL, including any private query parameters.
_preview_request = ContextVar("local_preview_request", default=False)
logging.getLogger("httpx").addFilter(lambda record: not _preview_request.get())


@dataclass
class _Grant:
    owner: str
    base: str
    expires: float
    revoked: asyncio.Event = field(default_factory=asyncio.Event)


_grants: dict[str, _Grant] = {}
_TTL = 1800
_DEV = re.compile(r"^(node|python|ruby|php|deno|bun|vite|next|uvicorn|flask|hugo|java|go|http-server)", re.I)


def _listeners(topic):
    roots = [Path(p).expanduser().resolve() for p in
             (topic_memory_squid_config(topic).get("code_roots") or [])] if topic else []
    def lsof(*args):
        return subprocess.run(["lsof", "-nP", *args], capture_output=True, text=True,
                              errors="replace", timeout=4).stdout.splitlines()
    try:
        ports = {}
        pid = name = ""
        for line in lsof("-a", "-u", str(os.getuid()), "-iTCP", "-sTCP:LISTEN", "-Fpcn"):
            if line.startswith("p"):
                pid = line[1:]
            elif line.startswith("c"):
                name = line[1:]
            elif line.startswith("n") and _DEV.match(name):
                host, _, port = line[1:].rpartition(":")
                if host in {"*", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"} and port.isdigit():
                    if int(port) != _cfg["server"]["port"] and int(port) >= 1024:
                        ports[int(port)] = (pid, name, host == "[::1]")
        dirs = {}
        if ports:
            for line in lsof("-a", "-p", ",".join({p for p, _, _ in ports.values()}), "-d", "cwd", "-Fpn"):
                if line.startswith("p"):
                    pid = line[1:]
                elif line.startswith("n/"):
                    dirs[pid] = Path(line[1:])
        rows = []
        for port, (pid, name, ipv6) in ports.items():
            cwd = dirs.get(pid)
            match = bool(cwd and any(cwd.is_relative_to(root) for root in roots))
            rows.append(dict(port=port, name=cwd.name if cwd else name, topic=match, ipv6=ipv6))
        return sorted(rows, key=lambda row: (not row["topic"], row["port"]))
    except (OSError, subprocess.TimeoutExpired):
        return []


@router.get("/previews")
def listeners(topic: str = ""):
    return _listeners(topic)


@router.post("/previews/{port}")
async def open_preview(port: int, request: Request, ipv6: bool | None = None):
    server = request.scope.get("server")
    if not 1024 <= port <= 65535 or port == _cfg["server"]["port"] or (server and port == server[1]):
        raise HTTPException(400, "Choose a development server port")
    # Only localhost and manual port entry may try both address families.
    hosts = ("127.0.0.1", "::1")
    if ipv6 is not None:
        hosts = ("::1",) if ipv6 else ("127.0.0.1",)
    for host in hosts:
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 2)
            writer.close()
            break
        except (OSError, asyncio.TimeoutError):
            continue
    else:
        raise HTTPException(502, "Server unavailable")
    now = time.monotonic()
    for key, grant in list(_grants.items()):
        if grant.expires <= now:
            _grants.pop(key).revoked.set()
    if len(_grants) >= 128:
        raise HTTPException(429, "Too many previews")
    token = secrets.token_urlsafe(32)
    base = f"http://{'[::1]' if host == '::1' else host}:{port}"
    _grants[token] = _Grant(request.state.browser_session_id, base, now + _TTL)
    return {"prefix": f"/preview/{token}"}


@router.delete("/previews/{token}")
async def close_preview(token: str, request: Request):
    grant = _grants.get(token)
    if grant and grant.owner == request.state.browser_session_id:
        _grants.pop(token).revoked.set()
    return Response(status_code=204)


async def _active(token):
    grant = _grants.get(token)
    if not grant or grant.expires <= time.monotonic():
        return None
    active = await asyncio.to_thread(instance_auth.instance_credentials().session_active, grant.owner)
    if active and not grant.revoked.is_set() and grant.expires > time.monotonic():
        return grant
    return None


def _target(conn, token, base):
    raw = conn.scope["raw_path"].decode("ascii")
    prefix = f"/preview/{token}/"
    if not raw.startswith(prefix):
        raise ValueError
    return base + raw[len(prefix)-1:] + ("?" + conn.url.query if conn.url.query else "")


# Consume external URLs before looking for root-relative references. Otherwise
# query parameters like ?src=/image can send the bearer grant to a third party.
_ROOT = re.compile(
    r"""(?P<external>(?:https?:)?//[^\s"'<>]+)"""
    r"""|(?P<attr>(?<!\S)(?:src|href|poster|action)\s*=\s*["']?)"""
    r"""/(?!/)"""
    r"""|(?P<code>\.(?:src|href|poster|action)\s*=\s*["']|\burl\(\s*["']?|(?:\bfrom|\bimport|\bfetch)\s*\(?\s*["'])/(?!/)""",
    re.I,
)
_SRCSET = re.compile(r"""(?<!\S)(?:imagesrcset|srcset)\s*=\s*(["'])(.*?)\1""", re.I | re.S)
# A descriptor can end directly at the comma in minified markup. A comma
# inside a URL (including a data URL) must remain part of that URL.
_CANDIDATE = re.compile(r"(?:^\s*|,\s+|\s[0-9.]+[wx]\s*,)(?=/(?!/))")


def _rewrite(body, mime, prefix):
    def reference(match):
        if match["external"] or (match["attr"] and mime != "text/html"):
            return match[0]
        return match[0][:-1] + prefix + "/"

    body = _ROOT.sub(reference, body)
    if mime == "text/html":
        def srcset(match):
            urls = _CANDIDATE.sub(lambda m: m[0] + prefix, match[2])
            return match[0][:match.start(2) - match.start()] + urls + match[1]

        body = _SRCSET.sub(srcset, body)
        # Keep the frame opaque even if its URL is opened outside the viewer.
        shim = """<script>
window.WebSocket = class extends window.WebSocket {
  constructor(url, protocols) {
    const u = new URL(url, location.href);
    if (u.host === location.host || ['localhost','127.0.0.1','[::1]'].includes(u.hostname)) {
      u.hostname = location.hostname;
      u.port = location.port;
      u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (!u.pathname.startsWith('PREFIX/')) u.pathname = 'PREFIX' + u.pathname;
    }
    super(u, protocols);
  }
};
</script>""".replace("PREFIX", prefix)
        head = re.search(r"<head\b[^>]*>|<!doctype[^>]*>", body, re.I)
        pos = head.end() if head else 0
        body = body[:pos] + shim + body[pos:]
    return body.encode()


@router.get("/preview/{token}/{path:path}")
async def proxy(request: Request, token: str, path: str):
    grant = await _active(token)
    if not grant or "service-worker" in request.headers or request.headers.get("sec-fetch-dest") in {
        "serviceworker", "worker", "sharedworker", "document",
    }:
        return Response("Preview expired", 403)
    marker = _preview_request.set(True)
    try:
        # HTTPX read timeouts alone allow an endless trickle to hold the buffer.
        return await asyncio.wait_for(_fetch(request, token, grant), timeout=30)
    except asyncio.TimeoutError:
        return Response("Preview server timed out", 504)
    finally:
        _preview_request.reset(marker)


async def _fetch(request, token, grant):
    base = grant.base
    prefix = f"/preview/{token}"
    headers = {"Content-Security-Policy": "sandbox allow-scripts; frame-ancestors 'self'; worker-src 'none'; object-src 'none'",
               "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
               "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*"}
    try:
        target = _target(request, token, base)
        accept = {"accept": request.headers.get("accept", "*/*"), "accept-encoding": "identity"}
        async with httpx.AsyncClient(trust_env=False, timeout=10) as client:
            async with client.stream("GET", target, headers=accept) as upstream:
                if upstream.headers.get("content-encoding", "identity").lower() != "identity":
                    return Response("Unsupported preview encoding", 502)
                if upstream.is_redirect:
                    dest = urlsplit(urljoin(target, upstream.headers.get("location", "")))
                    if (dest.scheme, dest.netloc) != ("http", urlsplit(base).netloc):
                        return Response("External redirect blocked", 403)
                    headers["Location"] = prefix + dest._replace(
                        scheme="", netloc="", path=dest.path or "/"
                    ).geturl()
                    return Response(status_code=upstream.status_code, headers=headers)
                body = bytearray()
                async for chunk in upstream.aiter_bytes():
                    if grant.revoked.is_set() or time.monotonic() >= grant.expires:
                        return Response("Preview expired", 403)
                    if len(body) + len(chunk) > 32 * 1024 * 1024:
                        return Response("Preview asset too large", 413)
                    body.extend(chunk)
                if grant.revoked.is_set() or time.monotonic() >= grant.expires:
                    return Response("Preview expired", 403)
                mime = upstream.headers.get("content-type", "application/octet-stream").split(";")[0].lower()
                if mime in {"text/html", "text/css", "application/javascript", "text/javascript"}:
                    body = _rewrite(body.decode("utf-8", "replace"), mime, prefix)
                return Response(bytes(body), upstream.status_code, headers=headers, media_type=mime)
    except (httpx.HTTPError, ValueError):
        return Response("Preview server unavailable", 502)


class _LocalSocket(connect):
    def process_redirect(self, exc):
        # Never let an upstream redirect move the connection off loopback.
        return exc


@router.websocket("/preview/{token}/{path:path}")
async def socket(ws: WebSocket, token: str, path: str):
    grant = await _active(token)
    if not grant or ws.headers.get("origin") != "null":
        await ws.close()
        return
    try:
        options = {"proxy": None} if "proxy" in inspect.signature(connect).parameters else {}
        async with _LocalSocket(
            "ws" + _target(ws, token, grant.base)[4:], origin="null",
            subprotocols=ws.scope.get("subprotocols") or None, **options,
        ) as upstream:
            if not await _active(token):
                await ws.close()
                return
            await ws.accept(subprotocol=upstream.subprotocol)

            async def send():
                while True:
                    event = await ws.receive()
                    if event["type"] == "websocket.disconnect":
                        return
                    if grant.revoked.is_set() or time.monotonic() >= grant.expires:
                        return
                    await upstream.send(event.get("text") if event.get("text") is not None else event["bytes"])

            async def receive():
                async for msg in upstream:
                    if grant.revoked.is_set() or time.monotonic() >= grant.expires:
                        return
                    await (ws.send_text(msg) if isinstance(msg, str) else ws.send_bytes(msg))

            tasks = [asyncio.create_task(fn()) for fn in (send, receive, grant.revoked.wait)]
            try:
                while await _active(token):
                    done, _ = await asyncio.wait(
                        tasks, timeout=min(10, grant.expires - time.monotonic()),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if done:
                        break
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except (WebSocketException, OSError, ValueError, asyncio.TimeoutError):
        pass
    await ws.close()
