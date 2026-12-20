"""Topic memory and first-use code root decisions for direct shared peer chats."""
import asyncio
import json
from pathlib import Path
import ssl

from websockets.exceptions import ConnectionClosed

from . import memory, remote_squid as peer, stats_db as db
from . import topic_provider_policy as provider_policy
from .topics import normalize_topic_slug


def directory(value):
    if not isinstance(value, str) or not value.startswith(("/", "~/")) or len(value) > 4096:
        raise ValueError
    path = Path(value).expanduser()
    if not path.is_dir():
        raise ValueError
    return path


def validate_directories(roots):
    for root in roots:
        directory(root)


def suggestions(prefix):
    if not isinstance(prefix, str):
        raise ValueError
    prefix = prefix or "~/"
    parent, _, part = prefix.rpartition("/")
    folder = directory(parent + "/")
    return sorted(parent + "/" + p.name + "/" for p in folder.iterdir()
                  if p.name.startswith(part) and not p.name.startswith(".") and p.is_dir())[:40]


async def respond(request, recheck):
    from . import server
    agent = request["agent"]
    if not isinstance(agent, str):
        raise PermissionError
    config = db.get_agent(agent)
    if (not config or agent in peer.aliases() or not request["uid"]
            or db.peer_agent(agent).get("uid") != request["uid"]
            or server._resolve_agent_runtime(config)[3].provider.id != request["provider"]):
        raise PermissionError
    topic = normalize_topic_slug(request["topic"])
    action = request["action"]
    if action in ("memory_read", "memory_write"):
        recheck()
        if action == "memory_write":
            content = request["content"]
            if not isinstance(content, str):
                raise ValueError
            try:
                provider_policy.rule_from_memory(content)
            except provider_policy.InvalidPolicy as exc:
                return {"error": str(exc)}
            data = memory.write_topic_memory(topic, content)
        else:
            data = memory.read_topic_memory(topic)
        return {key: data[key] for key in ("topic", "content", "path")}
    if action == "suggest":
        try:
            paths = await asyncio.to_thread(suggestions, request["prefix"])
        except (ValueError, OSError, RuntimeError):
            paths = []
        recheck()
        return {"paths": paths}
    if action == "check":
        return {"missing": memory.topic_memory_squid_config(topic)["code_roots_missing"]}
    if action not in ("save", "skip"):
        raise PermissionError
    roots = []
    if action == "save":
        roots = request["code_roots"]
        if not isinstance(roots, list) or not 1 <= len(roots) <= 64:
            raise ValueError
        try:
            await asyncio.to_thread(validate_directories, roots)
        except (ValueError, OSError, RuntimeError):
            return {"error": "Enter existing remote folders starting with / or ~/."}
    recheck()
    if not memory.topic_memory_squid_config(topic)["code_roots_missing"]:
        return {"error": "Remote code roots already decided. Cancel and resend to refresh."}
    memory.write_topic_memory_squid_code_roots(topic, code_roots=roots, code_roots_skipped=action == "skip")
    return {"missing": False}


async def relay(topic, alias, destination, payload):
    endpoint = peer.aliases()[alias]["destination"]
    if endpoint != destination:
        raise PermissionError
    host, agent = peer.ENDPOINT.fullmatch(endpoint).groups()
    record = peer.pairing("outgoing", host)
    uid = record.get("profiles", {}).get(agent, {}).get("agent_uid")
    provider = record.get("providers", {}).get(agent)
    with db._connection() as conn:
        if not peer.shared_chat(conn, record, endpoint, topic, uid, provider):
            if payload["action"] == "memory_read":
                return {"unsupported": True}
            if payload["action"] != "check":
                raise PermissionError
            return {"missing": False}

    def recheck():
        current = peer.pairing("outgoing", host)
        if (peer.identity(current) != peer.identity(record)
                or current.get("profiles", {}).get(agent, {}).get("agent_uid") != uid
                or current.get("providers", {}).get(agent) != provider
                or peer.aliases()[alias]["destination"] != endpoint):
            raise PermissionError

    async def receive(ws):
        try:
            return json.loads(await ws.recv())
        except ConnectionClosed as exc:
            if exc.rcvd and exc.rcvd.code in (1008, 1009):
                raise PermissionError from exc
            raise

    async with peer.DirectConnection(f"wss://{host}/ws/peer/v1",
                                     ssl=ssl.create_default_context(cafile=record.get("ca"))) as ws:
        recheck()
        await ws.send(json.dumps(peer.peer_auth(ws, record)))
        hello = await receive(ws)
        recheck()
        if hello.get("v") != 1 or hello.get("epoch") != record["epoch"]:
            raise PermissionError
        if payload["action"] in ("memory_read", "memory_write") and hello.get("topic_memory") is not True:
            return {"error": "Remote memory unavailable. Check host version and pairing."}
        if hello.get("root_setup") is not True:
            return {"error": "Update the remote Squid host to enable code root setup."}
        await ws.send(json.dumps({"root_setup": dict(payload, topic=topic, agent=agent, uid=uid, provider=provider)}))
        result = await receive(ws)
        recheck()
        return result
