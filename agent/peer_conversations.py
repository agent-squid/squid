"""Execution-host identity and explicit transcript membership for shared chats."""
import hashlib
import json
import re
import secrets

from . import stats_db as db
from .topics import normalize_topic_slug


def label_suffix(label):
    return re.sub("[^a-z0-9_]+", "_", label.lower()).strip("_") or "remote"


def opaque_lane(peer, agent, topic, uid=None):
    key = [peer, agent, topic]
    if uid:
        key.append(uid)
    return "peer_" + hashlib.sha256(json.dumps(key).encode()).hexdigest()


def display_topic(conn, peer, agent, topic, uid, label):
    # Isolated requests have no origin epoch. Only reuse a reserved name
    # when the conversation is unambiguous across origin resets.
    rows = conn.execute("""SELECT topic FROM peer_conversations
        WHERE peer=? AND agent=? AND origin_topic=? AND agent_uid=? LIMIT 2""",
        (peer, agent, topic, uid)).fetchall()
    return rows[0]["topic"] if len(rows) == 1 else f"{topic}.{label_suffix(label)}"


def backfill_labels(conn):
    # Older isolated turns kept only the hash. Match known shared origins
    # using the same agent incarnation rules as admission.
    for row in conn.execute("""SELECT c.*, a.legacy_lane FROM peer_conversations c
            JOIN peer_agents a ON a.uid=c.agent_uid AND a.name=c.agent
            GROUP BY c.peer,c.agent,c.origin_topic,c.agent_uid HAVING count(*)=1"""):
        lane = opaque_lane(row["peer"], row["agent"], row["origin_topic"],
                           None if row["legacy_lane"] else row["agent_uid"])
        conn.execute("""INSERT INTO peer_lane_labels
            SELECT ?, ? WHERE EXISTS (SELECT 1 FROM chat_messages WHERE topic=?)
            ON CONFLICT(lane) DO UPDATE SET display_topic=excluded.display_topic
            WHERE display_topic<>excluded.display_topic""",
            (lane, row["topic"], lane))


def reserve(peer, origin_epoch, origin_topic, agent, agent_uid, label):
    """Allocate once per authenticated origin and agent incarnation, across restarts."""
    if not peer or not agent_uid or not isinstance(origin_epoch, str) or not re.fullmatch(
            r"[0-9a-f]{64}", origin_epoch):
        raise PermissionError
    topic = normalize_topic_slug(origin_topic)
    suffix = label_suffix(label)
    with db._connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("""SELECT * FROM peer_conversations WHERE peer=? AND origin_epoch=?
            AND origin_topic=? AND agent_uid=?""", (peer, origin_epoch, topic, agent_uid)).fetchone()
        if row:
            if row["agent"] != agent:
                raise PermissionError
            return dict(row)
        index = 0
        while True:
            lane = f"{topic}.{index}.{suffix}" if index else f"{topic}.{suffix}"
            if not any(conn.execute(f"SELECT 1 FROM {table} WHERE topic=? LIMIT 1", (lane,)).fetchone()
                       for table in ("peer_conversations", "topics", "topic_sessions", "worktrees", "chat_messages")):
                break
            index += 1
        link = dict(id=secrets.token_hex(16), peer=peer, origin_epoch=origin_epoch,
                    origin_topic=topic, agent=agent, agent_uid=agent_uid, topic=lane)
        conn.execute("""INSERT INTO peer_conversations VALUES
            (:id,:peer,:origin_epoch,:origin_topic,:agent,:agent_uid,:topic)""", link)
        return link


def record_turn(conn, conversation_id, mid):
    """Enroll an explicitly admitted assistant turn within the caller's transaction."""
    if not conn.execute("""INSERT INTO peer_conversation_turns(conversation_id,msg_id)
            SELECT c.id,m.id FROM peer_conversations c JOIN chat_messages m
            ON m.topic=c.topic AND m.agent=c.agent JOIN peer_agents a
            ON a.name=c.agent AND a.uid=c.agent_uid
            WHERE c.id=? AND m.id=? AND m.role='assistant'
            ON CONFLICT(msg_id) DO NOTHING""", (conversation_id, mid)).rowcount:
        if not conn.execute("""SELECT 1 FROM peer_conversation_turns
                WHERE conversation_id=? AND msg_id=?""", (conversation_id, mid)).fetchone():
            raise PermissionError


def epoch(conn):
    conn.execute("INSERT OR IGNORE INTO peer_identity VALUES(1,?)", (secrets.token_hex(32),))
    return conn.execute("SELECT epoch FROM peer_identity WHERE id=1").fetchone()[0]


def lookup(topic):
    if "." not in (topic or ""):
        return None
    with db._connection() as conn:
        row = conn.execute("SELECT * FROM peer_conversations WHERE topic=?", (topic,)).fetchone()
        return dict(row) if row else None


def peer_label(peer):
    from . import peer_settings
    with peer_settings.store() as keys:
        row = keys.execute("SELECT name FROM peer_keys WHERE id=?", (peer,)).fetchone()
        if not row:
            raise PermissionError
        return row[0]


def bind_client(conn, turn, payload, receipt):
    """Bind a receipt to the authenticated destination in the execution claim transaction."""
    if (not isinstance(receipt, dict) or not isinstance(receipt.get("id"), str)
            or not re.fullmatch("[a-f0-9]{32}", receipt["id"])
            or not isinstance(receipt.get("topic"), str)):
        raise PermissionError
    topic = receipt["topic"]
    if normalize_topic_slug(topic) != topic or not topic.startswith(payload["topic"] + "."):
        raise PermissionError
    values = (turn["epoch"], receipt["id"], turn["principal"], turn["endpoint"],
              payload["agent_uid"], payload["topic"], topic)
    conn.execute("INSERT OR IGNORE INTO remote_conversations VALUES (?,?,?,?,?,?,?)", values)
    row = conn.execute("SELECT * FROM remote_conversations WHERE epoch=? AND id=?", values[:2]).fetchone()
    if not row or tuple(row) != values:
        raise PermissionError


def admit_human(link, mid, profile=None):
    with db._connection() as conn:
        # A rejected first request can leave a reservation, never an active share.
        if not conn.execute("""SELECT 1 FROM peer_conversation_turns t JOIN peer_requests r USING(msg_id)
                WHERE t.conversation_id=? AND r.peer=?""", (link["id"], link["peer"])).fetchone():
            raise PermissionError
        record_turn(conn, link["id"], mid)
        if profile:
            conn.execute("INSERT INTO peer_desktop_profiles VALUES(?,?)", (mid, profile))


def remote_origin(topic, mid):
    """Only peer roots and their descendants run with restricted peer authority."""
    if not mid or "." not in (topic or ""):
        return False
    with db._connection() as conn:
        return bool(conn.execute("""SELECT 1 FROM peer_conversation_turns t
            LEFT JOIN continuations c ON c.child_id=t.msg_id
            JOIN peer_requests r ON r.msg_id=coalesce(c.origin_parent_id,t.msg_id)
            WHERE t.msg_id=?""", (mid,)).fetchone())


def execution_roots(topic, agent):
    # Match chat preparation. The test-only Echo runner has no repository access.
    from .memory import topic_memory_squid_config
    if (db.get_agent(agent) or {}).get("harness") == "echo":
        return []
    return topic_memory_squid_config(topic).get("code_roots") or []


def check_launch(topic, agent, mid, roots):
    link = lookup(topic)
    if not link:
        return
    if link["agent"] != agent or db.peer_agent(agent).get("uid") != link["agent_uid"]:
        raise ValueError("Shared agent changed before launch")
    with db._connection() as conn:
        if not conn.execute("""SELECT 1 FROM peer_conversation_turns
                WHERE conversation_id=? AND msg_id=?""", (link["id"], mid)).fetchone():
            raise ValueError("Turn is outside the shared conversation")
    if remote_origin(topic, mid):
        try:
            peer_label(link["peer"])
        except PermissionError:
            raise ValueError("Shared peer key revoked") from None
        from .memory import topic_memory_squid_config
        from .task_workspaces import for_turn
        task = for_turn(mid)
        expected = [task['worktree_path']] if task else execution_roots(topic, agent)
        if topic_memory_squid_config(topic)["code_roots_missing"] or expected != (roots or []):
            raise ValueError("Shared repository scope changed")
