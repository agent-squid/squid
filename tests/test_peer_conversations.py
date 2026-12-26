import pytest

from agent import peer_conversations as shared, stats_db as db
from agent.topics import memory_root_slug


def test_link_identity_and_membership(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "test.db")
    db.init_db()
    with db._connection() as conn:
        conn.execute("INSERT INTO topics(topic) VALUES ('demo.feature.my_laptop')")
        conn.execute("INSERT INTO agents(name,harness) VALUES ('example','pi')")
    uid = db.peer_agent("example")["uid"]

    def reserve(epoch="a", incarnation=uid, label="My Laptop"):
        return shared.reserve("key", epoch * 64, "demo.feature", "example", incarnation, label)

    link = reserve()
    assert link["topic"] == "demo.feature.1.my_laptop"
    assert memory_root_slug(link["topic"]) == "demo"
    db.init_db()
    assert reserve(label="renamed") == link
    assert reserve("b")["topic"] == "demo.feature.2.my_laptop"
    assert reserve(incarnation="replacement")["topic"] == "demo.feature.3.my_laptop"
    with db._connection() as conn:
        def insert(topic):
            return conn.execute("""INSERT INTO chat_messages(topic,agent,role)
                VALUES (?,'example','assistant')""", (topic,)).lastrowid
        private = insert("demo.feature.my_laptop")
        insert(link["topic"])
        mid = insert(link["topic"])
        with pytest.raises(PermissionError):
            shared.record_turn(conn, link["id"], private)
        for _ in range(2):
            shared.record_turn(conn, link["id"], mid)
        assert [r[0] for r in conn.execute("SELECT msg_id FROM peer_conversation_turns")] == [mid]


def test_client_receipt_cannot_rebind_or_cross_topics(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "test.db")
    db.init_db()
    turn = dict(epoch="a" * 64, principal="key", endpoint="host:1234/example")
    payload = dict(agent_uid="b" * 32, topic="demo")
    receipt = dict(id="c" * 32, topic="demo.laptop")
    with db._connection() as conn:
        for _ in range(2):
            shared.bind_client(conn, turn, payload, receipt)
        for change in [dict(topic="private"), dict(topic="demo.other"), dict(id="d" * 32)]:
            with pytest.raises(PermissionError):
                shared.bind_client(conn, turn, payload, receipt | change)
        with pytest.raises(PermissionError):
            shared.bind_client(conn, turn | {"principal": "different"}, payload, receipt)


def test_shared_launch_rechecks_grant_scope_and_membership(tmp_path, monkeypatch):
    from agent import memory
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(memory, "TOPICS_CONTEXT_DIR", tmp_path / "topics")
    db.init_db()
    db.upsert_agent("example", "pi", None, None)
    uid = db.peer_agent("example")["uid"]
    link = shared.reserve("key", "a" * 64, "demo", "example", uid, "laptop")
    topic = link["topic"]
    def turn(source):
        prompt = db.insert_user_message(topic, "example", "hello", source=source)
        return db.insert_assistant_message(topic, "example", prompt, source=source)
    peer = turn("peer")
    human = turn("human")
    with pytest.raises(PermissionError):
        shared.admit_human(link, human)
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_requests VALUES ('key','request','digest',?)", (peer,))
        shared.record_turn(conn, link["id"], peer)
    shared.admit_human(link, human)
    monkeypatch.setattr(shared, "peer_label", lambda key: "laptop")
    memory.write_topic_memory("demo", "---\nsquid:\n  code_roots: [/desktop]\n---\nDesktop instructions")
    assert shared.execution_roots(topic, "example") == ["/desktop"]
    shared.check_launch(topic, "example", peer, ["/desktop"])
    with pytest.raises(ValueError, match="scope changed"):
        shared.check_launch(topic, "example", peer, ["/laptop"])
    with pytest.raises(ValueError, match="outside"):
        shared.check_launch(topic, "example", turn("human"), ["/desktop"])
    def revoked(key):
        raise PermissionError
    monkeypatch.setattr(shared, "peer_label", revoked)
    with pytest.raises(ValueError, match="revoked"):
        shared.check_launch(topic, "example", peer, ["/desktop"])
    shared.check_launch(topic, "example", human, ["/desktop"])


def test_reverse_feed_scope_replay_and_replacement(tmp_path, monkeypatch):
    from agent import peer_replay as replay
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "test.db")
    db.init_db()
    db.upsert_agent("example", "pi", None, None)
    uid = db.peer_agent("example")["uid"]
    origin = "a" * 64
    link = shared.reserve("key", origin, "demo", "example", uid, "laptop")

    def turn(source):
        prompt = db.insert_user_message(link["topic"], "example", "plain prompt", source=source)
        return db.insert_assistant_message(link["topic"], "example", prompt, source=source)

    private = turn("human")
    own = turn("peer")
    mid = turn("human")
    with db._connection() as conn:
        shared.record_turn(conn, link["id"], own)
        shared.record_turn(conn, link["id"], mid)
    cursors = {link["id"]: 0}
    assert replay.page("wrong", origin, cursors) == []
    assert replay.page("key", "b" * 64, cursors) == []
    assert replay.page("key", origin, {}) == []
    item, = replay.page("key", origin, cursors)
    assert item["remote_id"] == mid and item["prompt"] == "plain prompt"
    assert replay.page("key", origin, {link["id"]: item["position"]}) == []
    request = dict(origin=origin, conversation=link["id"], remote_id=mid)
    assert replay.authorize("key", request)["id"] == mid
    for bad in [dict(origin="other"), dict(conversation="other"), dict(remote_id=private), dict(remote_id=own)]:
        with pytest.raises(PermissionError):
            replay.authorize("key", request | bad)
    with pytest.raises(PermissionError):
        replay.authorize("wrong", request)

    remote = dict(epoch="e" * 64, principal="principal", endpoint="desktop:443/example")
    with db._connection() as conn:
        shared.bind_client(conn, remote, dict(topic="demo", agent_uid=uid),
                           dict(id=link["id"], topic=link["topic"]))
        conn.execute("INSERT INTO peer_identity VALUES(1,?)", (origin,))
    client = replay.links("principal")[1][link["id"]]
    args = (client, item, "desk_example", {"prefix": "desk"}, None)
    imported = replay.import_turn(*args)
    assert db.get_message(imported)["prompt"] == "plain prompt"
    assert replay.import_turn(*args) is None
    db.init_db()
    assert replay.links("principal")[1][link["id"]]["position"] == item["position"]
    assert replay.import_turn(*args) is None
    with db._connection() as conn:
        conn.execute("UPDATE peer_agents SET uid='replacement' WHERE name='example'")
    assert replay.page("key", origin, cursors) == []
    with pytest.raises(PermissionError):
        replay.authorize("key", request)


@pytest.mark.asyncio
async def test_revocation_during_feed_read_prevents_disclosure(monkeypatch):
    from unittest.mock import AsyncMock
    from agent import peer_replay as replay

    allowed = True

    def recheck():
        if not allowed:
            raise PermissionError

    def revoke_during_read(*args):
        nonlocal allowed
        allowed = False
        return [{"prompt": "private"}]

    monkeypatch.setattr(replay, "page", revoke_during_read)
    socket = AsyncMock()
    with pytest.raises(PermissionError):
        await replay.serve_feed(socket, "key", dict(origin="a" * 64, feed={}), recheck)
    socket.send_json.assert_not_awaited()


@pytest.mark.asyncio
async def test_shared_direct_preparation_inherits_desktop_roots(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import memory, remote_squid, server

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    monkeypatch.setattr(memory, "TOPICS_CONTEXT_DIR", tmp_path / "topics")
    db.init_db()
    db.upsert_agent("example", "pi", None, None)
    uid = db.peer_agent("example")["uid"]
    root = str(tmp_path / "desktop")
    memory.write_topic_memory("demo", f"---\nsquid:\n  code_roots: [{root}]\n  allow_providers: [desktop]\n---\nDesktop only")
    runtime = SimpleNamespace(provider=SimpleNamespace(id="desktop"), fingerprint="runtime")
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda _: ("pi", "desktop", "pi", runtime))
    monkeypatch.setattr(server, "_run_realtime_chat", AsyncMock())
    monkeypatch.setattr(remote_squid, "_profile", AsyncMock(return_value={"provider": "desktop"}))
    monkeypatch.setattr(shared, "peer_label", lambda _: "laptop")
    monkeypatch.setattr(server, "_repo_roots_for_code_roots", AsyncMock(return_value=[]))
    monkeypatch.setattr(server, "_active_worktree_blockers", AsyncMock(return_value=[]))
    payload = dict(agent="example", agent_uid=uid, provider="desktop", topic="demo.feature",
                   adhoc=False, message="hello", request_id="a" * 32, origin_epoch="b" * 64)
    for _ in range(2):
        await remote_squid._start("peer", payload, None, token="key", sequence=True)
    server._run_realtime_chat.assert_awaited_once()
    prepared = server._run_realtime_chat.await_args.args[0]
    assert prepared["topic"] == "demo.feature.laptop"
    assert prepared["code_roots"] == [root]
    assert "Desktop only" in prepared["effective_message"]


@pytest.mark.asyncio
async def test_remote_root_decision(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from agent import memory, peer_roots, remote_squid, server

    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "db")
    monkeypatch.setattr(memory, "TOPICS_CONTEXT_DIR", tmp_path / "topics")
    db.init_db()
    db.upsert_agent("example", "pi", None, None)
    uid = db.peer_agent("example")["uid"]
    runtime = SimpleNamespace(provider=SimpleNamespace(id="desktop"), fingerprint="runtime")
    monkeypatch.setattr(server, "_resolve_agent_runtime", lambda _: ("pi", "desktop", "pi", runtime))
    monkeypatch.setattr(remote_squid, "_profile", AsyncMock(return_value={"provider": "desktop"}))
    monkeypatch.setattr(remote_squid, "aliases", lambda: {})
    monkeypatch.setattr(server, "_run_realtime_chat", AsyncMock())
    request = dict(agent="example", uid=uid, provider="desktop", topic="demo.feature")
    async def setup(action, **kwargs):
        return await peer_roots.respond(dict(request, action=action, **kwargs), lambda: None)

    payload = dict(agent="example", agent_uid=uid, provider="desktop", topic="demo.feature",
                   adhoc=False, message="hello", request_id="a" * 32, origin_epoch="b" * 64)
    with pytest.raises(remote_squid.StartRefused, match="code roots"):
        await remote_squid._start("peer", payload, None, token="key", sequence=True)
    server._run_realtime_chat.assert_not_called()
    assert await setup("check") == {"missing": True}
    assert "error" in await setup("save", code_roots=["relative"])
    assert await setup("save", code_roots=[str(tmp_path)]) == {"missing": False}
    assert "error" in await setup("skip")
    assert memory.topic_memory_squid_config("demo")["code_roots"] == [str(tmp_path)]
    request["topic"] = "notes"
    assert await setup("skip") == {"missing": False}
    assert memory.topic_memory_squid_config("notes")["code_roots_skipped"]
    request["topic"] = "empty.child"
    assert (await setup("memory_read"))["content"] == ""
    await setup("memory_write", content="first")
    request["topic"] = "empty.other"
    assert (await setup("memory_read"))["content"] == "first"
    await setup("memory_write", content="")
    assert memory.read_topic_memory("empty")["content"] == ""
    request["uid"] = "stale"
    with pytest.raises(PermissionError):
        await setup("memory_write", content="invalid")
    with pytest.raises(PermissionError):
        await setup("check")


@pytest.mark.parametrize("collision", [False, True])
def test_opaque_history_recovers_display_only_route(tmp_path, monkeypatch, collision):
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "test.db")
    db.init_db()
    with db._connection() as conn:
        conn.execute("INSERT INTO agents(name,harness) VALUES ('cope','pi')")
    uid = db.peer_agent("cope")["uid"]
    if collision:
        with db._connection() as conn:
            conn.execute("INSERT INTO topics(topic) VALUES ('squid.tribe_mbp')")
    shared.reserve("key", "a" * 64, "squid", "cope", uid, "Tribe MBP")
    expected = "squid.1.tribe_mbp" if collision else "squid.tribe_mbp"
    with db._connection() as conn:
        assert shared.display_topic(conn, "key", "cope", "squid", uid, "Tribe MBP") == expected
    lane = shared.opaque_lane("key", "cope", "squid", uid)
    with db._connection() as conn:
        if collision:
            conn.execute("INSERT INTO peer_lane_labels VALUES (?, 'squid.tribe_mbp')", (lane,))
        mid = conn.execute("""INSERT INTO chat_messages(topic,agent,role)
            VALUES (?,'cope','assistant')""", (lane,)).lastrowid
    db.init_db()
    item = db.get_history_items_by_ids([mid])[0]
    assert item["topic"] == lane
    assert item["display_topic"] == expected
    assert shared.lookup(lane) is None
