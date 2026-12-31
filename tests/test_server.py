import asyncio
import json
import shutil
import sqlite3
import subprocess
import sys
import types
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from tests.browser_client import PairedBrowserClient
from fastapi.responses import JSONResponse

from agent import context_sync
from agent import creds
from agent import server
from agent import stats_db
from agent import worktree as worktree_mod
from agent import providers as providers_mod
from agent.providers import Gauge, Provider


@pytest.fixture(autouse=True)
def _isolated_worktrees(tmp_path, monkeypatch):
    # Temporary repos can reuse paths across test runs. Their turn directories
    # must have the same lifetime, rather than reusing ~/.squid leftovers whose
    # hidden base refs belonged to a previous repository.
    monkeypatch.setattr(worktree_mod, "_WORKTREES_HOME", tmp_path / "worktrees")


def _config_yaml(root: Path) -> str:
    return f'''# retained comment
server:
  host: "127.0.0.1"
  port: 8000
  localfile_roots:
    - "{root}"
agent:
  first_byte_timeout: 300
  response_timeout: 1800
providers:
  openai:
    label: GPT
    color: "#7070A0"
    auth: {{type: subscription}}
    gauge: codex
'''


def test_validate_config_content_checks_route_depth_before_save(tmp_path):
    content = _config_yaml(tmp_path) + "routes:\n  max_depth: 8\n"
    assert server._validate_config_content(content)["routes"]["max_depth"] == 8

    with pytest.raises(ValueError, match=r"routes\.max_depth must be an integer from 1 to 8"):
        server._validate_config_content(content.replace("max_depth: 8", "max_depth: 9"))


def test_validate_config_content_accepts_missing_shell_timeout(tmp_path):
    parsed = server._validate_config_content(_config_yaml(tmp_path))
    assert "shell_timeout" not in parsed["agent"]


def test_validate_config_content_accepts_valid_shell_timeout(tmp_path):
    content = _config_yaml(tmp_path).replace(
        "  response_timeout: 1800\n",
        "  response_timeout: 1800\n  shell_timeout: 90\n",
    )
    parsed = server._validate_config_content(content)
    assert parsed["agent"]["shell_timeout"] == 90


@pytest.mark.parametrize("transport", ["auto", "websocket", "sse"])
def test_validate_config_content_accepts_realtime_transport(tmp_path, transport):
    content = _config_yaml(tmp_path).replace("agent:\n", f"realtime:\n  transport: {transport}\nagent:\n")
    parsed = server._validate_config_content(content)
    assert parsed["realtime"]["transport"] == transport


def test_validate_config_content_defaults_realtime_transport_to_websocket(tmp_path):
    parsed = server._validate_config_content(_config_yaml(tmp_path))
    assert server.realtime_transport(parsed) == "websocket"


def test_validate_config_content_accepts_absolute_shore_identity_dir(tmp_path):
    content = _config_yaml(tmp_path).replace(
        "agent:\n", f'shore:\n  identity_dir: "{tmp_path / "shore"}"\nagent:\n',
    )
    parsed = server._validate_config_content(content)
    assert server.shore_identity_dir(parsed) == tmp_path / "shore"


@pytest.mark.parametrize("shore", ["[]", "false", "{identity_dir: ''}", "{identity_dir: relative/path}"])
def test_validate_config_content_rejects_invalid_shore_config(tmp_path, shore):
    content = _config_yaml(tmp_path).replace("agent:\n", f"shore: {shore}\nagent:\n")
    with pytest.raises(ValueError, match="shore"):
        server._validate_config_content(content)


@pytest.mark.parametrize("realtime", ["websocket", "{transport: invalid}"])
def test_validate_config_content_rejects_invalid_realtime_config(tmp_path, realtime):
    content = _config_yaml(tmp_path).replace("agent:\n", f"realtime: {realtime}\nagent:\n")
    with pytest.raises(ValueError, match="realtime"):
        server._validate_config_content(content)


def test_realtime_config_endpoint_uses_effective_mode(monkeypatch):
    monkeypatch.setattr(server, "REALTIME_TRANSPORT", "sse")
    response = PairedBrowserClient(server.app).get("/config/realtime")
    assert response.json() == {"transport": "sse"}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("bad_value", ["0", "-5", "true", "\"abc\""])
def test_validate_config_content_rejects_invalid_shell_timeout(tmp_path, bad_value):
    content = _config_yaml(tmp_path).replace(
        "  response_timeout: 1800\n",
        f"  response_timeout: 1800\n  shell_timeout: {bad_value}\n",
    )
    with pytest.raises(ValueError, match="agent.shell_timeout must be a positive integer"):
        server._validate_config_content(content)


def test_worktree_diff_blocked_until_synced():
    gitdiff = {
        "name": "GitDiff",
        "worktree_repo": "/tmp/wt",
        "worktree_status": "conflict",
        "files": [{"path": "app.py"}],
    }

    assert server._worktree_diff_blocked(gitdiff) == {"app.py": "conflict"}

    gitdiff["worktree_status"] = "synced"
    assert server._worktree_diff_blocked(gitdiff) is None
    gitdiff["worktree_status"] = "resolved"
    assert server._worktree_diff_blocked(gitdiff) is None
    gitdiff["worktree_status"] = "discarded"
    assert server._worktree_diff_blocked(gitdiff) is None


def test_worktree_diff_missing_status_is_legacy_unblocked():
    gitdiff = {
        "name": "GitDiff",
        "worktree_repo": "/tmp/wt",
        "files": [{"path": "app.py"}],
    }

    assert server._worktree_diff_blocked(gitdiff) is None


def test_annotations_api_marks_and_unmarks_bad_response(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "fix it")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "bad output", None)

    client = PairedBrowserClient(server.app)
    res = client.post("/annotations", json={
        "msg_id": msg_id,
        "kind": "bad_response",
        "payload": {"reasons": ["incomplete"]},
    })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    listed = client.get("/annotations?kind=bad_response").json()["items"]
    assert listed[0]["msg_id"] == msg_id
    assert json.loads(listed[0]["payload"]) == {"reasons": ["incomplete"]}

    res = client.delete(f"/annotations/bad_response/{msg_id}")
    assert res.status_code == 200
    assert client.get("/annotations?kind=bad_response").json()["items"] == []


def test_revert_diff_reports_failure_when_patch_does_not_apply(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    (repo / "app.py").write_text("changed\n")
    diff = subprocess.run(["git", "diff", "--binary"], cwd=repo, text=True, check=True, stdout=subprocess.PIPE).stdout
    (repo / "app.py").write_text("base\n")

    user_id = stats_db.insert_user_message("squid", "codex", "change app")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "done", None, context=json.dumps([{
        "name": "GitDiff",
        "repo": str(repo),
        "cwd": str(repo),
        "source": str(repo),
        "file_count": 1,
        "files": [{"status": "M", "path": "app.py"}],
        "diff": diff,
    }]))

    res = PairedBrowserClient(server.app).post(f"/chat/{msg_id}/revert", json={"repo": str(repo)})

    assert res.status_code == 409
    body = res.json()
    assert body["ok"] is False
    assert body["reverted"] == []
    assert body["failed"][0]["file"] == "app.py"
    assert stats_db.get_diff_revert_eligibility(msg_id, str(repo)) == {"app.py": "revertable"}


def test_revert_diff_restores_target_repo_file(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    (repo / "style.css").write_text("body {}\n")
    subprocess.run(["git", "add", "app.py", "style.css"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    (repo / "app.py").write_text("changed\n")
    (repo / "style.css").write_text("body { color: red; }\n")
    diff = subprocess.run(["git", "diff", "--binary"], cwd=repo, text=True, check=True, stdout=subprocess.PIPE).stdout

    user_id = stats_db.insert_user_message("squid", "codex", "change files")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "done", None, context=json.dumps([{
        "name": "GitDiff",
        "repo": str(repo),
        "cwd": str(repo),
        "source": str(repo),
        "file_count": 2,
        "files": [
            {"status": "M", "path": "app.py"},
            {"status": "M", "path": "style.css"},
        ],
        "diff": diff,
    }]))

    res = PairedBrowserClient(server.app).post(f"/chat/{msg_id}/revert", json={"repo": str(repo)})

    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert sorted(data["reverted"]) == ["app.py", "style.css"]
    assert data["failed"] == []
    assert (repo / "app.py").read_text() == "base\n"
    assert (repo / "style.css").read_text() == "body {}\n"
    assert stats_db.get_diff_revert_eligibility(msg_id, str(repo)) == {
        "app.py": "reverted",
        "style.css": "reverted",
    }


@pytest.mark.parametrize("deferred", [False, True])
def test_patch_view_and_revert_ignore_git_display_config(tmp_path, monkeypatch, deferred):
    from agent import git_changes
    from tests.test_git_changes import git, init_repo

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path.resolve() / "repo"
    repo.mkdir()
    init_repo(repo)
    git(repo, "config", "diff.noprefix", "true")
    git(repo, "config", "color.ui", "always")
    if deferred:
        monkeypatch.setattr(git_changes, "MAX_INLINE_DIFF_BYTES", 1)
    user_id = stats_db.insert_user_message("squid", "codex", "change the file")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    tracker = git_changes.prepare_tracker(str(repo), topic="squid", agent="codex", adhoc=False, msg_id=msg_id)
    path = repo / "app.txt"
    path.write_text("changed\n")
    event = tracker.build_event()
    assert bool(event.get("diff_deferred")) == deferred
    if not deferred:
        assert event["diff"].startswith("diff --git a/app.txt b/app.txt\n")
    stats_db.update_assistant_message(msg_id, "done", None, "done", context=json.dumps([event]))

    client = PairedBrowserClient(server.app)
    preview = client.get(f"/chat/{msg_id}/diff-file", params={"repo": str(repo), "path": "app.txt"})
    assert preview.status_code == 200
    patch = preview.json()["diff"]
    assert patch.startswith("diff --git a/app.txt b/app.txt\n")
    assert "\x1b" not in patch
    reverted = client.post(f"/chat/{msg_id}/revert", json={"repo": str(repo), "file_path": "app.txt"})
    assert reverted.status_code == 200
    assert reverted.json()["reverted"] == ["app.txt"]
    assert path.read_text() == "base\n"


@pytest.mark.parametrize("capture", ["small", "large", "old_inline", "old_inline_no_trees"])
def test_revert_preserves_non_utf8_file_bytes(tmp_path, monkeypatch, capture):
    from agent.git_changes import prepare_tracker
    from tests.test_git_changes import git, init_repo

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path.resolve() / "repo"
    repo.mkdir()
    init_repo(repo)
    git(repo, "config", "apply.whitespace", "fix")
    path = repo / "app.txt"
    original = b"caf\xe9\r\n"
    path.write_bytes(original)
    git(repo, "add", "app.txt")
    git(repo, "commit", "-m", "Latin-1 source")
    user_id = stats_db.insert_user_message("squid", "codex", "change the file")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    tracker = prepare_tracker(str(repo), topic="squid", agent="codex", adhoc=False, msg_id=msg_id)
    updated = b"plain ASCII\r\n" * (9000 if capture == "large" else 1)
    path.write_bytes(updated)
    event = tracker.build_event()
    assert event["diff_deferred"] is True and event["diff"] == ""
    if capture.startswith("old_inline"):
        lossy_patch = subprocess.check_output(["git", "diff", "--binary"], cwd=repo)
        event["diff"] = lossy_patch.decode("utf-8", errors="replace")
        event.pop("diff_deferred")
    if capture == "old_inline_no_trees":
        event.pop("base")
        event.pop("head")
    stats_db.update_assistant_message(msg_id, "done", "session-1", "done", context=json.dumps([event]))

    client = PairedBrowserClient(server.app)
    preview = client.get(f"/chat/{msg_id}/diff-file", params={"repo": str(repo), "path": "app.txt"})
    assert preview.status_code == 200
    assert "caf\ufffd" in preview.json()["diff"]

    reverted = client.post(f"/chat/{msg_id}/revert", json={"repo": str(repo)})
    if capture == "old_inline_no_trees":
        assert reverted.status_code == 409
        assert reverted.json()["failed"] == [{"file": "app.txt", "error": "no lossless patch available"}]
        assert path.read_bytes() == updated
    else:
        assert reverted.status_code == 200
        assert reverted.json()["reverted"] == ["app.txt"]
        assert path.read_bytes() == original


@pytest.mark.parametrize("legacy", [False, True])
def test_large_gitdiff_history_and_paged_file_view_preserve_historical_patch(tmp_path, monkeypatch, legacy):
    from agent.git_changes import MAX_INLINE_DIFF_BYTES, prepare_tracker
    from tests.test_git_changes import git, init_repo

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    init_repo(repo)
    changed = repo / "app.py"
    changed.write_text("base\n")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    user_id = stats_db.insert_user_message("squid", "codex", "change app")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    tracker = prepare_tracker(str(repo), topic="squid", agent="codex", adhoc=False, msg_id=msg_id)
    assert tracker is not None
    changed.write_text("".join(f"changed line {i}\n" for i in range(9000)))
    patch = git(repo, "diff", "--binary").stdout
    assert len(patch) > MAX_INLINE_DIFF_BYTES
    event = ({
        "name": "GitDiff",
        "repo": str(repo),
        "files": [{"status": "M", "path": "app.py"}],
        "diff": patch,
    } if legacy else tracker.build_event())
    stats_db.update_assistant_message(msg_id, "done", "session-1", "done", context=json.dumps([event]))

    client = PairedBrowserClient(server.app)
    history = client.get(f"/history/by-ids?ids={msg_id}")
    assert history.status_code == 200
    tool, = json.loads(history.json()["items"][0]["context"])
    assert tool["diff_deferred"] is True
    assert tool["diff"] == ""
    assert tool["files"][0]["additions"] == 9000
    assert tool["files"][0]["deletions"] == 1

    url = f"/chat/{msg_id}/diff-file"
    params = {"repo": str(repo), "path": "app.py"}
    first = client.get(url, params=params).json()
    assert 0 < first["next_offset"] < len(patch)
    assert first["diff"].endswith("\n")
    reconstructed = [first["diff"]]
    offset = first["next_offset"]
    cursor = first["next_cursor"]
    assert client.get(url, params={**params, "offset": offset}).status_code == 400
    while offset is not None:
        response = client.get(url, params={**params, "offset": offset, "cursor": cursor})
        assert response.status_code == 200
        page = response.json()
        reconstructed.append(page["diff"])
        assert page["next_offset"] is None or page["next_offset"] > offset
        offset = page["next_offset"]
        cursor = page["next_cursor"]
    assert "".join(reconstructed) == patch
    assert client.get(url, params={**params, "path": "other.py"}).status_code == 404

    if not legacy:
        (repo / ".gitattributes").write_text("app.py -diff\n")
        stale_page = client.get(url, params={
            **params, "offset": first["next_offset"], "cursor": first["next_cursor"],
        })
        assert stale_page.status_code == 409
        assert "changed" in stale_page.json()["error"]
        assert "GIT binary patch" in client.get(url, params=params).json()["diff"]
        (repo / ".gitattributes").unlink()

    reverted = client.post(f"/chat/{msg_id}/revert", json={"repo": str(repo)})
    assert reverted.json()["reverted"] == ["app.py"]
    assert changed.read_text() == "base\n"


def test_discard_worktree_blocker_marks_conflict_row_discarded(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    wt = worktree_mod.ensure_worktree(repo, "squid", "42")
    stats_db.save_worktree("squid", "42", str(repo), str(wt), worktree_mod.branch_name("squid", "42"))
    stats_db.mark_worktree_status("squid", "42", str(repo), "conflict")

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/42/worktree/discard", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    rows = stats_db.get_worktrees("squid", "42")
    assert len(rows) == 1
    assert rows[0]["status"] == "discarded"
    assert not wt.exists()


def test_discard_worktree_blocker_handles_missing_registry_row(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    wt = worktree_mod.ensure_worktree(repo, "squid", "43")

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/43/worktree/discard", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert not wt.exists()


def test_discard_worktree_blocker_is_idempotent_when_already_gone(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/44/worktree/discard", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True, "already_resolved": True}


def test_retry_worktree_resolution_promotes_manual_resolution(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    worktree_mod.ensure_worktree(repo, "squid", "50")
    wt_a = worktree_mod.worktree_path(repo, "squid", "50")
    worktree_mod.ensure_worktree(repo, "squid", "51")
    wt_b = worktree_mod.worktree_path(repo, "squid", "51")
    stats_db.save_worktree("squid", "51", str(repo), str(wt_b), worktree_mod.branch_name("squid", "51"))
    (wt_a / "app.py").write_text("first\n")
    worktree_mod.sync_after_turn(repo, "squid", "50", msg_id=50)
    (wt_b / "app.py").write_text("second\n")
    assert worktree_mod.sync_after_turn(repo, "squid", "51", msg_id=51) == ["app.py"]
    stats_db.mark_worktree_status("squid", "51", str(repo), "conflict")

    integration = worktree_mod.integration_worktree_path(repo, "squid", "51")
    (integration / "app.py").write_text("resolved\n")

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/51/worktree/retry", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert (repo / "app.py").read_text() == "resolved\n"
    rows = stats_db.get_worktrees("squid", "51")
    assert len(rows) == 1
    assert rows[0]["status"] == "resolved"


def test_retry_worktree_resolution_promotes_stale_pending_worktree(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    wt = worktree_mod.ensure_worktree(repo, "squid", "52")
    stats_db.save_worktree("squid", "52", str(repo), str(wt), worktree_mod.branch_name("squid", "52"))
    (wt / "app.py").write_text("stale pending\n")

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/52/worktree/retry", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert (repo / "app.py").read_text() == "stale pending\n"
    assert stats_db.get_worktrees("squid", "52") == []
    assert not wt.exists()


def test_retry_worktree_resolution_handles_missing_registry_row(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    worktree_mod.ensure_worktree(repo, "squid", "60")
    wt_a = worktree_mod.worktree_path(repo, "squid", "60")
    worktree_mod.ensure_worktree(repo, "squid", "61")
    wt_b = worktree_mod.worktree_path(repo, "squid", "61")
    (wt_a / "app.py").write_text("first\n")
    worktree_mod.sync_after_turn(repo, "squid", "60", msg_id=60)
    (wt_b / "app.py").write_text("second\n")
    assert worktree_mod.sync_after_turn(repo, "squid", "61", msg_id=61) == ["app.py"]

    integration = worktree_mod.integration_worktree_path(repo, "squid", "61")
    (integration / "app.py").write_text("resolved without registry\n")

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/61/worktree/retry", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert (repo / "app.py").read_text() == "resolved without registry\n"
    assert not integration.exists()


def test_retry_worktree_resolution_is_idempotent_when_already_gone(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    with patch("agent.runners.get_active_msg_ids", return_value=set()):
        res = PairedBrowserClient(server.app).post("/chat/62/worktree/retry", json={
            "topic": "squid",
            "repo": str(repo),
        })

    assert res.status_code == 200
    assert res.json() == {"ok": True, "already_resolved": True}


def test_websocket_auto_resolve_starts_existing_stream_in_background(monkeypatch):
    drained = []

    async def stream():
        yield b"event: done\n\n"
        drained.append(True)

    async def fake_auto_resolve(msg_id, req):
        assert msg_id == 42
        assert req.topic == "squid"
        assert req.repo == "/repo"
        return server.StreamingResponse(stream(), headers={
            "X-Squid-Msg-Id": "84", "X-Squid-Agent": "claude", "X-Squid-Provider": "anthropic",
        })

    monkeypatch.setattr(server, "auto_resolve_worktree_conflict", fake_auto_resolve)

    async def run():
        result = await server._realtime_worktree_auto_resolve({
            "msg_id": 42, "topic": "squid", "repo": "/repo",
        })
        await asyncio.sleep(0)
        assert drained == [True]
        return result

    assert asyncio.run(run()) == {
        "ok": True, "msg_id": 84, "worktree_msg_id": 42,
        "agent": "claude", "provider": "anthropic",
    }


def test_websocket_auto_resolve_preserves_terminal_failure_detail(monkeypatch):
    published = []

    async def failed_stream():
        yield "event: done\ndata: \n\n"
        yield 'event: resolve_result\ndata: {"error":"resolved patch did not apply","conflicts":["ui/app.js"]}\n\n'

    async def worktree_record(*_args):
        return {"status": "conflict"}, True

    monkeypatch.setattr(server, "_validate_repo_path", lambda _repo: Path("/repo"))
    monkeypatch.setattr(server, "_worktree_record_or_existing_paths", worktree_record)
    monkeypatch.setattr(server, "get_message", lambda _msg_id: {"agent": "claude"})
    monkeypatch.setattr(server, "insert_realtime_event", lambda *args, **kwargs: published.append(args))

    asyncio.run(server._drain_auto_resolve_response(
        server.StreamingResponse(failed_stream()),
        worktree_msg_id=42, topic="squid", repo="/repo",
    ))

    assert published == [(
        "worktree.changed", "squid", "claude",
        {"repo": "/repo", "status": "conflict", "auto_resolve_finished": True,
         "error": "resolved patch did not apply", "conflicts": ["ui/app.js"]},
        42,
    )]


def test_cancelled_websocket_auto_resolve_does_not_publish_finished(monkeypatch):
    published = []

    async def cancelled_stream():
        yield b"event: status\ndata: resolving\n\n"
        raise asyncio.CancelledError

    monkeypatch.setattr(server, "insert_realtime_event", lambda *args, **kwargs: published.append(args))

    async def run():
        response = server.StreamingResponse(cancelled_stream())
        with pytest.raises(asyncio.CancelledError):
            await server._drain_auto_resolve_response(
                response, worktree_msg_id=42, topic="squid", repo="/repo",
            )

    asyncio.run(run())
    assert published == []


def test_history_marks_missing_worktree_conflict_as_synced(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    tools = [{
        "name": "GitDiff",
        "repo": str(repo),
        "worktree_repo": str(worktree_mod.worktree_path(repo, "squid", str(msg_id))),
        "worktree_status": "conflict",
        "files": [{"status": "M", "path": "app.py"}],
    }]
    stats_db.update_assistant_message(msg_id, "done", "session-1", "done", context=json.dumps(tools))

    res = PairedBrowserClient(server.app).get(f"/history/by-ids?ids={msg_id}")

    assert res.status_code == 200
    item = res.json()["items"][0]
    hydrated_tools = json.loads(item["context"])
    assert hydrated_tools[0]["worktree_status"] == "synced"
    assert hydrated_tools[0]["already_resolved"] is True


def test_history_backfills_unresolved_worktree_paths(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
    (repo / "app.py").write_text("base\n")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    wt = worktree_mod.ensure_worktree(repo, "squid", str(msg_id))
    integration = worktree_mod.integration_worktree_path(repo, "squid", str(msg_id))
    integration.mkdir(parents=True)
    stats_db.save_worktree(
        "squid",
        str(msg_id),
        str(repo),
        str(wt),
        worktree_mod.branch_name("squid", str(msg_id)),
        integration_worktree_path=str(integration),
    )
    stats_db.mark_worktree_status("squid", str(msg_id), str(repo), "conflict")
    tools = [{
        "name": "GitDiff",
        "repo": str(repo),
        "worktree_repo": str(wt),
        "worktree_status": "conflict",
        "files": [{"status": "U", "path": "app.py"}],
    }]
    stats_db.update_assistant_message(msg_id, "done", "session-1", "done", context=json.dumps(tools))

    res = PairedBrowserClient(server.app).get(f"/history/by-ids?ids={msg_id}")

    assert res.status_code == 200
    item = res.json()["items"][0]
    hydrated_tools = json.loads(item["context"])
    assert hydrated_tools[0]["worktree_status"] == "conflict"
    assert hydrated_tools[0]["integration_worktree_path"] == str(integration)


class FinishedWorker:
    def position_of(self, seq):
        return 0


def test_realtime_chat_start_preserves_persisted_error_details():
    response = JSONResponse({
        "error": "worktree sync requires attention",
        "msg_id": 202,
        "worktrees": [{"repo_root": "/repo", "worktree_path": "/worktree"}],
    }, status_code=409)
    with patch("agent.server._prepare_chat_turn", new=AsyncMock(return_value=response)):
        result = asyncio.run(server._realtime_chat_start({"message": "hello", "topic": "squid"}))

    assert result == {
        "ok": False,
        "error": "worktree sync requires attention",
        "msg_id": 202,
        "worktrees": [{"repo_root": "/repo", "worktree_path": "/worktree"}],
        "status": 409,
    }


@pytest.mark.asyncio
async def test_realtime_chat_start_returns_resolved_provider_and_login_binding(monkeypatch):
    prepared = {
        "asst_msg_id": 202, "provider": "google_pers",
        "codex_binding": SimpleNamespace(dedicated=True),
    }
    monkeypatch.setattr(server, "_prepare_chat_turn", AsyncMock(return_value=prepared))
    monkeypatch.setattr(server, "maybe_sync", AsyncMock())
    monkeypatch.setattr(server, "_run_realtime_chat", AsyncMock())

    result = await server._realtime_chat_start({"message": "hello", "topic": "squid"})
    assert result["ok"]
    assert result["provider"] == "google_pers"
    assert result["dedicated_codex"] is True


def test_flow_plan_failure_prevents_http_and_websocket_execution():
    prepared = {"user_msg_id": 201, "asst_msg_id": 202}
    error = "Durable Flow plan could not be persisted. The turn was not started."
    request = server.ChatRequest(
        message="hello", topic="squid", agent="codex",
        flow_route="#squid@codex>@review",
    )
    with patch("agent.server.allocate_id", return_value="1"), \
         patch("agent.server._prepare_chat_turn", new=AsyncMock(return_value=prepared)), \
         patch("agent.server._persist_flow_plan", return_value=error), \
         patch("agent.server._run_realtime_chat") as run_realtime:
        http_result = asyncio.run(server.chat(request))
        websocket_result = asyncio.run(server._realtime_chat_start(request.model_dump()))

    assert http_result.status_code == 500
    assert json.loads(http_result.body) == {
        "error": "flow_plan_persistence_failed", "detail": error, "msg_id": 202,
    }
    assert websocket_result == {
        "ok": False, "error": "flow_plan_persistence_failed", "detail": error,
        "status": 500, "msg_id": 202,
    }
    run_realtime.assert_not_called()


def test_native_shell_uses_agent_cwd_without_worktree_setup(tmp_path):
    code_root = tmp_path / "project"
    code_root.mkdir()

    with patch("agent.server.get_agent", return_value={"cwd": "/tmp/agent-cwd"}), \
         patch("agent.server._resolve_agent_runtime", return_value=("codex", None, "codex", SimpleNamespace(fingerprint="f", provider=SimpleNamespace(dedicated_login=False)))), \
         patch("agent.server.upsert_topic"), \
         patch("agent.server.topic_memory_squid_config", return_value={"code_roots": [str(code_root)]}), \
         patch("agent.server.read_topic_memory", return_value={
             "topic": "squid", "content": "remember this", "revision": "rev-1",
         }), \
         patch("agent.server._repo_roots_for_code_roots") as repo_roots, \
         patch("agent.server.insert_user_message", return_value=201), \
         patch("agent.server.insert_assistant_message", return_value=202):
        prepared = asyncio.run(server._prepare_chat_turn(
            message="! pwd", topic="squid", agent="codex", include_topic_memory=True,
        ))

    assert prepared["cwd"] == "/tmp/agent-cwd"
    assert prepared["source_cwd"] == "/tmp/agent-cwd"
    assert prepared["code_roots"] == []
    assert prepared["native_shell"] is True
    assert prepared["shell_topic_memory"] == "remember this"
    repo_roots.assert_not_called()


def test_chat_attachments_enrich_effective_prompt_without_changing_display_prompt():
    with patch("agent.server.get_agent", return_value={"cwd": "/tmp/agent-cwd"}), \
         patch("agent.server._resolve_agent_runtime", return_value=("codex", None, "codex", SimpleNamespace(fingerprint="f", provider=SimpleNamespace(dedicated_login=False)))), \
         patch("agent.server.upsert_topic"), \
         patch("agent.server.topic_memory_squid_config", return_value={"code_roots": []}), \
         patch("agent.server.get_context_history", return_value=([], [])), \
         patch("agent.server.insert_user_message", return_value=201), \
         patch("agent.server.insert_assistant_message", return_value=202):
        prepared = asyncio.run(server._prepare_chat_turn(
            message="inspect this", topic="squid", agent="codex",
            attached_paths=["/tmp/screenshot.png"],
        ))

    assert prepared["display_prompt"] == "inspect this"
    assert prepared["effective_message"] == "inspect this\n\nFiles:\n- /tmp/screenshot.png"


def test_override_cwd_is_the_prepared_configured_cwd():
    with patch("agent.server.get_agent", return_value={"cwd": "/tmp/agent-cwd"}), \
         patch("agent.server._resolve_agent_runtime", return_value=("codex", None, "codex", SimpleNamespace(fingerprint="f", provider=SimpleNamespace(dedicated_login=False)))), \
         patch("agent.server.upsert_topic"), \
         patch("agent.server.topic_memory_squid_config", return_value={"code_roots": ["/repo"]}), \
         patch("agent.server.get_context_history", return_value=([], [])), \
         patch("agent.server.get_messages_by_ids", return_value=[]), \
         patch("agent.server.insert_user_message", return_value=201), \
         patch("agent.server.insert_assistant_message", return_value=202):
        prepared = asyncio.run(server._prepare_chat_turn(
            message="inspect", topic="squid", agent="codex", adhoc=True,
            override_cwd="/tmp/integration-worktree",
        ))

    assert prepared["cwd"] == "/tmp/integration-worktree"
    assert prepared["configured_cwd"] == "/tmp/integration-worktree"


def test_stream_response_passes_agent_cwd_and_code_roots_separately():
    captured = {}

    async def fake_dispatch(**kwargs):
        captured.update(kwargs)
        out_q = asyncio.Queue()
        await out_q.put(None)
        return out_q, 3, FinishedWorker()

    async def run():
        with patch.object(server.dispatcher, "dispatch", fake_dispatch), \
             patch("agent.server.update_assistant_message"):
            return [
                chunk
                async for chunk in server.stream_response(
                    "edit app.txt",
                    topic="squid",
                    agent="codex",
                    backend="codex",
                    model=None,
                    cwd="/tmp/squid",
                    context_history=[],
                    asst_msg_id=123,
                    code_roots=["/Users/haebin/Work/squid"],
                    display_prompt="user prompt",
                )
            ]

    chunks = asyncio.run(run())

    assert captured["cwd"] == "/tmp/squid"
    assert captured["code_roots"] == ["/Users/haebin/Work/squid"]
    assert captured["display_prompt"] == "user prompt"
    assert chunks[0].startswith("event: meta")
    assert chunks[-1] == "event: done\ndata: \n\n"


def test_sse_event_preserves_multiline_data_fields():
    assert server.sse_event("status", "first\nsecond\n\nthird") == (
        "event: status\n"
        "data: first\n"
        "data: second\n"
        "data: \n"
        "data: third\n\n"
    )


def test_sse_chunk_preserves_leading_spaces_after_sse_parsing():
    encoded = server.sse_chunk(" hello\n  world")
    assert encoded == "data:  hello\ndata:   world\n\n"
    parsed = []
    for line in encoded.splitlines():
        if line.startswith("data:"):
            field = line[5:]
            parsed.append(field[1:] if field.startswith(" ") else field)
    assert "\n".join(parsed) == " hello\n  world"


def test_status_recovers_final_content_from_text_events(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "half baked", "session-1", "pending")

    client = PairedBrowserClient(server.app)

    pending = client.get(f"/chat/{msg_id}/status")
    assert pending.status_code == 200
    assert pending.json()["status"] == "pending"
    assert pending.json()["content"] == "half baked"

    stats_db.insert_run_event(msg_id, 0, "text", "final from events")
    stats_db.insert_run_event(msg_id, 1, "done", None)
    done = client.get(f"/chat/{msg_id}/status")
    assert done.status_code == 200
    assert done.json()["status"] == "done"
    assert done.json()["content"] == "final from events"


def test_status_recovers_status_raw_from_run_events(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "half baked", "session-1", "pending")
    stats_db.insert_run_event(msg_id, 0, "status", "Working...\n")
    stats_db.insert_run_event(msg_id, 1, "text", "final from events")
    stats_db.insert_run_event(msg_id, 2, "status", "Done")
    stats_db.insert_run_event(msg_id, 3, "done", None)

    client = PairedBrowserClient(server.app)
    done = client.get(f"/chat/{msg_id}/status")

    assert done.status_code == 200
    assert done.json()["status"] == "done"
    assert done.json()["content"] == "final from events"
    assert done.json()["status_raw"] == "Working...\nDone"


def test_status_hydrates_pending_response_from_run_events(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "", None, "pending")
    stats_db.insert_run_event(msg_id, 0, "status", "Reading from DB\n")
    stats_db.insert_run_event(msg_id, 1, "tool", json.dumps({"name": "Read", "path": "agent/server.py"}))
    stats_db.insert_run_event(msg_id, 2, "text", "partial answer")
    stats_db.insert_run_event(msg_id, 3, "stats", json.dumps({"session_id": "session-1"}))

    client = PairedBrowserClient(server.app)
    pending = client.get(f"/chat/{msg_id}/status")

    assert pending.status_code == 200
    body = pending.json()
    assert body["status"] == "pending"
    assert body["content"] == "partial answer"
    assert body["status_raw"] == "Reading from DB\n"
    assert json.loads(body["context"]) == [{"name": "Read", "path": "agent/server.py"}]
    assert body["session_id"] == "session-1"


def test_status_keeps_pending_partial_content_without_text_events(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "partial snapshot", "session-1", "pending")
    stats_db.insert_run_event(msg_id, 0, "status", "Working...")
    stats_db.insert_run_event(msg_id, 1, "done", None)

    client = PairedBrowserClient(server.app)
    done = client.get(f"/chat/{msg_id}/status")

    assert done.status_code == 200
    assert done.json()["status"] == "pending"
    assert done.json()["content"] == "partial snapshot"


def test_event_replay_ignores_stale_error_when_message_is_done(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    user_id = stats_db.insert_user_message("squid", "codex", "prompt")
    msg_id = stats_db.insert_assistant_message("squid", "codex", user_id)
    stats_db.update_assistant_message(msg_id, "final text", "session-1", "done")
    stats_db.insert_run_event(msg_id, 0, "text", "final text")
    stats_db.insert_run_event(msg_id, 1, "error", "late transport error")

    client = PairedBrowserClient(server.app)
    with client.stream("GET", f"/chat/{msg_id}/events") as res:
        body = "".join(res.iter_text())

    assert res.status_code == 200
    assert "data:final text" in body
    assert "event: done" in body
    assert "late transport error" not in body


def test_stream_response_emits_heartbeat_during_idle_gap():
    """During a silent gap (no chunks) the SSE loop emits keepalive comments so
    proxies/mobile links don't drop the connection and force 'recovering' polling."""
    class _SlowQueue:
        """Times out the first get() (idle gap), then finishes the turn."""
        def __init__(self):
            self._n = 0

        async def get(self):
            self._n += 1
            if self._n == 1:
                await asyncio.sleep(3600)  # never returns before poll timeout
            return None  # end the turn

    async def fake_dispatch(**kwargs):
        return _SlowQueue(), 3, FinishedWorker()

    async def run():
        with patch.object(server.dispatcher, "dispatch", fake_dispatch), \
             patch("agent.server._OUT_Q_POLL_TIMEOUT", 0.01), \
             patch("agent.server._HEARTBEAT_TICKS", 1), \
             patch("agent.server.update_assistant_message"):
            return [
                chunk
                async for chunk in server.stream_response(
                    "prompt", topic="squid", agent="claude", backend="claude",
                    model=None, cwd="/tmp/squid", context_history=[], asst_msg_id=123,
                )
            ]

    chunks = asyncio.run(run())
    assert any(chunk == ": ping\n\n" for chunk in chunks)
    assert any(chunk == "event: done\ndata: \n\n" for chunk in chunks)


def test_stream_response_does_not_promote_status_to_final_content():
    async def fake_dispatch(**kwargs):
        out_q = asyncio.Queue()
        await out_q.put({"_status": "Working on it..."})
        await out_q.put(None)
        return out_q, 3, FinishedWorker()

    async def run():
        with patch.object(server.dispatcher, "dispatch", fake_dispatch), \
             patch("agent.server.update_assistant_message") as update_message:
            chunks = [
                chunk
                async for chunk in server.stream_response(
                    "prompt",
                    topic="squid",
                    agent="codex",
                    backend="codex",
                    model=None,
                    cwd="/tmp/squid",
                    context_history=[],
                    asst_msg_id=123,
                )
            ]
            return chunks, update_message.call_args

    chunks, update_call = asyncio.run(run())
    assert any(chunk == "event: status\ndata: Working on it...\n\n" for chunk in chunks)
    assert not any(chunk.startswith("data:Working on it...") for chunk in chunks)
    assert update_call.args[1] == ""
    assert update_call.args[3] == "done"


def test_drain_to_completion_continues_after_idle_timeout():
    async def run():
        out_q = asyncio.Queue()
        calls = 0

        async def fake_wait_for(awaitable, timeout):
            nonlocal calls
            awaitable.close()
            calls += 1
            if calls == 1:
                raise asyncio.TimeoutError()
            if calls == 2:
                return "final after idle"
            return None

        with patch("agent.server.asyncio.wait_for", fake_wait_for), \
             patch("agent.server.update_assistant_message") as update_message:
            await server._drain_to_completion(out_q, 123, "", "", None)
            return update_message.call_args

    update_call = asyncio.run(run())
    assert update_call.args[1] == "final after idle"
    assert update_call.args[3] == "done"


def test_drain_timeout_keeps_message_pending_instead_of_empty_error():
    async def run():
        with patch("agent.server.update_assistant_message") as update_message:
            await server._drain_to_completion(
                asyncio.Queue(),
                123,
                "",
                "Still working...",
                None,
                drain_timeout=0,
            )
            return update_message.call_args

    update_call = asyncio.run(run())
    assert update_call.args[1] == ""
    assert update_call.args[3] == "pending"
    assert update_call.kwargs["only_if_pending"] is True


def test_native_shell_drain_timeout_starts_after_processing_event():
    async def run():
        out_q = asyncio.Queue()
        time_values = iter([100.0, 100.0, 105.0])
        wait_timeouts = []
        wait_calls = 0

        async def fake_wait_for(awaitable, timeout):
            nonlocal wait_calls
            wait_calls += 1
            wait_timeouts.append(timeout)
            if wait_calls == 1:
                awaitable.close()
                raise asyncio.TimeoutError()
            if wait_calls == 2:
                awaitable.close()
                return {"_processing": {"topic": "squid"}}
            if wait_calls == 3:
                awaitable.close()
                return "done"
            awaitable.close()
            return None

        with patch("agent.server.asyncio.wait_for", fake_wait_for), \
             patch("agent.server.asyncio.get_event_loop") as get_loop, \
             patch("agent.server.update_assistant_message") as update_message:
            get_loop.return_value.time.side_effect = lambda: next(time_values)
            await server._drain_to_completion(
                out_q,
                123,
                "",
                "",
                None,
                drain_timeout=10,
                native_shell=True,
            )
            return wait_timeouts, update_message.call_args

    wait_timeouts, update_call = asyncio.run(run())
    assert wait_timeouts == [30.0, 30.0, 10.0, 5.0]
    assert update_call.args[1] == "done"
    assert update_call.args[3] == "done"


def test_backend_native_chat_command_detection_excludes_squid_commands():
    assert server._is_backend_native_chat_command("/usage")
    assert server._is_backend_native_chat_command("/cost")
    assert server._is_backend_native_chat_command("/model opus")
    assert not server._is_backend_native_chat_command("/clear")
    assert not server._is_backend_native_chat_command("/s cost")
    assert not server._is_backend_native_chat_command("plain prompt")


def test_compact_is_no_longer_squid_owned():
    """/compact was Squid's own clear-alias (ADR-0013); it's now passed through
    natively so interactive-protocol backends can run their own compaction."""
    assert server._is_backend_native_chat_command("/compact")
    assert "compact" not in server._SQUID_CHAT_COMMANDS


def test_chat_rejects_server_side_hidden_route_chain():
    client = PairedBrowserClient(server.app)
    res = client.post("/chat", json={
        "route": "#squid@codex>@revucla",
        "message": "review this",
        "topic": "squid",
        "agent": "codex",
    })

    assert res.status_code == 400
    assert res.json()["error"] == "route chains are executed as explicit UI turns"


def test_canonical_flow_route_strips_whitespace_without_reordering_clauses():
    # Comma-separated parts must keep their original order: an Origin
    # Broadcast atom can inherit an omitted half from its nearest
    # fully-explicit predecessor by rolling anchor (ADR-0032), so reordering
    # parts can change what they resolve to — it is not a safe normalization.
    route = " @review>@codex , #squid@codex>@test "

    assert server.canonical_flow_route(route) == "@review>@codex,#squid@codex>@test"


def test_backend_native_chat_commands_bypass_context_augmentation_for_any_agent():
    cases = [
        ("/usage", "claude-live"),
        ("/cost", "codex"),
        ("/model opus", "opencode"),
    ]

    for native_command, backend_id in cases:
        captured = {}

        async def fake_dispatch(**kwargs):
            captured.update(kwargs)
            out_q = asyncio.Queue()
            await out_q.put(None)
            return out_q, 1, FinishedWorker()

        client = PairedBrowserClient(server.app)

        with patch("agent.server.get_agent", return_value={
                "backend": backend_id, "model": None, "cwd": "/tmp/project",
             }), \
             patch("agent.server.upsert_topic"), \
             patch("agent.server.get_topic_session", return_value=None), \
             patch("agent.server.get_context_history") as get_context_history, \
             patch("agent.server.topic_memory_squid_config", return_value={
                 "code_roots": ["/Users/haebin/Work/squid"],
             }), \
             patch("agent.server.read_topic_memory") as read_topic_memory, \
             patch("agent.server.get_messages_by_ids") as get_messages_by_ids, \
             patch("agent.server.insert_user_message", return_value=201), \
             patch("agent.server.insert_assistant_message", return_value=202), \
             patch("agent.server.update_assistant_message"), \
             patch.object(server.dispatcher, "dispatch", fake_dispatch):
            res = client.post("/chat", json={
                "message": native_command,
                "topic": "squid",
                "agent": "clive",
                "adhoc": True,
                "lookback": 3,
                "pinned_ids": [123],
                "include_topic_memory": True,
            })

        assert res.status_code == 200
        assert captured["prompt"] == native_command
        assert captured["context_history"] == []
        assert captured["code_roots"] == []
        get_context_history.assert_not_called()
        read_topic_memory.assert_not_called()
        get_messages_by_ids.assert_not_called()


def test_browser_lookback_dispatches_only_selected_exchange(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()

    resumable_prompt = stats_db.insert_user_message("work", "echo", "resumable prompt")
    resumable_reply = stats_db.insert_assistant_message("work", "echo", resumable_prompt)
    stats_db.update_assistant_message(resumable_reply, "resumable reply", None, "done")
    fresh_prompt = stats_db.insert_user_message("work", "echo", "fresh prompt")
    fresh_reply = stats_db.insert_assistant_message("work", "echo", fresh_prompt, adhoc=True)
    stats_db.update_assistant_message(fresh_reply, "fresh reply", None, "done")
    captured = {}

    async def fake_dispatch(**kwargs):
        captured.update(kwargs)
        out_q = asyncio.Queue()
        await out_q.put(None)
        return out_q, 1, FinishedWorker()

    with patch("agent.server.get_agent", return_value={"backend": "echo"}), \
         patch("agent.server.topic_memory_squid_config", return_value={}), \
         patch.object(server.dispatcher, "dispatch", fake_dispatch):
        res = PairedBrowserClient(server.app).post("/chat", json={
            "message": "compare",
            "topic": "work",
            "agent": "echo",
            "adhoc": True,
            "lookback": 2,
            "lookback_via_pins": True,
            "pinned_ids": [fresh_reply],
        })

    assert res.status_code == 200
    assert [(item["role"], item["content"]) for item in captured["context_history"]] == [
        ("user", "fresh prompt"),
        ("assistant", "fresh reply"),
    ]


def test_chat_response_exposes_message_id_header():
    async def fake_dispatch(**kwargs):
        out_q = asyncio.Queue()
        await out_q.put(None)
        return out_q, 1, FinishedWorker()

    client = PairedBrowserClient(server.app)

    with patch("agent.server.get_agent", return_value={
            "backend": "codex", "model": None, "cwd": "/tmp/project",
         }), \
         patch("agent.server.upsert_topic"), \
         patch("agent.server.get_topic_session", return_value=None), \
         patch("agent.server.topic_memory_squid_config", return_value={}), \
         patch("agent.server.insert_user_message", return_value=201) as insert_user_message, \
         patch("agent.server.insert_assistant_message", return_value=202), \
         patch("agent.server.update_assistant_message"), \
         patch.object(server.dispatcher, "dispatch", fake_dispatch):
        res = client.post("/chat", json={
            "message": "hello",
            "topic": "squid",
            "agent": "codex",
            "source": "workflow",
        })

    assert res.status_code == 200
    assert res.headers["X-Squid-Msg-Id"] == "202"
    assert insert_user_message.call_args.kwargs["source"] == "workflow"


def test_blocked_worktree_turn_persists_recovery_context(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "WORKTREE_ISOLATION_ENABLED", True)
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    repo = tmp_path / "repo"
    repo.mkdir()
    blocker = {
        "repo_root": str(repo),
        "worktree_path": str(tmp_path / "turn"),
        "integration_worktree_path": str(tmp_path / "integration"),
        "status": "conflict",
        "msg_id": "7282",
        "conflicts": ["ui/app.js"],
    }

    async def fake_repo_roots(_code_roots):
        return [repo]

    async def fake_settle(_topic, _repo_roots):
        return [blocker]

    with patch("agent.server.get_agent", return_value={"cwd": str(repo)}), \
         patch("agent.server._resolve_agent_runtime", return_value=("codex", None, "codex", SimpleNamespace(fingerprint="f", provider=SimpleNamespace(dedicated_login=False)))), \
         patch("agent.server.get_topic_session", return_value=None), \
         patch("agent.server.topic_memory_squid_config", return_value={"code_roots": [str(repo)]}), \
         patch("agent.server._repo_roots_for_code_roots", fake_repo_roots), \
         patch("agent.worktree.settle_worktrees_before_turn", fake_settle):
        res = asyncio.run(server._prepare_chat_turn(
            message="next",
            topic="squid",
            agent="codex",
        ))

    assert res.status_code == 409
    body = json.loads(res.body)
    assert body["worktrees"] == [blocker]
    saved = stats_db.get_message(body["msg_id"])
    tools = json.loads(saved["context"])
    assert tools[0]["name"] == "GitDiff"
    assert tools[0]["worktree_blocker"] is True
    assert tools[0]["worktree_status"] == "conflict"
    assert tools[0]["worktree_conflicts"] == ["ui/app.js"]


def test_chat_allocates_short_flow_run_id_for_routed_turn():
    async def fake_dispatch(**kwargs):
        out_q = asyncio.Queue()
        await out_q.put(None)
        return out_q, 1, FinishedWorker()

    client = PairedBrowserClient(server.app)

    with patch("agent.server.allocate_id", return_value="1") as allocate_id, \
         patch("agent.server.get_agent", return_value={
            "backend": "codex", "model": None, "cwd": "/tmp/project",
         }), \
         patch("agent.server.upsert_topic"), \
         patch("agent.server.get_topic_session", return_value=None), \
         patch("agent.server.topic_memory_squid_config", return_value={}), \
         patch("agent.server.insert_user_message", return_value=201) as insert_user_message, \
         patch("agent.server.insert_assistant_message", return_value=202) as insert_assistant_message, \
         patch("agent.server.get_flow_run", return_value=None), \
         patch("agent.server.create_flow_run") as create_flow_run, \
         patch("agent.server.get_flow_steps", return_value=[{
             "step_id": "origin:0", "leg": "origin", "topic": "squid",
             "agent": "codex", "assistant_msg_id": None,
         }]), \
         patch("agent.server.claim_flow_step", return_value={"step_id": "origin:0"}), \
         patch("agent.server.link_flow_step_messages", return_value=True), \
         patch("agent.server.transition_flow_step", return_value=True), \
         patch("agent.server.update_assistant_message"), \
         patch.object(server.dispatcher, "dispatch", fake_dispatch):
        res = client.post("/chat", json={
            "message": "hello",
            "topic": "squid",
            "agent": "codex",
            "flow_route": "#squid@codex>@revuqwen",
        })

    assert res.status_code == 200
    assert res.headers["X-Squid-Flow-Run-Id"] == "1"
    allocate_id.assert_called_once_with("flow_run")
    assert insert_user_message.call_args.kwargs["flow_run_id"] == "1"
    assert insert_assistant_message.call_args.kwargs["flow_run_id"] == "1"
    create_flow_run.assert_called_once()
    assert create_flow_run.call_args.args[:3] == ("1", "#squid@codex>@revuqwen", 201)
    assert create_flow_run.call_args.kwargs == {
        "if_not_exists": True, "execution_mode": "durable",
    }


def test_flow_plan_failure_terminally_reconciles_prepared_turn():
    prepared = {"user_msg_id": 201, "asst_msg_id": 202}
    with patch("agent.server.get_flow_run", return_value=None), \
         patch("agent.server.create_flow_run", side_effect=sqlite3.OperationalError("disk full")), \
         patch("agent.server.cancel_flow_run") as cancel_run, \
         patch("agent.server.update_assistant_message") as update_message:
        error = server._persist_flow_plan("1", "#squid@codex>@review", prepared)

    assert error == "Durable Flow plan could not be persisted. The turn was not started."
    cancel_run.assert_not_called()
    update_message.assert_called_once_with(202, error, None, "error", only_if_pending=True)


def test_flow_origin_activation_failure_cancels_created_run():
    prepared = {
        "topic": "squid", "agent": "codex", "user_msg_id": 201, "asst_msg_id": 202,
    }
    with patch("agent.server.get_flow_run", return_value=None), \
         patch("agent.server.create_flow_run"), \
         patch("agent.server.get_flow_steps", return_value=[{
             "step_id": "origin:0", "leg": "origin", "topic": "squid",
             "agent": "codex", "assistant_msg_id": None,
         }]), \
         patch("agent.server.claim_flow_step", return_value={"step_id": "origin:0"}), \
         patch("agent.server.link_flow_step_messages", return_value=False), \
         patch("agent.server.cancel_flow_run", return_value=True) as cancel_run, \
         patch("agent.server.update_assistant_message"):
        error = server._persist_flow_plan("1", "#squid@codex>@review", prepared)

    assert error is not None
    cancel_run.assert_called_once()


def test_flow_activation_conflict_does_not_cancel_existing_run():
    prepared = {"user_msg_id": 201, "asst_msg_id": 202}
    with patch("agent.server.get_flow_run", return_value={
             "flow_run_id": "1", "route": "#squid@codex>@existing",
         }), \
         patch("agent.server.create_flow_run", side_effect=ValueError("different route")), \
         patch("agent.server.cancel_flow_run") as cancel_run, \
         patch("agent.server.transition_flow_step") as transition_step, \
         patch("agent.server.update_assistant_message"):
        error = server._persist_flow_plan("1", "#squid@codex>@review", prepared)

    assert error is not None
    cancel_run.assert_not_called()
    transition_step.assert_not_called()


def test_clear_command_kills_only_session_lane():
    client = PairedBrowserClient(server.app)

    with patch("agent.server.get_active_agent_for_topic", return_value="codex"), \
         patch("agent.server.get_agent", return_value={"name": "codex"}), \
         patch("agent.server.kill_procs_by_topic", return_value=1) as kill_procs, \
         patch("agent.server.clear_topic_session") as clear_session:
        res = client.post("/cmd", json={"command": "clear", "topic": "squid"})

    assert res.status_code == 200
    assert res.json() == {"ok": True, "agent": "codex"}
    kill_procs.assert_called_once_with("squid", agent="codex", adhoc=False)
    clear_session.assert_called_once_with("squid", "codex")


def test_topic_session_includes_session_turn_count():
    client = PairedBrowserClient(server.app)

    with patch("agent.server.get_agent", return_value={"name": "codex"}), \
         patch("agent.server.get_topic_session", return_value={"session_id": "sid-1", "cwd": "/tmp"}), \
         patch("agent.server.get_session_injected_context", return_value={}), \
         patch("agent.server.get_session_turn_count", return_value=0):
        res = client.get("/topics/squid/session?agent=codex")

    assert res.status_code == 200
    assert res.json()["session_turn_count"] == 0

    with patch("agent.server.get_agent", return_value={"name": "codex"}), \
         patch("agent.server.get_topic_session", return_value=None):
        res = client.get("/topics/squid/session?agent=codex")

    assert res.status_code == 200
    assert res.json()["session_turn_count"] == 0

    with patch("agent.server.get_agent", return_value=None):
        res = client.get("/topics/squid/session?agent=missing")

    assert res.status_code == 404


def test_clear_command_rejects_unknown_agent():
    client = PairedBrowserClient(server.app)

    with patch("agent.server.get_agent", return_value=None), \
         patch("agent.server.kill_procs_by_topic") as kill_procs, \
         patch("agent.server.clear_topic_session") as clear_session:
        res = client.post("/cmd", json={"command": "clear", "topic": "squid", "agent": "missing"})

    assert res.status_code == 400
    assert res.json()["error"] == "agent not found: missing"
    kill_procs.assert_not_called()
    clear_session.assert_not_called()


def test_health_returns_harnesses_and_providers_without_backend_aliases(monkeypatch):
    from agent.harnesses import HARNESS_DEFAULT_PROVIDER

    monkeypatch.setitem(HARNESS_DEFAULT_PROVIDER, "claudecode", "anthropic")
    monkeypatch.setitem(
        providers_mod.PROVIDERS, "anthropic",
        providers_mod._validate_provider("anthropic", providers_mod._DEFAULT_PROVIDERS["anthropic"]),
    )
    client = PairedBrowserClient(server.app)
    response = client.get("/health")

    assert response.status_code == 200
    body = response.json()
    assert "backends" not in body
    assert body["version"] == server.SQUID_VERSION
    assert "install_on_restart" not in body["updates"]
    assert isinstance(body["updates"]["can_manage"], bool)
    claudecode = next(h for h in body["harnesses"] if h["id"] == "claudecode")
    assert claudecode["default_provider"] == "anthropic"
    assert body["providers"]["anthropic"]["gauge"]["type"] == "claude"
    assert body["providers"]["anthropic"]["color"].startswith("#")


def test_source_checkout_rejects_install():
    with patch("agent.server.SQUID_VERSION", "0+local"), pytest.raises(ValueError, match="local source checkout"):
        server._upgrade_command()


def test_unmanaged_install_rejected():
    with patch("agent.server.SQUID_VERSION", "0.1.0"), patch("agent.server._upgrade_manager", return_value=None), pytest.raises(ValueError, match="managed by uv or pipx"):
        server._upgrade_command()


@pytest.mark.parametrize(("contents", "expected"), [
    ('[tool]\nrequirements = [{ specifier = "==1.0", name = "agentsquid" }]', True),
    ("[[tool.requirements]]\nname = 'agentsquid'\nspecifier = '==1.2rc1'", True),
    ('[tool]\nrequirements = [{ name = "agentsquid", specifier = ">=0.dev0" }]', False),
    ('[tool]\nrequirements = [{ name = "agentsquid", specifier = "==1.*" }]', False),
    ('[tool]\nrequirements = [{ name = "agentsquid", specifier = ">=1, ==1.2" }]', True),
    ('[tool]\nentrypoints = [{ name = "agentsquid" }]', None),
    ('[tool]\nrequirements = [{ name = "agentsquid",', None),
])
def test_uv_pin_detection(tmp_path, monkeypatch, contents, expected):
    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    (tmp_path / "uv-receipt.toml").write_text(contents)
    assert server._uv_version_pinned() is expected


def test_uv_tool_upgrade(tmp_path, monkeypatch):
    monkeypatch.setenv("UV_TOOL_DIR", str(tmp_path / "other"))
    prefix = tmp_path / "tools" / "agentsquid"
    prefix.mkdir(parents=True)
    monkeypatch.setattr(sys, "prefix", str(prefix))
    monkeypatch.setattr(server, "SQUID_VERSION", "1.0")
    assert server._upgrade_manager() is None
    receipt = prefix / "uv-receipt.toml"
    receipt.write_text("invalid")
    assert server._uv_version_pinned() is None
    with pytest.raises(ValueError, match="verify"):
        server._upgrade_command(True)
    receipt.write_text('[tool]\nrequirements = [{ name = "agentsquid", specifier = "==1.0" }]')
    with patch("agent.server.shutil.which", return_value="/bin/uv"):
        with pytest.raises(ValueError, match="pinned"):
            server._upgrade_command()
        assert server._upgrade_command(True)[0][-1] == "agentsquid@latest"
        receipt.write_text('[tool]\nrequirements = [{ name = "agentsquid" }]')
        command, env = server._upgrade_command()
        assert command == ["/bin/uv", "tool", "upgrade", "agentsquid"]
        assert env["UV_TOOL_DIR"] == str(prefix.parent)


def test_pipx_upgrade_runs_agentsquid_upgrade(tmp_path, monkeypatch):
    other = str(tmp_path / "other")
    monkeypatch.setenv("PIPX_HOME", other)
    prefix = tmp_path / "running app" / "venvs" / "agentsquid"
    prefix.mkdir(parents=True)
    (prefix / "pipx_metadata.json").touch()
    monkeypatch.setattr(sys, "prefix", str(prefix))
    with patch("agent.server.SQUID_VERSION", "0.1.0"), patch("agent.server.shutil.which", return_value="/usr/local/bin/pipx"):
        command, env = server._upgrade_command()
        assert command == ["/usr/local/bin/pipx", "upgrade", "agentsquid"]
        assert env["PIPX_HOME"] == str(tmp_path / "running app")
    assert server.os.environ["PIPX_HOME"] == other


@pytest.mark.parametrize("failed", [None, "installing", "stopping", "starting"])
def test_package_worker_stops_at_failure(tmp_path, failed):
    from agent import package_update
    state = tmp_path / "job.json"
    calls = []

    def execute(args, **kwargs):
        calls.append(args)
        if json.loads(state.read_text())["phase"] == failed:
            raise subprocess.CalledProcessError(1, args)

    with patch.object(subprocess, "run", side_effect=execute):
        assert package_update.run(state, "job", "cli", ["manager"]) == int(bool(failed))
    count = {"installing": 1, "stopping": 2}.get(failed, 3)
    assert calls == [["manager"], ["cli", "stop"], ["cli", "start"]][:count]
    assert json.loads(state.read_text()) == {"id": "job", "phase": failed + " failed" if failed else "done"}


def test_lifecycle_start_backgrounds_server(tmp_path, capsys):
    pid_file = tmp_path / "agentsquid.pid"
    boot_log = tmp_path / "boot.log"
    proc = SimpleNamespace(pid=1234, poll=lambda: None)
    health_checks = [False, True]

    with patch("agent.server._lifecycle_paths", return_value=(pid_file, boot_log)), \
         patch("agent.server._read_lifecycle_pid", return_value=None), \
         patch("agent.server._health_ok", side_effect=lambda host, port: health_checks.pop(0)), \
         patch("agent.server._configure_tailscale_serve") as configure, \
         patch("agent.server._print_tailscale_access"), \
         patch("agent.instance_auth.instance_credentials", return_value=SimpleNamespace(issue=lambda: "test-code")), \
         patch("agent.server.subprocess.Popen", return_value=proc) as popen, \
         patch("agent.server.time.sleep"):
        assert server._lifecycle_start("127.0.0.1", 8000) == 0

    assert pid_file.read_text() == "1234\n"
    args, kwargs = popen.call_args
    assert args[0] == [sys.executable, "-m", "agent.server", "--fg", "--no-pairing-link"]
    output = capsys.readouterr().out
    assert "expires in 5 minutes" in output
    assert "http://127.0.0.1:8000/instance/pair#code=test-code" in output
    configure.assert_called_once_with(8000)
    assert kwargs["env"]["SQUID_SERVE_BY_PARENT"] == "1"
    assert kwargs["stdin"] is subprocess.DEVNULL
    assert kwargs["stderr"] is subprocess.STDOUT
    assert kwargs["start_new_session"] is True
    assert kwargs["close_fds"] is True


def test_lifecycle_paths_use_user_squid_home(tmp_path):
    with patch("agent.server.Path.home", return_value=tmp_path):
        pid_file, boot_log = server._lifecycle_paths()

    assert pid_file == tmp_path / ".squid" / "agentsquid.pid"
    assert boot_log == tmp_path / ".squid" / "logs" / "boot.log"
    assert boot_log.parent.is_dir()


def test_lifecycle_stop_uses_pid_file(tmp_path):
    pid_file = tmp_path / "agentsquid.pid"
    pid_file.write_text("1234\n")
    boot_log = tmp_path / "boot.log"

    with patch("agent.server._lifecycle_paths", return_value=(pid_file, boot_log)), \
         patch("agent.server._pid_running", side_effect=[True, False]), \
         patch("agent.server._pid_looks_like_agentsquid", return_value=True), \
         patch("agent.server.os.kill") as kill:
        assert server._lifecycle_stop("127.0.0.1", 8000) == 0

    kill.assert_called_once_with(1234, 15)
    assert not pid_file.exists()


def test_lifecycle_stop_without_pid_uses_http_shutdown(tmp_path):
    pid_file = tmp_path / "agentsquid.pid"
    boot_log = tmp_path / "boot.log"

    with patch("agent.server._lifecycle_paths", return_value=(pid_file, boot_log)), \
         patch("agent.server._health_ok", return_value=True) as health_ok, \
         patch("agent.server._request_http_shutdown", return_value=0) as shutdown:
        assert server._lifecycle_stop("127.0.0.1", 8000) == 0

    health_ok.assert_called_once_with("127.0.0.1", 8000)
    shutdown.assert_called_once_with("127.0.0.1", 8000)


def test_lifecycle_restart_stops_then_starts():
    with patch("agent.server._request_http_restart", return_value=None) as http_restart, \
         patch("agent.server._lifecycle_stop", return_value=0) as stop, \
         patch("agent.server._lifecycle_start", return_value=0) as start:
        assert server._lifecycle_restart("127.0.0.1", 8000) == 0

    http_restart.assert_called_once_with("127.0.0.1", 8000)
    stop.assert_called_once_with("127.0.0.1", 8000)
    start.assert_called_once_with("127.0.0.1", 8000)


def test_lifecycle_restart_prefers_running_server_restart():
    with patch("agent.server._request_http_restart", return_value=0) as http_restart, \
         patch("agent.server._lifecycle_stop") as stop, \
         patch("agent.server._print_browser_pairing_link") as pairing_link, \
         patch("agent.server._lifecycle_start") as start:
        assert server._lifecycle_restart("127.0.0.1", 8000) == 0

    http_restart.assert_called_once_with("127.0.0.1", 8000)
    stop.assert_not_called()
    start.assert_not_called()
    pairing_link.assert_called_once_with("127.0.0.1", 8000)


def test_request_http_restart_uses_host_credential_and_waits_for_new_health():
    class Response:
        def __init__(self, payload):
            self.status = 200
            self.payload = payload

        def read(self):
            return json.dumps(self.payload).encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    calls = []

    def fake_urlopen(request, timeout):
        calls.append(request)
        if len(calls) == 1:
            return Response({"boot_time": "old"})
        if len(calls) == 2:
            return Response({"ok": True})
        return Response({"boot_time": "new"})

    with patch("agent.server.urllib.request.urlopen", side_effect=fake_urlopen), \
         patch("agent.server.time.sleep"), \
         patch("agent.instance_auth.host_token", return_value="test-host-token"), \
         patch("agent.server.urllib.request.build_opener", return_value=SimpleNamespace(open=fake_urlopen)):
        assert server._request_http_restart("127.0.0.1", 8000) == 0

    restart_request = calls[1]
    assert restart_request.full_url == "http://127.0.0.1:8000/instance/restart"
    assert restart_request.get_header("Authorization") == "Bearer test-host-token"


def test_request_http_shutdown_uses_host_credential_and_waits_for_health_down():
    class Response:
        def __init__(self, payload):
            self.status = 200
            self.payload = payload

        def read(self):
            return json.dumps(self.payload).encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    calls = []
    health_checks = 0

    def fake_urlopen(request, timeout):
        nonlocal health_checks
        calls.append(request)
        if isinstance(request, str):
            health_checks += 1
            if health_checks == 1:
                return Response({"status": "ok"})
            raise OSError("down")
        return Response({"ok": True})

    with patch("agent.server.urllib.request.urlopen", side_effect=fake_urlopen), \
         patch("agent.server.time.sleep"), \
         patch("agent.instance_auth.host_token", return_value="test-host-token"), \
         patch("agent.server.urllib.request.build_opener", return_value=SimpleNamespace(open=fake_urlopen)):
        assert server._request_http_shutdown("127.0.0.1", 8000) == 0

    shutdown_request = calls[1]
    assert shutdown_request.full_url == "http://127.0.0.1:8000/instance/shutdown"
    assert shutdown_request.get_header("Authorization") == "Bearer test-host-token"


def test_main_dispatches_start_command():
    with patch.object(sys, "argv", ["agentsquid", "start"]), \
         patch("agent.server._lifecycle_start", return_value=0) as start:
        try:
            server.main()
        except SystemExit as exc:
            assert exc.code == 0
        else:
            raise AssertionError("main should exit after lifecycle command")

    start.assert_called_once_with(server._cfg["server"]["host"], server._cfg["server"]["port"])


def test_public_agent_config_includes_provider_color(monkeypatch):
    # Provider labels are user-configurable (squid.yaml `providers:` section
    # replaces the shipped defaults wholesale — see providers.py's
    # _configured_providers), so pin the "anthropic" entry here rather than
    # asserting on whatever the machine running this test happens to have
    # configured.
    monkeypatch.setitem(
        providers_mod.PROVIDERS, "anthropic",
        Provider(id="anthropic", label="Claude", color="#AE5332", auth_type="subscription"),
    )
    item = server._public_agent_config({
        "name": "haiku",
        "harness": "claudecode",
        "provider": "anthropic",
        "model": None,
        "cwd": None,
    })

    assert item["color"] == item["provider_color"]
    assert item["color"].startswith("#")
    assert item["provider_label"] == "Claude"


def test_ollama_public_models_deduplicate_implicit_latest(monkeypatch):
    monkeypatch.setitem(providers_mod._PROVIDER_BINARY_PATH, "ollama", "/usr/bin/ollama")
    monkeypatch.setattr(
        providers_mod,
        "_installed_ollama_models",
        lambda base_url=None: {"qwen3.5-optimized", "qwen3.5-optimized:latest", "qwen3:8b"},
    )
    provider = Provider(
        id="ollama", auth_type="none", models=("qwen3.5-optimized",),
    )

    result = provider.public_dict()

    assert result["models"] == ["qwen3.5-optimized", "qwen3:8b"]
    assert "qwen3.5-optimized:latest" in result["pulled_models"]


def test_provider_static_quota_is_normalized_with_no_harness_involved(monkeypatch):
    provider = Provider(id="static-test", gauge=Gauge(type="static", text="Free tier", title="no reset"))
    monkeypatch.setitem(providers_mod.PROVIDERS, provider.id, provider)
    client = PairedBrowserClient(server.app)
    response = client.get(f"/quota/provider/{provider.id}")

    assert response.status_code == 200
    assert response.json() == {
        "status": "static",
        "text": "Free tier",
        "title": "no reset",
        "used_percent": None,
        "reset_at": None,
    }


def test_provider_claude_quota_skips_fetch_without_credentials(monkeypatch):
    async def fail_quota_claude():
        raise AssertionError("quota_claude should not be called")

    monkeypatch.setattr(creds, "get_org_id", lambda: None)
    monkeypatch.setattr(creds, "get_session_key", lambda: None)
    monkeypatch.setattr(server, "quota_claude", fail_quota_claude)

    response = asyncio.run(
        server._quota_snapshot_for_provider(
            Provider(id="anthropic", label="Claude", gauge=Gauge(type="claude")),
            "anthropic",
        )
    )

    assert response.status_code == 200
    assert json.loads(response.body) == {
        "status": "unauthenticated",
        "text": "auth",
        "title": "Claude credentials not configured",
        "used_percent": None,
        "reset_at": None,
    }


def test_provider_claude_quota_reports_keychain_interaction_required(monkeypatch, tmp_path):
    subscription = server.codex_subscription
    monkeypatch.setattr(subscription, "home_for", lambda *_: tmp_path)
    monkeypatch.setattr(subscription, "ensure_home", lambda *_: tmp_path)
    monkeypatch.setattr(subscription.sys, "platform", "darwin")
    monkeypatch.setattr(subscription.subprocess, "run", lambda *args, **kwargs: SimpleNamespace(returncode=36))

    response = asyncio.run(server._dedicated_claude_quota(Provider(id="personal")))

    assert response.status_code == 401
    assert json.loads(response.body) == {
        "error": "Provider credentials unavailable",
        "code": "keychain_interaction_required",
    }


def test_provider_subscription_quota_skips_fetch_without_credentials(monkeypatch):
    async def fail_quota_codex():
        raise AssertionError("quota_codex should not be called")

    async def fail_quota_cursor():
        raise AssertionError("quota_cursor should not be called")

    monkeypatch.setattr(creds, "get_codex_cli_auth", lambda: {})
    monkeypatch.setattr(creds, "get_codex_token", lambda: None)
    monkeypatch.setattr(creds, "get_cursor_token", lambda: None)
    monkeypatch.setattr(server, "quota_codex", fail_quota_codex)
    monkeypatch.setattr(server, "quota_cursor", fail_quota_cursor)

    codex = asyncio.run(
        server._quota_snapshot_for_provider(
            Provider(id="openai", label="GPT", gauge=Gauge(type="codex")),
            "openai",
        )
    )
    cursor = asyncio.run(
        server._quota_snapshot_for_provider(
            Provider(id="cursor", label="Cursor", gauge=Gauge(type="cursor")),
            "cursor",
        )
    )

    assert codex.status_code == 200
    assert json.loads(codex.body)["status"] == "unauthenticated"
    assert json.loads(codex.body)["title"] == "GPT credentials not configured"
    assert cursor.status_code == 200
    assert json.loads(cursor.body)["status"] == "unauthenticated"
    assert json.loads(cursor.body)["title"] == "Cursor credentials not configured"


def test_provider_balance_quota_skips_fetch_without_api_key():
    response = asyncio.run(
        server._quota_snapshot_for_provider(
            Provider(
                id="deepseek",
                label="DeepSeek",
                auth_type="api_key",
                api_key={"env": "SQUID_TEST_MISSING_DEEPSEEK_KEY"},
                gauge=Gauge(type="deepseek"),
            ),
            "deepseek",
        )
    )

    assert response.status_code == 200
    assert json.loads(response.body) == {
        "status": "unauthenticated",
        "text": "auth",
        "title": "DeepSeek credentials not configured",
        "used_percent": None,
        "reset_at": None,
    }


def test_codex_gauge_auth_detects_cli_auth(monkeypatch):
    monkeypatch.setattr(creds, "get_codex_cli_auth", lambda: {"access_token": "token"})
    monkeypatch.setattr(creds, "get_codex_token", lambda: None)

    assert server._gauge_authed("codex", Provider(id="openai")) is True


def test_provider_quota_404s_for_unknown_provider():
    client = PairedBrowserClient(server.app)
    response = client.get("/quota/provider/does-not-exist")

    assert response.status_code == 404


def test_codex_quota_normalizes_weekly_primary_window(monkeypatch):
    async def fake_quota_codex(token, account_id):
        return server.JSONResponse({
            "rate_limit": {
                "primary_window": {
                    "used_percent": 50,
                    "limit_window_seconds": 604800,
                    "reset_after_seconds": 600,
                },
                "secondary_window": None,
            },
        })

    monkeypatch.setattr(server, "_fetch_codex_quota", fake_quota_codex)
    provider = Provider(id="openai", label="GPT", gauge=Gauge(type="codex"))

    response = asyncio.run(server._quota_snapshot_for_provider(provider, "openai"))

    assert response.status_code == 200
    body = json.loads(response.body)
    assert body["used_percent"] == 50
    assert body["seven_day"]["used_percent"] == 50
    assert body["reset_at"] == body["seven_day"]["reset_at"]


def test_claude_quota_disables_redirects(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"five_hour": {"utilization": 12}}

    class FakeAsyncSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, **kwargs):
            captured["url"] = url
            captured.update(kwargs)
            return FakeResponse()

    fake_requests = types.SimpleNamespace(AsyncSession=FakeAsyncSession)
    monkeypatch.setitem(sys.modules, "curl_cffi", types.SimpleNamespace(requests=fake_requests))
    monkeypatch.setitem(sys.modules, "curl_cffi.requests", fake_requests)
    monkeypatch.setattr(creds, "get_org_id", lambda: "org_123")
    monkeypatch.setattr(creds, "get_session_key", lambda: "session_123")

    response = asyncio.run(server.quota_claude())

    assert response.status_code == 200
    assert captured["url"] == "https://claude.ai/api/organizations/org_123/usage"
    assert captured["allow_redirects"] is False


@pytest.mark.parametrize("browser_token,browser_account,expected_token,expected_account", [
    (None, None, "header.payload.signature", "acct_123"),
    ("browser.token", "workspace_456", "browser.token", "workspace_456"),
    ("browser.token", "", "browser.token", None),
    ("legacy.token", None, "header.payload.signature", "acct_123"),
])
def test_codex_quota_keeps_token_and_account_from_same_source(monkeypatch, browser_token, browser_account, expected_token, expected_account):
    captured = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"rate_limit": {"primary_window": {"used_percent": 12}}}

    class FakeAsyncSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, headers=None, impersonate=None, allow_redirects=None):
            captured["url"] = url
            captured["headers"] = headers or {}
            captured["impersonate"] = impersonate
            captured["allow_redirects"] = allow_redirects
            return FakeResponse()

    fake_requests = types.SimpleNamespace(AsyncSession=FakeAsyncSession)
    fake_curl = types.SimpleNamespace(requests=fake_requests)
    monkeypatch.setitem(sys.modules, "curl_cffi", fake_curl)
    monkeypatch.setitem(sys.modules, "curl_cffi.requests", fake_requests)
    monkeypatch.setattr(creds, "get_codex_cli_auth", lambda: {
        "access_token": "header.payload.signature",
        "account_id": "acct_123",
    })
    monkeypatch.setattr(creds, "get_codex_token", lambda: browser_token)
    monkeypatch.setattr(creds, "get_codex_account_id", lambda: browser_account)
    monkeypatch.setattr(server, "_codex_bearer_header", lambda token: f"Bearer {token}")

    response = asyncio.run(server.quota_codex())

    assert response.status_code == 200
    assert captured["url"] == "https://chatgpt.com/backend-api/wham/usage"
    assert captured["headers"]["Authorization"] == f"Bearer {expected_token}"
    assert captured["headers"].get("ChatGPT-Account-ID") == expected_account
    assert captured["headers"]["OpenAI-Beta"] == "codex-1"
    assert captured["headers"]["originator"] == "Codex Desktop"
    assert captured["allow_redirects"] is False


class _FakeHttpResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload


def _patch_balance_fetch(monkeypatch, payload, status_code=200, captured=None):
    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, headers=None, timeout=None):
            if captured is not None:
                captured["url"] = url
                captured["headers"] = headers or {}
            return _FakeHttpResponse(payload, status_code)

    monkeypatch.setattr(httpx, "AsyncClient", lambda: FakeAsyncClient())


def _balance_provider(provider_id: str, gauge: str, base_url: str) -> Provider:
    return Provider(
        id=provider_id, label=provider_id.title(), color="#4D6BFE",
        base_url=base_url, auth_type="api_key", api_key="sk-test",
        gauge=Gauge(type=gauge),
    )


def test_kimi_balance_quota_is_normalized(monkeypatch):
    captured = {}
    _patch_balance_fetch(monkeypatch, {
        "code": 0, "status": True,
        "data": {"available_balance": 24.92686, "voucher_balance": 4.92686, "cash_balance": 20},
    }, captured=captured)
    monkeypatch.setattr(creds, "get_max_budget", lambda gauge: None)
    provider = _balance_provider("kimi", "kimi", "https://api.moonshot.ai/anthropic")

    response = asyncio.run(server._quota_snapshot_for_provider(provider, "kimi"))

    assert response.status_code == 200
    assert json.loads(response.body) == {
        "status": "ok", "text": "$24.93", "raw": 24.92686,
        "used_percent": None, "reset_at": None,
        "title": "Kimi balance · $24.93",
    }
    assert captured["url"] == "https://api.moonshot.ai/v1/users/me/balance"
    assert captured["headers"]["Authorization"] == "Bearer sk-test"


def test_kimi_balance_quota_reports_spend_against_max_budget(monkeypatch):
    _patch_balance_fetch(monkeypatch, {
        "code": 0, "status": True, "data": {"available_balance": 20.0},
    })
    monkeypatch.setattr(creds, "get_max_budget", lambda gauge: 50.0)
    provider = _balance_provider("kimi", "kimi", "https://api.moonshot.ai/anthropic")

    response = asyncio.run(server._quota_snapshot_for_provider(provider, "kimi"))

    body = json.loads(response.body)
    assert body["max_budget"] == 50.0
    assert body["spent"] == 30.0
    assert body["max_budget_pct"] == 60
    assert body["title"] == "Kimi · $30.00 spent of $50.00"


def test_kimi_balance_quota_502s_when_upstream_rejects(monkeypatch):
    _patch_balance_fetch(monkeypatch, {}, status_code=401)
    monkeypatch.setattr(creds, "get_max_budget", lambda gauge: None)
    provider = _balance_provider("kimi", "kimi", "https://api.moonshot.ai/anthropic")

    response = asyncio.run(server._quota_snapshot_for_provider(provider, "kimi"))

    assert response.status_code == 502


def test_deepseek_balance_quota_still_normalized(monkeypatch):
    captured = {}
    _patch_balance_fetch(monkeypatch, {
        "balance_infos": [{"currency": "USD", "total_balance": "12.34"}],
    }, captured=captured)
    monkeypatch.setattr(creds, "get_max_budget", lambda gauge: None)
    provider = _balance_provider("deepseek", "deepseek", "https://api.deepseek.com/anthropic")

    response = asyncio.run(server._quota_snapshot_for_provider(provider, "deepseek"))

    assert response.status_code == 200
    body = json.loads(response.body)
    assert body["text"] == "$12.34"
    assert body["title"] == "DeepSeek balance · $12.34"
    assert captured["url"] == "https://api.deepseek.com/user/balance"


def test_max_budget_endpoints_are_gauge_scoped(monkeypatch):
    saved = {}
    monkeypatch.setattr(creds, "save_max_budget", lambda gauge, amount: saved.update({gauge: amount}))
    monkeypatch.setattr(creds, "clear_max_budget", lambda gauge: saved.pop(gauge, None))
    client = PairedBrowserClient(server.app)

    assert client.post("/config/kimi/max-budget", json={"amount": 25}).status_code == 200
    assert saved == {"kimi": 25}
    assert client.post("/config/kimi/max-budget", json={"amount": -1}).status_code == 400
    assert client.post("/config/claude/max-budget", json={"amount": 25}).status_code == 404
    assert client.delete("/config/kimi/max-budget").status_code == 200
    assert saved == {}


def test_agent_rejects_unconfigured_harness():
    client = PairedBrowserClient(server.app)
    response = client.post("/config/agents", json={
        "name": "invalid-harness-test",
        "harness": "not-configured",
    })

    assert response.status_code == 400
    assert "Unknown harness" in response.json()["error"]


def test_agent_save_supports_legacy_backend_not_null_schema(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    with stats_db._connect() as conn:
        conn.execute("""
            CREATE TABLE agents (
                name TEXT PRIMARY KEY,
                backend TEXT NOT NULL,
                harness TEXT,
                provider TEXT,
                model TEXT,
                cwd TEXT,
                timeout INTEGER,
                created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            )
        """)

    stats_db.init_db()
    changed = stats_db.upsert_agent(
        "oc",
        "opencode",
        "opencode",
        "opencode/big-pickle",
        None,
    )

    assert changed is False
    saved = stats_db.get_agent("oc")
    assert saved["backend"] == "opencode:opencode"
    assert saved["harness"] == "opencode"
    assert saved["provider"] == "opencode"
    assert saved["model"] == "opencode/big-pickle"


def test_yaml_config_can_be_read_validated_and_atomically_updated(tmp_path):
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    config_path = state_dir / "squid.yaml"
    config_path.write_text(_config_yaml(tmp_path))
    client = PairedBrowserClient(server.app)
    original_cfg = dict(server._cfg)
    original_roots = list(server._LOCALFILE_ROOTS)

    try:
        with patch("agent.config._USER_CONFIG", config_path), \
             patch.object(server, "_USER_CONFIG", config_path):
            loaded = client.get("/config/yaml")
            assert loaded.status_code == 200
            data = loaded.json()
            assert data["content"].startswith("# retained comment")

            updated = data["content"].replace("port: 8000", "port: 8123")
            saved = client.put("/config/yaml", json={
                "content": updated,
                "revision": data["revision"],
            })
            assert saved.status_code == 200
            assert saved.json()["restart_required"] is True
            assert "port: 8123" in config_path.read_text()
            assert "port: 8000" in (state_dir / "squid.yaml.bak").read_text()

            invalid = client.put("/config/yaml", json={
                "content": updated.replace('host: "127.0.0.1"', 'host: "0.0.0.0"'),
                "revision": saved.json()["revision"],
            })
            assert invalid.status_code == 400
            assert "127.0.0.1" in invalid.json()["error"]
            assert config_path.read_text() == updated
    finally:
        server._cfg.clear()
        server._cfg.update(original_cfg)
        providers_mod.reload_providers()
        server._LOCALFILE_ROOTS[:] = original_roots


def test_yaml_provider_update_refreshes_pi_models_config(tmp_path, monkeypatch):
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    config_path = state_dir / "squid.yaml"
    original_cfg = dict(server._cfg)
    original_providers = dict(providers_mod.PROVIDERS)
    content = _config_yaml(tmp_path) + '''
  baseten:
    label: Baseten
    color: "#19E76E"
    base_url: "https://inference.baseten.co"
    supported_apis: [/v1/chat/completions]
    auth: {type: api_key, api_key: test-key}
'''
    config_path.write_text(content)
    pi_models = tmp_path / "models.json"
    monkeypatch.setattr("agent.resolve.PI_MODELS_FILE", str(pi_models))
    monkeypatch.setattr(server, "list_agents", lambda: [{
        "name": "pibt", "harness": "pi", "provider": "baseten",
        "model": "deepseek-ai/DeepSeek-V4-Flash-0731",
    }])

    try:
        with patch("agent.config._USER_CONFIG", config_path), \
             patch.object(server, "_USER_CONFIG", config_path):
            loaded = PairedBrowserClient(server.app).get("/config/yaml").json()
            updated = loaded["content"].replace(
                "https://inference.baseten.co\"",
                "https://inference.baseten.co/v1\"",
            )
            saved = PairedBrowserClient(server.app).put("/config/yaml", json={
                "content": updated,
                "revision": loaded["revision"],
            })

        assert saved.status_code == 200
        assert providers_mod.PROVIDERS["baseten"].base_url == "https://inference.baseten.co/v1"
        models = json.loads(pi_models.read_text())
        assert models["providers"]["baseten"]["baseUrl"] == "https://inference.baseten.co/v1"
    finally:
        server._cfg.clear()
        server._cfg.update(original_cfg)
        providers_mod.PROVIDERS.clear()
        providers_mod.PROVIDERS.update(original_providers)


def test_startup_pi_models_sync_heals_stale_base_url(tmp_path, monkeypatch):
    pi_models = tmp_path / "models.json"
    pi_models.write_text(json.dumps({"providers": {"baseten": {
        "baseUrl": "http://192.168.0.7:8080",
        "api": "openai-completions",
        "apiKey": "$SQUID_PI_BASETEN_API_KEY",
        "models": [{"id": "deepseek-ai/DeepSeek-V4-Flash-0731", "name": "Baseten"}],
    }}}))
    monkeypatch.setattr("agent.resolve.PI_MODELS_FILE", str(pi_models))
    monkeypatch.setattr(server, "list_agents", lambda: [{
        "name": "pibt", "harness": "pi", "provider": "baseten",
        "model": "deepseek-ai/DeepSeek-V4-Flash-0731",
    }])
    original_providers = dict(providers_mod.PROVIDERS)
    providers_mod.PROVIDERS["baseten"] = providers_mod._validate_provider("baseten", {
        "label": "Baseten",
        "color": "#19E76E",
        "base_url": "https://inference.baseten.co/v1",
        "supported_apis": ["/v1/chat/completions"],
        "auth": {"type": "api_key", "api_key": "test-key"},
        "models": ["deepseek-ai/DeepSeek-V4-Flash-0731"],
    })
    try:
        server._sync_pi_agents_models_store()
        models = json.loads(pi_models.read_text())
        assert models["providers"]["baseten"]["baseUrl"] == "https://inference.baseten.co/v1"
        server._sync_pi_agents_models_store()
        models_again = json.loads(pi_models.read_text())
        assert models_again["providers"]["baseten"]["models"] == models["providers"]["baseten"]["models"]
    finally:
        providers_mod.PROVIDERS.clear()
        providers_mod.PROVIDERS.update(original_providers)


def test_startup_pi_models_sync_skips_non_pi_agents(tmp_path, monkeypatch):
    pi_models = tmp_path / "models.json"
    monkeypatch.setattr("agent.resolve.PI_MODELS_FILE", str(pi_models))
    monkeypatch.setattr(server, "list_agents", lambda: [{
        "name": "cc", "harness": "claudecode", "provider": "deepseek",
    }])

    server._sync_pi_agents_models_store()

    assert not pi_models.exists()


def test_api_routes_are_registered_before_static_ui():
    client = PairedBrowserClient(server.app)

    bookmarks = client.get("/bookmarks")
    roots = client.get("/config/localfile-roots")

    assert bookmarks.status_code == 200
    assert "items" in bookmarks.json()
    assert roots.status_code == 200
    assert "roots" in roots.json()


def test_localfile_serves_paths_outside_configured_roots(tmp_path):
    existing_root = tmp_path / "existing"
    existing_root.mkdir()
    project = tmp_path / "workspace" / "project"
    project.mkdir(parents=True)
    requested = project / "notes.md"
    requested.write_text("visible now")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [existing_root.resolve()]
        visible = client.get("/localfile", params={"path": str(requested)})
        assert visible.status_code == 200
        assert visible.headers["content-type"].startswith("text/markdown")
        assert visible.text == "visible now"
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


@pytest.mark.parametrize("suffix", [".html", ".htm"])
def test_localfile_html_is_sandboxed_on_direct_navigation(tmp_path, suffix):
    requested = tmp_path / f"preview{suffix}"
    html = "<!doctype html><title>Preview</title>"
    requested.write_text(html)

    response = PairedBrowserClient(server.app).get(
        "/localfile", params={"path": str(requested)}, headers={"Sec-Fetch-Dest": "document"}
    )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["content-security-policy"] == "sandbox allow-scripts"
    assert response.text == html


def test_localfile_adds_document_link_handler_only_to_viewer_iframe(tmp_path):
    requested = tmp_path / "preview.html"
    html = "<!doctype html><title>Preview</title>"
    requested.write_text(html)
    client = PairedBrowserClient(server.app)
    params = {"path": str(requested), "document_preview": "true"}

    preview = client.get("/localfile", params=params, headers={"Sec-Fetch-Dest": "iframe"})
    assert preview.status_code == 200
    assert preview.headers["content-security-policy"] == "sandbox allow-scripts allow-popups"
    bridge = (server.UI_DIR / "document-preview.js").read_text(encoding="utf-8")
    assert preview.text == html + f"<script>{bridge}</script>"

    source = client.get("/localfile", params=params)
    assert source.headers["content-security-policy"] == "sandbox allow-scripts"
    assert source.text == html


@pytest.mark.parametrize("suffix, mime, document", [
    (".svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'),
    (".xhtml", "application/xhtml+xml", '<html xmlns="http://www.w3.org/1999/xhtml"/>'),
])
def test_localfile_sandboxes_active_documents_using_the_resolved_mime(tmp_path, suffix, mime, document):
    target = tmp_path / f"preview{suffix}"
    target.write_text(document)
    alias = tmp_path / "preview.html"
    alias.symlink_to(target)
    client = PairedBrowserClient(server.app)

    for requested in (target, alias):
        response = client.get(
            "/localfile", params={"path": str(requested)}, headers={"Sec-Fetch-Dest": "document"}
        )
        assert response.status_code == 200
        assert response.headers["content-type"] == mime
        assert response.headers["content-security-policy"] == "sandbox allow-scripts"
        assert response.text == document


def test_localfile_serves_unknown_extension_text_inline(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    text_file = root / "example.customthing"
    text_file.write_text("plain text without a known extension\n")
    binary_file = root / "binary.customthing"
    binary_file.write_bytes(b"\x00\x01\x02\x03")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        text_res = client.get("/localfile", params={"path": str(text_file)})
        assert text_res.status_code == 200
        assert text_res.headers["content-type"].startswith("text/plain")
        assert "plain text" in text_res.text

        binary_res = client.get("/localfile", params={"path": str(binary_file)})
        assert binary_res.status_code == 200
        assert binary_res.headers["content-type"].startswith("application/octet-stream")
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_upload_suffixes_duplicate_names(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    (root / "report.txt").write_text("existing")
    (root / "report 1.txt").write_text("existing 1")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        res = client.post(
            "/localfile/upload",
            params={"parent": str(root), "name": "report.txt"},
            content=b"uploaded",
        )
        assert res.status_code == 200
        assert res.json()["path"] == str((root / "report 2.txt").resolve())
        assert (root / "report 2.txt").read_bytes() == b"uploaded"
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_pasted_image_upload_uses_private_generated_paths(tmp_path, monkeypatch):
    upload_dir = tmp_path / "squid-clipboard"
    monkeypatch.setattr(server, "PASTED_IMAGE_DIR", str(upload_dir))
    client = PairedBrowserClient(server.app)
    url = "/localfile/upload-pasted-image?name=original.png"
    headers = {"Content-Type": "image/png"}
    image = b"\x89PNG\r\n\x1a\n" + b"image data"
    paths = []
    for _ in range(2):
        response = client.post(url, headers=headers, content=image)
        assert response.status_code == 200
        path = Path(response.json()["path"])
        assert path.parent == upload_dir.resolve()
        assert path.name.startswith("paste-") and path.suffix == ".png"
        assert path.read_bytes() == image
        assert path.stat().st_mode & 0o077 == 0
        paths.append(path)
    assert paths[0] != paths[1]
    assert client.post(url, headers=headers, content=b"wrong").status_code == 415
    assert client.post(url, headers={**headers, "Sec-Fetch-Site": "cross-site"}, content=image).status_code == 403
    monkeypatch.setattr(server, "_PASTED_IMAGE_MAX_BYTES", len(image) - 1)
    assert client.post(url, headers=headers, content=image).status_code == 413
    assert set(paths[0].parent.iterdir()) == set(paths)


@pytest.mark.skipif(shutil.which("rsync") is None, reason="context sync requires rsync")
def test_pasted_image_survives_context_sync(tmp_path, monkeypatch):
    context_dir = tmp_path / "source"
    context_dir.mkdir()
    (context_dir / "AGENTS.md").touch()
    squid_home = tmp_path / "squid"
    squid_home.mkdir()
    stale = squid_home / "stale"
    stale.touch()
    monkeypatch.setattr(context_sync, "CONTEXT_DIR", str(context_dir))
    monkeypatch.setattr(context_sync, "SQUID_HOME", str(squid_home))
    monkeypatch.setattr(context_sync, "_last_sync_mtime", 0)
    upload_dir = tmp_path / "squid-clipboard"
    monkeypatch.setattr(server, "PASTED_IMAGE_DIR", str(upload_dir))

    image = b"\x89PNG\r\n\x1a\n" + b"image data"
    response = PairedBrowserClient(server.app).post(
        "/localfile/upload-pasted-image", headers={"Content-Type": "image/png"}, content=image,
    )
    assert response.status_code == 200
    asyncio.run(context_sync.maybe_sync())

    assert not stale.exists()
    path = Path(response.json()["path"])
    assert path.read_bytes() == image


def test_localfile_favorites_persist_across_legacy_import(tmp_path, monkeypatch):
    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    path = tmp_path / "notes.txt"
    path.write_text("notes")
    defaults = [
        {"path": str(root), "is_dir": True, "default": True}
        for root in server._DEFAULT_FILE_ROOTS
    ]
    assert list(server._DEFAULT_FILE_ROOTS) == server._localfile_roots_from({})
    roots = server._localfile_roots_from({
        "server": {"localfile_roots": [str(tmp_path), str(tmp_path)]},
    })
    monkeypatch.setattr(server, "_LOCALFILE_ROOTS", roots)
    stats_db.seed_favorite_files([str(root) for root in roots if root not in server._DEFAULT_FILE_ROOTS])

    client = PairedBrowserClient(server.app)
    url = "/localfile/favorites"
    for favorite in (True, False):
        assert client.put(url, json={"path": defaults[0]["path"], "favorite": favorite}).status_code == 400
    alias = tmp_path / "home-alias"
    alias.symlink_to(defaults[0]["path"], target_is_directory=True)
    assert client.put(url, json={"path": str(alias), "favorite": True}).status_code == 400
    stats_db.set_favorite_file(str(alias), True, True)
    assert client.put(url, json={"path": str(alias), "favorite": False}).status_code == 200
    assert client.get(url).json()["favorites"] == [*defaults, {"path": str(tmp_path), "is_dir": True}]
    assert client.put(url, json={"path": str(tmp_path), "favorite": False}).status_code == 200
    assert client.get(url).json()["favorites"] == defaults
    assert stats_db.get_favorite_files() == []
    # Restart with the same YAML plus a new path. Neither should be imported again.
    stats_db.init_db()
    stats_db.seed_favorite_files([str(tmp_path), str(tmp_path / "later")])
    assert client.get(url).json()["favorites"] == defaults
    assert str(tmp_path) in client.get("/config/localfile-roots").json()["roots"]

    assert client.put(url, json={"path": str(path), "favorite": True}).status_code == 200
    assert client.put(url, json={"path": str(path), "favorite": True}).status_code == 200
    assert client.get(url).json()["favorites"] == [*defaults, {"path": str(path), "is_dir": False}]
    assert client.put(url, json={"path": str(tmp_path), "favorite": True}).status_code == 200
    assert client.get(url).json()["favorites"][-1] == {"path": str(tmp_path), "is_dir": True}


def test_localfile_check_paths_reports_missing_files(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    existing = root / "notes.txt"
    missing = root / "missing.txt"
    existing.write_text("notes")
    malformed = str(root / "bad") + "\x00"
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        res = client.post("/localfile/check-paths", json={"paths": [str(existing), str(missing), str(root), malformed]})
        assert res.status_code == 200
        assert res.json()["paths"] == [
            {"path": str(existing), "resolved_path": str(existing.resolve()), "exists": True, "is_file": True, "is_dir": False},
            {"path": str(missing), "resolved_path": str(missing.resolve()), "exists": False, "is_file": False, "is_dir": False},
            {"path": str(root), "resolved_path": str(root.resolve()), "exists": True, "is_file": False, "is_dir": True},
            {"path": malformed, "resolved_path": malformed, "exists": False, "is_file": False, "is_dir": False},
        ]
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_rename_can_move_across_directories(tmp_path):
    root = tmp_path / "workspace"
    src = root / "src"
    src.mkdir(parents=True)
    note = root / "notes.txt"
    note.write_text("move me")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        moved = src / "notes.txt"
        res = client.post("/localfile/rename", json={
            "path": str(note),
            "to_path": str(moved),
        })
        assert res.status_code == 200
        assert res.json()["path"] == str(moved.resolve())
        assert not note.exists()
        assert moved.read_text() == "move me"

        outside = tmp_path / "outside.txt"
        res2 = client.post("/localfile/rename", json={
            "path": str(moved),
            "to_path": str(outside),
        })
        assert res2.status_code == 200
        assert outside.read_text() == "move me"
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_markdown_preview_strips_frontmatter_and_preserves_escapes(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    md_file = root / "notes.md"
    md_file.write_text(
        "---\n"
        "title: `literal`\n"
        "---\n\n"
        "# Heading\n\n"
        "```js\n"
        "const value = 'code block';\n"
        "```\n\n"
        "Backtick: `code`, pipe: \\|, closing tag: </script>\n\n"
        "| Col |\n"
        "| --- |\n"
        "| A \\| B |\n"
    )
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        res = client.get("/localfile", params={"path": str(md_file), "render": "1"})
        assert res.status_code == 200
        assert res.headers["content-security-policy"] == "sandbox allow-scripts"
        assert "marked.parse(" in res.text
        assert "&#96;" not in res.text
        assert "title: `literal`" not in res.text
        assert "marked.setOptions({gfm:true,breaks:true})" in res.text
        assert '"\\n# Heading\\n\\n```js\\nconst value' in res.text
        assert "pipe: \\\\|" in res.text
        assert "| A \\\\| B |" in res.text
        assert "closing tag: </script>" not in res.text
        assert "closing tag: <\\/script>" in res.text
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_same_origin_fetch_metadata_allows_proxy_origin_mismatch(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    md_file = root / "notes.md"
    md_file.write_text("# Heading\n")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        allowed = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "same-origin",
                "origin": "https://squid.example.test",
            },
        )
        assert allowed.status_code == 200
        assert "marked.parse(" in allowed.text

        blocked = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "cross-site",
                "origin": "https://evil.example.test",
            },
        )
        assert blocked.status_code == 403
        assert blocked.json()["error"] == "cross-origin file reads are not allowed"

    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_allows_forwarded_origin_match(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    md_file = root / "notes.md"
    md_file.write_text("# Heading\n")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        res = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "origin": "https://squid.example.test",
                "x-forwarded-proto": "https",
                "x-forwarded-host": "squid.example.test",
            },
        )
        assert res.status_code == 200
        assert "marked.parse(" in res.text
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_markdown_preview_allows_same_site_document_navigation(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    md_file = root / "notes.md"
    md_file.write_text("# Heading\n")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        allowed = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "same-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
                "origin": "https://squid.example.test",
            },
        )
        assert allowed.status_code == 200
        assert "marked.parse(" in allowed.text

        minimal_metadata = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "same-site",
                "origin": "https://squid.example.test",
            },
        )
        assert minimal_metadata.status_code == 200
        assert "marked.parse(" in minimal_metadata.text

        cross_site_navigation = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
                "origin": "https://evil.example.test",
            },
        )
        assert cross_site_navigation.status_code == 200
        assert "marked.parse(" in cross_site_navigation.text

    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def test_localfile_markdown_preview_allows_document_accept_without_fetch_metadata(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    md_file = root / "notes.md"
    html_file = root / "community.html"
    txt_file = root / "notes.txt"
    md_file.write_text("# Heading\n")
    html_file.write_text("<!doctype html><title>Community</title><h1>Community</h1>\n")
    txt_file.write_text("plain text\n")
    original_roots = list(server._LOCALFILE_ROOTS)
    client = PairedBrowserClient(server.app)

    try:
        server._LOCALFILE_ROOTS[:] = [root.resolve()]
        allowed = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "origin": "https://squid.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert allowed.status_code == 200
        assert "marked.parse(" in allowed.text

        html_preview = client.get(
            "/localfile",
            params={"path": str(html_file)},
            headers={
                "origin": "https://squid.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert html_preview.status_code == 200
        assert "Community" in html_preview.text
        assert html_preview.headers["content-type"].startswith("text/html")

        html_cross_site_navigation = client.get(
            "/localfile",
            params={"path": str(html_file)},
            headers={
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
                "origin": "https://evil.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert html_cross_site_navigation.status_code == 200
        assert "Community" in html_cross_site_navigation.text

        raw_md = client.get(
            "/localfile",
            params={"path": str(md_file)},
            headers={
                "origin": "https://squid.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert raw_md.status_code == 403

        rendered_txt = client.get(
            "/localfile",
            params={"path": str(txt_file), "render": "1"},
            headers={
                "origin": "https://squid.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert rendered_txt.status_code == 403

        blocked = client.get(
            "/localfile",
            params={"path": str(md_file), "render": "1"},
            headers={
                "sec-fetch-site": "cross-site",
                "origin": "https://evil.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert blocked.status_code == 403
        assert blocked.json()["error"] == "cross-origin file reads are not allowed"

        blocked_html = client.get(
            "/localfile",
            params={"path": str(html_file)},
            headers={
                "sec-fetch-site": "cross-site",
                "origin": "https://evil.example.test",
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        assert blocked_html.status_code == 403
        assert blocked_html.json()["error"] == "cross-origin file reads are not allowed"
    finally:
        server._LOCALFILE_ROOTS[:] = original_roots


def _make_opencode_db(path, session_id, other_session_id="ses_other"):
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
        CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        """
    )
    conn.execute(
        "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)",
        ("sm1", session_id, "agent-switched", 1, 100, '{"agent":"build"}'),
    )
    conn.execute(
        "INSERT INTO message VALUES (?, ?, ?, ?)",
        ("msg1", session_id, 200, '{"role":"user"}'),
    )
    conn.execute(
        "INSERT INTO part VALUES (?, ?, ?, ?, ?)",
        ("prt1", "msg1", session_id, 300, '{"type":"text","text":"hello"}'),
    )
    # A row for a different session must never leak into this session's transcript.
    conn.execute(
        "INSERT INTO message VALUES (?, ?, ?, ?)",
        ("msg-other", other_session_id, 50, '{"role":"user"}'),
    )
    conn.commit()
    conn.close()


def test_opencode_session_transcript_reconstructs_rows_in_time_order(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    home = tmp_path / "harness_home"
    db_dir = home / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    _make_opencode_db(db_dir / "opencode.db", "ses_target")

    entries = server._opencode_session_transcript_rows(home, "ses_target")
    assert entries is not None
    assert [e["kind"] for e in entries] == ["session_message", "message", "part"]
    assert [e["time_created"] for e in entries] == sorted(e["time_created"] for e in entries)
    assert all(e["data"] for e in entries)
    # The other session's row must not appear.
    assert all(e["id"] != "msg-other" for e in entries)


def test_opencode_session_transcript_returns_none_for_missing_db(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    assert server._opencode_session_transcript_rows(tmp_path / "no_such_home", "ses_x") is None


def test_opencode_session_transcript_returns_none_for_unknown_session(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    home = tmp_path / "harness_home"
    db_dir = home / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    _make_opencode_db(db_dir / "opencode.db", "ses_target")

    assert server._opencode_session_transcript_rows(home, "ses_does_not_exist") is None


def test_find_session_log_has_no_opencode_branch(tmp_path, monkeypatch):
    # opencode has no per-session file -- _find_session_log stays file-only;
    # /session-log routes opencode through _opencode_session_transcript_rows
    # instead (see the endpoint test below), never through this function.
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    db_dir = tmp_path / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    _make_opencode_db(db_dir / "opencode.db", "ses_target")

    assert server._find_session_log("opencode", "ses_target", "/some/cwd", "") is None


def test_session_log_endpoint_returns_entries_not_path_for_opencode(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    db_dir = tmp_path / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    _make_opencode_db(db_dir / "opencode.db", "ses_target")
    stats_db.upsert_agent("oc-viewer-test", "opencode", "opencode", "opencode/some-model", None)

    res = PairedBrowserClient(server.app).get(
        "/session-log",
        params={"agent": "oc-viewer-test", "session_id": "ses_target", "cwd": "/some/cwd"},
    )
    body = res.json()
    assert body["path"] is None
    assert body["source"] == "opencode-sqlite"
    assert body["entries"] is not None
    assert {e["kind"] for e in body["entries"]} == {"session_message", "message", "part"}
    # No file should have been written anywhere for this -- entries are
    # served straight from the DB read, never persisted to disk.
    assert not (tmp_path / ".squid" / "artifacts").exists()


def test_session_log_endpoint_includes_squid_turn_boundaries(tmp_path, monkeypatch):
    # The raw transcript (opencode's SQLite rows here, but equally a jsonl
    # file for other harnesses) has no notion of squid's own turn grouping --
    # /session-log must also return squid's per-turn timestamps for this
    # session_id so the viewer can mark where one turn ends and the next begins.
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    db_dir = tmp_path / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    _make_opencode_db(db_dir / "opencode.db", "ses_target")
    stats_db.upsert_agent("oc-turns-test", "opencode", "opencode", "opencode/some-model", None)

    u1 = stats_db.insert_user_message("squid", "oc-turns-test", "first")
    m1 = stats_db.insert_assistant_message("squid", "oc-turns-test", u1)
    stats_db.update_assistant_message(m1, "reply one", "ses_target", "done")
    u2 = stats_db.insert_user_message("squid", "oc-turns-test", "second")
    m2 = stats_db.insert_assistant_message("squid", "oc-turns-test", u2)
    stats_db.update_assistant_message(m2, "reply two", "ses_target", "done")

    res = PairedBrowserClient(server.app).get(
        "/session-log",
        params={"agent": "oc-turns-test", "session_id": "ses_target", "cwd": "/some/cwd"},
    )
    body = res.json()
    assert [t["msg_id"] for t in body["turns"]] == [m1, m2]
    assert [t["turn_index"] for t in body["turns"]] == [1, 2]


@pytest.fixture
def shore_enabled_for_test(monkeypatch):
    monkeypatch.setitem(server._cfg, "shore", {"enabled": True})


def _loopback_client():
    return PairedBrowserClient(server.app, client=("127.0.0.1", 12345))


def test_shore_endpoints_require_loopback(monkeypatch, shore_enabled_for_test):
    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(channel=None))
    client = PairedBrowserClient(server.app)  # default TestClient host is not loopback
    assert client.get("/shore/devices").status_code == 403
    assert client.post("/shore/pairing/begin").status_code == 403
    assert client.get("/shore/pairing/status", params={"ceremony_id": "x"}).status_code == 403
    assert client.get("/shore/pairing/requests").status_code == 403
    assert client.post("/shore/pairing/requests/approve", json={"request_id": "x", "verification_code": "y"}).status_code == 403
    assert client.post("/shore/pairing/requests/reject", json={"request_id": "x"}).status_code == 403
    assert client.post("/shore/devices/revoke", json={"device_id": "x"}).status_code == 403


def test_shore_endpoints_report_not_configured_when_shore_is_unset(monkeypatch, shore_enabled_for_test):
    monkeypatch.setattr(server, "_shore_connection", None)
    client = _loopback_client()
    assert client.get("/shore/devices").status_code == 400
    assert client.post("/shore/pairing/begin").status_code == 400
    assert client.get("/shore/pairing/status", params={"ceremony_id": "x"}).status_code == 400
    assert client.get("/shore/pairing/requests").status_code == 400
    assert client.post("/shore/pairing/requests/approve", json={"request_id": "x", "verification_code": "y"}).status_code == 400
    assert client.post("/shore/pairing/requests/reject", json={"request_id": "x"}).status_code == 400
    assert client.post("/shore/devices/revoke", json={"device_id": "x"}).status_code == 400


def test_shore_pairing_begin_and_status_round_trip(monkeypatch, shore_enabled_for_test):
    channel = SimpleNamespace(
        begin_pairing=lambda ceremony_id: {"code": "ABCDEF", "offer": {"ceremony_id": ceremony_id}, "expires_at": 123.0},
        pairing_status=lambda ceremony_id: {"status": "pending"},
    )
    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(channel=channel))
    monkeypatch.setattr(
        "agent.shore._load_runtime_config",
        lambda *_args, **_kwargs: SimpleNamespace(relay="https://agentsquid.ai", username="alice"),
    )
    monkeypatch.setenv("AGENTSQUID_SHORE_CLIENT_VERSION", "2.4.0rc1")
    client = _loopback_client()

    begin = client.post("/shore/pairing/begin")
    assert begin.status_code == 200
    body = begin.json()
    assert body["code"] == "ABCDEF"
    assert body["pair_url"].startswith("https://agentsquid.ai/@alice/pair?v=2.4.0rc1#")
    # The ceremony secret and offer must never appear in the URL's query or
    # path — only after the fragment marker, which a server never sees.
    assert "ABCDEF" not in body["pair_url"].split("#", 1)[0]

    status = client.get("/shore/pairing/status", params={"ceremony_id": body["ceremony_id"]})
    assert status.status_code == 200
    assert status.json() == {"status": "pending"}


def test_shore_pairing_begin_rejects_invalid_client_version_before_starting_ceremony(monkeypatch, shore_enabled_for_test):
    started = []
    channel = SimpleNamespace(begin_pairing=lambda ceremony_id: started.append(ceremony_id))
    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(channel=channel))
    monkeypatch.setattr(
        "agent.shore._load_runtime_config",
        lambda *_args, **_kwargs: SimpleNamespace(relay="https://agentsquid.ai", username="alice"),
    )
    monkeypatch.setenv("AGENTSQUID_SHORE_CLIENT_VERSION", "latest")

    response = _loopback_client().post("/shore/pairing/begin")

    assert response.status_code == 409
    assert response.json() == {"error": "shore_invalid_client_release_version"}
    assert started == []


def test_shore_pairing_begin_surfaces_protocol_errors(monkeypatch, shore_enabled_for_test):
    from agent.shore_crypto import ShoreProtocolError

    def raise_rate_limited(_ceremony_id):
        raise ShoreProtocolError("pairing_rate_limited")

    channel = SimpleNamespace(begin_pairing=raise_rate_limited)
    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(channel=channel))
    monkeypatch.setattr(
        "agent.shore._load_runtime_config",
        lambda *_args, **_kwargs: SimpleNamespace(relay="https://agentsquid.ai", username="alice"),
    )
    res = _loopback_client().post("/shore/pairing/begin")
    assert res.status_code == 409
    assert res.json() == {"error": "pairing_rate_limited"}


def test_shore_pairing_request_requires_local_approval(monkeypatch, shore_enabled_for_test):
    approved, rejected = [], []
    async def approve(request_id, verification_code):
        approved.append((request_id, verification_code))
    def reject(request_id):
        rejected.append(request_id)
        return True
    connection = SimpleNamespace(
        list_pairing_requests=lambda: [{"request_id": "request-1", "device_id": "device-1", "received_at": 1}],
        approve_pairing_request=approve, reject_pairing_request=reject,
    )
    monkeypatch.setattr(server, "_shore_connection", connection)
    client = _loopback_client()
    assert client.get("/shore/pairing/requests").json()["requests"][0]["request_id"] == "request-1"
    # Approval must carry the code the person picked.
    assert client.post("/shore/pairing/requests/approve", json={"request_id": "request-1"}).status_code == 422
    assert client.post("/shore/pairing/requests/approve",
                       json={"request_id": "request-1", "verification_code": "A1B2C3D4E5F60718"}).json() == {"ok": True}
    assert approved == [("request-1", "A1B2C3D4E5F60718")]
    assert client.post("/shore/pairing/requests/reject", json={"request_id": "request-2"}).json() == {"ok": True}
    assert rejected == ["request-2"]


def test_shore_pairing_reject_is_loopback_only(monkeypatch, shore_enabled_for_test):
    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(reject_pairing_request=lambda request_id: True))
    # Even over a loopback socket, a proxied (e.g. tailscale serve) request is remote.
    res = _loopback_client().post("/shore/pairing/requests/reject", json={"request_id": "request-1"},
                                      headers={"x-forwarded-for": "100.64.0.2"})
    assert res.status_code == 403


def test_shore_devices_list_and_revoke(monkeypatch, shore_enabled_for_test):
    device = SimpleNamespace(device_id="018f1f25-8614-7e41-8c5c-fc0b6eefad62", key_epoch=1, capabilities=("dashboard.read.v1",), approved_at=1_700_000_000_000)
    channel = SimpleNamespace(list_devices=lambda: [device], revoke_device=lambda device_id: device_id == device.device_id)
    async def revoke_device(device_id):
        return channel.revoke_device(device_id)

    monkeypatch.setattr(server, "_shore_connection", SimpleNamespace(channel=channel, revoke_device=revoke_device))
    client = _loopback_client()

    listed = client.get("/shore/devices")
    assert listed.status_code == 200
    assert listed.json() == {"devices": [{"device_id": device.device_id, "key_epoch": 1, "capabilities": ["dashboard.read.v1"],
                                          "approved_at": 1_700_000_000_000}]}

    assert client.post("/shore/devices/revoke", json={"device_id": device.device_id}).json() == {"ok": True}
    assert client.post("/shore/devices/revoke", json={"device_id": "unknown"}).json() == {"ok": False}


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, "startup", "serving"])
async def test_lifespan_releases_idle_database_connection(tmp_path, monkeypatch, failure):
    from contextlib import asynccontextmanager

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    opened = []
    original_connect = stats_db._connect

    def track_connect():
        conn = original_connect()
        opened.append(conn)
        return conn

    @asynccontextmanager
    async def fake_server_lifespan(app):
        assert len(opened) == 1
        assert not opened[0].in_transaction
        if failure == "startup":
            raise RuntimeError("startup")
        yield

    monkeypatch.setattr(stats_db, "_connect", track_connect)
    monkeypatch.setattr(server, "_server_lifespan", fake_server_lifespan)
    monkeypatch.setattr(server, "_check_deps", lambda: None)

    async def run():
        async with server._lifespan(server.app):
            assert opened[0].execute("SELECT 1").fetchone()[0] == 1
            if failure == "serving":
                raise RuntimeError("serving")

    if failure:
        with pytest.raises(RuntimeError, match=failure):
            await run()
    else:
        await run()
    assert len(opened) == 1
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        opened[0].execute("SELECT 1")


@pytest.mark.parametrize("platform,host,headers,expected", [
    ("darwin", "127.0.0.1", {}, True),
    ("darwin", "100.64.0.2", {}, False),
    ("linux", "127.0.0.1", {}, False),
    ("darwin", "127.0.0.1", {"x-forwarded-for": "100.64.0.2"}, False),
])
def test_credential_capabilities_use_server_connection(monkeypatch, platform, host, headers, expected):
    monkeypatch.setattr(server.sys, "platform", platform)
    request = SimpleNamespace(client=SimpleNamespace(host=host), headers=headers)
    response = asyncio.run(server.credential_capabilities(request))
    assert json.loads(response.body) == {
        "host_browser_detection": expected,
        "keychain_unlock": platform == "darwin",
    }


def test_squid_gauge_returns_seven_days_from_recorded_usage(monkeypatch):
    provider = Provider(id="work", gauge=Gauge("squid"))
    monkeypatch.setattr(server, "get_provider", lambda _: provider)
    fixed = server.datetime.fromisoformat("2026-12-10T02:00:00+00:00")
    monkeypatch.setattr(server, "datetime", SimpleNamespace(now=lambda _: fixed))

    def aggregate(**kwargs):
        assert kwargs["provider"] == "work"
        assert kwargs["tz_offset_minutes"] == 480
        return [
            {"period": "2026-12-02", "chart_tokens_in_sum": 99},
            {"period": "2026-12-09", "chart_tokens_in_sum": 20, "output_tokens": 3},
        ]

    monkeypatch.setattr(server, "get_aggregated_stats", aggregate)
    response = asyncio.run(server.quota_provider("work", tz_offset_minutes=480))
    days = json.loads(response.body)["daily"]
    assert len(days) == 7
    assert days[0] == {"date": "2026-12-03", "input_tokens": 0, "output_tokens": 0}
    assert days[-1] == {"date": "2026-12-09", "input_tokens": 20, "output_tokens": 3}


@pytest.mark.parametrize("remaining, expected", [(0.25, 75), (1, 0), (0, 100)])
def test_antigravity_quota_native_command(monkeypatch, remaining, expected):
    payload = {"status": "SUCCESS", "command": {"data": {"groups": [
        {"name": "Gemini", "buckets": [{"remaining_fraction": remaining,
         "window": "weekly", "reset_time": "2026-11-15T00:00:00Z"}]},
        {"name": "Claude", "buckets": [{"remaining_fraction": 1, "window": "weekly"}]},
    ]}}}
    proc = SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(json.dumps(payload).encode(), None)))
    spawn = AsyncMock(return_value=proc)
    monkeypatch.setattr(server, "AGY_PATH", "/test/agy")
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", spawn)
    provider = Provider(id="antigravity", label="agy", gauge=Gauge("antigravity"))
    monkeypatch.setattr(server, "get_provider", lambda _: provider)
    passive = asyncio.run(server.quota_provider("antigravity"))
    assert json.loads(passive.body) == {"status": "none"}
    spawn.assert_not_awaited()
    response = asyncio.run(server.refresh_native_provider_quota("antigravity"))
    data = json.loads(response.body)
    newer = asyncio.run(server.refresh_native_provider_quota("antigravity"))
    assert int(newer.headers["X-Squid-Quota-Sample"]) > int(response.headers["X-Squid-Quota-Sample"])
    assert data["used_percent"] == expected
    assert len(data["buckets"]) == 2
    assert "Gemini weekly" in data["title"]
    assert spawn.call_args.args[:6] == ("/test/agy", "--print", "/usage", "--output-format", "json", "--print-timeout")


@pytest.mark.parametrize("status_code", [200, 502])
def test_antigravity_quota_shares_turn_check_across_clients(monkeypatch, status_code):
    provider = Provider(id="antigravity", gauge=Gauge("antigravity"))
    wrong_provider = Provider(id="wrong-agy", gauge=Gauge("antigravity"))
    monkeypatch.setattr(server, "get_provider", {provider.id: provider, wrong_provider.id: wrong_provider}.get)
    monkeypatch.setattr(server, "get_message", lambda _: {
        "role": "assistant", "status": "done", "source": "human",
        "stats": {"backend": "antigravity:antigravity"},
    })
    monkeypatch.setattr(server, "_native_quota_turn_checks", server.OrderedDict())

    async def run():
        started = asyncio.Event()
        release = asyncio.Event()

        async def sample():
            started.set()
            await release.wait()
            return JSONResponse({"sample": True}, status_code=status_code)

        check = AsyncMock(side_effect=sample)
        monkeypatch.setattr(server, "quota_antigravity", check)
        turn = server.NativeQuotaRefreshRequest(turn_id=123)
        first = asyncio.create_task(server.refresh_native_provider_quota(provider.id, turn))
        await started.wait()
        second = asyncio.create_task(server.refresh_native_provider_quota(provider.id, turn))
        await asyncio.sleep(0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        release.set()
        assert (await second).status_code == status_code
        assert (await server.refresh_native_provider_quota(provider.id, turn)).status_code == status_code
        assert (await server.refresh_native_provider_quota(wrong_provider.id, turn)).status_code == 409
        check.assert_awaited_once()
        await server.refresh_native_provider_quota(provider.id)
        assert check.await_count == 2

    asyncio.run(run())


@pytest.mark.asyncio
async def test_antigravity_quota_discards_turn_sample_after_profile_change(monkeypatch):
    provider = server._validate_provider("google_pers", {
        "auth": {"type": "subscription", "dedicated_login": True},
        "supported_apis": ["/native/antigravity"],
        "gauge": "antigravity",
    })
    monkeypatch.setattr(server, "get_provider", {provider.id: provider}.get)
    monkeypatch.setattr(server, "get_message", lambda _: {
        "role": "assistant", "status": "done", "source": "human",
        "stats": {"backend": "antigravity:google_pers"},
    })
    monkeypatch.setattr(server, "_native_quota_turn_checks", server.OrderedDict())
    generation = 0
    monkeypatch.setattr(server.codex_subscription, "provider_generation", lambda _: generation)

    async def sample(*args, **kwargs):
        nonlocal generation
        # A completed reading can have released the profile lock by the time
        # the waiting request resumes.
        generation += 1
        return JSONResponse({"used_percent": 42})

    monkeypatch.setattr(server, "quota_antigravity", sample)
    response = await server.refresh_native_provider_quota(
        provider.id, server.NativeQuotaRefreshRequest(turn_id=123),
    )
    assert response.status_code == 409
    assert "used_percent" not in json.loads(response.body)
    assert not server._native_quota_turn_checks


def test_antigravity_quota_missing_cli(monkeypatch):
    monkeypatch.setattr(server, "AGY_PATH", None)
    assert asyncio.run(server.quota_antigravity()).status_code == 503


@pytest.mark.parametrize("payload", [
    {"status": "ERROR"}, {"status": "SUCCESS"}, {}, [], None,
    {"status": "SUCCESS", "command": None},
    {"status": "SUCCESS", "command": {"data": {"groups": [None]}}},
    {"status": "SUCCESS", "command": {"data": {"groups": [{"buckets": [None]}]}}},
])
def test_antigravity_quota_invalid_response(monkeypatch, payload):
    proc = SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(json.dumps(payload).encode(), None)))
    monkeypatch.setattr(server, "AGY_PATH", "/test/agy")
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", AsyncMock(return_value=proc))
    assert asyncio.run(server.quota_antigravity()).status_code == 502


def test_antigravity_quota_timeout_reaps_process(monkeypatch):
    proc = SimpleNamespace(returncode=None, communicate=AsyncMock(side_effect=asyncio.TimeoutError),
                           kill=lambda: None, wait=AsyncMock())
    monkeypatch.setattr(server, "AGY_PATH", "/test/agy")
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", AsyncMock(return_value=proc))
    assert asyncio.run(server.quota_antigravity()).status_code == 502
    proc.wait.assert_awaited_once()


@pytest.mark.parametrize("replace_login", [False, True])
def test_dedicated_codex_gauge_uses_its_own_login(tmp_path, monkeypatch, replace_login):
    subscription = server.codex_subscription
    monkeypatch.setattr(subscription, "ROOT", tmp_path / "provider-homes")
    provider = Provider(id="cope", dedicated_login=True, gauge=Gauge(type="codex"),
                        supported_apis=frozenset({"/v1/responses"}))

    async def fetch(token, account):
        assert (token, account) == ("cope-token", "cope-account")
        if replace_login:
            with subscription.lock(home, login=True):
                subscription.advance_generation(home)
        return JSONResponse({"rate_limit": {"primary_window": {"used_percent": 12}}})

    fetch_quota = AsyncMock(side_effect=fetch)
    monkeypatch.setattr(server, "_fetch_codex_quota", fetch_quota)
    response = asyncio.run(server._quota_snapshot_for_provider(provider, provider.id))
    assert response.status_code == 401
    fetch_quota.assert_not_called()

    home = subscription.ensure_home(provider.id)
    auth = home / "auth.json"
    auth.touch(mode=0o600)
    auth.write_text(json.dumps({"tokens": {"access_token": "cope-token", "account_id": "cope-account"}}))
    health = server._provider_health(provider)
    assert health["gauge"]["type"] == "codex"
    assert health["gauge_authed"] is True

    response = asyncio.run(server._quota_snapshot_for_provider(provider, provider.id))
    fetch_quota.assert_awaited_once()
    assert response.status_code == (401 if replace_login else 200)
    if not replace_login:
        assert json.loads(response.body)["used_percent"] == 12


@pytest.mark.parametrize("platform", ["linux", "darwin"])
@pytest.mark.parametrize("replace_login", [False, True])
def test_dedicated_claude_gauge_uses_its_own_login(tmp_path, monkeypatch, platform, replace_login):
    import hashlib
    from types import SimpleNamespace

    subscription = server.codex_subscription
    monkeypatch.setattr(subscription, "ROOT", tmp_path.resolve() / "provider-homes")
    monkeypatch.setattr(subscription, "sys", SimpleNamespace(platform=platform))
    provider = Provider(id="anthropic_pers", dedicated_login=True, gauge=Gauge(type="claude"),
                        supported_apis=frozenset({"/v1/messages"}))
    monkeypatch.setattr(subscription, "account_identity", lambda home, harness: subscription.CLAUDE_UNVERIFIED)
    credentials = {"claudeAiOauth": {"accessToken": "provider-token"}}

    async def fetch(token):
        assert token == "provider-token"
        if replace_login:
            with subscription.lock(home, login=True):
                subscription.advance_generation(home)
        return JSONResponse({"five_hour": {"utilization": 12}, "seven_day": {"utilization": 34}})

    fetch_quota = AsyncMock(side_effect=fetch)
    monkeypatch.setattr(server, "_fetch_claude_oauth_quota", fetch_quota)
    monkeypatch.setattr(server, "quota_claude", AsyncMock(side_effect=AssertionError("host quota used")))
    assert asyncio.run(server._quota_snapshot_for_provider(provider, provider.id)).status_code == 401
    fetch_quota.assert_not_called()

    home = subscription.ensure_home(provider.id, "claudecode")
    auth = home / ".credentials.json"
    auth.touch(mode=0o600)
    if platform == "darwin":
        auth.write_text(json.dumps({"claudeAiOauth": {"accessToken": "stale-file-token"}}))

        def keychain_lookup(args, **kwargs):
            suffix = hashlib.sha256(str(home).encode()).hexdigest()[:8]
            assert args[-2:] == ["-s", f"Claude Code-credentials-{suffix}"]
            return SimpleNamespace(returncode=0, stdout=json.dumps(credentials).encode())

        monkeypatch.setattr(subscription, "subprocess", SimpleNamespace(run=keychain_lookup))
    else:
        auth.write_text(json.dumps(credentials))

    health = server._provider_health(provider)
    assert health["gauge"]["type"] == "claude"
    assert health["gauge_authed"] is True
    response = asyncio.run(server._quota_snapshot_for_provider(provider, provider.id))
    fetch_quota.assert_awaited_once()
    assert response.status_code == (401 if replace_login else 200)
    if not replace_login:
        snapshot = json.loads(response.body)
        assert snapshot["used_percent"] == 12
        assert snapshot["seven_day"]["used_percent"] == 34


@pytest.mark.parametrize("status", [401, 429])
@pytest.mark.asyncio
async def test_claude_gauge_retries_on_token_change(tmp_path, monkeypatch, status):
    subscription = server.codex_subscription
    monkeypatch.setattr(subscription, "ROOT", tmp_path.resolve() / "provider-homes")
    provider = Provider(id="personal", dedicated_login=True, gauge=Gauge(type="claude"),
                        supported_apis=frozenset({"/v1/messages"}))
    subscription.ensure_home(provider.id, "claudecode")
    token = "expired"
    monkeypatch.setattr(server, "_claude_quota_credentials", lambda home: (token, token + "-revision"))
    fetch = AsyncMock(side_effect=[
        JSONResponse({"error": "unavailable"}, status_code=status),
        JSONResponse({"five_hour": {"utilization": 12}}),
    ])
    monkeypatch.setattr(server, "_fetch_claude_oauth_quota", fetch)
    for fresh in (False, True, False):
        response = await server._quota_snapshot_for_provider(provider, provider.id, fresh=fresh)
        assert response.status_code == (401 if status == 401 else 502)
    fetch.assert_awaited_once_with("expired")
    token = "renewed"
    response = await server._quota_snapshot_for_provider(provider, provider.id)
    assert json.loads(response.body)["used_percent"] == 12
    fetch.assert_awaited_with("renewed")


def test_quota_snapshots_are_shared_and_back_off_after_rate_limit(monkeypatch):
    monkeypatch.setattr(server, "_quota_snapshot_cache", {})
    monkeypatch.setattr(server, "_quota_snapshot_locks", {})
    clock = [1000.0]
    monkeypatch.setattr(server.time, "monotonic", lambda: clock[0])
    replies = []
    calls = []

    def snapshot(key, fresh=False):
        async def fetch():
            calls.append(key)
            return replies.pop(0)
        return asyncio.run(server._shared_quota_snapshot(key, fetch, fresh=fresh))

    ok = {"status": "ok", "raw": 12}
    replies.append(JSONResponse(ok))
    assert json.loads(snapshot("a").body) == ok
    assert json.loads(snapshot("a").body) == ok
    assert len(calls) == 1

    # Turn-boundary samples bypass the TTL but still coalesce briefly.
    assert json.loads(snapshot("a", fresh=True).body) == ok
    assert len(calls) == 1
    clock[0] += 6
    replies.append(JSONResponse({"status": "ok", "raw": 13}))
    assert json.loads(snapshot("a", fresh=True).body)["raw"] == 13
    assert len(calls) == 2

    clock[0] += 6
    replies.append(server._rate_limited("Usage", "10"))
    assert json.loads(snapshot("a", fresh=True).body) == {"status": "ok", "raw": 13, "stale": True}
    assert json.loads(snapshot("a").body)["stale"] is True
    clock[0] += 200
    assert json.loads(snapshot("a", fresh=True).body)["stale"] is True
    assert len(calls) == 3
    clock[0] += 101
    replies.append(JSONResponse(ok))
    assert json.loads(snapshot("a").body) == ok
    assert len(calls) == 4

    replies.append(server._rate_limited("Usage", None))
    assert snapshot("b").status_code == 502
    assert snapshot("b").status_code == 502
    assert len(calls) == 5

    # Without a credential fingerprint, sign-in must be picked up at once.
    replies.append(JSONResponse({"error": "signed out"}, status_code=401))
    assert snapshot("c").status_code == 401
    replies.append(JSONResponse(ok))
    assert snapshot("c").status_code == 200
    assert len(calls) == 7


def test_quota_snapshot_keys_follow_the_credential(monkeypatch):
    from types import SimpleNamespace

    def provider(id, gauge, dedicated=False):
        return SimpleNamespace(id=id, gauge=Gauge(type=gauge), dedicated_login=dedicated)

    key = server._quota_snapshot_key
    assert key(provider("a", "claude"), "a", False) == key(provider("b", "claude"), "b", False)
    assert key(provider("a", "deepseek"), "a", False) != key(provider("b", "deepseek"), "b", False)
    dedicated = provider("pers", "claude", True)
    before = key(dedicated, "pers", True)
    monkeypatch.setitem(server.codex_subscription._provider_generations, "pers",
                        server.codex_subscription.provider_generation("pers") + 1)
    assert key(dedicated, "pers", True) != before


@pytest.mark.asyncio
async def test_quota_snapshot_invalidation_retires_inflight_read(monkeypatch):
    monkeypatch.setattr(server, "_quota_snapshot_cache", {})
    monkeypatch.setattr(server, "_quota_snapshot_locks", {})
    started, release = asyncio.Event(), asyncio.Event()

    async def old_fetch():
        started.set()
        await release.wait()
        return JSONResponse({"raw": 42})

    async def new_fetch():
        return JSONResponse({"raw": 7})

    old_read = asyncio.create_task(server._shared_quota_snapshot("host:claude", old_fetch))
    await started.wait()
    server._clear_quota_snapshots()
    try:
        latest = await asyncio.wait_for(
            server._shared_quota_snapshot("host:claude", new_fetch), timeout=2,
        )
        assert json.loads(latest.body)["raw"] == 7
    finally:
        release.set()
        obsolete = await old_read
    assert obsolete.status_code == 503

    cached = await server._shared_quota_snapshot("host:claude", old_fetch)
    assert json.loads(cached.body)["raw"] == 7


@pytest.mark.asyncio
async def test_host_codex_quota_drops_snapshot_and_backoff_on_account_switch(monkeypatch):
    credentials = {"access_token": "first-token", "account_id": "first-account"}
    monkeypatch.setattr(creds, "get_codex_cli_auth", lambda: credentials)
    monkeypatch.setattr(creds, "get_codex_token", lambda: None)
    monkeypatch.setattr(creds, "get_codex_account_id", lambda: None)
    fetch = AsyncMock(side_effect=[
        JSONResponse({"rate_limit": {"primary_window": {"used_percent": 42}}}),
        server._rate_limited("Codex", None),
        JSONResponse({"rate_limit": {"primary_window": {"used_percent": 7}}}),
    ])
    monkeypatch.setattr(server, "_fetch_codex_quota", fetch)
    provider = Provider(id="openai", label="GPT", gauge=Gauge(type="codex"))

    first = await server._quota_snapshot_for_provider(provider, provider.id)
    assert json.loads(first.body)["raw"] == 42
    credentials.update(access_token="second-token", account_id="second-account")
    limited = await server._quota_snapshot_for_provider(provider, provider.id, fresh=True)
    assert limited.status_code == 502
    assert "raw" not in json.loads(limited.body)
    credentials.update(access_token="third-token", account_id="third-account")
    third = await server._quota_snapshot_for_provider(provider, provider.id)
    assert json.loads(third.body)["raw"] == 7
    assert [call.args for call in fetch.await_args_list] == [
        ("first-token", "first-account"), ("second-token", "second-account"),
        ("third-token", "third-account"),
    ]


def test_disabled_remote_alias_keeps_inventory_color(monkeypatch):
    monkeypatch.setattr(server.remote_squid, "aliases", lambda: {})
    monkeypatch.setattr(server, "list_agents", lambda: [])
    monkeypatch.setattr(server.peer_settings, "hosts", lambda: [
        {"prefix": "desk", "host": "desk:443", "aliases": {
            "worker": {"name": "desk_worker", "enabled": False}}}])
    monkeypatch.setattr(server.peer_settings, "outgoing", lambda host: {"worker": "#123456"})
    monkeypatch.setattr(server.peer_settings, "alias_provider_color", lambda record, agent: record[agent])
    assert server._public_agent_map() == {}
    alias = server._public_agent_map(inventory=True)["desk_worker"]
    assert alias["provider_color"] == "#123456"
    assert alias["enabled"] is False


def test_detached_update_serializes_and_runs_installed_cli(tmp_path, monkeypatch):
    import time
    logs = tmp_path / ".squid/logs"
    logs.mkdir(parents=True)
    cli = tmp_path / "bin/agentsquid"
    cli.parent.mkdir()
    cli.write_text('#!/bin/sh\necho "$1" >> "$HOME/actions"\n')
    cli.chmod(0o755)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    command = ["/bin/sh", "-c", 'while [ ! -f "$HOME/go" ]; do sleep 0.05; done; echo install >> "$HOME/actions"']
    with patch.object(server, "_upgrade_command", return_value=(command, dict(server.os.environ))):
        job = server._launch_update(False)
        try:
            with pytest.raises(BlockingIOError):
                server._launch_update(False)
        finally:
            (tmp_path / "go").touch()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and (server._update_state() or {}).get("phase") != "done":
        time.sleep(0.05)
    assert server._update_state() == {"id": job, "phase": "done"}
    assert (tmp_path / "actions").read_text().splitlines() == ["install", "stop", "start"]


def test_optional_git_identity_setup(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "global"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setattr(server, "topic_memory_squid_config", lambda topic: {"code_roots": [str(repo)]})
    client = PairedBrowserClient(server.app)
    url = "/topics/squid/git-identity"
    assert client.get(url).json() == {"pending": []}

    def git(*args):
        return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, check=True).stdout.strip()

    git("init")
    pending = [{"repo": str(repo), "missing": ["name", "email"]}]
    assert client.get(url).json() == {"pending": pending}
    data = {"repo": str(repo), "name": "Example", "email": "test@example.org"}
    assert client.put(url, json={**data, "repo": str(tmp_path)}).status_code == 400
    assert client.put(url, json={**data, "email": "invalid"}).status_code == 400
    assert client.get(url).json() == {"pending": pending}
    git("config", "user.name", "Existing")
    assert client.get(url).json()["pending"][0]["missing"] == ["email"]
    assert client.put(url, json=data).json() == {"pending": []}
    assert git("config", "--get", "user.name") == "Existing"
    assert git("config", "--local", "--get", "user.email") == data["email"]
    assert not (tmp_path / "global").exists()


def test_git_identity_rejects_global_save(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    defaults = tmp_path / "global"
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(defaults))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setattr(server, "topic_memory_squid_config", lambda topic: {"code_roots": [str(repo)]})
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", ""], cwd=repo, check=True)
    client = PairedBrowserClient(server.app)
    url = "/topics/squid/git-identity"
    data = {"repo": str(repo), "name": "Example", "email": "test@example.org"}
    assert client.put(url, json={**data, "global_scope": True}).status_code == 422
    assert not defaults.exists()
    assert client.put(url, json=data).json() == {"pending": []}
    assert not defaults.exists()


def test_git_identity_respects_conditional_includes(tmp_path, monkeypatch):
    work = tmp_path / "work"
    personal = tmp_path / "personal"
    for repo in (work, personal):
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
    defaults = tmp_path / "global"
    defaults.write_text(f'[includeIf "gitdir:{work}/"]\n    path = work.gitconfig\n')
    (tmp_path / "work.gitconfig").write_text("[user]\n    name = Work\n    email = work@example.org\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(defaults))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setattr(server, "topic_memory_squid_config",
                        lambda topic: {"code_roots": [str(work), str(personal)]})
    client = PairedBrowserClient(server.app)
    url = "/topics/squid/git-identity"
    pending = [{"repo": str(personal), "missing": ["name", "email"]}]
    assert client.get(url).json()["pending"] == pending
    before = (work / ".git/config").read_bytes()
    data = {"repo": str(work), "name": "Personal", "email": "personal@example.org"}
    assert client.put(url, json=data).json()["pending"] == pending
    assert (work / ".git/config").read_bytes() == before
    assert client.put(url, json={**data, "repo": str(personal)}).json()["pending"] == []


def test_git_identity_ignores_inherited_checkout(tmp_path, monkeypatch):
    selected, other = tmp_path / "selected", tmp_path / "other"
    for repo in (selected, other):
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
    before = (other / ".git/config").read_bytes()
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "global"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_DIR", str(other / ".git"))
    monkeypatch.setenv("GIT_COMMON_DIR", str(other / ".git"))
    monkeypatch.setenv("GIT_WORK_TREE", str(other))
    monkeypatch.setenv("GIT_CONFIG", str(other / ".git/config"))
    monkeypatch.setattr(server, "topic_memory_squid_config", lambda topic: {"code_roots": [str(selected)]})
    client = PairedBrowserClient(server.app)
    url = "/topics/squid/git-identity"
    assert client.get(url).json()["pending"] == [{"repo": str(selected), "missing": ["name", "email"]}]
    data = {"repo": str(selected), "name": "Example", "email": "test@example.org"}
    assert client.put(url, json=data).json() == {"pending": []}
    assert data["email"] in (selected / ".git/config").read_text()
    assert (other / ".git/config").read_bytes() == before


def test_shell_input_forwards_only_one_line_and_never_returns_it():
    request = SimpleNamespace(headers={"x-squid-shell-action": "line"},
                              state=SimpleNamespace(browser_session_id="browser"),
                              body=AsyncMock(return_value=b"example"))
    with patch("agent.shell_terminal.send", return_value=True) as send:
        assert asyncio.run(server.shell_input(42, request)) == {"ok": True}
        send.assert_called_once_with(42, "browser", b"example\n")
        for invalid in (b"line\nmore", b"\x03", b"x" * 1025):
            request.body.return_value = invalid
            assert asyncio.run(server.shell_input(42, request)).status_code == 400
        assert send.call_count == 1
        send.return_value = False
        request.headers["x-squid-shell-action"] = "interrupt"
        assert asyncio.run(server.shell_input(42, request)).status_code == 409
        send.assert_called_with(42, "browser", b"\x03")


@pytest.mark.parametrize("fields", [
    {"source": "watch"}, {"source": "continuation"}, {"source": "peer"},
    {"flow_run_id": "id"}, {"flow_route": "route"}, {"loop_passes": 1},
    {"publication": {}}, {"route": "chain"},
])
def test_topic_env_requires_direct_browser_turn(fields):
    req = server.ChatRequest(message="hello", **fields)
    assert server._environment_owner(req, {}, "browser") is None
    direct = server.ChatRequest(message="hello", adhoc=True)
    assert server._environment_owner(direct, {}, None) is None
    assert server._environment_owner(direct, {"shared_topic": True}, "browser") is None
    assert server._environment_owner(direct, {"harness": "squid"}, "browser") is None
    assert server._environment_owner(direct, {}, "browser") == "browser"


@pytest.mark.asyncio
async def test_lifespan_serves_while_dependencies_are_checked(tmp_path, monkeypatch):
    import asyncio
    import threading
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def serve(app):
        yield

    started = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()
    loop = asyncio.get_running_loop()

    def check():
        loop.call_soon_threadsafe(started.set)
        release.wait(5)
        finished.set()

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "squid.db")
    stats_db.init_db()
    monkeypatch.setattr(server, "_server_lifespan", serve)
    monkeypatch.setattr(server, "_check_deps", check)
    async with server._lifespan(server.app):
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert not finished.is_set()
        finally:
            release.set()
