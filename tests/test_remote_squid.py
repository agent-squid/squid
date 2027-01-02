"""Exercise real TLS peer dispatch with separate homes, databases and server processes."""
import base64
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
db.upsert_agent("testreview", "echo", None, None)
db.upsert_agent("testclaude", "claudecode", "anthropic", None)
c = instance_credentials()
print(c.redeem(c.issue()))
"""
        cookie = subprocess.check_output([sys.executable, "-c", setup], env=env, text=True).strip().splitlines()[-1]
        # Simulate a CLI declaring a sequence through its actual launch credential.
        bootstrap = """
import asyncio, uvicorn
from agent import runners, continuations as c
echo = runners.run_echo
async def scripted(prompt, **kw):
    token = kw['backend_env'].get('SQUID_CONTINUE_TOKEN')
    if prompt.endswith(('verify-pin', 'verify-adhoc-pin')):
        assert 'next' in prompt
        yield 'received pin'
        return
    if 'Files (read-only snapshots for this turn):' in prompt:
        from pathlib import Path
        snapshot = Path(prompt.split('- ')[-1])
        assert snapshot.read_bytes() == b'peer snapshot'
        assert snapshot.stat().st_mode & 0o777 == 0o400
        (Path.home() / 'snapshot-path').write_text(str(snapshot))
    if prompt.endswith('private-collision'):
        yield 'private-result'
        return
    if prompt.endswith(('fifo-first', 'fifo-second', 'fifo-restart')):
        from pathlib import Path
        assert 'desktop-memory' in prompt and '/desktop-root' in prompt
        assert 'laptop-memory' not in prompt and '/laptop-root' not in prompt
        assert kw['topic'] == 'project.feature.1.laptop'
        if prompt.endswith('fifo-first'):
            assert not kw.get('resume_session_id')
            (Path.home() / 'started').touch()
            for _ in range(200):
                if (Path.home() / 'release').exists():
                    break
                await asyncio.sleep(.05)
            else:
                raise AssertionError('second prompt never queued')
        else:
            assert kw['resume_session_id'] == 'desktop-private-session'
        yield prompt.split()[-1] + ' complete'
        yield {'_stats': {'session_id': 'desktop-private-session', 'input_tokens': 13, 'output_tokens': 5}}
        return
    if 'loop-check' in prompt:
        assert token
        fresh = 'fresh-loop-check' in prompt
        assert kw['adhoc'] == fresh
        if 'Continuation of response #' in prompt:
            if fresh:
                assert not kw.get('resume_session_id') and not kw['history']
            else:
                assert kw.get('resume_session_id') == 'loop-session'
            c.result(token, {'success': True, 'continue': False})
        yield 'loop answer'
        yield {'_stats': {'session_id': 'loop-session', 'input_tokens': 17, 'output_tokens': 8}}
        return
    if 'flow-check' in prompt and 'Continuation of response #' not in prompt:
        assert token
        if kw['agent'] == 'testreview':
            assert 'origin answer' in prompt
            yield 'review answer'
        else:
            c.create(token, dict(request_key='flow-child', steps=[dict(mode='isolated', prompt='flow child')]))
            yield 'origin answer'
        yield {'_stats': {'input_tokens': 19, 'output_tokens': 9}}
        return
    if prompt.endswith('desktop-chain'):
        c.create(token, dict(request_key='desktop', steps=[
            dict(mode='isolated', prompt='desktop child'), dict(mode='isolated', prompt='fail child')]))
        yield 'desktop root'
        return
    if prompt.endswith('schedule-check'):
        from datetime import datetime, timedelta, timezone
        delay = 3600 if prompt.endswith('cancel-schedule-check') else 4
        c.create(token, dict(request_key='later', steps=[dict(mode='isolated', prompt='scheduled child')],
                             run_at=(datetime.now(timezone.utc) + timedelta(seconds=delay)).isoformat()))
        yield 'scheduled'
        return
    if prompt.endswith('sequence-test'):
        from agent import routes, stats_db
        with stats_db._connection() as conn:
            try:
                routes.principal(conn, token, allow_history=True)
            except PermissionError:
                pass
            else:
                raise AssertionError('peer received history or route permission')
        try:
            c.create(token, dict(request_key='git', mode='backing_git', prompt='commit'))
        except PermissionError:
            pass
        else:
            raise AssertionError('peer without roots received Git permission')
        first = 'hold child' if prompt.endswith('cancel-sequence-test') else (
            'fail child' if prompt.endswith('fail-sequence-test') else 'child one')
        c.create(token, dict(request_key='order', steps=[
            dict(mode='isolated', prompt=first), dict(mode='isolated', prompt='child two')]))
    elif 'Continuation of response #' in prompt:
        await asyncio.sleep(6 if 'hold child' in prompt else 1)
        yield {'_tool': {'name': 'Example', 'input': {'token': 'secret'}}}
        c.result(token, {'success': 'fail child' not in prompt})
        yield 'completed child'
        yield {'_stats': {'input_tokens': 11, 'output_tokens': 7}}
        return
    else:
        async for part in echo(prompt, **kw):
            yield part
        return
    yield 'declared'
runners.run_echo = scripted
uvicorn.main()
"""
        if port == remote:
            fake = home / "claude"
            fake.write_text("#!/bin/sh\necho remote-ready\nread code\n[ x$code = xtest-code ] && echo remote-ok\n")
            fake.chmod(0o700)
            bootstrap = f"from agent import auth_sessions as auth; auth.CLAUDE_PATH = {str(fake)!r}\n" + bootstrap
        process = subprocess.Popen([sys.executable, "-c", bootstrap, "agent.server:app",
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
            target = dict(alias="desk_testclaude", destination=f"{address}/testclaude")
            login = dict(harness="claudecode", remote=target)
            assert client.post("/auth/session", json=dict(login, mode="install")).status_code == 400
            started = client.post("/auth/session", json=login)
            assert started.is_success, started.text
            path = "/auth/session/" + started.json()["id"]
            with client.stream("GET", path + "/events") as events:
                output = b""
                for line in events.iter_lines():
                    if line.startswith("data:"):
                        output += base64.b64decode(line[5:].strip())
                        if b"remote-ready" in output:
                            break
                assert b"remote-ready" in output, output
                assert client.post(path + "/resize", json=dict(cols=90, rows=12)).is_success
                assert client.post(path + "/input", json={"data": "test-code\r"}).is_success
                wait_for(lambda: client.get(path).json()["state"] == "exited")
                assert client.get(path).json()["returncode"] == 0
            cancelled = client.post("/auth/session", json=login).json()["id"]
            path = "/auth/session/" + cancelled
            with client.stream("GET", path + "/events") as events:
                assert any("remote-ready" in base64.b64decode(line[5:]).decode()
                           for line in events.iter_lines() if line.startswith("data:"))
                assert client.post(path + "/cancel").is_success
            assert client.get(path).status_code == 404
            params = dict(alias="desk_testecho", destination=f"{address}/testecho")
            def setup(topic, action, **kwargs):
                response = client.post(f"/topics/{topic}/remote-code-roots", params=params,
                                       json=dict(action=action, **kwargs))
                assert response.is_success, response.text
                return response.json()
            assert setup("one.feature", "check") == {"missing": True}
            assert setup("notes.child", "memory_write", content="Desktop only")["content"] == "Desktop only"
            assert setup("notes", "memory_read")["content"] == "Desktop only"
            assert client.get("/topics/notes/memory").json()["content"] == ""
            assert setup("one", "save", code_roots=[str(tmp_path)]) == {"missing": False}
            assert setup("one.feature", "check") == {"missing": False}
            for name in ("two", "sequence", "fail", "cancel", "later", "offline"):
                assert setup(name, "skip") == {"missing": False}
            assert not rows(remote, "SELECT msg_id FROM peer_requests")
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
            assert rows(local, "SELECT substr(content,-5),session_turn_index FROM chat_messages WHERE role='assistant'") == [("first", 1)]
            assert rows(remote, "SELECT count(*) FROM peer_requests") == [(1,)]
            edit = dict(prefix="desk", agent="testecho", name="echo_remote", enabled=False)
            assert client.post("/config/peers/aliases", json=edit).is_success
            assert not any(a["name"] in {"desk_testecho", "echo_remote"} for a in client.get("/config/agents").json())
            inventory = client.get("/config/agents", headers={"X-Squid-Inventory": "1"}).json()
            assert next(a for a in inventory if a["name"] == "echo_remote")["enabled"] is False
            assert client.post("/config/peers/aliases", json=dict(edit, enabled=True)).is_success
            attachment = tmp_path / "sample.bin"
            attachment.write_bytes(b"peer snapshot")
            for topic in ("two", "one"):
                response = client.post("/chat", json=dict(agent="echo_remote", topic=topic, message="next",
                    attached_paths=[str(attachment)] if topic == "two" else []))
                assert "next" in response.text, response.text
            staged = Path((tmp_path / str(remote) / "snapshot-path").read_text())
            assert staged.name == attachment.name and staged != attachment
            wait_for(lambda: not staged.exists())
            assert attachment.read_bytes() == b"peer snapshot"
            wait_for(lambda: not rows(local, "SELECT 1 FROM remote_turns WHERE json_type(payload,'$.attachments') IS NOT NULL"))
            sessions = rows(remote, "SELECT session_id FROM chat_messages WHERE role='assistant' ORDER BY id")
            assert sessions[0] == sessions[2] != sessions[1]
            mirrored = client.get("/topics/one/session?agent=echo_remote").json()
            assert mirrored["session_id"].startswith("remote-")
            assert mirrored["session_id"] != sessions[0][0]
            assert mirrored["session_turn_count"] == 2
            uid = rows(remote, "SELECT uid FROM peer_agents WHERE name='testecho'")[0][0]
            assert rows(local, "SELECT agent_uid FROM remote_turns") == [(uid,)] * 3
            assert rows(local, "SELECT count(*) FROM run_events WHERE event_type='stats'") == [(3,)]
            with client.stream("POST", "/chat", json=dict(agent="echo_remote", topic="one", message="cancel")) as response:
                assert response.status_code == 200
                mid = wait_for(lambda: rows(local, "SELECT msg_id FROM remote_turns WHERE remote_id IS NOT NULL "
                                                  "ORDER BY msg_id LIMIT 1 OFFSET 3"))[0][0]
                assert client.post("/cmd", json=dict(command="stop_msg", msg_id=mid)).json()["pending"]
                wait_for(lambda: rows(local, "SELECT id FROM chat_messages WHERE status='cancelled'"))
                assert rows(remote, "SELECT count(*) FROM chat_messages WHERE status='cancelled'") == [(1,)]
            pin = rows(local, "SELECT id FROM chat_messages WHERE role='assistant' AND topic='two'")[0][0]
            for adhoc, prompt in enumerate(("verify-pin", "verify-adhoc-pin")):
                response = client.post("/chat", json=dict(agent="echo_remote", topic="one", message=prompt,
                                                           adhoc=bool(adhoc), pinned_ids=[pin]))
                assert "received pin" in response.text, response.text
                context = rows(remote, f"SELECT context FROM chat_messages WHERE role='user' AND content='{prompt}'")
                metadata = json.loads(context[0][0])
                assert metadata["pins"] == [] and metadata["forwarded"]["host"] == "laptop"
                assert metadata["forwarded"]["pins"][0]["user"] == "next"
                assert json.loads(rows(local, f"SELECT context FROM chat_messages WHERE content='{prompt}'")[0][0])["pins"] == [pin]
            after_pin = client.get("/topics/one/session?agent=echo_remote").json()
            assert after_pin["session_id"] == mirrored["session_id"]
            assert after_pin["session_turn_count"] == 4
            assert after_pin["injected_ids"] == [pin]
            response = client.post("/chat", json=dict(agent="echo_remote", topic="sequence", message="sequence-test"))
            assert "declared" in response.text, response.text
            processes[-1].kill()
            processes[-1].wait()
            client.close()
            wait_for(lambda: rows(remote, "SELECT count(*) FROM continuations WHERE state='successful'") == [(2,)])
            client = start(local)
            wait_for(lambda: rows(local, "SELECT count(*) FROM chat_messages WHERE topic='sequence' "
                                      "AND role='assistant' AND status='done'") == [(3,)])
            messages = rows(local, "SELECT id,reply_to,content FROM chat_messages WHERE topic='sequence' ORDER BY id")
            assert [r[2] for r in messages[2:]] == ['child one', 'completed child', 'child two', 'completed child']
            assert [r[1] for r in messages[2:]] == [r[0] for r in messages[1:-1]]
            assert rows(local, "SELECT count(*) FROM continuations") == [(0,)]
            assert rows(local, "SELECT agent_uid FROM remote_turns WHERE parent_id IS NOT NULL") == [(uid,)] * 2
            for mid, _, _ in messages[3::2]:
                events = rows(local, f"SELECT event_type,payload FROM run_events WHERE msg_id={mid} "
                                     "AND event_type IN ('tool','stats') ORDER BY seq")
                assert [r[0] for r in events] == ['tool', 'stats']
                assert 'secret' not in events[0][1]
                assert json.loads(events[1][1])['input_tokens'] == 11
            for action, expected in [('fail', 'error'), ('cancel', 'cancelled')]:
                response = client.post("/chat", json=dict(agent="echo_remote", topic=action,
                                                            message=action + "-sequence-test"))
                assert "declared" in response.text
                child = wait_for(lambda: rows(local, f"SELECT id FROM chat_messages WHERE topic='{action}' "
                                                    "AND source='continuation' AND role='assistant'"))[0][0]
                if action == 'cancel':
                    assert client.post("/cmd", json=dict(command="stop_msg", msg_id=child)).json()["pending"]
                wait_for(lambda: rows(local, f"SELECT status FROM chat_messages WHERE id={child}") == [(expected,)])
                assert rows(local, f"SELECT count(*) FROM chat_messages WHERE topic='{action}'") == [(4,)]
            assert rows(remote, "SELECT count(*) FROM continuations WHERE prompt='child two'") == [(1,)]
            for topic, message in (("later", "cancel-schedule-check"), ("offline", "schedule-check")):
                with client.stream("POST", "/chat", json=dict(agent="echo_remote", topic=topic,
                                                               message=message)) as response:
                    assert response.is_success
                    item = wait_for(lambda: next((r for r in client.get("/flow-status").json()["schedules"]
                                                  if r["topic"] == topic), None))
                    assert item["prompt_preview"] == "scheduled child"
                    if topic == "later":
                        assert client.post("/flow-status/" + item["id"] + "/cancel",
                                           headers={"x-squid-action": "cancel"}).is_success
                        wait_for(lambda: rows(remote, "SELECT state FROM continuations WHERE prompt='scheduled child'")
                                 == [("cancelled",)])
                    else:
                        processes[-1].kill()
                        processes[-1].wait()
            client.close()
            wait_for(lambda: rows(remote, "SELECT count(*) FROM continuations WHERE prompt='scheduled child' "
                                         "AND state='successful'") == [(1,)])
            client = start(local)
            wait_for(lambda: rows(local, "SELECT count(*) FROM chat_messages WHERE topic='offline' "
                                        "AND role='assistant' AND status='done'") == [(2,)])
            assert not client.get("/flow-status").json()["schedules"]
            response = client.post("/chat", json=dict(agent="echo_remote", topic="passes",
                                                       message="loop-check", loop_passes=3))
            assert "loop answer" in response.text, response.text
            wait_for(lambda: rows(local, "SELECT count(*) FROM chat_messages WHERE topic='passes' "
                                         "AND role='assistant' AND status='done'") == [(2,)])
            assert rows(remote, "SELECT reason FROM continuations WHERE loop_passes>0") == [('loop_complete',)]
            assert rows(local, "SELECT count(*) FROM continuations") == [(0,)]
            assert rows(local, "SELECT adhoc FROM chat_messages WHERE topic='passes' AND role='assistant'") == [(0,), (0,)]
            assert rows(remote, "SELECT m.adhoc FROM chat_messages m JOIN continuations c ON c.child_id=m.id WHERE c.loop_passes>0") == [(0,)]
            response = client.post("/chat", json=dict(agent="echo_remote", topic="freshpasses",
                                                       message="fresh-loop-check", adhoc=True, lookback=4, loop_passes=2))
            assert "loop answer" in response.text
            wait_for(lambda: rows(local, "SELECT adhoc FROM chat_messages WHERE topic='freshpasses' "
                                         "AND role='assistant' AND status='done'") == [(1,), (1,)])
            child = rows(local, "SELECT id FROM chat_messages WHERE topic='freshpasses' "
                                "AND role='assistant' AND source='continuation'")[0][0]
            item = client.get("/history/by-ids", params={"ids": child}).json()["items"][0]
            assert (item["loop_pass"], item["loop_passes"], item["loop_lookback"]) == (2, 2, 4)
            route = "#handoff@echo_remote>@desk_testreview"
            response = client.post("/chat", json=dict(agent="echo_remote", topic="handoff", message="flow-check",
                                                       flow_route=route))
            assert "origin answer" in response.text, response.text
            wait_for(lambda: rows(local, "SELECT status FROM flow_runs WHERE route='" + route + "'") == [('completed',)])
            assert rows(local, "SELECT content FROM chat_messages WHERE topic='handoff' AND role='assistant' "
                               "ORDER BY id") == [('origin answer',), ('completed child',), ('review answer',)]
            assert rows(local, "SELECT m.topic,count(*),sum(json_extract(e.payload,'$.output_tokens')) "
                               "FROM run_events e JOIN chat_messages m ON m.id=e.msg_id WHERE e.event_type='stats' "
                               "AND m.topic IN ('passes','handoff') GROUP BY m.topic ORDER BY m.topic") == [
                                   ('handoff', 3, 25), ('passes', 2, 16)]
            assert rows(remote, "SELECT count(*) FROM peer_sequence_grants WHERE flow_pin IS NOT NULL") == [(2,)]
            links = rows(local, "SELECT id,remote_topic FROM remote_conversations WHERE topic='one'")
            assert links == rows(remote, "SELECT id,topic FROM peer_conversations WHERE origin_topic='one'")
            assert len(links) == 1 and links[0][1] == "one.laptop"
            assert rows(remote, "SELECT count(*) FROM peer_conversation_turns t JOIN peer_conversations c "
                                "ON c.id=t.conversation_id WHERE c.origin_topic='sequence'") == [(3,)]
            def status(side, topic, agent):
                return side.get("/config/peers/conversation", params=dict(topic=topic, agent=agent)).json()
            wait_for(lambda: status(client, "one", "echo_remote") == dict(
                host=address, topic="one.laptop", status="Connected"))
            assert client.get("/config/peers/conversation", params=dict(
                topic="one", agent="echo_remote", destination=f"{address}/another_agent")).json() == {}
            assert status(remote_client, "one.laptop", "testecho") == dict(
                host="This host", peer="laptop", topic="one", status="Connected")
            assert status(remote_client, "one.laptop", "testreview") == {}
            assert status(remote_client, "one", "testecho") == {}
            # Each side evaluates its own memory. A local denial does not block desktop prompts.
            assert client.put("/topics/one/memory", json={"content": "---\nsquid:\n  deny_providers: [desk/echo]\n---\nlaptop-only"}).is_success
            assert remote_client.put("/topics/one/memory", json={"content": "desktop-only"}).is_success
            blocked = client.post("/chat", json=dict(agent="echo_remote", topic="one", message="blocked"))
            assert blocked.status_code == 403, blocked.text
            response = remote_client.post("/chat", json=dict(topic="one.laptop", agent="testecho",
                                                              message="desktop reply"))
            assert "desktop reply" in response.text and "desktop-only" in response.text, response.text
            wait_for(lambda: rows(local, "SELECT status FROM chat_messages WHERE topic='one' AND role='assistant' "
                                         "AND source='peer'") == [('done',)])
            assert rows(local, "SELECT content FROM chat_messages WHERE topic='one' AND role='user' AND source='peer'") == [('desktop reply',)]
            assert rows(local, "SELECT count(*) FROM remote_turns r JOIN run_events e USING(msg_id) "
                               "WHERE json_extract(r.payload,'$.reverse') IS NOT NULL AND event_type='stats'") == [(1,)]
            # While disconnected, author a desktop sequence and lose the live stream.
            processes[-1].kill()
            processes[-1].wait()
            client.close()
            response = remote_client.post("/chat", json=dict(topic="one.laptop", agent="testecho",
                                                              message="desktop-chain"))
            assert "desktop root" in response.text, response.text
            wait_for(lambda: rows(remote, "SELECT count(*) FROM continuations WHERE topic='one.laptop' "
                                          "AND state NOT IN ('waiting','eligible','claimed','running')") == [(2,)])
            with sqlite3.connect(tmp_path / str(remote) / ".squid/squid.db") as conn:
                conn.execute("DELETE FROM run_events")
            client = start(local)
            wait_for(lambda: rows(local, "SELECT status FROM chat_messages WHERE topic='one' AND role='assistant' "
                                         "AND source='continuation' ORDER BY id") == [('done',), ('error',)])
            replayed = rows(local, "SELECT id,reply_to,content,session_id FROM chat_messages WHERE topic='one' "
                                   "AND source IN ('peer','continuation') ORDER BY id")
            assert [r[2] for r in replayed[2:]] == ['desktop-chain', 'desktop root', 'desktop child',
                                                    'completed child', 'fail child', 'completed child']
            assert [r[1] for r in replayed[3:]] == [r[0] for r in replayed[2:-1]]
            assert all(r[3] is None for r in replayed[::2])
            assert all(r[3] == mirrored["session_id"] for r in replayed[1::2])
            assert rows(local, "SELECT count(*) FROM remote_turns r JOIN run_events e USING(msg_id) "
                               "WHERE json_extract(r.payload,'$.reverse') IS NOT NULL AND event_type='stats'") == [(3,)]
            assert rows(local, "SELECT count(*) FROM continuations") == [(0,)]
            for author in (client, remote_client):
                with remote_client.stream("POST", "/chat", json=dict(topic="one.laptop", agent="testecho",
                                                                      message="desktop cancellation")) as response:
                    assert response.status_code == 200
                    local_id, remote_id = wait_for(lambda: rows(local, "SELECT r.msg_id,r.remote_id FROM remote_turns r "
                        "JOIN chat_messages m ON m.id=r.msg_id WHERE m.source='peer' AND m.status='pending'"))[0]
                    author.post("/cmd", json=dict(command="stop_msg", msg_id=local_id if author is client else remote_id))
                    wait_for(lambda: rows(local, f"SELECT status FROM chat_messages WHERE id={local_id}") == [('cancelled',)])
                    assert rows(remote, f"SELECT status FROM chat_messages WHERE id={remote_id}") == [('cancelled',)]
            assert client.put("/topics/one/memory", json={"content": "laptop-only"}).is_success
            assert remote_client.put("/topics/one/memory", json={"content": "---\nsquid:\n  deny_providers: [echo]\n  code_roots_skipped: true\n---"}).is_success
            blocked = client.post("/chat", json=dict(agent="echo_remote", topic="one", message="remote blocked",
                                                     include_topic_memory=True))
            assert "provider_denied" in blocked.text and "laptop-only" not in blocked.text, blocked.text
            assert rows(remote, "SELECT m.session_id FROM peer_conversation_turns t JOIN chat_messages m "
                                "ON m.id=t.msg_id WHERE m.source='human' AND m.topic='one.laptop' ORDER BY m.id LIMIT 1") == [sessions[0]]
            assert remote_client.post("/chat", json=dict(topic="one.laptop", agent="testreview",
                                                          message="wrong agent")).status_code == 403
            # Preserve an unrelated same-name desktop session and inherit only desktop memory.
            assert "private-result" in remote_client.post("/chat", json=dict(
                topic="project.feature.laptop", agent="testecho", message="private-collision")).text
            for side, label, provider in ((client, "laptop", "desk/echo"), (remote_client, "desktop", "echo")):
                memory = f"---\nsquid:\n  code_roots: [/{label}-root]\n  allow_providers: [{provider}]\n---\n{label}-memory"
                assert side.put("/topics/project/memory", json={"content": memory}).is_success
            laptop = dict(topic="project.feature", agent="echo_remote", include_topic_memory=True)
            desktop = dict(topic="project.feature.1.laptop", agent="testecho")
            with client.stream("POST", "/chat", json=dict(laptop, message="fifo-first")) as first:
                assert first.is_success
                wait_for(lambda: (tmp_path / str(remote) / "started").exists())
                with remote_client.stream("POST", "/chat", json=dict(desktop, message="fifo-second")) as second:
                    assert second.is_success
                    assert rows(remote, "SELECT status FROM chat_messages WHERE topic='project.feature.1.laptop' "
                                        "AND role='assistant' ORDER BY id") == [('pending',), ('pending',)]
                    (tmp_path / str(remote) / "release").touch()
                    assert b"fifo-first complete" in first.read()
                    assert b"fifo-second complete" in second.read()
            wait_for(lambda: rows(local, "SELECT content FROM chat_messages WHERE topic='project.feature' "
                                         "AND role='assistant' ORDER BY id") == [('fifo-first complete',), ('fifo-second complete',)])
            # Restart the execution host and resume the same link and session.
            remote_client.close()
            processes[0].kill()
            processes[0].wait()
            remote_client = start(remote)
            assert "fifo-restart complete" in client.post("/chat", json=dict(laptop, message="fifo-restart")).text
            wait_for(lambda: status(client, "project.feature", "echo_remote").get("status") == "Connected")
            assert rows(local, "SELECT count(*),sum(json_extract(e.payload,'$.output_tokens')) FROM run_events e "
                               "JOIN chat_messages m ON m.id=e.msg_id WHERE m.topic='project.feature' "
                               "AND e.event_type='stats'") == [(3, 15)]
            assert rows(local, "SELECT count(*) FROM chat_messages WHERE topic='project.feature'") == [(6,)]
            assert rows(local, "SELECT count(*) FROM chat_messages WHERE content LIKE '%private-result%' "
                               "OR session_id='desktop-private-session'") == [(0,)]
            kid = remote_client.get("/config/peers").json()["keys"][0]["id"]
            assert remote_client.delete("/config/peers/keys/" + kid).is_success
            assert status(remote_client, "one.laptop", "testecho")["status"] == "Revoked"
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


def test_forwarded_pin_source_distinguishes_unknown_agent_from_lookback():
    from agent import remote_squid as peer
    history = [{"content": "question"}, {"content": "answer", "topic": "source", "agent": None},
               {"content": "previous"}, {"content": "response"}]
    pins = peer.context_pairs(history, "current", "destination")
    assert [(pin["topic"], pin["agent"]) for pin in pins] == [("source", "_"), ("current", "destination")]
    assert "From #source@_:" in peer.forwarded_prefix(pins, False)


def test_mirrored_session_follows_current_host_lane(tmp_path, monkeypatch):
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    record = dict(token="token", epoch="epoch", providers={"worker": "echo"},
                  profiles={"worker": {"agent_uid": "current"}})
    monkeypatch.setattr(peer, "pairing", lambda *_: record)
    endpoint = "desk:443/worker"

    def mirror(rid, sid, uid="current", **payload):
        user = db.insert_user_message("topic", "alias", "prompt")
        mid = db.insert_assistant_message("topic", "alias", user)
        db.update_assistant_message(mid, "answer", sid)
        with db._connection() as conn:
            conn.execute("""INSERT INTO remote_turns(msg_id,endpoint,principal,payload,remote_id,agent_uid)
                            VALUES (?,?,?,?,?,?)""",
                         (mid, endpoint, peer.identity(record), json.dumps(payload), rid, uid))

    mirror(20, "active", origin_epoch="origin")
    mirror(10, "late-replay", reverse="link")
    mirror(30, "loop", loop_passes=2)
    mirror(40, "replaced", uid="old", origin_epoch="origin")
    assert peer.mirrored_session("topic", endpoint)["session_id"] == "active"
    mirror(50, "reply", reverse="link")
    assert peer.mirrored_session("topic", endpoint)["session_id"] == "reply"
    record["profiles"]["worker"]["agent_uid"] = "new"
    assert peer.mirrored_session("topic", endpoint) is None


def test_stats_arrive_during_snapshot(tmp_path, monkeypatch):
    from agent import remote_squid as peer, stats_db as db
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    mid = db.insert_assistant_message("topic", "agent", db.insert_user_message("topic", "agent", "prompt"))
    get_message = db.get_message

    def finish_after_read(msg_id):
        row = get_message(msg_id)
        if row["status"] == "pending":
            db.ensure_session_turn_index(mid, "private")
            db.insert_run_event(mid, 1, "stats", '{"session_id":"private","session_turn_count":1}')
            db.update_assistant_message(mid, "answer", "private")
        return row

    monkeypatch.setattr(db, "get_message", finish_after_read)
    live = peer.snapshot(mid, 0, "pairing")
    assert live["events"][0][1] == "stats" and "final" not in live
    assert live["session"]["count"] == 1
    assert "private" not in json.dumps(live)
    assert live["session"] == peer.snapshot(mid, 1, "pairing")["session"]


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
    result = peer.snapshot(mid, 0, "pairing")
    assert result["session"]["count"] == 1
    assert result["session"] != peer.snapshot(mid, 0, "other")["session"]
    for bad in ({"key": "invalid", "count": 1}, {**result["session"], "count": True}):
        with pytest.raises(ValueError):
            peer._validate_snapshot(dict(result, session=bad), 0)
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
    monkeypatch.setattr(peers, "hosts", lambda **kw: [dict(host=h, aliasPrefix=h, aliases={}, importProviders=None, removed=[]) for h in ("desk", "vm")])
    monkeypatch.setattr(peers, "outgoing", lambda host: dict(
        token=host, epoch="epoch", checked="", mappings={}, providers={"a": "remote", "b": "remote"},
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


def test_provider_mapping_groups_manual_agents_and_survives_refresh(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, providers

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials.sqlite3")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(peers.stats_db, "list_agents", lambda: [])
    monkeypatch.setattr(providers, "PROVIDERS", {"local": SimpleNamespace(gauge=SimpleNamespace(type="codex"))})
    agents = dict(a="work", b="work", c="other", auto="work", different="work")
    profiles = {agent: {"gauge": "codex"} for agent in agents}
    profiles["auto"]["account"] = "verified"
    profiles["different"]["gauge"] = "claude"
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=("epoch", agents, profiles)))
    host = "desk:443"
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert asyncio.run(peers.add(dict(prefix="desk", host=host, token=token))) == {"ok": True}
    body = dict(prefix="desk", remote="work", gauge="codex", provider="local")
    assert peers.map_account(body) == {"ok": True}
    assert peers.outgoing(host)["mappings"] == {"a": "local", "b": "local"}
    agents["new"] = "work"
    profiles["new"] = {"gauge": "codex"}
    assert asyncio.run(peers.add(dict(prefix="desk", refresh=True))) == {"ok": True}
    assert peers.outgoing(host)["mappings"] == {"a": "local", "b": "local", "new": "local"}
    assert peers.map_account(dict(body, provider="")) == {"ok": True}
    assert peers.outgoing(host)["mappings"] == {}


@pytest.mark.parametrize("login_changed", [False, True])
def test_stale_refresh_preserves_provider_and_login(tmp_path, monkeypatch, login_changed):
    import asyncio
    from types import SimpleNamespace
    from agent import instance_auth, peer_settings as peers, providers

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials.sqlite3")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(peers.stats_db, "list_agents", lambda: [])
    monkeypatch.setattr(providers, "PROVIDERS", {"local": SimpleNamespace(gauge=SimpleNamespace(type="codex"))})
    refresh = dict(prefix="desk", refresh=True)
    replies = iter(["old", "stale", "current"])

    async def discover(host, token):
        provider = next(replies)
        if provider == "stale":
            assert await peers.add(refresh) == {"ok": True}
            if not login_changed:
                assert peers.map_account(dict(prefix="desk", remote="current", gauge="codex",
                                              provider="local")) == {"ok": True}
        if login_changed and provider == "current":
            return "epoch", {"worker": "old"}, {"worker": {"gauge": "codex", "account": "a" * 64}}
        if provider == "stale":
            provider = "old"
        return "epoch", {"worker": provider}, {"worker": {"gauge": "codex"}}

    monkeypatch.setattr(peers, "discover", discover)
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert asyncio.run(peers.add(dict(prefix="desk", host="desk:443", token=token))) == {"ok": True}
    assert asyncio.run(peers.add(refresh)).status_code == 409
    record = peers.outgoing("desk:443")
    if login_changed:
        assert record["profiles"]["worker"]["account"] == "a" * 64
        assert record["mappings"] == {}
    else:
        assert record["providers"] == {"worker": "current"}
        assert record["mappings"] == {"worker": "local"}


@pytest.mark.parametrize("stem", ["r", "r_"])
def test_peer_aliases_are_local_and_persist_on_refresh(tmp_path, monkeypatch, stem):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, stats_db as db

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(db, "list_agents", lambda: [{"name": "local"}])
    agents = {"codex": "work"}
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=("epoch", agents, {})))
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    body = dict(prefix="desk", host="desk:443", aliasPrefix=stem, token=token)
    assert asyncio.run(peers.add(body)) == {"ok": True}
    assert peers.destinations() == {stem + "codex": "desk:443/codex"}
    assert asyncio.run(peers.add(dict(body, prefix="second", host="other"))).status_code == 409
    edit = dict(prefix="desk", agent="codex", name="review", enabled=False)
    assert peers.edit_alias(dict(edit, name="local")).status_code == 409
    assert peers.edit_alias(edit) == {"ok": True}
    assert peers.destinations() == {}
    agents["new"] = "work"
    assert asyncio.run(peers.add(dict(prefix="desk", refresh=True))) == {"ok": True}
    assert peers.destinations() == {stem + "new": "desk:443/new"}
    assert peers.hosts()[0]["aliases"]["codex"] == {"name": "review", "enabled": False}
    assert peers.edit_alias(dict(edit, enabled=True)) == {"ok": True}
    assert peers.destinations()["review"] == "desk:443/codex"
    assert peers.edit_alias(dict(prefix="desk", aliasPrefix="x_")) == {"ok": True}
    assert peers.destinations() == {"review": "desk:443/codex", "x_new": "desk:443/new"}


def test_prefix_changes_preserve_custom_aliases_and_disabled_defaults(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, stats_db as db

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(db, "list_agents", lambda: [])
    agents = {"codex": "work", "review-v2": "work"}
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=("epoch", agents, {})))
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert asyncio.run(peers.add(dict(prefix="desk", host="desk", token=token))) == {"ok": True}
    edit = dict(prefix="desk", agent="codex", name="rcodex", enabled=True)
    assert peers.edit_alias(edit) == {"ok": True}
    toggle = dict(prefix="desk", agent="review-v2", name="desk_review-v2", enabled=False)
    assert peers.edit_alias(toggle) == {"ok": True}
    assert peers.edit_alias(dict(toggle, name="bad.alias")).status_code == 400
    assert peers.edit_alias(dict(prefix="desk", aliasPrefix="r")) == {"ok": True}
    assert peers.edit_alias(dict(edit, enabled=False)) == {"ok": True}
    assert peers.edit_alias(dict(prefix="desk", aliasPrefix="x")) == {"ok": True}
    assert peers.hosts()[0]["aliases"] == {
        "codex": {"name": "rcodex", "enabled": False},
        "review-v2": {"name": "xreview-v2", "enabled": False},
    }
    assert peers.edit_alias(dict(toggle, name="xreview-v2", enabled=True)) == {"ok": True}
    assert peers.destinations() == {"xreview-v2": "desk:443/review-v2"}


def test_native_subscription_mapping(monkeypatch):
    from types import SimpleNamespace
    from agent import peer_settings as peers, providers

    local = SimpleNamespace(gauge=SimpleNamespace(type="squid"), subscription_harness="claudecode")
    monkeypatch.setattr(providers, "PROVIDERS", {"enterprise": local})
    profile = dict(gauge="claude", subscription_harness="claudecode")
    record = dict(providers={"worker": "personal"}, profiles={"worker": profile},
                  mappings={"worker": "enterprise"})
    assert peers.match_profile(profile, "key", "enterprise") == "enterprise"
    assert peers.manual_target(record, "worker", "personal", profile) == "enterprise"
    for harness in ("codex", None):
        changed = dict(profile, subscription_harness=harness)
        assert peers.manual_target(record, "worker", "personal", changed) is None
        assert peers.match_profile(dict(changed, gauge="squid"), "key", "enterprise") is None
    assert peers.match_profile({"gauge": "squid"}, "key", "enterprise") == "enterprise"


@pytest.mark.parametrize("mapped", [None, "personal"])
def test_execution_claim_and_usage_survive_restart(tmp_path, monkeypatch, mapped):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    monkeypatch.setattr(peer, "launch", lambda *_: None)
    record = dict(token="key", epoch="epoch", prefix="desk", providers={"echo": "original"})
    monkeypatch.setattr(peer, "pairing", lambda *_: record)

    def register():
        mid = db.insert_assistant_message("topic", "desk_echo", db.insert_user_message("topic", "desk_echo", "hi"))
        peer.register(mid, "desk_echo", "desk:443/echo", "topic", "hi", False, [], record)
        return mid

    mid = register()
    record.update(prefix="renamed", providers={"echo": "replacement"})
    stamp = "2026-08-28T23:59:59Z"
    stats = dict(model="test", input_tokens=11, output_tokens=7, cost_usd=0.25)
    monkeypatch.setattr(peer.peer_settings, "manual_target", lambda *_: mapped)
    frame = dict(remote_id=42, profile=dict(provider="original", gauge="squid"), events=[[5, "stats", json.dumps(stats)]], times={"5": stamp},
                 final=dict(status="done", content="ok", context=[], completed_at=stamp))
    for turn in (mid, register()):
        socket = AsyncMock()
        socket.__aenter__.return_value = socket
        socket.recv.side_effect = [json.dumps(dict(v=1, epoch="epoch")), json.dumps(frame)]
        monkeypatch.setattr(peer, "DirectConnection", lambda *args, **kwargs: socket)
        asyncio.run(peer.observe(turn))
        db.init_db()
    assert db.get_message(mid)["status"] == "done"
    assert db.get_message(turn)["status"] == "error"
    rows = db.get_stats_by_turn(host="desk:443", days=0)
    usage = [row for row in rows if row["input_tokens"] is not None]
    assert len(usage) == 1
    assert usage[0]["provider"] == (mapped or "desk/original")
    assert usage[0]["remote_provider"] == "original"
    assert all(usage[0][key] == value for key, value in stats.items())


@pytest.mark.parametrize("mode", ["isolated", "backing_git", "dependency_sync"])
def test_peer_sequence_replay_scope_and_expiry(tmp_path, monkeypatch, mode):
    from agent import peer_sequences as sequence, remote_squid as peer, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()

    def turn():
        return db.insert_assistant_message("topic", "a", db.insert_user_message("topic", "a", "query"))

    root, unrelated, child, mirror = turn(), turn(), turn(), turn()
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_sequence_grants(msg_id,provider) VALUES (?,'provider')", (root,))
        conn.execute("""INSERT INTO continuations(id,parent_id,origin_parent_id,child_id,request_key,
            mode,topic,agent,state,created,prompt,owner_json)
            VALUES('step',?,?,?,'k',?,'topic','a','successful',0,'follow up',?)""",
            (root, root, child, mode, json.dumps(dict(kind='peer', parent_id=root))))
        conn.execute("""INSERT INTO remote_turns(msg_id,endpoint,principal,payload,epoch,remote_id)
            VALUES(?,'host:443/a','owner','{}','db',?)""", (mirror, root))
        conn.execute("INSERT INTO remote_progress VALUES(?,7,NULL,'personal')", (mirror,))
    assert sequence.select_turn(root, child) == child
    for other in (unrelated, mirror):
        with pytest.raises(PermissionError):
            sequence.select_turn(other, child)
        with pytest.raises(PermissionError):
            sequence.select_turn(root, other)
    db.insert_run_event(child, 4, 'stats', '{"output_tokens":7}')
    with db._connection() as conn:
        conn.execute("DELETE FROM run_events WHERE msg_id=?", (child,))
    assert peer.snapshot(child, 0)['events'] == [[4, 'stats', '{"output_tokens": 7}']]
    frame = dict(final=dict(status='done'))
    sequence.advance(root, root, frame)
    local = sequence.mirror(mirror, frame['next'])
    db.init_db()
    assert sequence.mirror(mirror, frame['next']) == local
    with pytest.raises(PermissionError):
        sequence.mirror(mirror, dict(id=unrelated, prompt='other'))
    with db._connection() as conn:
        assert tuple(conn.execute("SELECT cursor,local_provider FROM remote_progress WHERE msg_id=?",
                                  (local,)).fetchone()) == (0, 'personal')
        assert conn.execute("SELECT count(*) FROM chat_messages WHERE source='continuation'").fetchone()[0] == 2


def test_remote_agent_stats_follow_identity_not_alias(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "stats")
    db.init_db()
    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    profile = {"gauge": "codex", "agent_uid": "a" * 32}
    epoch = "e" * 64
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=(epoch, {"worker": "work"}, {"worker": profile})))
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert asyncio.run(peers.add(dict(prefix="desk", host="desk:443", token=token))) == {"ok": True}

    def record(alias, tokens, uid):
        mid = db.insert_assistant_message("topic", alias, db.insert_user_message("topic", alias, "hi"))
        with db._connection() as conn:
            conn.execute("""INSERT INTO remote_turns(msg_id,endpoint,principal,payload,epoch,agent_uid)
                VALUES(?,'desk:443/worker','key','{}',?,?)""", (mid, epoch, uid))
        db.insert_run_event(mid, 1, "stats", json.dumps(dict(output_tokens=tokens)))
        db.update_assistant_message(mid, "ok", None)
        return mid

    old = record("desk_worker", 3, profile["agent_uid"])
    assert peers.edit_alias(dict(prefix="desk", aliasPrefix="r_")) == {"ok": True}
    assert db.get_stats_filter_options()["agents"] == ["r_worker"]
    record("r_worker", 5, profile["agent_uid"])
    assert peers.edit_alias(dict(prefix="desk", agent="worker", name="review", enabled=True)) == {"ok": True}
    db.init_db()
    assert db.get_message(old)["agent"] == "desk_worker"
    assert {r["remote_agent_id"] for r in db.get_stats_by_turn(agent="review")} == {epoch + "/" + "a" * 32}
    assert db.get_stats_by_agent(agent="review")[0]["output_tokens"] == 8
    assert db.get_stats_by_breakdown(agent="review")[0]["output_tokens"] == 8
    assert not db.get_stats_by_turn(agent="desk_worker")
    profile["agent_uid"] = "b" * 32
    assert asyncio.run(peers.add(dict(prefix="desk", refresh=True))) == {"ok": True}
    record("review", 13, profile["agent_uid"])
    record("review", 2, None)
    assert db.get_aggregated_stats(agent="review")[0]["output_tokens"] == 13
    assert db.get_stats_by_topic(agent="review")[0]["output_tokens"] == 13
    assert sorted(r["output_tokens"] for r in db.get_stats_by_agent()) == [2, 8, 13]
    assert len(db.get_stats_filter_options()["agents"]) == 3


def test_remote_agent_migration_and_replacement(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import remote_squid as peer, server, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "stats")
    db.init_db()
    db.upsert_agent("worker", "codex", None, None)
    with db._connection() as conn:
        conn.execute("DROP TRIGGER peer_agent_created")
        conn.execute("DROP TABLE peer_agents")
        conn.execute("ALTER TABLE remote_turns DROP COLUMN agent_uid")
    db.init_db()
    uid = db.peer_agent("worker")["uid"]
    assert db.peer_agent("worker")["legacy_lane"]
    db.upsert_agent("worker", "codex", None, "new-model")
    db.init_db()
    assert db.peer_agent("worker")["uid"] == uid
    lanes = []

    async def prepare(**kwargs):
        lanes.append(kwargs["topic"])
        user = db.insert_user_message(kwargs["topic"], "worker", "hello", source="peer")
        return {"asst_msg_id": db.insert_assistant_message(kwargs["topic"], "worker", user, source="peer")}

    monkeypatch.setattr(server, "_prepare_chat_turn", prepare)
    monkeypatch.setattr(server, "_run_realtime_chat", AsyncMock())
    payload = dict(request_id="a" * 32, message="hello", topic="one", agent="worker",
                   agent_uid=uid, provider=None, adhoc=False)
    original = asyncio.run(peer._start("owner", payload, None))
    assert lanes == ["peer_" + hashlib.sha256(json.dumps(["owner", "worker", "one"]).encode()).hexdigest()]
    db.delete_agent("worker")
    db.upsert_agent("worker", "codex", None, "new-model")
    replacement = db.peer_agent("worker")["uid"]
    assert replacement != uid
    assert asyncio.run(peer._start("owner", payload, None, observe_only=True)) == original
    fresh = dict(payload, request_id="b" * 32)
    with pytest.raises(peer.StartRefused, match="replaced"):
        asyncio.run(peer._start("owner", fresh, None))
    assert asyncio.run(peer._start("owner", dict(fresh, agent_uid=replacement), None)) != original
    assert lanes[0] != lanes[1]


@pytest.mark.asyncio
async def test_refresh_changes_native_choices_even_with_same_gauge(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, providers

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(peers.stats_db, "list_agents", lambda: [])
    monkeypatch.setattr(providers, "PROVIDERS", {
        "claude_personal": SimpleNamespace(subscription_harness="claudecode", gauge=SimpleNamespace(type="claude")),
        "codex_personal": SimpleNamespace(subscription_harness="codex", gauge=SimpleNamespace(type="codex")),
    })
    profile = dict(gauge="squid", subscription_harness="claudecode")
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=(
        "epoch", {"worker": "enterprise"}, {"worker": profile})))
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert await peers.add(dict(prefix="desk", host="desk:443", token=token)) == {"ok": True}
    assert peers.settings()["hosts"][0]["accounts"]["worker"]["choices"] == ["claude_personal"]
    mapping = dict(prefix="desk", remote="enterprise", gauge="squid", provider="claude_personal")
    assert peers.map_account(mapping) == {"ok": True}
    profile["subscription_harness"] = "codex"
    assert await peers.add(dict(prefix="desk", refresh=True)) == {"ok": True}
    account = peers.settings()["hosts"][0]["accounts"]["worker"]
    assert account["changed"] and account["local"] is None
    assert account["choices"] == ["codex_personal"]
    assert peers.map_account(mapping).status_code == 409


def test_remote_loop_scope_pins_settings_across_passes(monkeypatch):
    from types import SimpleNamespace
    from agent import continuations, remote_squid, server, stats_db

    config = dict(harness="codex", model="original", cwd=None)
    runtime = SimpleNamespace(fingerprint="first")
    monkeypatch.setattr(stats_db, "get_agent", lambda _: config)
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda _: (None, None, None, runtime))
    actual = continuations.capture_scope([], None)
    row = dict(agent="worker", owner_json=json.dumps(dict(kind="peer", roots=[])),
               loop_passes=3, scope_json=json.dumps(actual))
    assert not continuations.scope_matches(row, actual)
    row["scope_json"] = json.dumps(dict(actual, peer_loop=remote_squid.loop_pin(config, runtime)))
    assert continuations.scope_matches(row, actual)
    config["model"] = "replacement"
    assert not continuations.scope_matches(row, actual)
    config["model"] = "original"
    runtime.fingerprint = "second"
    assert not continuations.scope_matches(row, actual)


def test_local_peer_imports_survive_refresh_and_check_restored_names(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, stats_db as db

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    local = [{"name": "desk_private"}]
    monkeypatch.setattr(db, "list_agents", lambda: local)
    agents = {"writer": "work", "private": "personal", "legacy": None}
    discover = AsyncMock(return_value=("epoch", agents, {}))
    monkeypatch.setattr(peers, "discover", discover)
    body = dict(prefix="desk", host="desk:443", token="sqd_" + "a" * 24 + "_" + "b" * 64)
    assert asyncio.run(peers.add(dict(body, importProviders=["work"]))) == {"ok": True}
    assert peers.destinations() == {"desk_writer": "desk:443/writer"}
    assert peers.outgoing("desk:443")["providers"] == agents
    assert peers.edit_imports(dict(prefix="desk", providers=None)).status_code == 409
    assert peers.hosts()[0]["importProviders"] == ["work"]
    assert peers.edit_imports(dict(prefix="desk", providers="work")).status_code == 400
    edit = dict(prefix="desk", agent="writer")
    assert peers.edit_alias(dict(edit, name="review", enabled=True)) == {"ok": True}
    assert peers.edit_imports(dict(edit, remove=True)) == {"ok": True}
    assert peers.hosts()[0]["aliases"] == {}
    assert discover.await_count == 1
    agents.update(new="work", other="future")
    assert asyncio.run(peers.add(dict(prefix="desk", refresh=True))) == {"ok": True}
    assert peers.destinations() == {"desk_new": "desk:443/new"}
    local.append({"name": "review"})
    assert peers.edit_imports(dict(edit, remove=False)).status_code == 409
    assert peers.hosts()[0]["removed"] == ["writer"]
    local.clear()
    assert peers.edit_imports(dict(edit, remove=False)) == {"ok": True}
    assert peers.destinations()["review"] == "desk:443/writer"
    assert peers.edit_imports(dict(prefix="desk", providers=[])) == {"ok": True}
    assert peers.destinations() == {}
    assert peers.edit_imports(dict(prefix="desk", providers=None)) == {"ok": True}
    assert len(peers.destinations()) == len(agents)
    peers.remove("desk")
    assert asyncio.run(peers.add(body)) == {"ok": True}
    assert "desk_writer" in peers.destinations()


def test_refresh_review(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import instance_auth, peer_settings as peers, providers

    credentials = instance_auth.InstanceCredentials(tmp_path / "credentials")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)
    monkeypatch.setattr(peers.stats_db, "list_agents", lambda: [])
    monkeypatch.setattr(providers, "PROVIDERS", {"work": SimpleNamespace(gauge=SimpleNamespace(type="codex"))})
    monkeypatch.setattr(peers, "fingerprint", lambda *_: "local")
    agents = {"old": "other"}
    profiles = {}
    monkeypatch.setattr(peers, "discover", AsyncMock(return_value=("epoch", agents, profiles)))
    host = "desk:443"
    token = "sqd_" + "a" * 24 + "_" + "b" * 64
    assert asyncio.run(peers.add(dict(prefix="desk", host=host, token=token))) == {"ok": True}
    agents.clear()
    agents.update(a="work", b="work", c="work")
    profiles.update(a=dict(gauge="codex"), b=dict(gauge="codex", account="other"),
                    c=dict(gauge="codex", account="local"))

    def refresh(**kwargs):
        return asyncio.run(peers.add(dict(prefix="desk", refresh=True, **kwargs)))

    preview = refresh(preview=True)
    assert peers.outgoing(host)["providers"] == {"old": "other"}
    work, removed = preview["groups"]
    assert removed["changes"] == ["Removed · old"]
    assert work["suggested"] and work["local"] == "work"
    assert work["manual"] == ["a"]
    assert work["automatic"] == ["No local account match · Separate", "Matched automatically · work"]
    profiles["b"]["account"] = "changed"
    assert refresh(review=preview["review"], targets=["work", None]).status_code == 409
    agents["d"] = "work"
    profiles["d"] = dict(gauge="codex")
    revision = refresh(preview=True)["review"]
    assert refresh(review=revision, targets=["work", "work"]).status_code == 400
    assert refresh(review=revision, targets=[None, None]).status_code == 400
    assert refresh(preview=False).status_code == 400
    assert peers.outgoing(host)["providers"] == {"old": "other"}
    profiles["a"]["used"] = 42
    assert refresh(review=revision, targets=["", None]) == {"ok": True}
    preview = refresh(preview=True)
    work, = preview["groups"]
    assert not work["suggested"] and not work["local"]
    assert work["manual"] == ["a", "d"]
    assert refresh(review=preview["review"], targets=["work"]) == {"ok": True}
    assert peers.outgoing(host)["mappings"] == {"a": "work", "d": "work"}

    agents["extra"] = "other"
    monkeypatch.setattr(peers.stats_db, "list_agents", lambda: [{"name": "desk_extra"}])
    preview = refresh(preview=True)
    imports = [dict(enabled=True, excluded=["d"]), dict(enabled=True, excluded=[])]
    save = dict(review=preview["review"], targets=["", None], imports=imports)
    assert refresh(**save).status_code == 409
    assert peers.hosts()[0]["removed"] == []
    assert peers.outgoing(host)["mappings"] == {"a": "work", "d": "work"}
    imports[1]["excluded"] = ["a"]
    assert refresh(**save).status_code == 400
    imports[1]["excluded"] = ["extra"]
    assert refresh(**save) == {"ok": True}
    assert peers.outgoing(host)["mappings"] == {}
    assert peers.hosts()[0]["importProviders"] is None
    assert peers.hosts()[0]["removed"] == ["d", "extra"]
    agents["new"] = "work"
    preview = refresh(preview=True)
    work, other = preview["groups"]
    assert {a["name"] for a in work["agents"] if a["selected"]} == {"a", "b", "c", "new"}
    imports[0] = dict(enabled=False, excluded=[])
    assert refresh(review=preview["review"], targets=[None, None], imports=imports) == {"ok": True}
    assert peers.hosts()[0]["importProviders"] == ["other"]
    assert peers.hosts()[0]["removed"] == ["d", "extra"]
    assert not refresh(preview=True)["groups"][0]["enabled"]

    saved = peers.settings()["hosts"][0]
    offline = AsyncMock(side_effect=OSError)
    monkeypatch.setattr(peers, "discover", offline)
    imports[0] = dict(enabled=True, excluded=["d"])
    changes = dict(cached=True, review=saved["review"], imports=imports,
                   allProviders=True, targets=["work", None])
    assert refresh(**changes) == {"ok": True}
    offline.assert_not_awaited()
    assert peers.hosts()[0]["importProviders"] is None
    assert peers.outgoing(host)["mappings"] == {"a": "work", "d": "work"}
    assert peers.outgoing(host)["checked"] == saved["checked"]
    assert refresh(**changes).status_code == 409


def test_alias_provider_color_uses_local_matches(monkeypatch):
    from types import SimpleNamespace
    from agent import peer_settings as peers, providers

    provider = SimpleNamespace(color="#123456", gauge=SimpleNamespace(type="codex"))
    monkeypatch.setattr(providers, "PROVIDERS", {"local": provider})
    monkeypatch.setattr(peers, "fingerprint", lambda provider, token: "matched")
    monkeypatch.setattr(peers, "_display_cache", lambda token, cache={}: cache)
    record = {"token": "display-test", "mappings": {"manual": "local"}, "profiles": {
        "manual": {"gauge": "codex"}, "auto": {"gauge": "codex", "account": "matched"},
        "other": {"gauge": "codex", "account": "different"}}}
    assert peers._review_matches(record["profiles"], record["token"])["auto"] == "local"
    monkeypatch.setattr(peers, "fingerprint", lambda *_: pytest.fail("repeated account probe"))
    assert peers.alias_provider_color(record, "manual") == provider.color
    assert peers.alias_provider_color(record, "auto") == provider.color
    assert peers.alias_provider_color(record, "other") is None
    record["mappings"].clear()
    assert peers.alias_provider_color(record, "manual") is None
    assert peers.alias_provider_color(None, "legacy") is None


@pytest.mark.asyncio
async def test_peer_login_resolves_dedicated_provider_on_execution_host(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import auth_sessions, peer_login, remote_squid, server

    monkeypatch.setattr(remote_squid, "aliases", lambda: {})
    monkeypatch.setattr(remote_squid.db, "get_agent", lambda name: {"name": name})
    provider = SimpleNamespace(id="remote_personal", dedicated_login=True, subscription_harness="claudecode")
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda config:
                        ("claudecode", None, None, SimpleNamespace(provider=provider)))
    session = auth_sessions.AuthSession("peer-login-test", "claudecode", 0, -1, "login")
    session.mark_exited(0)
    create = AsyncMock(return_value=session)
    monkeypatch.setattr(auth_sessions, "create_session", create)
    request = dict(login="claudecode", agent="worker", cols=80, rows=20)
    with pytest.raises(PermissionError):
        await peer_login.serve(None, request, {"agents": []}, lambda: None)
    with pytest.raises(remote_squid.StartRefused):
        await peer_login.serve(None, dict(request, provider="other"), None, lambda: None)
    create.assert_not_called()
    import asyncio
    ws = SimpleNamespace(receive=asyncio.Event().wait, send_bytes=AsyncMock(), send_json=AsyncMock())
    await peer_login.serve(ws, request, None, lambda: None)
    create.assert_awaited_once_with("claudecode", 80, 20, provider_id="remote_personal")
    ws.send_json.assert_awaited_once_with({"exit": 0})


@pytest.mark.asyncio
async def test_cancel_peer_login_before_connect(monkeypatch):
    from agent import auth_sessions as auth, remote_squid

    target = dict(alias="desk_worker", destination="desk:443/worker")
    monkeypatch.setattr(remote_squid, "aliases", lambda: {"desk_worker": target})
    session = await auth.create_session("claudecode", 80, 20, remote=target)
    assert await auth.cancel_session(session.id)
    assert session.state == "exited" and session.returncode == -1
    assert auth.get_session(session.id) is None


@pytest.mark.asyncio
async def test_remote_quota_uses_mapping_or_allowlisted_live_meter(monkeypatch):
    from agent import peer_settings as peers, remote_squid, server
    record = dict(token="pair", epoch="epoch", mappings={}, providers={"worker": "paid"},
                  profiles={"worker": {"gauge": "codex", "agent_uid": "uid"}})
    monkeypatch.setattr(remote_squid, "aliases", lambda: {"desk": {"destination": "desk:443/worker"}})
    monkeypatch.setattr(peers, "outgoing", lambda host: record)
    monkeypatch.setattr(peers, "match_profile", lambda *args, **kwargs: "local")
    assert await peers.remote_quota("desk") == {"local": "local"}
    monkeypatch.setattr(peers, "match_profile", lambda *args, **kwargs: None)
    live = dict(record["profiles"]["worker"], color="#abc123", used=0,
                meter={"used_percent": 0, "reset_at": 1780000000, "private": "secret"},
                weekly={"used_percent": 42, "private": "secret"})

    async def discover(host, token, meter_provider):
        assert meter_provider == "paid"
        return "epoch", record["providers"], {"worker": live}

    monkeypatch.setattr(peers, "discover", discover)
    assert await peers.remote_quota("desk") == dict(gauge="codex", used_percent=0, color="#abc123",
                                                    reset_at=1780000000, seven_day={"used_percent": 42})
    live.pop("meter")
    assert (await peers.remote_quota("desk"))["used_percent"] == 0
    live["agent_uid"] = "changed"
    monkeypatch.setattr(server, "get_aggregated_stats", lambda **kw: [] if kw["agent"] == "desk"
                        and kw["host"] == "desk:443" else pytest.fail())
    assert len(json.loads((await peers.remote_quota("desk")).body)["daily"]) == 7


@pytest.mark.asyncio
async def test_peer_meter_exports_only_usage_windows_and_color(monkeypatch):
    from types import SimpleNamespace
    from agent import peer_settings, remote_squid, server

    provider = SimpleNamespace(id="personal", color="#123456", gauge=SimpleNamespace(type="claude"),
                               subscription_harness="claudecode")
    monkeypatch.setattr(peer_settings, "fingerprint", lambda *_: None)

    async def quota(_):
        return server.JSONResponse({"used_percent": 12, "reset_at": "2026-12-21T00:00:00Z",
                                    "seven_day": {"used_percent": 35, "private": "secret"},
                                    "title": "secret"})

    monkeypatch.setattr(server, "quota_provider", quota)
    profile = await remote_squid._profile(provider, "pair", meter=True)
    assert profile["meter"] == {"used_percent": 12, "reset_at": "2026-12-21T00:00:00Z"}
    assert profile["weekly"] == {"used_percent": 35}
    assert profile["color"] == provider.color
    assert "secret" not in json.dumps(profile)


def test_flow_sequence_grant_rejects_changed_agent_settings(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from agent import peer_sequences, remote_squid, server, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    topic = "peer_" + "a" * 64
    mid = db.insert_assistant_message(topic, "worker", db.insert_user_message(topic, "worker", "query"))
    config = dict(harness="codex", model="original")
    runtime = SimpleNamespace(fingerprint="first", provider=SimpleNamespace(id="provider"))
    grant = dict(agents=["worker"])
    monkeypatch.setattr(remote_squid, "pairing", lambda *_: grant)
    monkeypatch.setattr(remote_squid, "aliases", lambda: {})
    monkeypatch.setattr(db, "get_agent", lambda _: config)
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda _: (None, None, None, runtime))
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_requests VALUES('peer','request','digest',?)", (mid,))
        conn.execute("INSERT INTO peer_sequence_grants VALUES (?,'desk',?,'provider',?)",
                     (mid, peer_sequences.grant_digest(grant), json.dumps(remote_squid.loop_pin(config, runtime))))
        parent = dict(id=mid, agent="worker", topic=topic)
        assert peer_sequences.owner(conn, parent)["flow_runtime"] == "first"
        config["model"] = "replacement"
        assert peer_sequences.owner(conn, parent) is None
        config["model"] = "original"
        runtime.fingerprint = "second"
        assert peer_sequences.owner(conn, parent) is None


def test_peer_attachment_validation(tmp_path, monkeypatch):
    from agent import peer_attachments as files

    monkeypatch.setattr(files, "MAX_BYTES", 3)
    path = tmp_path / "data"
    path.write_bytes(b"ab")
    with pytest.raises(ValueError):
        files.snapshot([path, path])
    snapshot = files.snapshot([path])
    path.write_bytes(b"c")
    snapshot.extend(files.snapshot([path]))
    directory, paths = files.stage(snapshot)
    with directory:
        assert [Path(p).read_bytes() for p in paths] == [b"ab", b"c"]
    for invalid in (snapshot * 2, [{"name": "../escape", "data": ""}],
                    [{"name": "invalid", "data": "!"}], []):
        with pytest.raises(ValueError):
            files.stage(invalid)


@pytest.mark.parametrize("flow", [False, True])
@pytest.mark.parametrize("kind", ["git", "dependencies", "schedule", "install", "failed_install"])
def test_peer_sequence_authority(tmp_path, monkeypatch, flow, kind):
    from types import SimpleNamespace
    from agent import continuations as c, peer_sequences, remote_squid, server, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    monkeypatch.setattr(c, "_enabled", True)
    db.init_db()
    topic = "peer_" + "a" * 64
    uid = db.insert_user_message(topic, "worker", "commit and push", source="peer")
    mid = db.insert_assistant_message(topic, "worker", uid, source="peer")
    config = dict(harness="codex", model="original")
    runtime = SimpleNamespace(fingerprint="first", provider=SimpleNamespace(id="provider"))
    roots = [str(tmp_path)]
    grant = dict(agents=["worker"], roots={"worker": roots})
    monkeypatch.setattr(remote_squid, "pairing", lambda *_: grant)
    monkeypatch.setattr(remote_squid, "aliases", lambda: {})
    monkeypatch.setattr(db, "get_agent", lambda _: config)
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda _: (None, None, None, runtime))
    pin = json.dumps(remote_squid.loop_pin(config, runtime)) if flow else None
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_requests VALUES('peer','request','digest',?)", (mid,))
        conn.execute("INSERT INTO peer_sequence_grants VALUES (?,'desk',?,'provider',?)",
                     (mid, peer_sequences.grant_digest(grant), pin))
    token = c.mint(mid, c.capture_scope(roots, None))
    assert token
    body = dict(request_key="git", steps=[dict(mode="backing_git", prompt="commit and push"),
                                          dict(mode="isolated", prompt="verify")])
    if kind in {"dependencies", "install", "failed_install"}:
        body["steps"][0] = dict(mode="dependency_sync", prompt=json.dumps(
            dict(repository=str(tmp_path), operation="uv_sync")))
    elif kind == "schedule":
        body = dict(request_key="later", run_at="2099-01-01T00:00:00Z", mode="isolated", prompt="verify")
    if flow:
        with pytest.raises(PermissionError):
            c.create(token, body)
        return
    row = c.create(token, body)
    if kind in {"install", "failed_install"}:
        import asyncio
        from agent import dependency_sync as deps
        code = 0 if kind == "install" else 1
        monkeypatch.setitem(deps.COMMANDS, "uv_sync", (sys.executable, "-c", f"print('test install'); exit({code})"))
        db.update_assistant_message(mid, "edited", None, "done")
        c.complete(mid, True, "completed_and_synced")
        asyncio.run(c.dispatch(c.claim(set()), None))
        frame = dict(final=dict(status="done"))
        peer_sequences.advance(mid, mid, frame)
        child = peer_sequences.select_turn(mid, frame["next"]["id"])
        assert "test install" in remote_squid.snapshot(child, 0)["final"]["content"]
        assert bool(c.claim(set())) == (code == 0)
        return
    with db._connection() as conn:
        assert c.authorization_error(conn, row) is None
        roots.clear()
        assert c.authorization_error(conn, row) == "owner_authorization_changed"


@pytest.mark.parametrize("state", ["eligible", "claimed"])
def test_peer_schedule_cancel_preserves_completed_answer(tmp_path, monkeypatch, state):
    from agent import peer_sequences, stats_db as db

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    db.init_db()
    root = db.insert_assistant_message("topic", "a", db.insert_user_message("topic", "a", "schedule"))
    with db._connection() as conn:
        conn.execute("""INSERT INTO continuations(id,parent_id,origin_parent_id,request_key,
            mode,topic,agent,state,created,prompt,owner_json,run_at)
            VALUES('later',?,?,'key','isolated','topic','a',?,0,'check',?,100)""",
            (root, root, state, json.dumps(dict(kind='peer', parent_id=root))))
    peer_sequences.cancel_scheduled_root(root)
    frame = dict(final=dict(status='done', content='Original answer'))
    peer_sequences.advance(root, root, frame)
    if state == "eligible":
        assert frame["final"] == dict(status="done", content="Original answer\nRemote schedule cancelled.")
    else:
        assert "final" not in frame
        with db._connection() as conn:
            assert conn.execute("SELECT cancel_requested FROM continuations WHERE id='later'").fetchone()[0] == 0
