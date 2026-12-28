"""
worktree.py — per-turn code-root isolation for (topic, agent) sessions.

By default, turn directories live at ~/.squid/worktrees/<repo_hash>/sqd-<session_key>/ so
they never appear in the user's project directory. Despite the module name,
a turn directory is a plain directory with no .git of its own — not a real
`git worktree` — so there is nothing in it for an agent to `git branch`/
`push`/`gh pr create` against (see ADR-0025, "Revised design", after a
2026-07-22 incident where an agent pushed a real per-turn worktree branch to
the real remote). The disposable integration worktree used for conflict
resolution in sync_after_turn is still a real `git worktree` — it is
Squid-internal only and never exposed to an agent.
"""
from __future__ import annotations

import asyncio
import fnmatch
import hashlib
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import config
from .admission_reads import local_git_read

log = logging.getLogger(__name__)

_WORKTREES_HOME = config.WORKTREE_DIRECTORY

# Minimum time since a worktree was last touched before cleanup_worktrees()
# will remove it. A turn's own CLI process is tracked and excluded via
# get_active_msg_ids(), but a background command it spawned (e.g. a bash
# tool run in the background) isn't — this grace period gives such
# processes a chance to finish before their cwd is deleted out from under
# them, without blocking removal indefinitely.
_CLEANUP_GRACE_SECONDS = 30

# Serializes commit/merge/rebase against a given repo_root's .git, since it's
# shared mutable state across every turn (including parallel adhoc turns) of
# a topic, unlike the per-turn worktrees which never overlap.
_repo_locks_guard = threading.Lock()
_repo_locks: dict[str, threading.RLock] = {}


def _lock_for(repo_root: Path) -> threading.RLock:
    key = str(repo_root.resolve())
    with _repo_locks_guard:
        lock = _repo_locks.get(key)
        if lock is None:
            # Settlement calls sync and removal while holding this same lock.
            lock = threading.RLock()
            _repo_locks[key] = lock
        return lock

# How deep under repo_root to search for dependency directories to symlink.
_DEPENDENCY_SCAN_MAX_DEPTH = 4
_AUTO_LINK_DENY_DIR_NAMES = {
    ".git",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".squid",
    ".claude",
    "logs",
    "test-results",
    "playwright-report",
}


def _link_dependency_dirs(repo_root: Path, wt: Path) -> None:
    """
    Symlink installed-dependency directories (node_modules, .venv, etc. —
    see config.DEPENDENCY_DIRS) from repo_root into wt, since `git worktree
    add` only materializes tracked files and these are always gitignored.
    Matched by directory name; not recursed into once matched.
    """
    repo_root = repo_root.resolve()
    wt = wt.resolve()
    if wt == repo_root:
        log.error("refusing to link dependency dirs: worktree path equals repo_root (%s)", repo_root)
        return

    linked_rels: list[Path] = []
    for rel in _linked_dir_rel_paths(repo_root):
        src = repo_root / rel
        dst = wt / rel
        if src == dst:
            continue  # defense in depth; unreachable given the wt == repo_root check above
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not dst.exists() and not dst.is_symlink():
            dst.symlink_to(src, target_is_directory=True)
        if dst.is_symlink():
            linked_rels.append(rel)


def _ignored_file_rel_paths(repo_root: Path, root: Path) -> list[Path]:
    """
    Files under root whose name matches config.WORKTREE_LINK_IGNORED_FILES
    and that repo_root's Git ignores. root is repo_root itself, or a turn
    directory being promoted back to it. Symlinks are skipped: in a turn
    directory those are the links _link_ignored_files created.
    """
    patterns = config.WORKTREE_LINK_IGNORED_FILES
    if not patterns:
        return []
    skip = {".git", *config.DEPENDENCY_DIRS, *_AUTO_LINK_DENY_DIR_NAMES}
    root_depth = str(root).count(os.sep)
    candidates: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        depth = str(dirpath).count(os.sep) - root_depth
        dirnames[:] = [] if depth >= _DEPENDENCY_SCAN_MAX_DEPTH else [d for d in dirnames if d not in skip]
        for name in filenames:
            path = Path(dirpath) / name
            if any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns) and not path.is_symlink():
                candidates.append(str(path.relative_to(root)))
    if not candidates:
        return []
    result = _run_git(
        repo_root, "check-ignore", "-z", "--stdin", check=False, input="\0".join(candidates) + "\0",
    )
    return [Path(raw) for raw in result.stdout.split("\0") if raw]


def _link_ignored_files(repo_root: Path, wt: Path) -> None:
    """
    Symlink opted-in ignored files (config.WORKTREE_LINK_IGNORED_FILES, e.g.
    .env) from repo_root into wt, so a turn can read local config/secrets and
    its edits write through. They stay ignored, so they never enter turn
    snapshots or the GitDiff/conflict flow.
    """
    repo_root = repo_root.resolve()
    wt = wt.resolve()
    if wt == repo_root:
        log.error("refusing to link ignored files: worktree path equals repo_root (%s)", repo_root)
        return
    for rel in _ignored_file_rel_paths(repo_root, repo_root):
        dst = wt / rel
        if not dst.exists() and not dst.is_symlink():
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.symlink_to(repo_root / rel)


def _promote_new_ignored_files(repo_root: Path, wt: Path) -> None:
    """
    Copy opted-in ignored files the turn created (no repo_root counterpart
    to link at turn start) back to repo_root. Snapshots skip ignored files,
    so without this they would be lost with the turn directory. Never
    overwrites a file that appeared in repo_root meanwhile.
    """
    for rel in _ignored_file_rel_paths(repo_root, wt):
        dst = repo_root / rel
        if dst.exists() or dst.is_symlink():
            log.warning("not promoting %s from %s: it already exists in %s", rel, wt, repo_root)
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        # Copy beside dst, then hard-link into place: os.link fails rather
        # than replacing a file created between the check above and now.
        fd, tmp = tempfile.mkstemp(prefix=f".{dst.name}.", dir=dst.parent)
        os.close(fd)
        try:
            shutil.copy2(wt / rel, tmp)
            os.link(tmp, dst)
        except FileExistsError:
            log.warning("not promoting %s from %s: it already exists in %s", rel, wt, repo_root)
        finally:
            os.unlink(tmp)


def repository_git_env() -> dict[str, str]:
    """Resolve repositories from cwd even when Squid was launched by Git."""
    env = os.environ.copy()
    for key in (
        "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG", "GIT_IMPLICIT_WORK_TREE",
        "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH", "GIT_NAMESPACE", "GIT_SHALLOW_FILE", "GIT_PREFIX",
    ):
        env.pop(key, None)
    return env


def _run_git(
    cwd: Path,
    *args: str,
    check: bool = True,
    env: Optional[dict[str, str]] = None,
    input: str | bytes | None = None,
    text: bool = True,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        text=text and not isinstance(input, bytes),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=check,
        env=repository_git_env() if env is None else env,
        input=input,
    )


class MissingGitIdentity(RuntimeError):
    """Git stopped before merging, so the saved turn can be retried safely."""


def sync_failure_status(exc: Exception) -> str:
    return "git_identity_missing" if isinstance(exc, MissingGitIdentity) else "promotion_failed"


def base_failure_reason(rec: dict) -> str:
    base = rec.get("base_commit")
    if rec.get("status") != "promotion_failed" or not base:
        return ""
    try:
        _run_git(Path(rec["repo_root"]), "cat-file", "-e", f"{base}^{{tree}}")
    except (OSError, subprocess.CalledProcessError):
        return (f"Squid cannot read turn {rec['agent']}'s base commit {base[:12]} in {rec['repo_root']}. "
                "The checkout may have been replaced. Restore the original checkout before recovery, "
                "or inspect the saved turn and discard it only if its edits are unneeded.")
    return ""


def blocker_message(blockers: list[dict]) -> str:
    if any(b.get("status") == "git_identity_missing" for b in blockers):
        return "Git needs a name and email. Set user.name and user.email in the affected repository, then select Retry Sync."
    for blocker in blockers:
        if blocker.get("reason"):
            return blocker["reason"]
    return "worktree sync requires attention before starting another turn"


def _internal_commit_env() -> dict[str, str]:
    env = repository_git_env()
    # Hidden snapshots and integration merges must not inherit a partial identity.
    for role in ("AUTHOR", "COMMITTER"):
        env[f"GIT_{role}_NAME"] = "Squid"
        env[f"GIT_{role}_EMAIL"] = "squid@example.invalid"
    return env


def _snapshot_tree(repo_root: Path) -> str:
    fd, index_path = tempfile.mkstemp(prefix="squid-worktree-index-")
    os.close(fd)
    os.unlink(index_path)
    try:
        env = repository_git_env()
        env["GIT_INDEX_FILE"] = index_path
        _run_git(repo_root, "read-tree", "HEAD", env=env)
        _run_git(repo_root, "add", "-A", "--", ".", env=env)
        for rel in set(_linked_dir_rel_paths(repo_root)) | set(_external_dir_symlink_rel_paths(repo_root)):
            _run_git(repo_root, "rm", "-r", "--cached", "--ignore-unmatch", "--", rel, env=env, check=False)
        return _run_git(repo_root, "write-tree", env=env).stdout.strip()
    finally:
        try:
            os.unlink(index_path)
        except FileNotFoundError:
            pass


def _materialize_tree(repo_root: Path, commit: str, dest: Path) -> None:
    """
    Materialize commit's tree content into dest as plain files. Git's
    detached worktree checkout is used as the fast file population primitive,
    then the .git linkage is removed and the source repo's worktree registry
    is pruned before the path is returned to an agent.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    result = _run_git(
        repo_root, "worktree", "add", "--detach", str(dest), commit, check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"failed to create temporary worktree {dest}: {result.stderr.strip()}")

    git_link = dest / ".git"
    try:
        git_link.unlink()
        prune = _run_git(repo_root, "worktree", "prune", check=False)
        if prune.returncode != 0:
            raise RuntimeError(f"failed to prune temporary worktree registry: {prune.stderr.strip()}")
    except Exception:
        _run_git(repo_root, "worktree", "remove", "--force", str(dest), check=False)
        shutil.rmtree(dest, ignore_errors=True)
        raise


def _snapshot_dir(repo_root: Path, work_tree: Path, base_commit: Optional[str]) -> str:
    """Snapshot an isolated directory using its original tracked paths.

    Seed from the recorded base so tracked paths still count even if ignored,
    and changes to the backing checkout's HEAD stay out of the snapshot.
    """
    fd, index_path = tempfile.mkstemp(prefix="squid-worktree-index-")
    os.close(fd)
    os.unlink(index_path)
    try:
        env = repository_git_env()
        env["GIT_INDEX_FILE"] = index_path
        env["GIT_WORK_TREE"] = str(work_tree)
        if base_commit is not None:
            _run_git(repo_root, "read-tree", base_commit, env=env)
        _run_git(repo_root, "add", "-A", "--", ".", env=env)
        for rel in set(_linked_dir_rel_paths(repo_root)) | set(_external_dir_symlink_rel_paths(work_tree)):
            _run_git(repo_root, "rm", "-r", "--cached", "--ignore-unmatch", "--", rel, env=env, check=False)
        return _run_git(repo_root, "write-tree", env=env).stdout.strip()
    finally:
        try:
            os.unlink(index_path)
        except FileNotFoundError:
            pass


def _linked_dir_rel_paths(repo_root: Path) -> list[Path]:
    rels = set(_configured_dependency_rel_paths(repo_root))
    if config.WORKTREE_AUTO_LINK_IGNORED_DIRS:
        rels.update(_ignored_dir_rel_paths(repo_root))
    return sorted(rels)


def _external_dir_symlink_rel_paths(repo_root: Path) -> list[Path]:
    """Find stale dependency symlinks that should never enter snapshot trees."""
    root = repo_root.resolve()
    root_depth = str(root).count(os.sep)
    rels: list[Path] = []
    for dirpath, dirnames, _files in os.walk(root, followlinks=False):
        depth = str(dirpath).count(os.sep) - root_depth
        if depth >= _DEPENDENCY_SCAN_MAX_DEPTH:
            dirnames.clear()
            continue
        for dirname in list(dirnames):
            path = Path(dirpath) / dirname
            if not path.is_symlink():
                continue
            dirnames.remove(dirname)
            try:
                target = path.resolve(strict=True)
            except OSError:
                continue
            if target.is_dir():
                try:
                    target.relative_to(root)
                except ValueError:
                    rels.append(path.relative_to(root))
    return rels


def _configured_dependency_rel_paths(repo_root: Path) -> list[Path]:
    names = set(config.DEPENDENCY_DIRS)
    root_depth = str(repo_root).count(os.sep)
    rels: list[Path] = []
    for dirpath, dirnames, _files in os.walk(repo_root):
        if ".git" in dirnames:
            dirnames.remove(".git")
        depth = str(dirpath).count(os.sep) - root_depth
        if depth >= _DEPENDENCY_SCAN_MAX_DEPTH:
            dirnames.clear()
            continue
        matched = [d for d in dirnames if d in names]
        for d in matched:
            dirnames.remove(d)
            rel = (Path(dirpath) / d).relative_to(repo_root)
            if _should_link_dir(rel):
                rels.append(rel)
    return rels


def _ignored_dir_rel_paths(repo_root: Path) -> list[Path]:
    result = _run_git(
        repo_root,
        "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory",
        check=False,
    )
    if result.returncode != 0:
        return []

    rels: list[Path] = []
    for raw in result.stdout.split("\0"):
        if not raw:
            continue
        rel = Path(raw.rstrip("/"))
        if (
            (repo_root / rel).is_dir()
            and len(rel.parts) <= _DEPENDENCY_SCAN_MAX_DEPTH
            and _should_link_dir(rel)
            and _should_auto_link_ignored_dir(rel)
        ):
            rels.append(rel)
    return rels


def _should_auto_link_ignored_dir(rel: Path) -> bool:
    return rel.name in set(config.DEPENDENCY_DIRS)


def _should_link_dir(rel: Path) -> bool:
    return not any(part in _AUTO_LINK_DENY_DIR_NAMES for part in rel.parts)


def _commit_tree(repo_root: Path, tree: str, message: str, parents: Optional[list[str]] = None) -> str:
    args = ["commit-tree", tree]
    for parent in parents or []:
        if parent:
            args.extend(["-p", parent])
    args.extend(["-m", message])
    return _run_git(repo_root, *args, env=_internal_commit_env()).stdout.strip()


def _restore_tree(repo_root: Path, from_tree: str, to_tree: str) -> Optional[str]:
    """Best-effort rollback from from_tree back to to_tree. Returns an error if rollback fails."""
    if from_tree == to_tree:
        return None
    # Pass patch bytes through unchanged, including CRLF in hunk context.
    rollback_patch = _run_git(repo_root, "diff", "--binary", from_tree, to_tree, text=False).stdout
    if not rollback_patch:
        return None
    rollback = _run_git(repo_root, "apply", check=False, input=rollback_patch)
    if rollback.returncode != 0:
        return f"rollback failed (exit {rollback.returncode}, stderr: {rollback.stderr.strip()!r})"
    return None


@local_git_read
def repo_root_for(path: str) -> Optional[Path]:
    """Return the main git repo root for path, or None if not in a git repo."""
    try:
        p = Path(path).expanduser().resolve()
        out = _run_git(p, "rev-parse", "--show-toplevel").stdout.strip()
        return Path(out).resolve() if out else None
    except (OSError, subprocess.CalledProcessError):
        return None


def _session_key(topic: str, agent: str) -> str:
    raw = f"{topic}:{agent}"
    slug = re.sub(r"[^a-zA-Z0-9_-]", "-", f"{topic}-{agent}")[:30].strip("-")
    suffix = hashlib.md5(raw.encode()).hexdigest()[:6]
    return f"{slug}-{suffix}"


def branch_name(topic: str, agent: str) -> str:
    return f"sqd-{_session_key(topic, agent)}"


def base_ref_name(topic: str, agent: str) -> str:
    return f"refs/squid/worktrees/{_session_key(topic, agent)}/base"


def worktree_bucket(repo_root: Path) -> Path:
    """Directory shared by successive isolated turns for this backing repo."""
    return _WORKTREES_HOME / hashlib.md5(str(repo_root).encode()).hexdigest()[:8]


def worktree_path(repo_root: Path, topic: str, agent: str) -> Path:
    from .stats_db import get_worktrees

    wt = worktree_bucket(repo_root) / branch_name(topic, agent)
    suffix = Path(*wt.parts[-2:])
    # Pending syncs, conflict recovery and cleanup must survive a directory change.
    try:
        records = get_worktrees(topic, agent)
    except sqlite3.OperationalError as exc:
        if "no such table: worktrees" not in str(exc):
            raise
        records = []
    for record in records:
        if record["repo_root"] == str(repo_root):
            saved = Path(record["worktree_path"])
            if saved.is_absolute() and saved.parts[-2:] == suffix.parts:
                wt = saved
            break
    if wt.resolve().is_relative_to(repo_root.resolve()):
        raise ValueError("worktree.directory must be outside the code repository")
    return wt


def ensure_worktree(repo_root: Path, topic: str, agent: str) -> Path:
    """
    Get or create the isolated turn directory for (topic, agent). Returns its
    path. This is a plain directory with no .git of its own — nothing in it
    for an agent to `git branch`/`push`/`gh pr create` against, regardless of
    what name it tries (see ADR-0025, "Revised design").
    """
    from .task_workspaces import check_destination
    task = check_destination(repo_root, topic, agent)
    wt = worktree_path(repo_root, topic, agent)
    if wt.exists():
        return wt

    wt.parent.mkdir(parents=True, exist_ok=True)
    head = _run_git(repo_root, "rev-parse", "HEAD").stdout.strip()
    if config.WORKTREE_TRACK_DIRTY_CHANGES or task:
        seed_tree = _snapshot_tree(repo_root)
        base_commit = _commit_tree(repo_root, seed_tree, f"squid: hidden base for {topic}/{agent}", [head])
    else:
        base_commit = head
    _run_git(repo_root, "update-ref", base_ref_name(topic, agent), base_commit)
    _materialize_tree(repo_root, base_commit, wt)
    _link_dependency_dirs(repo_root, wt)
    _link_ignored_files(repo_root, wt)
    log.info("worktree created: %s (branchless, base=%s)", wt, base_commit[:12])
    return wt


def base_commit_for(repo_root: Path, topic: str, agent: str) -> Optional[str]:
    out = _run_git(repo_root, "rev-parse", "--verify", base_ref_name(topic, agent), check=False).stdout.strip()
    return out or None


def integration_worktree_path(repo_root: Path, topic: str, agent: str) -> Path:
    return worktree_path(repo_root, topic, agent).with_name(f"{branch_name(topic, agent)}-integration")


def remove_worktree(repo_root: Path, topic: str, agent: str) -> None:
    """
    Remove the turn directory and its hidden base ref. The turn directory is
    a plain directory (no .git), so this is a filesystem remove, not
    `git worktree remove`. The integration worktree used for conflict
    resolution is still a real, disposable, Squid-internal git worktree.
    """
    with _lock_for(repo_root):
        from .task_workspaces import check_destination
        check_destination(repo_root, topic, agent)
        wt = worktree_path(repo_root, topic, agent)
        integration_wt = integration_worktree_path(repo_root, topic, agent)
        _run_git(repo_root, "worktree", "remove", "--force", str(integration_wt), check=False)
        shutil.rmtree(wt, ignore_errors=True)
        _run_git(repo_root, "update-ref", "-d", base_ref_name(topic, agent), check=False)
        log.info("worktree removed: %s", wt)


def _build_commit_message(
    msg_id: Optional[int], request_text: Optional[str], response_text: Optional[str]
) -> str:
    subject = f"squid: turn {msg_id}" if msg_id else "squid: auto-commit"
    body_parts = []
    if request_text and request_text.strip():
        body_parts.append(f"Request:\n{request_text.strip()}")
    if response_text and response_text.strip():
        body_parts.append(f"Response:\n{response_text.strip()}")
    if not body_parts:
        return subject
    return subject + "\n\n" + "\n\n".join(body_parts)


def sync_after_turn(
    repo_root: Path, topic: str, agent: str, msg_id: Optional[int] = None,
    request_text: Optional[str] = None, response_text: Optional[str] = None,
    turn_tree: Optional[str] = None,
) -> list[str]:
    """
    Called at end of each turn: merge the turn's file tree with the current
    code root in an integration worktree, then promote the clean result back as
    ordinary local changes. Returns conflict file paths (empty = success).
    """
    del request_text, response_text
    from .task_workspaces import check_destination
    task = check_destination(repo_root, topic, agent)
    wt = worktree_path(repo_root, topic, agent)
    if not task and not wt.exists():
        if wt.parent.parent != _WORKTREES_HOME:
            raise FileNotFoundError(f"Previous worktree storage is unavailable: {wt}")
        return []

    with _lock_for(repo_root):
        check_destination(repo_root, topic, agent)
        integration_wt = integration_worktree_path(repo_root, topic, agent)
        if task:
            from .stats_db import get_worktrees
            if integration_wt.exists() or any(r['status'] in {'conflict', 'promotion_failed'} for r in get_worktrees(topic, agent)):
                raise RuntimeError('task conflict recovery requires retained integration worktree')
        if not wt.exists():
            return []
        base_commit = _base_commit_from_registry(repo_root, topic, agent) or base_commit_for(repo_root, topic, agent)
        if not base_commit:
            raise RuntimeError(f"missing base commit for worktree {wt}")
        # Verify the original base before copying even ignored files into the checkout.
        base_tree = _run_git(repo_root, "show", "--format=%T", "--no-patch", base_commit).stdout.strip()
        from .continuations import read_only
        git_only_turn = read_only(agent, durable=True)
        # Check before ANY promotion, including opted-in ignored files. Recovery
        # reaches this path even if the runner never reached its completion guard.
        if not git_only_turn:
            _promote_new_ignored_files(repo_root, wt)
        turn_tree = (_snapshot_dir(repo_root, wt, base_commit) if git_only_turn else
                     turn_tree or _snapshot_dir(repo_root, wt, base_commit))
        if git_only_turn:
            new_ignored_files = any(
                not (repo_root / rel).exists() and not (repo_root / rel).is_symlink()
                for rel in _ignored_file_rel_paths(repo_root, wt)
            )
            if turn_tree != base_tree or new_ignored_files:
                from .stats_db import mark_worktree_status
                mark_worktree_status(topic, agent, str(repo_root), 'promotion_failed')
                raise RuntimeError('Git-only continuation changed files; automatic promotion blocked.')
        if turn_tree == base_tree:
            return []
        if task:
            from .task_workspaces import require_review
            require_review(task['id'])

        current_tree = _snapshot_tree(repo_root)
        current_commit = _commit_tree(
            repo_root, current_tree, f"squid: hidden current for turn {msg_id}", [base_commit]
        )
        turn_commit = _commit_tree(
            repo_root, turn_tree, f"squid: hidden turn for turn {msg_id}", [base_commit]
        )
        if task:
            check_destination(repo_root, topic, agent)
        _run_git(repo_root, "worktree", "remove", "--force", str(integration_wt), check=False)
        result = _run_git(
            repo_root, "worktree", "add", "--detach", str(integration_wt), current_commit,
            check=False,
        )
        if result.returncode != 0:
            raise RuntimeError(f"failed to create integration worktree: {result.stderr.strip()}")

        keep_integration_wt = False
        try:
            if task:
                from .task_workspaces import save_integration
                save_integration(task, topic, agent, integration_wt, current_commit)
            # Git checks committer identity even for a no-commit merge.
            result = _run_git(
                integration_wt, "merge", "--no-commit", "--no-ff", turn_commit,
                check=False, env=_internal_commit_env(),
            )
            if result.returncode != 0:
                conflicts = [
                    f for f in (
                        _run_git(integration_wt, "diff", "--name-only", "--diff-filter=U", check=False)
                        .stdout.strip()
                        .splitlines()
                    )
                    if f
                ]
                if conflicts:
                    keep_integration_wt = True
                    log.warning("integration merge conflicts in %s: %s file(s)", repo_root, len(conflicts))
                    return conflicts
                # Task recovery retains its integration directory and has a separate workflow.
                if not task and any(marker in result.stderr.lower() for marker in (
                    "identity unknown", "unable to auto-detect email address",
                    "auto-detection is disabled", "empty ident name",
                )):
                    raise MissingGitIdentity(
                        "Set Git user.name and user.email in the repository, then select Retry Sync."
                    )
                raise RuntimeError(
                    f"git merge {turn_commit} failed in integration worktree without "
                    f"conflict markers (exit {result.returncode}, stderr: {result.stderr.strip()!r})"
                )

            merged_tree = _run_git(integration_wt, "write-tree").stdout.strip()
            check_destination(repo_root, topic, agent)
            if _snapshot_tree(repo_root) != current_tree:
                raise RuntimeError("code root changed during worktree promotion; retry on next cleanup")
            patch = _run_git(repo_root, "diff", "--binary", current_tree, merged_tree, text=False).stdout
            if patch:
                check = _run_git(repo_root, "apply", "--check", check=False, input=patch)
                if check.returncode != 0:
                    raise RuntimeError(
                        "promotion patch did not apply cleanly "
                        f"(exit {check.returncode}, stderr: {check.stderr.strip()!r})"
                    )
                applied = _run_git(repo_root, "apply", check=False, input=patch)
                if applied.returncode != 0:
                    after_failed_apply_tree = _snapshot_tree(repo_root)
                    rollback_error = _restore_tree(repo_root, after_failed_apply_tree, current_tree)
                    raise RuntimeError(
                        "promotion patch apply failed after clean check "
                        f"(exit {applied.returncode}, stderr: {applied.stderr.strip()!r}"
                        + (f", {rollback_error}" if rollback_error else ", rolled back partial changes")
                        + ")"
                    )
        except Exception:
            if task:
                keep_integration_wt = True
            raise
        finally:
            if not keep_integration_wt:
                _run_git(repo_root, "worktree", "remove", "--force", str(integration_wt), check=False)
    return []


class ConflictMarkersRemainError(RuntimeError):
    """Raised when previously-conflicted files still contain literal conflict-marker
    text at promotion time. `git add` clears git's own unmerged/stage tracking
    regardless of file content, so that check alone can't catch a no-op resolve —
    this scans the file text for the marker triplet before staging destroys the signal."""

    def __init__(self, files: list[str]):
        super().__init__("conflict markers still present: " + ", ".join(files))
        self.files = files


def _files_with_conflict_markers(integration_wt: Path, files: list[str]) -> list[str]:
    hits = []
    for rel in files:
        try:
            lines = (integration_wt / rel).read_text(errors="replace").split("\n")
        except OSError:
            continue
        start = sep = False
        for line in lines:
            if not start and line.startswith("<<<<<<< "):
                start = True
            elif start and not sep and line == "=======":
                sep = True
            elif start and sep and line.startswith(">>>>>>> "):
                hits.append(rel)
                break
    return hits


def promote_resolved_integration_worktree(repo_root: Path, topic: str, agent: str, force: bool = False) -> None:
    """
    Promote a manually resolved integration worktree after a conflict. The
    integration worktree's HEAD is the source tree at conflict time; its working
    tree/index is the user's resolution. Apply only that resolved delta onto
    the current source checkout, so newer source changes are preserved unless
    Git cannot apply the patch cleanly.

    Raises ConflictMarkersRemainError (rather than proceeding) if any file git
    still considers unmerged also still contains literal conflict-marker text,
    unless `force` is set.
    """
    from .task_workspaces import check_destination
    task = check_destination(repo_root, topic, agent)
    integration_wt = integration_worktree_path(repo_root, topic, agent)
    if not integration_wt.exists():
        raise RuntimeError(f"integration worktree not found: {integration_wt}")
    if task:
        from .task_workspaces import check_integration
        check_integration(task, topic, agent, integration_wt)

    with _lock_for(repo_root):
        pre_add_conflicts = [
            f for f in (
                _run_git(integration_wt, "diff", "--name-only", "--diff-filter=U", check=False)
                .stdout.strip()
                .splitlines()
            )
            if f
        ]
        if pre_add_conflicts and not force:
            still_marked = _files_with_conflict_markers(integration_wt, pre_add_conflicts)
            if still_marked:
                raise ConflictMarkersRemainError(still_marked)

        _run_git(integration_wt, "add", "-A")
        conflicts = [
            f for f in (
                _run_git(integration_wt, "diff", "--name-only", "--diff-filter=U", check=False)
                .stdout.strip()
                .splitlines()
            )
            if f
        ]
        if conflicts:
            raise RuntimeError("unresolved conflicts remain: " + ", ".join(conflicts))

        integration_base = _run_git(integration_wt, "rev-parse", "HEAD").stdout.strip()
        resolved_tree = _run_git(integration_wt, "write-tree").stdout.strip()
        check_destination(repo_root, topic, agent)
        current_tree = _snapshot_tree(repo_root)
        patch = _run_git(repo_root, "diff", "--binary", integration_base, resolved_tree, text=False).stdout
        if patch:
            check = _run_git(repo_root, "apply", "--check", check=False, input=patch)
            if check.returncode != 0:
                raise RuntimeError(
                    "resolved patch did not apply cleanly to current source "
                    f"(exit {check.returncode}, stderr: {check.stderr.strip()!r})"
                )
            applied = _run_git(repo_root, "apply", check=False, input=patch)
            if applied.returncode != 0:
                after_failed_apply_tree = _snapshot_tree(repo_root)
                rollback_error = _restore_tree(repo_root, after_failed_apply_tree, current_tree)
                raise RuntimeError(
                    "resolved patch apply failed after clean check "
                    f"(exit {applied.returncode}, stderr: {applied.stderr.strip()!r}"
                    + (f", {rollback_error}" if rollback_error else ", rolled back partial changes")
                    + ")"
                )

        if task:
            from .task_workspaces import require_review
            require_review(task['id'])
        remove_worktree(repo_root, topic, agent)


def integration_conflicts(repo_root: Path, topic: str, agent: str) -> list[str]:
    """Currently conflicted file paths in the integration worktree, if any."""
    integration_wt = integration_worktree_path(repo_root, topic, agent)
    if not integration_wt.exists():
        return []
    return [
        f for f in (
            _run_git(integration_wt, "diff", "--name-only", "--diff-filter=U", check=False)
            .stdout.strip()
            .splitlines()
        )
        if f
    ]


def conflict_context_summary(repo_root: Path, topic: str, agent: str, conflicts: list[str]) -> str:
    """`<merge_conflict>` block with each conflicted file's base/current/turn blob,
    read live from the integration worktree's merge stages (1/2/3) — the same
    three-way content the conflict markers in the working tree represent, given
    to a follow-up LLM turn as structured context instead of prose (ADR-0025,
    "Conflict resolution across turns")."""
    integration_wt = integration_worktree_path(repo_root, topic, agent)
    if not integration_wt.exists() or not conflicts:
        return ""

    def _stage(stage: int, path: str) -> Optional[str]:
        result = _run_git(integration_wt, "show", f":{stage}:{path}", check=False)
        return result.stdout if result.returncode == 0 else None

    sections = []
    for path in conflicts:
        base = _stage(1, path)
        current = _stage(2, path)
        turn = _stage(3, path)
        parts = [f'<file path="{path}">']
        parts.append("  <base>\n" + (base if base is not None else "(no common ancestor)") + "\n  </base>")
        parts.append("  <current_repository_state>\n" + (current if current is not None else "(deleted on this side)") + "\n  </current_repository_state>")
        parts.append("  <this_turns_changes>\n" + (turn if turn is not None else "(deleted on this side)") + "\n  </this_turns_changes>")
        parts.append("</file>")
        sections.append("\n".join(parts))

    return "<merge_conflict>\n" + "\n".join(sections) + "\n</merge_conflict>"


def _base_commit_from_registry(repo_root: Path, topic: str, agent: str) -> Optional[str]:
    try:
        from .stats_db import get_worktrees

        for rec in get_worktrees(topic, agent):
            if Path(rec["repo_root"]).resolve() == repo_root.resolve():
                return rec.get("base_commit")
    except Exception:
        log.debug("base commit registry lookup failed topic=%s agent=%s", topic, agent, exc_info=True)
    return None


def _seconds_since(iso_ts: str) -> float:
    dt = datetime.strptime(iso_ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - dt).total_seconds()


def _settle_record(topic: str, rec: dict, *, admission: bool) -> tuple[str, list[str]]:
    """Serialize competing sweeps and admissions through the registry update."""
    from .stats_db import delete_worktree, get_worktrees, mark_worktree_status

    root, key = rec["repo_root"], rec["agent"]
    repo = Path(root)
    with _lock_for(repo):
        current = next((row for row in get_worktrees(topic, key) if row["repo_root"] == root), None)
        if current is None:
            return "removed", []
        status = current.get("status") or "pending"
        if status in {"conflict", "git_identity_missing", "promotion_failed", "discarded", "resolved"}:
            return status, []
        if admission and status == "synced":
            return status, []
        if (not admission or status == "active") and _seconds_since(current["last_used_at"]) < _CLEANUP_GRACE_SECONDS:
            return status, []
        try:
            conflicts = [] if status == "synced" else sync_after_turn(repo, topic, key, None)
            if conflicts:
                mark_worktree_status(topic, key, root, "conflict")
                return "conflict", conflicts
            remove_worktree(repo, topic, key)
            delete_worktree(topic, key, root)
            return "removed", []
        except Exception as exc:
            status = sync_failure_status(exc)
            mark_worktree_status(topic, key, root, status)
            log.exception("worktree settlement failed for %s topic=%s key=%s", root, topic, key)
            return status, []


async def cleanup_worktrees(topic: str) -> dict[str, list[str]]:
    """
    Best-effort sweep: sync and remove worktrees left over from finished turns.
    Called at the start of each new turn dispatch (see TopicDispatcher.dispatch)
    and at session close (clear / session-delete). Never blocks turn
    admission — callers should treat failures as non-fatal.

    Skips worktrees whose turn is still running (registered msg_id), and ones
    touched too recently to safely assume a background process they spawned
    has wound down. Worktrees with unresolved merge conflicts are kept alive.
    """
    from .runners import get_active_msg_ids
    from .stats_db import get_all_worktrees_for_topic

    records = await asyncio.to_thread(get_all_worktrees_for_topic, topic)
    conflicts: dict[str, list[str]] = {}

    for rec in records:
        wt_key = rec["agent"]
        if rec.get("status") in {"conflict", "git_identity_missing", "promotion_failed", "discarded", "resolved"}:
            log.debug(
                "worktree skip — requires manual attention: topic=%s key=%s status=%s",
                topic, wt_key, rec.get("status"),
            )
            continue
        try:
            if int(wt_key) in get_active_msg_ids():
                log.debug("worktree skip — turn still active: topic=%s key=%s", topic, wt_key)
                continue
        except (ValueError, TypeError):
            pass  # non-numeric wt_key: pre-dates per-turn keying, treat as orphan
        if _seconds_since(rec["last_used_at"]) < _CLEANUP_GRACE_SECONDS:
            continue
        _, files = await asyncio.to_thread(_settle_record, topic, rec, admission=False)
        if files:
            conflicts[rec["repo_root"]] = files

    return conflicts


async def settle_worktrees_before_turn(topic: str, repo_roots: list[Path]) -> list[dict]:
    """
    Admission-time settlement for worktrees that can affect the next turn's
    base. Unlike cleanup_worktrees(), this is strict and has no grace period:
    a new same-topic/same-repo turn must not be materialized from source while
    an older isolated turn is still pending promotion.

    Returns blockers that require user-visible attention. Cleanly synced
    pending worktrees are removed from the registry before this returns.
    """
    from .runners import get_active_msg_ids
    from .stats_db import get_all_worktrees_for_topic

    wanted = {str(p.resolve()) for p in repo_roots}
    if not wanted:
        return []

    blockers: list[dict] = []
    records = await asyncio.to_thread(get_all_worktrees_for_topic, topic)
    for rec in records:
        repo_root = Path(rec["repo_root"])
        repo_key = str(repo_root.resolve())
        if repo_key not in wanted:
            continue

        wt_key = rec["agent"]
        status = rec.get("status") or "pending"
        blocker = {
            "repo_root": rec.get("repo_root"),
            "worktree_path": rec.get("worktree_path"),
            "integration_worktree_path": rec.get("integration_worktree_path"),
            "status": status,
            "msg_id": wt_key,
        }

        try:
            if int(wt_key) in get_active_msg_ids():
                continue
        except (ValueError, TypeError):
            pass

        if status == "active" and _seconds_since(rec["last_used_at"]) < _CLEANUP_GRACE_SECONDS:
            log.debug(
                "worktree admission skip — recently touched unfinished turn: topic=%s key=%s status=%s",
                topic, wt_key, status,
            )
            continue

        # A retry or discard may have cleared a blocker since the topic scan.
        # Confirm it under the same lock used for settlement.
        if status in {"synced", "discarded", "resolved"}:
            continue

        status, files = await asyncio.to_thread(_settle_record, topic, rec, admission=True)
        if status in {"conflict", "git_identity_missing", "promotion_failed"}:
            blocker["status"] = status
            if reason := await asyncio.to_thread(base_failure_reason, dict(rec, status=status)):
                blocker["reason"] = reason
            if files:
                blocker["conflicts"] = files
            blockers.append(blocker)

    return blockers


def map_to_worktree(path: str, worktree_map: dict[Path, Path]) -> Optional[str]:
    """Remap an absolute path to its equivalent inside a worktree."""
    p = Path(path).expanduser().resolve()
    for repo_root, wt_path in worktree_map.items():
        try:
            rel = p.relative_to(repo_root)
            return str(wt_path / rel)
        except ValueError:
            continue
    return None
