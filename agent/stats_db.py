"""
stats_db.py — SQLite for stats, chat history, agents, and topics.
"""
import logging
from contextlib import contextmanager
import sqlite3
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Optional

from .config import SQUID_HOME, WORKTREE_DIRECTORY
from .harnesses import SUPPORTED_HARNESSES, default_provider_for, is_installed
from .resolve import agent_ref_for_storage, split_agent_ref

# Fresh-install seed models, keyed by harness — only where the harness's CLI
# default isn't the model we want new users to land on. Pi's own CLI default
# (nvidia/nemotron-3-ultra-550b-a55b) works, but deepseek-ai/deepseek-v4-pro
# is the strongest free model NVIDIA NIM currently hosts. OpenCode's CLI
# default is not stable enough for a durable seed, so pin its current free
# default explicitly too.
_SEED_DEFAULT_MODEL_BY_HARNESS: dict[str, str] = {
    "opencode": "opencode/big-pickle",
    "pi": "deepseek-ai/deepseek-v4-pro",
}
_SEED_DEFAULT_PROVIDER_BY_HARNESS: dict[str, str] = {
    "opencode": "opencode",
    "pi": "nvidia",
}
_RETIRED_OPENCODE_MODELS: dict[str, str] = {
    "big-pickle": "opencode/big-pickle",
    "deepseek-v4-flash-free": "opencode/big-pickle",
    "opencode/deepseek-v4-flash-free": "opencode/big-pickle",
}

# Reviewer-persona agents, one per harness — cwd points at the shared
# roles/review/AGENTS.md persona (roles/review/claude/ for claudecode, since
# Claude Code reads CLAUDE.md rather than AGENTS.md).
_REVIEW_AGENT_HARNESS: dict[str, str] = {
    "clarev": "claudecode",
    "codrev": "codex",
    "operev": "opencode",
    "pirev": "pi",
    "currev": "cursor",
}

# Store database in ~/.squid/ so it persists across installs/updates.
# Override with SQUID_DB_PATH env var (e.g. for containers).
_DB_PATH = Path(os.environ.get("SQUID_DB_PATH", Path.home() / ".squid" / "squid.db"))
# Recognize historical turn directories even after worktree.directory changes.
_TURN_DIRECTORY = r"[a-f0-9]{8}/sqd-[\w-]*-[a-f0-9]{6}(?:-integration)?"
_SQUID_WORKTREE_PATH_RE = re.compile(
    rf"(?:{re.escape(str(WORKTREE_DIRECTORY))}/{_TURN_DIRECTORY}"
    rf"|(?:~|/[^`'\"<>\s]*)/(?:\.squid/worktrees/[^`'\"<>\s),]+|{_TURN_DIRECTORY}))"
    r"(?:/[^`'\"<>\s),]*)?"
)


def is_squid_worktree_path(value: object) -> bool:
    return isinstance(value, str) and bool(
        re.search(r"(^|/)\.squid/worktrees/", value)
        or re.search(rf"/{_TURN_DIRECTORY}(?:/|$)", value)
    )


_CHANGED_FILES_BLOCK_RE = re.compile(r"\n*Changed files from this response:\n<changed_files>.*?</changed_files>", re.DOTALL)
_realtime_commit_listener: Optional[Callable[[int], None]] = None
try:
    _DB_PATH.parent.mkdir(parents=True, exist_ok=True)
except Exception:
    pass

_TABLES = [
    """CREATE TABLE IF NOT EXISTS session_stats (
        session_id           TEXT PRIMARY KEY,
        topic                TEXT,
        agent                TEXT,
        harness              TEXT,
        provider             TEXT,
        model                TEXT,
        cwd                  TEXT,
        input_tokens         INTEGER,
        output_tokens        INTEGER,
        cache_read_tokens    INTEGER,
        cache_write_tokens   INTEGER,
        history_input_tokens INTEGER DEFAULT 0,
        cost_usd             REAL,
        duration_ms          INTEGER,
        quota_before         REAL,
        quota_after          REAL,
        adhoc                INTEGER DEFAULT 0,
        lookback             INTEGER DEFAULT 0,
        created_at           TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )""",
    """CREATE TABLE IF NOT EXISTS agents (
        name       TEXT PRIMARY KEY,
        harness    TEXT,
        provider   TEXT,
        model      TEXT,
        effort     TEXT,
        cwd        TEXT,
        timeout    INTEGER,
        home_mode  TEXT NOT NULL DEFAULT 'user_home',
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )""",
    """CREATE TABLE IF NOT EXISTS topics (
        topic              TEXT NOT NULL,
        agent              TEXT NOT NULL DEFAULT '',
        sticky_agent       TEXT,
        sticky_adhoc       INTEGER DEFAULT 0,
        last_prompt        TEXT,
        last_adhoc_prompt  TEXT,
        last_at            TEXT,
        last_session_at    TEXT,
        last_adhoc_at      TEXT,
        last_model         TEXT,
        last_harness       TEXT,
        last_provider      TEXT,
        hidden             INTEGER DEFAULT 0,
        created_at         TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (topic, agent)
    )""",
    """CREATE TABLE IF NOT EXISTS chat_messages (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        topic       TEXT NOT NULL DEFAULT 'default',
        agent       TEXT,
        session_id  TEXT,
        role        TEXT NOT NULL,
        source      TEXT NOT NULL DEFAULT 'human',
        content     TEXT,
        reply_to    INTEGER REFERENCES chat_messages(id),
        status      TEXT NOT NULL DEFAULT 'pending',
        adhoc       INTEGER DEFAULT 0,
        context     TEXT,
        status_raw  TEXT,
        flow_run_id TEXT,
        flow_step_id TEXT,
        flow_route  TEXT,
        session_turn_index INTEGER,
        lookback    INTEGER DEFAULT 0,
        quota_delta  REAL,
        quota_before REAL,
        quota_after  REAL,
        completed_at TEXT,
        created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )""",
    """CREATE INDEX IF NOT EXISTS idx_chat_messages_user_id
       ON chat_messages(id) WHERE role = 'user'""",
    """CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_role_id
       ON chat_messages(reply_to, role, id)""",
    """CREATE TABLE IF NOT EXISTS id_counters (
        namespace TEXT PRIMARY KEY,
        next_id   INTEGER NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS topic_sessions (
        topic       TEXT NOT NULL,
        agent       TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        cwd         TEXT NOT NULL,
        runtime_fingerprint TEXT,
        created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (topic, agent)
    )""",
    """CREATE TABLE IF NOT EXISTS peer_agents (
        name TEXT PRIMARY KEY REFERENCES agents(name) ON DELETE CASCADE,
        uid TEXT UNIQUE NOT NULL, legacy_lane INTEGER NOT NULL DEFAULT 0
    )""",
    """CREATE TRIGGER IF NOT EXISTS peer_agent_created AFTER INSERT ON agents
       BEGIN
           INSERT INTO peer_agents(name,uid) VALUES(NEW.name,lower(hex(randomblob(16))));
       END""",
    """CREATE TABLE IF NOT EXISTS peer_identity (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS peer_desktop_profiles (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        profile TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS remote_replay (
        epoch TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
        PRIMARY KEY(epoch,id), FOREIGN KEY(epoch,id) REFERENCES remote_conversations(epoch,id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS remote_conversations (
        epoch TEXT NOT NULL, id TEXT NOT NULL, principal TEXT NOT NULL,
        endpoint TEXT NOT NULL, agent_uid TEXT NOT NULL, topic TEXT NOT NULL,
        remote_topic TEXT NOT NULL, PRIMARY KEY(epoch,id),
        UNIQUE(principal,agent_uid,topic)
    )""",
    """CREATE TABLE IF NOT EXISTS peer_lane_labels (
        lane TEXT PRIMARY KEY, display_topic TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS peer_conversations (
        id TEXT PRIMARY KEY, peer TEXT NOT NULL, origin_epoch TEXT NOT NULL,
        origin_topic TEXT NOT NULL, agent TEXT NOT NULL, agent_uid TEXT NOT NULL,
        topic TEXT UNIQUE NOT NULL,
        UNIQUE(peer, origin_epoch, origin_topic, agent_uid)
    )""",
    """CREATE TABLE IF NOT EXISTS peer_conversation_turns (
        position INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES peer_conversations(id),
        msg_id INTEGER UNIQUE NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE
    )""",
    """CREATE INDEX IF NOT EXISTS peer_conversation_order
       ON peer_conversation_turns(conversation_id, position)""",
    """CREATE TABLE IF NOT EXISTS peer_requests (
        peer TEXT, request_id TEXT, digest TEXT NOT NULL, msg_id INTEGER,
        PRIMARY KEY(peer, request_id)
    )""",
    """CREATE TABLE IF NOT EXISTS peer_sequence_grants (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        name TEXT, digest TEXT, provider TEXT NOT NULL, flow_pin TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS peer_execution (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        profile TEXT NOT NULL
    )""",
    """CREATE INDEX IF NOT EXISTS peer_request_message ON peer_requests(msg_id)""",
    """CREATE TABLE IF NOT EXISTS peer_usage (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        seq INTEGER, payload TEXT, created_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS remote_progress (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        cursor INTEGER NOT NULL, account TEXT, local_provider TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS remote_turns (
        msg_id INTEGER PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL, principal TEXT NOT NULL, payload TEXT NOT NULL,
        remote_id INTEGER, epoch TEXT, cancel INTEGER NOT NULL DEFAULT 0
    )""",
    """CREATE TABLE IF NOT EXISTS remote_schedules (
        msg_id INTEGER PRIMARY KEY REFERENCES remote_turns(msg_id) ON DELETE CASCADE,
        run_at REAL NOT NULL, prompt TEXT NOT NULL, total INTEGER NOT NULL,
        cancel INTEGER NOT NULL DEFAULT 0
    )""",
    """CREATE INDEX IF NOT EXISTS remote_execution_lookup ON remote_turns(epoch,remote_id)""",
    """CREATE TABLE IF NOT EXISTS run_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id     INTEGER NOT NULL,
        seq        INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload    TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        UNIQUE(msg_id, seq)
    )""",
    """CREATE TABLE IF NOT EXISTS favorite_files (
        path TEXT PRIMARY KEY NOT NULL,
        is_dir INTEGER NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS composer_history (
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        hidden INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kind, key)
    )""",
    """CREATE TABLE IF NOT EXISTS composer_history_submissions (
        submission_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )""",
    """CREATE TABLE IF NOT EXISTS realtime_events (
        event_id   INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        topic      TEXT,
        agent      TEXT,
        msg_id     INTEGER,
        run_seq    INTEGER,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )""",
    """CREATE INDEX IF NOT EXISTS idx_realtime_events_scope
       ON realtime_events(topic, agent, event_id)""",
    """CREATE TABLE IF NOT EXISTS flow_runs (
        flow_run_id           TEXT PRIMARY KEY,
        route                 TEXT NOT NULL,
        original_prompt_msg_id INTEGER,
        execution_mode        TEXT NOT NULL DEFAULT 'shadow'
                              CHECK(execution_mode IN ('shadow', 'durable')),
        status                TEXT NOT NULL DEFAULT 'scheduled'
                              CHECK(status IN ('scheduled', 'running', 'completed', 'failed', 'cancelled')),
        error                 TEXT,
        cancellation_reason   TEXT,
        created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        started_at            TEXT,
        completed_at          TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS flow_steps (
        step_id          TEXT NOT NULL,
        flow_run_id      TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE CASCADE,
        branch_index     INTEGER NOT NULL DEFAULT 0,
        leg              TEXT NOT NULL,
        repeat_index     INTEGER NOT NULL DEFAULT 0,
        dependencies     TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(dependencies)),
        topic            TEXT NOT NULL,
        agent            TEXT NOT NULL,
        fresh            INTEGER NOT NULL DEFAULT 0 CHECK(fresh IN (0, 1)),
        status           TEXT NOT NULL DEFAULT 'pending'
                         CHECK(status IN ('pending', 'scheduled', 'claimed', 'running', 'done', 'error', 'cancelled')),
        delay_seconds    INTEGER NOT NULL DEFAULT 0 CHECK(delay_seconds >= 0),
        due_at           TEXT,
        dispatch_key     TEXT NOT NULL,
        claimed_at       TEXT,
        attempt          INTEGER NOT NULL DEFAULT 0,
        user_msg_id      INTEGER,
        assistant_msg_id INTEGER,
        error            TEXT,
        created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        started_at       TEXT,
        completed_at     TEXT,
        updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(flow_run_id, step_id),
        UNIQUE(flow_run_id, dispatch_key)
    )""",
    """CREATE TABLE IF NOT EXISTS realtime_requests (
        principal   TEXT NOT NULL,
        request_id  TEXT NOT NULL,
        request_type TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result      TEXT NOT NULL,
        created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (principal, request_id)
    )""",
    """CREATE TABLE IF NOT EXISTS git_diff_reverts (
        msg_id      INTEGER NOT NULL,
        repo        TEXT NOT NULL,
        file_path   TEXT NOT NULL,
        reverted_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (msg_id, repo, file_path)
    )""",
    """CREATE TABLE IF NOT EXISTS file_edit_history (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        file_path   TEXT NOT NULL,
        before      TEXT NOT NULL,
        after       TEXT NOT NULL,
        edited_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )""",
    "CREATE INDEX IF NOT EXISTS idx_file_edit_history_path ON file_edit_history (file_path, id DESC)",
    """CREATE TABLE IF NOT EXISTS message_annotations (
        msg_id     INTEGER NOT NULL,
        kind       TEXT NOT NULL,
        payload    TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (msg_id, kind)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_message_annotations_kind ON message_annotations (kind, created_at DESC)",
    """CREATE TABLE IF NOT EXISTS worktrees (
        topic           TEXT NOT NULL,
        agent           TEXT NOT NULL,
        repo_root       TEXT NOT NULL,
        worktree_path   TEXT NOT NULL,
        branch_name     TEXT NOT NULL,
        base_commit     TEXT,
        integration_worktree_path TEXT,
        status          TEXT NOT NULL DEFAULT 'pending',
        created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        last_used_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (topic, agent, repo_root)
    )""",
    """CREATE TABLE IF NOT EXISTS stats_filter_presets (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        state_json    TEXT NOT NULL,
        is_default    INTEGER NOT NULL DEFAULT 0,
        display_order INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )""",
    """CREATE UNIQUE INDEX IF NOT EXISTS idx_stats_filter_presets_one_default
       ON stats_filter_presets(is_default)
       WHERE is_default = 1""",
    # FTS5 index — standalone table (not external-content). See ADR-0021.
    # Trigger fires on the status='done' update (final content), not the first
    # partial-content save, so the index always holds the complete response.
    "DROP TRIGGER IF EXISTS messages_fts_sync",
    """CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content, tokenize='unicode61'
    )""",
    """CREATE TRIGGER IF NOT EXISTS messages_fts_sync
       AFTER UPDATE OF content ON chat_messages
       WHEN NEW.role = 'assistant' AND NEW.content IS NOT NULL AND NEW.status = 'done'
       BEGIN
           DELETE FROM messages_fts WHERE rowid = NEW.id;
           INSERT INTO messages_fts(rowid, content) VALUES (NEW.id, NEW.content);
       END""",
    """CREATE VIRTUAL TABLE IF NOT EXISTS prompts_fts USING fts5(
        content, tokenize='unicode61'
    )""",
    """CREATE TRIGGER IF NOT EXISTS prompts_fts_sync
       AFTER INSERT ON chat_messages
       WHEN NEW.role = 'user' AND NEW.content IS NOT NULL
       BEGIN
           INSERT INTO prompts_fts(rowid, content) VALUES (NEW.id, NEW.content);
       END""",
]

def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


@contextmanager
def database_lifetime():
    """Keep WAL open between operations without holding a read transaction.

    SQLite checkpoints and removes the WAL when its last connection closes.
    The server owns this idle connection; operation connections still close
    promptly, and normal checkpointing remains enabled.
    """
    conn = _connect()
    try:
        # Attach to the database now, rather than on the first later query.
        conn.execute("PRAGMA schema_version").fetchone()
        yield
    finally:
        conn.close()


@contextmanager
def _connection():
    """Commit or roll back a short-lived connection, then always close it."""
    conn = _connect()
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def get_usage_stats() -> dict:
    """Return total prompts and first-seen date from chat history."""
    try:
        with _connection() as db:
            total = db.execute(
                "SELECT COUNT(*) FROM chat_messages WHERE role = 'user'"
            ).fetchone()[0]
            first = db.execute(
                "SELECT MIN(created_at) FROM chat_messages"
            ).fetchone()[0]
        return {"total_prompts": total, "first_seen": first}
    except Exception:
        return {"total_prompts": 0, "first_seen": None}


def _runtime_ref_expr(harness_col: str = "harness", provider_col: str = "provider") -> str:
    return (
        f"CASE WHEN {harness_col} IS NULL THEN NULL "
        f"WHEN {provider_col} IS NULL OR {provider_col} = '' THEN {harness_col} "
        f"ELSE {harness_col} || ':' || {provider_col} END"
    )


def _stats_agent_expr(prefix: str = "") -> str:
    return f"COALESCE({prefix}agent, {_runtime_ref_expr(prefix + 'harness', prefix + 'provider')}, 'unknown')"


def _with_backend(item: dict, *, harness_key: str = "harness", provider_key: str = "provider", output_key: str = "backend") -> dict:
    item[output_key] = agent_ref_for_storage(item[harness_key], item.get(provider_key)) if item.get(harness_key) else None
    return item


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table,),
    ).fetchone()
    return row is not None


def _migrate_message_annotations_schema(conn: sqlite3.Connection) -> None:
    columns = _table_columns(conn, "message_annotations")
    target = {"msg_id", "kind", "payload", "created_at", "updated_at"}
    if columns <= target:
        return
    conn.execute(
        """CREATE TABLE message_annotations_new (
            msg_id     INTEGER NOT NULL,
            kind       TEXT NOT NULL,
            payload    TEXT,
            created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
            updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
            PRIMARY KEY (msg_id, kind)
        )"""
    )
    conn.execute(
        """INSERT OR REPLACE INTO message_annotations_new
           (msg_id, kind, payload, created_at, updated_at)
           SELECT msg_id, kind, COALESCE(payload, '{}'), created_at, updated_at
           FROM message_annotations"""
    )
    conn.execute("DROP TABLE message_annotations")
    conn.execute("ALTER TABLE message_annotations_new RENAME TO message_annotations")


def _migrate_bookmarks_to_annotations(conn: sqlite3.Connection) -> None:
    if not _table_exists(conn, "bookmarks"):
        return
    conn.execute(
        """INSERT OR IGNORE INTO message_annotations
           (msg_id, kind, payload, created_at, updated_at)
           SELECT msg_id, 'bookmark', '{}', saved_at, saved_at
           FROM bookmarks"""
    )
    conn.execute("DROP TABLE bookmarks")


def _migrate_flow_steps_run_scoped_identity(conn: sqlite3.Connection) -> None:
    # This migration targets the one previously used development schema. It
    # also tolerates older subsets of these columns (new columns take their
    # defaults), but intentionally fails rather than discarding unknown data.
    columns = {row["name"]: row for row in conn.execute("PRAGMA table_info(flow_steps)")}
    if columns["flow_run_id"]["pk"] == 1 and columns["step_id"]["pk"] == 2:
        return
    conn.execute(
        """CREATE TABLE flow_steps_new (
            step_id TEXT NOT NULL,
            flow_run_id TEXT NOT NULL REFERENCES flow_runs(flow_run_id) ON DELETE CASCADE,
            branch_index INTEGER NOT NULL DEFAULT 0,
            leg TEXT NOT NULL,
            repeat_index INTEGER NOT NULL DEFAULT 0,
            dependencies TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(dependencies)),
            topic TEXT NOT NULL,
            agent TEXT NOT NULL,
            fresh INTEGER NOT NULL DEFAULT 0 CHECK(fresh IN (0, 1)),
            status TEXT NOT NULL DEFAULT 'pending'
                   CHECK(status IN ('pending', 'scheduled', 'claimed', 'running', 'done', 'error', 'cancelled')),
            delay_seconds INTEGER NOT NULL DEFAULT 0 CHECK(delay_seconds >= 0),
            due_at TEXT,
            dispatch_key TEXT NOT NULL,
            peer_revision TEXT,
            claimed_at TEXT,
            attempt INTEGER NOT NULL DEFAULT 0,
            user_msg_id INTEGER,
            assistant_msg_id INTEGER,
            error TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            started_at TEXT,
            completed_at TEXT,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            PRIMARY KEY(flow_run_id, step_id),
            UNIQUE(flow_run_id, dispatch_key)
        )"""
    )
    names = ", ".join(columns)
    conn.execute(f"INSERT INTO flow_steps_new ({names}) SELECT {names} FROM flow_steps")
    conn.execute("DROP TABLE flow_steps")
    conn.execute("ALTER TABLE flow_steps_new RENAME TO flow_steps")


def allocate_id(namespace: str) -> str:
    namespace = (namespace or "").strip()
    if not namespace:
        raise ValueError("namespace is required")
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT OR IGNORE INTO id_counters (namespace, next_id) VALUES (?, 1)",
            (namespace,),
        )
        row = conn.execute(
            "SELECT next_id FROM id_counters WHERE namespace = ?",
            (namespace,),
        ).fetchone()
        next_id = int(row["next_id"])
        conn.execute(
            "UPDATE id_counters SET next_id = ? WHERE namespace = ?",
            (next_id + 1, namespace),
        )
        conn.commit()
        return str(next_id)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ── durable Squid Flow execution ─────────────────────────────────────────────

_FLOW_STEP_STATUSES = frozenset({"pending", "scheduled", "claimed", "running", "done", "error", "cancelled"})
_FLOW_TERMINAL_STEP_STATUSES = frozenset({"done", "error", "cancelled"})
_FLOW_STEP_TRANSITIONS = {
    "pending": frozenset({"claimed", "cancelled"}),
    "scheduled": frozenset({"claimed", "cancelled"}),
    "claimed": frozenset({"pending", "scheduled", "running", "done", "error", "cancelled"}),
    "running": frozenset({"done", "error", "cancelled"}),
    "done": frozenset(),
    "error": frozenset(),
    "cancelled": frozenset(),
}
_FLOW_CLAIMABLE_STEP_STATUSES = tuple(sorted(
    status for status, targets in _FLOW_STEP_TRANSITIONS.items() if "claimed" in targets
))
_FLOW_CLAIMABLE_STATUS_SQL = ",".join("?" for _ in _FLOW_CLAIMABLE_STEP_STATUSES)
_FLOW_DEPENDENCIES_DONE_SQL = """NOT EXISTS (
    SELECT 1 FROM json_each(s.dependencies) dependency
    LEFT JOIN flow_steps required
      ON required.flow_run_id=s.flow_run_id
     AND required.step_id=dependency.value
    WHERE required.step_id IS NULL OR required.status<>'done'
)"""


def _flow_step_dict(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["dependencies"] = json.loads(item["dependencies"])
    item["fresh"] = bool(item["fresh"])
    return item


def _flow_timestamp(value: str, field: str) -> str:
    """Normalize scheduler timestamps so SQLite text ordering is chronological."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be an ISO-8601 UTC timestamp")
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{field} must be an ISO-8601 UTC timestamp") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"{field} must include a timezone")
    return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _validate_flow_plan(steps: list[dict]) -> dict[str, list[str]]:
    normalized_step_ids = [
        "" if step.get("step_id") is None else str(step["step_id"])
        for step in steps
    ]
    step_ids = set(normalized_step_ids)
    if "" in step_ids or len(step_ids) != len(steps):
        raise ValueError("step_id values must be non-empty and unique")
    dependency_map = {}
    for step in steps:
        step_id = str(step["step_id"])
        for field in ("topic", "agent"):
            value = step.get(field)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"flow step {field} must be a non-empty string")
        dependencies = [str(value) for value in step.get("dependencies", [])]
        if len(set(dependencies)) != len(dependencies):
            raise ValueError("step dependencies must not contain duplicates")
        if any(value not in step_ids for value in dependencies):
            raise ValueError("step dependencies must refer to steps in the same run")
        dependency_map[step_id] = dependencies
        status = step.get("status", "scheduled" if step.get("due_at") else "pending")
        if status not in ("pending", "scheduled"):
            raise ValueError("new flow steps must be pending or scheduled")

    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(step_id: str) -> None:
        if step_id in visiting:
            raise ValueError("flow step dependencies must be acyclic")
        if step_id in visited:
            return
        visiting.add(step_id)
        for dependency in dependency_map[step_id]:
            visit(dependency)
        visiting.remove(step_id)
        visited.add(step_id)

    for step_id in step_ids:
        visit(step_id)
    return dependency_map


def create_flow_run(flow_run_id: str, route: str, original_prompt_msg_id: Optional[int], steps: list[dict],
                    *, execution_mode: str, if_not_exists: bool = False, watch_owned: bool = False) -> dict:
    """Persist a complete run plan atomically. A duplicate run id/key fails."""
    if not flow_run_id or not route or not steps:
        raise ValueError("flow_run_id, route, and at least one step are required")
    if execution_mode not in ("shadow", "durable"):
        raise ValueError("execution_mode must be shadow or durable")
    _validate_flow_plan(steps)
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute(
            "SELECT * FROM flow_runs WHERE flow_run_id=?", (flow_run_id,),
        ).fetchone()
        if existing:
            if not if_not_exists:
                raise sqlite3.IntegrityError("duplicate flow_run_id")
            if (existing["route"] != route or existing["execution_mode"] != execution_mode
                    or bool(existing["watch_owned"]) != watch_owned):
                raise ValueError("flow_run_id already belongs to a different route or execution mode")
            conn.rollback()
            return dict(existing)
        _insert_flow_run(conn, flow_run_id, route, original_prompt_msg_id, steps,
                         execution_mode=execution_mode, watch_owned=watch_owned)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return get_flow_run(flow_run_id)


def _insert_flow_run(conn, flow_run_id, route, original_prompt_msg_id, steps, *, execution_mode, watch_owned=False):
    """Insert a validated Flow plan inside an existing admission transaction."""
    dependency_map = _validate_flow_plan(steps)
    conn.execute(
        """INSERT INTO flow_runs
           (flow_run_id, route, original_prompt_msg_id, execution_mode, status, watch_owned)
           VALUES (?, ?, ?, ?, 'scheduled', ?)""",
        (flow_run_id, route, original_prompt_msg_id, execution_mode, int(watch_owned)),
    )
    for step in steps:
        dependencies = dependency_map[str(step["step_id"])]
        status = step.get("status", "scheduled" if step.get("due_at") else "pending")
        due_at = _flow_timestamp(step["due_at"], "due_at") if step.get("due_at") else None
        conn.execute(
            """INSERT INTO flow_steps
               (step_id, flow_run_id, branch_index, leg, repeat_index, dependencies,
                topic, agent, fresh, status, delay_seconds, due_at, dispatch_key, peer_revision)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (str(step["step_id"]), flow_run_id, int(step.get("branch_index", 0)),
             step.get("leg", "origin"), int(step.get("repeat_index", 0)), json.dumps(dependencies),
             step["topic"], step["agent"], int(bool(step.get("fresh"))), status,
             max(0, int(step.get("delay_seconds", 0))),
             due_at, step.get("dispatch_key") or str(step["step_id"]), step.get("peer_revision")),
        )


def get_flow_run(flow_run_id: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute("SELECT * FROM flow_runs WHERE flow_run_id=?", (flow_run_id,)).fetchone()
    return dict(row) if row else None


def get_flow_steps(flow_run_id: str) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT * FROM flow_steps WHERE flow_run_id=? ORDER BY branch_index, repeat_index, step_id",
            (flow_run_id,),
        ).fetchall()
    return [_flow_step_dict(row) for row in rows]


def get_flow_step_for_message(msg_id: int) -> Optional[dict]:
    """Return the durable step linked to either side of a prepared chat turn."""
    with _connection() as conn:
        row = conn.execute(
            """SELECT s.* FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
               WHERE (s.user_msg_id=? OR s.assistant_msg_id=?)
                 AND r.execution_mode='durable'""",
            (msg_id, msg_id),
        ).fetchone()
    return _flow_step_dict(row) if row else None


def get_prepared_flow_step_messages(flow_run_id: str, step_id: str) -> Optional[dict]:
    """Find a prepared turn tagged before its flow-step linkage committed."""
    with _connection() as conn:
        row = conn.execute(
            """SELECT u.id AS user_msg_id, a.id AS assistant_msg_id
                 FROM chat_messages a
                 JOIN chat_messages u ON u.id=a.reply_to
                WHERE a.flow_run_id=? AND a.flow_step_id=? AND a.role='assistant'
                  AND u.flow_run_id=a.flow_run_id AND u.flow_step_id=a.flow_step_id
                  AND u.role='user'
                ORDER BY a.id LIMIT 1""",
            (flow_run_id, step_id),
        ).fetchone()
    return dict(row) if row else None


def _cancel_flow_step_for_message(conn: sqlite3.Connection, msg_id: int,
                                  now: str, reason: str) -> bool:
    row = conn.execute(
        """SELECT s.flow_run_id, s.step_id
             FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
            WHERE (s.user_msg_id=? OR s.assistant_msg_id=?)
              AND s.status NOT IN ('done','error','cancelled')
              AND r.execution_mode='durable'
              AND r.status NOT IN ('completed','failed','cancelled')""",
        (msg_id, msg_id),
    ).fetchone()
    if not row:
        return False
    changed = conn.execute(
        """UPDATE flow_steps SET status='cancelled', error=COALESCE(error, ?),
                  completed_at=COALESCE(completed_at, ?), updated_at=?
           WHERE flow_run_id=? AND step_id=?
             AND status NOT IN ('done','error','cancelled')""",
        (reason, now, now, row["flow_run_id"], row["step_id"]),
    ).rowcount
    if changed:
        _cancel_blocked_flow_steps(conn, row["flow_run_id"], now)
        _refresh_flow_run(conn, row["flow_run_id"], now)
    return bool(changed)


def cancel_flow_step_for_message(msg_id: int, now: str, reason: str = "Cancelled") -> bool:
    """Cancel a linked durable step and any descendants it makes ineligible."""
    now = _flow_timestamp(now, "now")
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        changed = _cancel_flow_step_for_message(conn, msg_id, now, reason)
        conn.commit()
        return changed
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def claim_flow_step(flow_run_id: str, step_id: str, now: str) -> Optional[dict]:
    """Atomically claim one due, dependency-ready step; return None if ineligible."""
    now = _flow_timestamp(now, "now")
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"""SELECT s.* FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
               WHERE s.flow_run_id=? AND s.step_id=?
                 AND s.status IN ({_FLOW_CLAIMABLE_STATUS_SQL})
                 AND (s.delay_seconds=0 OR s.due_at IS NOT NULL)
                 AND (s.due_at IS NULL OR s.due_at<=?)
                 AND r.execution_mode='durable'
                 AND r.status NOT IN ('completed', 'failed', 'cancelled')
                 AND {_FLOW_DEPENDENCIES_DONE_SQL}""",
            (flow_run_id, step_id, *_FLOW_CLAIMABLE_STEP_STATUSES, now),
        ).fetchone()
        if not row:
            conn.rollback()
            return None
        from . import routes
        if not routes.claim_flow(conn, flow_run_id, step_id):
            conn.commit()
            return None
        changed = conn.execute(
            f"""UPDATE flow_steps SET status='claimed', claimed_at=?, attempt=attempt+1,
                      updated_at=?
               WHERE flow_run_id=? AND step_id=?
                 AND status IN ({_FLOW_CLAIMABLE_STATUS_SQL})""",
            (now, now, flow_run_id, step_id, *_FLOW_CLAIMABLE_STEP_STATUSES),
        ).rowcount
        if not changed:
            conn.rollback()
            return None
        conn.execute(
            """UPDATE flow_runs SET status='running', started_at=COALESCE(started_at, ?)
               WHERE flow_run_id=?""",
            (now, row["flow_run_id"]),
        )
        claimed = conn.execute(
            "SELECT * FROM flow_steps WHERE flow_run_id=? AND step_id=?",
            (flow_run_id, step_id),
        ).fetchone()
        conn.commit()
        return _flow_step_dict(claimed)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def link_flow_step_messages(flow_run_id: str, step_id: str, user_msg_id: int, assistant_msg_id: int) -> bool:
    """Idempotently bind the one prepared chat turn belonging to a step."""
    conn = _connect()
    event_id = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        changed = conn.execute(
            """UPDATE flow_steps SET user_msg_id=?, assistant_msg_id=?,
                      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
               WHERE flow_run_id=? AND step_id=?
                 AND user_msg_id IS NULL AND assistant_msg_id IS NULL""",
            (user_msg_id, assistant_msg_id, flow_run_id, step_id),
        ).rowcount
        if changed:
            from .routes import bind_flow
            bind_flow(conn, flow_run_id, step_id, assistant_msg_id)
            conn.execute(
                """UPDATE chat_messages SET flow_step_id=?
                   WHERE id IN (?, ?) AND flow_run_id=?
                     AND (flow_step_id IS NULL OR flow_step_id=?)""",
                (step_id, user_msg_id, assistant_msg_id, flow_run_id, step_id),
            )
            step = conn.execute(
                """SELECT s.*, r.route FROM flow_steps s
                   JOIN flow_runs r USING(flow_run_id)
                   WHERE s.flow_run_id=? AND s.step_id=?""",
                (flow_run_id, step_id),
            ).fetchone()
            event_id = _insert_realtime_event_row(
                conn, "flow.step.created", step["topic"], step["agent"],
                assistant_msg_id, None, {
                    "flow_run_id": flow_run_id,
                    "step_id": step_id,
                    "user_msg_id": user_msg_id,
                    "assistant_msg_id": assistant_msg_id,
                    "route": step["route"],
                    "status": step["status"],
                },
            )
            conn.commit()
            _notify_realtime_commit(event_id)
            return True
        row = conn.execute(
            """SELECT user_msg_id, assistant_msg_id FROM flow_steps
               WHERE flow_run_id=? AND step_id=?""",
            (flow_run_id, step_id),
        ).fetchone()
        conn.rollback()
        if not row:
            return False
        if (row["user_msg_id"], row["assistant_msg_id"]) != (user_msg_id, assistant_msg_id):
            raise ValueError("flow step is already linked to a different chat turn")
        return True
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _refresh_flow_run(conn: sqlite3.Connection, flow_run_id: str, now: str) -> None:
    rows = conn.execute(
        """SELECT status, error, completed_at, step_id FROM flow_steps
           WHERE flow_run_id=?
           ORDER BY completed_at IS NULL, completed_at, step_id""",
        (flow_run_id,),
    ).fetchall()
    statuses = [row["status"] for row in rows]
    if not statuses or any(status not in _FLOW_TERMINAL_STEP_STATUSES for status in statuses):
        return
    run_status = "failed" if "error" in statuses else "cancelled" if "cancelled" in statuses else "completed"
    run_error = next((row["error"] for row in rows if row["status"] == "error" and row["error"]), None)
    conn.execute(
        """UPDATE flow_runs SET status=?, error=COALESCE(error, ?),
                  completed_at=COALESCE(completed_at, ?) WHERE flow_run_id=?""",
        (run_status, run_error, now, flow_run_id),
    )


def _cancel_blocked_flow_steps(conn: sqlite3.Connection, flow_run_id: str, now: str) -> None:
    """Make dependency failure terminal while leaving independent branches live."""
    while True:
        rows = conn.execute(
            "SELECT step_id, status, dependencies FROM flow_steps WHERE flow_run_id=?",
            (flow_run_id,),
        ).fetchall()
        statuses = {row["step_id"]: row["status"] for row in rows}
        blocked = [
            row["step_id"] for row in rows
            if row["status"] in ("pending", "scheduled")
            and any(statuses.get(dependency) in ("error", "cancelled")
                    for dependency in json.loads(row["dependencies"]))
        ]
        if not blocked:
            return
        placeholders = ",".join("?" for _ in blocked)
        conn.execute(
            f"""UPDATE flow_steps SET status='cancelled', error='dependency did not complete',
                       completed_at=COALESCE(completed_at, ?), updated_at=?
                  WHERE flow_run_id=? AND step_id IN ({placeholders})
                    AND status IN ('pending', 'scheduled')""",
            (now, now, flow_run_id, *blocked),
        )


def _materialize_ready_flow_due_times(conn: sqlite3.Connection, materialized_at: str,
                                      flow_run_id: Optional[str] = None) -> int:
    """Set delayed steps' absolute due time once all dependencies are done."""
    materialized_at = _flow_timestamp(materialized_at, "materialized_at")
    params: tuple = ()
    run_filter = ""
    if flow_run_id is not None:
        run_filter = " AND s.flow_run_id=?"
        params = (flow_run_id,)
    rows = conn.execute(
        f"""SELECT s.flow_run_id, s.step_id, s.delay_seconds, s.dependencies,
                   s.created_at
              FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
             WHERE s.status='pending' AND s.delay_seconds>0 AND s.due_at IS NULL
               AND r.execution_mode='durable'
               AND r.status NOT IN ('completed','failed','cancelled')
               AND {_FLOW_DEPENDENCIES_DONE_SQL}{run_filter}""",
        params,
    ).fetchall()
    changed = 0
    for row in rows:
        dependencies = json.loads(row["dependencies"])
        if dependencies:
            placeholders = ",".join("?" for _ in dependencies)
            completed = conn.execute(
                f"""SELECT MAX(completed_at) FROM flow_steps
                     WHERE flow_run_id=? AND step_id IN ({placeholders})""",
                (row["flow_run_id"], *dependencies),
            ).fetchone()[0]
            base = completed
        else:
            base = row["created_at"]
        if not base:
            continue
        parsed = datetime.fromisoformat(base.replace("Z", "+00:00"))
        due_at = (parsed + timedelta(seconds=row["delay_seconds"])).astimezone(
            timezone.utc
        ).isoformat(timespec="microseconds").replace("+00:00", "Z")
        changed += conn.execute(
            """UPDATE flow_steps SET status='scheduled', due_at=?, updated_at=?
                 WHERE flow_run_id=? AND step_id=? AND status='pending'
                   AND delay_seconds>0 AND due_at IS NULL""",
            (due_at, materialized_at, row["flow_run_id"], row["step_id"]),
        ).rowcount
    return changed


def transition_flow_step(flow_run_id: str, step_id: str, from_status: str, to_status: str,
                         now: str, error: Optional[str] = None) -> bool:
    if from_status not in _FLOW_STEP_STATUSES or to_status not in _FLOW_STEP_STATUSES:
        raise ValueError("invalid flow step status")
    if to_status not in _FLOW_STEP_TRANSITIONS[from_status]:
        raise ValueError(f"invalid flow step transition: {from_status} -> {to_status}")
    now = _flow_timestamp(now, "now")
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT flow_run_id FROM flow_steps WHERE flow_run_id=? AND step_id=?",
            (flow_run_id, step_id),
        ).fetchone()
        if not row:
            conn.rollback()
            return False
        changed = conn.execute(
            """UPDATE flow_steps SET status=?, error=?,
                      claimed_at=CASE WHEN ? IN ('pending','scheduled') THEN NULL ELSE claimed_at END,
                      started_at=CASE WHEN ?='running' THEN COALESCE(started_at, ?) ELSE started_at END,
                      completed_at=CASE WHEN ? IN ('done','error','cancelled') THEN COALESCE(completed_at, ?) ELSE completed_at END,
                      updated_at=? WHERE flow_run_id=? AND step_id=? AND status=?""",
            (to_status, error, to_status, to_status, now, to_status, now, now,
             flow_run_id, step_id, from_status),
        ).rowcount
        if changed:
            if to_status == "done":
                _materialize_ready_flow_due_times(conn, now, row["flow_run_id"])
            if to_status in ("error", "cancelled"):
                _cancel_blocked_flow_steps(conn, row["flow_run_id"], now)
            _refresh_flow_run(conn, row["flow_run_id"], now)
        conn.commit()
        return bool(changed)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def cancel_flow_run(flow_run_id: str, now: str, reason: Optional[str] = None, *,
                    cancel_continuations: bool = False) -> bool:
    """Atomically persist run cancellation and prevent any subsequent claim."""
    now = _flow_timestamp(now, "now")
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        changed = conn.execute(
            """UPDATE flow_runs SET status='cancelled', cancellation_reason=?,
                      completed_at=COALESCE(completed_at, ?)
               WHERE flow_run_id=? AND status NOT IN ('completed', 'failed', 'cancelled')""",
            (reason, now, flow_run_id),
        ).rowcount
        if not changed:
            conn.rollback()
            return False
        conn.execute(
            """UPDATE flow_steps SET status='cancelled', error=COALESCE(error, ?),
                      completed_at=COALESCE(completed_at, ?), updated_at=?
               WHERE flow_run_id=? AND status NOT IN ('done', 'error', 'cancelled')""",
            (reason, now, now, flow_run_id),
        )
        conn.execute("""UPDATE remote_turns SET cancel=1 WHERE msg_id IN
            (WITH RECURSIVE members(id) AS (
                SELECT assistant_msg_id FROM flow_steps WHERE flow_run_id=? AND status='cancelled'
                UNION SELECT r.msg_id FROM remote_turns r JOIN members ON r.parent_id=members.id
            ) SELECT id FROM members)""",
            (flow_run_id,))
        if cancel_continuations:
            from .continuations import cancel_sequence
            origins = conn.execute("""
                SELECT DISTINCT COALESCE(c.origin_parent_id,c.parent_id) AS origin
                FROM continuations c JOIN flow_steps s
                    ON s.assistant_msg_id=COALESCE(c.origin_parent_id,c.parent_id)
                WHERE s.flow_run_id=? AND c.state IN ('waiting','eligible','claimed','running')
            """, (flow_run_id,)).fetchall()
            for row in origins:
                cancel_sequence(conn, row['origin'], 'flow_stopped')
        conn.commit()
        return True
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def get_due_flow_steps(now: str, flow_run_id: Optional[str] = None) -> list[dict]:
    now = _flow_timestamp(now, "now")
    run_filter = " AND s.flow_run_id=?" if flow_run_id is not None else ""
    params = (*_FLOW_CLAIMABLE_STEP_STATUSES, now)
    if flow_run_id is not None:
        params += (flow_run_id,)
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT s.* FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
               WHERE s.status IN ({_FLOW_CLAIMABLE_STATUS_SQL})
                 AND (s.leg<>'origin' OR EXISTS (SELECT 1 FROM route_requests q
                      WHERE q.id=s.flow_run_id AND q.state='active'))
                 AND (s.delay_seconds=0 OR s.due_at IS NOT NULL)
                 AND (s.due_at IS NULL OR s.due_at<=?)
                 AND r.execution_mode='durable'
                 AND r.status NOT IN ('completed','failed','cancelled')
                 AND {_FLOW_DEPENDENCIES_DONE_SQL}{run_filter}
               ORDER BY COALESCE(s.due_at, s.created_at), s.step_id""",
            params,
        ).fetchall()
    return [_flow_step_dict(row) for row in rows]


def get_stale_flow_claims(before: str) -> list[dict]:
    before = _flow_timestamp(before, "before")
    with _connection() as conn:
        rows = conn.execute(
            """SELECT s.* FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
               WHERE s.status='claimed' AND s.claimed_at<?
                 AND r.execution_mode='durable'
                 AND r.status NOT IN ('completed','failed','cancelled')
               ORDER BY s.claimed_at, s.step_id""",
            (before,),
        ).fetchall()
    return [_flow_step_dict(row) for row in rows]


def get_running_flow_steps() -> list[dict]:
    """Running durable steps requiring reconciliation after process restart."""
    with _connection() as conn:
        rows = conn.execute(
            """SELECT s.* FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
               WHERE s.status='running' AND r.execution_mode='durable'
                 AND r.status NOT IN ('completed','failed','cancelled')
               ORDER BY s.started_at, s.step_id"""
        ).fetchall()
    return [_flow_step_dict(row) for row in rows]


def get_active_durable_flow_run_ids() -> list[str]:
    with _connection() as conn:
        rows = conn.execute(
            """SELECT flow_run_id FROM flow_runs
               WHERE execution_mode='durable'
                 AND status NOT IN ('completed','failed','cancelled')
               ORDER BY flow_run_id"""
        ).fetchall()
    return [row["flow_run_id"] for row in rows]


def active_flow_status(*, browser=False) -> dict[str, list[dict]]:
    with _connection() as conn:
        conn.execute("BEGIN")
        runs = conn.execute("""SELECT f.flow_run_id, f.route, f.watch_owned,
                COALESCE(q.parent_id, f.original_prompt_msg_id, m.msg_id, w.assistant_msg_id) AS parent_id,
                CASE WHEN q.id IS NULL THEN 'flows' ELSE 'routes' END AS kind,
                CASE WHEN q.state='waiting' THEN 'waiting'
                     WHEN COUNT(CASE WHEN s.status='running' THEN 1 END)>0 THEN 'running'
                     ELSE 'eligible' END AS state,
                COUNT(CASE WHEN s.status IN ('done','error','cancelled') THEN 1 END) AS completed_steps,
                COUNT(s.step_id) AS total_steps
            FROM flow_runs f
            JOIN flow_steps s ON s.flow_run_id=f.flow_run_id
            LEFT JOIN route_requests q ON q.id=f.flow_run_id
            LEFT JOIN watch_runs w ON w.flow_run_id=f.flow_run_id
            LEFT JOIN watch_messages m ON m.watch_id=w.watch_id
            WHERE f.execution_mode='durable' AND f.status IN ('scheduled','running')
                AND (q.id IS NULL OR q.state IN ('waiting','active'))
            GROUP BY f.flow_run_id ORDER BY f.created_at, f.flow_run_id""")
        status = {"flows": [], "routes": [], "schedules": [], "continuations": []}
        for row in runs:
            item = dict(row)
            watch_owned = item.pop("watch_owned")
            if browser:
                item["can_stop"] = item["kind"] == "flows" and not watch_owned
                run_id = item["flow_run_id"]
                # Follow nested routes and continuations. Prefer live work
                # across parallel steps, then the newest surviving response.
                target, pending = conn.execute("""
                    WITH RECURSIVE responses(id) AS (
                        SELECT assistant_msg_id FROM flow_steps WHERE flow_run_id=?
                        UNION
                        SELECT c.child_id FROM responses r JOIN continuations c ON c.parent_id=r.id
                        WHERE c.child_id IS NOT NULL
                        UNION
                        SELECT s.assistant_msg_id FROM responses r
                        JOIN route_requests q ON q.parent_id=r.id
                        JOIN flow_steps s ON s.flow_run_id=q.id
                        WHERE s.assistant_msg_id IS NOT NULL
                    )
                    SELECT COALESCE(MAX(CASE WHEN m.status='pending' THEN m.id END), MAX(m.id)),
                           json_group_array(m.id) FILTER (WHERE m.status='pending')
                    FROM responses r JOIN chat_messages m ON m.id=r.id
                """, (run_id,)).fetchone()
                item["pending_msg_ids"] = json.loads(pending)
                item["jump_msg_id"] = target or item["parent_id"]
                preview = conn.execute("""
                    SELECT substr(CASE WHEN m.role='assistant' THEN p.content ELSE m.content END,1,200)
                    FROM chat_messages m LEFT JOIN chat_messages p ON p.id=m.reply_to
                    WHERE m.id=?""", (item["jump_msg_id"],)).fetchone()
                item["prompt_preview"] = preview[0] if preview else None
            else:
                item.pop("flow_run_id")
            status[item.pop("kind")].append(item)

        # Only the origin stores run_at. A successor becomes eligible in the
        # same transaction that completes its predecessor.
        sequences = conn.execute("""SELECT COALESCE(c.origin_parent_id,c.parent_id) AS parent_id,
                c.topic, c.agent, c.state, origin.run_at, c.id, c.reason,
                COALESCE(c.child_id, c.parent_id) AS jump_msg_id,
                CASE WHEN c.loop_passes>0 AND c.state IN ('waiting','running')
                          AND EXISTS (SELECT 1 FROM chat_messages live
                              WHERE live.id=COALESCE(c.child_id,c.parent_id) AND live.status='pending')
                     THEN COALESCE(c.child_id,c.parent_id) END AS stop_msg_id,
                substr(c.prompt,1,200) AS prompt_preview,
                CASE WHEN origin.loop_passes>0 THEN origin.loop_passes
                     ELSE 1+json_array_length(origin.remaining_json) END AS total_steps,
                CASE WHEN c.loop_passes>0 AND c.state='waiting' THEN 1
                     WHEN c.loop_passes>0 THEN c.loop_passes-json_array_length(c.remaining_json)
                     ELSE 1+json_array_length(origin.remaining_json)-json_array_length(c.remaining_json)
                     END AS current_step
            FROM continuations c
            JOIN continuations origin ON origin.parent_id=COALESCE(c.origin_parent_id,c.parent_id)
            WHERE (c.cancel_requested=0 AND c.state IN ('waiting','eligible','claimed','running'))
                OR (? AND c.id IN (
                    SELECT stopped.id FROM continuations stopped
                    JOIN chat_messages root ON root.id=COALESCE(stopped.origin_parent_id,stopped.parent_id)
                    JOIN chat_messages parent ON parent.id=stopped.parent_id
                    WHERE stopped.state IN ('blocked','failed','ambiguous')
                      AND stopped.reason IS NOT 'history_deleted'
                      AND (stopped.child_id IS NULL OR EXISTS (
                          SELECT 1 FROM chat_messages child WHERE child.id=stopped.child_id))
                      AND (stopped.cancel_requested=0 OR stopped.state IN ('blocked','ambiguous'))
                    ORDER BY stopped.created DESC LIMIT 30))
            ORDER BY origin.run_at, origin.created, c.id""", (browser,))
        for row in sequences:
            item = dict(row)
            # The first loop pass runs in the original turn while its successor waits.
            if browser and item["stop_msg_id"] and item["state"] == "waiting":
                item["state"] = "running"
            if not browser:
                item.pop("id")
                item.pop("reason")
                item.pop("jump_msg_id")
                item.pop("stop_msg_id")
            if row["state"] in ("blocked", "failed", "ambiguous"):
                status.setdefault("attention", []).append(item)
            else:
                status["schedules" if row["run_at"] is not None else "continuations"].append(item)
        from .peer_sequences import schedules
        for item in schedules(conn):
            if not browser:
                item.pop("id")
                item.pop("jump_msg_id")
            status["schedules"].append(item)
        return status


def init_db() -> None:
    conn = _connect()
    try:
        # Persist this once at startup, outside a transaction. Replay/snapshot
        # readers must not block streaming writers on other connections.
        conn.execute("PRAGMA journal_mode=WAL")
        from .watches import SCHEMA as watch_schema
        from .watch_runs import SCHEMA as watch_run_schema
        from .watch_messages import SCHEMA as watch_message_schema
        for ddl in (*_TABLES, *watch_schema, *watch_run_schema, *watch_message_schema):
            conn.execute(ddl)
        from .continuations import initialize as initialize_continuations
        initialize_continuations(conn)
        from .routes import initialize as initialize_routes
        initialize_routes(conn)
        from .task_workspaces import initialize as initialize_task_workspaces
        initialize_task_workspaces(conn)
        # Existing installations have sessions keyed by the original agent name.
        conn.execute("""INSERT INTO peer_agents(name,uid,legacy_lane)
            SELECT name,lower(hex(randomblob(16))),1 FROM agents
            WHERE name NOT IN (SELECT name FROM peer_agents)""")
        from .peer_conversations import backfill_labels
        backfill_labels(conn)
        if "flow_pin" not in _table_columns(conn, "peer_sequence_grants"):
            conn.execute("ALTER TABLE peer_sequence_grants ADD COLUMN flow_pin TEXT")
        if "agent_uid" not in _table_columns(conn, "remote_turns"):
            conn.execute("ALTER TABLE remote_turns ADD COLUMN agent_uid TEXT")
        if "parent_id" not in _table_columns(conn, "remote_turns"):
            conn.execute("ALTER TABLE remote_turns ADD COLUMN parent_id INTEGER")
        if "depth" not in _table_columns(conn, "remote_turns"):
            conn.execute("ALTER TABLE remote_turns ADD COLUMN depth INTEGER NOT NULL DEFAULT 0")
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS remote_child ON remote_turns(parent_id)")
        if "reporting_prefix" not in _table_columns(conn, "remote_turns"):
            conn.execute("ALTER TABLE remote_turns ADD COLUMN reporting_prefix TEXT")
        if "pause_reason" not in _table_columns(conn, "watches"):
            conn.execute("ALTER TABLE watches ADD COLUMN pause_reason TEXT")
            conn.execute("""UPDATE watches SET pause_reason=
                CASE WHEN failures>=5 THEN 'poll_failures' ELSE 'manual' END
                WHERE status='paused'""")
        if "quiet_polls" not in _table_columns(conn, "watches"):
            conn.execute("ALTER TABLE watches ADD COLUMN quiet_polls INTEGER NOT NULL DEFAULT 0")
        if "observation_plan" not in _table_columns(conn, "watches"):
            conn.execute("ALTER TABLE watches ADD COLUMN observation_plan TEXT")
        if "proposed_external_actions" not in _table_columns(conn, "watches"):
            conn.execute("ALTER TABLE watches ADD COLUMN proposed_external_actions TEXT")
        if "flow_route" not in _table_columns(conn, "watch_execution_grants"):
            conn.execute("ALTER TABLE watch_execution_grants ADD COLUMN flow_route TEXT")
        if "publication_json" not in _table_columns(conn, "watch_execution_grants"):
            conn.execute("ALTER TABLE watch_execution_grants ADD COLUMN publication_json TEXT")
        if "external_actions" not in _table_columns(conn, "watch_execution_grants"):
            conn.execute("ALTER TABLE watch_execution_grants ADD COLUMN external_actions TEXT")
        if "publication_enabled" not in _table_columns(conn, "watch_execution_grants"):
            conn.execute("ALTER TABLE watch_execution_grants ADD COLUMN publication_enabled INTEGER NOT NULL DEFAULT 0")
        if "flow_run_id" not in _table_columns(conn, "watch_runs"):
            conn.execute("ALTER TABLE watch_runs ADD COLUMN flow_run_id TEXT")
        if "deadline_at" not in _table_columns(conn, "watch_runs"):
            conn.execute("ALTER TABLE watch_runs ADD COLUMN deadline_at REAL")
        flow_run_columns = _table_columns(conn, "flow_runs")
        if "execution_mode" not in flow_run_columns:
            # All pre-cutover plans were executed by the transcript scheduler.
            conn.execute(
                "ALTER TABLE flow_runs ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'shadow' "
                "CHECK(execution_mode IN ('shadow', 'durable'))"
            )
        conn.execute("SAVEPOINT watch_flow_deletion_migration")
        if "watch_owned" not in _table_columns(conn, "flow_runs"):
            conn.execute("ALTER TABLE flow_runs ADD COLUMN watch_owned INTEGER NOT NULL DEFAULT 0")
            # Older watch flows used a reserved watch-<32 lowercase hex> ID.
            # Backfill even orphaned rows whose watch was deleted by older code.
            conn.execute("""UPDATE flow_runs SET watch_owned=1 WHERE flow_run_id IN
                (SELECT flow_run_id FROM watch_runs WHERE flow_run_id IS NOT NULL)
                OR (length(flow_run_id)=38 AND substr(flow_run_id,1,6)='watch-'
                    AND substr(flow_run_id,7) NOT GLOB '*[^0-9a-f]*')""")
            orphans = [row[0] for row in conn.execute("""SELECT flow_run_id FROM flow_runs f
                WHERE watch_owned=1 AND NOT EXISTS
                (SELECT 1 FROM watch_runs w WHERE w.flow_run_id=f.flow_run_id)""")]
            _cancel_watch_flow_rows(conn, orphans, 'Watch ownership missing during migration')
        if next(row for row in conn.execute('PRAGMA table_info(watch_flow_turns)') if row[1] == 'msg_id')[3]:
            conn.execute("""CREATE TABLE watch_flow_turns_nullable (
                run_id TEXT NOT NULL REFERENCES watch_runs(id) ON DELETE CASCADE,
                step_id TEXT NOT NULL, msg_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
                started_at REAL, PRIMARY KEY(run_id,step_id), UNIQUE(msg_id))""")
            conn.execute('INSERT INTO watch_flow_turns_nullable SELECT * FROM watch_flow_turns')
            conn.execute('DROP TABLE watch_flow_turns')
            conn.execute('ALTER TABLE watch_flow_turns_nullable RENAME TO watch_flow_turns')
        conn.execute("RELEASE watch_flow_deletion_migration")
        _migrate_flow_steps_run_scoped_identity(conn)
        flow_step_columns = _table_columns(conn, "flow_steps")
        if "peer_revision" not in flow_step_columns:
            conn.execute("ALTER TABLE flow_steps ADD COLUMN peer_revision TEXT")
        if "delay_seconds" not in flow_step_columns:
            conn.execute(
                "ALTER TABLE flow_steps ADD COLUMN delay_seconds INTEGER NOT NULL DEFAULT 0 CHECK(delay_seconds >= 0)"
            )
        shadow_cutoff = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat(
            timespec="microseconds"
        ).replace("+00:00", "Z")
        conn.execute(
            "DELETE FROM flow_runs WHERE execution_mode='shadow' AND created_at<?",
            (shadow_cutoff,),
        )
        _materialize_ready_flow_due_times(conn, _utc_now_iso())
        conn.execute("CREATE INDEX IF NOT EXISTS idx_flow_steps_ready ON flow_steps(status, due_at, flow_run_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_flow_steps_claimed ON flow_steps(status, claimed_at)")
        _migrate_message_annotations_schema(conn)
        _migrate_bookmarks_to_annotations(conn)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_message_annotations_kind ON message_annotations (kind, created_at DESC)")
        topic_columns = _table_columns(conn, "topics")
        if "last_session_at" not in topic_columns:
            conn.execute("ALTER TABLE topics ADD COLUMN last_session_at TEXT")
        if "last_adhoc_at" not in topic_columns:
            conn.execute("ALTER TABLE topics ADD COLUMN last_adhoc_at TEXT")
        message_columns = _table_columns(conn, "chat_messages")
        if "codex_provider_home" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN codex_provider_home TEXT")
        if "codex_provider_account" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN codex_provider_account TEXT")
        if "subscription_harness" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN subscription_harness TEXT")
        session_columns = _table_columns(conn, "session_stats")
        if "codex_home" not in session_columns:
            conn.execute("ALTER TABLE session_stats ADD COLUMN codex_home TEXT")
        if "dedicated_codex" not in session_columns:
            conn.execute("ALTER TABLE session_stats ADD COLUMN dedicated_codex INTEGER NOT NULL DEFAULT 0")
        if "source" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'human'")
            conn.execute("UPDATE chat_messages SET source = 'human' WHERE source IS NULL OR source = ''")
        # 'system' was renamed to 'workflow' (flow-route handoffs were its only
        # use); backfill existing rows written under the old name.
        conn.execute("UPDATE chat_messages SET source = 'workflow' WHERE source = 'system'")
        if "completed_at" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN completed_at TEXT")
        if "flow_run_id" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN flow_run_id TEXT")
        if "flow_step_id" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN flow_step_id TEXT")
        if "flow_route" not in message_columns:
            conn.execute("ALTER TABLE chat_messages ADD COLUMN flow_route TEXT")
        worktree_columns = _table_columns(conn, "worktrees")
        if "base_commit" not in worktree_columns:
            conn.execute("ALTER TABLE worktrees ADD COLUMN base_commit TEXT")
        if "integration_worktree_path" not in worktree_columns:
            conn.execute("ALTER TABLE worktrees ADD COLUMN integration_worktree_path TEXT")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_chat_messages_flow_route ON chat_messages(flow_route, completed_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_chat_messages_flow_run ON chat_messages(flow_run_id, id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_chat_messages_flow_step ON chat_messages(flow_step_id, id)")
        agent_columns = _table_columns(conn, "agents")
        if "home_mode" not in agent_columns:
            conn.execute("ALTER TABLE agents ADD COLUMN home_mode TEXT NOT NULL DEFAULT 'user_home'")
        if "effort" not in agent_columns:
            conn.execute("ALTER TABLE agents ADD COLUMN effort TEXT")
        has_legacy_backend = "backend" in agent_columns
        conn.execute(
            """UPDATE agents
               SET provider = 'opencode', model = 'opencode/big-pickle'
               WHERE harness = 'opencode'
                 AND name IN ('opencode', 'operev')
                 AND (provider IS NULL OR provider = '' OR provider = 'opencode')
                 AND (model IS NULL OR model = '')"""
        )
        for retired_model, replacement_model in _RETIRED_OPENCODE_MODELS.items():
            conn.execute(
                """UPDATE agents SET model = ?
                   WHERE harness = 'opencode' AND provider = 'opencode' AND model = ?""",
                (replacement_model, retired_model),
            )
        # Seed one default agent per installed harness (INSERT OR IGNORE — never overwrites user edits)
        for harness in sorted(SUPPORTED_HARNESSES):
            if harness != "claudecode" and is_installed(harness):
                name = "agy" if harness == "antigravity" else harness
                provider = _SEED_DEFAULT_PROVIDER_BY_HARNESS.get(harness)
                if harness == "antigravity":
                    from .providers import get_provider
                    provider = default_provider_for(harness)
                    configured_provider = get_provider(provider)
                    if configured_provider is None or "/native/antigravity" not in configured_provider.supported_apis:
                        continue
                model = _SEED_DEFAULT_MODEL_BY_HARNESS.get(harness)
                if has_legacy_backend:
                    conn.execute(
                        """INSERT OR IGNORE INTO agents
                           (name, backend, harness, provider, model) VALUES (?, ?, ?, ?, ?)""",
                        (name, agent_ref_for_storage(harness, provider), harness, provider, model),
                    )
                else:
                    conn.execute(
                        "INSERT OR IGNORE INTO agents (name, harness, provider, model) VALUES (?, ?, ?, ?)",
                        (name, harness, provider, model),
                    )
        if is_installed("claudecode"):
            if has_legacy_backend:
                conn.execute(
                    """INSERT OR IGNORE INTO agents
                       (name, backend, harness, provider, model) VALUES (?, ?, ?, ?, ?)""",
                    ("claude", "claudecode:anthropic", "claudecode", "anthropic", None),
                )
            else:
                conn.execute(
                    "INSERT OR IGNORE INTO agents (name, harness, provider, model) VALUES (?, ?, ?, ?)",
                    ("claude", "claudecode", "anthropic", None),
                )
        # Seed one reviewer-persona agent per installed harness (same
        # INSERT OR IGNORE contract as the default agents above).
        for agent_name, harness in sorted(_REVIEW_AGENT_HARNESS.items()):
            if not is_installed(harness):
                continue
            provider = "anthropic" if harness == "claudecode" else _SEED_DEFAULT_PROVIDER_BY_HARNESS.get(harness)
            model = None if harness == "claudecode" else _SEED_DEFAULT_MODEL_BY_HARNESS.get(harness)
            cwd = f"{SQUID_HOME}/roles/review/claude" if harness == "claudecode" else f"{SQUID_HOME}/roles/review"
            if has_legacy_backend:
                conn.execute(
                    """INSERT OR IGNORE INTO agents
                       (name, backend, harness, provider, model, cwd) VALUES (?, ?, ?, ?, ?, ?)""",
                    (agent_name, agent_ref_for_storage(harness, provider), harness, provider, model, cwd),
                )
            else:
                conn.execute(
                    "INSERT OR IGNORE INTO agents (name, harness, provider, model, cwd) VALUES (?, ?, ?, ?, ?)",
                    (agent_name, harness, provider, model, cwd),
                )
        # FTS repair: remove entries whose content was indexed mid-stream
        # (partial saves) and now differs from the final stored content.
        conn.execute("""
            DELETE FROM messages_fts
            WHERE rowid IN (
                SELECT mf.rowid FROM messages_fts mf
                JOIN chat_messages m ON m.id = mf.rowid
                WHERE m.role = 'assistant' AND m.status = 'done'
                  AND m.content IS NOT NULL AND m.content != mf.content
            )
        """)
        # Incremental FTS population — adds any rows missing from the index
        # (new since last boot, or just removed above as stale partials).
        conn.execute("""
            INSERT INTO messages_fts(rowid, content)
            SELECT id, content FROM chat_messages
            WHERE role='assistant' AND content IS NOT NULL AND status='done'
              AND id NOT IN (SELECT rowid FROM messages_fts)
        """)
        conn.commit()
    finally:
        conn.close()


# ── agents ────────────────────────────────────────────────────────────────────

def peer_agent(name):
    with _connection() as conn:
        row = conn.execute("SELECT uid,legacy_lane FROM peer_agents WHERE name=?", (name,)).fetchone()
    return dict(row) if row else {}


def list_agents() -> list[dict]:
    with _connection() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM agents ORDER BY name").fetchall()]
    for row in rows:
        if not row.get("harness"):
            row["harness"], row["provider"] = split_agent_ref(row.get("backend"), row.get("provider"))
        _with_backend(row)
    return rows


def get_default_agent() -> Optional[dict]:
    """Return the first available agent in fallback order: claude → codex → cursor."""
    with _connection() as conn:
        rows = {r["name"]: dict(r) for r in conn.execute("SELECT * FROM agents").fetchall()}
    for name in ("claude", "codex", "cursor", "opencode", "pi", "claudecode"):
        if name in rows:
            row = rows[name]
            if not row.get("harness"):
                row["harness"], row["provider"] = split_agent_ref(row.get("backend"), row.get("provider"))
            _with_backend(row)
            return row
    # Any agent at all
    row = next(iter(rows.values()), None) if rows else None
    if row and not row.get("harness"):
        row["harness"], row["provider"] = split_agent_ref(row.get("backend"), row.get("provider"))
    if row:
        _with_backend(row)
    return row


def get_agent(name: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute("SELECT * FROM agents WHERE name = ?", (name,)).fetchone()
    if not row:
        return None
    item = dict(row)
    if not item.get("harness"):
        item["harness"], item["provider"] = split_agent_ref(item.get("backend"), item.get("provider"))
    _with_backend(item)
    return item


def upsert_agent(name: str, harness: str, provider: Optional[str], model: Optional[str],
                 cwd: Optional[str] = None, effort: Optional[str] = None) -> bool:
    """Upsert agent config. Returns True if key attributes changed."""
    with _connection() as conn:
        existing = conn.execute("SELECT harness, provider, model, cwd, effort FROM agents WHERE name = ?", (name,)).fetchone()
        key_changed = existing and (
            existing["harness"] != harness or
            existing["provider"] != provider or
            existing["model"] != model or
            existing["cwd"] != cwd or existing["effort"] != effort
        )
        if "backend" in _table_columns(conn, "agents"):
            cur = conn.execute(
                """INSERT INTO agents (name, backend, harness, provider, model, cwd)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(name) DO UPDATE SET
                     backend  = excluded.backend,
                     harness  = excluded.harness,
                     provider = excluded.provider,
                     model    = excluded.model,
                     cwd      = excluded.cwd""",
                (name, agent_ref_for_storage(harness, provider), harness, provider, model, cwd),
            )
        else:
            cur = conn.execute(
                """INSERT INTO agents (name, harness, provider, model, cwd) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(name) DO UPDATE SET
                     harness = excluded.harness,
                     provider = excluded.provider,
                     model   = excluded.model,
                     cwd     = excluded.cwd""",
                (name, harness, provider, model, cwd),
            )
        conn.execute("UPDATE agents SET effort = ? WHERE name = ?", (effort, name))
    return bool(key_changed)


def get_agent_home_mode(name: str) -> str:
    """'user_home' (default, full inheritance) or 'blank_home' -- see ADR-0036."""
    with _connection() as conn:
        row = conn.execute("SELECT home_mode FROM agents WHERE name = ?", (name,)).fetchone()
    return row["home_mode"] if row and row["home_mode"] else "user_home"


def set_agent_home_mode(name: str, home_mode: str) -> None:
    if home_mode not in ("user_home", "blank_home"):
        raise ValueError(f"invalid home_mode: {home_mode!r}")
    with _connection() as conn:
        conn.execute("UPDATE agents SET home_mode = ? WHERE name = ?", (home_mode, name))


def get_agent_sessions(name: str) -> list[dict]:
    """Return all active topic_sessions for a named agent."""
    with _connection() as conn:
        rows = conn.execute(
            "SELECT topic, session_id, cwd FROM topic_sessions WHERE agent = ?", (name,)
        ).fetchall()
    return [dict(r) for r in rows]


def clear_agent_sessions(name: str) -> list[str]:
    """Clear all topic_sessions for an agent. Returns list of affected topic names."""
    with _connection() as conn:
        rows = conn.execute(
            "SELECT topic FROM topic_sessions WHERE agent = ?", (name,)
        ).fetchall()
        topics = [r["topic"] for r in rows]
        if topics:
            conn.execute("DELETE FROM topic_sessions WHERE agent = ?", (name,))
    return topics


def delete_agent(name: str) -> bool:
    with _connection() as conn:
        cur = conn.execute("DELETE FROM agents WHERE name = ?", (name,))
        if cur.rowcount:
            conn.execute("DELETE FROM topic_sessions WHERE agent = ?", (name,))
    return cur.rowcount > 0


# ── topics ────────────────────────────────────────────────────────────────────

def get_topics_summary(*, include_agent_history: bool = False) -> list[dict]:
    last_backend_expr = _runtime_ref_expr("last_harness", "last_provider")
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT topic AS name, sticky_agent AS agent, sticky_adhoc,
                      last_model, last_harness, last_provider,
                      {last_backend_expr} AS last_backend, last_prompt, last_at
               FROM topics
               WHERE agent = '' AND hidden = 0
               ORDER BY last_at DESC NULLS LAST"""
        ).fetchall()
        topics = [dict(row) for row in rows]
        if include_agent_history:
            by_name = {topic["name"]: topic for topic in topics}
            for topic in topics:
                topic["agent_history"] = []
            for row in conn.execute(
                """SELECT lanes.topic, lanes.agent, lanes.last_prompt, lanes.last_adhoc_prompt,
                          lanes.last_session_at, lanes.last_adhoc_at, lanes.last_at
                   FROM topics AS lanes
                   JOIN agents ON agents.name = lanes.agent
                   JOIN topics AS summary ON summary.topic = lanes.topic AND summary.agent = ''
                   WHERE lanes.agent != '' AND summary.hidden = 0"""
            ):
                history = dict(row)
                topic = by_name.get(history.pop("topic"))
                if topic is not None:
                    topic["agent_history"].append(history)
    return topics


def get_topics_management_summary(include_hidden: bool = True) -> list[dict]:
    where_hidden = "" if include_hidden else "AND hidden = 0"
    last_backend_expr = _runtime_ref_expr("last_harness", "last_provider")
    with _connection() as conn:
        topic_rows = conn.execute(
            f"""SELECT topic AS name, sticky_agent AS agent, sticky_adhoc,
                       last_model, last_harness, last_provider,
                       {last_backend_expr} AS last_backend, last_prompt, last_at, hidden
                FROM topics
                WHERE agent = '' {where_hidden}
                ORDER BY last_at DESC NULLS LAST, topic ASC"""
        ).fetchall()
        agent_rows = conn.execute(
            f"""SELECT topic, agent, last_prompt, last_adhoc_prompt, last_at,
                      COALESCE(last_session_at, CASE WHEN last_prompt IS NOT NULL THEN last_at END) AS last_session_at,
                      COALESCE(last_adhoc_at, CASE WHEN last_adhoc_prompt IS NOT NULL THEN last_at END) AS last_adhoc_at,
                      last_model, last_harness, last_provider,
                      {last_backend_expr} AS last_backend
               FROM topics
               WHERE agent != ''
               ORDER BY last_at DESC NULLS LAST, agent ASC"""
        ).fetchall()
        # Count completed turns via assistant messages — adhoc flag is only
        # reliably set on assistant rows, not user rows.
        session_turn_rows = conn.execute(
            """SELECT topic, agent, COUNT(*) AS session_turns
               FROM chat_messages
               WHERE role = 'assistant' AND (adhoc = 0 OR adhoc IS NULL)
               GROUP BY topic, agent"""
        ).fetchall()
        adhoc_turn_rows = conn.execute(
            """SELECT topic, agent, COUNT(*) AS adhoc_turns
               FROM chat_messages
               WHERE role = 'assistant' AND adhoc = 1
               GROUP BY topic, agent"""
        ).fetchall()
        session_time_rows = conn.execute(
            """SELECT topic, agent, MAX(created_at) AS last_session_at
               FROM chat_messages
               WHERE role = 'assistant' AND (adhoc = 0 OR adhoc IS NULL)
               GROUP BY topic, agent"""
        ).fetchall()
        adhoc_time_rows = conn.execute(
            """SELECT topic, agent, MAX(created_at) AS last_adhoc_at
               FROM chat_messages
               WHERE role = 'assistant' AND adhoc = 1
               GROUP BY topic, agent"""
        ).fetchall()
        agent_turn_rows = conn.execute(
            """SELECT topic, agent, COUNT(*) AS agent_turns
               FROM chat_messages
               WHERE role = 'assistant'
               GROUP BY topic, agent"""
        ).fetchall()
        # Turns in the current live session only (since last /clear or session start)
        live_turn_rows = conn.execute(
            """SELECT cm.topic, cm.agent, COUNT(*) AS live_turns
               FROM chat_messages cm
               JOIN topic_sessions ts
                 ON cm.topic = ts.topic AND cm.agent = ts.agent AND cm.session_id = ts.session_id
               WHERE cm.role = 'assistant' AND (cm.adhoc = 0 OR cm.adhoc IS NULL)
               GROUP BY cm.topic, cm.agent"""
        ).fetchall()

    session_turns_by_key: dict[tuple, int] = {
        (r["topic"], r["agent"]): r["session_turns"] for r in session_turn_rows
    }
    agent_turns_by_key: dict[tuple, int] = {
        (r["topic"], r["agent"]): r["agent_turns"] for r in agent_turn_rows
    }
    adhoc_turns_by_key: dict[tuple, int] = {
        (r["topic"], r["agent"]): r["adhoc_turns"] for r in adhoc_turn_rows
    }
    session_at_by_key: dict[tuple, str] = {
        (r["topic"], r["agent"]): r["last_session_at"] for r in session_time_rows
    }
    adhoc_at_by_key: dict[tuple, str] = {
        (r["topic"], r["agent"]): r["last_adhoc_at"] for r in adhoc_time_rows
    }
    live_turns_by_key: dict[tuple, int] = {
        (r["topic"], r["agent"]): r["live_turns"] for r in live_turn_rows
    }

    agents_by_topic: dict[str, list[dict]] = {}
    for row in agent_rows:
        item = dict(row)
        topic = item.pop("topic")
        key = (topic, item["agent"])
        item["last_session_at"] = session_at_by_key.get(key) or item.get("last_session_at")
        item["last_adhoc_at"] = adhoc_at_by_key.get(key) or item.get("last_adhoc_at")
        item["session_turns"] = session_turns_by_key.get((topic, item["agent"]), 0)
        item["adhoc_turns"] = adhoc_turns_by_key.get((topic, item["agent"]), 0)
        item["agent_turns"] = agent_turns_by_key.get((topic, item["agent"]), 0)
        item["live_turns"] = live_turns_by_key.get((topic, item["agent"]), 0)
        agents_by_topic.setdefault(topic, []).append(item)

    result = []
    for row in topic_rows:
        item = dict(row)
        item["hidden"] = bool(item.get("hidden"))
        item["agents"] = agents_by_topic.get(item["name"], [])
        item["total_turns"] = sum(a["agent_turns"] for a in item["agents"])
        result.append(item)
    return result


def list_topics() -> list[dict]:
    with _connection() as conn:
        return [dict(r) for r in conn.execute(
            "SELECT topic AS name, sticky_agent AS agent FROM topics WHERE agent = '' ORDER BY topic"
        ).fetchall()]


def get_topic(name: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            "SELECT topic AS name, sticky_agent AS agent, hidden FROM topics WHERE topic = ? AND agent = ''",
            (name,),
        ).fetchone()
    return dict(row) if row else None


def upsert_topic(
    name: str,
    agent: Optional[str] = None,
    last_prompt: Optional[str] = None,
    last_model: Optional[str] = None,
    last_harness: Optional[str] = None,
    last_provider: Optional[str] = None,
    adhoc: bool = False,
) -> None:
    now = __import__('time').strftime("%Y-%m-%dT%H:%M:%SZ", __import__('time').gmtime())
    at = now if last_prompt else None
    with _connection() as conn:
        # Topic-level row
        conn.execute(
            """INSERT INTO topics (topic, agent, sticky_agent, sticky_adhoc, last_prompt, last_at, last_model, last_harness, last_provider)
               VALUES (?, '', ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(topic, agent) DO UPDATE SET
                 hidden       = 0,
                 sticky_agent = CASE WHEN excluded.sticky_agent IS NOT NULL THEN excluded.sticky_agent ELSE sticky_agent END,
                 sticky_adhoc = CASE WHEN excluded.sticky_agent IS NOT NULL THEN excluded.sticky_adhoc ELSE sticky_adhoc END,
                 last_prompt  = COALESCE(excluded.last_prompt, last_prompt),
                 last_at      = COALESCE(excluded.last_at, last_at),
                 last_model   = COALESCE(excluded.last_model, last_model),
                 last_harness = COALESCE(excluded.last_harness, last_harness),
                 last_provider = COALESCE(excluded.last_provider, last_provider)""",
            (name, agent, 1 if adhoc else 0, last_prompt, at, last_model, last_harness, last_provider),
        )
        # Agent-level row
        if agent:
            session_prompt = None if adhoc else last_prompt
            adhoc_prompt   = last_prompt if adhoc else None
            session_at = at if session_prompt else None
            adhoc_at = at if adhoc_prompt else None
            conn.execute(
                """INSERT INTO topics (topic, agent, last_prompt, last_adhoc_prompt, last_at, last_session_at, last_adhoc_at, last_model, last_harness, last_provider)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(topic, agent) DO UPDATE SET
                     last_prompt        = COALESCE(excluded.last_prompt, last_prompt),
                     last_adhoc_prompt  = COALESCE(excluded.last_adhoc_prompt, last_adhoc_prompt),
                     last_at            = COALESCE(excluded.last_at, last_at),
                     last_session_at    = COALESCE(excluded.last_session_at, last_session_at),
                     last_adhoc_at      = COALESCE(excluded.last_adhoc_at, last_adhoc_at),
                     last_model         = COALESCE(excluded.last_model, last_model),
                     last_harness       = COALESCE(excluded.last_harness, last_harness),
                     last_provider      = COALESCE(excluded.last_provider, last_provider)""",
                (name, agent, session_prompt, adhoc_prompt, at, session_at, adhoc_at, last_model, last_harness, last_provider),
            )


def set_topic_hidden(name: str, hidden: bool) -> bool:
    with _connection() as conn:
        cur = conn.execute(
            "UPDATE topics SET hidden = ? WHERE topic = ? AND agent = ''",
            (1 if hidden else 0, name),
        )
    return cur.rowcount > 0



def _cancel_watch_flow_rows(conn, flow_ids, reason):
    """Caller owns the deletion/migration transaction; keep terminal evidence."""
    now = _utc_now_iso()
    for flow_id in flow_ids:
        conn.execute("""UPDATE flow_runs SET status='cancelled', cancellation_reason=?,
            completed_at=COALESCE(completed_at,?) WHERE flow_run_id=?
            AND status NOT IN ('completed','failed','cancelled')""", (reason,now,flow_id))
        conn.execute("""UPDATE flow_steps SET status='cancelled', error=COALESCE(error,?),
            completed_at=COALESCE(completed_at,?),updated_at=? WHERE flow_run_id=?
            AND status NOT IN ('done','error','cancelled')""", (reason,now,now,flow_id))


def _stop_watch_flows_for_history_delete(conn, clause, parameters):
    selected = 'SELECT id FROM chat_messages WHERE ' + clause
    affected = conn.execute("""SELECT DISTINCT r.id,r.watch_id,r.flow_run_id,r.started_at
        FROM watch_runs r JOIN flow_steps s ON s.flow_run_id=r.flow_run_id
        WHERE s.user_msg_id IN (""" + selected + ") OR s.assistant_msg_id IN (" + selected + ")",
        (*parameters,*parameters)).fetchall()
    _cancel_watch_flow_rows(conn, [row['flow_run_id'] for row in affected], 'Flow history deleted')
    for row in affected:
        active = conn.execute("""UPDATE watch_runs SET state=?,outcome='flow_history_deleted',
            completed_at=strftime('%s','now') WHERE id=? AND state IN ('claimed','queued','running')""",
            ('ambiguous' if row['started_at'] is not None else 'cancelled',row['id'])).rowcount
        if active:
            conn.execute("""UPDATE watches SET status='paused',version=version+1,
                pause_reason='flow_history_deleted',claim_token=NULL,lease_until=NULL
                WHERE id=? AND status='active'""", (row['watch_id'],))
            # Terminate surviving queued messages, including those of other members.
            pending = conn.execute("""SELECT * FROM chat_messages WHERE flow_run_id=?
                AND role='assistant' AND status='pending'""", (row['flow_run_id'],)).fetchall()
            for message in pending:
                conn.execute("UPDATE chat_messages SET status='cancelled' WHERE id=?", (message['id'],))
                _insert_realtime_event(conn, 'message.changed', message['topic'], message['agent'], message['id'], None,
                    dict(id=message['id'],role='assistant',status='cancelled',watch_run_id=row['id']))

def delete_topic(name: str) -> bool:
    with _connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        flow_ids = [r[0] for r in conn.execute("""SELECT f.flow_run_id FROM flow_runs f
            WHERE (f.watch_owned=1 AND EXISTS
                (SELECT 1 FROM flow_steps s WHERE s.flow_run_id=f.flow_run_id AND s.topic=?))
            OR EXISTS (SELECT 1 FROM watch_runs r JOIN watches w ON w.id=r.watch_id
                WHERE r.flow_run_id=f.flow_run_id AND w.topic=?)""", (name,name))]
        _cancel_watch_flow_rows(conn, flow_ids, 'Watch topic deleted')
        conn.execute("DELETE FROM watch_runs WHERE watch_id IN (SELECT id FROM watches WHERE topic=?)", (name,))
        conn.execute("DELETE FROM watches WHERE topic=?", (name,))
        conn.execute(
            "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE topic=? AND role='assistant')",
            (name,),
        )
        conn.execute(
            "DELETE FROM message_annotations WHERE msg_id IN (SELECT id FROM chat_messages WHERE topic=?)",
            (name,),
        )
        conn.execute("DELETE FROM topic_sessions WHERE topic = ?", (name,))
        conn.execute("DELETE FROM chat_messages WHERE topic = ?", (name,))
        cur = conn.execute("DELETE FROM topics WHERE topic = ?", (name,))
    return cur.rowcount > 0


def delete_topic_agent(topic: str, agent: str, adhoc: Optional[bool] = None) -> None:
    with _connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        # Keep durable run history while detaching only messages being removed.
        clause = "topic=? AND agent=?"
        if adhoc is not None:
            clause += " AND adhoc=1" if adhoc else " AND (adhoc=0 OR adhoc IS NULL)"
        _stop_watch_flows_for_history_delete(conn, clause, (topic, agent))
        for column in ('user_msg_id', 'assistant_msg_id'):
            conn.execute("UPDATE watch_runs SET " + column + "=NULL WHERE " + column +
                         " IN (SELECT id FROM chat_messages WHERE " + clause + ")", (topic, agent))
        if adhoc is None:
            conn.execute(
                "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE topic=? AND agent=? AND role='assistant')",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM message_annotations WHERE msg_id IN (SELECT id FROM chat_messages WHERE topic=? AND agent=?)",
                (topic, agent),
            )
            conn.execute("DELETE FROM chat_messages WHERE topic=? AND agent=?", (topic, agent))
            conn.execute("DELETE FROM topic_sessions WHERE topic=? AND agent=?", (topic, agent))
            conn.execute("DELETE FROM topics WHERE topic=? AND agent=?", (topic, agent))
        elif adhoc:
            conn.execute(
                "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE topic=? AND agent=? AND adhoc=1 AND role='assistant')",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM message_annotations WHERE msg_id IN (SELECT id FROM chat_messages WHERE topic=? AND agent=? AND adhoc=1)",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM chat_messages WHERE topic=? AND agent=? AND adhoc=1",
                (topic, agent),
            )
            conn.execute(
                "UPDATE topics SET last_adhoc_prompt=NULL, last_adhoc_at=NULL WHERE topic=? AND agent=?",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM topics WHERE topic=? AND agent=? AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE topic=? AND agent=?)",
                (topic, agent, topic, agent),
            )
        else:
            conn.execute(
                "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE topic=? AND agent=? AND (adhoc=0 OR adhoc IS NULL) AND role='assistant')",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM message_annotations WHERE msg_id IN (SELECT id FROM chat_messages WHERE topic=? AND agent=? AND (adhoc=0 OR adhoc IS NULL))",
                (topic, agent),
            )
            # User rows do not carry the assistant turn's adhoc flag. An
            # adhoc assistant can therefore survive this filtered delete
            # while referencing a user row that is about to be removed.
            # Detach surviving replies before the foreign key is enforced.
            conn.execute(
                """UPDATE chat_messages SET reply_to=NULL
                   WHERE reply_to IN (
                       SELECT id FROM chat_messages
                       WHERE topic=? AND agent=? AND (adhoc=0 OR adhoc IS NULL)
                   )
                     AND NOT (topic=? AND agent=? AND (adhoc=0 OR adhoc IS NULL))""",
                (topic, agent, topic, agent),
            )
            conn.execute(
                "DELETE FROM chat_messages WHERE topic=? AND agent=? AND (adhoc=0 OR adhoc IS NULL)",
                (topic, agent),
            )
            conn.execute("DELETE FROM topic_sessions WHERE topic=? AND agent=?", (topic, agent))
            conn.execute(
                "UPDATE topics SET last_prompt=NULL, last_session_at=NULL WHERE topic=? AND agent=?",
                (topic, agent),
            )
            conn.execute(
                "DELETE FROM topics WHERE topic=? AND agent=? AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE topic=? AND agent=?)",
                (topic, agent, topic, agent),
            )


def get_topic_agent_history(topic: str) -> list[dict]:
    """Return agents used in a topic with mode-specific last prompts."""
    with _connection() as conn:
        rows = conn.execute(
            """SELECT agent, last_prompt, last_adhoc_prompt
               FROM topics
               WHERE topic = ? AND agent != ''
               ORDER BY last_at DESC""",
            (topic,),
        ).fetchall()
    return [dict(r) for r in rows]


# ── chat messages ─────────────────────────────────────────────────────────────

def _like_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _flow_route_variants(flow_route: str) -> list[str]:
    route = (flow_route or "").strip()
    match = re.fullmatch(r"#(\w+)@(\w+)(!)?>@(\w+)(!)?", route)
    if not match:
        return [route] if route else []
    if match.group(3) or match.group(5):
        return [route]
    topic, origin, target = match.group(1), match.group(2), match.group(4)
    return [
        f"#{topic}@{origin}>@{target}",
        f"#{topic}@{origin}!>@{target}",
        f"#{topic}@{origin}>@{target}!",
        f"#{topic}@{origin}!>@{target}!",
    ]


def _flow_route_filter_clause(flow_route: str, msg_alias: str = "m") -> tuple[str, list]:
    routes = _flow_route_variants(flow_route)
    if not routes:
        return "0", []

    params: list = []
    placeholders = ",".join("?" for _ in routes)
    clauses = [f"{msg_alias}.flow_route IN ({placeholders})"]
    params.extend(routes)

    target_clauses = []
    target_params: list = []
    origin_clauses = []
    origin_params: list = []
    for route in routes:
        route_like = f"%Route: {_like_escape(route)}%"
        target_clauses.append(
            f"""EXISTS (
                SELECT 1 FROM chat_messages pu
                WHERE pu.id = {msg_alias}.reply_to
                  AND pu.source = 'workflow'
                  AND pu.content LIKE ? ESCAPE '\\'
            )"""
        )
        target_params.append(route_like)

        match = re.fullmatch(r"#(\w+)@(\w+)(!)?>@(\w+)(!)?", route)
        if match:
            origin_clauses.append(
                f"""({msg_alias}.topic = ? AND {msg_alias}.agent = ?
                    AND COALESCE({msg_alias}.adhoc, 0) = ?
                    AND EXISTS (
                        SELECT 1 FROM chat_messages su
                        WHERE su.role = 'user'
                          AND su.source = 'workflow'
                          AND su.topic = {msg_alias}.topic
                          AND su.content LIKE ? ESCAPE '\\'
                          AND su.id > {msg_alias}.id
                    ))"""
            )
            origin_params.extend([match.group(1).lower(), match.group(2), 1 if match.group(3) else 0, route_like])

    clauses.extend(target_clauses)
    clauses.extend(origin_clauses)
    params.extend(target_params)
    params.extend(origin_params)
    return "(" + " OR ".join(clauses) + ")", params


def _route_from_handoff_prompt(prompt: Optional[str]) -> Optional[str]:
    match = re.search(r"(?:^|\n)Route:\s*(#\w+@\w+!?>@\w+!?)(?:\s|$)", prompt or "")
    return match.group(1) if match else None


def _attach_history_routes(conn, row):
    row["flow_route"] = _infer_origin_flow_route(conn, row)
    if row.get("source") == "continuation":
        # The remaining steps are cleared on early stop. Count linked passes
        # instead so completed headers retain their original position.
        loop = conn.execute("""WITH RECURSIVE lineage(msg_id, parent_id) AS (
                SELECT msg_id, parent_id FROM remote_turns WHERE msg_id=?
                UNION
                SELECT r.msg_id, r.parent_id FROM remote_turns r JOIN lineage l ON r.msg_id=l.parent_id
            )
            SELECT c.loop_passes,
                1+(SELECT count(*) FROM continuations x WHERE x.origin_parent_id=c.origin_parent_id
                   AND x.child_id<=c.child_id), origin.adhoc, u.lookback
            FROM continuations c JOIN chat_messages origin ON origin.id=c.origin_parent_id
            LEFT JOIN chat_messages u ON u.id=origin.reply_to
            WHERE c.child_id=? AND c.loop_passes>0
            UNION ALL
            SELECT json_extract(payload,'$.loop_passes'), depth+1, json_extract(payload,'$.adhoc'),
                (SELECT u.lookback FROM lineage l JOIN chat_messages a ON a.id=l.msg_id
                 JOIN chat_messages u ON u.id=a.reply_to WHERE l.parent_id IS NULL)
            FROM remote_turns WHERE msg_id=? AND json_extract(payload,'$.loop_passes')>0""",
            (row["id"], row["id"], row["id"])).fetchone()
        if loop:
            row.update(loop_passes=loop[0], loop_pass=loop[1], loop_adhoc=bool(loop[2]), loop_lookback=loop[3])
    if (row["topic"] or "").startswith("peer_"):
        label = conn.execute("SELECT display_topic FROM peer_lane_labels WHERE lane=?",
                             (row["topic"],)).fetchone()
        if label:
            row["display_topic"] = label[0]


def _infer_origin_flow_route(conn: sqlite3.Connection, row: dict) -> Optional[str]:
    if row.get("flow_route") or row.get("prompt_source") == "workflow":
        return row.get("flow_route")
    if row.get("id") is None or not row.get("topic") or not row.get("agent"):
        return row.get("flow_route")
    route_rows = conn.execute(
        """SELECT content
           FROM chat_messages
           WHERE role = 'user'
             AND source = 'workflow'
             AND topic = ?
             AND id > ?
             AND content LIKE '%Route: %'
           ORDER BY id ASC
           LIMIT 20""",
        (row["topic"], row["id"]),
    ).fetchall()
    for route_row in route_rows:
        route = _route_from_handoff_prompt(route_row["content"])
        parts = re.fullmatch(r"#(\w+)@(\w+)(!)?>@(\w+)(!)?", route or "")
        if (
            parts
            and parts.group(1).lower() == row["topic"]
            and parts.group(2) == row["agent"]
            and bool(parts.group(3)) == bool(row.get("adhoc"))
        ):
            return route
    return row.get("flow_route")

def insert_user_message(
    topic: str, agent: Optional[str],
    content: str, context_ids: Optional[list[int]] = None,
    mem: bool = False,
    mem_revision: Optional[str] = None,
    lookback: int = 0,
    source: str = "human",
    flow_run_id: Optional[str] = None,
    flow_route: Optional[str] = None,
    flow_step_id: Optional[str] = None,
    attached_paths: Optional[list[str]] = None,
    forwarded: Optional[dict] = None,
) -> int:
    if source not in {"human", "workflow", "diff_viewer", "continuation", "peer"}:
        source = "human"
    if context_ids or mem or mem_revision or attached_paths or forwarded:
        context = {"pins": context_ids or [], "mem": mem}
        if forwarded:
            context["forwarded"] = forwarded
        if mem_revision:
            context["mem_revision"] = mem_revision
        if attached_paths:
            context["attached_paths"] = attached_paths
        context_json = json.dumps(context)
    else:
        context_json = None
    with _connection() as conn:
        cur = conn.execute(
            """INSERT INTO chat_messages
               (topic, agent, role, source, content, status, context, lookback, flow_run_id, flow_route, flow_step_id)
               VALUES (?, ?, 'user', ?, ?, 'done', ?, ?, ?, ?, ?)""",
            (topic, agent, source, content, context_json, lookback, flow_run_id, flow_route, flow_step_id),
        )
        _insert_realtime_event(conn, "message.changed", topic, agent, cur.lastrowid, None, {
            "id": cur.lastrowid, "role": "user", "status": "done", "content": content,
        })
        return cur.lastrowid


def insert_assistant_message(
    topic: str, agent: Optional[str],
    reply_to: int, adhoc: bool = False,
    flow_run_id: Optional[str] = None,
    flow_route: Optional[str] = None,
    source: str = "human",
    flow_step_id: Optional[str] = None,
) -> int:
    with _connection() as conn:
        cur = conn.execute(
            """INSERT INTO chat_messages
               (topic, agent, role, source, reply_to, status, adhoc, flow_run_id, flow_route, flow_step_id)
               VALUES (?, ?, 'assistant', ?, ?, 'pending', ?, ?, ?, ?)""",
            (topic, agent, source, reply_to, 1 if adhoc else 0, flow_run_id, flow_route, flow_step_id),
        )
        _insert_realtime_event(conn, "message.changed", topic, agent, cur.lastrowid, None, {
            "id": cur.lastrowid, "role": "assistant", "status": "pending", "reply_to": reply_to,
        })
        return cur.lastrowid


def _ensure_session_turn_index(conn: sqlite3.Connection, msg_id: int, session_id: Optional[str]) -> Optional[int]:
    if not session_id:
        return None
    row = conn.execute(
        """SELECT role, adhoc, session_id, session_turn_index FROM chat_messages
           WHERE id = ?""",
        (msg_id,),
    ).fetchone()
    if not row or row["role"] != "assistant" or row["adhoc"]:
        return None
    if row["session_turn_index"] is not None:
        if row["session_id"] is None:
            conn.execute(
                "UPDATE chat_messages SET session_id = ? WHERE id = ? AND session_id IS NULL",
                (session_id, msg_id),
            )
        return int(row["session_turn_index"])
    prev = conn.execute(
        """SELECT COALESCE(MAX(session_turn_index), 0)
           FROM chat_messages
           WHERE session_id = ? AND role = 'assistant'
             AND COALESCE(adhoc, 0) = 0 AND id != ?""",
        (session_id, msg_id),
    ).fetchone()[0] or 0
    turn_index = int(prev) + 1
    conn.execute(
        """UPDATE chat_messages SET session_id = COALESCE(session_id, ?), session_turn_index = ?
           WHERE id = ? AND session_turn_index IS NULL""",
        (session_id, turn_index, msg_id),
    )
    return turn_index


def ensure_session_turn_index(msg_id: int, session_id: Optional[str]) -> Optional[int]:
    with _connection() as conn:
        return _ensure_session_turn_index(conn, msg_id, session_id)


def get_session_turn_boundaries(session_id: str) -> list[dict]:
    """Ordered (msg_id, turn_index, time_ms) for every completed turn squid
    recorded against this session_id -- squid's own turn grouping, which a
    raw session log (jsonl file or opencode's SQLite rows) has no notion of
    on its own. `created_at` is when the turn's prompt was sent, i.e. the
    start of everything that turn's log entries belong to."""
    from datetime import datetime, timezone
    with _connection() as conn:
        rows = conn.execute(
            """SELECT id AS msg_id, session_turn_index, created_at
               FROM chat_messages
               WHERE session_id = ? AND role = 'assistant' AND session_turn_index IS NOT NULL
               ORDER BY session_turn_index""",
            (session_id,),
        ).fetchall()
    out = []
    for row in rows:
        d = dict(row)
        dt = datetime.fromisoformat(d["created_at"].replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        out.append({
            "msg_id": d["msg_id"],
            "turn_index": d["session_turn_index"],
            "time_ms": int(dt.timestamp() * 1000),
        })
    return out


def attach_assistant_session(msg_id: int, session_id: Optional[str]) -> bool:
    if not session_id:
        return False
    with _connection() as conn:
        cur = conn.execute(
            """UPDATE chat_messages
               SET session_id = COALESCE(session_id, ?)
               WHERE id = ? AND role = 'assistant'""",
            (session_id, msg_id),
        )
        return cur.rowcount > 0


def rebind_pending_assistant_session(msg_id: int, session_id: Optional[str]) -> bool:
    """Replace enqueue-time session metadata before a queued turn starts."""
    with _connection() as conn:
        cur = conn.execute(
            """UPDATE chat_messages SET session_id = ?
               WHERE id = ? AND role = 'assistant' AND status = 'pending'
                 AND session_turn_index IS NULL""",
            (session_id, msg_id),
        )
        return cur.rowcount > 0


def update_assistant_message(
    msg_id: int, content: str, session_id: Optional[str], status: str = "done",
    context: Optional[str] = None,
    status_raw: Optional[str] = None,
    only_if_pending: bool = False,
    completed_at: Optional[str] = None,
) -> None:
    if status == "done":
        status_raw = _sanitize_status_raw(content, status_raw)
    terminal = status in {"done", "error", "cancelled"}
    with _connection() as conn:
        if only_if_pending:
            cur = conn.execute(
                "UPDATE chat_messages SET content=?, session_id=COALESCE(session_id, ?), status=?, context=?, status_raw=?,"
                " completed_at=CASE WHEN ? THEN COALESCE(?, completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) ELSE completed_at END"
                " WHERE id=? AND status='pending'",
                (content, session_id, status, context, status_raw, 1 if terminal else 0, completed_at, msg_id),
            )
            index_turn = bool(cur.rowcount)
        else:
            cur = conn.execute(
                "UPDATE chat_messages SET content=?, session_id=COALESCE(session_id, ?), status=?, context=?, status_raw=?,"
                " completed_at=CASE WHEN ? THEN COALESCE(?, completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) ELSE completed_at END"
                " WHERE id=?",
                (content, session_id, status, context, status_raw, 1 if terminal else 0, completed_at, msg_id),
            )
            index_turn = terminal
        row = conn.execute("SELECT topic, agent, session_id FROM chat_messages WHERE id=?", (msg_id,)).fetchone()
        if index_turn and row:
            # A session id means the harness actually started the turn and
            # spent tokens, so any terminal outcome (done/error/cancelled)
            # counts as a real turn — not just a clean completion. Use the
            # row's actual (post-COALESCE) session_id, not this call's own
            # parameter: runners.py's mid-stream _attach_session may have
            # already persisted it while this caller's local session_id is
            # still None (e.g. an error/timeout before the harness's final
            # stats event) — matching mark_assistant_cancelled/
            # mark_orphaned_pending, which both read it off the row too.
            _ensure_session_turn_index(conn, msg_id, row["session_id"])
        if cur.rowcount and row:
            _insert_realtime_event(conn, "message.changed", row["topic"], row["agent"], msg_id, None, {
                "id": msg_id, "role": "assistant", "status": status, "content": content,
                "session_id": session_id,
            })


def _run_event_cancel_snapshot(conn: sqlite3.Connection, msg_id: int) -> dict:
    return _run_event_snapshot(conn, msg_id)


def _run_event_snapshot(conn: sqlite3.Connection, msg_id: int) -> dict:
    rows = conn.execute(
        "SELECT event_type, payload FROM run_events WHERE msg_id=? ORDER BY seq",
        (msg_id,),
    ).fetchall()
    text = "".join(row["payload"] or "" for row in rows if row["event_type"] == "text")
    status_raw = "".join(row["payload"] or "" for row in rows if row["event_type"] == "status")
    tools = []
    session_id = None
    for row in rows:
        payload = row["payload"]
        if row["event_type"] == "tool" and payload:
            try:
                tools.append(json.loads(payload))
            except Exception:
                tools.append(payload)
        elif row["event_type"] == "stats" and payload and not session_id:
            try:
                stats = json.loads(payload)
            except Exception:
                stats = {}
            session_id = stats.get("session_id") or None
    return {
        "text": text or None,
        "status_raw": _sanitize_status_raw(text, status_raw) or status_raw or None,
        "context": json.dumps(tools) if tools else None,
        "session_id": session_id,
    }


def get_run_event_snapshot(msg_id: int) -> dict:
    with _connection() as conn:
        return _run_event_snapshot(conn, msg_id)


def mark_assistant_cancelled(msg_id: int, reason: str = "Cancelled") -> bool:
    from .continuations import freeze_loop_for_message
    with _connection() as conn:
        now = _utc_now_iso()
        conn.execute("BEGIN IMMEDIATE")
        # Topic stop and queue drains also use this path. Freeze the loop even
        # if the selected pass already finished and handed off to a successor.
        freeze_loop_for_message(conn, msg_id)
        snapshot = _run_event_cancel_snapshot(conn, msg_id)
        cur = conn.execute(
            """UPDATE chat_messages
               SET content = COALESCE(NULLIF(content, ''), ?, ?),
                   session_id = COALESCE(session_id, ?),
                   context = COALESCE(context, ?),
                   status = 'cancelled',
                   status_raw = COALESCE(NULLIF(status_raw, ''), ?, ?),
                   completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
               WHERE id = ? AND role = 'assistant' AND status = 'pending'""",
            (
                snapshot["text"], reason,
                snapshot["session_id"],
                snapshot["context"],
                snapshot["status_raw"], reason,
                msg_id,
            ),
        )
        if cur.rowcount:
            row = conn.execute("SELECT topic, agent, content, session_id FROM chat_messages WHERE id=?", (msg_id,)).fetchone()
            _insert_realtime_event(conn, "message.changed", row["topic"], row["agent"], msg_id, None, {
                "id": msg_id, "role": "assistant", "status": "cancelled", "content": row["content"] or "",
            })
            _cancel_flow_step_for_message(conn, msg_id, now, reason)
            # A cancelled turn that reached a session id still spent tokens, so
            # it earns a turn index just like a clean completion would.
            _ensure_session_turn_index(conn, msg_id, row["session_id"])
        return cur.rowcount > 0


def _sanitize_status_raw(content: Optional[str], status_raw: Optional[str]) -> Optional[str]:
    if not content or not status_raw:
        return status_raw
    final_text = content.strip()
    trace_text = status_raw.strip()
    if not final_text or not trace_text:
        return status_raw
    if trace_text == final_text:
        return None
    stripped = False
    while trace_text.endswith(final_text):
        trace_text = trace_text[: -len(final_text)].rstrip()
        stripped = True
        if not trace_text:
            return None
    if stripped:
        return trace_text or None
    return status_raw


def record_codex_provider_home(msg_id: int, home: str, account: Optional[str] = None, harness: str = "codex") -> None:
    with _connection() as conn:
        conn.execute(
            "UPDATE chat_messages SET codex_provider_home=?, codex_provider_account=?, subscription_harness=? WHERE id=?",
            (home, account, harness, msg_id),
        )


def get_codex_turn_bindings(msg_ids: list[int]) -> dict[int, tuple[str, Optional[str]]]:
    """Read internal account fingerprints without adding them to message APIs."""
    placeholders = ",".join("?" for _ in msg_ids)
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT id, codex_provider_home, codex_provider_account FROM chat_messages
                WHERE codex_provider_home IS NOT NULL AND id IN ({placeholders})""",
            msg_ids,
        )
        return {row["id"]: (row["codex_provider_home"], row["codex_provider_account"]) for row in rows}


def get_codex_provider_home(agent: str, session_id: str) -> Optional[tuple[str, str]]:
    with _connection() as conn:
        row = conn.execute(
            """SELECT codex_provider_home, subscription_harness FROM chat_messages
               WHERE agent=? AND session_id=? AND codex_provider_home IS NOT NULL
               ORDER BY id DESC LIMIT 1""",
            (agent, session_id),
        ).fetchone()
        return (row["codex_provider_home"], row["subscription_harness"] or "codex") if row else None


def update_message_quota_snapshot(msg_id: int, before: float, after: float) -> bool:
    delta = round(after - before, 4)
    with _connection() as conn:
        row = conn.execute("SELECT codex_provider_home FROM chat_messages WHERE id=?", (msg_id,)).fetchone()
        if (row and row["codex_provider_home"]) or conn.execute(
                "SELECT 1 FROM remote_turns WHERE msg_id=?", (msg_id,)).fetchone():
            return False
        conn.execute(
            "UPDATE chat_messages SET quota_before=?, quota_after=?, quota_delta=?"
            " WHERE id=? AND role='assistant'",
            (before, after, delta, msg_id),
        )
        return True


# ── topic sessions ────────────────────────────────────────────────────────────

def get_topic_agents(topic: str) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT agent, session_id, cwd, created_at FROM topic_sessions WHERE topic=? ORDER BY agent",
            (topic,),
        ).fetchall()
    return [dict(r) for r in rows]


def get_topic_session(topic: str, agent: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            "SELECT session_id, cwd, runtime_fingerprint FROM topic_sessions WHERE topic=? AND agent=?",
            (topic, agent),
        ).fetchone()
    return dict(row) if row else None


def get_session_turn_count(session_id: str) -> int:
    with _connection() as conn:
        row = conn.execute(
            """SELECT COALESCE(MAX(session_turn_index), 0) AS count
               FROM chat_messages
               WHERE session_id=? AND role='assistant' AND adhoc=0""",
            (session_id,),
        ).fetchone()
    return int(row["count"] or 0) if row else 0


_invalidated_session_ids: set[str] = set()


def set_topic_session(topic: str, agent: str, session_id: str, cwd: Optional[str],
                      runtime_fingerprint: Optional[str] = None) -> None:
    if session_id in _invalidated_session_ids:
        _invalidated_session_ids.discard(session_id)
        return
    with _connection() as conn:
        conn.execute(
            """INSERT INTO topic_sessions (topic, agent, session_id, cwd, runtime_fingerprint) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(topic, agent) DO UPDATE SET session_id=excluded.session_id,
                 cwd=excluded.cwd,
                 runtime_fingerprint=excluded.runtime_fingerprint""",
            (topic, agent, session_id, cwd, runtime_fingerprint),
        )


def clear_topic_session(topic: str, agent: str) -> None:
    with _connection() as conn:
        row = conn.execute(
            "SELECT session_id FROM topic_sessions WHERE topic=? AND agent=?", (topic, agent)
        ).fetchone()
        if row:
            _invalidated_session_ids.add(row["session_id"])
        conn.execute("DELETE FROM topic_sessions WHERE topic=? AND agent=?", (topic, agent))


def get_session_injected_context(session_id: str) -> dict:
    """Return context injected by user prompts belonging to this backend session."""
    with _connection() as conn:
        rows = conn.execute(
            """SELECT u.context
               FROM chat_messages AS u
               JOIN chat_messages AS a ON a.reply_to = u.id
               WHERE a.session_id=? AND a.status='done' AND u.role='user' AND u.context IS NOT NULL
               ORDER BY u.id""",
            (session_id,),
        ).fetchall()
    ids: list[int] = []
    attached_paths: list[str] = []
    memory_injected = False
    memory_revision: Optional[str] = None
    for row in rows:
        try:
            v = json.loads(row["context"])
            if isinstance(v, list):
                ids.extend(v)
            elif isinstance(v, dict):
                ids.extend(v.get("pins") or [])
                attached_paths.extend(v.get("attached_paths") or [])
                if v.get("mem"):
                    memory_injected = True
                if v.get("mem_revision"):
                    memory_injected = True
                    memory_revision = v["mem_revision"]
        except Exception:
            pass
    return {
        "injected_ids": list(dict.fromkeys(ids)),  # dedupe preserving order
        "attached_paths": list(dict.fromkeys(attached_paths)),
        "memory_injected": memory_injected,
        "memory_revision": memory_revision,
    }


def get_session_injected_ids(session_id: str) -> list[int]:
    """Return all pin IDs that were injected in user messages belonging to this session."""
    return get_session_injected_context(session_id)["injected_ids"]


# ── context history ────────────────────────────────────────────────────────────

def get_context_history(
    topic: str, limit: int, agent: Optional[str] = None, *,
    excluded_ids: Optional[list[int]] = None,
) -> tuple[list[dict], list[int]]:
    """Return up to `limit` recent non-adhoc exchanges for a topic as context.
    Returns (formatted_history, message_ids) where message_ids are the assistant row IDs included."""
    if limit <= 0:
        return [], []
    _join = """FROM chat_messages a
               JOIN chat_messages u ON u.id = a.reply_to
               WHERE a.topic = ? AND a.role = 'assistant' AND a.status = 'done'
                 AND COALESCE(a.adhoc, 0) = 0
                 AND u.content IS NOT NULL AND a.content IS NOT NULL"""
    sel = "SELECT a.id, u.content AS user_content, a.content AS asst_content "
    agent_clause = " AND a.agent = ?" if agent else ""
    params: tuple = (topic, agent, limit) if agent else (topic, limit)
    with _connection() as conn:
        rows = conn.execute(
            f"{sel}{_join}{agent_clause} ORDER BY a.id DESC LIMIT ?", params,
        ).fetchall()

    result = []
    ids = []
    excluded = set(excluded_ids or [])
    for row in reversed(rows):
        if row["id"] in excluded:
            continue
        ids.append(row["id"])
        result.extend([
            {"role": "user",      "content": row["user_content"]},
            {"role": "assistant", "content": row["asst_content"]},
        ])
    return result, ids


def _gitdiff_context_summary(context: Optional[str]) -> str:
    if not context:
        return ""
    try:
        tools = json.loads(context)
    except Exception:
        return ""
    if not isinstance(tools, list):
        return ""

    blocks = []
    for tool in tools:
        if not isinstance(tool, dict) or tool.get("name") not in ("GitDiff", "Remote GitDiff"):
            continue
        if tool["name"] == "Remote GitDiff":
            tool = tool.get("input")
        if not isinstance(tool, dict) or not isinstance(tool.get("files"), list):
            continue
        files = [f for f in tool["files"] if isinstance(f, dict) and f.get("path")]
        if not files:
            continue

        repo = tool.get("repo") or tool.get("source") or tool.get("cwd")
        file_count = tool.get("file_count") or len(files)
        additions = tool.get("additions")
        deletions = tool.get("deletions")
        total = f"{file_count} file{'s' if file_count != 1 else ''}"
        if isinstance(additions, int) and isinstance(deletions, int):
            total = f"{total}, +{additions} -{deletions}"

        lines = ["Changed files from this response:", "<changed_files>"]
        if repo:
            lines.append(f"Repo: {repo}")
        lines.append(f"Summary: {total}")
        stat = tool["stat"].strip() if isinstance(tool.get("stat"), str) else ""
        if stat:
            lines.extend(["Stat:", stat])
        lines.append("Files:")
        for f in files:
            status = f.get("status") or "?"
            path = f.get("path")
            old_path = f.get("old_path")
            if old_path and old_path != path:
                lines.append(f"- {status} {old_path} -> {path}")
            else:
                lines.append(f"- {status} {path}")
        lines.append("</changed_files>")
        blocks.append("\n".join(lines))

    return "\n\n".join(blocks)


def _sanitize_pinned_assistant_content(content: str) -> str:
    content = _CHANGED_FILES_BLOCK_RE.sub("", content).rstrip()
    return _SQUID_WORKTREE_PATH_RE.sub("[temporary Squid worktree]", content)


def get_messages_by_ids(ids: list[int]) -> list[dict]:
    """Fetch specific assistant messages by ID as context history pairs.
    Returns [user, asst, ...] dicts in ascending ID order. Only done or error
    rows with content; error replies are labelled so they read as failures."""
    if not ids:
        return []
    placeholders = ",".join("?" * len(ids))
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT a.id, a.topic, a.agent, a.status, u.content AS user_content, a.content AS asst_content, a.context
                FROM chat_messages a
                JOIN chat_messages u ON u.id = a.reply_to
                WHERE a.id IN ({placeholders})
                  AND a.role = 'assistant' AND a.status IN ('done', 'error')
                  AND a.content IS NOT NULL AND u.content IS NOT NULL
                ORDER BY a.id ASC""",
            ids,
        ).fetchall()
    result = []
    for row in rows:
        asst_content = _sanitize_pinned_assistant_content(row["asst_content"])
        if row["status"] == "error":
            asst_content = f"[This turn failed with an error]\n{asst_content}"
        gitdiff_summary = _gitdiff_context_summary(row["context"])
        if gitdiff_summary:
            asst_content = f"{asst_content.rstrip()}\n\n{gitdiff_summary}"
        result.extend([
            {"role": "user",      "content": row["user_content"], "topic": row["topic"], "agent": row["agent"]},
            {"role": "assistant", "content": asst_content,        "topic": row["topic"], "agent": row["agent"]},
        ])
    return result


def get_message_previews(ids: list[int], max_chars: int = 120) -> list[dict]:
    if not ids:
        return []
    placeholders = ",".join("?" * len(ids))
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT m.id,
                       substr(
                         COALESCE(NULLIF(trim(m.content), ''), NULLIF(trim(u.content), ''), '(empty)'),
                         1,
                         ?
                       ) AS preview
                FROM chat_messages m
                LEFT JOIN chat_messages u ON m.reply_to = u.id
                WHERE m.id IN ({placeholders})
                ORDER BY m.id ASC""",
            [max_chars, *ids],
        ).fetchall()
    return [{"id": row["id"], "preview": row["preview"] or "(empty)"} for row in rows]


def get_topic_messages_for_period(
    topic: str, since_iso: str, until_iso: str,
    agent: Optional[str] = None,
) -> list[dict]:
    """Return [user, asst, ...] pairs for a topic within [since_iso, until_iso).
    Pass agent= to scope to a single agent's turns; omit for all agents."""
    clause = "AND a.agent = ?" if agent else ""
    params: list = [topic, since_iso, until_iso] + ([agent] if agent else [])
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT u.content AS user_content, a.content AS asst_content
               FROM chat_messages a
               JOIN chat_messages u ON u.id = a.reply_to
               WHERE a.topic = ?
                 AND a.role = 'assistant'
                 AND a.status = 'done'
                 AND COALESCE(a.adhoc, 0) = 0
                 AND a.content IS NOT NULL
                 AND a.created_at >= ?
                 AND a.created_at < ?
                 {clause}
               ORDER BY a.id ASC""",
            params,
        ).fetchall()
    result = []
    for r in rows:
        result.append({"role": "user",      "content": r["user_content"] or ""})
        result.append({"role": "assistant", "content": r["asst_content"] or ""})
    return result


def get_flow_run_messages(flow_run_id: str) -> list[dict]:
    """All chat_messages rows for one Squid Flow run, ascending by id — the
    full step sequence used to derive what (if anything) runs next."""
    with _connection() as conn:
        rows = conn.execute(
            """SELECT id, role, topic, agent, source, reply_to, adhoc, content, status, context,
                      flow_step_id, flow_route, created_at
               FROM chat_messages
               WHERE flow_run_id = ?
               ORDER BY id""",
            (flow_run_id,),
        ).fetchall()
        return [dict(row) for row in rows]


def get_flow_run_id_for_message(msg_id: int) -> Optional[str]:
    with _connection() as conn:
        row = conn.execute(
            "SELECT flow_run_id FROM chat_messages WHERE id = ?",
            (msg_id,),
        ).fetchone()
        return row["flow_run_id"] if row else None


def get_flow_run_ids_with_row_counts(counts: tuple[int, ...]) -> list[str]:
    """Distinct flow_run_ids whose total message count matches one of `counts` —
    used to cheaply narrow a boot-time sweep to runs that look mid-chain rather
    than complete."""
    placeholders = ",".join("?" * len(counts))
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT m.flow_run_id FROM chat_messages m
                LEFT JOIN flow_runs r ON r.flow_run_id=m.flow_run_id
                WHERE m.flow_run_id IS NOT NULL
                  AND (r.flow_run_id IS NULL OR r.execution_mode='shadow')
                GROUP BY m.flow_run_id
                HAVING COUNT(*) IN ({placeholders})""",
            counts,
        ).fetchall()
        return [row["flow_run_id"] for row in rows]


def mark_orphaned_pending(before_created_at: Optional[str] = None) -> int:
    with _connection() as conn:
        where = "status='pending' AND role='assistant' AND id NOT IN (SELECT msg_id FROM remote_turns) AND NOT EXISTS (SELECT 1 FROM watch_runs wr WHERE wr.assistant_msg_id=chat_messages.id)"
        params: list[str] = []
        if before_created_at:
            where += " AND created_at < ?"
            params.append(before_created_at)
        rows = conn.execute(
            f"SELECT id, session_id FROM chat_messages WHERE {where}",
            params,
        ).fetchall()
        count = 0
        for row in rows:
            final_text, status_raw = _completed_run_snapshot(conn, row["id"]) or (None, None)
            if final_text:
                conn.execute(
                    """UPDATE chat_messages
                       SET content=?, status='done', status_raw=COALESCE(status_raw, ?),
                           completed_at=COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
                       WHERE id=?""",
                    (final_text, status_raw, row["id"]),
                )
                _ensure_session_turn_index(conn, row["id"], row["session_id"])
            else:
                conn.execute(
                    """UPDATE chat_messages
                       SET content='Interrupted — the squid server restarted before this turn finished.',
                           status='error',
                           completed_at=COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
                       WHERE id=?""",
                    (row["id"],),
                )
                _ensure_session_turn_index(conn, row["id"], row["session_id"])
            count += 1
        return count


# Only the originating prompt carries the requested pass count. Continuation
# passes have their own rows and must not look like new loops in history.
_PROMPT_LOOP_PASSES = """COALESCE((
    SELECT c.loop_passes FROM continuations c
    WHERE c.parent_id = m.id AND c.origin_parent_id = m.id AND c.loop_passes > 0
),(SELECT json_extract(r.payload,'$.loop_passes') FROM remote_turns r
   WHERE r.msg_id=m.id AND r.parent_id IS NULL)) AS loop_passes"""


def get_message(msg_id: int) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            f"""SELECT m.id, m.role, m.topic, m.agent,
                      m.content, m.status, m.source, m.adhoc, m.session_id,
                      m.flow_run_id, m.flow_step_id, m.flow_route,
                      m.context, m.status_raw, m.created_at AS timestamp,
                      {_turn_end_expr("m")} AS completed_at, m.reply_to,
                      m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                      u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                      m.session_turn_index AS session_turn_count,
                      {_PROMPT_LOOP_PASSES},
                      re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                      {_marked_bad_expr("m")} AS marked_bad,
                      EXISTS (
                          SELECT 1 FROM message_annotations ma
                          WHERE ma.msg_id = m.id AND ma.kind = 'bookmark'
                      ) AS bookmarked
               FROM chat_messages m
               LEFT JOIN chat_messages u ON m.reply_to = u.id
               {_latest_stats_event_join(msg_alias="m", outer=True)}
               WHERE m.id=?""",
            (msg_id,)
        ).fetchone()
    if not row:
        return None
    result = dict(row)
    _attach_turn_stats(result)
    return result


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _topic_filter_clause(topic: Optional[str], topic_subtree: bool,
                         params: list, alias: str = "m") -> str:
    """Topic WHERE clause. Exact match by default; with topic_subtree a topic
    matches itself plus every dot-separated descendant — 't1' matches 't1',
    't1.cat1', 't1.cat1.sub1' but not 't1aaa' (segment-boundary wildcard,
    ADR-0008)."""
    if not topic:
        return ""
    if topic_subtree:
        params.append(topic)
        params.append(_escape_like(topic) + ".%")
        return f"({alias}.topic = ? OR {alias}.topic LIKE ? ESCAPE '\\')"
    params.append(topic)
    return f"{alias}.topic = ?"


def get_messages_flat(topic: Optional[str] = None, agent: Optional[str] = None,
                      adhoc: Optional[bool] = None, offset: int = 0, limit: int = 20,
                      flow_route: Optional[str] = None, bookmarked: bool = False,
                      marked_bad: bool = False, topic_subtree: bool = False) -> dict:
    where, params, bookmark_join, marked_bad_join = _history_filter_sql(
        topic=topic, agent=agent, adhoc=adhoc, flow_route=flow_route,
        bookmarked=bookmarked, marked_bad=marked_bad, topic_subtree=topic_subtree,
    )
    # Keep live turns out of the bookmark offset so settling a turn cannot skip saved rows.
    pending_where = None
    if bookmarked and not marked_bad:
        pending_where = where + " AND m.status = 'pending'"
        where += " AND m.status IS NOT 'pending'"

    with _connection() as conn:
        total = conn.execute(
            f"""SELECT COUNT(*) FROM chat_messages m
                {bookmark_join}
                {marked_bad_join}
                {where}""",
            params,
        ).fetchone()[0]
        rows = conn.execute(
            f"""SELECT m.id, m.role, m.topic, m.agent,
                       m.content, m.status, m.source, m.adhoc, m.session_id,
                       m.flow_run_id, m.flow_route,
                       m.context, m.status_raw, m.created_at AS timestamp,
                       {_turn_end_expr("m")} AS completed_at, m.reply_to,
                       m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                       u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                       m.session_turn_index AS session_turn_count,
                       {_PROMPT_LOOP_PASSES},
                       re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                       {_marked_bad_expr("m")} AS marked_bad
                FROM chat_messages m
                {bookmark_join}
                {marked_bad_join}
                LEFT JOIN chat_messages u ON m.reply_to = u.id
                {_latest_stats_event_join(msg_alias="m", outer=True)}
                {where}
                ORDER BY completed_at DESC, m.id DESC LIMIT ? OFFSET ?""",
            params + [limit, offset],
        ).fetchall()
        pending_items = (
            _history_rows(conn, pending_where, params, limit=-1)
            if pending_where and offset == 0 else []
        )
        raw_items = [dict(r) for r in rows]
        for row in raw_items:
            _attach_history_routes(conn, row)

    items = []
    for row in raw_items:
        _attach_turn_stats(row)
        items.append(row)

    return {
        "items": items,
        **({"pending_items": pending_items} if pending_items else {}),
        "total": total,
        "has_more": (offset + limit) < total,
    }


def _history_filter_sql(topic: Optional[str] = None, agent: Optional[str] = None,
                        adhoc: Optional[bool] = None, flow_route: Optional[str] = None,
                        bookmarked: bool = False, marked_bad: bool = False,
                        topic_subtree: bool = False) -> tuple[str, list, str, str]:
    where = "WHERE m.role = 'assistant'"
    params: list = []
    bookmark_join = (
        "JOIN message_annotations ma_bookmark ON ma_bookmark.msg_id = m.id AND ma_bookmark.kind = 'bookmark'"
        if bookmarked else ""
    )
    marked_bad_join = (
        "JOIN message_annotations ma_bad ON ma_bad.msg_id = m.id AND ma_bad.kind = 'bad_response'"
        if marked_bad else ""
    )
    if topic:
        where += " AND " + _topic_filter_clause(topic, topic_subtree, params)
    if agent:
        where += " AND m.agent = ?"
        params.append(agent)
    if adhoc is not None:
        where += " AND COALESCE(m.adhoc, 0) = ?"
        params.append(1 if adhoc else 0)
    if flow_route:
        clause, clause_params = _flow_route_filter_clause(flow_route)
        where += f" AND {clause}"
        params.extend(clause_params)
    return where, params, bookmark_join, marked_bad_join


def _history_rows(conn: sqlite3.Connection, where: str, params: list,
                  bookmark_join: str = "", marked_bad_join: str = "",
                  order_sql: str = "ORDER BY completed_at DESC, m.id DESC",
                  limit: int = 20) -> list[dict]:
    rows = conn.execute(
        f"""SELECT m.id, m.role, m.topic, m.agent,
                   m.content, m.status, m.source, m.adhoc, m.session_id,
                   m.flow_run_id, m.flow_route,
                   m.context, m.status_raw, m.created_at AS timestamp,
                   {_turn_end_expr("m")} AS completed_at, m.reply_to,
                   m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                   u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                   m.session_turn_index AS session_turn_count,
                   {_PROMPT_LOOP_PASSES},
                   re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                   {_marked_bad_expr("m")} AS marked_bad
            FROM chat_messages m
            {bookmark_join}
            {marked_bad_join}
            LEFT JOIN chat_messages u ON m.reply_to = u.id
            {_latest_stats_event_join(msg_alias="m", outer=True)}
            {where}
            {order_sql}
            LIMIT ?""",
        params + [limit],
    ).fetchall()
    items = []
    for r in rows:
        row = dict(r)
        _attach_history_routes(conn, row)
        _attach_turn_stats(row)
        items.append(row)
    return items


def _history_cursor(item: Optional[dict]) -> Optional[dict]:
    if not item:
        return None
    return {"completed_at": item.get("completed_at"), "id": item.get("id")}


def get_messages_around(msg_id: int, before: int = 20, after: int = 20,
                        topic: Optional[str] = None, agent: Optional[str] = None,
                        adhoc: Optional[bool] = None, flow_route: Optional[str] = None,
                        bookmarked: bool = False, marked_bad: bool = False,
                        topic_subtree: bool = False) -> dict:
    before = max(0, min(int(before), 100))
    after = max(0, min(int(after), 100))
    where, params, bookmark_join, marked_bad_join = _history_filter_sql(
        topic=topic, agent=agent, adhoc=adhoc, flow_route=flow_route,
        bookmarked=bookmarked, marked_bad=marked_bad, topic_subtree=topic_subtree,
    )
    with _connection() as conn:
        target_rows = _history_rows(
            conn,
            where + " AND m.id = ?",
            params + [msg_id],
            bookmark_join,
            marked_bad_join,
            limit=1,
        )
        if not target_rows:
            return {"items": [], "target_id": msg_id, "found": False, "has_older": False, "has_newer": False}
        target = target_rows[0]
        end_at = target["completed_at"]
        older_rows = _history_rows(
            conn,
            where + f" AND ({_turn_end_expr('m')} < ? OR ({_turn_end_expr('m')} = ? AND m.id < ?))",
            params + [end_at, end_at, msg_id],
            bookmark_join,
            marked_bad_join,
            limit=before + 1,
        )
        newer_ascending = _history_rows(
            conn,
            where + f" AND ({_turn_end_expr('m')} > ? OR ({_turn_end_expr('m')} = ? AND m.id > ?))",
            params + [end_at, end_at, msg_id],
            bookmark_join,
            marked_bad_join,
            order_sql="ORDER BY completed_at ASC, m.id ASC",
            limit=after + 1,
        )

    has_older = len(older_rows) > before
    has_newer = len(newer_ascending) > after
    older_rows = older_rows[:before]
    newer_rows = list(reversed(newer_ascending[:after]))
    items = newer_rows + [target] + older_rows
    chronological = list(reversed(items))
    return {
        "items": items,
        "target_id": msg_id,
        "found": True,
        "has_older": has_older,
        "has_newer": has_newer,
        "older_cursor": _history_cursor(chronological[0] if chronological else None),
        "newer_cursor": _history_cursor(chronological[-1] if chronological else None),
    }


def get_messages_around_flow(flow_run_id: str, before: int = 20, after: int = 20,
                             topic: Optional[str] = None, agent: Optional[str] = None,
                             adhoc: Optional[bool] = None, flow_route: Optional[str] = None,
                             bookmarked: bool = False, marked_bad: bool = False,
                             topic_subtree: bool = False) -> dict:
    flow_run_id = str(flow_run_id or "").strip()
    if not flow_run_id:
        return {"items": [], "flow_run_id": flow_run_id, "found": False, "has_older": False, "has_newer": False}
    where, params, bookmark_join, marked_bad_join = _history_filter_sql(
        topic=topic, agent=agent, adhoc=adhoc, flow_route=flow_route,
        bookmarked=bookmarked, marked_bad=marked_bad, topic_subtree=topic_subtree,
    )
    with _connection() as conn:
        anchors = _history_rows(
            conn,
            where + " AND m.flow_run_id = ?",
            params + [flow_run_id],
            bookmark_join,
            marked_bad_join,
            order_sql="ORDER BY m.id ASC",
            limit=1,
        )
    if not anchors:
        return {"items": [], "flow_run_id": flow_run_id, "found": False, "has_older": False, "has_newer": False}
    payload = get_messages_around(
        anchors[0]["id"],
        before=before,
        after=after,
        topic=topic,
        agent=agent,
        adhoc=adhoc,
        flow_route=flow_route,
        bookmarked=bookmarked,
        marked_bad=marked_bad,
        topic_subtree=topic_subtree,
    )
    payload["flow_run_id"] = flow_run_id
    return payload


def get_messages_from_cursor(direction: str, cursor_completed_at: str, cursor_id: int,
                             limit: int = 20, topic: Optional[str] = None,
                             agent: Optional[str] = None, adhoc: Optional[bool] = None,
                             flow_route: Optional[str] = None, bookmarked: bool = False,
                             marked_bad: bool = False, topic_subtree: bool = False) -> dict:
    limit = max(1, min(int(limit), 100))
    where, params, bookmark_join, marked_bad_join = _history_filter_sql(
        topic=topic, agent=agent, adhoc=adhoc, flow_route=flow_route,
        bookmarked=bookmarked, marked_bad=marked_bad, topic_subtree=topic_subtree,
    )
    if direction == "newer":
        cursor_where = where + f" AND ({_turn_end_expr('m')} > ? OR ({_turn_end_expr('m')} = ? AND m.id > ?))"
        order_sql = "ORDER BY completed_at ASC, m.id ASC"
    else:
        direction = "older"
        cursor_where = where + f" AND ({_turn_end_expr('m')} < ? OR ({_turn_end_expr('m')} = ? AND m.id < ?))"
        order_sql = "ORDER BY completed_at DESC, m.id DESC"
    with _connection() as conn:
        rows = _history_rows(
            conn,
            cursor_where,
            params + [cursor_completed_at, cursor_completed_at, cursor_id],
            bookmark_join,
            marked_bad_join,
            order_sql=order_sql,
            limit=limit + 1,
        )
    has_more = len(rows) > limit
    rows = rows[:limit]
    items = list(reversed(rows)) if direction == "newer" else rows
    chronological = list(reversed(items))
    return {
        "items": items,
        "has_more": has_more,
        "direction": direction,
        "older_cursor": _history_cursor(chronological[0] if chronological else None),
        "newer_cursor": _history_cursor(chronological[-1] if chronological else None),
    }


def get_history_items_by_ids(ids: list[int], bookmarked: bool = False, marked_bad: bool = False) -> list[dict]:
    if not ids:
        return []
    placeholders = ",".join("?" * len(ids))
    _, _, bookmark_join, marked_bad_join = _history_filter_sql(bookmarked=bookmarked, marked_bad=marked_bad)
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT m.id, m.role, m.topic, m.agent,
                       m.content, m.status, m.source, m.adhoc, m.session_id,
                       m.flow_run_id, m.flow_route,
                       m.context, m.status_raw, m.created_at AS timestamp,
                       {_turn_end_expr("m")} AS completed_at, m.reply_to,
                       m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                       u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                       m.session_turn_index AS session_turn_count,
                       {_PROMPT_LOOP_PASSES},
                       re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                       {_marked_bad_expr("m")} AS marked_bad
                FROM chat_messages m
                {bookmark_join}
                {marked_bad_join}
                LEFT JOIN chat_messages u ON m.reply_to = u.id
                {_latest_stats_event_join(msg_alias="m", outer=True)}
                WHERE m.id IN ({placeholders})
                ORDER BY m.id ASC""",
            ids,
        ).fetchall()
        items = []
        for r in rows:
            row = dict(r)
            _attach_history_routes(conn, row)
            _attach_turn_stats(row)
            items.append(row)
        return items


def _build_fts_match(q: str, operator: str = "and") -> str:
    tokens = [t.replace('"', '') for t in q.strip().split()]
    tokens = [t for t in tokens if t]
    if not tokens:
        return ''
    return (' OR ' if operator == 'or' else ' AND ').join(f'"{t}"' for t in tokens)


def search_messages(q: str, topic: Optional[str] = None, agent: Optional[str] = None,
                    adhoc: Optional[bool] = None, limit: int = 100,
                    bookmarked: bool = False, flow_route: Optional[str] = None,
                    marked_bad: bool = False, topic_subtree: bool = False, operator: str = "and") -> dict:
    terms = _build_fts_match(q, operator)
    if not terms:
        return {"items": []}

    where_parts = [
        "m.role = 'assistant'",
        "m.status = 'done'",
        "m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)",
    ]
    params: list = [terms]

    if topic:
        where_parts.append(_topic_filter_clause(topic, topic_subtree, params))
    if agent:
        where_parts.append("m.agent = ?")
        params.append(agent)
    if adhoc is not None:
        where_parts.append("COALESCE(m.adhoc, 0) = ?")
        params.append(1 if adhoc else 0)
    if flow_route:
        clause, clause_params = _flow_route_filter_clause(flow_route)
        where_parts.append(clause)
        params.extend(clause_params)

    where = "WHERE " + " AND ".join(where_parts)
    bookmark_join = (
        "JOIN message_annotations ma_bookmark ON ma_bookmark.msg_id = m.id AND ma_bookmark.kind = 'bookmark'"
        if bookmarked else ""
    )
    marked_bad_join = (
        "JOIN message_annotations ma_bad ON ma_bad.msg_id = m.id AND ma_bad.kind = 'bad_response'"
        if marked_bad else ""
    )

    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT m.id, m.role, m.topic, m.agent,
                       m.content, m.status, m.source, m.adhoc, m.session_id,
                       m.flow_run_id, m.flow_route,
                       m.context, m.status_raw, m.created_at AS timestamp,
                       {_turn_end_expr("m")} AS completed_at, m.reply_to,
                       m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                       u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                       m.session_turn_index AS session_turn_count,
                       {_PROMPT_LOOP_PASSES},
                       re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                       {_marked_bad_expr("m")} AS marked_bad
                FROM chat_messages m
                {bookmark_join}
                {marked_bad_join}
                LEFT JOIN chat_messages u ON m.reply_to = u.id
                {_latest_stats_event_join(msg_alias="m", outer=True)}
                {where}
                ORDER BY m.id DESC LIMIT ?""",
            params + [limit],
        ).fetchall()

    items = []
    for r in rows:
        row = dict(r)
        _attach_turn_stats(row)
        items.append(row)

    return {"items": items}


def search_prompts(q: str, topic: Optional[str] = None, agent: Optional[str] = None,
                   adhoc: Optional[bool] = None, limit: int = 100,
                   bookmarked: bool = False, flow_route: Optional[str] = None,
                   marked_bad: bool = False, topic_subtree: bool = False, operator: str = "and") -> dict:
    """Search user prompts via prompts_fts. Returns assistant reply items (same shape as
    search_messages) so the frontend can render them with appendPromptOnlyHistoryItem."""
    terms = _build_fts_match(q, operator)
    if not terms:
        return {"items": []}

    where_parts = [
        "m.role = 'assistant'",
        "m.status = 'done'",
        "m.reply_to IN (SELECT rowid FROM prompts_fts WHERE prompts_fts MATCH ?)",
    ]
    params: list = [terms]

    if topic:
        where_parts.append(_topic_filter_clause(topic, topic_subtree, params))
    if agent:
        where_parts.append("m.agent = ?")
        params.append(agent)
    if adhoc is not None:
        where_parts.append("COALESCE(m.adhoc, 0) = ?")
        params.append(1 if adhoc else 0)
    if flow_route:
        clause, clause_params = _flow_route_filter_clause(flow_route)
        where_parts.append(clause)
        params.extend(clause_params)

    where = "WHERE " + " AND ".join(where_parts)
    bookmark_join = (
        "JOIN message_annotations ma_bookmark ON ma_bookmark.msg_id = m.id AND ma_bookmark.kind = 'bookmark'"
        if bookmarked else ""
    )
    marked_bad_join = (
        "JOIN message_annotations ma_bad ON ma_bad.msg_id = m.id AND ma_bad.kind = 'bad_response'"
        if marked_bad else ""
    )

    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT m.id, m.role, m.topic, m.agent,
                       m.content, m.status, m.source, m.adhoc, m.session_id,
                       m.flow_run_id, m.flow_route,
                       m.context, m.status_raw, m.created_at AS timestamp,
                       {_turn_end_expr("m")} AS completed_at, m.reply_to,
                       m.quota_delta, m.quota_before AS msg_quota_before, m.quota_after AS msg_quota_after,
                       u.content AS prompt, u.context AS prompt_context, u.source AS prompt_source, u.lookback AS prompt_lookback,
                       m.session_turn_index AS session_turn_count,
                       {_PROMPT_LOOP_PASSES},
                       re.payload AS stats_payload, (SELECT endpoint FROM remote_turns WHERE msg_id=m.id) AS destination,
                      (SELECT cancel FROM remote_turns WHERE msg_id=m.id) AS remote_cancel,
                       {_marked_bad_expr("m")} AS marked_bad
                FROM chat_messages m
                {bookmark_join}
                {marked_bad_join}
                LEFT JOIN chat_messages u ON m.reply_to = u.id
                {_latest_stats_event_join(msg_alias="m", outer=True)}
                {where}
                ORDER BY m.id DESC LIMIT ?""",
            params + [limit],
        ).fetchall()

    items = []
    for r in rows:
        row = dict(r)
        _attach_turn_stats(row)
        items.append(row)

    return {"items": items}


def get_recent_prompts(limit: int = 50) -> list[str]:
    return [entry["text"] for entry in get_recent_prompt_entries(limit)]


def get_recent_prompt_entries(limit: int = 50) -> list[dict]:
    results = []
    seen = set()
    before = None
    batch_size = max(100, limit)
    with _connection() as conn:
        while len(results) < limit:
            boundary = "AND u.id < ?" if before is not None else ""
            params = [before, batch_size] if before is not None else [batch_size]
            rows = conn.execute(
                f"""SELECT u.id, u.created_at, u.content, u.topic, u.agent, u.flow_route, u.lookback,
                           COALESCE(c.loop_passes, json_extract(r.payload,'$.loop_passes')) AS loop_passes,
                           c.loop_route, COALESCE(a.adhoc, u.adhoc, 0) AS adhoc
                    FROM chat_messages u
                    LEFT JOIN chat_messages a ON a.id = (
                        SELECT first.id FROM chat_messages first
                        WHERE first.reply_to = u.id AND first.role = 'assistant'
                        ORDER BY first.id LIMIT 1
                    )
                    LEFT JOIN remote_turns r ON r.msg_id=a.id AND r.parent_id IS NULL
                    LEFT JOIN continuations c ON c.parent_id = a.id AND c.origin_parent_id = a.id
                    WHERE u.role = 'user' AND COALESCE(u.source, 'human') = 'human'
                      AND u.content IS NOT NULL AND TRIM(u.content) != ''
                      {boundary}
                    ORDER BY u.id DESC LIMIT ?""",
                params,
            ).fetchall()
            for row in rows:
                content = row["content"].strip()
                if not content:
                    continue
                route = (row["flow_route"] or row["loop_route"] or "").strip()
                if not route and row["topic"] and (row["topic"] != "default" or row["agent"]):
                    route = f'#{row["topic"]}'
                    if row["agent"]:
                        route += f'@{row["agent"]}'
                    if row["adhoc"]:
                        route += "!"
                        if row["loop_passes"] and row["lookback"]:
                            route += str(row["lookback"])
                    if row["loop_passes"]:
                        route += f'*{row["loop_passes"]}'
                entry = f"{route} {content}" if route else content
                if entry in seen:
                    continue
                seen.add(entry)
                results.append({"id": row["id"], "created_at": row["created_at"], "text": entry})
                if len(results) == limit:
                    break
            if len(rows) < batch_size:
                break
            before = rows[-1]["id"]
    return results


def get_composer_route_entries() -> list[dict]:
    """Return the latest stored prompt and timestamp for each route."""
    entries = []
    for topic in get_topics_summary(include_agent_history=True):
        topic_route = f'#{topic["name"]}'
        route = topic_route
        if topic["agent"]:
            route += f'@{topic["agent"]}'
        if topic["sticky_adhoc"]:
            route += "!"
        entries.append({"route": route, "prompt": topic["last_prompt"], "created_at": topic["last_at"]})
        for lane in topic["agent_history"]:
            route = f'{topic_route}@{lane["agent"]}'
            if lane["last_prompt"]:
                entries.append({
                    "route": route, "prompt": lane["last_prompt"],
                    "created_at": lane["last_session_at"] or lane["last_at"],
                })
            if lane["last_adhoc_prompt"]:
                entries.append({
                    "route": route + "!", "prompt": lane["last_adhoc_prompt"],
                    "created_at": lane["last_adhoc_at"] or lane["last_at"],
                })
    with _connection() as conn:
        entries.extend(dict(row) for row in conn.execute(
            """SELECT flow_route AS route, content AS prompt, created_at
               FROM chat_messages
               WHERE id IN (
                   SELECT MAX(id) FROM chat_messages
                   WHERE role = 'user' AND COALESCE(source, 'human') = 'human'
                     AND flow_route > '' AND TRIM(content) != ''
                   GROUP BY flow_route
               )"""
        ))
    return entries


def seed_favorite_files(roots: list[str]) -> None:
    with _connection() as conn:
        # Keep the original migration marker even when every favorite is removed.
        imported = conn.execute("INSERT OR IGNORE INTO favorite_files VALUES ('', 1)")
        if imported.rowcount:
            conn.executemany(
                "INSERT OR IGNORE INTO favorite_files (path, is_dir) VALUES (?, 1)",
                [(root,) for root in roots],
            )


def get_favorite_files() -> list[dict]:
    with _connection() as conn:
        return [
            {"path": row["path"], "is_dir": bool(row["is_dir"])}
            for row in conn.execute("SELECT path, is_dir FROM favorite_files WHERE path <> '' ORDER BY rowid")
        ]


def set_favorite_file(path: str, is_dir: bool, favorite: bool) -> None:
    with _connection() as conn:
        if favorite:
            conn.execute(
                """INSERT INTO favorite_files (path, is_dir) VALUES (?, ?)
                   ON CONFLICT(path) DO UPDATE SET is_dir = excluded.is_dir""",
                (path, is_dir),
            )
        else:
            conn.execute("DELETE FROM favorite_files WHERE path = ?", (path,))


def get_composer_history() -> list[dict]:
    with _connection() as conn:
        return [dict(row) for row in conn.execute(
            """SELECT kind, key, value, hidden, updated_at FROM composer_history
               ORDER BY updated_at DESC, kind, key"""
        )]


def update_composer_history(
    kind: str, key: str, value: str, hidden: bool, updated_at: int, submission_id: Optional[str] = None,
    *, import_favorite: bool = False,
) -> None:
    with _connection() as conn:
        if kind == "prompt" and not hidden and submission_id:
            receipt = conn.execute(
                "INSERT OR IGNORE INTO composer_history_submissions (submission_id) VALUES (?)",
                (submission_id,),
            )
            if not receipt.rowcount:
                return
            previous = conn.execute(
                "SELECT updated_at FROM composer_history WHERE kind = ? AND key = ?", (kind, key),
            ).fetchone()
            updated_at = max(int(datetime.now(timezone.utc).timestamp() * 1000),
                             previous["updated_at"] + 1 if previous else 0)
        changed = conn.execute(
            """INSERT INTO composer_history (kind, key, value, hidden, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (kind, key) DO UPDATE SET
                   value = CASE
                       WHEN excluded.hidden = 0 AND excluded.value = '' AND composer_history.hidden = 0
                       THEN composer_history.value ELSE excluded.value
                   END,
                   hidden = excluded.hidden, updated_at = excluded.updated_at
               WHERE NOT ? AND excluded.updated_at > composer_history.updated_at""",
            (kind, key, value, hidden, updated_at, import_favorite),
        )
        if not changed.rowcount:
            return
        if not hidden and kind == "prompt":
            conn.execute(
                """DELETE FROM composer_history WHERE kind = ? AND hidden = 0 AND key IN (
                       SELECT key FROM composer_history WHERE kind = ? AND hidden = 0
                         AND (value = '') = (
                             SELECT value = '' FROM composer_history WHERE kind = ? AND key = ?
                         )
                       ORDER BY updated_at DESC, key LIMIT -1 OFFSET 200
                   )""",
                (kind, kind, kind, key),
            )
        _insert_realtime_event(conn, "composer.history.changed", None, None, None, None, {})


# ── session stats ─────────────────────────────────────────────────────────────

def save_stats(
    session_id: str,
    stats: dict,
    topic: Optional[str] = None,
    agent: Optional[str] = None,
    harness: Optional[str] = None,
    provider: Optional[str] = None,
    backend: Optional[str] = None,
    model: Optional[str] = None,
    cwd: Optional[str] = None,
    lookback: int = 0,
    codex_home: Optional[str] = None,
    dedicated_codex: bool = False,
) -> None:
    if not harness and backend:
        harness, provider = split_agent_ref(backend, provider)
    with _connection() as conn:
        conn.execute(
            """INSERT INTO session_stats
                   (session_id, topic, agent, harness, provider, model, cwd,
                    input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, history_input_tokens,
                    cost_usd, duration_ms, adhoc, lookback, codex_home, dedicated_codex, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(session_id) DO UPDATE SET
                   created_at           = CURRENT_TIMESTAMP,
                   topic                = COALESCE(excluded.topic, topic),
                   agent                = COALESCE(excluded.agent, agent),
                   harness              = COALESCE(excluded.harness, harness),
                   provider             = COALESCE(excluded.provider, provider),
                   model                = COALESCE(excluded.model, model),
                   cwd                  = COALESCE(excluded.cwd, cwd),
                   input_tokens         = excluded.input_tokens,
                   output_tokens        = excluded.output_tokens,
                   cache_read_tokens    = excluded.cache_read_tokens,
                   cache_write_tokens   = excluded.cache_write_tokens,
                   history_input_tokens = excluded.history_input_tokens,
                   cost_usd             = excluded.cost_usd,
                   duration_ms          = excluded.duration_ms,
                   adhoc                = excluded.adhoc,
                   lookback             = excluded.lookback,
                   codex_home           = COALESCE(codex_home, excluded.codex_home),
                   dedicated_codex      = MAX(dedicated_codex, excluded.dedicated_codex)""",
            (
                session_id, topic, agent, harness, provider, model, cwd,
                stats.get("input_tokens", 0), stats.get("output_tokens", 0),
                stats.get("cache_read_tokens", 0), stats.get("cache_write_tokens", 0),
                stats.get("history_input_tokens", 0),
                stats.get("cost_usd"), stats.get("duration_ms"),
                1 if stats.get("adhoc") else 0,
                lookback, codex_home, int(dedicated_codex),
            ),
        )


def save_quota_delta(session_id: str, before: float, after: float) -> bool:
    with _connection() as conn:
        row = conn.execute("SELECT dedicated_codex FROM session_stats WHERE session_id=?", (session_id,)).fetchone()
        if row and row["dedicated_codex"]:
            return False
        conn.execute(
            "UPDATE session_stats SET quota_before=?, quota_after=? WHERE session_id=?",
            (before, after, session_id),
        )
        return True


def get_stats(session_id: str) -> Optional[dict]:
    try:
        with _connection() as conn:
            row = conn.execute(
                "SELECT * FROM session_stats WHERE session_id=?", (session_id,)
            ).fetchone()
        return dict(row) if row else None
    except sqlite3.OperationalError:
        return None


def _stats_cutoff(days: int, hours: int = 0, anchor: Optional[str] = None) -> Optional[str]:
    if not days and not hours:
        return None
    from datetime import datetime, timedelta, timezone
    end = _stats_anchor_dt(anchor) if anchor else datetime.now(timezone.utc)
    return (end - timedelta(days=days, hours=hours)).strftime('%Y-%m-%dT%H:%M:%SZ')


def _stats_anchor_dt(anchor: str):
    from datetime import datetime, timezone
    dt = datetime.fromisoformat(anchor.replace('Z', '+00:00'))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _append_stats_anchor_upper(clauses: list[str], params: list, column: str, anchor: Optional[str]) -> None:
    # Without an anchor, "now" is an implicit upper bound (no future rows exist).
    # With a past anchor, that assumption breaks, so add an explicit bound.
    if not anchor:
        return
    clauses.append(f"datetime({column}) <= datetime(?)")
    params.append(_stats_anchor_dt(anchor).strftime('%Y-%m-%dT%H:%M:%SZ'))


def _turn_end_expr(alias: str) -> str:
    # Canonical "when did this turn end": current terminal paths persist
    # completed_at on chat_messages. Older rows may predate that column, so use
    # their final stats event before falling back to created_at. Pending rows
    # naturally take the created_at fallback and retain their start position.
    return (
        f"COALESCE("
        f"{alias}.completed_at, "
        f"(SELECT re.created_at FROM run_events re "
        f"WHERE re.msg_id = {alias}.id AND re.event_type = 'stats' "
        f"ORDER BY re.id DESC LIMIT 1), {alias}.created_at)"
    )


def _stats_filter_values(value: str) -> list[str]:
    return [part.strip() for part in (value or "").split(",") if part.strip()]


def _append_stats_in_filter(clauses: list[str], params: list, expr: str, values: list[str]) -> None:
    if not values:
        return
    if len(values) == 1:
        clauses.append(f"{expr} = ?")
        params.append(values[0])
        return
    clauses.append(f"{expr} IN ({','.join('?' for _ in values)})")
    params.extend(values)


_STATS_STATUS_VALUES = {"done", "error", "cancelled", "shell"}
_STATS_FLOW_VALUES = {"all", "single", "multi"}


def _stats_status_values(status: str) -> list[str]:
    return [s for s in _stats_filter_values(status) if s in _STATS_STATUS_VALUES]


def _append_stats_status_filter(clauses: list[str], params: list, statuses: list[str], alias: str = "cm") -> None:
    """Filter mutually exclusive UI categories; shell turns have ordinary terminal statuses."""
    if not statuses:
        return
    categories: list[str] = []
    if "shell" in statuses:
        categories.append(f"{alias}.source = 'shell'")
    terminal = [status for status in statuses if status != "shell"]
    if terminal:
        placeholders = ",".join("?" for _ in terminal)
        categories.append(f"({alias}.source != 'shell' AND {alias}.status IN ({placeholders}))")
        params.extend(terminal)
    clauses.append(f"({' OR '.join(categories)})")


def _stats_flow_value(flow: str) -> str:
    return flow if flow in _STATS_FLOW_VALUES else "all"


def _append_stats_flow_filter(clauses: list[str], flow: str, expr: str = "cm.flow_run_id") -> None:
    flow = _stats_flow_value(flow)
    if flow == "single":
        clauses.append(f"{expr} IS NULL")
    elif flow == "multi":
        clauses.append(f"{expr} IS NOT NULL")


def _append_legacy_stats_flow_filter(clauses: list[str], flow: str) -> None:
    if _stats_flow_value(flow) == "multi":
        clauses.append("1 = 0")


_STATS_CHART_AGGS = {"sum", "avg", "min", "max", "p50", "p75", "p95"}
_STATS_TOKENS_IN_EXPR = """CASE
        WHEN COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) > 0
         AND COALESCE(input_tokens, 0) < COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        THEN COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        ELSE COALESCE(input_tokens, 0)
    END"""
_STATS_CHART_METRIC_EXPR = {
    "cost": "cost_usd",
    "tokens_in": _STATS_TOKENS_IN_EXPR,
    "tokens_out": "output_tokens",
    "tokens_total": f"({_STATS_TOKENS_IN_EXPR}) + COALESCE(output_tokens, 0)",
    "quota": "CASE WHEN quota_before IS NOT NULL AND quota_after IS NOT NULL THEN quota_after - quota_before ELSE NULL END",
    "duration": "duration_ms / 1000.0",
    "cache_read": "COALESCE(cache_read_tokens, 0)",
    "cache_write": "COALESCE(cache_write_tokens, 0)",
    # Mirrors ui/app.js _splitInputTokens(): the split (Claude-style) case adds
    # cache_write back in since input_tokens there is just the small residual;
    # the non-split (Codex-style) case subtracts cache_read since it's already
    # counted inside input_tokens.
    "new_input": """CASE
        WHEN COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) > 0
         AND COALESCE(input_tokens, 0) < COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        THEN COALESCE(input_tokens, 0) + COALESCE(cache_write_tokens, 0)
        ELSE MAX(0, COALESCE(input_tokens, 0) - COALESCE(cache_read_tokens, 0))
    END""",
}


def _stats_chart_field(metric: str, agg: str) -> str:
    return f"chart_{metric}_{agg}"


def _cache_hit_components(raw: float, cache_read: float, cache_write: float) -> tuple[float, float]:
    is_split = (cache_read + cache_write) > 0 and raw < (cache_read + cache_write)
    new_input = raw + cache_write if is_split else max(0, raw - cache_read)
    return cache_read, cache_read + new_input


def _stats_payload_metric_value(stats: dict, metric: str) -> Optional[float]:
    def num(key: str) -> float:
        value = stats.get(key)
        return value if isinstance(value, (int, float)) else 0

    if metric == "cost":
        value = stats.get("cost_usd")
        return value if isinstance(value, (int, float)) else None
    if metric == "tokens_out":
        return num("output_tokens")
    if metric == "duration":
        value = stats.get("duration_ms")
        return (value / 1000) if isinstance(value, (int, float)) else None

    raw = num("input_tokens")
    cache_read = num("cache_read_tokens")
    cache_write = num("cache_write_tokens")
    is_split = (cache_read + cache_write) > 0 and raw < (cache_read + cache_write)
    if metric == "tokens_in":
        return raw + cache_read + cache_write if is_split else raw
    if metric == "tokens_total":
        tokens_in = raw + cache_read + cache_write if is_split else raw
        return tokens_in + num("output_tokens")
    if metric == "cache_read":
        return cache_read
    if metric == "cache_write":
        return cache_write
    if metric == "new_input":
        return raw + cache_write if is_split else max(0, raw - cache_read)
    if metric == "cache_hit_rate":
        cache_hits, total = _cache_hit_components(raw, cache_read, cache_write)
        return (cache_hits / total) * 100 if total > 0 else None
    if metric == "avg_tokens_turn":
        return raw + num("output_tokens")
    return None


def _stats_payload_quota_delta(stats: dict, fallback: Optional[float] = None) -> Optional[float]:
    value = stats.get("quota_delta")
    if isinstance(value, (int, float)):
        return value
    before = stats.get("quota_before")
    after = stats.get("quota_after")
    if isinstance(before, (int, float)) and isinstance(after, (int, float)):
        return after - before
    return fallback


def _stats_bucket_expr(column: str, period: str, tz_shift: str) -> str:
    if period == "hourly":
        return f"strftime('%Y-%m-%d %H:00', datetime({column}, '{tz_shift}'))"
    if period == "weekly":
        return f"strftime('%Y-%m-%d', datetime({column}, '{tz_shift}'), '-' || strftime('%w', datetime({column}, '{tz_shift}')) || ' days')"
    return f"strftime('%Y-%m-%d', datetime({column}, '{tz_shift}'))"


def _stats_empty_aggregate() -> dict:
    return {
        "sessions": 0,
        "done_turns": 0,
        "error_turns": 0,
        "cancelled_turns": 0,
        "input_tokens": 0,
        "new_input_tokens": 0,
        "output_tokens": 0,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
        "cost_usd": 0,
        "duration_values": [],
        "session_turns": 0,
        "adhoc_turns": 0,
        "marked_bad": 0,
        "message_ids": [],
        "chart_values": {},
        "chart_cache_hit": {},
    }


def _stats_add_payload_to_aggregate(
    agg: dict,
    stats: dict,
    *,
    msg_id: Optional[int] = None,
    adhoc: bool = False,
    status: str = "done",
    quota_delta: Optional[float] = None,
    marked_bad: bool = False,
    chart_series: Optional[list[dict]] = None,
) -> None:
    def num(key: str) -> float:
        value = stats.get(key)
        return value if isinstance(value, (int, float)) else 0

    agg["sessions"] += 1
    agg["input_tokens"] += num("input_tokens")
    agg["new_input_tokens"] += num("input_tokens") - num("history_input_tokens")
    agg["output_tokens"] += num("output_tokens")
    agg["cache_read_tokens"] += num("cache_read_tokens")
    agg["cache_write_tokens"] += num("cache_write_tokens")
    cost = stats.get("cost_usd")
    if isinstance(cost, (int, float)):
        agg["cost_usd"] += cost
    qd = _stats_payload_quota_delta(stats, quota_delta)
    if isinstance(qd, (int, float)):
        agg["chart_values"].setdefault("quota", []).append(qd)
    duration = stats.get("duration_ms")
    if isinstance(duration, (int, float)):
        agg["duration_values"].append(duration)
    if adhoc:
        agg["adhoc_turns"] += 1
    else:
        agg["session_turns"] += 1
    if status == "cancelled":
        agg["cancelled_turns"] += 1
    elif status == "error":
        agg["error_turns"] += 1
    else:
        agg["done_turns"] += 1
    if msg_id is not None:
        agg["message_ids"].append(str(msg_id))
    if marked_bad:
        agg["marked_bad"] += 1

    chart_metrics = []
    seen_chart_metrics = set()
    for series in chart_series or []:
        metric = str(series.get("metric") or "")
        if not metric or metric in seen_chart_metrics:
            continue
        seen_chart_metrics.add(metric)
        chart_metrics.append(metric)

    for metric in chart_metrics:
        if metric == "cache_hit_rate":
            hits, total = _cache_hit_components(
                num("input_tokens"),
                num("cache_read_tokens"),
                num("cache_write_tokens"),
            )
            if total > 0:
                bucket = agg["chart_cache_hit"].setdefault(metric, {"hits": 0, "total": 0})
                bucket["hits"] += hits
                bucket["total"] += total
            continue
        if metric == "marked_bad":
            value = 1 if marked_bad else 0
        elif metric == "quota":
            continue  # Already collected for the table, including message fallbacks.
        else:
            value = _stats_payload_metric_value(stats, metric)
        if value is not None:
            agg["chart_values"].setdefault(metric, []).append(value)


def _stats_add_turn_count_to_aggregate(
    agg: dict,
    *,
    msg_id: Optional[int],
    adhoc: bool,
    status: str = "done",
    marked_bad: bool = False,
) -> None:
    if adhoc:
        agg["adhoc_turns"] += 1
    else:
        agg["session_turns"] += 1
    if status == "cancelled":
        agg["cancelled_turns"] += 1
    elif status == "error":
        agg["error_turns"] += 1
    else:
        agg["done_turns"] += 1
    if msg_id is not None:
        agg["message_ids"].append(str(msg_id))
    if marked_bad:
        agg["marked_bad"] += 1


def _stats_finalize_aggregate(agg: dict, chart_series: Optional[list[dict]] = None) -> dict:
    result = {
        "sessions": agg["sessions"],
        "input_tokens": agg["input_tokens"],
        "new_input_tokens": agg["new_input_tokens"],
        "output_tokens": agg["output_tokens"],
        "cache_read_tokens": agg["cache_read_tokens"],
        "cache_write_tokens": agg["cache_write_tokens"],
        "cost_usd": agg["cost_usd"],
        "quota_delta": _aggregate_values(agg["chart_values"].get("quota", []), "avg"),
        "quota_count": len(agg["chart_values"].get("quota", [])),
        "duration_ms": (
            sum(agg["duration_values"]) / len(agg["duration_values"])
            if agg["duration_values"] else None
        ),
        "done_turns": agg["done_turns"],
        "error_turns": agg["error_turns"],
        "cancelled_turns": agg["cancelled_turns"],
        "session_turns": agg["session_turns"],
        "adhoc_turns": agg["adhoc_turns"],
        "total_turns": agg["session_turns"] + agg["adhoc_turns"],
        "marked_bad": agg["marked_bad"],
        "message_ids": ",".join(agg["message_ids"]) if agg["message_ids"] else None,
    }
    for series in chart_series or []:
        metric = str(series.get("metric") or "")
        agg_name = str(series.get("agg") or "sum").lower()
        if metric == "quota" and agg_name == "sum":
            agg_name = "avg"
        if agg_name in _STATS_CHART_AGGS:
            if metric == "cache_hit_rate":
                hit = agg["chart_cache_hit"].get(metric, {})
                total = hit.get("total") or 0
                result[_stats_chart_field(metric, agg_name)] = (
                    (hit.get("hits", 0) / total) * 100 if total > 0 else None
                )
            elif agg_name == "sum" and metric in {"turns", "sessions", "cancelled_turns", "error_turns", "marked_bad"}:
                result[_stats_chart_field(metric, agg_name)] = {
                    "turns": result["total_turns"],
                    "sessions": result["sessions"],
                    "cancelled_turns": result["cancelled_turns"],
                    "error_turns": result["error_turns"],
                    "marked_bad": result["marked_bad"],
                }[metric]
            else:
                result[_stats_chart_field(metric, agg_name)] = _aggregate_values(
                    agg["chart_values"].get(metric, []),
                    agg_name,
                )
    return result


def _latest_stats_event_join(msg_alias: str = "cm", *, outer: bool = False) -> str:
    join_kind = "LEFT JOIN" if outer else "JOIN"
    return f"""{join_kind} run_events re
                ON re.id = (
                    SELECT MAX(re2.id) FROM run_events re2
                    WHERE re2.msg_id = {msg_alias}.id AND re2.event_type = 'stats'
                )"""


def _marked_bad_expr(msg_alias: str = "cm") -> str:
    return (
        "EXISTS ("
        "SELECT 1 FROM message_annotations ma "
        f"WHERE ma.msg_id = {msg_alias}.id AND ma.kind = 'bad_response'"
        ")"
    )


def _attach_turn_stats(row: dict) -> None:
    """Parse the per-turn run_events 'stats' payload (row['stats_payload']) into
    row['stats']. Each turn's own numbers live in run_events keyed by msg_id;
    session_stats is keyed by session_id and only ever holds the latest turn's
    numbers, so it cannot be used here for a specific historical message.

    Terminal turns without a `stats` event (cancelled/errored) still get a
    `stats` object carrying whatever we *can* provide: the observed quota
    snapshot (msg_quota_before/after/delta, recorded by the client after the
    turn) and an elapsed wall-clock duration (completed_at - created_at)."""
    if row.get("destination") is None:
        row.pop("destination", None)
    payload_raw = row.pop("stats_payload", None)
    try:
        payload = json.loads(payload_raw) if payload_raw else {}
    except (json.JSONDecodeError, TypeError):
        payload = {}
    msg_quota_before = row.pop("msg_quota_before", None)
    msg_quota_after = row.pop("msg_quota_after", None)
    quota_delta = row.pop("quota_delta", None)
    duration_ms = payload.get("duration_ms")
    if duration_ms is None:
        duration_ms = _elapsed_ms_between(row.get("timestamp"), row.get("completed_at"))
    has_stats = bool(payload) or any(
        v is not None for v in (msg_quota_before, msg_quota_after, quota_delta, duration_ms)
    )
    if not has_stats:
        return
    harness = payload.get("harness")
    provider = payload.get("provider")
    row["stats"] = {
        "input_tokens": payload.get("input_tokens"),
        "output_tokens": payload.get("output_tokens"),
        "cache_read_tokens": payload.get("cache_read_tokens"),
        "cache_write_tokens": payload.get("cache_write_tokens"),
        "history_input_tokens": payload.get("history_input_tokens"),
        "cost_usd": payload.get("cost_usd"),
        "duration_ms": duration_ms,
        "lookback": payload.get("lookback"),
        "backend": agent_ref_for_storage(harness, provider) if harness else None,
        "model": payload.get("model"),
        "cwd": payload.get("cwd"),
        "session_id": payload.get("session_id") or row.get("session_id"),
        "quota_delta": quota_delta,
        "msg_quota_before": msg_quota_before,
        "msg_quota_after": msg_quota_after,
    }


def _percentile(values: list[float], percentile: float) -> Optional[float]:
    if not values:
        return None
    ordered = sorted(values)
    idx = int(round((len(ordered) - 1) * percentile))
    return ordered[max(0, min(idx, len(ordered) - 1))]


def _aggregate_values(values: list[float], agg: str) -> Optional[float]:
    values = [v for v in values if v is not None]
    if not values:
        return None
    if agg == "sum":
        return sum(values)
    if agg == "avg":
        return sum(values) / len(values)
    if agg == "min":
        return min(values)
    if agg == "max":
        return max(values)
    if agg == "p50":
        return _percentile(values, 0.50)
    if agg == "p75":
        return _percentile(values, 0.75)
    if agg == "p95":
        return _percentile(values, 0.95)
    return None


def _merge_chart_aggregates(
    conn: sqlite3.Connection,
    rows: list[dict],
    *,
    period: str,
    days: int,
    agent: str,
    topic: str,
    adhoc: str,
    tz_offset_minutes: int,
    chart_series: Optional[list[dict]],
    anchor: Optional[str] = None,
) -> None:
    if not rows or not chart_series:
        return
    tz_shift = f"{-tz_offset_minutes} minutes"
    if period == "hourly":
        bucket = f"strftime('%Y-%m-%d %H:00', datetime(created_at, '{tz_shift}'))"
    elif period == "weekly":
        bucket = f"strftime('%Y-%m-%d', datetime(created_at, '{tz_shift}'), '-' || strftime('%w', datetime(created_at, '{tz_shift}')) || ' days')"
    else:
        bucket = f"strftime('%Y-%m-%d', datetime(created_at, '{tz_shift}'))"
    cutoff = _stats_cutoff(days, anchor=anchor)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)
    clauses: list[str] = ["created_at IS NOT NULL"]
    params: list = []
    if cutoff:
        clauses.append("datetime(created_at) >= datetime(?)")
        params.append(cutoff)
    _append_stats_anchor_upper(clauses, params, "created_at", anchor)
    _append_stats_in_filter(clauses, params, _stats_agent_expr(), agents)
    _append_stats_in_filter(clauses, params, "topic", topics)
    if adhoc == "session":
        clauses.append("COALESCE(adhoc, 0) = 0")
    elif adhoc == "adhoc":
        clauses.append("COALESCE(adhoc, 0) = 1")
    where = " AND ".join(clauses)

    cm_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    cm_params: list = []
    if cutoff:
        cm_clauses.append("datetime(re.created_at) >= datetime(?)")
        cm_params.append(cutoff)
    _append_stats_anchor_upper(cm_clauses, cm_params, "re.created_at", anchor)
    _append_stats_in_filter(cm_clauses, cm_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(cm_clauses, cm_params, "cm.topic", topics)
    if adhoc == "session":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    cm_where = " AND ".join(cm_clauses)

    count_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    count_params: list = []
    if cutoff:
        count_clauses.append("datetime(cm.created_at) >= datetime(?)")
        count_params.append(cutoff)
    _append_stats_anchor_upper(count_clauses, count_params, "cm.created_at", anchor)
    _append_stats_in_filter(count_clauses, count_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(count_clauses, count_params, "cm.topic", topics)
    if adhoc == "session":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    count_where = " AND ".join(count_clauses)
    turn_rows = conn.execute(
        f"""SELECT {bucket.replace('created_at', 're.created_at')} AS period, re.payload,
                   {_marked_bad_expr("cm")} AS marked_bad
            FROM chat_messages cm
            JOIN run_events re
                ON re.id = (
                    SELECT MAX(re2.id) FROM run_events re2
                    WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                )
            WHERE {cm_where}""",
        cm_params,
    ).fetchall()

    for series in chart_series:
        metric = str(series.get("metric") or "")
        agg = str(series.get("agg") or "sum").lower()
        expr = _STATS_CHART_METRIC_EXPR.get(metric)
        if agg not in _STATS_CHART_AGGS:
            continue
        field = _stats_chart_field(metric, agg)
        if metric == "cache_hit_rate":
            grouped_hits: dict[str, list[float]] = {}
            grouped_totals: dict[str, list[float]] = {}
            for turn in turn_rows:
                try:
                    stats = json.loads(turn["payload"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    continue
                hits, total = _cache_hit_components(
                    float(stats.get("input_tokens") or 0),
                    float(stats.get("cache_read_tokens") or 0),
                    float(stats.get("cache_write_tokens") or 0),
                )
                if total > 0:
                    grouped_hits.setdefault(turn["period"], []).append(hits)
                    grouped_totals.setdefault(turn["period"], []).append(total)
            if not grouped_hits:
                sample_rows = conn.execute(
                    f"""SELECT {bucket} AS period,
                              input_tokens, cache_read_tokens, cache_write_tokens
                        FROM session_stats
                        WHERE {where}""",
                    params,
                ).fetchall()
                for sample in sample_rows:
                    hits, total = _cache_hit_components(
                        float(sample["input_tokens"] or 0),
                        float(sample["cache_read_tokens"] or 0),
                        float(sample["cache_write_tokens"] or 0),
                    )
                    if total > 0:
                        grouped_hits.setdefault(sample["period"], []).append(hits)
                        grouped_totals.setdefault(sample["period"], []).append(total)
            for row in rows:
                hits = sum(grouped_hits.get(row["period"], []))
                total = sum(grouped_totals.get(row["period"], []))
                row[field] = (hits / total) * 100 if total > 0 else None
            continue
        grouped: dict[str, list[float]] = {}
        for turn in turn_rows:
            try:
                stats = json.loads(turn["payload"] or "{}")
            except (json.JSONDecodeError, TypeError):
                continue
            if metric == "marked_bad":
                value = 1 if turn["marked_bad"] else 0
            else:
                value = _stats_payload_metric_value(stats, metric)
            if value is not None:
                grouped.setdefault(turn["period"], []).append(value)
        if grouped:
            for row in rows:
                row[field] = _aggregate_values(grouped.get(row["period"], []), agg)
            continue
        if not expr:
            continue
        sample_rows = conn.execute(
            f"""SELECT {bucket} AS period, {expr} AS value
                FROM session_stats
                WHERE {where} AND ({expr}) IS NOT NULL""",
            params,
        ).fetchall()
        grouped: dict[str, list[float]] = {}
        for sample in sample_rows:
            grouped.setdefault(sample["period"], []).append(sample["value"])
        for row in rows:
            row[field] = _aggregate_values(grouped.get(row["period"], []), agg)


# Preserve transcript aliases. Resolve reporting names only for verified identities.
_REPORTING_AGENT = """COALESCE((SELECT peer_label(epoch,agent_uid,endpoint) FROM remote_turns
                                WHERE msg_id=cm.id),cm.agent)"""


@contextmanager
def _stats_connection():
    labels = None

    def peer_label(epoch, uid, endpoint):
        nonlocal labels
        if uid and labels is None:
            from .peer_settings import reporting_aliases
            labels = reporting_aliases()
        if uid and (epoch, uid) in labels:
            return labels[epoch, uid]
        # A reused alias must never collect an obsolete or unverified identity.
        return f"{endpoint} [{(epoch or 'unknown')[:12]}/{uid or 'legacy'}]"

    with _connection() as conn:
        conn.create_function("peer_label", 3, peer_label)
        yield conn


_EXECUTION_HOST = "COALESCE((SELECT substr(endpoint,1,instr(endpoint,'/')-1) FROM remote_turns WHERE msg_id=cm.id),'local')"


def get_aggregated_stats(
    period: str = "daily",
    days: int = 30,
    agent: str = "",
    topic: str = "",
    adhoc: str = "all",
    status: str = "",
    tz_offset_minutes: int = 0,
    chart_series: Optional[list[dict]] = None,
    anchor: Optional[str] = None,
    flow: str = "all",
    provider: str = "", host: str = "",
) -> list:
    # Shift UTC timestamps to local time before bucketing so day boundaries
    # reflect the user's clock, not UTC midnight.
    # getTimezoneOffset() returns minutes to subtract from local to get UTC,
    # so negating it gives the offset to add to UTC to get local.
    tz_shift = f"{-tz_offset_minutes} minutes"
    re_bucket = _stats_bucket_expr("re.created_at", period, tz_shift)
    cm_time_expr = "COALESCE(cm.completed_at, cm.created_at)"
    cm_bucket = _stats_bucket_expr(cm_time_expr, period, tz_shift)
    ss_bucket = _stats_bucket_expr("ss.created_at", period, tz_shift)
    if not days:
        limit = 5000
    elif period == "hourly":
        limit = days * 24 + 1
    elif period == "weekly":
        limit = max(days // 7, 1) + 1
    else:
        limit = days + 1
    cutoff = _stats_cutoff(days, anchor=anchor)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)
    statuses = _stats_status_values(status)
    providers = _stats_filter_values(provider)

    cm_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    cm_params: list = []
    if cutoff:
        cm_clauses.append("datetime(re.created_at) >= datetime(?)")
        cm_params.append(cutoff)
    _append_stats_anchor_upper(cm_clauses, cm_params, "re.created_at", anchor)
    _append_stats_in_filter(cm_clauses, cm_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(cm_clauses, cm_params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(cm_clauses, cm_params, "cm.topic", topics)
    _append_stats_status_filter(cm_clauses, cm_params, statuses)

    if adhoc == "session":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(cm_clauses, flow)
    _append_stats_in_filter(
        cm_clauses, cm_params,
        "CASE WHEN json_valid(re.payload) THEN json_extract(re.payload, '$.provider') END",
        providers,
    )
    cm_where = " AND ".join(cm_clauses)

    count_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    count_params: list = []
    if cutoff:
        count_clauses.append("datetime(COALESCE(cm.completed_at, cm.created_at)) >= datetime(?)")
        count_params.append(cutoff)
    _append_stats_anchor_upper(count_clauses, count_params, "COALESCE(cm.completed_at, cm.created_at)", anchor)
    _append_stats_in_filter(count_clauses, count_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(count_clauses, count_params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(count_clauses, count_params, "cm.topic", topics)
    _append_stats_status_filter(count_clauses, count_params, statuses)
    if adhoc == "session":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(count_clauses, flow)
    if providers:
        count_clauses.append("1 = 0")  # Turns without stats have no recorded provider.
    count_where = " AND ".join(count_clauses)

    ss_clauses: list[str] = ["ss.created_at IS NOT NULL"]
    ss_params: list = []
    if statuses and "done" not in statuses:
        ss_clauses.append("1 = 0")
    if cutoff:
        ss_clauses.append("datetime(ss.created_at) >= datetime(?)")
        ss_params.append(cutoff)
    _append_stats_anchor_upper(ss_clauses, ss_params, "ss.created_at", anchor)
    _append_stats_in_filter(ss_clauses, ss_params, _stats_agent_expr("ss."), agents)
    _append_stats_in_filter(ss_clauses, ss_params, "ss.topic", topics)
    if adhoc == "session":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 1")
    _append_legacy_stats_flow_filter(ss_clauses, flow)
    if host and "local" not in _stats_filter_values(host):
        ss_clauses.append("0")
    _append_stats_in_filter(ss_clauses, ss_params, "ss.provider", providers)
    ss_where = " AND ".join(ss_clauses)

    try:
        with _stats_connection() as conn:
            event_rows = conn.execute(
                f"""SELECT {re_bucket} AS period, cm.id AS msg_id,
                          COALESCE(cm.adhoc, 0) AS adhoc, cm.status, cm.quota_delta, re.payload,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    {_latest_stats_event_join()}
                    WHERE {cm_where}""",
                cm_params,
            ).fetchall()
            legacy_rows = conn.execute(
                f"""SELECT {ss_bucket} AS period, ss.*
                    FROM session_stats ss
                    WHERE {ss_where}
                      AND NOT EXISTS (
                        SELECT 1
                        FROM chat_messages cm
                        JOIN run_events re
                          ON re.id = (
                            SELECT MAX(re2.id) FROM run_events re2
                            WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                          )
                        WHERE cm.session_id = ss.session_id
                      )""",
                ss_params,
            ).fetchall()
            count_rows = conn.execute(
                f"""SELECT {cm_bucket} AS period, cm.id AS msg_id,
                          COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    WHERE {count_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM run_events re
                        WHERE re.msg_id = cm.id AND re.event_type = 'stats'
                      )""",
                count_params,
            ).fetchall()

            grouped: dict[str, dict] = {}
            for event in event_rows:
                try:
                    stats = json.loads(event["payload"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    stats = {}
                agg = grouped.setdefault(event["period"], _stats_empty_aggregate())
                _stats_add_payload_to_aggregate(
                    agg, stats,
                    msg_id=event["msg_id"],
                    adhoc=bool(event["adhoc"]),
                    status=event["status"],
                    quota_delta=event["quota_delta"],
                    marked_bad=bool(event["marked_bad"]),
                    chart_series=chart_series,
                )
            for count in count_rows:
                _stats_add_turn_count_to_aggregate(
                    grouped.setdefault(count["period"], _stats_empty_aggregate()),
                    msg_id=count["msg_id"],
                    adhoc=bool(count["adhoc"]),
                    status=count["status"],
                    marked_bad=bool(count["marked_bad"]),
                )
            for legacy in legacy_rows:
                stats = dict(legacy)
                agg = grouped.setdefault(legacy["period"], _stats_empty_aggregate())
                qd = None
                if legacy["quota_before"] is not None and legacy["quota_after"] is not None:
                    qd = legacy["quota_after"] - legacy["quota_before"]
                _stats_add_payload_to_aggregate(
                    agg, stats,
                    adhoc=bool(legacy["adhoc"]),
                    status="done",
                    quota_delta=qd,
                    chart_series=chart_series,
                )
            result = [
                {"period": key, **_stats_finalize_aggregate(agg, chart_series)}
                for key, agg in grouped.items()
            ]
            result.sort(key=lambda r: r["period"], reverse=True)
            result = result[:limit]
        return result
    except sqlite3.OperationalError:
        return []


def get_stats_by_turn(
    days: int = 30, hours: int = 0, agent: str = "", topic: str = "", adhoc: str = "all",
    status: str = "", limit: int = 2000, anchor: Optional[str] = None, flow: str = "all",
    provider: str = "", host: str = "",
) -> list:
    # One row per completed turn, sourced from run_events rather than session_stats:
    # session_stats is keyed by session_id and gets overwritten on every resumed
    # turn of a multi-turn conversation, so it only ever holds the *latest* turn's
    # numbers. The per-turn "stats" event recorded in run_events at completion time
    # is the only place a given turn's own duration/cost/tokens survive later turns.
    cutoff = _stats_cutoff(days, hours, anchor=anchor)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)
    statuses = _stats_status_values(status)
    providers = _stats_filter_values(provider)

    turn_time_expr = "COALESCE(re.created_at, cm.completed_at, cm.created_at)"
    clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    params: list = []
    if cutoff:
        clauses.append(f"datetime({turn_time_expr}) >= datetime(?)")
        params.append(cutoff)
    _append_stats_anchor_upper(clauses, params, turn_time_expr, anchor)
    _append_stats_in_filter(clauses, params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(clauses, params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(clauses, params, "cm.topic", topics)
    _append_stats_status_filter(clauses, params, statuses)
    if adhoc == "session":
        clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(clauses, flow)
    _append_stats_in_filter(
        clauses, params,
        "CASE WHEN json_valid(re.payload) THEN json_extract(re.payload, '$.provider') END",
        providers,
    )
    where = " AND ".join(clauses)

    try:
        with _stats_connection() as conn:
            rows = conn.execute(
                f"""SELECT cm.id AS msg_id, {turn_time_expr} AS period, cm.topic,
                           {_EXECUTION_HOST} AS execution_host, {_REPORTING_AGENT} AS agent,
                           (SELECT epoch || '/' || agent_uid FROM remote_turns WHERE msg_id=cm.id) AS remote_agent_id,
                           cm.adhoc, cm.status, cm.quota_delta,
                           cm.created_at AS cm_created_at, cm.completed_at AS cm_completed_at,
                           re.payload,
                           {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    LEFT JOIN run_events re
                        ON re.id = (
                            SELECT MAX(re2.id) FROM run_events re2
                            WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                        )
                    WHERE {where}
                    ORDER BY datetime({turn_time_expr}) DESC, COALESCE(re.id, cm.id) DESC
                    LIMIT ?""",
                (*params, limit),
            ).fetchall()
    except sqlite3.OperationalError:
        return []

    result = []
    for r in rows:
        row = dict(r)
        payload = row.pop("payload")
        try:
            stats = json.loads(payload) if payload else {}
        except (json.JSONDecodeError, TypeError):
            stats = {}
        for key in ("provider", "remote_provider", "model"):
            row[key] = stats.get(key)
        row["sessions"] = 1
        row["total_turns"] = 1
        row["done_turns"] = 1 if row.get("status") == "done" else 0
        row["error_turns"] = 1 if row.get("status") == "error" else 0
        row["cancelled_turns"] = 1 if row.get("status") == "cancelled" else 0
        row["marked_bad"] = 1 if row.get("marked_bad") else 0
        row["message_ids"] = [row["msg_id"]]
        row["input_tokens"] = stats.get("input_tokens")
        row["output_tokens"] = stats.get("output_tokens")
        row["cache_read_tokens"] = stats.get("cache_read_tokens")
        row["cache_write_tokens"] = stats.get("cache_write_tokens")
        row["cost_usd"] = stats.get("cost_usd")
        duration_ms = stats.get("duration_ms")
        if duration_ms is None:
            duration_ms = _elapsed_ms_between(row.pop("cm_created_at", None), row.pop("cm_completed_at", None))
        else:
            row.pop("cm_created_at", None)
            row.pop("cm_completed_at", None)
        row["duration_ms"] = duration_ms
        result.append(row)
    return result


def _breakdown_chart_group_key(row: dict, *, include_topic: bool, include_session: bool) -> tuple:
    key = [row.get("period")]
    if include_topic:
        key.append(row.get("topic"))
    key.append(row.get("agent_key"))
    if include_session:
        key.append(row.get("session_type"))
    return tuple(key)


def _merge_breakdown_chart_aggregates(
    conn: sqlite3.Connection,
    rows: list[dict],
    *,
    period: str,
    days: int,
    agent: str,
    topic: str,
    adhoc: str,
    flow: str,
    tz_offset_minutes: int,
    chart_series: Optional[list[dict]],
    breakdown: str,
    anchor: Optional[str] = None,
) -> None:
    if not rows or not chart_series:
        return
    tz_shift = f"{-tz_offset_minutes} minutes"
    if period == "hourly":
        bucket = f"strftime('%Y-%m-%d %H:00', datetime(created_at, '{tz_shift}'))"
    elif period == "weekly":
        bucket = f"strftime('%Y-%m-%d', datetime(created_at, '{tz_shift}'), '-' || strftime('%w', datetime(created_at, '{tz_shift}')) || ' days')"
    else:
        bucket = f"strftime('%Y-%m-%d', datetime(created_at, '{tz_shift}'))"
    include_topic = breakdown in {"topic_agent", "topic_agent_session"}
    include_session = breakdown in {"agent_session", "topic_agent_session"}
    base_agent = _stats_agent_expr()
    agent_key_expr = base_agent
    if include_session:
        agent_key_expr = f"{base_agent} || CASE WHEN COALESCE(adhoc, 0) = 1 THEN '!' ELSE '' END"
    session_type = "CASE WHEN COALESCE(adhoc, 0) = 1 THEN 'adhoc' ELSE 'session' END"

    select_dims = [f"{bucket} AS period"]
    group_dims = ["period", "agent_key"]
    if include_topic:
        select_dims.append("topic")
        group_dims.append("topic")
    select_dims.extend([f"{agent_key_expr} AS agent_key", f"{agent_key_expr} AS agent"])
    if include_session:
        select_dims.append(f"{session_type} AS session_type")
        group_dims.append("session_type")

    cutoff = _stats_cutoff(days, anchor=anchor)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)
    clauses: list[str] = ["created_at IS NOT NULL"]
    params: list = []
    if cutoff:
        clauses.append("datetime(created_at) >= datetime(?)")
        params.append(cutoff)
    _append_stats_anchor_upper(clauses, params, "created_at", anchor)
    _append_stats_in_filter(clauses, params, _stats_agent_expr(), agents)
    _append_stats_in_filter(clauses, params, "topic", topics)
    if adhoc == "session":
        clauses.append("COALESCE(adhoc, 0) = 0")
    elif adhoc == "adhoc":
        clauses.append("COALESCE(adhoc, 0) = 1")
    _append_legacy_stats_flow_filter(clauses, flow)
    where = " AND ".join(clauses)

    for series in chart_series:
        metric = str(series.get("metric") or "")
        agg = str(series.get("agg") or "sum").lower()
        expr = _STATS_CHART_METRIC_EXPR.get(metric)
        if agg not in _STATS_CHART_AGGS:
            continue
        field = _stats_chart_field(metric, agg)
        if metric == "cache_hit_rate":
            sample_rows = conn.execute(
                f"""SELECT {', '.join(select_dims)},
                          input_tokens, cache_read_tokens, cache_write_tokens
                    FROM session_stats
                    WHERE {where}""",
                params,
            ).fetchall()
            grouped_hits: dict[tuple, list[float]] = {}
            grouped_totals: dict[tuple, list[float]] = {}
            for sample in sample_rows:
                sample_dict = dict(sample)
                hits, total = _cache_hit_components(
                    float(sample_dict.get("input_tokens") or 0),
                    float(sample_dict.get("cache_read_tokens") or 0),
                    float(sample_dict.get("cache_write_tokens") or 0),
                )
                if total > 0:
                    key = _breakdown_chart_group_key(
                        sample_dict, include_topic=include_topic, include_session=include_session
                    )
                    grouped_hits.setdefault(key, []).append(hits)
                    grouped_totals.setdefault(key, []).append(total)
            for row in rows:
                key = _breakdown_chart_group_key(row, include_topic=include_topic, include_session=include_session)
                hits = sum(grouped_hits.get(key, []))
                total = sum(grouped_totals.get(key, []))
                row[field] = (hits / total) * 100 if total > 0 else None
            continue
        if not expr:
            continue
        sample_rows = conn.execute(
            f"""SELECT {', '.join(select_dims)}, {expr} AS value
                FROM session_stats
                WHERE {where} AND ({expr}) IS NOT NULL""",
            params,
        ).fetchall()
        grouped: dict[tuple, list[float]] = {}
        for sample in sample_rows:
            sample_dict = dict(sample)
            grouped.setdefault(
                _breakdown_chart_group_key(sample_dict, include_topic=include_topic, include_session=include_session),
                [],
            ).append(sample_dict["value"])
        for row in rows:
            row[field] = _aggregate_values(
                grouped.get(_breakdown_chart_group_key(row, include_topic=include_topic, include_session=include_session), []),
                agg,
            )


def get_stats_by_agent_breakdown(
    period: str = "daily",
    days: int = 30,
    agent: str = "",
    topic: str = "",
    adhoc: str = "all",
    status: str = "",
    tz_offset_minutes: int = 0,
    include_session: bool = False,
    chart_series: Optional[list[dict]] = None,
    flow: str = "all",
) -> list:
    breakdown = "agent_session" if include_session else "agent"
    return get_stats_by_breakdown(
        period, days, agent, topic, adhoc, status, tz_offset_minutes, breakdown, chart_series, flow=flow,
    )


def get_stats_by_breakdown(
    period: str = "daily",
    days: int = 30,
    agent: str = "",
    topic: str = "",
    adhoc: str = "all",
    status: str = "",
    tz_offset_minutes: int = 0,
    breakdown: str = "agent",
    chart_series: Optional[list[dict]] = None,
    anchor: Optional[str] = None,
    flow: str = "all",
    provider: str = "", host: str = "",
) -> list:
    tz_shift = f"{-tz_offset_minutes} minutes"
    re_bucket = _stats_bucket_expr("re.created_at", period, tz_shift)
    cm_time_expr = "COALESCE(cm.completed_at, cm.created_at)"
    cm_bucket = _stats_bucket_expr(cm_time_expr, period, tz_shift)
    ss_bucket = _stats_bucket_expr("ss.created_at", period, tz_shift)
    include_topic = breakdown in {"topic_agent", "topic_agent_session"}
    include_session = breakdown in {"agent_session", "topic_agent_session"}
    base_agent = _stats_agent_expr()
    if not days:
        limit = 5000
    elif period == "hourly":
        limit = days * 24 + 1
    elif period == "weekly":
        limit = max(days // 7, 1) + 1
    else:
        limit = days + 1
    cutoff = _stats_cutoff(days, anchor=anchor)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)
    statuses = _stats_status_values(status)
    providers = _stats_filter_values(provider)

    cm_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')", "cm.created_at IS NOT NULL"]
    cm_params: list = []
    if cutoff:
        cm_clauses.append("datetime(re.created_at) >= datetime(?)")
        cm_params.append(cutoff)
    _append_stats_anchor_upper(cm_clauses, cm_params, "re.created_at", anchor)
    _append_stats_in_filter(cm_clauses, cm_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(cm_clauses, cm_params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(cm_clauses, cm_params, "cm.topic", topics)
    _append_stats_status_filter(cm_clauses, cm_params, statuses)

    if adhoc == "session":
        cm_clauses.append("COALESCE(adhoc, 0) = 0")
    elif adhoc == "adhoc":
        cm_clauses.append("COALESCE(adhoc, 0) = 1")
    _append_stats_flow_filter(cm_clauses, flow)

    ss_clauses: list[str] = ["ss.created_at IS NOT NULL"]
    ss_params: list = []
    if statuses and "done" not in statuses:
        ss_clauses.append("1 = 0")
    if cutoff:
        ss_clauses.append("datetime(ss.created_at) >= datetime(?)")
        ss_params.append(cutoff)
    _append_stats_anchor_upper(ss_clauses, ss_params, "ss.created_at", anchor)
    _append_stats_in_filter(ss_clauses, ss_params, _stats_agent_expr("ss."), agents)
    _append_stats_in_filter(ss_clauses, ss_params, "ss.topic", topics)
    if adhoc == "session":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 1")
    _append_legacy_stats_flow_filter(ss_clauses, flow)
    if host and "local" not in _stats_filter_values(host):
        ss_clauses.append("0")

    _append_stats_in_filter(
        cm_clauses, cm_params,
        "CASE WHEN json_valid(re.payload) THEN json_extract(re.payload, '$.provider') END",
        providers,
    )
    _append_stats_in_filter(ss_clauses, ss_params, "ss.provider", providers)
    cm_where = " AND ".join(cm_clauses)

    count_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')", "cm.created_at IS NOT NULL"]
    count_params: list = []
    if cutoff:
        count_clauses.append("datetime(COALESCE(cm.completed_at, cm.created_at)) >= datetime(?)")
        count_params.append(cutoff)
    _append_stats_anchor_upper(count_clauses, count_params, "COALESCE(cm.completed_at, cm.created_at)", anchor)
    _append_stats_in_filter(count_clauses, count_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(count_clauses, count_params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(count_clauses, count_params, "cm.topic", topics)
    _append_stats_status_filter(count_clauses, count_params, statuses)
    if adhoc == "session":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        count_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(count_clauses, flow)
    if providers:
        count_clauses.append("1 = 0")  # Turns without stats have no recorded provider.
    count_where = " AND ".join(count_clauses)
    ss_where = " AND ".join(ss_clauses)

    try:
        with _stats_connection() as conn:
            event_rows = conn.execute(
                f"""SELECT {re_bucket} AS period, cm.id AS msg_id, cm.topic,
                          COALESCE({_REPORTING_AGENT}, 'unknown') AS agent,
                          COALESCE(cm.adhoc, 0) AS adhoc, cm.status, cm.quota_delta, re.payload,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    {_latest_stats_event_join()}
                    WHERE {cm_where}""",
                cm_params,
            ).fetchall()
            legacy_rows = conn.execute(
                f"""SELECT {ss_bucket} AS period, ss.*,
                          {_stats_agent_expr("ss.")} AS agent_label
                    FROM session_stats ss
                    WHERE {ss_where}
                      AND NOT EXISTS (
                        SELECT 1
                        FROM chat_messages cm
                        JOIN run_events re
                          ON re.id = (
                            SELECT MAX(re2.id) FROM run_events re2
                            WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                          )
                        WHERE cm.session_id = ss.session_id
                      )""",
                ss_params,
            ).fetchall()
            count_rows = conn.execute(
                f"""SELECT {cm_bucket} AS period, cm.id AS msg_id, cm.topic,
                          COALESCE({_REPORTING_AGENT}, 'unknown') AS agent,
                          COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    WHERE {count_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM run_events re
                        WHERE re.msg_id = cm.id AND re.event_type = 'stats'
                      )""",
                count_params,
            ).fetchall()

            def key_for(period_value: str, topic_value: Optional[str], agent_value: str, adhoc_value: bool) -> tuple:
                agent_key = f"{agent_value}!" if include_session and adhoc_value else agent_value
                parts: list = [period_value]
                if include_topic:
                    parts.append(topic_value or "unknown")
                parts.append(agent_key)
                if include_session:
                    parts.append("adhoc" if adhoc_value else "session")
                return tuple(parts)

            grouped: dict[tuple, dict] = {}
            dims: dict[tuple, dict] = {}
            for event in event_rows:
                adhoc_value = bool(event["adhoc"])
                key = key_for(event["period"], event["topic"], event["agent"], adhoc_value)
                dims.setdefault(key, {
                    "period": event["period"],
                    **({"topic": event["topic"] or "unknown"} if include_topic else {}),
                    "agent_key": f"{event['agent']}!" if include_session and adhoc_value else event["agent"],
                    "agent": f"{event['agent']}!" if include_session and adhoc_value else event["agent"],
                    **({"session_type": "adhoc" if adhoc_value else "session"} if include_session else {}),
                })
                try:
                    stats = json.loads(event["payload"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    stats = {}
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(key, _stats_empty_aggregate()),
                    stats,
                    msg_id=event["msg_id"],
                    adhoc=adhoc_value,
                    status=event["status"],
                    quota_delta=event["quota_delta"],
                    marked_bad=bool(event["marked_bad"]),
                    chart_series=chart_series,
                )
            for count in count_rows:
                adhoc_value = bool(count["adhoc"])
                key = key_for(count["period"], count["topic"], count["agent"], adhoc_value)
                dims.setdefault(key, {
                    "period": count["period"],
                    **({"topic": count["topic"] or "unknown"} if include_topic else {}),
                    "agent_key": f"{count['agent']}!" if include_session and adhoc_value else count["agent"],
                    "agent": f"{count['agent']}!" if include_session and adhoc_value else count["agent"],
                    **({"session_type": "adhoc" if adhoc_value else "session"} if include_session else {}),
                })
                _stats_add_turn_count_to_aggregate(
                    grouped.setdefault(key, _stats_empty_aggregate()),
                    msg_id=count["msg_id"],
                    adhoc=adhoc_value,
                    status=count["status"],
                    marked_bad=bool(count["marked_bad"]),
                )
            for legacy in legacy_rows:
                adhoc_value = bool(legacy["adhoc"])
                agent_label = legacy["agent_label"] or "unknown"
                key = key_for(legacy["period"], legacy["topic"], agent_label, adhoc_value)
                dims.setdefault(key, {
                    "period": legacy["period"],
                    **({"topic": legacy["topic"] or "unknown"} if include_topic else {}),
                    "agent_key": f"{agent_label}!" if include_session and adhoc_value else agent_label,
                    "agent": f"{agent_label}!" if include_session and adhoc_value else agent_label,
                    **({"session_type": "adhoc" if adhoc_value else "session"} if include_session else {}),
                })
                qd = None
                if legacy["quota_before"] is not None and legacy["quota_after"] is not None:
                    qd = legacy["quota_after"] - legacy["quota_before"]
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(key, _stats_empty_aggregate()),
                    dict(legacy),
                    adhoc=adhoc_value,
                    status="done",
                    quota_delta=qd,
                    chart_series=chart_series,
                )
            result = [
                {**dims[key], **_stats_finalize_aggregate(agg, chart_series)}
                for key, agg in grouped.items()
            ]
            result.sort(key=lambda r: (r["period"], r["sessions"]), reverse=True)
            result = result[:limit * 20]
        return result
    except sqlite3.OperationalError:
        return []


def _stats_preset_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["state"] = json.loads(item.pop("state_json") or "{}")
    item["is_default"] = bool(item.get("is_default"))
    return item


def list_stats_filter_presets() -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            """SELECT id, name, state_json, is_default, created_at, updated_at
               FROM stats_filter_presets
               ORDER BY display_order, lower(name)"""
        ).fetchall()
    return [_stats_preset_row(row) for row in rows]


def create_stats_filter_preset(name: str, state: dict) -> dict:
    with _connection() as conn:
        cur = conn.execute(
            """INSERT INTO stats_filter_presets(name, state_json, display_order)
               VALUES (?, ?, COALESCE((SELECT MAX(display_order) + 1 FROM stats_filter_presets), 0))""",
            (name.strip(), json.dumps(state, sort_keys=True)),
        )
        row = conn.execute(
            """SELECT id, name, state_json, is_default, created_at, updated_at
               FROM stats_filter_presets WHERE id=?""",
            (cur.lastrowid,),
        ).fetchone()
    return _stats_preset_row(row)


def update_stats_filter_preset(preset_id: int, name: Optional[str] = None, state: Optional[dict] = None, is_default: Optional[bool] = None) -> Optional[dict]:
    with _connection() as conn:
        if is_default is True:
            conn.execute("UPDATE stats_filter_presets SET is_default=0")
        fields: list[str] = []
        params: list = []
        if name is not None:
            fields.append("name=?")
            params.append(name.strip())
        if state is not None:
            fields.append("state_json=?")
            params.append(json.dumps(state, sort_keys=True))
        if is_default is not None:
            fields.append("is_default=?")
            params.append(1 if is_default else 0)
        if fields:
            fields.append("updated_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now')")
            conn.execute(f"UPDATE stats_filter_presets SET {', '.join(fields)} WHERE id=?", (*params, preset_id))
        row = conn.execute(
            """SELECT id, name, state_json, is_default, created_at, updated_at
               FROM stats_filter_presets WHERE id=?""",
            (preset_id,),
        ).fetchone()
    return _stats_preset_row(row) if row else None


def delete_stats_filter_preset(preset_id: int) -> bool:
    with _connection() as conn:
        cur = conn.execute("DELETE FROM stats_filter_presets WHERE id=?", (preset_id,))
        return cur.rowcount > 0


def get_stats_by_agent(
    days: int = 30, agent: str = "", topic: str = "", adhoc: str = "all",
    anchor: Optional[str] = None, flow: str = "all", provider: str = "", host: str = "",
) -> list:
    cutoff = _stats_cutoff(days, anchor=anchor)
    providers = _stats_filter_values(provider)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)

    cm_clauses: list[str] = ["cm.role = 'assistant'"]
    cm_params: list = []
    if cutoff:
        cm_clauses.append("datetime(re.created_at) >= datetime(?)")
        cm_params.append(cutoff)
    _append_stats_anchor_upper(cm_clauses, cm_params, "re.created_at", anchor)
    _append_stats_in_filter(cm_clauses, cm_params, "cm.topic", topics)
    _append_stats_in_filter(cm_clauses, cm_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(cm_clauses, cm_params, _EXECUTION_HOST, _stats_filter_values(host))

    if adhoc == "session":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(cm_clauses, flow)

    ss_clauses: list[str] = ["ss.created_at IS NOT NULL"]
    ss_params: list = []
    if cutoff:
        ss_clauses.append("datetime(ss.created_at) >= datetime(?)")
        ss_params.append(cutoff)
    _append_stats_anchor_upper(ss_clauses, ss_params, "ss.created_at", anchor)
    _append_stats_in_filter(ss_clauses, ss_params, "ss.topic", topics)
    _append_stats_in_filter(ss_clauses, ss_params, _stats_agent_expr("ss."), agents)
    if adhoc == "session":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 1")
    _append_legacy_stats_flow_filter(ss_clauses, flow)
    if host and "local" not in _stats_filter_values(host):
        ss_clauses.append("0")
    count_where = " AND ".join(cm_clauses).replace(
        "re.created_at", "COALESCE(cm.completed_at, cm.created_at)"
    )
    _append_stats_in_filter(
        cm_clauses, cm_params,
        "CASE WHEN json_valid(re.payload) THEN json_extract(re.payload, '$.provider') END",
        providers,
    )
    _append_stats_in_filter(ss_clauses, ss_params, "ss.provider", providers)
    cm_where = " AND ".join(cm_clauses)
    ss_where = " AND ".join(ss_clauses)

    try:
        with _stats_connection() as conn:
            event_rows = conn.execute(
                f"""SELECT COALESCE({_REPORTING_AGENT}, 'unknown') AS agent,
                          cm.id AS msg_id, COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          cm.quota_delta, re.payload, {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    {_latest_stats_event_join()}
                    WHERE {cm_where}""",
                cm_params,
            ).fetchall()
            legacy_rows = conn.execute(
                f"""SELECT ss.*, {_stats_agent_expr("ss.")} AS agent_label
                    FROM session_stats ss
                    WHERE {ss_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM chat_messages cm
                        JOIN run_events re
                          ON re.id = (
                            SELECT MAX(re2.id) FROM run_events re2
                            WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                          )
                        WHERE cm.session_id = ss.session_id
                      )""",
                ss_params,
            ).fetchall()
            count_rows = [] if providers else conn.execute(
                f"""SELECT COALESCE({_REPORTING_AGENT}, 'unknown') AS agent,
                          cm.id AS msg_id, COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    WHERE {count_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM run_events re
                        WHERE re.msg_id = cm.id AND re.event_type = 'stats'
                      )""",
                cm_params,
            ).fetchall()
            grouped: dict[str, dict] = {}
            for event in event_rows:
                try:
                    stats = json.loads(event["payload"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    stats = {}
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(event["agent"], _stats_empty_aggregate()),
                    stats,
                    msg_id=event["msg_id"],
                    adhoc=bool(event["adhoc"]),
                    status=event["status"],
                    quota_delta=event["quota_delta"],
                    marked_bad=bool(event["marked_bad"]),
                )
            for count in count_rows:
                _stats_add_turn_count_to_aggregate(
                    grouped.setdefault(count["agent"], _stats_empty_aggregate()),
                    msg_id=count["msg_id"],
                    adhoc=bool(count["adhoc"]),
                    status=count["status"],
                    marked_bad=bool(count["marked_bad"]),
                )
            for legacy in legacy_rows:
                qd = None
                if legacy["quota_before"] is not None and legacy["quota_after"] is not None:
                    qd = legacy["quota_after"] - legacy["quota_before"]
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(legacy["agent_label"] or "unknown", _stats_empty_aggregate()),
                    dict(legacy),
                    adhoc=bool(legacy["adhoc"]),
                    status="done",
                    quota_delta=qd,
                )
        result = [{"agent": key, **_stats_finalize_aggregate(agg)} for key, agg in grouped.items()]
        result.sort(key=lambda r: r["sessions"], reverse=True)
        return result
    except sqlite3.OperationalError:
        return []


def get_stats_by_topic(
    days: int = 30, agent: str = "", topic: str = "", adhoc: str = "all",
    anchor: Optional[str] = None, flow: str = "all", provider: str = "", host: str = "",
) -> list:
    cutoff = _stats_cutoff(days, anchor=anchor)
    providers = _stats_filter_values(provider)
    agents = _stats_filter_values(agent)
    topics = _stats_filter_values(topic)

    cm_clauses: list[str] = ["cm.role = 'assistant'", "cm.status IN ('done', 'error', 'cancelled')"]
    cm_params: list = []
    if cutoff:
        cm_clauses.append("datetime(re.created_at) >= datetime(?)")
        cm_params.append(cutoff)
    _append_stats_anchor_upper(cm_clauses, cm_params, "re.created_at", anchor)
    _append_stats_in_filter(cm_clauses, cm_params, _REPORTING_AGENT, agents)
    _append_stats_in_filter(cm_clauses, cm_params, _EXECUTION_HOST, _stats_filter_values(host))
    _append_stats_in_filter(cm_clauses, cm_params, "cm.topic", topics)

    if adhoc == "session":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        cm_clauses.append("COALESCE(cm.adhoc, 0) = 1")
    _append_stats_flow_filter(cm_clauses, flow)

    ss_clauses: list[str] = ["ss.topic IS NOT NULL"]
    ss_params: list = []
    if cutoff:
        ss_clauses.append("datetime(ss.created_at) >= datetime(?)")
        ss_params.append(cutoff)
    _append_stats_anchor_upper(ss_clauses, ss_params, "ss.created_at", anchor)
    _append_stats_in_filter(ss_clauses, ss_params, _stats_agent_expr("ss."), agents)
    _append_stats_in_filter(ss_clauses, ss_params, "ss.topic", topics)
    if adhoc == "session":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 0")
    elif adhoc == "adhoc":
        ss_clauses.append("COALESCE(ss.adhoc, 0) = 1")
    _append_legacy_stats_flow_filter(ss_clauses, flow)
    if host and "local" not in _stats_filter_values(host):
        ss_clauses.append("0")
    count_where = " AND ".join(cm_clauses).replace(
        "re.created_at", "COALESCE(cm.completed_at, cm.created_at)"
    )
    _append_stats_in_filter(
        cm_clauses, cm_params,
        "CASE WHEN json_valid(re.payload) THEN json_extract(re.payload, '$.provider') END",
        providers,
    )
    _append_stats_in_filter(ss_clauses, ss_params, "ss.provider", providers)
    cm_where = " AND ".join(cm_clauses)
    ss_where = " AND ".join(ss_clauses)

    try:
        with _stats_connection() as conn:
            event_rows = conn.execute(
                f"""SELECT COALESCE(cm.topic, 'unknown') AS topic,
                          cm.id AS msg_id, COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          cm.quota_delta, re.payload, {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    {_latest_stats_event_join()}
                    WHERE {cm_where}""",
                cm_params,
            ).fetchall()
            legacy_rows = conn.execute(
                f"""SELECT ss.*
                    FROM session_stats ss
                    WHERE {ss_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM chat_messages cm
                        JOIN run_events re
                          ON re.id = (
                            SELECT MAX(re2.id) FROM run_events re2
                            WHERE re2.msg_id = cm.id AND re2.event_type = 'stats'
                          )
                        WHERE cm.session_id = ss.session_id
                      )""",
                ss_params,
            ).fetchall()
            count_rows = [] if providers else conn.execute(
                f"""SELECT COALESCE(cm.topic, 'unknown') AS topic,
                          cm.id AS msg_id, COALESCE(cm.adhoc, 0) AS adhoc, cm.status,
                          {_marked_bad_expr("cm")} AS marked_bad
                    FROM chat_messages cm
                    WHERE {count_where}
                      AND NOT EXISTS (
                        SELECT 1 FROM run_events re
                        WHERE re.msg_id = cm.id AND re.event_type = 'stats'
                      )""",
                cm_params,
            ).fetchall()
            grouped: dict[str, dict] = {}
            for event in event_rows:
                try:
                    stats = json.loads(event["payload"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    stats = {}
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(event["topic"], _stats_empty_aggregate()),
                    stats,
                    msg_id=event["msg_id"],
                    adhoc=bool(event["adhoc"]),
                    status=event["status"],
                    quota_delta=event["quota_delta"],
                    marked_bad=bool(event["marked_bad"]),
                )
            for count in count_rows:
                _stats_add_turn_count_to_aggregate(
                    grouped.setdefault(count["topic"], _stats_empty_aggregate()),
                    msg_id=count["msg_id"],
                    adhoc=bool(count["adhoc"]),
                    status=count["status"],
                    marked_bad=bool(count["marked_bad"]),
                )
            for legacy in legacy_rows:
                qd = None
                if legacy["quota_before"] is not None and legacy["quota_after"] is not None:
                    qd = legacy["quota_after"] - legacy["quota_before"]
                _stats_add_payload_to_aggregate(
                    grouped.setdefault(legacy["topic"] or "unknown", _stats_empty_aggregate()),
                    dict(legacy),
                    adhoc=bool(legacy["adhoc"]),
                    status="done",
                    quota_delta=qd,
                )
        result = [{"topic": key, **_stats_finalize_aggregate(agg)} for key, agg in grouped.items()]
        result.sort(key=lambda r: r["sessions"], reverse=True)
        return result
    except sqlite3.OperationalError:
        return []


def get_stats_filter_options() -> dict:
    try:
        with _stats_connection() as conn:
            agents = [
                r[0] for r in conn.execute(
                    f"""SELECT DISTINCT agent_value FROM (
                          SELECT {_stats_agent_expr()} AS agent_value
                          FROM session_stats
                          WHERE agent IS NOT NULL OR harness IS NOT NULL
                          UNION
                          SELECT {_REPORTING_AGENT} AS agent_value
                          FROM chat_messages cm
                          WHERE role='assistant' AND agent IS NOT NULL
                            AND status IN ('done', 'error', 'cancelled')
                        ) WHERE agent_value IS NOT NULL ORDER BY 1"""
                ).fetchall() if r[0]
            ]
            topics = [
                r[0] for r in conn.execute(
                    """SELECT DISTINCT topic_value FROM (
                         SELECT topic AS topic_value
                         FROM session_stats
                         WHERE topic IS NOT NULL
                         UNION
                         SELECT topic AS topic_value
                         FROM chat_messages
                         WHERE role='assistant' AND topic IS NOT NULL
                           AND status IN ('done', 'error', 'cancelled')
                       ) WHERE topic_value IS NOT NULL ORDER BY 1"""
                ).fetchall()
            ]
            hosts = [r[0] for r in conn.execute(
                "SELECT DISTINCT substr(endpoint,1,instr(endpoint,'/')-1) FROM remote_turns ORDER BY 1")]
            providers = [r[0] for r in conn.execute(
                "SELECT DISTINCT json_extract(payload,'$.provider') FROM run_events "
                "WHERE event_type='stats' AND json_valid(payload) AND msg_id IN (SELECT msg_id FROM remote_turns)") if r[0]]
        return {"agents": agents, "topics": topics, **({"hosts": hosts, "providers": providers} if hosts else {})}
    except sqlite3.OperationalError:
        return {"agents": [], "topics": []}


# ── run events ─────────────────────────────────────────────────────────────────

# ── git diff reverts ───────────────────────────────────────────────────────────

def record_git_diff_revert(msg_id: int, repo: str, file_paths: list[str]) -> None:
    with _connection() as conn:
        inserted = []
        for file_path in file_paths:
            cur = conn.execute(
                "INSERT OR IGNORE INTO git_diff_reverts (msg_id, repo, file_path) VALUES (?, ?, ?)",
                (msg_id, repo, file_path),
            )
            if cur.rowcount:
                inserted.append(file_path)
        row = conn.execute(
            "SELECT topic, agent FROM chat_messages WHERE id=? AND role='assistant'", (msg_id,),
        ).fetchone()
        if row and inserted:
            _insert_realtime_event(conn, "diff.reverted", row["topic"], row["agent"], msg_id, None, {
                "repo": repo, "files": inserted,
            })


def get_diff_revert_eligibility(msg_id: int, repo: str) -> dict[str, str]:
    """Return {file_path: 'revertable'|'conflicting'|'reverted'} for a GitDiff event.

    A file is revertable when no non-reverted GitDiff that landed later (by
    completed_at, falling back to msg_id when either side's completion time
    is unknown) in the same topic and repo has also touched that file.
    completed_at is the tiebreaker rather than msg_id alone because two turns
    on the same topic can run concurrently and finish out of msg_id order —
    using raw id would call the earlier-finishing (but higher-id) turn
    "later" than a turn that actually landed after it.
    """
    with _connection() as conn:
        row = conn.execute(
            "SELECT topic, context, completed_at FROM chat_messages WHERE id = ? AND role = 'assistant'",
            (msg_id,),
        ).fetchone()
        if not row or not row['context']:
            return {}

        topic = row['topic']
        this_completed_at = row['completed_at']
        try:
            tools = json.loads(row['context'])
        except Exception:
            return {}

        this_diff = next(
            (t for t in tools if t.get('name') == 'GitDiff' and t.get('repo') == repo),
            None,
        )
        if not this_diff:
            return {}

        this_files = {f['path'] for f in this_diff.get('files', [])}
        if not this_files:
            return {}

        already_reverted = {
            r['file_path'] for r in conn.execute(
                "SELECT file_path FROM git_diff_reverts WHERE msg_id = ? AND repo = ?",
                (msg_id, repo),
            ).fetchall()
        }

        candidate_rows = conn.execute(
            """SELECT id, context, completed_at FROM chat_messages
               WHERE topic = ? AND role = 'assistant' AND id != ? AND context IS NOT NULL""",
            (topic, msg_id),
        ).fetchall()

        def _is_later(cand) -> bool:
            cand_completed_at = cand['completed_at']
            if this_completed_at and cand_completed_at and cand_completed_at != this_completed_at:
                return cand_completed_at > this_completed_at
            return cand['id'] > msg_id

        later_rows = [r for r in candidate_rows if _is_later(r)]

        later_ids = [r['id'] for r in later_rows]
        later_reverted_map: dict[int, set[str]] = {}
        if later_ids:
            placeholders = ','.join('?' * len(later_ids))
            for r in conn.execute(
                f"SELECT msg_id, file_path FROM git_diff_reverts"
                f" WHERE msg_id IN ({placeholders}) AND repo = ?",
                [*later_ids, repo],
            ).fetchall():
                later_reverted_map.setdefault(r['msg_id'], set()).add(r['file_path'])

    later_touched: set[str] = set()
    for later_row in later_rows:
        try:
            later_tools = json.loads(later_row['context'])
        except Exception:
            continue
        for t in later_tools:
            if t.get('name') == 'GitDiff' and t.get('repo') == repo:
                lr = later_reverted_map.get(later_row['id'], set())
                for f in t.get('files', []):
                    fpath = f['path']
                    if fpath not in lr:
                        later_touched.add(fpath)

    omitted = set(this_diff.get('omitted_paths') or [])
    return {
        fpath: (
            'reverted' if fpath in already_reverted
            else 'conflicting' if fpath in later_touched
            else 'diff_too_large' if fpath in omitted
            else 'revertable'
        )
        for fpath in this_files
    }


def get_message_gitdiff(msg_id: int, repo: str) -> Optional[dict]:
    """Return the GitDiff tool event for a given message and repo, or None."""
    with _connection() as conn:
        row = conn.execute(
            "SELECT context FROM chat_messages WHERE id = ? AND role = 'assistant'",
            (msg_id,),
        ).fetchone()
    if not row or not row['context']:
        return None
    try:
        tools = json.loads(row['context'])
    except Exception:
        return None
    return next(
        (t for t in tools if t.get('name') == 'GitDiff' and t.get('repo') == repo),
        None,
    )


def save_file_edit(file_path: str, before: str, after: str) -> int:
    with _connection() as conn:
        cur = conn.execute(
            "INSERT INTO file_edit_history (file_path, before, after) VALUES (?, ?, ?)",
            (file_path, before, after),
        )
        return cur.lastrowid


def get_file_edit_history(file_path: str, limit: int = 20) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT id, file_path, before, after, edited_at FROM file_edit_history WHERE file_path = ? ORDER BY id DESC LIMIT ?",
            (file_path, limit),
        ).fetchall()
    return [dict(r) for r in rows]


def get_file_edit_by_id(edit_id: int) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            "SELECT id, file_path, before, after, edited_at FROM file_edit_history WHERE id = ?",
            (edit_id,),
        ).fetchone()
    return dict(row) if row else None


def _utc_now_iso() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _elapsed_ms_between(start: Optional[str], end: Optional[str]) -> Optional[int]:
    """Wall-clock milliseconds between two ISO-8601 timestamps, or None when
    either side is missing/unparseable or the window is inverted. This is the
    elapsed-time fallback for terminal turns that never reported a model-side
    duration — cancelled/errored turns have no `stats` event, so their
    `completed_at` (finish) minus `created_at` (dispatch) is all we have."""
    from datetime import datetime, timezone

    def _ms(value: Optional[str]) -> Optional[int]:
        if not value:
            return None
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)

    s, e = _ms(start), _ms(end)
    if s is None or e is None or e < s:
        return None
    return e - s


def _insert_realtime_event_row(
    conn: sqlite3.Connection, event_type: str, topic: Optional[str],
    agent: Optional[str], msg_id: Optional[int], run_seq: Optional[int], payload,
) -> int:
    encoded = payload if isinstance(payload, str) else json.dumps(payload or {})
    cur = conn.execute(
        """INSERT INTO realtime_events
           (event_type, topic, agent, msg_id, run_seq, payload)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (event_type, topic, agent, msg_id, run_seq, encoded),
    )
    return int(cur.lastrowid)


def _notify_realtime_commit(event_id: int) -> None:
    # Commit the domain mutation and publication row together before waking
    # sockets. The listener may run on a worker thread and must marshal itself
    # onto its owning event loop.
    listener = _realtime_commit_listener
    if listener:
        listener(event_id)


def _insert_realtime_event(
    conn: sqlite3.Connection, event_type: str, topic: Optional[str],
    agent: Optional[str], msg_id: Optional[int], run_seq: Optional[int], payload,
) -> int:
    event_id = _insert_realtime_event_row(
        conn, event_type, topic, agent, msg_id, run_seq, payload,
    )
    conn.commit()
    _notify_realtime_commit(event_id)
    return event_id


def set_realtime_commit_listener(listener: Optional[Callable[[int], None]]) -> None:
    global _realtime_commit_listener
    _realtime_commit_listener = listener


def insert_realtime_event(
    event_type: str, topic: Optional[str], agent: Optional[str],
    payload=None, msg_id: Optional[int] = None, run_seq: Optional[int] = None,
) -> int:
    with _connection() as conn:
        return _insert_realtime_event(conn, event_type, topic, agent, msg_id, run_seq, payload)


def get_realtime_cursor() -> int:
    with _connection() as conn:
        return int(conn.execute("SELECT COALESCE(MAX(event_id), 0) FROM realtime_events").fetchone()[0])


def _realtime_scope_sql(scopes: list[dict]) -> tuple[list[str], list]:
    clauses, params = [], []
    for scope in scopes:
        if scope.get("lifecycle") == "global":
            return ["1=1"], []
        topic = scope.get("topic")
        agent = scope.get("agent")
        if not topic:
            continue
        if agent is None:
            clauses.append("topic=?")
            params.append(topic)
        else:
            clauses.append("(topic=? AND agent=?)")
            params.extend((topic, agent))
    return clauses, params


def get_realtime_replay(after_event_id: int, scopes: list[dict], limit: int = 501) -> tuple[dict, list[dict]]:
    """Read replay metadata and scoped events at one durable watermark."""
    clauses, scope_params = _realtime_scope_sql(scopes)
    with _connection() as conn:
        # sqlite3 does not start a read transaction for SELECT statements, so
        # begin explicitly to keep pruning/publication from changing the range
        # between the continuity check and scoped event read.
        conn.execute("BEGIN")
        current = int(conn.execute(
            "SELECT COALESCE(MAX(event_id), 0) FROM realtime_events"
        ).fetchone()[0])
        global_count = int(conn.execute(
            """SELECT COUNT(*)
               FROM realtime_events WHERE event_id>? AND event_id<=?""",
            (after_event_id, current),
        ).fetchone()[0])
        if clauses:
            scoped_row = conn.execute(
                f"""SELECT COUNT(*), MIN(created_at) FROM realtime_events
                    WHERE event_id>? AND event_id<=? AND ({' OR '.join(clauses)})""",
                (after_event_id, current, *scope_params),
            ).fetchone()
            rows = conn.execute(
                f"""SELECT event_id, event_type, topic, agent, msg_id, run_seq, payload, created_at
                    FROM realtime_events WHERE event_id>? AND event_id<=?
                    AND ({' OR '.join(clauses)}) ORDER BY event_id LIMIT ?""",
                (after_event_id, current, *scope_params, limit),
            ).fetchall()
        else:
            scoped_row = (0, None)
            rows = []
    window = {
        "current": current,
        "global_event_count": global_count,
        "scoped_event_count": int(scoped_row[0]),
        "oldest_created_at": scoped_row[1],
    }
    return window, _decode_realtime_event_rows(rows)


def prune_realtime_data(event_days: int = 7, max_events: int = 100_000, request_days: int = 7) -> dict:
    with _connection() as conn:
        conn.execute(
            "DELETE FROM realtime_events WHERE datetime(created_at) < datetime('now', ?)",
            (f"-{max(1, event_days)} days",),
        )
        count = int(conn.execute("SELECT COUNT(*) FROM realtime_events").fetchone()[0])
        if count > max_events:
            conn.execute(
                """DELETE FROM realtime_events WHERE event_id <= (
                       SELECT event_id FROM realtime_events ORDER BY event_id DESC LIMIT 1 OFFSET ?
                   )""",
                (max_events,),
            )
        conn.execute(
            "DELETE FROM realtime_requests WHERE datetime(created_at) < datetime('now', ?)",
            (f"-{max(1, request_days)} days",),
        )
        conn.execute(
            "DELETE FROM composer_history_submissions WHERE created_at < datetime('now', ?)",
            (f"-{max(1, request_days)} days",),
        )
        remaining = int(conn.execute("SELECT COUNT(*) FROM realtime_events").fetchone()[0])
        requests = int(conn.execute("SELECT COUNT(*) FROM realtime_requests").fetchone()[0])
    return {"events": remaining, "requests": requests}


def get_realtime_events(after_event_id: int, scopes: list[dict], limit: int = 501) -> list[dict]:
    clauses, scope_params = _realtime_scope_sql(scopes)
    if not clauses:
        return []
    with _connection() as conn:
        rows = conn.execute(
            f"""SELECT event_id, event_type, topic, agent, msg_id, run_seq, payload, created_at
                FROM realtime_events WHERE event_id>? AND ({' OR '.join(clauses)})
                ORDER BY event_id LIMIT ?""",
            (after_event_id, *scope_params, limit),
        ).fetchall()

    return _decode_realtime_event_rows(rows)


def _decode_realtime_event_rows(rows) -> list[dict]:
    result = []
    for row in rows:
        item = dict(row)
        try:
            item["payload"] = json.loads(item["payload"])
        except (TypeError, json.JSONDecodeError):
            item["payload"] = {"text": item["payload"] or ""}
        result.append(item)
    return result


def _flow_scope_sql(filters: list[tuple[str, Optional[str]]], alias: str = "s") -> tuple[str, list]:
    clauses, params = [], []
    for topic, agent in filters:
        if agent is None:
            clauses.append(f"{alias}.topic=?")
            params.append(topic)
        else:
            clauses.append(f"({alias}.topic=? AND {alias}.agent=?)")
            params.extend((topic, agent))
    return " OR ".join(clauses), params


def _realtime_message_projection(item: dict, *, global_lifecycle: bool) -> dict:
    """Return only fields consumed by realtime discovery/recovery clients.

    Global lifecycle rows are discovery notices: clients fetch the message's
    status endpoint on demand. Scoped rows additionally carry materialized
    content and run_seq so an already-watched pending turn can recover without
    another round trip. Large history-only fields such as context/status_raw
    never belong in either snapshot shape.
    """
    projected = {
        key: item.get(key)
        for key in ("id", "topic", "agent", "role", "status")
    }
    if not global_lifecycle:
        projected["content"] = item.get("content") or ""
        if "run_seq" in item:
            projected["run_seq"] = item["run_seq"]
    return projected


def get_realtime_snapshot(scopes: list[dict], message_limit: int = 20) -> dict:
    # Pending rows should normally be few, but stale rows must not turn every
    # reconnect into an unbounded query plus two follow-up queries per row.
    pending_limit = max(1, message_limit)
    conversations = []
    flow_run_ids = set()
    flow_scope_filters = []
    global_flow_scope = False
    with _connection() as conn:
        # Keep the event watermark and every materialized message read on one
        # SQLite snapshot. Domain mutations publish their realtime row in the
        # same transaction, so anything absent here must have event_id > cursor
        # and will be delivered by the caller's post-snapshot drain.
        conn.execute("BEGIN")
        cursor = int(conn.execute("SELECT COALESCE(MAX(event_id), 0) FROM realtime_events").fetchone()[0])
        for scope in scopes:
            if scope.get("lifecycle") == "global":
                global_flow_scope = True
                recent = conn.execute(
                    "SELECT * FROM chat_messages ORDER BY id DESC LIMIT ?", (message_limit,),
                ).fetchall()
                pending = conn.execute(
                    "SELECT * FROM chat_messages WHERE status='pending' ORDER BY id DESC LIMIT ?",
                    (pending_limit,),
                ).fetchall()
                by_id = {int(row["id"]): dict(row) for row in [*recent, *pending]}
                for item in by_id.values():
                    if item["role"] == "assistant" and item["status"] == "pending":
                        snap = _run_event_snapshot(conn, item["id"])
                        item["content"] = snap.get("text") or item.get("content") or ""
                        seq_row = conn.execute(
                            "SELECT COALESCE(MAX(seq), -1) FROM run_events WHERE msg_id=?", (item["id"],),
                        ).fetchone()
                        item["run_seq"] = int(seq_row[0])
                conversations.append({
                    "scope": scope,
                    "messages": [
                        _realtime_message_projection(item, global_lifecycle=True)
                        for item in sorted(by_id.values(), key=lambda row: row["id"])
                    ],
                })
                flow_run_ids.update(item["flow_run_id"] for item in by_id.values() if item.get("flow_run_id"))
                continue
            topic, agent = scope.get("topic"), scope.get("agent")
            if not topic:
                continue
            agent_clause = "1=1" if agent is None else "agent=?"
            args = [topic] if agent is None else [topic, agent]
            flow_scope_filters.append((topic, agent))
            recent = conn.execute(
                f"""SELECT * FROM chat_messages WHERE topic=? AND {agent_clause}
                    ORDER BY id DESC LIMIT ?""", (*args, message_limit),
            ).fetchall()
            pending = conn.execute(
                f"""SELECT * FROM chat_messages WHERE topic=? AND {agent_clause}
                    AND status='pending' ORDER BY id DESC LIMIT ?""", (*args, pending_limit),
            ).fetchall()
            by_id = {int(row["id"]): dict(row) for row in [*recent, *pending]}
            for item in by_id.values():
                if item["role"] == "assistant" and item["status"] == "pending":
                    snap = _run_event_snapshot(conn, item["id"])
                    item["content"] = snap.get("text") or item.get("content") or ""
                    seq_row = conn.execute(
                        "SELECT COALESCE(MAX(seq), -1) FROM run_events WHERE msg_id=?", (item["id"],),
                    ).fetchone()
                    item["run_seq"] = int(seq_row[0])
            conversations.append({
                "scope": scope,
                "messages": [
                    _realtime_message_projection(item, global_lifecycle=False)
                    for item in sorted(by_id.values(), key=lambda row: row["id"])
                ],
            })
            flow_run_ids.update(item["flow_run_id"] for item in by_id.values() if item.get("flow_run_id"))

        if global_flow_scope:
            active = conn.execute(
                """SELECT flow_run_id FROM flow_runs
                   WHERE execution_mode='durable'
                     AND status NOT IN ('completed', 'failed', 'cancelled')"""
            ).fetchall()
            flow_run_ids.update(row["flow_run_id"] for row in active)
        elif flow_scope_filters:
            scope_sql, scope_params = _flow_scope_sql(flow_scope_filters)
            active = conn.execute(
                f"""SELECT DISTINCT r.flow_run_id FROM flow_runs r
                    JOIN flow_steps s USING(flow_run_id)
                    WHERE r.execution_mode='durable'
                      AND r.status NOT IN ('completed', 'failed', 'cancelled')
                      AND ({scope_sql})""",
                scope_params,
            ).fetchall()
            flow_run_ids.update(row["flow_run_id"] for row in active)

        flow_runs, flow_steps = [], []
        if flow_run_ids:
            run_placeholders = ",".join("?" for _ in flow_run_ids)
            run_params = sorted(flow_run_ids)
            flow_runs = [dict(row) for row in conn.execute(
                f"SELECT * FROM flow_runs WHERE flow_run_id IN ({run_placeholders}) ORDER BY flow_run_id",
                run_params,
            ).fetchall()]
            step_scope = ""
            step_params = []
            if not global_flow_scope:
                step_sql, step_params = _flow_scope_sql(flow_scope_filters)
                step_scope = f" AND ({step_sql})"
            rows = conn.execute(
                f"""SELECT s.*, r.route FROM flow_steps s JOIN flow_runs r USING(flow_run_id)
                    WHERE s.flow_run_id IN ({run_placeholders}){step_scope}
                    ORDER BY s.flow_run_id, s.branch_index, s.repeat_index, s.step_id""",
                [*run_params, *step_params],
            ).fetchall()
            flow_steps = [_flow_step_dict(row) for row in rows]
    return {
        "cursor": cursor, "conversations": conversations,
        "flow_runs": flow_runs, "flow_steps": flow_steps,
    }


def get_realtime_request(principal: str, request_id: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            "SELECT request_type, request_hash, result FROM realtime_requests WHERE principal=? AND request_id=?",
            (principal, request_id),
        ).fetchone()
    if not row:
        return None
    return {"request_type": row["request_type"], "request_hash": row["request_hash"], "result": json.loads(row["result"])}


def save_realtime_request(principal: str, request_id: str, request_type: str, request_hash: str, result: dict) -> dict:
    with _connection() as conn:
        conn.execute(
            """INSERT OR IGNORE INTO realtime_requests
               (principal, request_id, request_type, request_hash, result) VALUES (?, ?, ?, ?, ?)""",
            (principal, request_id, request_type, request_hash, json.dumps(result)),
        )
    return get_realtime_request(principal, request_id)["result"]


def insert_run_event(msg_id: int, seq: int, event_type: str, payload: Optional[str], created_at: Optional[str] = None,
                     *, remote_cursor: Optional[int] = None) -> str:
    event_created_at = created_at or _utc_now_iso()
    with _connection() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO run_events (msg_id, seq, event_type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
            (msg_id, seq, event_type, payload, event_created_at),
        )
        if cur.rowcount == 0:
            logging.getLogger("squid").warning(
                "run_event seq collision: msg_id=%s seq=%s event_type=%s — event silently dropped",
                msg_id, seq, event_type,
            )
            row = conn.execute(
                "SELECT created_at FROM run_events WHERE msg_id=? AND seq=?",
                (msg_id, seq),
            ).fetchone()
            if row and row["created_at"]:
                return row["created_at"]
        else:
            if remote_cursor is not None:
                conn.execute("INSERT INTO remote_progress(msg_id,cursor) VALUES (?,?) "
                             "ON CONFLICT(msg_id) DO UPDATE SET cursor=max(cursor,excluded.cursor)", (msg_id, remote_cursor))
            if event_type == "stats":
                # Keep the last per-turn counters even after the stream expires.
                conn.execute("INSERT INTO peer_usage SELECT ?,?,?,? "
                             "WHERE EXISTS (SELECT 1 FROM peer_conversation_turns WHERE msg_id=? UNION ALL "
                             "SELECT 1 FROM peer_requests WHERE msg_id=? UNION ALL "
                             "SELECT 1 FROM continuations c JOIN peer_sequence_grants g "
                             "ON g.msg_id=c.origin_parent_id WHERE c.child_id=?) "
                             "ON CONFLICT(msg_id) DO UPDATE SET seq=excluded.seq,payload=excluded.payload,"
                             "created_at=excluded.created_at WHERE excluded.seq>peer_usage.seq",
                             (msg_id, seq, payload, event_created_at, msg_id, msg_id, msg_id))
            message = conn.execute("SELECT topic, agent FROM chat_messages WHERE id=?", (msg_id,)).fetchone()
            if message:
                event_payload = payload
                if event_type in {"queued", "loading", "processing", "tool", "stats", "diag", "meta"} and payload:
                    try:
                        event_payload = json.loads(payload)
                    except json.JSONDecodeError:
                        pass
                elif event_type in {"text", "status", "error"}:
                    event_payload = {"text": payload or ""}
                else:
                    event_payload = {}
                _insert_realtime_event(
                    conn, f"chat.{event_type}", message["topic"], message["agent"],
                    msg_id, seq, event_payload,
                )
    return event_created_at


def _completed_run_snapshot(conn: sqlite3.Connection, msg_id: int) -> Optional[tuple[str, Optional[str]]]:
    rows = conn.execute(
        "SELECT event_type, payload FROM run_events WHERE msg_id=? ORDER BY seq",
        (msg_id,),
    ).fetchall()
    if not any(row["event_type"] == "done" for row in rows):
        return None
    text = "".join(row["payload"] or "" for row in rows if row["event_type"] == "text")
    status_raw = "".join(row["payload"] or "" for row in rows if row["event_type"] == "status")
    return text, _sanitize_status_raw(text, status_raw) or None


def _completed_run_text(conn: sqlite3.Connection, msg_id: int) -> Optional[str]:
    snapshot = _completed_run_snapshot(conn, msg_id)
    return snapshot[0] if snapshot else None


def get_completed_run_text(msg_id: int) -> Optional[str]:
    with _connection() as conn:
        return _completed_run_text(conn, msg_id)


def get_completed_run_status_raw(msg_id: int) -> Optional[str]:
    with _connection() as conn:
        snapshot = _completed_run_snapshot(conn, msg_id)
        return snapshot[1] if snapshot else None


def get_run_events(msg_id: int, after_seq: int = -1) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT seq, event_type, payload FROM run_events WHERE msg_id=? AND seq>? ORDER BY seq",
            (msg_id, after_seq),
        ).fetchall()
    return [dict(r) for r in rows]


# ── bookmarks ─────────────────────────────────────────────────────────────────

def get_bookmarks() -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            """SELECT ma.msg_id AS id, m.topic, m.agent, ma.created_at AS saved_at
               FROM message_annotations ma
               LEFT JOIN chat_messages m ON m.id = ma.msg_id
               WHERE ma.kind = 'bookmark'
               ORDER BY datetime(ma.updated_at) DESC, datetime(ma.created_at) DESC"""
        ).fetchall()
    return [dict(r) for r in rows]


def add_bookmark(msg_id: int) -> None:
    set_message_annotation(msg_id, "bookmark")


def remove_bookmark(msg_id: int) -> None:
    remove_message_annotation(msg_id, "bookmark")


# ── message annotations ────────────────────────────────────────────────────────

def get_message_annotations(kind: Optional[str] = None) -> list[dict]:
    with _connection() as conn:
        if kind:
            rows = conn.execute(
                """SELECT msg_id, kind, payload, created_at, updated_at
                   FROM message_annotations
                   WHERE kind=?
                   ORDER BY datetime(updated_at) DESC, datetime(created_at) DESC""",
                (kind,),
            ).fetchall()
        else:
            rows = conn.execute(
                """SELECT msg_id, kind, payload, created_at, updated_at
                   FROM message_annotations
                   ORDER BY datetime(updated_at) DESC, datetime(created_at) DESC"""
            ).fetchall()
    return [dict(r) for r in rows]


def get_message_annotation(msg_id: int, kind: str) -> Optional[dict]:
    with _connection() as conn:
        row = conn.execute(
            """SELECT msg_id, kind, payload, created_at, updated_at
               FROM message_annotations
               WHERE msg_id=? AND kind=?""",
            (msg_id, kind),
        ).fetchone()
    return dict(row) if row else None


def set_message_annotation(
    msg_id: int,
    kind: str,
    payload: Optional[dict] = None,
) -> None:
    payload_text = json.dumps(payload or {}, sort_keys=True)
    with _connection() as conn:
        conn.execute(
            """INSERT INTO message_annotations (msg_id, kind, payload)
               VALUES (?, ?, ?)
               ON CONFLICT(msg_id, kind) DO UPDATE SET
                   payload=excluded.payload,
                   updated_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now')""",
            (msg_id, kind, payload_text),
        )


def remove_message_annotation(msg_id: int, kind: str) -> None:
    with _connection() as conn:
        conn.execute(
            "DELETE FROM message_annotations WHERE msg_id=? AND kind=?",
            (msg_id, kind),
        )


# ---------------------------------------------------------------------------
# Worktrees
# ---------------------------------------------------------------------------

# Legacy schema note: worktrees.agent is the per-turn worktree key and current
# callers store str(msg_id) there. Python APIs retain the old parameter name to
# avoid a broad migration, but realtime publication deliberately treats it as
# a message key and resolves the actual agent from chat_messages.

def save_worktree(
    topic: str,
    agent: str,
    repo_root: str,
    wt_path: str,
    br: str,
    base_commit: Optional[str] = None,
    integration_worktree_path: Optional[str] = None,
    status: str = "pending",
) -> None:
    with _connection() as conn:
        conn.execute(
            """INSERT INTO worktrees
                 (topic, agent, repo_root, worktree_path, branch_name, base_commit, integration_worktree_path, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(topic, agent, repo_root) DO UPDATE SET
                 base_commit=COALESCE(excluded.base_commit, worktrees.base_commit),
                 integration_worktree_path=COALESCE(excluded.integration_worktree_path, worktrees.integration_worktree_path),
                 last_used_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), status=excluded.status""",
            (topic, agent, repo_root, wt_path, br, base_commit, integration_worktree_path, status),
        )


def mark_worktree_synced(topic: str, agent: str, repo_root: str) -> None:
    """Record that a turn's changes were promoted, without deleting the worktree
    yet — actual removal is a later best-effort sweep (see worktree.cleanup_worktrees),
    so a background process the turn spawned isn't left without its working directory."""
    with _connection() as conn:
        cur = conn.execute(
            """UPDATE worktrees SET status='synced',
                 last_used_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
               WHERE topic=? AND agent=? AND repo_root=? AND status<>'synced'""",
            (topic, agent, repo_root),
        )
        if cur.rowcount:
            _insert_worktree_changed_event(conn, topic, agent, repo_root, "synced")


def mark_worktree_status(topic: str, agent: str, repo_root: str, status: str) -> None:
    with _connection() as conn:
        cur = conn.execute(
            """UPDATE worktrees SET status=?,
                 last_used_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
               WHERE topic=? AND agent=? AND repo_root=? AND status<>?""",
            (status, topic, agent, repo_root, status),
        )
        if cur.rowcount:
            _insert_worktree_changed_event(conn, topic, agent, repo_root, status)


def get_worktrees(topic: str, agent: str) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT * FROM worktrees WHERE topic=? AND agent=?", (topic, agent)
        ).fetchall()
    return [dict(r) for r in rows]


def delete_worktree(topic: str, agent: str, repo_root: str) -> None:
    with _connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM worktrees WHERE topic=? AND agent=? AND repo_root=?",
            (topic, agent, repo_root),
        ).fetchone()
        conn.execute(
            "DELETE FROM worktrees WHERE topic=? AND agent=? AND repo_root=?",
            (topic, agent, repo_root),
        )
        if row:
            _insert_worktree_changed_event(conn, topic, agent, repo_root, "synced")


def _insert_worktree_changed_event(
    conn: sqlite3.Connection, topic: str, worktree_key: str, repo_root: str, status: str,
) -> None:
    """Publish worktree state in the same transaction as its registry write."""
    try:
        msg_id = int(worktree_key)
    except (TypeError, ValueError):
        logging.getLogger("squid").warning(
            "worktree realtime event skipped for non-message key topic=%s key=%r repo=%s",
            topic, worktree_key, repo_root,
        )
        return
    row = conn.execute(
        "SELECT agent FROM chat_messages WHERE id=? AND role='assistant'", (msg_id,),
    ).fetchone()
    if not row:
        return
    _insert_realtime_event(conn, "worktree.changed", topic, row["agent"], msg_id, None, {
        "repo": repo_root, "status": status,
    })


def delete_all_worktrees(topic: str, agent: str) -> None:
    # Bulk deletion accompanies removal/reset of the owning UI scope, so there
    # is no surviving transcript to converge with per-turn worktree events.
    with _connection() as conn:
        conn.execute("DELETE FROM worktrees WHERE topic=? AND agent=?", (topic, agent))


def get_all_worktrees_for_topic(topic: str) -> list[dict]:
    with _connection() as conn:
        rows = conn.execute(
            "SELECT * FROM worktrees WHERE topic=?", (topic,)
        ).fetchall()
    return [dict(r) for r in rows]


def delete_all_topic_worktrees(topic: str) -> None:
    # See delete_all_worktrees: topic deletion removes the subscribed scope.
    with _connection() as conn:
        conn.execute("DELETE FROM worktrees WHERE topic=?", (topic,))
