"""agent/auth_sessions.py — CLI auth sessions via scoped PTY (ADR-0035).

A narrow, allowlisted feature for running a harness's own interactive login
command (device-code flow, OAuth browser flow, or provider-picker wizard)
inside a real PTY so the user can complete it without leaving Squid. This is
deliberately not a general in-app shell: the command run is always chosen
server-side from ALLOWLISTED_LOGIN_COMMANDS, never constructed from user
input, and input bytes sent to a session are forwarded only to that fixed
process.

Also covers "install" sessions (harness install one-liners and the `ollama`
provider's install one-liner, ADR-0037's amendment on 2026-08-09) and Ollama
model management through its HTTP API. Pull accepts a validated model name;
remove remains restricted to models reported by the configured Ollama host.

Also covers an "unlock" session (macOS-only): a fixed `security
unlock-keychain` command run interactively in a PTY so a locked login
keychain can be unlocked from inside the same security/audit session a
subsequently-spawned `cursor-agent login` inherits, without rebooting the
server. See docs/plans/cursor-keychain-unlock-remediation.md.

Distinct from the `interactive-pty` *protocol* name declared in
harnesses.py (ADR-0022) — that protocol has no implementation anywhere in
the codebase today. This module is the first real PTY spawn/stream code in
Squid and does not share machinery with it.
"""

from __future__ import annotations

import asyncio
import fcntl
import logging
import os
import pty
import json
import re
import shlex
import signal
import struct
import sys
import termios
import time
import uuid
from typing import AsyncGenerator, Optional

from .config import AGY_PATH, CLAUDE_PATH, CODEX_PATH, CURSOR_PATH, OLLAMA_PATH, OPENCODE_PATH
from .runners import _register_proc, _deregister_proc, _signal_process_group
from .watch_async import call as settled_thread_call, settle

log = logging.getLogger(__name__)

# Sentinel topic under the existing process registry (agent/runners.py) so
# /processes, /cmd stopall, and shutdown/restart's kill_all_procs() all reach
# auth sessions the same way they reach normal turn subprocesses — this is
# the "registered in the normal process registry" requirement from
# ADR-0035, not a parallel bookkeeping system.
_AUTH_SESSION_TOPIC = "__auth_session__"

# Codex's device code expires in 15 minutes (observed in its own login output);
# cursor's browser-deep-link flow has no printed expiry. 20 minutes covers
# codex's window with margin while still reaping an abandoned browser tab in
# a bounded time — a dedicated value rather than reusing the 1h
# DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS, which is sized for long-lived
# agent turns, not a one-shot login prompt.
AUTH_SESSION_IDLE_TIMEOUT_SECONDS = 1200

# Rolling output buffer per session so a client that opens the SSE stream
# slightly after spawn still sees the banner/URL/code instead of missing it.
_REPLAY_BUFFER_CAP = 64 * 1024

# Single source of truth for the auth-session mode allowlist, shared by the
# HTTP Pydantic model, the WS inline check, and _auth_session_validation_error
# (all in server.py) so the four spots cannot drift (ADR-0035).
AUTH_SESSION_MODES: tuple[str, ...] = ("login", "setup", "install", "pull", "remove", "unlock")


class AuthSessionError(RuntimeError):
    pass


class NoLoginCommand(AuthSessionError):
    """Raised for harnesses with no standalone CLI login command (pi)."""


def _login_argv(harness_id: str) -> list[str]:
    """Fixed, allowlisted command per harness. Never built from user input."""
    if harness_id == "gh":
        from .github_auth import executable
        try:
            return [executable(), "auth", "login", "--hostname", "github.com", "--web"]
        except ValueError as exc:
            raise AuthSessionError(str(exc)) from exc
    if harness_id == "claudecode":
        if not CLAUDE_PATH:
            raise AuthSessionError("claude CLI not found in PATH")
        return [CLAUDE_PATH, "auth", "login", "--claudeai"]
    if harness_id == "codex":
        if not CODEX_PATH:
            raise AuthSessionError("codex CLI not found in PATH")
        return [CODEX_PATH, "login", "--device-auth"]
    if harness_id == "cursor":
        if not CURSOR_PATH:
            raise AuthSessionError("cursor-agent CLI not found in PATH")
        return [CURSOR_PATH, "login"]
    if harness_id == "opencode":
        if not OPENCODE_PATH:
            raise AuthSessionError("opencode CLI not found in PATH")
        return [OPENCODE_PATH, "auth", "login"]
    if harness_id == "antigravity":
        if not AGY_PATH:
            raise AuthSessionError("agy CLI not found in PATH")
        return [AGY_PATH, "acp", "--login"]
    if harness_id == "pi":
        raise NoLoginCommand(
            "pi has no CLI login command — set ANTHROPIC_API_KEY or "
            "ANTHROPIC_OAUTH_TOKEN in its environment instead."
        )
    raise AuthSessionError(f"Unknown harness {harness_id!r}")


def _login_env(harness_id: str) -> dict:
    if harness_id == "gh":
        from .github_auth import clean_env
        return clean_env()
    env = os.environ.copy()
    if harness_id == "cursor":
        # Non-interactive-friendly: print the deep link instead of trying to
        # exec a browser from inside Squid's PTY (verified empirically —
        # honored, no browser launch attempted).
        env["NO_OPEN_BROWSER"] = "1"
    return env


def _install_argv(target_id: str) -> list[str]:
    """Fixed, allowlisted install command for a harness or the `ollama`
    provider. Never built from user input — same invariant as _login_argv.
    Wrapped in `sh -c` because install one-liners are themselves fixed
    strings (curl-pipe-sh), not user-supplied — identical trust model to the
    settings catalog's existing copy-to-clipboard command, just executed
    instead of pasted."""
    if target_id == "ollama":
        if OLLAMA_PATH:
            raise AuthSessionError("ollama is already installed")
        from .providers import provider_install_cmd
        return ["sh", "-c", provider_install_cmd("ollama")]

    from .harnesses import SUPPORTED_HARNESSES, harness_install_cmd, is_installed
    if target_id not in SUPPORTED_HARNESSES:
        raise AuthSessionError(f"Unknown install target {target_id!r}")
    if is_installed(target_id):
        raise AuthSessionError(f"{target_id} is already installed")
    return ["sh", "-c", harness_install_cmd(target_id)]


def _unlock_argv() -> list[str]:
    """Fixed, allowlisted `security unlock-keychain` command — no path, so it
    prompts interactively for the default/login keychain. Never built from
    user input, same invariant as _login_argv. macOS-only: pty.fork() inherits
    the server process's security/audit session rather than creating a new
    one, so an unlock run here unlocks the keychain for that same session —
    the one a subsequently-spawned `cursor-agent login` inherits too. See
    docs/plans/cursor-keychain-unlock-remediation.md.
    """
    if sys.platform != "darwin":
        raise AuthSessionError("keychain unlock is only available on macOS")
    return ["security", "unlock-keychain"]


class AuthSession:
    def __init__(self, session_id: str, harness_id: str, pid: int, master_fd: int, display_command: str):
        self.id = session_id
        self.harness_id = harness_id
        self.pid = pid
        self.master_fd = master_fd
        self.display_command = display_command
        self.state = "running"  # running -> exited
        self.returncode: Optional[int] = None
        self.created_at = time.monotonic()
        self.last_activity = self.created_at
        self.buffer = bytearray()
        self.listeners: list[asyncio.Queue] = []
        self.reader_task: Optional[asyncio.Task] = None
        self.idle_task: Optional[asyncio.Task] = None
        self.remote_input = None
        self.api_task: Optional[asyncio.Task] = None
        self._closed = asyncio.Event()
        self.browser_session_id: Optional[str] = None
        self.credential_lock = None
        self.credential_provider = None
        self.credential_account = None
        self.child_reaped = False

    def touch(self) -> None:
        self.last_activity = time.monotonic()

    def broadcast(self, chunk: bytes) -> None:
        self.buffer.extend(chunk)
        if len(self.buffer) > _REPLAY_BUFFER_CAP:
            del self.buffer[: len(self.buffer) - _REPLAY_BUFFER_CAP]
        for q in list(self.listeners):
            q.put_nowait(chunk)

    def mark_exited(self, returncode: int) -> None:
        if self.state == "exited":
            return
        self.state = "exited"
        self.returncode = returncode
        for q in list(self.listeners):
            q.put_nowait(None)
        self._closed.set()


_sessions: dict[str, AuthSession] = {}
# asyncio only keeps a task alive via a strong reference; a bare
# create_task() result that's dropped can be garbage-collected before it
# runs. _expire_session is fire-and-forget by design, so it's tracked here
# instead (discarded via the task's own done-callback) rather than skipped —
# losing it silently would quietly reintroduce the leak this exists to fix.
_expiry_tasks: set[asyncio.Task] = set()


def get_session(session_id: str) -> Optional[AuthSession]:
    return _sessions.get(session_id)


def _spawn_pty(argv: list[str], env: dict, cols: int, rows: int, *, cwd: str | None = None) -> tuple[int, int]:
    """Fork+exec argv[0] attached to a fresh PTY. Runs in a worker thread —
    the child optionally changes cwd and then calls execvpe. The PTY gives
    CLIs that check isatty() the same terminal behavior as a shell.
    pty.fork() makes the child a session leader with the PTY slave as its
    controlling terminal (setsid + TIOCSCTTY), so os.killpg(pid, ...) works
    without any extra preexec_fn, consistent with ADR-0018's process-group
    isolation.

    The winsize is set here, in the parent, immediately after fork and
    before returning — not via a follow-up ioctl once the client's resize
    request round-trips back. That earlier request used to arrive after the
    child had already exec'd and often already rendered its first frame at
    the PTY's default (unset) size; a provider-picker TUI redrawing itself
    against a SIGWINCH after its first paint has already computed on-screen
    row offsets from the old size, which is what produced the up-arrow
    rendering corruption in the opencode login list.
    """
    pid, master_fd = pty.fork()
    if pid == 0:
        try:
            if cwd is not None:
                os.chdir(cwd)
            os.execvpe(argv[0], argv, env)
        except Exception:
            os._exit(127)
    else:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)
    return pid, master_fd


async def _run_ollama_api(session: AuthSession, provider, action: str, model: str) -> None:
    """Stream an Ollama model-management API operation into the existing session UI."""
    import httpx
    from .providers import _ollama_native_base
    try:
        async with httpx.AsyncClient(timeout=None) as client:
            if action == "pull":
                async with client.stream("POST", f"{_ollama_native_base(provider.base_url)}/api/pull",
                                         json={"name": model, "stream": True}) as response:
                    response.raise_for_status()
                    async for line in response.aiter_lines():
                        if line:
                            data = json.loads(line)
                            status = data.get("status", line)
                            completed, total = data.get("completed"), data.get("total")
                            suffix = f" {completed}/{total}" if completed is not None and total else ""
                            session.broadcast(f"{status}{suffix}\r\n".encode())
            else:
                response = await client.request("DELETE", f"{_ollama_native_base(provider.base_url)}/api/delete",
                                                json={"name": model})
                response.raise_for_status()
                session.broadcast(f"removed {model}\r\n".encode())
    except asyncio.CancelledError:
        session.mark_exited(-1)
        return
    except Exception as exc:
        session.broadcast(f"Ollama API error: {exc}\r\n".encode())
        session.mark_exited(1)
    else:
        session.mark_exited(0)
    schedule_expiry(session.id)


_gh_start = asyncio.Lock()


async def create_session(
    target_id: str, cols: int, rows: int, mode: str = "login", model: Optional[str] = None,
    provider_id: Optional[str] = None, remote: Optional[dict] = None,
) -> AuthSession:
    """Serialize GitHub login startup until the PTY is visible in the registry."""
    if target_id == "gh" and mode == "login":
        from .github_auth import check_cli
        async with _gh_start:
            if any(s.harness_id == "gh" and s.state == "running" for s in _sessions.values()):
                raise AuthSessionError("GitHub login already running.")
            try:
                await asyncio.to_thread(check_cli)
            except ValueError as exc:
                raise AuthSessionError(str(exc)) from exc
            return await _create_session(target_id, cols, rows, mode, model, provider_id, remote)
    return await _create_session(target_id, cols, rows, mode, model, provider_id, remote)


async def _create_session(
    target_id: str, cols: int, rows: int, mode: str = "login", model: Optional[str] = None,
    provider_id: Optional[str] = None, remote: Optional[dict] = None,
) -> AuthSession:
    """`target_id` is a harness id for login, setup, or install, or "ollama"
    for install, pull, or remove. Setup runs the Antigravity terminal.
    Pull and remove validate the required `model` before the API request. mode="unlock" ignores `target_id` for
    argv purposes (fixed `security unlock-keychain` command) — it is still
    used as the session's registry/prompt label. Raises AuthSessionError /
    NoLoginCommand."""
    if remote is not None:
        from . import peer_login, remote_squid
        if (mode != "login" or target_id not in peer_login.HARNESSES or provider_id is not None
                or model is not None or not isinstance(remote, dict)
                or not isinstance(remote.get("alias"), str) or not remote.get("destination")
                or remote_squid.aliases().get(remote["alias"], {}).get("destination") != remote["destination"]):
            raise AuthSessionError("Invalid or changed remote login target. Refresh the host in Settings.")
        session = AuthSession(uuid.uuid4().hex, target_id, 0, -1, f"remote login @{remote['alias']}")
        session.remote_input = asyncio.Queue(maxsize=256)
        _sessions[session.id] = session
        session.idle_task = asyncio.create_task(_idle_reaper(session))
        session.api_task = asyncio.create_task(peer_login.run(session, remote, cols, rows))
        return session
    credential_lock = None
    credential_account = None
    spawn_options = {}
    if mode == "setup" and target_id != "antigravity":
        raise AuthSessionError("AGY setup requires the Antigravity harness")
    if provider_id is not None and (
        mode not in {"login", "setup"} or target_id not in {"codex", "claudecode", "antigravity"}
    ):
        raise AuthSessionError("This auth operation does not support a dedicated provider")
    if mode in {"login", "setup"}:
        argv = _login_argv(target_id)
        env = _login_env(target_id)
        if mode == "setup":
            argv = [argv[0]]
            spawn_options["cwd"] = os.path.expanduser("~")
            env["TERM"] = "xterm-256color"
        if provider_id is not None:
            from . import codex_subscription
            from .providers import get_provider, require_provider
            from .runners import _apply_env_overrides
            try:
                provider = require_provider(provider_id)
                if not provider.dedicated_login or provider.subscription_harness != target_id:
                    raise ValueError(f"Provider {provider_id!r} does not use a dedicated login for this harness")
                home = codex_subscription.ensure_home(provider.id, target_id)
                argv[1:1] = codex_subscription.config_args(home, target_id)
                _apply_env_overrides(env, codex_subscription.environment(home, target_id))
                credential_lock = codex_subscription.lock(home, login=True)
                managed_claude = codex_subscription.uses_managed_claude_login(target_id)
                if target_id != "antigravity" and not managed_claude:
                    credential_account = await settled_thread_call(
                        codex_subscription.account_identity, home, target_id, allow_unidentified=True,
                    )
                current_provider = get_provider(provider_id)
                if (
                    current_provider is None or not current_provider.dedicated_login
                    or current_provider.subscription_harness != target_id
                ):
                    raise ValueError("Subscription provider changed before sign-in. Reopen sign-in.")
                if target_id == "antigravity":
                    # AGY may save credentials before exiting, even if the PTY
                    # is later cancelled. Retire the old generation before spawn.
                    codex_subscription.advance_generation(home)
                    codex_subscription.invalidate_provider(provider.id)
                    spawn_options["cwd"] = str(home)
            except asyncio.CancelledError:
                if credential_lock is not None:
                    credential_lock.close()
                raise
            except (OSError, ValueError) as exc:
                if credential_lock is not None:
                    credential_lock.close()
                raise AuthSessionError(str(exc)) from exc
            except BaseException:
                if credential_lock is not None:
                    credential_lock.close()
                raise
    elif mode == "install":
        argv = _install_argv(target_id)
        env = os.environ.copy()
    elif mode in ("pull", "remove"):
        if not model:
            raise AuthSessionError(f"mode={mode!r} requires a model")
        if len(model) > 200 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?", model):
            raise AuthSessionError(f"{model!r} is not a valid ollama model name")
        from .providers import PROVIDERS, _installed_ollama_models
        provider = PROVIDERS.get(target_id)
        if not provider:
            raise AuthSessionError(f"Unknown Ollama provider {target_id!r}")
        if mode == "remove":
            installed = await asyncio.to_thread(_installed_ollama_models, provider.base_url)
            if installed is None or model not in installed:
                raise AuthSessionError(f"{model!r} is not an installed ollama model")
        session_id = uuid.uuid4().hex
        session = AuthSession(session_id, target_id, 0, -1, f"Ollama API {mode} {model}")
        _sessions[session_id] = session
        session.api_task = asyncio.create_task(_run_ollama_api(session, provider, mode, model))
        return session
    elif mode == "unlock":
        argv = _unlock_argv()
        env = os.environ.copy()
    else:
        raise AuthSessionError(f"Unknown auth-session mode {mode!r}")

    spawn = asyncio.create_task(asyncio.to_thread(_spawn_pty, argv, env, cols, rows, **spawn_options))
    try:
        pid, master_fd = await asyncio.shield(spawn)
    except asyncio.CancelledError:
        # The worker can still fork after cancellation. Reap its child before
        # releasing the PTY and any dedicated profile lock.
        try:
            await settle(spawn)
            pid, master_fd = spawn.result()
            _signal_process_group(pid, signal.SIGKILL)
            try:
                await settled_thread_call(os.waitpid, pid, 0)
            finally:
                os.close(master_fd)
        finally:
            if credential_lock is not None:
                credential_lock.close()
        raise
    except BaseException:
        if credential_lock is not None:
            credential_lock.close()
        raise
    os.set_blocking(master_fd, False)

    session_id = uuid.uuid4().hex
    session = AuthSession(session_id, target_id, pid, master_fd, shlex.join(argv))
    if credential_lock is not None:
        session.credential_lock = credential_lock
        session.credential_provider = provider_id
        session.credential_account = credential_account
    _sessions[session_id] = session

    if target_id == "antigravity" and mode in {"login", "setup"}:
        log.info("AGY auth session: mode=%s profile=%s", mode, provider_id or "host")

    prompt = f"{mode}: {target_id}" + (f" {model}" if model else "")
    _register_proc(
        pid, backend=target_id, topic=_AUTH_SESSION_TOPIC, agent=target_id,
        adhoc=True, prompt=prompt,
    )

    loop = asyncio.get_event_loop()

    def _on_readable() -> None:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            loop.remove_reader(master_fd)
            asyncio.create_task(_finalize(session))
            return
        session.touch()
        session.broadcast(chunk)

    loop.add_reader(master_fd, _on_readable)
    session.idle_task = asyncio.create_task(_idle_reaper(session))
    return session



# How long an exited session stays in _sessions before being dropped.
# cancel_session() (explicit user Cancel/Close) still removes it immediately —
# this is only for a client that never calls back after the process exits on
# its own (tab closed, network dropped, login finished and the exit event was
# missed), so a still-open tab can reconnect and see the final output/exit
# code instead of a 404 for a session that technically finished a moment ago.
_POST_EXIT_RETENTION_SECONDS = 120


async def _finalize(session: AuthSession) -> None:
    """Reap the child once its PTY slave closes (process exited)."""
    try:
        _, status = await asyncio.to_thread(os.waitpid, session.pid, 0)
        returncode = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1
    except ChildProcessError:
        returncode = -1
    session.child_reaped = True
    _deregister_proc(session.pid)
    if session.credential_lock is not None:
        from . import codex_subscription
        try:
            if codex_subscription.uses_managed_claude_login(session.harness_id):
                if returncode == 0:
                    home = codex_subscription.ensure_home(session.credential_provider, session.harness_id)
                    if await settled_thread_call(codex_subscription.complete_managed_claude_login, home):
                        codex_subscription.invalidate_provider(session.credential_provider)
                    else:
                        session.broadcast(b"\r\nNo verified subscription login was saved for this provider.\r\n")
                        returncode = -1
            elif session.harness_id != "antigravity":
                home = None
                try:
                    home = codex_subscription.ensure_home(session.credential_provider, session.harness_id)
                    account = await settled_thread_call(codex_subscription.account_identity, home, session.harness_id)
                except (ValueError, OSError):
                    account = None
                    returncode = -1
                if account != session.credential_account or not codex_subscription.account_verified(account):
                    if home is not None:
                        codex_subscription.advance_generation(home)
                    codex_subscription.invalidate_provider(session.credential_provider)
                if account is None and returncode == 0:
                    session.broadcast(b"\r\nNo verified subscription login was saved for this provider.\r\n")
                    returncode = -1
        except Exception:
            log.exception("Could not finalize subscription provider sign-in")
            returncode = -1
        finally:
            session.credential_lock.close()
    session.mark_exited(returncode)
    try:
        os.close(session.master_fd)
    except OSError:
        pass
    if session.idle_task:
        session.idle_task.cancel()
    schedule_expiry(session.id)


def schedule_expiry(session_id):
    task = asyncio.create_task(_expire_session(session_id))
    _expiry_tasks.add(task)
    task.add_done_callback(_expiry_tasks.discard)


async def _expire_session(session_id: str) -> None:
    await asyncio.sleep(_POST_EXIT_RETENTION_SECONDS)
    _sessions.pop(session_id, None)


async def _idle_reaper(session: AuthSession) -> None:
    try:
        while session.state == "running":
            await asyncio.sleep(30)
            if session.state != "running":
                return
            if time.monotonic() - session.last_activity > AUTH_SESSION_IDLE_TIMEOUT_SECONDS:
                await cancel_session(session.id)
                return
    except asyncio.CancelledError:
        pass


async def stream_events(session: AuthSession) -> AsyncGenerator[bytes, None]:
    """Replay the buffer, then yield live chunks until the session ends.

    The queue is registered before the buffer is snapshotted, and nothing
    awaits between those two lines — broadcast() runs synchronously on the
    event loop (it's called from a non-async reader callback), so there is
    no point where it can interleave between them. That ordering matters:
    doing it the other way (snapshot, *then* yield, *then* register) leaves
    a real gap at the `yield` — the generator can stay suspended there for
    however long the SSE response takes to flush that chunk to the network,
    during which any PTY output (e.g. the OAuth URL/device code the buffer
    exists to protect) would be broadcast to no one and lost.
    """
    q: asyncio.Queue = asyncio.Queue()
    session.listeners.append(q)
    try:
        snapshot = bytes(session.buffer)
        if snapshot:
            yield snapshot
        if session.state == "exited":
            return
        while True:
            chunk = await q.get()
            if chunk is None:
                return
            yield chunk
    finally:
        try:
            session.listeners.remove(q)
        except ValueError:
            pass


def attach_listener(session: AuthSession) -> asyncio.Queue:
    """Register a fresh output queue and prime it with the ring buffer.

    Appends the queue to session.listeners, then snapshots the buffer with NO
    await in between (broadcast runs synchronously on the loop from the reader
    callback, so nothing can interleave) — same ordering guarantee as
    stream_events. If the session already exited, also enqueue the done
    sentinel so the caller emits auth.done immediately.
    """
    q: asyncio.Queue = asyncio.Queue()
    session.listeners.append(q)
    snapshot = bytes(session.buffer)
    if snapshot:
        q.put_nowait(snapshot)
    if session.state == "exited":
        q.put_nowait(None)
    return q


def write_input(session: AuthSession, data: bytes) -> None:
    if session.state != "running":
        raise AuthSessionError("session is not running")
    session.touch()
    if session.remote_input is not None:
        try:
            session.remote_input.put_nowait(data)
        except asyncio.QueueFull:
            raise AuthSessionError("Remote login terminal busy") from None
        return
    if session.api_task:
        return
    try:
        os.write(session.master_fd, data)
    except OSError as exc:
        raise AuthSessionError(f"failed to write input: {exc}") from exc


def resize(session: AuthSession, cols: int, rows: int) -> None:
    if session.state != "running":
        return
    # Resizes are the same class of "still here" signal as input — a client
    # dragging a window or rotating a device sends only resizes, never input,
    # so without this the idle reaper could kill a live session mid-use.
    session.touch()
    if session.remote_input is not None:
        if not session.remote_input.full():
            session.remote_input.put_nowait(json.dumps(dict(cols=cols, rows=rows)))
        return
    if session.api_task:
        return
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(session.master_fd, termios.TIOCSWINSZ, winsize)


async def cancel_session(session_id: str) -> bool:
    session = _sessions.get(session_id)
    if not session:
        return False
    if session.state == "running":
        if session.api_task:
            session.api_task.cancel()
            await asyncio.gather(session.api_task, return_exceptions=True)
            # Cancellation may precede the relay coroutine's first instruction.
            if session.remote_input is not None and session.state == "running":
                session.mark_exited(-1)
                session.idle_task.cancel()
            _sessions.pop(session_id, None)
            return True
        if not session.child_reaped:
            _signal_process_group(session.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(session._closed.wait(), timeout=3)
        except asyncio.TimeoutError:
            if not session.child_reaped:
                _signal_process_group(session.pid, signal.SIGKILL)
            try:
                await asyncio.wait_for(session._closed.wait(), timeout=3)
            except asyncio.TimeoutError:
                return False
    _sessions.pop(session_id, None)
    return True
