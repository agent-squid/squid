import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from agent import desktop_preview as preview
from agent import instance_auth
from tests.browser_client import PairedBrowserClient


@pytest.fixture
def app(monkeypatch):
    app = FastAPI()
    app.websocket("/ws/desktop/vnc")(preview.serve)
    monkeypatch.setattr(preview, "enabled", lambda: True)
    return app


def test_authorization(app, monkeypatch):
    with pytest.raises(WebSocketDisconnect):
        with TestClient(app).websocket_connect("/ws/desktop/vnc"):
            pytest.fail()
    client = PairedBrowserClient(app)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/desktop/vnc", headers={"origin": "https://other.test"}):
            pytest.fail()
    monkeypatch.setattr(preview, "enabled", lambda: False)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/desktop/vnc"):
            pytest.fail()


def test_control_defaults_on_for_mac_only(monkeypatch):
    settings = {}
    monkeypatch.setattr(preview.config, "_cfg", {"server": settings})
    monkeypatch.setattr(preview.sys, "platform", "darwin")
    assert preview.enabled()
    settings["desktop_control"] = False
    assert not preview.enabled()
    monkeypatch.setattr(preview.sys, "platform", "linux")
    settings.clear()
    assert not preview.enabled()
    settings["desktop_control"] = True
    assert preview.enabled()
    assert preview.display_layout() == []
    from agent import runners, context
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    env = runners._child_env()
    assert env["DISPLAY"] == ":1" and "WAYLAND_DISPLAY" not in env
    assert runners._child_env({"DISPLAY": ":2"})["DISPLAY"] == ":2"
    assert "--headed" in context.assemble_runtime()[0].content
    settings["desktop_control"] = False
    assert not preview.enabled()
    assert not context.assemble_runtime()
    assert runners._child_env()["WAYLAND_DISPLAY"] == "wayland-0"


@pytest.mark.parametrize("timeout,code", [(False, 1003), (True, 1008)])
def test_invalid_opening_message(app, monkeypatch, timeout, code):
    if timeout:
        receive = preview.WebSocket.receive

        async def expire(ws):
            message = await receive(ws)
            if message["type"] == "websocket.receive":
                raise asyncio.TimeoutError
            return message

        monkeypatch.setattr(preview.WebSocket, "receive", expire)
    with PairedBrowserClient(app) as client:
        with client.websocket_connect("/ws/desktop/vnc", subprotocols=[preview._PROTOCOL]) as ws:
            ws.send_bytes(b"open")
            assert ws.receive()["code"] == code


def test_missing_vnc_server(app, monkeypatch):
    async def refused(host, port):
        raise ConnectionRefusedError()

    monkeypatch.setattr(asyncio, "open_connection", refused)
    with PairedBrowserClient(app) as client:
        with client.websocket_connect("/ws/desktop/vnc") as ws:
            assert ws.receive()["code"] == 4503


def test_no_remote_target(app):
    with PairedBrowserClient(app) as client, pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/desktop/vnc?host=other"):
            pytest.fail()


@pytest.mark.parametrize("end,code", [("text", 1003), ("revoke", 1008), ("eof", 1000)])
@pytest.mark.parametrize("platform,port_expected", [("darwin", 5900), ("linux", 5901)])
def test_vnc_bridge(app, monkeypatch, end, code, platform, port_expected):
    monkeypatch.setattr(preview.sys, "platform", platform)
    monkeypatch.setattr(preview.config, "_cfg", {"server": {"desktop_control": True}})
    active = True
    monkeypatch.setattr(instance_auth.InstanceCredentials, "session_active", lambda *_: active)

    class LocalScreen:
        closed = False

        def write(self, data):
            assert data == b"client"
            self.reader.feed_data(b"reply")
            if end == "eof":
                self.reader.feed_eof()

        async def drain(self):
            pass

        def close(self):
            self.closed = True

        async def wait_closed(self):
            pass

    screen = LocalScreen()

    async def connect(host, port):
        assert (host, port) == ("127.0.0.1", port_expected)
        screen.reader = asyncio.StreamReader()
        screen.reader.feed_data(b"RFB 003.008\n")
        return screen.reader, screen

    monkeypatch.setattr(asyncio, "open_connection", connect)
    with PairedBrowserClient(app) as client:
        with client.websocket_connect("/ws/desktop/vnc") as ws:
            assert ws.receive_bytes() == b"RFB 003.008\n"
            ws.send_bytes(b"client")
            assert ws.receive_bytes() == b"reply"
            if end == "text":
                ws.send_text("wrong protocol")
            if end == "revoke":
                active = False
            assert ws.receive()["code"] == code
    assert screen.closed


def test_sleeping_displays_and_mirrored_follower(monkeypatch):
    from unittest.mock import Mock

    monkeypatch.setattr(preview.sys, "platform", "darwin")
    cg = Mock()
    cg.CGGetActiveDisplayList.return_value = 0

    def online(limit, ids, count):
        ids[:3] = [1, 5, 6]
        count._obj.value = 3
        return 0

    cg.CGGetOnlineDisplayList.side_effect = online
    cg.CGDisplayMirrorsDisplay.side_effect = lambda display: 5 if display == 6 else 0
    cg.CGDisplayIsBuiltin.side_effect = lambda display: display == 1
    cg.CGDisplayCopyDisplayMode.return_value = None
    cg.CGDisplayBounds.side_effect = lambda display: cg.CGDisplayBounds.restype(
        *((0, 0, 2056, 1329) if display == 1 else (-269, -1440, 2560, 1440))
    )
    monkeypatch.setattr("ctypes.CDLL", lambda path: cg)
    displays = preview.display_layout()
    assert [(d["id"], d["builtin"], d["y"]) for d in displays] == [
        ("1", True, 0), ("5", False, -1440),
    ]


@pytest.mark.parametrize("end", ["stop", "expire", "revoke"])
def test_resume_same_decoder(app, monkeypatch, end):
    from unittest.mock import AsyncMock, Mock

    active = True
    monkeypatch.setattr(instance_auth.InstanceCredentials, "session_active", lambda *_: active)
    writer = Mock(drain=AsyncMock())

    async def connect(*args):
        reader = asyncio.StreamReader()
        reader.feed_data(b"first")
        writer.write.side_effect = lambda data: reader.feed_data(b"next")
        return reader, writer

    dial = AsyncMock(side_effect=connect)
    monkeypatch.setattr(asyncio, "open_connection", dial)
    path = "/ws/desktop/vnc"
    options = {"subprotocols": [preview._PROTOCOL]}
    with PairedBrowserClient(app) as client:
        with client.websocket_connect(path, **options) as ws:
            ws.send_text("new")
            token = ws.receive_text()
            assert ws.receive_text() == "live"
            assert ws.receive_bytes() == b"first"
            ws.send_text("ready")
            ws.send_bytes(b"input")
            assert ws.receive_bytes() == b"next"
            ws.close(1006)
            client.portal.call(asyncio.sleep, 0.02)
        assert not writer.close.called
        with PairedBrowserClient(app) as other, other.websocket_connect(path, **options) as ws:
            ws.send_text(token + " 1")
            assert ws.receive()["code"] == 1008
        if end == "stop":
            with client.websocket_connect(path, **options) as ws:
                ws.send_text(token + " 1")
                assert ws.receive_text() == token
                assert ws.receive_bytes() == b"next"
                assert ws.receive_text() == "live"
                ws.send_text("stop")
                assert ws.receive()["code"] == 1000
        else:
            if end == "expire":
                preview._streams[token].deadline = 0
            else:
                active = False
            client.portal.call(asyncio.sleep, 1.1)
        assert writer.close.called
        assert token not in preview._streams
        dial.assert_awaited_once()
        writer.write.assert_called_once_with(b"input")


def test_reloaded_viewer_resumes_at_message_boundary(app, monkeypatch):
    from unittest.mock import AsyncMock, Mock

    writer = Mock(drain=AsyncMock())

    async def connect(*args):
        reader = asyncio.StreamReader()
        reader.feed_data(b"handshake")
        writer.write.side_effect = lambda data: reader.feed_data(data)
        return reader, writer

    dial = AsyncMock(side_effect=connect)
    monkeypatch.setattr(asyncio, "open_connection", dial)
    path = "/ws/desktop/vnc"
    options = {"subprotocols": [preview._PROTOCOL]}
    with PairedBrowserClient(app) as client:
        with client.websocket_connect(path, **options) as ws:
            ws.send_text("open")
            old = ws.receive_text()
            assert ws.receive_text() == "live"
            assert ws.receive_bytes() == b"handshake"
            ws.send_text("frame 9 800 600")
            ws.send_text("ready")
            ws.send_bytes(b"donepart")
            assert ws.receive_bytes() == b"donepart"
            ws.send_text("2")
            ws.send_text("frame 13 800 600")
            ws.send_text("detach")
            assert ws.receive()["type"] == "websocket.close"
        assert not writer.close.called
        with client.websocket_connect(path, **options) as ws:
            ws.send_text("open")
            assert ws.receive_text() != old
            assert ws.receive_text() == "restore"
            header = ws.receive_bytes()
            assert len(header) == 24 and header[:4] == b"\x03\x20\x02\x58"
            assert ws.receive_bytes() == b"part"
            ws.send_text("frame 24 800 600")
            ws.send_text("ready")
            ws.send_bytes(b"ial")
            assert ws.receive_bytes() == b"ial"
            ws.send_text("stop")
            assert ws.receive()["code"] == 1000
        dial.assert_awaited_once()
        assert writer.close.called
        assert old not in preview._streams


def test_only_latest_detached_viewer_survives_until_disconnect(app, monkeypatch):
    from unittest.mock import Mock

    writers = []

    async def connect(*args):
        writers.append(Mock())
        return asyncio.StreamReader(), writers[-1]

    monkeypatch.setattr(asyncio, "open_connection", connect)

    def open_viewer():
        return client.websocket_connect("/ws/desktop/vnc", subprotocols=[preview._PROTOCOL])

    def start(ws):
        ws.send_text("open")
        token = ws.receive_text()
        assert ws.receive_text() == "live"
        ws.send_text("frame 0 800 600")
        ws.send_text("ready")
        return token

    with PairedBrowserClient(app) as client:
        with open_viewer() as first, open_viewer() as second, open_viewer() as third:
            a, b, c = start(first), start(second), start(third)
            first.send_text("detach")
            assert first.receive()["type"] == "websocket.close"
            second.send_text("detach")
            assert second.receive()["type"] == "websocket.close"
            assert a not in preview._streams
            assert b in preview._streams
            assert writers[0].close.called
            assert not writers[1].close.called and not writers[2].close.called
            third.send_text("stop")
            assert third.receive()["code"] == 1000
            assert all(w.close.called for w in writers)
            assert not {a, b, c}.intersection(preview._streams)


@pytest.mark.asyncio
async def test_vnc_meter_preserves_default_deflate(monkeypatch):
    from uvicorn import Config
    from uvicorn.server import ServerState
    from websockets.asyncio.client import connect
    from websockets.extensions.permessage_deflate import ServerPerMessageDeflateFactory
    from agent.desktop_websocket import SquidWebSocketProtocol, VNC_PATH

    settings = []
    negotiate = ServerPerMessageDeflateFactory.process_request_params

    def record(factory, *args, **kwargs):
        result = negotiate(factory, *args, **kwargs)
        settings.append(dict(factory.compress_settings or {}))
        return result

    monkeypatch.setattr(ServerPerMessageDeflateFactory, "process_request_params", record)
    payload = bytes(range(256)) * 256

    totals = []

    async def send_frame(scope, receive, send):
        await receive()
        await send({"type": "websocket.accept"})
        if scope["path"] == VNC_PATH:
            await receive()  # ensure negotiation has finished on legacy Uvicorn
            meter = scope["squid.vnc_meter"]()
        else:
            assert "squid.vnc_meter" not in scope
        await send({"type": "websocket.send", "bytes": payload})
        if scope["path"] == VNC_PATH:
            assert (await receive())["text"] == "wire"
            totals.append(meter.total)
        await send({"type": "websocket.close", "code": 1000})

    config = Config(send_frame, ws=SquidWebSocketProtocol, log_config=None)
    config.load()
    state = ServerState()
    loop = asyncio.get_running_loop()
    async with await loop.create_server(
        lambda: config.ws_protocol_class(config, state, {}), "127.0.0.1", 0
    ) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        for path, compression in [("/chat", "deflate"), (VNC_PATH, "deflate"),
                                  (VNC_PATH, None), ("/chat", "deflate")]:
            async with connect(url + path, compression=compression) as ws:
                if path == VNC_PATH:
                    await ws.send("open")
                assert await ws.recv() == payload
                if path == VNC_PATH:
                    await ws.send("wire")
                    await ws.wait_closed()

    assert 0 < totals[0] < len(payload)
    assert totals[1] == len(payload)
    before, desktop, after = settings
    assert before == desktop == after


def test_sample_rows_across_chunks_and_scale_changes():
    import struct
    from agent.desktop_scale import DesktopScale

    def rect(w, h, codec=0):
        return struct.pack(">HHHHi", 3, 7, w, h, codec)

    scaler = DesktopScale()
    scaler.factor = 3
    pixels = [struct.pack(">I", i) for i in range(17 * 16)]
    prefix = b"\x02\x03\0\0\0\0\0\0\x03abc\0\0\0\x04" + rect(1, 1, -239) + bytes(5)
    suffix = rect(1, 1) + b"abcd" + rect(0, 0, -224) + b"\x02"
    wire = prefix + rect(17, 16) + b"".join(pixels) + suffix
    sampled = b"".join(pixels[y*17+x] for y in range(0, 16, 3) for x in range(0, 17, 3))
    result = bytearray()
    for i, byte in enumerate(wire):
        result.extend(scaler.feed(bytes([byte])))
        if i == len(prefix) + 30:
            scaler.factor = 1
    assert result == prefix + rect(17, 16, 0x53514403) + sampled + suffix
    assert scaler.feed(wire) == wire


def test_mobile_stream_negotiates_after_server_init(app, monkeypatch):
    from unittest.mock import AsyncMock, Mock
    import struct

    writer = Mock(drain=AsyncMock())
    frame = struct.pack(">BBHHHHHi", 0, 0, 1, 0, 0, 64, 32, 0) + bytes(64*32*4)

    async def connect(*args):
        reader = asyncio.StreamReader()
        reader.feed_data(b"handshake")
        writer.write.side_effect = lambda data: reader.feed_data(frame)
        return reader, writer

    monkeypatch.setattr(asyncio, "open_connection", connect)
    with PairedBrowserClient(app) as client:
        with client.websocket_connect("/ws/desktop/vnc", subprotocols=[preview._SCALED, preview._PROTOCOL]) as ws:
            assert ws.accepted_subprotocol == preview._SCALED
            ws.send_text("open")
            ws.receive_text()
            assert ws.receive_text() == "live"
            assert ws.receive_bytes() == b"handshake"
            ws.send_text("scale 2")
            ws.send_bytes(b"request")
            assert ws.receive_bytes() == frame[:12] + b"SQD\x02" + bytes(32*16*4)
            ws.send_text("scale 1")
            ws.send_bytes(b"request")
            assert ws.receive_bytes() == frame
            ws.send_text("stop")
