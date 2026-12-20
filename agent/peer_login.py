"""Ephemeral, bidirectional provider login on a paired Squid host."""
import asyncio
import json
import ssl

from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import WebSocketException

from . import auth_sessions as auth, remote_squid as peer

HARNESSES = {"claudecode", "codex"}


def _size(frame):
    cols, rows = frame["cols"], frame["rows"]
    if not (type(cols) is type(rows) is int and 20 <= cols <= 500 and 5 <= rows <= 200):
        raise ValueError
    return cols, rows


async def _duplex(receive, queue, handle, send, recheck):
    """Keep one pending read per direction. Recheck idle connections too."""
    incoming = asyncio.create_task(receive())
    outgoing = asyncio.create_task(queue.get())
    try:
        while True:
            done, _ = await asyncio.wait((incoming, outgoing), timeout=2, return_when=asyncio.FIRST_COMPLETED)
            recheck()
            if incoming in done:
                result = handle(incoming.result())
                if result is not None:
                    return result
                incoming = asyncio.create_task(receive())
            if outgoing in done:
                chunk = outgoing.result()
                if chunk is None:
                    return
                await send(chunk)
                outgoing = asyncio.create_task(queue.get())
    finally:
        incoming.cancel()
        outgoing.cancel()
        await asyncio.gather(incoming, outgoing, return_exceptions=True)


async def serve(ws, request, grant, recheck):
    from . import server

    agent, harness = request["agent"], request["login"]
    if not isinstance(agent, str) or harness not in HARNESSES or agent in peer.aliases():
        raise PermissionError
    if grant is not None and (not isinstance(grant["agents"], list) or agent not in grant["agents"]):
        raise PermissionError
    config = peer.db.get_agent(agent)
    if not config or (request.get("uid") and peer.db.peer_agent(agent).get("uid") != request["uid"]):
        raise peer.StartRefused("Remote agent changed. Refresh the host in Settings.")
    actual, _, _, runtime = server._resolve_agent_runtime(config)
    provider = runtime.provider
    if actual != harness or provider.subscription_harness != harness:
        raise peer.StartRefused("This remote agent does not use that subscription login.")
    if request.get("provider") and request["provider"] != provider.id:
        raise peer.StartRefused("Remote provider changed. Refresh the host in Settings.")
    try:
        session = await auth.create_session(harness, *_size(request),
                                            provider_id=provider.id if provider.dedicated_login else None)
    except auth.AuthSessionError as exc:
        raise peer.StartRefused(str(exc)) from exc
    session.browser_session_id = "peer:" + session.id
    queue = auth.attach_listener(session)

    def handle(frame):
        if frame["type"] == "websocket.disconnect":
            raise WebSocketDisconnect
        if frame.get("bytes") is not None:
            auth.write_input(session, frame["bytes"])
        else:
            auth.resize(session, *_size(json.loads(frame["text"])))

    try:
        await _duplex(ws.receive, queue, handle, ws.send_bytes, recheck)
        recheck()
        await ws.send_json({"exit": session.returncode})
    except (auth.AuthSessionError, OSError) as exc:
        raise peer.StartRefused("Remote login terminal closed.") from exc
    finally:
        session.listeners.remove(queue)
        await auth.cancel_session(session.id)


async def relay(session, target, cols, rows):
    alias, endpoint = target["alias"], target["destination"]
    host, agent = peer.ENDPOINT.fullmatch(endpoint).groups()
    record = peer.pairing("outgoing", host)

    def recheck():
        current = peer.pairing("outgoing", host)
        if (peer.identity(current) != peer.identity(record)
                or peer.aliases().get(alias, {}).get("destination") != endpoint):
            raise PermissionError

    recheck()
    async with peer.DirectConnection(f"wss://{host}/ws/peer/v1",
                                     ssl=ssl.create_default_context(cafile=record.get("ca"))) as ws:
        recheck()
        await ws.send(json.dumps(peer.peer_auth(ws, record)))
        hello = json.loads(await asyncio.wait_for(ws.recv(), 15))
        if hello.get("login") is not True:
            raise auth.AuthSessionError("Update the remote Squid host to enable remote login.")
        if hello.get("v") != 1 or not hello.get("epoch") or record.get("epoch", hello["epoch"]) != hello["epoch"]:
            raise PermissionError
        recheck()
        await ws.send(json.dumps(dict(login=session.harness_id, agent=agent, cols=cols, rows=rows,
                                      provider=record.get("providers", {}).get(agent),
                                      uid=record.get("profiles", {}).get(agent, {}).get("agent_uid"))))

        def handle(data):
            if isinstance(data, bytes):
                session.broadcast(data)
                return
            code = json.loads(data)["exit"]
            if type(code) is not int:
                raise ValueError
            return code

        return await _duplex(ws.recv, session.remote_input, handle, ws.send, recheck)


async def run(session, target, cols, rows):
    code = -1
    try:
        code = await relay(session, target, cols, rows)
    except auth.AuthSessionError as exc:
        session.broadcast(str(exc).encode())
    except (WebSocketException, OSError, ValueError, TypeError, KeyError, TimeoutError) as exc:
        close = getattr(exc, "rcvd", None)
        reason = close.reason if close and close.code == 1008 else ""
        session.broadcast((reason or "Remote login disconnected. Check the pairing and retry.").encode())
    finally:
        session.mark_exited(code)
        session.idle_task.cancel()
        auth.schedule_expiry(session.id)
