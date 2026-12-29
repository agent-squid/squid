import pytest

from agent.topic_env import Store, decode, eligible


def test_atomic_delta_and_scope():
    store = Store()
    key = ("owner", "ops")
    gen, _ = store.snapshot(key)
    assert store.commit(key, gen, {"BASE": "same"}, {
        "BASE": "same", "EMPTY": "", "APP": "a=b\nβ", "PATH": "/bad"})
    gen, values = store.snapshot(key)
    assert values == {"APP": "a=b\nβ", "EMPTY": ""}
    assert not store.snapshot(("other", "ops"))[1]
    assert not store.snapshot(("owner", "dev"))[1]
    values.clear()
    assert not store.commit(key, gen, {}, {"APP": "x" * 65536})
    assert store.snapshot(key)[1]["APP"]
    assert store.commit(key, gen, {"EMPTY": "", "APP": "a"}, {"APP": "b"})
    assert not store.commit(key, gen, {}, {"STALE": "yes"})
    gen, values = store.snapshot(key)
    assert values == {"APP": "b"}
    store.reset(key)
    assert not store.commit(key, gen, {}, {"STALE": "yes"})
    store.sweep(set())
    assert not store.entries


def test_filter_and_frame():
    for name in ("_", "PATH", "IFS", "HOME", "TMPDIR", "PWD", "BASH_ENV", "LD_PRELOAD",
                 "DYLD_LIBRARY_PATH", "PYTHONPATH", "NODE_OPTIONS", "GIT_DIR", "GH_TOKEN",
                 "https_proxy", "SQUID_TURN_TOKEN", "CODEX_HOME", "OPENAI_API_KEY",
                 "ANTHROPIC_API_KEY", "XDG_CONFIG_HOME", "BASH_FUNC_foo%%", "3foo"):
        assert not eligible(name)
    assert eligible("OP_SESSION_work")
    assert decode(b'APP=a=b\n\0EMPTY=\0') == {"APP": "a=b\n", "EMPTY": ""}
    for data in (b"APP=x", b"APP\0", b"=x\0", b"A=x\0A=y\0"):
        with pytest.raises(ValueError):
            decode(data)


def test_split_frames_are_ordered_and_bounded():
    import asyncio
    from agent.topic_env import Capture, MAX_FRAME

    async def run():
        capture = Capture()

        async def send(index, data, size=None):
            reader = asyncio.StreamReader()
            length = len(data) if size is None else size
            packet = (capture.token + str(index)).encode() + length.to_bytes(4, "big") + data
            task = asyncio.create_task(capture._read_frame(reader))
            for i in range(0, len(packet), 3):
                reader.feed_data(packet[i:i+3])
                await asyncio.sleep(0)
            reader.feed_eof()
            await task

        with pytest.raises(ValueError):
            await send(1, b"APP=x\0")
        with pytest.raises(ValueError):
            await send(0, b"", MAX_FRAME + 1)
        await send(0, b"APP=a\0")
        with pytest.raises(asyncio.IncompleteReadError):
            await send(1, b"APP=b", 6)
        assert capture.frames == [{"APP": "a"}]
        await send(1, b"APP=b\0")
        assert capture.frames[1] == {"APP": "b"}

    asyncio.run(run())


def test_browser_bound_restart_and_expiration(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from agent import instance_auth

    now = [0]
    db = instance_auth.InstanceCredentials(tmp_path / "auth.db", clock=lambda: now[0])
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: db)
    token = db.redeem(db.issue())
    browser = SimpleNamespace(cookies={instance_auth.SESSION_COOKIE: token})
    owner = db.session_id(token)
    key = (owner, "ops")

    def restart():
        store = Store()
        store.bind(owner, browser)
        return store

    store = restart()
    values = {"APP_TEST": "sentinel-secret\nβ", "EMPTY": ""}
    assert store.commit(key, store.generation(key), {}, values)
    assert b"sentinel-secret" not in db.path.read_bytes()
    now[0] += 86400
    store = restart()
    assert store.snapshot(key)[1] == values
    assert not store.snapshot((owner, "dev"))[1]
    # Even copying a valid ciphertext between topics must not restore it.
    db.save_exports(owner, "dev", db.load_exports(*key))
    with pytest.raises(RuntimeError, match="env-reset"):
        restart().snapshot((owner, "dev"))
    store.reset((owner, "dev"))
    store.reset(key)
    assert not restart().snapshot(key)[1]
    assert store.commit(key, store.generation(key), {}, values)
    restart().clear_topic("ops")
    store = restart()
    assert not store.snapshot(key)[1]
    assert store.commit(key, store.generation(key), {}, values)
    now[0] += instance_auth.SESSION_LIFETIME
    store.sweep(db.sweep_exports())
    assert not store.owners()
    with db._connect() as conn:
        assert conn.execute("SELECT count(*) FROM topic_exports").fetchone()[0] == 0


@pytest.mark.parametrize("expire", [True, False])
@pytest.mark.parametrize("shell", [True, False])
def test_queued_launch_rechecks_cached_session_before_sweep(tmp_path, monkeypatch, expire, shell):
    from types import SimpleNamespace
    from agent import instance_auth

    now = [0]
    db = instance_auth.InstanceCredentials(tmp_path / "auth.db", clock=lambda: now[0])
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: db)
    token = db.redeem(db.issue())
    owner = db.session_id(token)
    store = Store(require_binding=True)
    store.bind(owner, SimpleNamespace(cookies={instance_auth.SESSION_COOKIE: token}))
    key = (owner, "ops")
    assert store.commit(key, store.generation(key), {}, {"APP_TEST": "cached"})
    generation = store.generation(key)

    if expire:
        now[0] += instance_auth.SESSION_LIFETIME
    else:
        with db._connect() as conn:
            conn.execute("DELETE FROM device_sessions WHERE id=?", (owner,))

    if shell:
        assert store.current_values(key, generation) is None
    else:
        assert store.snapshot(key)[1] == {}
    assert owner not in store.owners()
    assert not store.commit(key, generation, {}, {"APP_TEST": "late"})
    assert not store.commit(key, store.generation(key), {}, {"APP_TEST": "after cleanup"})
    assert store.snapshot(key)[1] == {}
    assert owner not in store.owners()
