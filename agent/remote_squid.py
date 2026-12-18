"""Direct Squid peers. Only the owner of a request can observe or cancel it."""
import asyncio
import hashlib
import hmac
import json
import logging
import math
from pathlib import Path
import re
import secrets
import ssl
import sqlite3
from datetime import datetime

from starlette.websockets import WebSocketDisconnect
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from . import peer_settings, stats_db as db
from .config import _cfg
from .topics import normalize_topic_slug

PAIRINGS = Path.home() / ".squid" / "peers.json"
ENDPOINT = re.compile(r"([A-Za-z0-9.-]+:[0-9]{1,5})/([A-Za-z0-9_.-]+)")
_tasks = {}
_admissions = {}
log = logging.getLogger("squid")


class StartRefused(PermissionError):
    """The remote definitely did not start the turn; the message is the reason."""


def aliases():
    configured = _cfg.get("remote_agents") or {}
    if not isinstance(configured, dict):
        configured = {}
    configured = {**configured, **peer_settings.destinations()}
    return {name: dict(name=name, harness="squid", backend="squid", destination=endpoint)
            for name, endpoint in configured.items()
            if isinstance(name, str) and isinstance(endpoint, str) and ENDPOINT.fullmatch(endpoint)}


def peer_lane(topic):
    return bool(re.fullmatch(r"peer_[0-9a-f]{64}", topic or ""))


def pairing(direction, name):
    if direction == "outgoing":
        saved = peer_settings.outgoing(name)
        if saved:
            return saved
    try:
        if PAIRINGS.stat().st_mode & 0o077:
            raise PermissionError
        record = json.loads(PAIRINGS.read_text())[direction][name]
        if not re.fullmatch("[0-9a-f]{64}", record["token"]):
            raise PermissionError
        providers = record.get("providers", {})
        if not isinstance(providers, dict) or not all(isinstance(v, str) for v in providers.values()):
            raise PermissionError
        if direction == "outgoing" and (not re.fullmatch("[0-9a-f]{64}", record["sha256"])
                                        or not isinstance(record["peer"], str)):
            raise PermissionError
        return record
    except (OSError, KeyError, ValueError, TypeError):
        raise PermissionError("Missing or invalid Squid pairing") from None


def identity(record):
    if "epoch" in record:
        return hashlib.sha256((record["token"] + record["epoch"]).encode()).hexdigest()
    return hashlib.sha256(json.dumps([record["token"], record.get("peer"), record.get("sha256")]).encode()).hexdigest()


def _tool(tool):
    # Keep remote paths and diffs display-only. Native tools can offer local
    # file operations and worktree actions, which must never target this host.
    def scrub(value):
        if isinstance(value, list):
            return [scrub(v) for v in value]
        if isinstance(value, dict):
            return {k: scrub(v) for k, v in value.items()
                    if k.lower() not in {"session_id", "cwd", "env", "environment", "token", "authorization"}}
        return value

    return {"name": "Remote " + str(tool.get("name", "tool")),
            "input": scrub(tool)}


def snapshot(mid, cursor):
    row = db.get_message(mid)
    if not row:
        raise PermissionError
    events = []
    times = {}
    with db._connection() as conn:
        rows = conn.execute("""
            SELECT seq,event_type,payload,created_at FROM run_events WHERE msg_id=? AND seq>?
            UNION ALL
            SELECT seq,'stats',payload,created_at FROM peer_usage u WHERE msg_id=? AND seq>?
              AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.msg_id=u.msg_id AND e.seq=u.seq)
            ORDER BY seq""", (mid, cursor, mid, cursor)).fetchall()
    for event in rows:
        kind, payload = event["event_type"], event["payload"]
        if kind == "stats":
            data = json.loads(payload)
            payload = json.dumps({k: v for k, v in data.items()
                                  if isinstance(v, (int, float)) or k in {"model", "provider", "harness"}})
        elif kind == "tool":
            payload = json.dumps(_tool(json.loads(payload)))
        elif kind in {"queued", "processing", "loading"}:
            info = json.loads(payload or "{}")
            payload = json.dumps({"position": info["position"]} if "position" in info else {})
        elif kind not in {"text", "status"}:
            continue
        times[str(event["seq"])] = event["created_at"]
        events.append([event["seq"], kind, payload])
    result = dict(remote_id=mid, events=events, times=times)
    if row["status"] != "pending":
        result["final"] = dict(status=row["status"], completed_at=row["completed_at"], content=row["content"] or "",
                               context=[_tool(t) for t in json.loads(row.get("context") or "[]")],
                               status_raw=row.get("status_raw"))
    return result


async def _profile(provider, token, *, meter=False):
    from . import server
    profile = {"provider": provider.id, "gauge": provider.gauge.type,
               "account": await asyncio.to_thread(peer_settings.fingerprint, provider, token)}
    if meter and provider.gauge.type in {"codex", "claude"}:
        try:
            response = await asyncio.wait_for(server.quota_provider(provider.id), 3)
            data = json.loads(response.body)
            used = data.get("used_percent")
            if not data.get("stale") and isinstance(used, (int, float)) and 0 <= used <= 100:
                profile["used"] = used
        except (TimeoutError, asyncio.TimeoutError, OSError, ValueError):
            pass
    return profile


async def _start(peer, payload, grant, *, observe_only=False, token=None, recheck=None):
    from . import server
    if set(payload) != {"agent", "topic", "message", "adhoc", "request_id", "provider"}:
        raise PermissionError
    agent, message, rid = payload["agent"], payload["message"], payload["request_id"]
    if not isinstance(rid, str) or not re.fullmatch("[0-9a-f]{32}", rid):
        raise PermissionError
    if grant is not None and (not isinstance(grant["agents"], list) or agent not in grant["agents"]):
        raise PermissionError
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    # Join the original admission even if the first socket timed out during
    # login checks. Never take over a reservation left by a crashed process.
    key = (peer, rid)
    if key in _admissions:
        original, task = _admissions[key]
        if original != digest:
            raise PermissionError
        return await asyncio.shield(task)
    with db._connection() as conn:
        existing = conn.execute("SELECT * FROM peer_requests WHERE peer=? AND request_id=?",
                                (peer, rid)).fetchone()
        if existing:
            if existing["digest"] != digest or not existing["msg_id"]:
                raise PermissionError
            return existing["msg_id"]
        if observe_only:
            raise PermissionError
    if (not isinstance(agent, str) or not isinstance(payload["topic"], str)
            or type(payload["adhoc"]) is not bool or not isinstance(message, str) or not message.strip()
            or message.lstrip().startswith("!") or server._is_backend_native_chat_command(message)
            or not db.get_agent(agent) or agent in aliases()):
        raise PermissionError
    task = asyncio.create_task(_admit(peer, payload, grant, token, recheck, digest))
    _admissions[key] = (digest, task)

    def finished(done):
        _admissions.pop(key, None)
        if not done.cancelled():
            done.exception()  # The original socket may already be gone.

    task.add_done_callback(finished)
    return await asyncio.shield(task)


async def _admit(peer, payload, grant, token, recheck, digest):
    from . import server
    agent, message, rid = payload["agent"], payload["message"], payload["request_id"]
    topic = normalize_topic_slug(payload["topic"])
    profile = {}
    if token or payload["provider"]:
        provider = server._resolve_agent_runtime(db.get_agent(agent))[3].provider
        if payload["provider"] and provider.id != payload["provider"]:
            raise StartRefused("Provider changed. Refresh the host in Settings.")
        if token:
            profile = await _profile(provider, token)
            if recheck:
                recheck()
    with db._connection() as conn:
        if not conn.execute("INSERT OR IGNORE INTO peer_requests VALUES (?,?,?,NULL)",
                            (peer, rid, digest)).rowcount:
            raise PermissionError
    # Reserve before admission. Ambiguous starts require reconciliation.
    lane = "peer_" + hashlib.sha256(json.dumps([peer, agent, topic]).encode()).hexdigest()
    prepared = await server._prepare_chat_turn(message=message, topic=lane, agent=agent,
                                               adhoc=payload["adhoc"], source="peer", peer_provider=payload["provider"],
                                               peer_roots=(grant or {}).get("roots", {}).get(agent, []))
    if not isinstance(prepared, dict):
        try:
            reason = json.loads(prepared.body)["error"]
        except Exception:
            reason = "start_refused"
        raise StartRefused(str(reason))
    mid = prepared["asst_msg_id"]
    with db._connection() as conn:
        conn.execute("INSERT INTO peer_execution VALUES (?,?)", (mid, json.dumps(profile)))
        conn.execute("UPDATE peer_requests SET msg_id=? WHERE peer=? AND request_id=?", (mid, peer, rid))
    # Subscription binding can suspend preparation after the first grant check.
    # Preserve the request mapping so a retry can only observe this cancellation.
    if recheck:
        try:
            recheck()
        except Exception:
            db.mark_assistant_cancelled(mid, "Peer authorization unavailable before launch")
            raise
    task = asyncio.create_task(server._run_realtime_chat(prepared))
    server._realtime_chat_tasks.add(task)
    task.add_done_callback(server._realtime_chat_tasks.discard)
    return mid


async def serve(ws):
    from . import server
    if "origin" in ws.headers or ws.url.scheme != "wss":
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        auth = await asyncio.wait_for(ws.receive_json(), 10)
        token = auth["token"]
        if "peer" in auth:
            peer = auth["peer"]
            grant = pairing("incoming", peer)
            if not hmac.compare_digest(grant["token"], token):
                raise PermissionError
            principal = identity(dict(grant, peer=peer))
        else:
            grant = None
            principal = peer_settings.authenticate(token)

        def recheck():
            if grant is None:
                peer_settings.authenticate(token)
            elif pairing("incoming", peer) != grant:
                raise PermissionError

        # A restored or re-created database must never silently repeat a start.
        with db._connection() as conn:
            conn.execute("INSERT OR IGNORE INTO peer_identity VALUES(1,?)", (secrets.token_hex(32),))
            epoch = conn.execute("SELECT epoch FROM peer_identity WHERE id=1").fetchone()[0]
        if grant is None and auth.get("discover") is True:
            agents = {}
            providers = {}
            excluded = aliases()
            for item in db.list_agents():
                if (item["name"] in excluded or item["harness"] == "squid"
                        or not re.fullmatch("[A-Za-z0-9_.-]+", item["name"])):
                    continue
                try:
                    provider = server._resolve_agent_runtime(item)[3].provider
                    providers[provider.id] = provider
                    agents[item["name"]] = provider.id
                except ValueError:
                    agents[item["name"]] = None
            profiles = await asyncio.gather(*(_profile(p, token, meter=auth.get("meters") is True)
                                               for p in providers.values()))
            by_id = dict(zip(providers, profiles))
            recheck()
            await ws.send_json({"v": 1, "epoch": epoch, "agents": agents,
                                "profiles": {k: by_id[v] for k, v in agents.items() if v in by_id}})
            await ws.close()
            return
        await ws.send_json({"v": 1, "epoch": epoch})
        request = await asyncio.wait_for(ws.receive_json(), 15)
        recheck()
        mid = await _start(principal, request["payload"], grant,
                           observe_only=request["observe_only"], token=token, recheck=recheck)
        with db._connection() as conn:
            execution = conn.execute("SELECT profile FROM peer_execution WHERE msg_id=?", (mid,)).fetchone()
        while True:
            frame = await asyncio.wait_for(ws.receive_json(), 30)
            recheck()
            if frame["cancel"] is True:
                if db.mark_assistant_cancelled(mid, "Cancelled"):
                    server.dispatcher.drain_topic(db.get_message(mid)["topic"], msg_id=mid)
                    await asyncio.to_thread(server.kill_proc_by_msg_id, mid)
            result = await asyncio.to_thread(snapshot, mid, int(frame["after"]))
            recheck()
            if execution:
                result["profile"] = json.loads(execution[0])
            await ws.send_json(result)
            if "final" in result:
                await ws.close()
                return
    except WebSocketDisconnect:
        return
    except StartRefused as exc:
        await ws.close(code=1008, reason=str(exc).encode()[:120].decode(errors="ignore"))
    except (PermissionError, KeyError, ValueError, TypeError, AttributeError, TimeoutError, asyncio.TimeoutError):
        await ws.close(code=1008)


def register(mid, alias, endpoint, topic, message, adhoc, history, record):
    _, agent = ENDPOINT.fullmatch(endpoint).groups()
    if history:
        message = "\n\n".join([f"{m['role']}: {m['content']}" for m in history] + [message])
    payload = dict(provider=record.get("providers", {}).get(agent), request_id=secrets.token_hex(16),
                   agent=agent, topic=topic, message=message, adhoc=adhoc)
    with db._connection() as conn:
        conn.execute("INSERT INTO remote_turns(msg_id,endpoint,principal,payload) VALUES(?,?,?,?)",
                     (mid, endpoint, identity(record), json.dumps(payload)))
    db.insert_run_event(mid, 0, "meta", json.dumps(dict(msg_id=mid, harness="squid", agent=alias,
                                                       destination=endpoint, adhoc=adhoc)))
    launch(mid)


def cancel(mid):
    with db._connection() as conn:
        return bool(conn.execute("UPDATE remote_turns SET cancel=1 WHERE msg_id=? AND EXISTS "
                                 "(SELECT 1 FROM chat_messages WHERE id=? AND status='pending')",
                                 (mid, mid)).rowcount)


def cancel_topic(topic, agent=None, adhoc=None, lifo=False):
    # Mirrors the topic stop filters; LIFO cancels only the newest match.
    with db._connection() as conn:
        return conn.execute(
            "UPDATE remote_turns SET cancel=1 WHERE msg_id IN (SELECT m.id FROM chat_messages m "
            "JOIN remote_turns r ON r.msg_id=m.id WHERE m.topic=? AND m.status='pending' AND r.cancel=0 "
            "AND (? IS NULL OR m.agent=?) AND (? IS NULL OR COALESCE(m.adhoc,0)=?) "
            "ORDER BY m.id DESC LIMIT ?)",
            (topic, agent, agent, adhoc, adhoc, 1 if lifo else -1)).rowcount


def _finish_error(mid, message):
    db.update_assistant_message(mid, message, None, "error", only_if_pending=True)
    # The terminal message is durable. A failed stream write must not
    # prevent abandon() from cancelling the live observer.
    try:
        with db._connection() as conn:
            seq = conn.execute("SELECT COALESCE(MAX(seq),0)+1 FROM run_events WHERE msg_id=?", (mid,)).fetchone()[0]
        db.insert_run_event(mid, seq, "error", message)
    except sqlite3.Error:
        log.exception("Could not append terminal event for remote turn %s", mid)


async def _supervise(mid):
    # Each retry reloads the durable request ID and cursor. Never retry a
    # terminal message, including a completion whose last event write failed.
    delay = 1
    failure = None
    while True:
        try:
            row = db.get_message(mid)
            if not row or row["status"] != "pending":
                return
            if failure:
                _finish_error(mid, failure)
            else:
                await observe(mid)
            return
        except sqlite3.OperationalError as exc:
            if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                log.exception("Remote Squid storage failure for %s", mid)
                failure = "Remote tracking failed. Check the remote host before retrying."
            else:
                log.warning("Remote Squid storage busy for %s. Retrying in %ss", mid, delay)
        except Exception:
            log.exception("Remote Squid observer failed for %s", mid)
            failure = "Remote tracking failed. Check the remote host before retrying."
        await asyncio.sleep(delay)
        delay = min(30, delay * 2)


async def abandon(mid):
    # Stop only the local observer. The remote may still complete or incur charges.
    with db._connection() as conn:
        if not conn.execute("SELECT 1 FROM remote_turns WHERE msg_id=? AND cancel=1", (mid,)).fetchone():
            return False
    row = db.get_message(mid)
    if not row or row["status"] != "pending":
        return False
    _finish_error(mid, "Tracking abandoned locally. Remote cancellation was not confirmed. Work may still be running.")
    task = _tasks.get(mid)
    if task:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    return True


def launch(mid):
    if mid not in _tasks:
        task = asyncio.create_task(_supervise(mid), name=f"squid-peer-{mid}")
        _tasks[mid] = task
        task.add_done_callback(lambda _: _tasks.pop(mid, None))


def recover():
    with db._connection() as conn:
        for row in conn.execute("SELECT msg_id FROM remote_turns JOIN chat_messages ON id=msg_id "
                                "WHERE status='pending'"):
            launch(row[0])


async def shutdown():
    tasks = list(_tasks.values()) + [task for _, task in _admissions.values()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


class DirectConnection(connect):
    def process_redirect(self, exc):
        return exc


def _check_time(value):
    if value is not None:
        if not isinstance(value, str):
            raise ValueError
        datetime.fromisoformat(value.removesuffix("Z"))


def _check_tool(tool):
    if (not isinstance(tool, dict) or not isinstance(tool.get("name"), str)
            or not tool["name"].startswith("Remote ") or not isinstance(tool.get("input"), dict)):
        raise ValueError


def _validate_snapshot(result, cursor):
    """Validate a complete poll before advancing any local state."""
    if (not isinstance(result, dict) or type(result.get("remote_id")) is not int
            or not 0 < result["remote_id"] < 2**63 or not isinstance(result.get("events"), list)
            or not isinstance(result.get("times", {}), dict)):
        raise ValueError
    for event in result["events"]:
        if not isinstance(event, list) or len(event) != 3:
            raise ValueError
        seq, kind, data = event
        if (type(seq) is not int or not cursor < seq < 2**63 or not isinstance(data, str)
                or kind not in {"text", "status", "queued", "processing", "loading", "tool", "stats"}):
            raise ValueError
        cursor = seq
        _check_time(result.get("times", {}).get(str(seq)))
        if kind not in {"text", "status"}:
            obj = json.loads(data)
            if not isinstance(obj, dict):
                raise ValueError
            if kind == "tool":
                _check_tool(obj)
            elif kind == "stats":
                for key, value in obj.items():
                    if key in {"model", "provider", "harness"}:
                        if value is not None and not isinstance(value, str):
                            raise ValueError
                    elif not isinstance(value, (int, float)) or not math.isfinite(value):
                        raise ValueError
            elif "position" in obj and type(obj["position"]) is not int:
                raise ValueError
    if "final" in result:
        final = result["final"]
        if (not isinstance(final, dict) or final.get("status") not in {"done", "error", "cancelled"}
                or not isinstance(final.get("content"), str) or not isinstance(final.get("context"), list)
                or not isinstance(final.get("status_raw"), (str, type(None)))):
            raise ValueError
        for tool in final["context"]:
            _check_tool(tool)
        _check_time(final.get("completed_at"))


async def observe(mid):
    with db._connection() as conn:
        turn = dict(conn.execute("SELECT * FROM remote_turns WHERE msg_id=?", (mid,)).fetchone())
        local_seq = conn.execute("SELECT COALESCE(MAX(seq),0) FROM run_events WHERE msg_id=?", (mid,)).fetchone()[0]
        progress = conn.execute("SELECT cursor,local_provider FROM remote_progress WHERE msg_id=?", (mid,)).fetchone()
        # Older mirrors interleaved connection notices at four times the peer sequence.
        cursor = progress[0] if progress else local_seq // 4
        local_provider = progress["local_provider"] if progress else None
    host, agent = ENDPOINT.fullmatch(turn["endpoint"]).groups()
    delay = 1

    def current_pairing():
        record = pairing("outgoing", host)
        if identity(record) != turn["principal"]:
            raise PermissionError
        return record

    def append(kind, data, created_at=None):
        nonlocal local_seq
        local_seq += 1
        db.insert_run_event(mid, local_seq, kind, data, created_at, remote_cursor=cursor)

    def still_pending():
        # Socket teardown can raise after a terminal result was committed.
        row = db.get_message(mid)
        return row and row["status"] == "pending"

    offline = False
    refused = ""
    while True:
        try:
            with db._connection() as conn:
                state = conn.execute("SELECT cancel FROM remote_turns WHERE msg_id=?", (mid,)).fetchone()
            if not state:
                return
            if state[0] and turn["epoch"] is None:
                db.mark_assistant_cancelled(mid)
                append("error", "Cancelled")
                return
            record = current_pairing()
            async with DirectConnection(f"wss://{host}/ws/peer/v1", max_size=16 << 20,
                                        ssl=ssl.create_default_context(cafile=record.get("ca"))) as ws:
                # Connecting and waiting for the greeting both yield to Settings.
                # A disconnect during either wait must stop the next disclosure.
                record = current_pairing()
                auth = {"token": record["token"]}
                if "sha256" in record:
                    cert = ws.transport.get_extra_info("ssl_object").getpeercert(binary_form=True)
                    if hashlib.sha256(cert).hexdigest() != record["sha256"]:
                        raise PermissionError
                    auth["peer"] = record["peer"]
                await ws.send(json.dumps(auth))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 15))
                if hello["v"] != 1 or not hello["epoch"] or record.get("epoch", hello["epoch"]) != hello["epoch"]:
                    raise PermissionError
                if turn["epoch"] is None:
                    with db._connection() as conn:
                        state = conn.execute("SELECT cancel FROM remote_turns WHERE msg_id=?", (mid,)).fetchone()
                    if not state:
                        return
                    if state[0]:
                        db.mark_assistant_cancelled(mid)
                        append("error", "Cancelled")
                        return
                    turn["epoch"] = hello["epoch"]
                    with db._connection() as conn:
                        if not conn.execute("UPDATE remote_turns SET epoch=? WHERE msg_id=?",
                                            (turn["epoch"], mid)).rowcount:
                            return
                if turn["epoch"] != hello["epoch"]:
                    raise PermissionError
                with db._connection() as conn:
                    state = conn.execute("SELECT cancel FROM remote_turns WHERE msg_id=?", (mid,)).fetchone()
                if not state:
                    return
                record = current_pairing()
                await ws.send(json.dumps(dict(payload=json.loads(turn["payload"]),
                                              observe_only=bool(state[0] or turn["remote_id"]))))
                while True:
                    record = current_pairing()
                    with db._connection() as conn:
                        state = conn.execute("SELECT cancel FROM remote_turns WHERE msg_id=?", (mid,)).fetchone()
                    if not state:
                        return
                    cancel_requested = state[0]
                    await ws.send(json.dumps(dict(after=cursor, cancel=bool(cancel_requested))))
                    result = json.loads(await asyncio.wait_for(ws.recv(), 20))
                    _validate_snapshot(result, cursor)
                    if turn["remote_id"] is None:
                        profile = result.get("profile") or {}
                        if not isinstance(profile, dict):
                            raise ValueError
                        account = profile.get("account")
                        if account is not None and not re.fullmatch("[0-9a-f]{64}", account):
                            raise ValueError
                        expected = json.loads(turn["payload"]).get("provider")
                        if expected and expected == profile.get("provider"):
                            record = current_pairing()
                            if account:
                                local_provider = await asyncio.to_thread(
                                    peer_settings.match_profile, profile, record["token"])
                            else:
                                local_provider = peer_settings.manual_target(
                                    record, agent, expected, profile.get("gauge"))
                        turn["remote_id"] = result["remote_id"]
                        with db._connection() as conn:
                            conn.execute("INSERT OR REPLACE INTO remote_progress VALUES(?,?,?,?)",
                                         (mid, cursor, account, local_provider))
                            conn.execute("UPDATE remote_turns SET remote_id=? WHERE msg_id=?", (turn["remote_id"], mid))
                    if result["remote_id"] != turn["remote_id"]:
                        raise PermissionError
                    delay = 1
                    if offline:
                        append("status", "Remote Squid reconnected.\n")
                    offline = False
                    for seq, kind, data in result["events"]:
                        if seq > cursor:
                            cursor = seq
                            if kind == "stats":
                                stats = json.loads(data)
                                if not isinstance(stats, dict):
                                    raise ValueError
                                for key in ("quota_before", "quota_after", "quota_delta"):
                                    stats.pop(key, None)
                                original = json.loads(turn["payload"]).get("provider") or stats.get("provider")
                                if original:
                                    stats["remote_provider"] = original
                                    stats["provider"] = local_provider or f"{record.get('prefix', host)}/{original}"
                                data = json.dumps(stats)
                            append(kind, data, result.get("times", {}).get(str(seq)))
                    if final := result.get("final"):
                        # An expired event log can still have a durable final answer.
                        text = db.get_run_event_snapshot(mid)["text"] or ""
                        if final["content"].startswith(text) and len(final["content"]) > len(text):
                            append("text", final["content"][len(text):], final.get("completed_at"))
                        db.update_assistant_message(mid, final["content"], None, final["status"],
                                                    context=json.dumps(final["context"]), status_raw=final.get("status_raw"),
                                                    completed_at=final.get("completed_at"))
                        ok = final["status"] == "done"
                        append("done" if ok else "error", None if ok else final["content"], final.get("completed_at"))
                        return
                    await asyncio.sleep(.5)
        except (ssl.SSLCertVerificationError, PermissionError, KeyError, ValueError, TypeError):
            break
        except (OSError, WebSocketException, asyncio.TimeoutError) as exc:
            if not still_pending():
                return
            if getattr(getattr(exc, "rcvd", None), "code", None) in (1008, 1009):
                refused = exc.rcvd.reason
                break
            if not offline:
                append("status", "Remote status unknown. Reconnecting…\n")
                offline = True
            log.info("Remote Squid turn %s disconnected, retrying in %ss", mid, delay)
            await asyncio.sleep(delay)
            delay = min(30, delay * 2)
    if not still_pending():
        return
    if refused:
        error = f"Remote Squid at {turn['endpoint']} refused the turn: {refused}"
    else:
        error = f"Remote status unknown at {turn['endpoint']}. Check pairing and reconcile before retrying."
    db.update_assistant_message(mid, error, None, "error")
    append("error", error)
