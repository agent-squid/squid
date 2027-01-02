"""Direct paired browsers only. Bridge binary RFB traffic to a local VNC server."""
import asyncio
import secrets
import sqlite3
import struct
import sys
from collections import deque
from contextlib import suppress

from fastapi import WebSocket, WebSocketDisconnect

from . import config, instance_auth
from .desktop_scale import DesktopScale


def enabled():
    return config.linux_desktop_enabled() or (
        sys.platform == "darwin" and config._cfg.get("server", {}).get("desktop_control", True) is True
    )


_PROTOCOL = "squid-vnc-v1"
_SCALED = "squid-vnc-v2"
_GRACE = 30 * 60
_streams = {}


class _Stream:
    """Keep the RFB byte stream aligned with the surviving browser decoder."""

    def __init__(self, owner, reader, writer, reloadable):
        self.owner, self.reader, self.writer = owner, reader, writer
        self.token = secrets.token_urlsafe(32)
        self.pending = deque()
        self.acked = 0
        self.space = asyncio.Event()
        self.deadline = None
        self.monitor = None

        # Only the reload-capable client negotiates independent rectangles.
        self.reloadable = reloadable
        self.scalable = False
        self.scaler = None
        self.size = None
        self.offset = self.base = 0
        self.tail = deque()
        self.replay = deque()

    def record(self, data):
        self.pending.append(data)
        if not self.reloadable:
            return
        self.tail.append(data)
        self.offset += len(data)
        # A large unfinished update can exceed the transport ACK window.
        # Drop reload support until the decoder reports another safe boundary.
        while self.offset - self.base > 32 * 1024 * 1024:
            self.base += len(self.tail.popleft())
            self.size = None

    def checkpoint(self, text):
        fields = text.split()
        if len(fields) != 4 or any(not v.isascii() or not v.isdecimal() or len(v) > 16 for v in fields[1:]):
            return False
        offset, width, height = map(int, fields[1:])
        if offset > self.offset or not (0 < width <= 65535 and 0 < height <= 65535):
            return False
        if offset < self.base:
            return True
        while self.base < offset:
            chunk = self.tail.popleft()
            used = min(offset - self.base, len(chunk))
            self.base += used
            if used < len(chunk):
                self.tail.appendleft(chunk[used:])
        self.size = width, height
        return True

    def restart_decoder(self):
        # Bootstrap a fresh viewer at ServerInit, then finish any partial
        # message before the response to its non-incremental screen request.
        _streams.pop(self.token)
        self.token = secrets.token_urlsafe(32)
        self.deadline = None
        self.pending.clear()
        self.acked = self.offset = self.base = 0
        header = struct.pack(">HHBBBBHHHBBB3xI", *self.size, 32, 24, 0, 1, 255, 255, 255, 0, 8, 16, 0)
        self.replay = deque([header, *self.tail, *self.replay])
        self.tail.clear()
        self.size = None

    def acknowledge(self, count):
        if not self.acked <= count <= self.acked + len(self.pending):
            return False
        while self.acked < count:
            self.pending.popleft()
            self.acked += 1
        self.space.set()
        return True

    def discard_detached_siblings(self):
        # A later open must never fall back to an older Mac login. Keep
        # other live tabs and other paired browsers independent.
        for other in list(_streams.values()):
            if other is not self and other.owner == self.owner and other.deadline is not None:
                other.close()

    def close(self):
        _streams.pop(self.token, None)
        if self.monitor and self.monitor is not asyncio.current_task():
            self.monitor.cancel()
        self.monitor = None
        self.writer.close()

    async def watch(self):
        try:
            while enabled() and await asyncio.to_thread(instance_auth.instance_credentials().session_active, self.owner):
                if self.reader.at_eof() or (self.deadline is not None and asyncio.get_running_loop().time() >= self.deadline):
                    break
                await asyncio.sleep(1)
        except sqlite3.Error:
            pass
        finally:
            if self.monitor:
                self.close()
        return 1008


async def serve(ws: WebSocket):
    session = await asyncio.to_thread(instance_auth.browser_session, ws)
    if (not enabled() or not session or ws.query_params or
            not ws.headers.get("origin") or ws.headers["origin"] != instance_auth.browser_origin(ws)):
        await ws.close(code=1008)
        return

    offered = ws.scope.get("subprotocols", ())
    scalable = _SCALED in offered
    resumable = scalable or _PROTOCOL in offered
    await ws.accept(subprotocol=_SCALED if scalable else _PROTOCOL if resumable else None)
    stream = None
    restoring = False
    hello = None
    if resumable:
        try:
            message = await asyncio.wait_for(ws.receive(), 10)
        except asyncio.TimeoutError:
            return await ws.close(code=1008)
        if message["type"] == "websocket.disconnect":
            return
        hello = message.get("text")
        if hello is None:
            return await ws.close(code=1003)
        # Pairing can be revoked while waiting for the initial message.
        if not enabled() or await asyncio.to_thread(instance_auth.browser_session, ws) != session:
            return await ws.close(code=1008)
        if hello == "open":
            now = asyncio.get_running_loop().time()
            candidates = (s for s in _streams.values() if s.owner == session and s.size and s.scalable == scalable
                          and s.deadline is not None and s.deadline > now and not s.reader.at_eof())
            stream = max(candidates, key=lambda s: s.deadline, default=None)
            if stream:
                stream.restart_decoder()
                restoring = True
        elif hello != "new":
            token, _, count = hello.partition(" ")
            stream = _streams.get(token)
            if (not stream or stream.owner != session or stream.scalable != scalable or not count.isascii()
                    or not count.isdecimal() or len(count) > 16):
                return await ws.close(code=1008)
            if stream.deadline is None:
                return await ws.close(code=4009)
            if asyncio.get_running_loop().time() >= stream.deadline or not stream.acknowledge(int(count)):
                return await ws.close(code=1008)
            stream.deadline = None
    if stream is None:
        try:
            port = 5901 if config.linux_desktop_enabled() else 5900
            reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 5)
        except (OSError, asyncio.TimeoutError):
            await ws.close(code=4503, reason="Local VNC server unavailable")
            return
        stream = _Stream(session, reader, writer, hello == "open")
        stream.scalable = scalable
        stream.monitor = asyncio.create_task(stream.watch())

    meter = None
    if resumable and "squid-stats-v1" in offered and "squid.vnc_meter" in ws.scope:
        meter = ws.scope["squid.vnc_meter"]()

    def reading():
        return f"wire {meter.total} {int(asyncio.get_running_loop().time() * 1000)}"

    async def to_mac():
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                return 4000 if message.get("code") == 4000 else 1006
            data = message.get("bytes")
            if data is None:
                text = message.get("text", "")
                if not resumable:
                    return 1003
                if text == "ready":
                    _streams[stream.token] = stream
                elif meter and text == "wire":
                    await ws.send_text(reading())
                elif scalable and text in ("scale 1", "scale 2", "scale 3", "scale 4"):
                    if stream.scaler is None:
                        stream.scaler = DesktopScale()
                    stream.scaler.factor = int(text[-1])
                elif stream.reloadable and text.startswith("frame "):
                    if not stream.checkpoint(text):
                        return 1003
                elif text == "detach":
                    return 1006
                elif text == "stop":
                    return 4000
                elif not (len(text) <= 16 and text.isascii() and text.isdecimal()
                          and stream.acknowledge(int(text))):
                    return 1003
                continue
            stream.writer.write(data)
            await stream.writer.drain()

    async def to_browser():
        try:
            if resumable:
                if meter:
                    await ws.send_text(reading())
                await ws.send_text(stream.token)
                for data in tuple(stream.pending):
                    await ws.send_bytes(data)
                await ws.send_text("restore" if restoring else "live")
            while True:
                # Backpressure limits retained screen data to 4 MiB per session.
                if len(stream.pending) >= 64:
                    stream.space.clear()
                    await stream.space.wait()
                if stream.replay:
                    data = stream.replay.popleft()
                else:
                    data = await stream.reader.read(65536)
                    if data and stream.scaler:
                        data = stream.scaler.feed(data)
                        if not data:
                            continue
                        if len(data) > 65536:
                            stream.replay.extend(data[i:i+65536] for i in range(65536, len(data), 65536))
                            data = data[:65536]
                if not data:
                    return 1000
                if resumable:
                    stream.record(data)
                await ws.send_bytes(data)
        except (WebSocketDisconnect, OSError):
            return 1000 if stream.reader.exception() else 1006

    tasks = [asyncio.create_task(fn()) for fn in (to_mac, to_browser)]
    code = 1011
    try:
        done, _ = await asyncio.wait([stream.monitor, *tasks], return_when=asyncio.FIRST_COMPLETED)
        results = [task.result() for task in done]
        code = 4000 if 4000 in results else min(results)
    except (OSError, WebSocketDisconnect):
        pass
    finally:
        for task in tasks:
            task.cancel()
        if code in (1006, 4000) and stream.token in _streams:
            stream.discard_detached_siblings()
        if code == 4000:
            code = 1000
        if code == 1006 and stream.token in _streams:
            stream.deadline = asyncio.get_running_loop().time() + _GRACE
        else:
            stream.close()
        await asyncio.gather(*tasks, return_exceptions=True)
        with suppress(RuntimeError, WebSocketDisconnect, OSError):
            await ws.close(code=1011 if code == 1006 else code)


def display_layout():
    """Core Graphics uses top-left coordinates, including negative monitor origins."""
    if sys.platform != "darwin":
        return []
    import ctypes as ct

    class Rect(ct.Structure):
        _fields_ = [(key, ct.c_double) for key in ("x", "y", "width", "height")]

    cg = ct.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cg.CGDisplayBounds.restype = Rect
    cg.CGDisplayCopyDisplayMode.restype = ct.c_void_p
    cg.CGDisplayModeGetPixelWidth.restype = ct.c_size_t
    cg.CGDisplayModeGetWidth.restype = ct.c_size_t
    cg.CGDisplayModeRelease.restype = None
    ids = (ct.c_uint32 * 32)()
    count = ct.c_uint32()
    # Screen Sharing can start before sleeping displays become active.
    if cg.CGGetOnlineDisplayList(len(ids), ids, ct.byref(count)):
        return []
    displays = []
    for display in ids[:count.value]:
        # Mirrored followers share their source's framebuffer.
        if cg.CGDisplayMirrorsDisplay(display):
            continue
        bounds = cg.CGDisplayBounds(display)
        if not bounds.width or not bounds.height:
            continue
        mode = ct.c_void_p(cg.CGDisplayCopyDisplayMode(display))
        scale = 1
        if mode:
            try:
                scale = cg.CGDisplayModeGetPixelWidth(mode) / max(1, cg.CGDisplayModeGetWidth(mode))
            finally:
                cg.CGDisplayModeRelease(mode)
        displays.append(dict(id=str(display), builtin=bool(cg.CGDisplayIsBuiltin(display)),
                             x=bounds.x, y=bounds.y, width=bounds.width, height=bounds.height,
                             scale=scale))
    return displays
