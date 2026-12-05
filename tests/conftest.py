"""
Isolates the test suite from the real ~/.squid/squid.db.

agent.stats_db reads SQUID_DB_PATH at import time, so this must run and set
the env var before any test module (or conftest) imports agent.stats_db —
pytest guarantees conftest.py loads before test collection, so this is the
first place that's safe to do it.
"""
import os
import tempfile

import pytest

os.environ["SQUID_DB_PATH"] = os.path.join(
    tempfile.mkdtemp(prefix="squid-test-db-"), "squid.db"
)
# agent.server attaches its file log handler at import; keep test output
# out of the real ~/.squid/logs/server.log.
os.environ["SQUID_LOG_DIR"] = tempfile.mkdtemp(prefix="squid-test-logs-")


@pytest.fixture(autouse=True)
def _no_real_shore_host_connection(monkeypatch):
    """Server startup (agent/server.py _lifespan) opens a real Shore host
    connection using whatever is at ~/.squid/shore on the machine running the
    tests. Any test that triggers ASGI lifespan (e.g. `with TestClient(app):`)
    must not depend on that ambient, developer-specific state.
    """
    monkeypatch.setattr("agent.shore_transport.configured_host_connection", lambda *a, **k: None)


@pytest.fixture(autouse=True)
def _isolated_watch_control_file(tmp_path, monkeypatch):
    monkeypatch.setattr('agent.watch_auth.control_token_file',
                        lambda: tmp_path / 'watch-control.token')


@pytest.fixture(autouse=True)
def _isolated_instance_credentials(tmp_path, monkeypatch):
    from agent import instance_auth

    credentials = instance_auth.InstanceCredentials(tmp_path / "instance-auth.sqlite3")
    monkeypatch.setattr(instance_auth, "instance_credentials", lambda: credentials)


@pytest.fixture(autouse=True)
def _isolated_topic_memory(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.memory.TOPICS_CONTEXT_DIR", tmp_path / "topics")


@pytest.fixture(autouse=True)
def _isolated_quota_snapshots(monkeypatch):
    """Gauge snapshots are shared process-wide; keep each test's reads fresh."""
    import sys

    server = sys.modules.get("agent.server")
    if server is not None:
        monkeypatch.setattr(server, "_quota_snapshot_cache", {})
        monkeypatch.setattr(server, "_quota_snapshot_locks", {})
