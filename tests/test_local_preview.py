from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from fastapi.testclient import TestClient
from websockets.sync.server import serve

from agent import instance_auth, server, local_preview


def test_preview_grants(tmp_path, monkeypatch, caplog):
    caplog.set_level("INFO", logger="httpx")
    monkeypatch.setattr(local_preview, "_grants", {})
    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    host = "https://squid.example"
    client = TestClient(server.app, base_url=host, headers={"origin": host})
    other = TestClient(server.app, base_url=host)
    assert client.get("/previews").status_code == 401
    client.cookies.set(instance_auth.SESSION_COOKIE, credentials.redeem(credentials.issue()))
    assert client.post("/previews/80").status_code == 400
    assert client.post("/previews/65536").status_code == 400
    assert client.post("/previews/5001", headers={"origin": "null"}).status_code == 403
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append((self.path, self.headers.get("Cookie"), self.headers.get("Authorization")))
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "https://example.org/")
            else:
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b'<script src="/app.js"></script>')

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        Thread(target=http.serve_forever, daemon=True).start()
        port = http.server_port
        prefix = client.post(f"/previews/{port}").json()["prefix"]
        result = client.get(prefix + "/page?a=1", headers={"Authorization": "secret"})
        assert seen == [("/page?a=1", None, None)]
        assert f"127.0.0.1:{port}/page?a=1" not in caplog.text
        assert prefix + "/app.js" in result.text
        assert "sandbox allow-scripts" in result.headers["content-security-policy"]
        assert other.get(prefix + "/app.js").status_code == 200
        assert other.get(prefix + "/redirect").status_code == 403
        assert other.get(prefix + "/", headers={"Service-Worker": "script"}).status_code == 403
        for dest in ("document", "worker", "sharedworker", "serviceworker"):
            assert other.get(prefix + "/", headers={"Sec-Fetch-Dest": dest}).status_code == 403
        second = TestClient(server.app, base_url=host, headers={"origin": host})
        second.cookies.set(instance_auth.SESSION_COOKIE, credentials.redeem(credentials.issue()))
        assert second.delete(prefix.replace("/preview/", "/previews/")).status_code == 204
        assert other.get(prefix + "/").status_code == 200
        expired = client.post(f"/previews/{port}").json()["prefix"]
        local_preview._grants[expired.split("/")[-1]].expires = 0
        assert other.get(expired + "/").status_code == 403
        assert client.delete(prefix.replace("/preview/", "/previews/")).status_code == 204
        assert other.get(prefix + "/").status_code == 403
        http.shutdown()

    def echo(conn):
        assert conn.request.headers["Origin"] == "null"
        conn.send(conn.recv())
        list(conn)

    with serve(echo, "127.0.0.1", 0) as upstream:
        Thread(target=upstream.serve_forever, daemon=True).start()
        port = upstream.socket.getsockname()[1]
        prefix = client.post(f"/previews/{port}").json()["prefix"]
        with other.websocket_connect(prefix + "/hmr", headers={"origin": "null"}) as ws:
            ws.send_text("reload")
            assert ws.receive_text() == "reload"
            grant = local_preview._grants[prefix.split("/")[-1]]
            ws.portal.call(grant.revoked.set)
            assert ws.receive()["type"] == "websocket.close"
        upstream.shutdown()


def test_listener_topic_order(monkeypatch):
    monkeypatch.setattr(local_preview, "topic_memory_squid_config", lambda _: {"code_roots": ["/project"]})
    responses = iter(["p1\ncnode\nn*:3001\np2\ncPython\nn127.0.0.1:8081\np3\ncpostgres\nn*:5432",
                      "p1\nn/other\np2\nn/project/demo"])
    monkeypatch.setattr(local_preview.subprocess, "run", lambda *a, **kw: type("Result", (), {"stdout": next(responses)}))
    assert [r["port"] for r in local_preview._listeners("demo")] == [8081, 3001]


def test_manual_port_ipv6_fallback(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    async def connect(host, port):
        if host == "127.0.0.1":
            raise ConnectionRefusedError
        assert host == "::1"
        return None, SimpleNamespace(close=lambda: None)

    monkeypatch.setattr(local_preview, "_grants", {})
    monkeypatch.setattr(local_preview.asyncio, "open_connection", connect)
    request = SimpleNamespace(scope={}, state=SimpleNamespace(browser_session_id="session"))
    result = asyncio.run(local_preview.open_preview(56231, request))
    token = result["prefix"].split("/")[-1]
    assert local_preview._grants[token].base == "http://[::1]:56231"


def test_rewrite_preserves_external_queries_and_routes_responsive_images():
    prefix = "/preview/private"
    external = "https://cdn.example/image?src=/photo&href=/page&action=/open"
    html = (
        f'<img src="{external}" srcset="/small.jpg 1x, /large.jpg 2x, {external} 3x">'
        '<link href="/style.css"><script type="module" src="/app.js"></script>'
    )
    result = local_preview._rewrite(html, "text/html", prefix).decode()
    assert result.count(external) == 2
    assert 'srcset="/preview/private/small.jpg 1x, /preview/private/large.jpg 2x,' in result
    assert 'href="/preview/private/style.css"' in result
    assert 'src="/preview/private/app.js"' in result
    for mime, body in [
        ("text/css", "background:url(//cdn.example/image?src=/photo)"),
        ("text/javascript", f'fetch("{external}")'),
    ]:
        assert local_preview._rewrite(body, mime, prefix).decode() == body


def test_compact_srcset_keeps_commas_in_urls():
    html = (
        '<img srcset="/small.png 1x,/large.png 2x">'
        '<link imagesrcset="https://cdn.example/a,/b 480w,/wide.png 960w">'
    )
    result = local_preview._rewrite(html, "text/html", "/preview/test").decode()
    assert 'srcset="/preview/test/small.png 1x,/preview/test/large.png 2x"' in result
    assert 'imagesrcset="https://cdn.example/a,/b 480w,/preview/test/wide.png 960w"' in result
