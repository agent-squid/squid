"""Measure outgoing VNC payloads after WebSocket compression."""

from uvicorn.protocols.websockets.auto import AutoWebSocketsProtocol
from websockets.frames import Opcode

VNC_PATH = "/ws/desktop/vnc"


class _PayloadMeter:
    """Observe the final encoded frame without copying or retaining its data."""
    total = 0

    def encode(self, frame):
        if frame.opcode == Opcode.BINARY:
            self.total += len(frame.data)
        return frame

    def decode(self, frame, *, max_size=None):
        return frame


class SquidWebSocketProtocol(AutoWebSocketsProtocol):
    def _meter(self):
        # Called after the client hello, once extension negotiation is complete.
        conn = getattr(self, "conn", self)
        meter = _PayloadMeter()
        conn.extensions.append(meter)
        return meter

    async def run_asgi(self):
        if self.scope["path"] == VNC_PATH:
            self.scope["squid.vnc_meter"] = self._meter
        await super().run_asgi()
