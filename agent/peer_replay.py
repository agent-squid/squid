"""Read-only discovery of desktop-authored turns on explicitly linked conversations."""
import asyncio
import hashlib
import json
import logging
import re
import ssl
import time

from . import peer_settings, stats_db as db

log = logging.getLogger(__name__)
_tasks = {}
_last_poll = {}


def connected(link_id):
    return time.monotonic() - _last_poll.get(link_id, float("-inf")) < 10


def subscribed(peer, origin, cursors):
    with db._connection() as conn:
        return [r[0] for r in conn.execute("""SELECT c.id FROM peer_conversations c
            JOIN peer_agents a ON c.agent=a.name AND c.agent_uid=a.uid
            WHERE c.peer=? AND c.origin_epoch=? AND c.id IN (SELECT key FROM json_each(?))""",
            (peer, origin, json.dumps(cursors)))]



# Both the listing and individual reads/cancels use the same membership proof.
# Never export the generated continuation wrapper, pins, memory or launch arguments.
_ELIGIBLE = """
    FROM peer_conversation_turns t
    JOIN peer_conversations c ON c.id=t.conversation_id
    JOIN peer_agents a ON a.name=c.agent AND a.uid=c.agent_uid
    JOIN chat_messages m ON m.id=t.msg_id AND m.topic=c.topic AND m.agent=c.agent
    JOIN chat_messages u ON u.id=m.reply_to AND u.role='user' AND u.topic=c.topic AND u.agent=c.agent
    LEFT JOIN continuations s ON s.child_id=m.id
    LEFT JOIN peer_conversation_turns parent ON parent.msg_id=s.parent_id AND parent.conversation_id=c.id
    LEFT JOIN peer_desktop_profiles p ON p.msg_id=m.id
    WHERE c.peer=? AND c.origin_epoch=? AND m.role='assistant' AND
    ((m.source='human' AND u.source='human' AND s.id IS NULL) OR
     (m.source='continuation' AND s.mode='isolated' AND parent.msg_id IS NOT NULL
      AND json_extract(s.owner_json,'$.kind')='human'))
"""


def page(peer, origin, cursors):
    if (not isinstance(origin, str) or not isinstance(cursors, dict) or len(cursors) > 256 or any(
            type(v) is not int or not 0 <= v < 2**63 for v in cursors.values())):
        raise PermissionError
    with db._connection() as conn:
        rows = conn.execute("""SELECT c.id AS conversation,c.agent_uid,t.position,t.msg_id AS remote_id,
            u.created_at, m.adhoc, coalesce(s.prompt,u.content) AS prompt,s.parent_id AS parent,
            p.profile""" + _ELIGIBLE + """
            AND t.position>(SELECT value FROM json_each(?) WHERE key=c.id)
            ORDER BY t.position LIMIT 16""", (peer, origin, json.dumps(cursors))).fetchall()
    return [dict(row, profile=json.loads(row["profile"] or "{}")) for row in rows]


def authorize(peer, request):
    if (not isinstance(request["conversation"], str) or type(request["remote_id"]) is not int
            or not 0 < request["remote_id"] < 2**63):
        raise PermissionError
    with db._connection() as conn:
        row = conn.execute("SELECT m.id,s.state " + _ELIGIBLE +
                           " AND c.id=? AND m.id=?", (peer, request["origin"], request["conversation"],
                                                       request["remote_id"])).fetchone()
        if not row:
            raise PermissionError
        return row


async def serve_feed(ws, peer, request, recheck):
    while True:
        recheck()
        turns = await asyncio.to_thread(page, peer, request["origin"], request["feed"])
        recheck()
        active = subscribed(peer, request["origin"], request["feed"])
        await ws.send_json({"turns": turns, "active": active})
        _last_poll.update(dict.fromkeys(active, time.monotonic()))
        request = await asyncio.wait_for(ws.receive_json(), 30)


def capture_profile(link, provider):
    # The issuing host retains only the digest. Domain-separate this comparison
    # from the normal token-keyed fingerprint used by direct requests.
    with peer_settings.store() as keys:
        key = keys.execute("SELECT digest FROM peer_keys WHERE id=?", (link["peer"],)).fetchone()
    account = peer_settings.fingerprint(provider, "shared/" + key[0].hex()) if key else None
    return json.dumps(dict(provider=provider.id, gauge=provider.gauge.type,
                           subscription_harness=provider.subscription_harness, account=account))


def links(principal):
    with db._connection() as conn:
        origin = conn.execute("SELECT epoch FROM peer_identity WHERE id=1").fetchone()
        rows = conn.execute("""SELECT c.*,coalesce(r.position,0) AS position FROM remote_conversations c
            LEFT JOIN remote_replay r USING(epoch,id) WHERE c.principal=? ORDER BY c.id""", (principal,))
        return origin[0], {r["id"]: dict(r) for r in rows}


def import_turn(link, item, alias, record, mapped):
    from .remote_squid import _check_time
    rid, pos, parent = item["remote_id"], item["position"], item["parent"]
    if (item["conversation"] != link["id"] or item["agent_uid"] != link["agent_uid"]
            or any(type(n) is not int or not 0 < n < 2**63 for n in (rid, pos))
            or (parent is not None and (type(parent) is not int or not 0 < parent < rid))
            or not isinstance(item["prompt"], str) or not isinstance(item["created_at"], str)):
        raise PermissionError
    _check_time(item["created_at"])
    profile = item["profile"]
    payload = dict(reverse=link["id"], provider=profile.get("provider"), agent_uid=link["agent_uid"])
    key = (link["epoch"], link["id"])
    lane = (link["topic"], alias)
    with db._connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        old = conn.execute("SELECT position FROM remote_replay WHERE epoch=? AND id=?", key).fetchone()
        if old and old[0] >= pos:
            return
        if conn.execute("SELECT 1 FROM remote_turns WHERE epoch=? AND remote_id=?", (key[0], rid)).fetchone():
            raise PermissionError
        prior = None
        if parent is not None:
            prior = conn.execute("""SELECT msg_id FROM remote_turns WHERE epoch=? AND remote_id=?
                AND principal=? AND json_extract(payload,'$.reverse')=?""",
                (key[0], parent, link["principal"], key[1])).fetchone()
            if not prior:
                raise PermissionError
            prior = prior[0]
        source = "continuation" if parent else "peer"
        prompt = conn.execute("""INSERT INTO chat_messages(topic,agent,role,source,content,status,reply_to,created_at)
            VALUES(?,?,'user',?,?,'done',?,?)""", (*lane, source, item["prompt"], prior, item["created_at"])).lastrowid
        mid = conn.execute("""INSERT INTO chat_messages(topic,agent,role,source,status,reply_to,adhoc,created_at)
            VALUES(?,?,'assistant',?,'pending',?,?,?)""",
            (*lane, source, prompt, int(bool(item["adhoc"])), item["created_at"])).lastrowid
        conn.execute("""INSERT INTO remote_turns(msg_id,endpoint,principal,payload,remote_id,epoch,
            reporting_prefix,agent_uid,parent_id) VALUES(?,?,?,?,?,?,?,?,?)""",
            (mid, link["endpoint"], link["principal"], json.dumps(payload), rid, key[0],
             record["prefix"], link["agent_uid"], prior))
        conn.execute("INSERT INTO remote_progress(msg_id,cursor,account,local_provider) VALUES(?,0,?,?)",
                     (mid, profile.get("account"), mapped))
        conn.execute("INSERT OR REPLACE INTO remote_replay(epoch,id,position) VALUES(?,?,?)", (*key, pos))
        for msg, role, status, reply, content in ((prompt,'user','done',prior,item["prompt"]),
                                                  (mid,'assistant','pending',prompt,'')):
            event = db._insert_realtime_event_row(conn, "message.changed", *lane, msg, None,
                dict(id=msg, role=role, status=status, reply_to=reply, content=content, source=source))
    db._notify_realtime_commit(event)
    return mid


def pairing(host, principal):
    from .remote_squid import identity
    record = peer_settings.outgoing(host)
    if not record or identity(record) != principal:
        raise PermissionError
    return record


async def follow(principal):
    from .remote_squid import DirectConnection, launch
    delay = 1
    while True:
        try:
            origin, pending = links(principal)
            if not pending:
                return
            host = next(iter(pending.values()))["endpoint"].split("/")[0]
            record = pairing(host, principal)
            async with DirectConnection(f"wss://{host}/ws/peer/v1", max_size=16 << 20,
                                        ssl=ssl.create_default_context()) as ws:
                await ws.send(json.dumps({"token": pairing(host, principal)["token"]}))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 15))
                if hello.get("replay") is not True or hello["epoch"] != record["epoch"]:
                    raise PermissionError
                while True:
                    record = pairing(host, principal)
                    origin, pending = links(principal)
                    if not pending:
                        return
                    # Do not let a disabled alias consume a whole page and starve other links.
                    aliases = {endpoint: name for name, endpoint in peer_settings.destinations().items()}
                    ids = [key for key, link in pending.items() if link["endpoint"] in aliases
                           and record["profiles"].get(link["endpoint"].split("/")[1], {}).get("agent_uid")
                           == link["agent_uid"]]
                    for start in range(0, len(ids), 256):
                        cursors = {k: pending[k]["position"] for k in ids[start:start+256]}
                        await ws.send(json.dumps(dict(origin=origin, feed=cursors)))
                        response = json.loads(await asyncio.wait_for(ws.recv(), 15))
                        batch = response["turns"]
                        if not isinstance(batch, list) or len(batch) > 16:
                            raise ValueError
                        _last_poll.update(dict.fromkeys(cursors.keys() & set(response.get("active", cursors)), time.monotonic()))
                        for item in batch:
                            if item["conversation"] not in cursors or item["position"] <= cursors[item["conversation"]]:
                                raise PermissionError
                            cursors[item["conversation"]] = item["position"]
                            link = pending[item["conversation"]]
                            agent = link["endpoint"].split("/")[1]
                            profile = item["profile"]
                            if profile.get("account"):
                                if not re.fullmatch("[0-9a-f]{64}", profile["account"]):
                                    raise PermissionError
                                salt = "shared/" + hashlib.sha256(record["token"].encode()).hexdigest()
                                mapped = await asyncio.to_thread(peer_settings.match_profile, profile, salt)
                            else:
                                mapped = peer_settings.manual_target(record, agent, profile.get("provider"), profile)
                            record = pairing(host, principal)
                            name = aliases[link["endpoint"]]
                            if (peer_settings.destinations().get(name) != link["endpoint"]
                                    or record["profiles"].get(agent, {}).get("agent_uid") != link["agent_uid"]):
                                continue
                            mid = import_turn(link, item, name, record, mapped)
                            if mid:
                                launch(mid)
                    delay = 1
                    await asyncio.sleep(1)
        except (OSError, TimeoutError, PermissionError, ValueError, KeyError, TypeError) as exc:
            log.debug("Shared transcript unavailable: %s", type(exc).__name__)
        except Exception as exc:
            from websockets.exceptions import WebSocketException
            if not isinstance(exc, WebSocketException):
                log.exception("Shared transcript storage or protocol error")
        await asyncio.sleep(delay)
        delay = min(30, delay * 2)


def start(principal):
    if principal not in _tasks:
        task = asyncio.create_task(follow(principal))
        _tasks[principal] = task
        task.add_done_callback(lambda _: _tasks.pop(principal, None))
