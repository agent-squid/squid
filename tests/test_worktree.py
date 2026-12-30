"""
Tests for agent/worktree.py — per-turn Git worktree isolation.

Each test gets a fresh temp Git repo so there's no shared state.
"""
import asyncio
import os
import subprocess
import threading
from pathlib import Path

import pytest

from agent import worktree as worktree_mod
from agent import stats_db
from agent.worktree import (
    _link_dependency_dirs,
    branch_name,
    cleanup_worktrees,
    ensure_worktree,
    promote_resolved_integration_worktree,
    remove_worktree,
    repo_root_for,
    settle_worktrees_before_turn,
    sync_after_turn,
    worktree_path,
)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

@pytest.fixture(autouse=True)
def isolated_worktrees_home(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod, "_WORKTREES_HOME", tmp_path / ".squid" / "worktrees")


def git(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )


def init_repo(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    git(path, "init")
    git(path, "config", "user.name", "Test")
    git(path, "config", "user.email", "test@example.invalid")
    (path / "file.txt").write_text("base\n")
    git(path, "add", "file.txt")
    git(path, "commit", "-m", "base")
    return path


# ---------------------------------------------------------------------------
# naming
# ---------------------------------------------------------------------------

def test_branch_name_is_stable():
    assert branch_name("mytopic", "claude") == branch_name("mytopic", "claude")


def test_branch_name_has_sqd_prefix():
    assert branch_name("t", "a").startswith("sqd-")


def test_custom_worktree_directory(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    directory = worktree_mod.config.worktree_directory
    assert directory({}) == tmp_path / ".squid/worktrees"
    root = directory({"worktree": {"directory": "~/ssd/turns"}})
    monkeypatch.setattr(worktree_mod, "_WORKTREES_HOME", root)
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "42")
    assert wt.parent.parent == tmp_path / "ssd/turns"
    assert (wt / "file.txt").read_text() == "base\n"
    remove_worktree(repo, "t", "42")
    assert not wt.exists()
    with pytest.raises(ValueError, match="outside"):
        worktree_path(tmp_path, "t", "42")


@pytest.mark.parametrize("value", ["", None, "relative", "/", "/.."])
def test_invalid_worktree_directory(value):
    with pytest.raises(ValueError, match="worktree.directory"):
        worktree_mod.config.worktree_directory({"worktree": {"directory": value}})


def test_worktree_path_outside_repo(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt = worktree_path(repo, "t", "42")
    assert str(repo) not in str(wt), "worktree must live outside the repo"


# ---------------------------------------------------------------------------
# repo_root_for
# ---------------------------------------------------------------------------

def test_repo_root_for_returns_root(tmp_path):
    repo = init_repo(tmp_path / "repo")
    assert repo_root_for(str(repo)) == repo


def test_repo_root_for_returns_none_for_non_git(tmp_path):
    assert repo_root_for(str(tmp_path)) is None


# ---------------------------------------------------------------------------
# ensure_worktree
# ---------------------------------------------------------------------------

def test_ensure_worktree_creates_directory(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "101")
    assert wt.exists()
    assert (wt / "file.txt").exists()


def test_ensure_worktree_has_no_git(tmp_path):
    """Turn directory must not be a git repo — nothing for an agent to
    `git branch`/`push`/`gh pr create` against, regardless of what name it
    tries (ADR-0025, "Revised design")."""
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "102")
    assert not (wt / ".git").exists()
    br = branch_name("t", "102")
    result = subprocess.run(
        ["git", "branch", "--list", br], cwd=str(repo),
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    assert br not in result.stdout


def test_ensure_worktree_prunes_temporary_git_worktree_registration(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "102b")

    result = git(repo, "worktree", "list", "--porcelain")

    assert str(wt) not in result.stdout
    assert not (wt / ".git").exists()


def test_ensure_worktree_reuses_existing(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt1 = ensure_worktree(repo, "t", "103")
    wt2 = ensure_worktree(repo, "t", "103")
    assert wt1 == wt2


def test_ensure_worktree_per_msg_id_are_independent(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt_a = ensure_worktree(repo, "t", "201")
    wt_b = ensure_worktree(repo, "t", "202")
    assert wt_a != wt_b
    assert wt_a.exists()
    assert wt_b.exists()


def test_ensure_worktree_defaults_to_dirty_code_root_seed(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_TRACK_DIRTY_CHANGES", True)
    repo = init_repo(tmp_path / "repo")
    (repo / "file.txt").write_text("dirty source\n")
    (repo / "seed.txt").write_text("untracked seed\n")

    wt = ensure_worktree(repo, "t", "204")

    assert (wt / "file.txt").read_text() == "dirty source\n"
    assert (wt / "seed.txt").read_text() == "untracked seed\n"


def test_ensure_worktree_tracks_dirty_code_root_when_enabled(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_TRACK_DIRTY_CHANGES", True)
    repo = init_repo(tmp_path / "repo")
    (repo / "file.txt").write_text("dirty source\n")
    (repo / "seed.txt").write_text("untracked seed\n")

    wt = ensure_worktree(repo, "t", "205")

    assert (wt / "file.txt").read_text() == "dirty source\n"
    assert (wt / "seed.txt").read_text() == "untracked seed\n"


def test_ensure_worktree_symlinks_dependency_dirs(tmp_path):
    repo = init_repo(tmp_path / "repo")
    node_modules = repo / "node_modules" / "some-pkg"
    node_modules.mkdir(parents=True)
    (node_modules / "index.js").write_text("module.exports = {};\n")
    venv = repo / ".venv" / "bin"
    venv.mkdir(parents=True)
    (venv / "python").write_text("#!/bin/sh\n")

    wt = ensure_worktree(repo, "t", "210")

    assert (wt / "node_modules").is_symlink()
    assert (wt / "node_modules" / "some-pkg" / "index.js").exists()
    assert (wt / ".venv").is_symlink()
    assert (wt / ".venv" / "bin" / "python").exists()


def test_ensure_worktree_auto_symlinks_only_allowlisted_ignored_dirs_not_files(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "DEPENDENCY_DIRS", ["tool-cache"])
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_LINK_IGNORED_FILES", [])
    repo = init_repo(tmp_path / "repo")
    (repo / ".gitignore").write_text("tool-cache/\ndist/\n.env\n")
    git(repo, "add", ".gitignore")
    git(repo, "commit", "-m", "ignore local tool state")
    tool_cache = repo / "tool-cache" / "bin"
    tool_cache.mkdir(parents=True)
    (tool_cache / "tool").write_text("#!/bin/sh\n")
    dist = repo / "dist"
    dist.mkdir()
    (dist / "app.js").write_text("built output\n")
    (repo / ".env").write_text("SECRET=1\n")

    wt = ensure_worktree(repo, "t", "212")

    assert (wt / "tool-cache").is_symlink()
    assert (wt / "tool-cache" / "bin" / "tool").exists()
    assert not (wt / "dist").exists()
    assert not (wt / ".env").exists()


def test_ensure_worktree_playwright_cli_runs_through_nested_symlink(tmp_path):
    """
    Mirrors tests/e2e/node_modules' real layout: npm links node_modules/.bin/<cli>
    as a relative symlink into node_modules/<pkg>/. Verifies that chain still
    resolves, stays executable, and actually runs when reached through the
    repo->worktree node_modules symlink (not just that the path exists).
    """
    repo = init_repo(tmp_path / "repo")
    e2e = repo / "tests" / "e2e"
    pkg_dir = e2e / "node_modules" / "playwright"
    pkg_dir.mkdir(parents=True)
    cli = pkg_dir / "cli.js"
    cli.write_text("#!/bin/sh\necho Version 1.99.0\n")
    cli.chmod(0o755)

    bin_dir = e2e / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "playwright").symlink_to(Path("..") / "playwright" / "cli.js")

    wt = ensure_worktree(repo, "t", "801")

    linked_cli = wt / "tests" / "e2e" / "node_modules" / ".bin" / "playwright"
    assert os.access(linked_cli, os.X_OK)
    result = subprocess.run(
        [str(linked_cli)], text=True, stdout=subprocess.PIPE, check=True,
    )
    assert result.stdout.strip() == "Version 1.99.0"


def test_link_dependency_dirs_refuses_when_wt_equals_repo_root(tmp_path):
    repo = init_repo(tmp_path / "repo")
    (repo / "node_modules").mkdir()
    (repo / "node_modules" / "pkg.js").write_text("x\n")

    _link_dependency_dirs(repo, repo)  # wt == repo_root: must not touch anything

    assert not (repo / "node_modules").is_symlink()
    assert (repo / "node_modules" / "pkg.js").read_text() == "x\n"


def test_ensure_worktree_does_not_recurse_into_matched_dependency_dirs(tmp_path):
    repo = init_repo(tmp_path / "repo")
    nested = repo / "node_modules" / "some-pkg" / "node_modules" / "nested-dep"
    nested.mkdir(parents=True)

    wt = ensure_worktree(repo, "t", "211")

    # the outer node_modules is a symlink; the nested one under it is reached
    # through that symlink, not independently symlinked by the worktree scan
    assert (wt / "node_modules").is_symlink()
    assert (wt / "node_modules" / "some-pkg" / "node_modules" / "nested-dep").exists()


# ---------------------------------------------------------------------------
# sync_after_turn
# ---------------------------------------------------------------------------

def test_link_ignored_files_defaults_to_env_files():
    assert worktree_mod.config.WORKTREE_LINK_IGNORED_FILES == [".env", ".env.*", "*.env"]


def test_ensure_worktree_links_default_ignored_files(tmp_path):
    repo = init_repo(tmp_path / "repo")
    (repo / ".gitignore").write_text(".env\n.env.*\n*.env\nnode_modules/\n*.log\n")
    (repo / "tracked.env.example").write_text("SECRET=\n")
    git(repo, "add", ".gitignore", "tracked.env.example")
    git(repo, "commit", "-m", "ignore local state")
    (repo / ".env").write_text("SECRET=1\n")
    (repo / "e2e").mkdir()
    (repo / "e2e" / ".env.local").write_text("KEY=2\n")
    (repo / "node_modules" / "pkg").mkdir(parents=True)
    (repo / "node_modules" / "pkg" / ".env").write_text("dependency\n")
    (repo / "app.log").write_text("log\n")
    (repo / "secrets.env").write_text("KEY=local\n")

    wt = ensure_worktree(repo, "t", "213")
    assert (wt / "secrets.env").is_symlink()
    assert (wt / "secrets.env").samefile(repo / "secrets.env")

    assert (wt / ".env").is_symlink()
    (wt / ".env").write_text("SECRET=edited\n")
    assert (repo / ".env").read_text() == "SECRET=edited\n"
    assert (wt / "e2e" / ".env.local").is_symlink()
    assert not (wt / "app.log").exists()
    assert not (wt / "tracked.env.example").is_symlink()

    assert sync_after_turn(repo, "t", "213", msg_id=213) == []
    assert not (repo / ".env").is_symlink()
    assert git(repo, "status", "--porcelain").stdout == ""


def test_sync_after_turn_promotes_opted_in_ignored_files_the_turn_created(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_LINK_IGNORED_FILES", [".env"])
    repo = init_repo(tmp_path / "repo")
    (repo / ".gitignore").write_text(".env\n")
    git(repo, "add", ".gitignore")
    git(repo, "commit", "-m", "ignore .env")
    wt = ensure_worktree(repo, "t", "214")
    (wt / "e2e").mkdir()
    (wt / "e2e" / ".env").write_text("KEY=new\n")
    os.chmod(wt / "e2e" / ".env", 0o600)
    (wt / ".env").write_text("turn copy\n")
    (repo / ".env").write_text("created meanwhile\n")

    assert sync_after_turn(repo, "t", "214", msg_id=214) == []

    assert (repo / "e2e" / ".env").read_text() == "KEY=new\n"
    assert (repo / "e2e" / ".env").stat().st_mode & 0o777 == 0o600
    assert (repo / ".env").read_text() == "created meanwhile\n"


def test_sync_after_turn_commits_and_merges(tmp_path):
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "t", "401")
    wt = worktree_path(repo, "t", "401")
    (wt / "new.txt").write_text("turn output\n")

    conflicts = sync_after_turn(repo, "t", "401", msg_id=401)

    assert conflicts == []
    # change should now be on main
    assert (repo / "new.txt").exists()


def test_sync_ignores_inherited_checkout_and_index(tmp_path, monkeypatch):
    repo = init_repo(tmp_path / "selected")
    other = init_repo(tmp_path / "other")
    (other / "file.txt").write_text("unrelated staged edit\n")
    git(other, "add", "file.txt")
    before = git(other, "write-tree").stdout

    with monkeypatch.context() as env:
        env.setenv("GIT_DIR", str(other / ".git"))
        env.setenv("GIT_WORK_TREE", str(other))
        env.setenv("GIT_INDEX_FILE", str(other / ".git/index"))
        env.setenv("GIT_OBJECT_DIRECTORY", str(other / ".git/objects"))
        assert worktree_mod.repo_root_for(str(repo)) == repo.resolve()
        wt = ensure_worktree(repo, "t", "403")
        assert (wt / "file.txt").read_text() == "base\n"
        (wt / "file.txt").write_text("selected edit\n")
        assert sync_after_turn(repo, "t", "403", msg_id=403) == []

    assert (repo / "file.txt").read_text() == "selected edit\n"
    assert (other / "file.txt").read_text() == "unrelated staged edit\n"
    assert git(other, "write-tree").stdout == before


def test_sync_after_turn_is_noop_when_no_worktree(tmp_path):
    repo = init_repo(tmp_path / "repo")
    conflicts = sync_after_turn(repo, "t", "999", msg_id=999)
    assert conflicts == []


def test_sync_after_turn_reuses_supplied_turn_tree_for_noop(tmp_path, monkeypatch):
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "t", "408")
    base_commit = worktree_mod.base_commit_for(repo, "t", "408")
    base_tree = git(repo, "show", "--format=%T", "--no-patch", base_commit).stdout.strip()

    def fail_snapshot_dir(*args, **kwargs):
        raise AssertionError("turn directory was snapshotted again")

    monkeypatch.setattr(worktree_mod, "_snapshot_dir", fail_snapshot_dir)

    conflicts = sync_after_turn(repo, "t", "408", msg_id=408, turn_tree=base_tree)

    assert conflicts == []


@pytest.mark.parametrize("reuse_turn_tree", [False, True])
def test_sync_preserves_tracked_ignored_files(tmp_path, reuse_turn_tree):
    from agent.git_changes import prepare_trackers

    repo = init_repo(tmp_path / "repo")
    (repo / ".gitignore").write_text("*.local\n")
    for name in ("keep", "edit", "delete"):
        (repo / f"{name}.local").write_text("base\n")
    git(repo, "add", ".gitignore")
    git(repo, "add", "-f", "keep.local", "edit.local", "delete.local")
    git(repo, "commit", "-m", "Track ignored files")
    wt = ensure_worktree(repo, "t", "408")

    (repo / "upstream.local").write_text("upstream\n")
    git(repo, "add", "-f", "upstream.local")
    git(repo, "commit", "-m", "Advance backing HEAD")

    tracker, = prepare_trackers(
        [str(wt)], topic="t", agent="codex", adhoc=False, msg_id=408,
        worktree_sources={str(wt): str(repo)},
    )
    assert tracker.build_event() is None
    assert git(repo, "ls-tree", "--name-only", tracker.head_tree).stdout.splitlines() == [
        ".gitignore", "delete.local", "edit.local", "file.txt", "keep.local",
    ]

    (wt / "edit.local").write_text("edited\n")
    (wt / "delete.local").unlink()
    (wt / "new.local").write_text("ignored\n")

    event = tracker.build_event()
    assert "edit.local" in event["diff"]
    assert "delete.local" in event["diff"]
    assert "keep.local" not in event["diff"]
    assert "upstream.local" not in event["diff"]
    assert "new.local" not in event["diff"]
    assert sync_after_turn(
        repo, "t", "408", msg_id=408,
        turn_tree=tracker.head_tree if reuse_turn_tree else None,
    ) == []
    assert (repo / "keep.local").read_text() == "base\n"
    assert (repo / "edit.local").read_text() == "edited\n"
    assert (repo / "upstream.local").read_text() == "upstream\n"
    assert not (repo / "delete.local").exists()
    assert not (repo / "new.local").exists()


def test_sync_after_turn_promotes_without_source_commit(tmp_path):
    repo = init_repo(tmp_path / "repo")
    head_before = git(repo, "rev-parse", "HEAD").stdout.strip()
    ensure_worktree(repo, "t", "410")
    wt = worktree_path(repo, "t", "410")
    (wt / "new.txt").write_text("turn output\n")

    conflicts = sync_after_turn(
        repo, "t", "410", msg_id=410,
        request_text="please add new.txt",
        response_text="Added new.txt with the requested content.",
    )

    assert conflicts == []
    assert (repo / "new.txt").read_text() == "turn output\n"
    assert git(repo, "rev-parse", "HEAD").stdout.strip() == head_before


def test_sync_after_turn_preserves_crlf_in_promoted_patch(tmp_path):
    repo = init_repo(tmp_path / "repo")
    git(repo, "config", "core.autocrlf", "false")
    csv = repo / "routes.csv"
    csv.write_bytes(b"route,access\r\n/example,private\r\n")
    git(repo, "add", "routes.csv")
    git(repo, "commit", "-m", "Add generated CSV")
    wt = ensure_worktree(repo, "t", "415")

    updated = b"route,access\r\n/example,public\r\n"
    (wt / "routes.csv").write_bytes(updated)

    assert sync_after_turn(repo, "t", "415", msg_id=415) == []
    assert csv.read_bytes() == updated


def test_sync_after_turn_seeds_from_dirty_code_root_when_enabled(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_TRACK_DIRTY_CHANGES", True)
    repo = init_repo(tmp_path / "repo")
    head_before = git(repo, "rev-parse", "HEAD").stdout.strip()
    (repo / "file.txt").write_text("dirty source\n")
    (repo / "seed.txt").write_text("untracked seed\n")

    wt = ensure_worktree(repo, "t", "411")

    assert (wt / "file.txt").read_text() == "dirty source\n"
    assert (wt / "seed.txt").read_text() == "untracked seed\n"

    (wt / "turn.txt").write_text("turn output\n")
    conflicts = sync_after_turn(repo, "t", "411", msg_id=411)

    assert conflicts == []
    assert (repo / "file.txt").read_text() == "dirty source\n"
    assert (repo / "seed.txt").read_text() == "untracked seed\n"
    assert (repo / "turn.txt").read_text() == "turn output\n"
    assert git(repo, "rev-parse", "HEAD").stdout.strip() == head_before


def test_sync_after_turn_preserves_dirty_source_when_tracking_disabled(tmp_path, monkeypatch):
    monkeypatch.setattr(worktree_mod.config, "WORKTREE_TRACK_DIRTY_CHANGES", False)
    repo = init_repo(tmp_path / "repo")
    head_before = git(repo, "rev-parse", "HEAD").stdout.strip()
    (repo / "file.txt").write_text("dirty source\n")
    (repo / "seed.txt").write_text("untracked seed\n")

    wt = ensure_worktree(repo, "t", "412")

    assert (wt / "file.txt").read_text() == "base\n"
    assert not (wt / "seed.txt").exists()

    (wt / "turn.txt").write_text("turn output\n")
    conflicts = sync_after_turn(repo, "t", "412", msg_id=412)

    assert conflicts == []
    assert (repo / "file.txt").read_text() == "dirty source\n"
    assert (repo / "seed.txt").read_text() == "untracked seed\n"
    assert (repo / "turn.txt").read_text() == "turn output\n"
    assert git(repo, "rev-parse", "HEAD").stdout.strip() == head_before


def test_sync_after_turn_rolls_back_partial_git_apply_failure(tmp_path, monkeypatch):
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "413")
    (wt / "file.txt").write_text("turn output\n")

    original_run_git = worktree_mod._run_git
    failed_once = False

    def fake_run_git(cwd: Path, *args: str, **kwargs) -> subprocess.CompletedProcess:
        nonlocal failed_once
        if cwd == repo and args == ("apply",) and not failed_once:
            failed_once = True
            (repo / "file.txt").write_text("partially applied\n")
            return subprocess.CompletedProcess(["git", "apply"], 128, "", "fatal: simulated apply failure")
        return original_run_git(cwd, *args, **kwargs)

    monkeypatch.setattr(worktree_mod, "_run_git", fake_run_git)

    with pytest.raises(RuntimeError, match="rolled back partial changes"):
        sync_after_turn(repo, "t", "413", msg_id=413)

    assert failed_once
    assert (repo / "file.txt").read_text() == "base\n"


def test_sync_after_turn_excludes_stale_external_dependency_symlinks(tmp_path):
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "t", "414")
    dep_cache = repo / "agent" / "__pycache__"
    dep_cache.mkdir(parents=True)
    (dep_cache / "cache.pyc").write_text("cache\n")

    stale_link = wt / "agent" / "__pycache__"
    stale_link.parent.mkdir(parents=True, exist_ok=True)
    stale_link.symlink_to(dep_cache, target_is_directory=True)
    (wt / "new.txt").write_text("turn output\n")

    conflicts = sync_after_turn(repo, "t", "414", msg_id=414)

    assert conflicts == []
    assert (repo / "new.txt").read_text() == "turn output\n"
    assert git(repo, "ls-files", "--", "agent/__pycache__").stdout == ""


def test_sync_after_turn_returns_conflicts_on_same_line_edit(tmp_path):
    repo = init_repo(tmp_path / "repo")

    # Two turns start from the same seed, then both edit line 1.
    ensure_worktree(repo, "topic", "501")
    wt_a = worktree_path(repo, "topic", "501")
    ensure_worktree(repo, "topic", "502")
    wt_b = worktree_path(repo, "topic", "502")

    (wt_a / "file.txt").write_text("edit-A\n")
    sync_after_turn(repo, "topic", "501", msg_id=501)
    (wt_b / "file.txt").write_text("edit-B\n")

    conflicts = sync_after_turn(repo, "topic", "502", msg_id=502)
    assert "file.txt" in conflicts


def test_promote_resolved_integration_worktree_applies_manual_resolution(tmp_path):
    repo = init_repo(tmp_path / "repo")

    ensure_worktree(repo, "topic", "511")
    wt_a = worktree_path(repo, "topic", "511")
    ensure_worktree(repo, "topic", "512")
    wt_b = worktree_path(repo, "topic", "512")

    (wt_a / "file.txt").write_text("edit-A\n")
    sync_after_turn(repo, "topic", "511", msg_id=511)
    (wt_b / "file.txt").write_text("edit-B\n")

    conflicts = sync_after_turn(repo, "topic", "512", msg_id=512)
    assert conflicts == ["file.txt"]

    integration = worktree_mod.integration_worktree_path(repo, "topic", "512")
    (integration / "file.txt").write_text("resolved\n")

    promote_resolved_integration_worktree(repo, "topic", "512")

    assert (repo / "file.txt").read_text() == "resolved\n"
    assert not integration.exists()
    assert not wt_b.exists()


def test_promote_resolved_integration_worktree_rejects_leftover_conflict_markers(tmp_path):
    repo = init_repo(tmp_path / "repo")

    ensure_worktree(repo, "topic", "521")
    wt_a = worktree_path(repo, "topic", "521")
    ensure_worktree(repo, "topic", "522")
    wt_b = worktree_path(repo, "topic", "522")

    (wt_a / "file.txt").write_text("edit-A\n")
    sync_after_turn(repo, "topic", "521", msg_id=521)
    (wt_b / "file.txt").write_text("edit-B\n")

    conflicts = sync_after_turn(repo, "topic", "522", msg_id=522)
    assert conflicts == ["file.txt"]

    integration = worktree_mod.integration_worktree_path(repo, "topic", "522")
    # Nothing edited — the file still has the merge's literal conflict markers.
    with pytest.raises(worktree_mod.ConflictMarkersRemainError) as exc_info:
        promote_resolved_integration_worktree(repo, "topic", "522")
    assert exc_info.value.files == ["file.txt"]
    assert integration.exists()

    # force=True bypasses the check for an explicit "promote anyway".
    promote_resolved_integration_worktree(repo, "topic", "522", force=True)
    assert "<<<<<<<" in (repo / "file.txt").read_text()
    assert not integration.exists()


# ---------------------------------------------------------------------------
# remove_worktree
# ---------------------------------------------------------------------------

def test_remove_worktree_cleans_up(tmp_path):
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "t", "601")
    wt = worktree_path(repo, "t", "601")
    assert wt.exists()

    remove_worktree(repo, "t", "601")

    assert not wt.exists()


# ---------------------------------------------------------------------------
# cleanup_worktrees (deferred sweep)
# ---------------------------------------------------------------------------

def test_cleanup_worktrees_defers_removal_within_grace_period(tmp_path, monkeypatch):
    """A worktree synced moments ago is left alone — a background process the
    turn spawned may still be using it as cwd."""
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "sweeptopic", "801")
    wt = worktree_path(repo, "sweeptopic", "801")
    stats_db.save_worktree("sweeptopic", "801", str(repo), str(wt), branch_name("sweeptopic", "801"))

    conflicts = asyncio.run(cleanup_worktrees("sweeptopic"))

    assert conflicts == {}
    assert wt.exists()
    assert stats_db.get_worktrees("sweeptopic", "801")


def test_cleanup_worktrees_removes_once_grace_period_elapses(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "sweeptopic", "802")
    wt = worktree_path(repo, "sweeptopic", "802")
    stats_db.save_worktree("sweeptopic", "802", str(repo), str(wt), branch_name("sweeptopic", "802"))

    conflicts = asyncio.run(cleanup_worktrees("sweeptopic"))

    assert conflicts == {}
    assert not wt.exists()
    assert stats_db.get_worktrees("sweeptopic", "802") == []


def test_cleanup_syncs_registered_path_after_directory_change(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr(worktree_mod, "_CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "move", "555")
    stats_db.save_worktree("move", "555", str(repo), str(wt), branch_name("move", "555"))
    (wt / "file.txt").write_text("pending change")
    monkeypatch.setattr(worktree_mod, "_WORKTREES_HOME", tmp_path / "ssd")
    assert worktree_path(repo, "move", "556").is_relative_to(tmp_path / "ssd")
    offline = wt.rename(tmp_path / "offline")
    with pytest.raises(FileNotFoundError, match="Previous worktree storage"):
        sync_after_turn(repo, "move", "555")
    offline.rename(wt)
    assert asyncio.run(cleanup_worktrees("move")) == {}
    assert (repo / "file.txt").read_text() == "pending change"
    assert not wt.exists()


def test_cleanup_worktrees_removes_synced_without_resyncing(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "sweeptopic", "802b")
    stats_db.save_worktree("sweeptopic", "802b", str(repo), str(wt), branch_name("sweeptopic", "802b"))
    (wt / "file.txt").write_text("turn output\n")
    assert sync_after_turn(repo, "sweeptopic", "802b", msg_id=802) == []
    stats_db.mark_worktree_synced("sweeptopic", "802b", str(repo))

    # Simulate a user reverting the synced turn before deferred cleanup runs.
    # Cleanup must not promote the stale worktree contents a second time.
    (repo / "file.txt").write_text("base\n")

    conflicts = asyncio.run(cleanup_worktrees("sweeptopic"))

    assert conflicts == {}
    assert (repo / "file.txt").read_text() == "base\n"
    assert not wt.exists()
    assert stats_db.get_worktrees("sweeptopic", "802b") == []


def test_cleanup_worktrees_skips_worktree_with_active_msg_id(tmp_path, monkeypatch):
    """Even past the grace period, a worktree whose turn is still running must
    never be removed out from under it."""
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: {803})
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    ensure_worktree(repo, "sweeptopic", "803")
    wt = worktree_path(repo, "sweeptopic", "803")
    stats_db.save_worktree("sweeptopic", "803", str(repo), str(wt), branch_name("sweeptopic", "803"))

    conflicts = asyncio.run(cleanup_worktrees("sweeptopic"))

    assert conflicts == {}
    assert wt.exists()
    assert stats_db.get_worktrees("sweeptopic", "803")


def test_cleanup_worktrees_marks_conflicts_and_skips_later(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "sweeptopic", "804")
    stats_db.save_worktree("sweeptopic", "804", str(repo), str(wt), branch_name("sweeptopic", "804"))
    (repo / "file.txt").write_text("source edit\n")
    (wt / "file.txt").write_text("turn edit\n")

    conflicts = asyncio.run(cleanup_worktrees("sweeptopic"))

    assert conflicts == {str(repo): ["file.txt"]}
    rec = stats_db.get_worktrees("sweeptopic", "804")[0]
    assert rec["status"] == "conflict"

    def fail_sync(*args, **kwargs):
        raise AssertionError("conflicted worktree should be skipped")

    monkeypatch.setattr(worktree_mod, "sync_after_turn", fail_sync)
    assert asyncio.run(cleanup_worktrees("sweeptopic")) == {}


def test_cleanup_worktrees_marks_promotion_failures_and_skips_later(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "sweeptopic", "805")
    stats_db.save_worktree("sweeptopic", "805", str(repo), str(wt), branch_name("sweeptopic", "805"))

    calls = 0

    def fail_sync(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise RuntimeError("simulated promotion failure")

    monkeypatch.setattr(worktree_mod, "sync_after_turn", fail_sync)

    assert asyncio.run(cleanup_worktrees("sweeptopic")) == {}
    rec = stats_db.get_worktrees("sweeptopic", "805")[0]
    assert rec["status"] == "promotion_failed"

    assert asyncio.run(cleanup_worktrees("sweeptopic")) == {}
    assert calls == 1


# ---------------------------------------------------------------------------
# admission settlement
# ---------------------------------------------------------------------------

def test_resubmit_during_cleanup_settles_cancelled_turn_once(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr(worktree_mod, "_CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "901")
    stats_db.save_worktree("admit", "901", str(repo), str(wt), branch_name("admit", "901"))
    (wt / "turn.txt").write_text("ready\n")

    # Force both workers to see the same pending record before either settles it.
    barrier = threading.Barrier(2, timeout=5)
    read_records = stats_db.get_all_worktrees_for_topic

    def simultaneous_read(topic):
        records = read_records(topic)
        barrier.wait()
        return records

    calls = []

    def count_sync(*args):
        calls.append(args)
        return sync_after_turn(*args)

    monkeypatch.setattr(stats_db, "get_all_worktrees_for_topic", simultaneous_read)
    monkeypatch.setattr(worktree_mod, "sync_after_turn", count_sync)

    async def race():
        return await asyncio.gather(cleanup_worktrees("admit"), settle_worktrees_before_turn("admit", [repo]))

    assert asyncio.run(race()) == [{}, []]
    assert len(calls) == 1
    assert (repo / "turn.txt").read_text() == "ready\n"
    assert not wt.exists()
    assert stats_db.get_worktrees("admit", "901") == []


def test_settle_worktrees_before_turn_promotes_pending_without_grace(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "901")
    stats_db.save_worktree("admit", "901", str(repo), str(wt), branch_name("admit", "901"))
    (wt / "turn.txt").write_text("ready\n")

    blockers = asyncio.run(settle_worktrees_before_turn("admit", [repo]))

    assert blockers == []
    assert (repo / "turn.txt").read_text() == "ready\n"
    assert not wt.exists()
    assert stats_db.get_worktrees("admit", "901") == []


def test_settle_worktrees_before_turn_skips_recent_active_race(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 3600)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "901b")
    stats_db.save_worktree("admit", "901b", str(repo), str(wt), branch_name("admit", "901b"), status="active")
    (wt / "turn.txt").write_text("still starting\n")

    blockers = asyncio.run(settle_worktrees_before_turn("admit", [repo]))

    assert blockers == []
    assert not (repo / "turn.txt").exists()
    assert wt.exists()
    assert stats_db.get_worktrees("admit", "901b")


def test_settle_worktrees_before_turn_skips_active_prior_turn(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: {902})
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "902")
    stats_db.save_worktree("admit", "902", str(repo), str(wt), branch_name("admit", "902"))
    (wt / "turn.txt").write_text("still running\n")

    blockers = asyncio.run(settle_worktrees_before_turn("admit", [repo]))

    assert blockers == []
    assert not (repo / "turn.txt").exists()
    assert wt.exists()
    assert stats_db.get_worktrees("admit", "902")


@pytest.mark.parametrize("status", ["conflict", "promotion_failed"])
def test_admission_rechecks_blocker_after_topic_scan(tmp_path, monkeypatch, status):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "904")
    stats_db.save_worktree("admit", "904", str(repo), str(wt), branch_name("admit", "904"), status=status)
    snapshot = stats_db.get_all_worktrees_for_topic("admit")
    monkeypatch.setattr(stats_db, "get_all_worktrees_for_topic", lambda topic: snapshot)

    blockers = asyncio.run(settle_worktrees_before_turn("admit", [repo]))
    assert [blocker["status"] for blocker in blockers] == [status]

    remove_worktree(repo, "admit", "904")
    stats_db.mark_worktree_status("admit", "904", str(repo), "discarded")
    assert asyncio.run(settle_worktrees_before_turn("admit", [repo])) == []
    assert stats_db.get_worktrees("admit", "904")[0]["status"] == "discarded"


def test_settle_worktrees_before_turn_surfaces_conflict(tmp_path, monkeypatch):
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    monkeypatch.setattr("agent.worktree._CLEANUP_GRACE_SECONDS", 0)
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    wt = ensure_worktree(repo, "admit", "903")
    stats_db.save_worktree("admit", "903", str(repo), str(wt), branch_name("admit", "903"))
    (repo / "file.txt").write_text("source edit\n")
    (wt / "file.txt").write_text("turn edit\n")

    blockers = asyncio.run(settle_worktrees_before_turn("admit", [repo]))

    assert blockers
    assert blockers[0]["status"] == "conflict"
    assert blockers[0]["conflicts"] == ["file.txt"]
    assert stats_db.get_worktrees("admit", "903")[0]["status"] == "conflict"


# ---------------------------------------------------------------------------
# full per-turn lifecycle
# ---------------------------------------------------------------------------

def test_full_per_turn_lifecycle(tmp_path):
    """Each turn uses a unique msg_id key, gets isolated, merged, then removed."""
    repo = init_repo(tmp_path / "repo")

    for msg_id in (701, 702, 703):
        key = str(msg_id)
        ensure_worktree(repo, "mytopic", key)
        wt = worktree_path(repo, "mytopic", key)
        (wt / f"turn_{msg_id}.txt").write_text(f"work from turn {msg_id}\n")
        conflicts = sync_after_turn(repo, "mytopic", key, msg_id=msg_id)
        assert conflicts == []
        remove_worktree(repo, "mytopic", key)
        assert not wt.exists()

    # All three turns' files should now be on main
    for msg_id in (701, 702, 703):
        assert (repo / f"turn_{msg_id}.txt").exists()


@pytest.mark.parametrize("empty_env", [False, True])
def test_sync_without_git_identity(tmp_path, monkeypatch, empty_env):
    repo = init_repo(tmp_path / "repo")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for role in ("AUTHOR", "COMMITTER"):
        for field in ("NAME", "EMAIL"):
            if empty_env:
                monkeypatch.setenv(f"GIT_{role}_{field}", "")
            else:
                monkeypatch.delenv(f"GIT_{role}_{field}", raising=False)
    git(repo, "config", "user.useConfigOnly", "true")
    git(repo, "config", "--unset", "user.email")
    git(repo, "config", "--unset", "user.name")
    wt = ensure_worktree(repo, "t", "402")
    (wt / "new.txt").write_text("saved edit")
    assert sync_after_turn(repo, "t", "402", 402) == []
    assert (repo / "new.txt").read_text() == "saved edit"


def test_missing_git_identity_blocks_until_retry(tmp_path, monkeypatch):
    # Reproduce the old server's merge environment until the final retry.
    run_git = worktree_mod._run_git

    def legacy_merge(cwd, *args, **kwargs):
        if args[0] == "merge":
            kwargs.pop("env", None)
        return run_git(cwd, *args, **kwargs)

    monkeypatch.setattr(worktree_mod, "_run_git", legacy_merge)
    import json
    from agent import server
    from agent.topic_queue import worktree_blocker_tools

    monkeypatch.setattr(stats_db, "_DB_PATH", tmp_path / "retry.db")
    stats_db.init_db()
    repo = init_repo(tmp_path / "repo")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for role in ("AUTHOR", "COMMITTER"):
        for field in ("NAME", "EMAIL"):
            monkeypatch.delenv(f"GIT_{role}_{field}", raising=False)
    git(repo, "config", "user.useConfigOnly", "true")
    git(repo, "config", "--unset", "user.email")
    wt = ensure_worktree(repo, "t", "401")
    (wt / "new.txt").write_text("saved edit")
    stats_db.save_worktree("t", "401", str(repo), str(wt), "")
    rec = stats_db.get_worktrees("t", "401")[0]
    status, _ = worktree_mod._settle_record("t", rec, admission=True)
    assert status == "git_identity_missing"
    assert stats_db.get_worktrees("t", "401")[0]["status"] == status
    assert worktree_mod.sync_failure_status(RuntimeError("other failure")) == "promotion_failed"
    assert "Retry Sync" in worktree_mod.blocker_message([{"status": status}])
    assert not (repo / "new.txt").exists()
    blockers = asyncio.run(worktree_mod.settle_worktrees_before_turn("t", [repo]))
    assert worktree_blocker_tools(blockers)[0]["worktree_msg_id"] == "401"

    def retry():
        request = server.WorktreeDiscardRequest(topic="t", repo=str(repo))
        return asyncio.run(server.retry_worktree_resolution(401, request))

    failed = retry()
    assert failed.status_code == 409
    assert json.loads(failed.body)["status"] == status
    moved = wt.rename(tmp_path / "saved")
    assert retry().status_code == 409
    assert stats_db.get_worktrees("t", "401")[0]["status"] == status
    moved.rename(wt)
    monkeypatch.setattr(worktree_mod, "_run_git", run_git)
    assert retry().status_code == 200
    assert not stats_db.get_worktrees("t", "401")
    assert (repo / "new.txt").read_text() == "saved edit"


def test_replaced_checkout_reports_missing_base_before_copy(tmp_path, monkeypatch):
    from agent.topic_queue import worktree_blocker_tools

    stats_db.init_db()
    monkeypatch.setattr("agent.runners.get_active_msg_ids", lambda: set())
    repo = init_repo(tmp_path / "repo")
    (repo / "file.txt").write_text("original checkout")
    wt = ensure_worktree(repo, "swap", "905")
    base = worktree_mod.base_commit_for(repo, "swap", "905")
    stats_db.save_worktree("swap", "905", str(repo), str(wt), branch_name("swap", "905"),
                           base_commit=base, status="promotion_failed")
    repo.rename(tmp_path / "original")
    init_repo(repo)
    monkeypatch.setattr(worktree_mod, "_promote_new_ignored_files",
                        lambda *_: pytest.fail("copied into replacement checkout"))
    with pytest.raises(subprocess.CalledProcessError):
        sync_after_turn(repo, "swap", "905")
    blockers = asyncio.run(settle_worktrees_before_turn("swap", [repo]))
    reason = worktree_mod.blocker_message(blockers)
    assert base[:12] in reason and str(repo) in reason
    tool = worktree_blocker_tools(blockers)[0]
    assert tool["worktree_reason"] == reason
    assert tool["files"] == []
