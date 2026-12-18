"""Exercise real TLS peer dispatch with separate homes, databases and server processes."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import ssl
import subprocess
import sys
import time

import httpx
import pytest
import yaml


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_for(check):
    for _ in range(300):
        try:
            if result := check():
                return result
        except httpx.ConnectError:
            pass
        time.sleep(.1)
    raise AssertionError("timed out waiting for peer")


def test_peer_recovery(tmp_path):
    local, remote = free_port(), free_port()
    address = f"127.0.0.1:{remote}"
    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    config = tmp_path / "openssl.cnf"
    config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-config", str(config), "-subj", "/CN=localhost", "-keyout", key, "-out", cert], check=True)
    processes = []

    def start(port):
        home = tmp_path / str(port)
        user = "sqdtest" + home.parent.name[-6:] + str(port)
        directory = home / ".squid"
        directory.mkdir(parents=True, exist_ok=True)
        settings = yaml.safe_load(Path("config/squid.yaml.example").read_text())
        settings["server"]["port"] = port
        settings["test_harness_enabled"] = True
        args = []
        if port == remote:
            args = ["--ssl-keyfile", str(key), "--ssl-certfile", str(cert)]
        (directory / "squid.yaml").write_text(yaml.safe_dump(settings))
        env = {k: v for k, v in os.environ.items() if not k.startswith("SQUID_")}
        env.update(HOME=str(home), USER=user, LOGNAME=user, SSL_CERT_FILE=str(cert))
        setup = """
from agent import stats_db as db
from agent.instance_auth import instance_credentials
db.init_db()
db.upsert_agent("testecho", "echo", None, None)
c = instance_credentials()
print(c.redeem(c.issue()))
"""
        cookie = subprocess.check_output([sys.executable, "-c", setup], env=env, text=True).strip().splitlines()[-1]
        process = subprocess.Popen([sys.executable, "-m", "uvicorn", "agent.server:app",
                                    "--port", str(port), *args], env=env)
        processes.append(process)
        url = ("https" if port == remote else "http") + f"://127.0.0.1:{port}"
        client = httpx.Client(base_url=url, headers={"origin": url}, trust_env=False, timeout=25,
                              verify=ssl.create_default_context(cafile=str(cert)),
                              cookies={"squid_instance_session": cookie})
        wait_for(lambda: client.get("/health").is_success)
        return client

    def rows(port, sql):
        with sqlite3.connect(tmp_path / str(port) / ".squid/squid.db") as conn:
            return conn.execute(sql).fetchall()

    try:
        remote_client = start(remote)
        issued = remote_client.post("/config/peers/keys", json={"name": "laptop"}).json()
        assert issued["token"] not in remote_client.get("/config/peers").text
        client = start(local)
        try:
            added = client.post("/config/peers/hosts", json=dict(prefix="desk", host=address, token=issued["token"]))
            assert added.is_success, added.text
            assert issued["token"] not in client.get("/config/peers").text
            assert "desk_testecho" in [a["name"] for a in client.get("/config/agents").json()]
            assert client.post("/chat", json=dict(agent="desk_testecho", message="!pwd")).status_code == 403
            with client.stream("POST", "/chat", json=dict(agent="desk_testecho", topic="one", message="first")) as response:
                assert response.status_code == 200, response.read()
                wait_for(lambda: rows(remote, "SELECT msg_id FROM peer_requests WHERE msg_id IS NOT NULL"))
                processes[-1].kill()
                processes[-1].wait()
        finally:
            client.close()
        wait_for(lambda: rows(remote, "SELECT id FROM chat_messages WHERE status='done' AND role='assistant'"))
        # The turn survives even when the remote event log has expired.
        with sqlite3.connect(tmp_path / str(remote) / ".squid/squid.db") as conn:
            conn.execute("DELETE FROM run_events")
        client = start(local)
        try:
            wait_for(lambda: rows(local, "SELECT id FROM chat_messages WHERE status='done' AND role='assistant'"))
            assert rows(local, "SELECT substr(content,-5),session_id FROM chat_messages WHERE role='assistant'") == [("first", None)]
            assert rows(remote, "SELECT count(*) FROM peer_requests") == [(1,)]
            for topic in ("two", "one"):
                response = client.post("/chat", json=dict(agent="desk_testecho", topic=topic, message="next"))
                assert "next" in response.text, response.text
            sessions = rows(remote, "SELECT session_id FROM chat_messages WHERE role='assistant' ORDER BY id")
            assert sessions[0] == sessions[2] != sessions[1]
            assert rows(local, "SELECT count(*) FROM run_events WHERE event_type='stats'") == [(3,)]
            with client.stream("POST", "/chat", json=dict(agent="desk_testecho", topic="one", message="cancel")) as response:
                assert response.status_code == 200
                mid = wait_for(lambda: rows(local, "SELECT msg_id FROM remote_turns WHERE remote_id IS NOT NULL "
                                                  "ORDER BY msg_id LIMIT 1 OFFSET 3"))[0][0]
                assert client.post("/cmd", json=dict(command="stop_msg", msg_id=mid)).json()["pending"]
                wait_for(lambda: rows(local, "SELECT id FROM chat_messages WHERE status='cancelled'"))
                assert rows(remote, "SELECT count(*) FROM chat_messages WHERE status='cancelled'") == [(1,)]
            kid = remote_client.get("/config/peers").json()["keys"][0]["id"]
            assert remote_client.delete("/config/peers/keys/" + kid).is_success
            assert client.post("/config/peers/hosts", json=dict(prefix="desk", refresh=True)).status_code == 400
            assert client.delete("/config/peers/hosts/desk").is_success
            assert not client.get("/config/peers").json()["hosts"]
        finally:
            client.close()
            remote_client.close()
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.wait()


def test_filtered_snapshot(tmp_path, monkeypatch):
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    mid = db.insert_assistant_message("topic", "agent", db.insert_user_message("topic", "agent", "prompt"))
    tool = {"name": "GitDiff", "diff": "patch", "input": {"env": {"KEY": "secret"}}}
    db.insert_run_event(mid, 1, "meta", '{"session_id":"secret"}')
    db.insert_run_event(mid, 2, "stats", '{"session_id":"secret","input_tokens":5}')
    db.insert_run_event(mid, 3, "tool", json.dumps(tool))
    db.insert_run_event(mid, 4, "context", "secret")
    db.insert_run_event(mid + 1, 5, "text", "secret")
    db.update_assistant_message(mid, "final", "secret", context=json.dumps([tool]))
    result = peer.snapshot(mid, 0)
    assert "secret" not in json.dumps(result)
    assert [e[0] for e in result["events"]] == [2, 3]
    assert result["final"]["context"][0]["name"] == "Remote GitDiff"
    assert peer.snapshot(mid, 3)["events"] == []


def test_peer_scope(tmp_path, monkeypatch):
    import asyncio
    import pytest
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    monkeypatch.setattr(db, "get_agent", lambda name: {"name": name, "harness": "codex"})
    monkeypatch.setattr(peer, "aliases", lambda: {"proxy": {}})
    grant = {"agents": ["codex", "proxy"]}
    request = dict(request_id="a" * 32, message="hello", agent="codex", topic="one", adhoc=False, provider=None)
    for change in [dict(agent="other"), dict(agent="proxy"), dict(message="!pwd"), dict(message="/reset"),
                   dict(cwd="/"), dict(session_id="other"), dict(route="elsewhere")]:
        with pytest.raises(PermissionError):
            asyncio.run(peer._start("peer", request | change, grant))
    with db._connection() as conn:
        digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
        conn.execute("INSERT INTO peer_requests VALUES (?,?,?,?)", ("peer", request["request_id"], digest, 42))
    assert asyncio.run(peer._start("peer", request, grant)) == 42
    with pytest.raises(PermissionError):
        asyncio.run(peer._start("peer", request | {"message": "changed"}, grant))
    with pytest.raises(PermissionError):
        asyncio.run(peer._start("someone_else", request, grant, observe_only=True))
    from fastapi.responses import JSONResponse
    from agent import server

    async def refuse(**_):
        return JSONResponse({"error": "provider_policy_invalid"}, status_code=403)
    monkeypatch.setattr(server, "_prepare_chat_turn", refuse)
    with pytest.raises(peer.StartRefused, match="provider_policy_invalid"):
        asyncio.run(peer._start("peer", request | {"request_id": "b" * 32}, grant))


def test_cancel_topic_matches_stop_filters(tmp_path, monkeypatch):
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()

    def turn(topic, agent, adhoc=False):
        mid = db.insert_assistant_message(topic, agent, db.insert_user_message(topic, agent, "prompt"), adhoc=adhoc)
        with db._connection() as conn:
            conn.execute("INSERT INTO remote_turns(msg_id,endpoint,principal,payload) VALUES (?,?,?,?)",
                         (mid, "host:443/codex", "p", "{}"))
        return mid

    def cancelled():
        with db._connection() as conn:
            return {r[0] for r in conn.execute("SELECT msg_id FROM remote_turns WHERE cancel=1")}

    a, b, other = turn("one", "desk"), turn("one", "lab"), turn("two", "desk")
    x, y = turn("one", "desk", adhoc=True), turn("one", "desk", adhoc=True)
    assert peer.cancel_topic("one", "desk", True, lifo=True) == 1
    assert cancelled() == {y}
    assert peer.cancel_topic("one", "desk") == 2
    assert cancelled() == {a, x, y}
    assert peer.cancel_topic("one") == 1
    assert cancelled() == {a, b, x, y}
    assert other not in cancelled()


def test_peer_credentials_and_revocation(tmp_path, monkeypatch):
    import pytest
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect
    from agent import remote_squid as peer, server, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    path = tmp_path / "peers.json"
    monkeypatch.setattr(peer, "PAIRINGS", path)
    token = secrets.token_hex(32)
    path.write_text(json.dumps({"incoming": {"laptop": {"token": token, "agents": ["test"]}}}))
    path.chmod(0o644)
    with pytest.raises(PermissionError):
        peer.pairing("incoming", "laptop")
    path.chmod(0o600)
    client = TestClient(server.app)
    url = "wss://testserver/ws/peer/v1"
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(url, headers={"origin": "https://testserver"}):
            pass
    with client.websocket_connect(url) as ws:
        ws.send_json({"peer": "laptop", "token": "bad"})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()
    with client.websocket_connect(url) as ws:
        ws.send_json({"peer": "laptop", "token": token})
        assert ws.receive_json()["v"] == 1
        path.write_text("{}")
        ws.send_json({"payload": {}, "observe_only": False})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_api_key_discovery_tracks_local_agents_only(tmp_path, monkeypatch):
    import pytest
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect
    from agent import peer_settings, remote_squid, server, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    monkeypatch.setattr(remote_squid, "aliases", lambda: {"another_proxy": {}})
    agents = [{"name": "first", "harness": "codex"}, {"name": "another_proxy", "harness": "squid"}]
    monkeypatch.setattr(db, "list_agents", lambda: agents)
    client = TestClient(server.app)
    assert client.post("/config/peers/keys", json={"name": "denied"}).status_code == 401
    token = json.loads(peer_settings.generate({"name": "laptop"}).body)["token"]
    kid = peer_settings.authenticate(token)
    with peer_settings.store() as conn:
        row = conn.execute("SELECT * FROM peer_keys").fetchone()
        assert row["digest"] == hashlib.sha256(token.encode()).digest()
        assert token not in list(row)

    def discover():
        with client.websocket_connect("wss://testserver/ws/peer/v1") as ws:
            ws.send_json({"token": token, "discover": True})
            return ws.receive_json()["agents"]

    assert set(discover()) == {"first"}
    agents.append({"name": "new.agent", "harness": "codex"})
    assert set(discover()) == {"first", "new.agent"}
    peer_settings.revoke(kid)
    with pytest.raises(WebSocketDisconnect):
        discover()


def test_remote_usage_survives_expiration_and_preserves_time(tmp_path, monkeypatch):
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    stamp = "2026-08-28T23:59:59Z"
    mid = db.insert_assistant_message("topic", "agent", db.insert_user_message("topic", "agent", "prompt"))
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_requests VALUES ('peer','request','hash',?)", (mid,))
    db.insert_run_event(mid, 1, "stats", '{"input_tokens":21,"session_id":"private"}', stamp)
    db.update_assistant_message(mid, "answer", None, completed_at=stamp)
    before = peer.snapshot(mid, 0)
    with db._connection() as conn:
        conn.execute("DELETE FROM run_events")
    assert before == peer.snapshot(mid, 0)
    assert before["times"]["1"] == before["final"]["completed_at"] == stamp
    assert json.loads(before["events"][0][2]) == {"input_tokens": 21}
    assert peer.snapshot(mid, 1)["events"] == []


def test_host_filters_and_remote_meter_isolation(tmp_path, monkeypatch):
    from agent import stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    for agent in ("desk_codex", "codex"):
        mid = db.insert_assistant_message("topic", agent, db.insert_user_message("topic", agent, "prompt"))
        if agent == "desk_codex":
            with db._connection() as conn:
                conn.execute("INSERT INTO remote_turns(msg_id,endpoint,principal,payload) VALUES (?, 'desk:443/codex','p','{}')", (mid,))
            assert not db.update_message_quota_snapshot(mid, 10, 20)
        db.insert_run_event(mid, 1, "stats", '{"provider":"personal","input_tokens":35,"output_tokens":7}')
        db.update_assistant_message(mid, "ok", None)
    db.save_stats("legacy", {"output_tokens": 4}, topic="topic", provider="personal")
    assert db.get_stats_filter_options()["hosts"] == ["desk:443"]
    assert db.get_stats_by_turn(host="desk:443")[0]["execution_host"] == "desk:443"
    assert db.get_stats_by_turn(host="local")[0]["agent"] == "codex"
    assert db.get_aggregated_stats(host="desk:443")[0]["output_tokens"] == 7
    assert db.get_aggregated_stats(host="local")[0]["output_tokens"] == 11
    for query in [db.get_stats_by_agent, db.get_stats_by_topic, db.get_stats_by_breakdown]:
        assert query(host="desk:443")
        assert not query(host="missing:443")


def test_provider_change_does_not_block_existing_request(tmp_path, monkeypatch):
    import asyncio
    import pytest
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    payload = dict(request_id="a" * 32, message="hello", agent="gone", topic="one", adhoc=False, provider="old")
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_requests VALUES (?,?,?,?)", ("peer", payload["request_id"], digest, 42))
    assert asyncio.run(peer._start("peer", payload, None, observe_only=True)) == 42
    with pytest.raises(PermissionError):
        asyncio.run(peer._start("peer", payload, {"agents": []}, observe_only=True))
    with pytest.raises(PermissionError):
        asyncio.run(peer._start("peer", payload | {"request_id": "b" * 32}, None))


def test_account_match_ignores_provider_name_and_rejects_other_workspace(monkeypatch):
    import base64
    from types import SimpleNamespace
    from agent import peer_settings as peers, providers, codex_subscription as sub
    def provider(name):
        return SimpleNamespace(id=name, dedicated_login=True, gauge=SimpleNamespace(type="codex"))
    monkeypatch.setattr(providers, "PROVIDERS", {"personal": provider("personal")})
    claims = base64.urlsafe_b64encode(b'{"iss":"issuer","sub":"user"}').decode()
    tokens = {"id_token": f"x.{claims}.y", "account_id": "workspace"}
    monkeypatch.setattr(sub, "_codex_tokens", lambda home: tokens)
    fingerprint = peers.fingerprint(provider("work"), "pair")
    assert fingerprint and fingerprint != peers.fingerprint(provider("work"), "other")
    profile = {"account": fingerprint, "gauge": "codex"}
    assert peers.match_profile(profile, "pair") == "personal"
    tokens["account_id"] = "different"
    assert peers.match_profile(profile, "pair", "personal") is None
    tokens["id_token"] = "malformed"
    assert peers.fingerprint(provider("personal"), "pair") is None
    assert peers.match_profile({"gauge": "codex"}, "pair", "personal") == "personal"


def test_reconnect_notices_do_not_advance_peer_cursor(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    mid = db.insert_assistant_message("topic", "desk_echo", db.insert_user_message("topic", "desk_echo", "hi"))
    record = dict(token="key", epoch="epoch", prefix="desk")
    monkeypatch.setattr(peer, "pairing", lambda *_: record)
    monkeypatch.setattr(peer, "launch", lambda *_: None)
    peer.register(mid, "desk_echo", "desk:443/echo", "topic", "hi", False, [], record)
    responses = iter([None, [], None, [], None, [[1, "text", "answer"]]])
    polls = []

    class Socket:
        def __init__(self, *args, **kwargs):
            self.hello = True

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, *_):
            if exc_type is None:
                # A failed close handshake must not reopen a completed turn.
                raise OSError("connection reset during close")

        async def send(self, message):
            data = json.loads(message)
            if "after" in data:
                polls.append(data["after"])

        async def recv(self):
            if self.hello:
                self.hello = False
                return json.dumps(dict(v=1, epoch="epoch"))
            events = next(responses)
            if events is None:
                raise OSError()
            result = dict(remote_id=12, events=events)
            if events:
                result["final"] = dict(content="answer", context=[], status="done", status_raw=None)
            return json.dumps(result)

    monkeypatch.setattr(peer, "DirectConnection", Socket)
    monkeypatch.setattr(asyncio, "sleep", AsyncMock())
    asyncio.run(peer.observe(mid))
    assert polls == [0] * 6
    assert [e["event_type"] for e in db.get_run_events(mid)] == ["meta"] + ["status"] * 6 + ["text", "done"]


def test_disconnected_prefix_cannot_authorize_replacement(monkeypatch, tmp_path):
    import asyncio
    from agent import peer_settings as peers, stats_db as db, instance_auth
    monkeypatch.setattr(instance_auth, "instance_credentials",
                        lambda: instance_auth.InstanceCredentials(tmp_path / "keys.sqlite3"))
    monkeypatch.setattr(db, "list_agents", lambda: [])
    async def discover(host, token):
        return host, {"codex": "personal"}, {}
    monkeypatch.setattr(peers, "discover", discover)
    body = dict(prefix="desk", host="first", token="sqd_" + "a" * 24 + "_" + "b" * 64)
    assert asyncio.run(peers.add(body))["ok"]
    peers.remove("desk")
    assert asyncio.run(peers.add(body | {"host": "second"})).status_code == 409
    assert asyncio.run(peers.add(body))["ok"]


def test_revocation_during_preparation_prevents_launch(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock
    import pytest
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect
    from agent import peer_settings, remote_squid, server, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    db.upsert_agent("worker", "codex", None, None)
    token = json.loads(peer_settings.generate({"name": "revocation test"}).body)["token"]
    kid = peer_settings.authenticate(token)
    mid = db.insert_assistant_message("topic", "worker", db.insert_user_message("topic", "worker", "hello"))

    async def prepare(**kwargs):
        peer_settings.revoke(kid)
        return {"asst_msg_id": mid}

    launch = AsyncMock()
    monkeypatch.setattr(remote_squid, "_profile", AsyncMock(return_value={}))
    monkeypatch.setattr(server, "_prepare_chat_turn", prepare)
    monkeypatch.setattr(server, "_run_realtime_chat", launch)
    client = TestClient(server.app)
    with client.websocket_connect("wss://testserver/ws/peer/v1") as ws:
        ws.send_json({"token": token})
        assert ws.receive_json()["v"] == 1
        ws.send_json({"observe_only": False, "payload": dict(
            request_id="c" * 32, message="hello", agent="worker", topic="one", adhoc=False, provider=None)})
        ws.send_json({"after": 0, "cancel": False})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()
    launch.assert_not_called()
    assert db.get_message(mid)["status"] == "cancelled"


def test_settings_probes_once_per_provider_and_pairing(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from agent import peer_settings as peers, providers
    provider = SimpleNamespace(gauge=SimpleNamespace(type="claude"))
    monkeypatch.setattr(providers, "PROVIDERS", {"local": provider})
    monkeypatch.setattr(peers, "hosts", lambda: [{"host": "desk"}, {"host": "vm"}])
    monkeypatch.setattr(peers, "outgoing", lambda host: dict(
        token=host, checked="", mappings={}, providers={"a": "remote", "b": "remote"},
        profiles={name: {"gauge": "claude", "account": host} for name in ["a", "b"]}))
    probe = Mock(side_effect=lambda provider, token: token)
    monkeypatch.setattr(peers, "fingerprint", probe)
    for host in peers.settings()["hosts"]:
        assert all(item["local"] == "local" for item in host["accounts"].values())
    assert probe.call_count == 2


def test_non_object_codex_login_has_no_account(tmp_path, monkeypatch):
    from agent import creds
    path = tmp_path / "auth.json"
    path.write_text("null")
    monkeypatch.setattr(creds, "_CODEX_AUTH_PATH", path)
    assert creds.get_codex_cli_auth() == {}


def test_disconnect_during_handshake_stops_outgoing_secrets_and_prompt(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    monkeypatch.setattr(peer, "launch", lambda *_: None)
    record = dict(token="key", epoch="epoch", prefix="desk")

    for stage in ("connect", "hello"):
        mid = db.insert_assistant_message("topic", "desk_echo", db.insert_user_message("topic", "desk_echo", "hi"))
        peer.register(mid, "desk_echo", "desk:443/echo", "topic", "hi", False, [], record)
        connected = True

        def pairing(*args):
            if not connected:
                raise PermissionError
            return record

        socket = AsyncMock()

        async def enter():
            nonlocal connected
            connected = stage != "connect"
            return socket

        async def receive():
            nonlocal connected
            connected = False
            return json.dumps(dict(v=1, epoch="epoch"))

        socket.__aenter__.side_effect = enter
        socket.recv.side_effect = receive
        monkeypatch.setattr(peer, "pairing", pairing)
        monkeypatch.setattr(peer, "DirectConnection", lambda *args, **kwargs: socket)
        asyncio.run(peer.observe(mid))
        sent = [json.loads(call.args[0]) for call in socket.send.await_args_list]
        assert sent == ([] if stage == "connect" else [{"token": "key"}])
        assert db.get_message(mid)["status"] == "error"


def test_manual_quota_mapping_rechecks_both_providers(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from agent import peer_settings as peers, providers, remote_squid, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    local = SimpleNamespace(gauge=SimpleNamespace(type="codex"))
    monkeypatch.setattr(providers, "PROVIDERS", {"personal": local})
    record = dict(token="key", epoch="epoch", providers={"worker": "old"},
                  profiles={"worker": {"gauge": "codex"}}, mappings={"worker": "personal"})
    monkeypatch.setattr(peers, "outgoing", lambda host: record)
    mid = db.insert_assistant_message("topic", "desk_worker", db.insert_user_message("topic", "desk_worker", "hi"))
    with db._connection() as conn:
        conn.execute("INSERT INTO remote_turns(msg_id,endpoint,principal,payload) VALUES (?,?,?,?)",
                     (mid, "desk:443/worker", remote_squid.identity(record), json.dumps({"provider": "old"})))
        conn.execute("INSERT INTO remote_progress(msg_id,cursor,local_provider) VALUES (?,1,'personal')", (mid,))
    assert peers.turn_mapping(mid) == {"provider": "personal"}
    local.gauge.type = "claude"
    assert peers.turn_mapping(mid) == {}
    local.gauge.type = "codex"
    record["providers"]["worker"] = "replacement"
    assert peers.turn_mapping(mid) == {}


def test_slow_admission_survives_lost_socket_and_joins_retries(tmp_path, monkeypatch):
    import asyncio
    import pytest
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, server, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    db.upsert_agent("worker", "codex", None, None)
    payload = dict(request_id="a" * 32, message="hi", agent="worker", topic="one", adhoc=False, provider=None)
    started, release = asyncio.Event(), asyncio.Event()

    async def prepare(**kwargs):
        started.set()
        await release.wait()
        mid = db.insert_assistant_message("one", "worker", db.insert_user_message("one", "worker", "hi"))
        return {"asst_msg_id": mid}

    runner = AsyncMock()
    monkeypatch.setattr(server, "_prepare_chat_turn", prepare)
    monkeypatch.setattr(server, "_run_realtime_chat", runner)

    async def scenario():
        first = asyncio.create_task(peer._start("owner", payload, None))
        await asyncio.wait_for(started.wait(), 2)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        with pytest.raises(PermissionError):
            await peer._start("owner", payload | {"message": "different"}, None)
        retry = asyncio.create_task(peer._start("owner", payload, None))
        observing = asyncio.create_task(peer._start("owner", payload, None, observe_only=True))
        await asyncio.sleep(0)
        assert not retry.done() and not observing.done()
        release.set()
        assert await retry == await observing == await peer._start("owner", payload, None)
        runner.assert_awaited_once()

    asyncio.run(scenario())


def test_observer_retries_busy_db_and_surfaces_unexpected_error(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    mid = db.insert_assistant_message("topic", "desk", db.insert_user_message("topic", "desk", "hi"))
    observe = AsyncMock(side_effect=[sqlite3.OperationalError("database is locked"), RuntimeError("private")])
    monkeypatch.setattr(peer, "observe", observe)
    monkeypatch.setattr(asyncio, "sleep", AsyncMock())
    asyncio.run(peer._supervise(mid))
    assert observe.await_count == 2
    assert db.get_message(mid)["status"] == "error"
    assert "private" not in db.get_message(mid)["content"]
    assert db.get_run_events(mid)[-1]["event_type"] == "error"


@pytest.mark.parametrize("fail_event", [False, True])
def test_offline_abandon_requires_stop_and_survives_recovery(tmp_path, monkeypatch, fail_event):
    import asyncio
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    mid = db.insert_assistant_message("topic", "desk", db.insert_user_message("topic", "desk", "hi"))

    async def scenario():
        peer.register(mid, "desk", "desk:443/worker", "topic", "hi", False, [], dict(token="key", epoch="epoch"))
        assert not await peer.abandon(mid)
        assert peer.cancel(mid)
        assert db.get_message(mid)["remote_cancel"]
        if fail_event:
            def locked(*args):
                raise sqlite3.OperationalError("database is locked")
            monkeypatch.setattr(db, "insert_run_event", locked)
        assert await peer.abandon(mid)
        assert not await peer.abandon(mid)
        peer.recover()
        assert mid not in peer._tasks

    asyncio.run(scenario())
    assert db.get_message(mid)["status"] == "error"
    assert "not confirmed" in db.get_message(mid)["content"]


def test_invalid_peer_frames_rejected_before_replay():
    import pytest
    from agent.remote_squid import _validate_snapshot
    valid = dict(remote_id=1, events=[[5, "text", "hello"]])
    _validate_snapshot(valid, 4)
    for changes in [
        dict(remote_id=True), dict(events=[[4, "text", "repeat"]]),
        dict(events=[[5, "text", "hi"], [5, "stats", "{}"]]),
        dict(events=[[5, "done", ""]]), dict(events=[[5, "stats", "[]"]]),
        dict(events=[[5, "tool", '{"name":"GitDiff","input":{}}']]),
        dict(times={"5": "invalid"}), dict(final=dict(status="pending", content="", context=[])),
        dict(final=dict(status="done", content="", context=[{"name": "GitDiff"}])),
    ]:
        with pytest.raises(ValueError):
            _validate_snapshot(valid | changes, 4)


def test_realtime_remote_start_has_no_second_stream_reader(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import server
    monkeypatch.setattr(server, "_prepare_chat_turn", AsyncMock(return_value={"harness": "squid", "asst_msg_id": 7}))
    monkeypatch.setattr(server, "maybe_sync", AsyncMock())
    reader = AsyncMock()
    monkeypatch.setattr(server, "_run_realtime_chat", reader)
    result = asyncio.run(server._realtime_chat_start({"message": "hello", "topic": "test"}))
    assert result["remote"] and result["msg_id"] == 7
    reader.assert_not_called()


def test_peer_store_upgrades_existing_hosts_once(tmp_path, monkeypatch):
    from unittest.mock import Mock
    from agent import instance_auth, peer_settings as peers
    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials.sqlite3")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    with credentials._connect() as conn:
        conn.execute("""CREATE TABLE peer_hosts (
            host TEXT PRIMARY KEY, prefix TEXT UNIQUE NOT NULL, token TEXT NOT NULL,
            epoch TEXT NOT NULL, agents TEXT NOT NULL)""")
        conn.execute("INSERT INTO peer_hosts VALUES (?,?,?,?,?)",
                     ("desk:443", "desk", "token", "epoch", '{"worker":"personal"}'))
    create = Mock(wraps=peers._create_tables)
    monkeypatch.setattr(peers, "_create_tables", create)
    peers.initialize()
    assert peers.outgoing("desk:443")["providers"] == {"worker": "personal"}
    assert peers.destinations() == {"desk_worker": "desk:443/worker"}
    assert peers.outgoing("desk:443")["mappings"] == {}
    create.assert_called_once()
