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

from . import peer_conversations as shared, peer_replay, peer_sequences, peer_settings, peer_tasks, stats_db as db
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
                    if k.lower().replace("-", "_") not in {
                        "session_id", "sessionid", "cwd", "env", "environment", "token", "authorization",
                        "password", "secret", "api_key", "apikey", "access_token", "refresh_token", "cookie",
                        "credentials", "private_key", "id_token", "system_prompt", "system_instructions"}}
        return value

    return {"name": "Remote " + str(tool.get("name", "tool")),
            "input": scrub(tool)}


def mirrored_session(topic, endpoint):
    """Read display state without registering a resumable local harness session."""
    host, agent = endpoint.split("/")
    try:
        record = pairing("outgoing", host)
    except PermissionError:
        return None
    uid = record.get("profiles", {}).get(agent, {}).get("agent_uid")
    provider = record.get("providers", {}).get(agent)
    with db._connection() as conn:
        # Match the lane register() will use. Replay can insert older host turns last.
        sharing = shared_chat(conn, record, endpoint, topic, uid, provider)
        row = conn.execute("""
            SELECT m.session_id FROM chat_messages m JOIN remote_turns r ON r.msg_id=m.id
            WHERE m.topic=? AND r.endpoint=? AND r.principal=? AND m.adhoc=0
              AND (? IS NULL OR r.agent_uid=?)
              AND (json_extract(r.payload,'$.origin_epoch') IS NOT NULL
                   OR json_extract(r.payload,'$.reverse') IS NOT NULL)=?
              AND m.session_id IS NOT NULL ORDER BY r.remote_id DESC LIMIT 1
        """, (topic, endpoint, identity(record), uid, uid, sharing)).fetchone()
    return dict(session_id=row[0], cwd=None) if row else None


def snapshot(mid, cursor, pairing_token=None):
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
                                  if k not in {"session_id", "token", "account_id", "api_key"}
                                  and (isinstance(v, (int, float)) or k in {"model", "provider", "harness"})})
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
    # Stats can land after get_message() but before the event query. Refresh
    # only session metadata so a later completion cannot skip unseen events.
    if (pairing_token and not row["adhoc"] and not row["session_turn_count"]
            and any(kind == "stats" for _, kind, _ in events)):
        current = db.get_message(mid)
        if not current:
            raise PermissionError
        row["session_id"] = current["session_id"]
        row["session_turn_count"] = current["session_turn_count"]
    if pairing_token and not row["adhoc"] and row["session_id"] and row["session_turn_count"]:
        key = hmac.new(pairing_token.encode(), b"session:" + row["session_id"].encode(), "sha256")
        result["session"] = dict(key=key.hexdigest(), count=row["session_turn_count"])
    if row["status"] != "pending":
        result["final"] = dict(status=row["status"], completed_at=row["completed_at"], content=row["content"] or "",
                               context=[_tool(t) for t in json.loads(row.get("context") or "[]")],
                               status_raw=row.get("status_raw"))
    return result


def _automation_scope(config, runtime):
    # Pin the execution settings without exporting cwd, CLI settings or native credentials.
    scope = {key: config.get(key) for key in ("harness", "model", "effort", "cwd", "home_mode")}
    scope["runtime"] = runtime.fingerprint
    return json.dumps(scope, sort_keys=True).encode()


def _automation_revision(config, runtime, token):
    return hmac.new(token.encode(), _automation_scope(config, runtime), "sha256").hexdigest()


def loop_pin(config, runtime):
    # Local only. Revalidate later passes without retaining the pairing token.
    return dict(settings=hashlib.sha256(_automation_scope(config, runtime)).hexdigest(),
                runtime=runtime.fingerprint)


async def _profile(provider, token, *, meter=False):
    from . import server
    profile = {"provider": provider.id, "gauge": provider.gauge.type,
               "subscription_harness": provider.subscription_harness,
               "account": await asyncio.to_thread(peer_settings.fingerprint, provider, token)}
    if meter and provider.gauge.type in {"codex", "claude"}:
        try:
            response = await asyncio.wait_for(server.quota_provider(provider.id), 3)
            data = json.loads(response.body)
            used = data.get("used_percent")
            if not data.get("stale") and isinstance(used, (int, float)) and 0 <= used <= 100:
                profile["used"] = used
                profile["meter"] = peer_settings.meter_window(data)
                profile["weekly"] = peer_settings.meter_window(data.get("seven_day"))
                profile["color"] = getattr(provider, "color", None)
        except (TimeoutError, asyncio.TimeoutError, OSError, ValueError):
            pass
    return profile


def context_pairs(history, topic, agent):
    return [
        dict(topic=answer.get("topic") or topic, agent=answer.get("agent", agent) or "_",
             user=question["content"], assistant=answer["content"])
        for question, answer in zip(history[::2], history[1::2], strict=True)
    ]


def forwarded_prefix(pins, adhoc):
    if adhoc:
        return "\n\n".join(f"{role}: {pin[role]}" for pin in pins for role in ("user", "assistant"))
    lines = ["Relevant context from other sessions:\n<referenced_context>"]
    for pin in pins:
        lines.extend([f"From #{pin['topic']}@{pin['agent']}:",
                      f"User: {pin['user'].strip()}", f"Assistant: {pin['assistant'].strip()}"])
    return "\n".join([*lines, "</referenced_context>\n"])


async def _start(peer, payload, grant, *, observe_only=False, token=None, recheck=None, sequence=False, name=None):
    from . import server
    if set(payload) - {"forwarded", "task", "attachments", "origin_epoch", "agent_uid", "automation", "loop_passes", "loop_prompt", "revision"} != {"agent", "topic", "message", "adhoc", "request_id", "provider"}:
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
    task = asyncio.create_task(_admit(peer, payload, grant, token, recheck, digest, sequence, name))
    _admissions[key] = (digest, task)

    def finished(done):
        _admissions.pop(key, None)
        if not done.cancelled():
            done.exception()  # The original socket may already be gone.

    task.add_done_callback(finished)
    return await asyncio.shield(task)


async def _admit(peer, payload, grant, token, recheck, digest, sequence, name):
    from . import server
    agent, message, rid = payload["agent"], payload["message"], payload["request_id"]
    pins = payload.get("forwarded")
    if "forwarded" in payload:
        if (not isinstance(pins, list) or not pins or any(
                not isinstance(pin, dict) or set(pin) != {"topic", "agent", "user", "assistant"}
                or not all(isinstance(value, str) for value in pin.values()) for pin in pins)):
            raise PermissionError
    automation = payload.get("automation")
    passes = payload.get("loop_passes")
    if automation and "attachments" in payload:
        raise StartRefused("Automated turns cannot send attachments.")
    if "automation" in payload and automation not in ("flow", "watch"):
        raise PermissionError
    if "loop_passes" in payload or "loop_prompt" in payload:
        if (automation or not sequence or type(passes) is not int or not 1 <= passes <= 31
                or not isinstance(payload.get("loop_prompt"), str)
                or not payload["loop_prompt"].strip() or len(payload["loop_prompt"]) > 16000):
            raise PermissionError
    if (automation or passes) and (not payload.get("agent_uid") or not payload["provider"] or not token):
        raise PermissionError
    incarnation = db.peer_agent(agent)
    uid = incarnation.get("uid")
    if "agent_uid" in payload and (not uid or payload["agent_uid"] != uid):
        raise StartRefused("Agent replaced. Refresh the host in Settings.")
    topic = normalize_topic_slug(payload["topic"])
    sharing = "origin_epoch" in payload
    if "task" in payload and (not sharing or not payload["adhoc"]):
        raise PermissionError
    if sharing and (grant is not None or not sequence or automation or passes or (payload["adhoc"] and "task" not in payload)
                    or not token or not payload.get("agent_uid") or not payload["provider"]):
        raise PermissionError
    profile = {}
    if token or payload["provider"]:
        config = db.get_agent(agent)
        runtime = server._resolve_agent_runtime(config)[3]
        if (passes or automation) and payload.get("revision") != _automation_revision(config, runtime, token):
            raise StartRefused("Agent settings changed. Refresh the host in Settings.")
        provider = runtime.provider
        if passes:
            from .runners import effective_protocol
            if effective_protocol(runtime, adhoc=payload["adhoc"]) != "oneshot-cli":
                raise StartRefused("Loops require a one-shot agent.")
        if payload["provider"] and provider.id != payload["provider"]:
            raise StartRefused("Provider changed. Refresh the host in Settings.")
        if token:
            profile = await _profile(provider, token)
            if uid:
                profile["agent_uid"] = uid
            if recheck:
                recheck()
    with db._connection() as conn:
        if not conn.execute("INSERT OR IGNORE INTO peer_requests VALUES (?,?,?,NULL)",
                            (peer, rid, digest)).rowcount:
            raise PermissionError
    # Reserve before admission. Ambiguous starts require reconciliation.
    lane = shared.opaque_lane(peer, agent, topic, None if incarnation.get("legacy_lane") else uid)
    roots = (grant or {}).get("roots", {}).get(agent, [])
    label = shared.peer_label(peer) if token and grant is None else name
    if sharing:
        from .memory import topic_memory_squid_config
        if topic_memory_squid_config(topic)["code_roots_missing"]:
            raise StartRefused("Set up remote code roots or choose Not a code project before sending.")
        link = shared.reserve(peer, payload["origin_epoch"], topic, agent, uid, label)
        lane = link["topic"]
        roots = shared.execution_roots(lane, agent)
    elif token and (grant is None or name):
        with db._connection() as conn:
            conn.execute("""INSERT INTO peer_lane_labels VALUES (?,?)
                            ON CONFLICT(lane) DO UPDATE SET display_topic=excluded.display_topic""",
                         (lane, shared.display_topic(conn, peer, agent, topic, uid, label)))
    task_args = {}
    if "task" in payload:
        try:
            task_args = peer_tasks.target(payload["task"], link)
            if "publication" in payload["task"]:
                if getattr(server.app.state, "watch_control_digest", None) is None:
                    raise StartRefused("Configure host control on the execution host before requesting publication.")
                await asyncio.to_thread(peer_tasks.check_destination, payload["task"], task_args, lane, agent)
        except (ValueError, RuntimeError) as exc:
            raise StartRefused(str(exc)) from None
        if recheck:
            recheck()
    forwarded = {"host": label or "peer", "pins": pins} if pins else None
    prepared = await server._prepare_chat_turn(message=message, topic=lane, agent=agent,
                                               include_topic_memory=sharing,
                                               adhoc=payload["adhoc"], source="peer", peer_provider=payload["provider"],
                                               peer_roots=roots, forwarded=forwarded, **task_args)
    if not isinstance(prepared, dict):
        try:
            reason = json.loads(prepared.body)["error"]
        except Exception:
            reason = "start_refused"
        raise StartRefused(str(reason))
    mid = prepared["asst_msg_id"]
    if db.peer_agent(agent) != incarnation or ((passes or automation) and db.get_agent(agent) != config):
        db.mark_assistant_cancelled(mid, "Remote agent changed during admission")
        raise StartRefused("Agent replaced. Refresh the host in Settings.")
    with db._connection() as conn:
        if sharing:
            shared.record_turn(conn, link["id"], mid)
        if sequence and automation != "watch" and profile.get("provider"):
            pin = json.dumps(loop_pin(config, runtime)) if automation == "flow" else None
            conn.execute("INSERT INTO peer_sequence_grants VALUES(?,?,?,?,?)",
                         (mid, name, peer_sequences.grant_digest(grant), profile["provider"], pin))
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
    if passes or automation:
        prepared["peer_runtime_fingerprint"] = runtime.fingerprint
    if passes:
        from . import continuations
        try:
            scope = continuations.capture_scope(prepared["code_roots"], prepared["configured_cwd"])
            scope["peer_loop"] = loop_pin(config, runtime)
            # The sender flattens selected context before the original prompt.
            # Freeze that prefix only, never a previous pass's answer.
            frozen = []
            suffix = "\n\n" + payload["loop_prompt"]
            if payload["adhoc"] and forwarded:
                frozen = [dict(role="user", content=forwarded_prefix(forwarded["pins"], True))]
            elif payload["adhoc"] and message.endswith(suffix):
                frozen = [dict(role="user", content=message[:-len(suffix)])]
            continuations.register_loop(mid, payload["loop_prompt"], passes, scope, frozen)
        except PermissionError:
            db.mark_assistant_cancelled(mid, "Remote loop registration denied")
            raise StartRefused("Remote loop registration denied") from None
        prepared["effective_message"] += "\n\n" + continuations.LOOP_INSTRUCTIONS
    directory = None
    if "attachments" in payload:
        from .peer_attachments import stage
        try:
            directory, paths = await asyncio.to_thread(stage, payload["attachments"])
        except (OSError, ValueError):
            db.mark_assistant_cancelled(mid, "Invalid or unavailable remote attachments")
            raise StartRefused("Unable to stage remote attachments.") from None
        if recheck:
            try:
                recheck()
            except Exception:
                directory.cleanup()
                db.mark_assistant_cancelled(mid, "Peer authorization unavailable before launch")
                raise
        prepared["effective_message"] += "\n\nFiles (read-only snapshots for this turn):\n" + "\n".join(
            f"- {path}" for path in paths)
    if "task" in payload:
        prepared["peer_runtime_fingerprint"] = runtime.fingerprint
        task = asyncio.create_task(peer_tasks.run(prepared, payload["task"], server._run_realtime_chat))
    else:
        task = asyncio.create_task(server._run_realtime_chat(prepared))
    if directory:
        task.add_done_callback(lambda _: directory.cleanup())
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
            epoch = shared.epoch(conn)
        if grant is None and auth.get("discover") is True:
            agents = {}
            with db._connection() as conn:
                identities = dict(conn.execute("SELECT name,uid FROM peer_agents"))
            providers = {}
            revisions = {}
            excluded = aliases()
            for item in db.list_agents():
                if (item["name"] in excluded or item["harness"] == "squid"
                        or not re.fullmatch("[A-Za-z0-9_.-]+", item["name"])):
                    continue
                try:
                    runtime = server._resolve_agent_runtime(item)[3]
                    revisions[item["name"]] = _automation_revision(item, runtime, token)
                    provider = runtime.provider
                    providers[provider.id] = provider
                    agents[item["name"]] = provider.id
                except ValueError:
                    agents[item["name"]] = None
            profiles = await asyncio.gather(*(_profile(p, token, meter=auth.get("meters") is True
                                                       and auth.get("meter_provider", p.id) == p.id)
                                               for p in providers.values()))
            by_id = dict(zip(providers, profiles))
            discovered = {k: dict(by_id[v]) for k, v in agents.items() if v in by_id}
            for key, profile in discovered.items():
                if key in identities:
                    profile["agent_uid"] = identities[key]
                    profile["revision"] = revisions[key]
            recheck()
            await ws.send_json({"v": 1, "epoch": epoch, "agents": agents, "profiles": discovered})
            await ws.close()
            return
        await ws.send_json({"v": 1, "epoch": epoch, "sequence": True, "tasks": grant is None, "attachments": True, "forwarded": True, "login": True, "root_setup": grant is None, "topic_memory": grant is None, "shared": grant is None, "replay": grant is None})
        request = await asyncio.wait_for(ws.receive_json(), 15)
        recheck()
        if "root_setup" in request:
            if grant is not None:
                raise PermissionError
            from . import peer_roots
            await ws.send_json(await peer_roots.respond(request["root_setup"], recheck))
            await ws.close()
            return
        if "login" in request:
            from . import peer_login
            return await peer_login.serve(ws, request, grant, recheck)
        sequence = request.get("sequence") is True
        child = request.get("child")
        reverse = "conversation" in request
        if reverse or "feed" in request:
            if grant is not None or not isinstance(request["origin"], str):
                raise PermissionError
            if not reverse:
                return await peer_replay.serve_feed(ws, principal, request, recheck)
            mid = root = peer_replay.authorize(principal, request)["id"]
        else:
            # Older observers reject child frames on automated turns.
            if request["payload"].get("automation") == "flow":
                sequence = sequence and request.get("flow_sequence") is True
            root = await _start(principal, request["payload"], grant,
                                observe_only=child is not None or request["observe_only"], token=token, recheck=recheck,
                                sequence=sequence, name=auth.get("peer"))
            mid = peer_sequences.select_turn(root, child)
        with db._connection() as conn:
            receipt = conn.execute("""SELECT c.id,c.topic FROM peer_conversations c
                JOIN peer_conversation_turns t ON c.id=t.conversation_id
                WHERE t.msg_id=? AND c.peer=?""", (root, principal)).fetchone()
            execution = conn.execute("SELECT profile FROM peer_execution WHERE msg_id=?", (mid,)).fetchone()
        while True:
            frame = await asyncio.wait_for(ws.receive_json(), 30)
            recheck()
            if reverse:
                peer_replay.authorize(principal, request)
            if frame.get("cancel_schedule") is True and not reverse and mid == root:
                peer_sequences.cancel_scheduled_root(root)
            if frame["cancel"] is True:
                if not reverse:
                    peer_sequences.cancel(root)
                if db.mark_assistant_cancelled(mid, "Cancelled"):
                    server.dispatcher.drain_topic(db.get_message(mid)["topic"], msg_id=mid)
                    await asyncio.to_thread(server.kill_proc_by_msg_id, mid)
            result = await asyncio.to_thread(snapshot, mid, int(frame["after"]), token)
            recheck()
            if reverse:
                step = peer_replay.authorize(principal, request)
                if step["state"] == "running":
                    result.pop("final", None)
                elif step["state"] and step["state"] != "successful" and result.get("final", {}).get("status") == "done":
                    result["final"]["status"] = "cancelled" if step["state"] == "cancelled" else "error"
            elif request["payload"].get("automation"):
                from .peer_orchestration import completion
                # A child has a durable continuation outcome, including an
                # ambiguous outcome when recovery finds no sync gate.
                if mid == root:
                    completion(mid, result)
                if sequence and request["payload"]["automation"] == "flow":
                    peer_sequences.advance(root, mid, result)
            elif sequence:
                peer_sequences.advance(root, mid, result)
            if execution:
                result["profile"] = json.loads(execution[0])
            if receipt:
                result["conversation"] = dict(receipt)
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


def shared_chat(conn, record, endpoint, topic, uid, provider):
    if not (uid and record.get("epoch") and provider):
        return False
    # Continue pre-upgrade sessions on their original opaque lane.
    legacy = conn.execute("""SELECT 1 FROM remote_turns WHERE principal=? AND endpoint=?
        AND json_extract(payload,'$.topic')=? AND json_extract(payload,'$.adhoc')=0
        AND json_extract(payload,'$.origin_epoch') IS NULL
        AND json_extract(payload,'$.automation') IS NULL
        AND json_extract(payload,'$.loop_passes') IS NULL
        AND coalesce(json_extract(payload,'$.agent_uid'),?)=? LIMIT 1""",
        (identity(record), endpoint, topic, uid, uid)).fetchone()
    return not legacy


def register(mid, alias, endpoint, topic, message, adhoc, history, record, *, automation=None, loop=None, attachments=None, task=None):
    host, agent = ENDPOINT.fullmatch(endpoint).groups()
    payload = dict(provider=record.get("providers", {}).get(agent), request_id=secrets.token_hex(16),
                   agent=agent, topic=topic, message=message, adhoc=adhoc)
    if history:
        payload["forwarded"] = context_pairs(history, topic, alias)
    if task:
        payload["task"] = task
    if attachments:
        payload["attachments"] = attachments
    uid = record.get("profiles", {}).get(agent, {}).get("agent_uid")
    if uid:
        payload["agent_uid"] = uid
    if automation or loop:
        payload["revision"] = record["profiles"][agent]["revision"]
    if automation:
        payload["automation"] = automation
    if loop:
        payload["loop_passes"], payload["loop_prompt"] = loop
    with db._connection() as conn:
        if task or (not (automation or loop or adhoc)
                    and shared_chat(conn, record, endpoint, topic, uid, payload["provider"])):
            payload["origin_epoch"] = shared.epoch(conn)
        conn.execute("INSERT INTO remote_turns(msg_id,endpoint,principal,payload,reporting_prefix) VALUES(?,?,?,?,?)",
                     (mid, endpoint, identity(record), json.dumps(payload), record.get("prefix", host)))
    db.insert_run_event(mid, 0, "meta", json.dumps(dict(msg_id=mid, harness="squid", agent=alias,
                                                       destination=endpoint, adhoc=adhoc)))
    if task and "publication" in task:
        db.insert_run_event(mid, 1, "status", "Publication requires approval on the execution host.\n")
    launch(mid)
    if task:
        return task.get("id", "remote-" + payload["request_id"])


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


async def _track(mid):
    try:
        await _supervise(mid)
    finally:
        # Keep the original bytes across reconnects, only until tracking ends.
        with db._connection() as conn:
            conn.execute("""UPDATE remote_turns SET payload=json_remove(payload,'$.attachments')
                WHERE msg_id=? AND json_type(payload,'$.attachments') IS NOT NULL
                AND EXISTS (SELECT 1 FROM chat_messages WHERE id=? AND status!='pending')""", (mid, mid))
    from .peer_orchestration import finish_flow
    try:
        await finish_flow(mid)
    except Exception:
        log.exception("Remote Flow completion failed for %s; durable recovery will reconcile", mid)


def launch(mid):
    if mid not in _tasks:
        task = asyncio.create_task(_track(mid), name=f"squid-peer-{mid}")
        _tasks[mid] = task
        task.add_done_callback(lambda _: _tasks.pop(mid, None))


def recover():
    with db._connection() as conn:
        # A crash between transcript completion and the sync gate is ambiguous.
        conn.execute("""INSERT OR IGNORE INTO turn_completion_gates
            SELECT p.msg_id,0,'interrupted_before_sync' FROM peer_execution p
            JOIN chat_messages m ON m.id=p.msg_id WHERE m.status='done'""")
        conn.execute("""UPDATE remote_turns SET cancel=1 WHERE msg_id IN
            (SELECT id FROM chat_messages WHERE source='watch' AND status='pending')""")
        for row in conn.execute("SELECT DISTINCT principal FROM remote_conversations"):
            peer_replay.start(row[0])
        for row in conn.execute("SELECT msg_id FROM remote_turns JOIN chat_messages ON id=msg_id "
                                "WHERE status='pending'"):
            launch(row[0])


async def shutdown():
    tasks = list(peer_replay._tasks.values()) + list(_tasks.values()) + [task for _, task in _admissions.values()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


def peer_auth(ws, record):
    auth = {"token": record["token"]}
    if "sha256" in record:
        cert = ws.transport.get_extra_info("ssl_object").getpeercert(binary_form=True)
        if hashlib.sha256(cert).hexdigest() != record["sha256"]:
            raise PermissionError
        auth["peer"] = record["peer"]
    return auth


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
    if "session" in result:
        session = result["session"]
        if (not isinstance(session, dict) or not isinstance(session.get("key"), str)
                or not re.fullmatch("[0-9a-f]{64}", session["key"])
                or type(session.get("count")) is not int or not 0 < session["count"] < 2**63):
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
    if "schedule" in result:
        from .continuations import MAX_STEPS
        schedule = result["schedule"]
        if ("final" in result or not isinstance(schedule, dict)
                or type(schedule.get("run_at")) not in (int, float)
                or not -62135596800 <= schedule["run_at"] <= 253402300800
                or type(schedule.get("total")) is not int or not 1 <= schedule["total"] <= MAX_STEPS
                or not isinstance(schedule.get("prompt"), str) or len(schedule["prompt"]) > 200):
            raise ValueError
    if "next" in result:
        if result.get("final", {}).get("status") != "done":
            raise ValueError
        peer_sequences.validate_step(result["next"])


def _bind_execution(mid, epoch, remote_id, cursor, account, local_provider, uid=None, *, link=None):
    """Serialize claims across observers without rewriting historical mappings."""
    with db._connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM remote_turns WHERE epoch=? AND remote_id=? AND msg_id<>?",
                        (epoch, remote_id, mid)).fetchone():
            raise PermissionError
        if not conn.execute("UPDATE remote_turns SET remote_id=?,agent_uid=? WHERE msg_id=? AND epoch=? AND remote_id IS NULL",
                            (remote_id, uid, mid, epoch)).rowcount:
            raise PermissionError
        if link:
            shared.bind_client(conn, *link)
        conn.execute("INSERT INTO remote_progress(msg_id,cursor,account,local_provider) VALUES(?,?,?,?) "
                     "ON CONFLICT(msg_id) DO UPDATE SET account=excluded.account,local_provider=excluded.local_provider",
                     (mid, cursor, account, local_provider))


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

    mirrored = None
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
                await ws.send(json.dumps(peer_auth(ws, record)))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 15))
                if hello["v"] != 1 or not hello["epoch"] or record.get("epoch", hello["epoch"]) != hello["epoch"]:
                    raise PermissionError
                if turn["parent_id"] and hello.get("sequence") is not True:
                    raise PermissionError
                # Watch authorization can yield. Read cancellation and pairing again
                # afterwards, before recording the first send or disclosing the prompt.
                payload = json.loads(turn["payload"])
                # Freeze the legacy wire format on first send so retries keep the same digest.
                if "forwarded" in payload and hello.get("forwarded") is not True and turn["epoch"] is None:
                    prefix = forwarded_prefix(payload.pop("forwarded"), payload["adhoc"])
                    payload["message"] = prefix + "\n\n" + payload["message"]
                    turn["payload"] = json.dumps(payload)
                if "task" in payload and (hello.get("tasks") is not True or hello.get("shared") is not True
                                          or hello.get("sequence") is not True):
                    refused = "Remote tasks require an updated host and a named peer key."
                    break
                if "attachments" in payload and hello.get("attachments") is not True:
                    refused = "Update the remote Squid host to support file attachments."
                    break
                if "origin_epoch" in payload and hello.get("shared") is not True:
                    with db._connection() as conn:
                        linked = conn.execute("""SELECT 1 FROM remote_conversations
                            WHERE principal=? AND agent_uid=? AND topic=?""",
                            (turn["principal"], payload["agent_uid"], payload["topic"])).fetchone()
                    if turn["epoch"] is not None or linked:
                        raise PermissionError
                    payload.pop("origin_epoch")
                    turn["payload"] = json.dumps(payload)
                if payload.get("automation") == "watch" and not turn["remote_id"]:
                    from .watch_dispatch import authorized_run
                    with db._connection() as conn:
                        run = conn.execute("SELECT id FROM watch_runs WHERE assistant_msg_id=?", (mid,)).fetchone()
                    if not run or not await authorized_run(run[0]):
                        cancel(mid)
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
                        if not conn.execute("UPDATE remote_turns SET epoch=?,payload=? WHERE msg_id=?",
                                            (turn["epoch"], turn["payload"], mid)).rowcount:
                            return
                if turn["epoch"] != hello["epoch"]:
                    raise PermissionError
                with db._connection() as conn:
                    state = conn.execute("SELECT cancel FROM remote_turns WHERE msg_id=?", (mid,)).fetchone()
                if not state:
                    return
                record = current_pairing()
                if "reverse" in payload:
                    if hello.get("replay") is not True or not turn["remote_id"]:
                        raise PermissionError
                    with db._connection() as conn:
                        origin = shared.epoch(conn)
                    request = dict(conversation=payload["reverse"], origin=origin, remote_id=turn["remote_id"])
                else:
                    request = dict(payload=payload, sequence=True,
                                   child=turn["remote_id"] if turn["parent_id"] else None,
                                   observe_only=bool(state[0] or turn["remote_id"]))
                if payload.get("automation") == "flow":
                    request["flow_sequence"] = True
                await ws.send(json.dumps(request))
                while True:
                    record = current_pairing()
                    with db._connection() as conn:
                        state = conn.execute("""SELECT r.cancel,s.cancel FROM remote_turns r
                            LEFT JOIN remote_schedules s USING(msg_id) WHERE r.msg_id=?""", (mid,)).fetchone()
                    if not state:
                        return
                    cancel_requested = state[0]
                    poll = dict(after=cursor, cancel=bool(cancel_requested))
                    if state[1]:
                        poll["cancel_schedule"] = True
                    await ws.send(json.dumps(poll))
                    result = json.loads(await asyncio.wait_for(ws.recv(), 20))
                    _validate_snapshot(result, cursor)
                    current_pairing()
                    if turn["remote_id"] is None:
                        profile = result.get("profile") or {}
                        if not isinstance(profile, dict):
                            raise ValueError
                        account = profile.get("account")
                        if account is not None and not re.fullmatch("[0-9a-f]{64}", account):
                            raise ValueError
                        request = json.loads(turn["payload"])
                        uid = profile.get("agent_uid")
                        if uid is not None and not re.fullmatch("[a-f0-9]{32}", uid):
                            raise ValueError
                        if request.get("agent_uid") and request["agent_uid"] != uid:
                            raise PermissionError
                        expected = request.get("provider")
                        if expected and expected == profile.get("provider"):
                            record = current_pairing()
                            if account:
                                local_provider = await asyncio.to_thread(
                                    peer_settings.match_profile, profile, record["token"])
                            else:
                                local_provider = peer_settings.manual_target(
                                    record, agent, expected, profile)
                        link = (turn, payload, result.get("conversation")) if "origin_epoch" in payload else None
                        _bind_execution(mid, turn["epoch"], result["remote_id"], cursor, account, local_provider, uid,
                                        link=link)
                        if link:
                            peer_replay.start(turn["principal"])
                        turn["remote_id"] = result["remote_id"]
                    if result["remote_id"] != turn["remote_id"]:
                        raise PermissionError
                    if "schedule" in result:
                        if turn["parent_id"] or payload.get("automation") or "reverse" in payload:
                            raise PermissionError
                        if state[1] is None:
                            peer_sequences.remember_schedule(mid, result["schedule"])
                    elif state[1] is not None:
                        with db._connection() as conn:
                            conn.execute("DELETE FROM remote_schedules WHERE msg_id=?", (mid,))
                    delay = 1
                    if offline:
                        append("status", "Remote Squid reconnected.\n")
                    offline = False
                    session = result.get("session")
                    sid = None
                    if session and not payload.get("adhoc"):
                        sid = "remote-" + hashlib.sha256(
                            (turn["principal"] + session["key"]).encode()).hexdigest()
                        if session != mirrored:
                            with db._connection() as conn:
                                conn.execute("""UPDATE chat_messages SET session_id=?, session_turn_index=?
                                                WHERE id=? AND adhoc=0 AND status='pending'""",
                                             (sid, session["count"], mid))
                            mirrored = session
                    for seq, kind, data in result["events"]:
                        if seq > cursor:
                            cursor = seq
                            if kind == "stats":
                                stats = json.loads(data)
                                if not isinstance(stats, dict):
                                    raise ValueError
                                for key in ("quota_before", "quota_after", "quota_delta"):
                                    stats.pop(key, None)
                                if sid:
                                    stats.update(session_id=sid, session_turn_count=session["count"])
                                original = json.loads(turn["payload"]).get("provider") or stats.get("provider")
                                if original:
                                    stats["remote_provider"] = original
                                    stats["provider"] = local_provider or f"{turn['reporting_prefix'] or record.get('prefix', host)}/{original}"
                                data = json.dumps(stats)
                            append(kind, data, result.get("times", {}).get(str(seq)))
                    if final := result.get("final"):
                        if "next" in result:
                            if payload.get("automation") == "watch" or "reverse" in payload:
                                raise PermissionError
                            child = peer_sequences.mirror(mid, result["next"])
                            launch(child)
                        # An expired event log can still have a durable final answer.
                        text = db.get_run_event_snapshot(mid)["text"] or ""
                        if final["content"].startswith(text) and len(final["content"]) > len(text):
                            append("text", final["content"][len(text):], final.get("completed_at"))
                        db.update_assistant_message(mid, final["content"], sid, final["status"],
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
