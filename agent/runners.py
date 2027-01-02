"""
runners.py — spawn claude or codex CLI and stream their output.

Yields text strings for content chunks, and a single dict {"_stats": {...}}
as the last item when usage data is available (claude only).
"""

import asyncio
import base64
from contextlib import aclosing
import json
import logging
import os
from pathlib import Path
import random
import re
import signal
import subprocess
import tempfile
import time
from typing import AsyncGenerator, Callable, List, Optional, Union

from . import config, sandbox_home
from . import github_auth
from .config import CLAUDE_PATH, CODEX_PATH, COPILOT_PATH, CURSOR_PATH, AGY_PATH, OPENCODE_PATH, PI_PATH, FIRST_BYTE_TIMEOUT, RESPONSE_TIMEOUT, NATIVE_SHELL_TIMEOUT, NATIVE_SHELL_SPOOL_DIR, PROXY_ENV

log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Process registry
# ---------------------------------------------------------------------------

_proc_registry: dict[int, dict] = {}
_process_change_listener: Optional[Callable[[list[dict]], None]] = None


def set_process_change_listener(listener: Optional[Callable[[list[dict]], None]]) -> None:
    global _process_change_listener
    _process_change_listener = listener


def _notify_process_changed() -> None:
    if _process_change_listener:
        _process_change_listener(list_active_procs())


def _register_proc(pid: int, backend: str, topic: str, agent: str,
                   adhoc: bool = False, msg_id: Optional[int] = None,
                   prompt: str = "", state: str = "running") -> None:
    preview = (prompt[:80] + "…") if len(prompt) > 80 else prompt
    now = time.monotonic()
    _proc_registry[pid] = {
        "pid": pid,
        "backend": backend,
        "topic": topic,
        "agent": agent,
        "adhoc": adhoc,
        "msg_id": msg_id,
        "prompt_preview": preview,
        "state": state,
        "started_at": now,
        "state_since": now,
        "started_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    _notify_process_changed()


def _deregister_proc(pid: int) -> None:
    if _proc_registry.pop(pid, None) is not None:
        _notify_process_changed()


def _update_proc(pid: int, **updates) -> None:
    if pid in _proc_registry:
        if "state" in updates and updates["state"] != _proc_registry[pid].get("state"):
            updates.setdefault("state_since", time.monotonic())
        _proc_registry[pid].update(updates)
        _notify_process_changed()


def _signal_process_group(pid: int, sig: signal.Signals) -> bool:
    """Signal the CLI process group; fall back to the parent PID if needed."""
    try:
        group = os.getpgid(pid)
        if group != os.getpgrp():
            os.killpg(group, sig)
            return True
    except (ProcessLookupError, PermissionError):
        pass
    try:
        os.kill(pid, sig)
        return True
    except (ProcessLookupError, PermissionError):
        return False


def kill_procs_by_topic(topic: str, agent: Optional[str] = None,
                        adhoc: Optional[bool] = None, lifo: bool = False) -> int:
    """Send SIGTERM to subprocesses matching topic + optional agent/adhoc filters.

    lifo=True: kill only the most recently started matching process (for adhoc stop).
    lifo=False: kill all matching processes.
    """
    matching = [
        (pid, info) for pid, info in list(_proc_registry.items())
        if info.get("topic") == topic
        and (agent is None or info.get("agent") == agent)
        and (adhoc is None or bool(info.get("adhoc")) == adhoc)
    ]
    if not matching:
        return 0
    if lifo:
        matching = [max(matching, key=lambda x: x[1]["started_at"])]
    killed = 0
    for pid, _ in matching:
        _deregister_proc(pid)  # remove immediately so a second LIFO call skips it
        if _signal_process_group(pid, signal.SIGTERM):
            killed += 1
    return killed


def active_msg_ids_by_topic(topic: str, agent: Optional[str] = None,
                            adhoc: Optional[bool] = None, lifo: bool = False) -> list[int]:
    matching = [
        info for _pid, info in list(_proc_registry.items())
        if info.get("topic") == topic
        and (agent is None or info.get("agent") == agent)
        and (adhoc is None or bool(info.get("adhoc")) == adhoc)
        and info.get("msg_id") is not None
    ]
    if not matching:
        return []
    if lifo:
        matching = [max(matching, key=lambda info: info["started_at"])]
    return [int(info["msg_id"]) for info in matching]


def kill_proc_by_msg_id(msg_id: int) -> int:
    """Send SIGTERM; return 1 on success, retaining failed signals for retry."""
    for pid, info in list(_proc_registry.items()):
        if info.get("msg_id") == msg_id:
            if _signal_process_group(pid, signal.SIGTERM):
                _deregister_proc(pid)
                return 1
            return 0
    return 0


def kill_all_procs() -> int:
    """Send SIGTERM to all tracked subprocesses. Returns kill count."""
    killed = 0
    for pid in list(_proc_registry):
        if _signal_process_group(pid, signal.SIGTERM):
            if _proc_registry.get(pid, {}).get("backend") == "shell":
                _deregister_proc(pid)
            killed += 1
    return killed


def get_active_agent_for_topic(topic: str) -> Optional[str]:
    """Return the agent of an active non-adhoc process for the topic, or None."""
    for info in _proc_registry.values():
        if info.get("topic") == topic and not info.get("adhoc"):
            return info.get("agent")
    return None


def get_active_msg_ids() -> set[int]:
    """Return msg_ids of all processes currently in the registry (adhoc and non-adhoc)."""
    return {
        info["msg_id"]
        for info in _proc_registry.values()
        if info.get("msg_id") is not None
    }


def list_active_procs() -> list[dict]:
    now = time.monotonic()
    return [
        {
            **info,
            "duration_s": round(now - info["started_at"], 1),
            "state_duration_s": round(now - info.get("state_since", info["started_at"]), 1),
        }
        for info in list(_proc_registry.values())
    ]


class CLINotFoundError(RuntimeError):
    pass


class CLIError(RuntimeError):
    pass


_BACKGROUND_SHELL_RE = re.compile(
    r"(?:^|[;&|]\s*)(?:nohup|disown)\b|(?<![>&])&(?![>&])|\b(?:setsid|daemonize)\b"
)
# Configurable via agent.shell_timeout in squid.yaml (ADR-0038 prior-art
# note: OpenCode defaults to 2 min and lets the caller override per call;
# Pi has no default at all and relies purely on human cancellation). We keep
# a fixed default here and let config raise or lower it.
NATIVE_SHELL_MAX_RUNTIME_S = NATIVE_SHELL_TIMEOUT
NATIVE_SHELL_MAX_OUTPUT_LINES = 64
NATIVE_SHELL_MAX_OUTPUT_BYTES = 256 * 1024
# Once the display cap above is hit, output keeps streaming to a spool file
# on disk instead of killing the process (matches pi/OpenCode: only the
# display truncates, not execution). This bounds that file's size.
NATIVE_SHELL_MAX_SPOOL_BYTES = 10 * 1024 * 1024
# Retention for accumulated spool files, checked whenever a new one is
# opened. /tmp reclamation timing is platform-dependent, so a long-running
# server with many large truncated commands could otherwise accumulate
# spool files indefinitely.
NATIVE_SHELL_SPOOL_MAX_FILES = 200
NATIVE_SHELL_SPOOL_MAX_TOTAL_BYTES = 500 * 1024 * 1024

# Paths of spool files currently open for writing by an in-flight command.
# The sweep below must never remove one of these: concurrent native commands
# (different topics/agents run in parallel) share this directory, and
# unlinking a file a writer still holds open would silently break the path
# already advertised to that other command's chat message, even though the
# writer itself keeps writing into the now-deleted inode without error.
_active_spool_paths: set[str] = set()


def _sweep_native_shell_spool_dir(*, reserve_files: int = 0, reserve_bytes: int = 0) -> None:
    """Delete oldest inactive spool files until under the count/size
    retention caps, reserving room for a file about to be created so the
    caps hold after that file is added too."""
    try:
        entries = []
        total_files = 0
        total_bytes = 0
        with os.scandir(NATIVE_SHELL_SPOOL_DIR) as it:
            for entry in it:
                if not entry.is_file() or not entry.name.startswith("squid-shell-"):
                    continue
                try:
                    stat = entry.stat()
                except OSError:
                    continue
                total_files += 1
                total_bytes += stat.st_size
                if entry.path in _active_spool_paths:
                    continue
                entries.append((stat.st_mtime, stat.st_size, entry.path))
    except FileNotFoundError:
        return
    entries.sort()  # oldest mtime first
    max_files = NATIVE_SHELL_SPOOL_MAX_FILES - reserve_files
    max_bytes = NATIVE_SHELL_SPOOL_MAX_TOTAL_BYTES - reserve_bytes
    while entries and (total_files > max_files or total_bytes > max_bytes):
        _, size, path = entries.pop(0)
        try:
            os.remove(path)
        except OSError:
            continue
        total_files -= 1
        total_bytes -= size


def validate_native_shell_command(command: str) -> None:
    """Reject common detach forms; this is a lifecycle guard, not a sandbox."""
    if not command.strip():
        raise CLIError("Shell command is empty after the leading !")
    if _BACKGROUND_SHELL_RE.search(command):
        raise CLIError(
            "Background or detached commands are not supported. Run the process "
            "in the foreground so Squid can stop it and capture its complete output."
        )


async def run_native_shell(
    command: str, *, cwd: str, topic: str, agent: str = "",
    msg_id: Optional[int] = None,
    pinned_contents: Optional[list[str]] = None,
    attached_paths: Optional[list[str]] = None,
    topic_memory: Optional[str] = None,
    **_kwargs,
) -> AsyncGenerator[str, None]:
    """Stream plain text to chat while retaining raw bytes for the spool."""
    from .shell_terminal import ShellText
    display = ShellText()
    terminal = None
    owner = _kwargs.get("shell_owner")
    mode = re.match(r"^--(interactive|no-input)(?:\s+|$)", command)
    if mode:
        command = command[mode.end():]
    from .topic_env import Capture, store
    env_owner = _kwargs.get("env_owner")
    key = (env_owner, topic)
    if command.strip() == "env-reset":
        if not env_owner:
            raise CLIError("Environment reset requires a direct local browser turn")
        store.reset(key)
        yield "Topic environment cleared.\n"
        return
    if not mode or mode[1] == "interactive":
        if owner and msg_id:
            from .shell_terminal import Terminal
            terminal = Terminal(msg_id, owner)
        elif mode:
            raise CLIError("Interactive commands require a signed-in browser session")
    validate_native_shell_command(command)
    shell = os.environ.get("SHELL") or "/bin/sh"
    started = time.monotonic()
    context_dir = tempfile.TemporaryDirectory(prefix="squid-shell-context-")
    backend_env = _kwargs.get("backend_env")
    context_env = _child_env(backend_env)
    generation = store.generation(key) if env_owner else None
    pinned_contents = pinned_contents or []
    attached_paths = attached_paths or []
    context_env["SQUID_PINNED_COUNT"] = str(len(pinned_contents))
    context_env["SQUID_ATTACHED_COUNT"] = str(len(attached_paths))
    for index, content in enumerate(pinned_contents, 1):
        path = Path(context_dir.name) / f"pinned-{index}.txt"
        path.write_text(content, encoding="utf-8")
        path.chmod(0o600)
        context_env[f"SQUID_PINNED_{index}"] = str(path)
    for index, path in enumerate(attached_paths, 1):
        context_env[f"SQUID_ATTACHED_{index}"] = str(Path(path).expanduser().resolve())
    if topic_memory is not None:
        memory_path = Path(context_dir.name) / "topic-memory.md"
        memory_path.write_text(topic_memory, encoding="utf-8")
        memory_path.chmod(0o600)
        context_env["SQUID_TOPIC_MEMORY"] = str(memory_path)
    await asyncio.to_thread(github_auth.configure, context_env, topic)
    setup = ""
    if "SQUID_GH_ACCOUNT" in context_env:
        # Login profiles can replace PATH after the runner sets it.
        context_env["SQUID_GH_BIN"] = str(github_auth.BIN)
        setup = 'export PATH="$SQUID_GH_BIN:$PATH"\n'
    capture = Capture() if env_owner and Path(shell).name in {"bash", "sh", "dash", "zsh"} else None
    script = command
    try:
        if capture:
            try:
                script = await capture.wrap(context_dir.name, command)
            except OSError:
                capture.close()
                capture = None
        if env_owner:
            overrides = store.current_values(key, generation)
            if overrides:
                _apply_topic_exports(context_env, overrides, backend_env)
        if terminal:
            proc = await terminal.start(shell, "-lc", setup + script, cwd=cwd, env=context_env)
        else:
            proc = await asyncio.create_subprocess_exec(
                shell, "-lc", setup + script,
                cwd=cwd, env=context_env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                preexec_fn=os.setpgrp,
            )
    except BaseException:
        if capture:
            capture.close()
        context_dir.cleanup()
        raise
    _register_proc(
        proc.pid, backend="shell", topic=topic, agent=agent,
        msg_id=msg_id, prompt=command,
    )
    timeout = NATIVE_SHELL_MAX_RUNTIME_S
    deadline = asyncio.get_running_loop().time() + timeout
    output_bytes = 0
    output_lines = 0
    truncated = False
    spool_path: Optional[str] = None
    spool_file = None
    spool_bytes = 0
    spool_capped = False
    # Everything read so far, before truncation starts. Bounded by
    # NATIVE_SHELL_MAX_OUTPUT_BYTES (~256KB) since this only accumulates
    # while still under the display cap. Backfilled into the spool file the
    # moment truncation starts, so that file holds the command's actual full
    # output rather than just what came after the display cutoff.
    raw_buffer = bytearray()

    def timeout_notice() -> str:
        if terminal and terminal.allowance():
            return f"\n[command stopped after {timeout}s of runtime plus up to {terminal.allowance():.0f}s for input]\n"
        return (
            f"\n[command stopped after {timeout}s — if this wasn't expected to "
            "finish quickly and isn't waiting on interactive input, rerun with "
            "a longer timeout]\n"
        )

    async def open_spool() -> None:
        nonlocal spool_path, spool_file
        os.makedirs(NATIVE_SHELL_SPOOL_DIR, exist_ok=True)
        await asyncio.to_thread(
            _sweep_native_shell_spool_dir,
            reserve_files=1,
            reserve_bytes=NATIVE_SHELL_MAX_SPOOL_BYTES,
        )
        fd, spool_path = tempfile.mkstemp(dir=NATIVE_SHELL_SPOOL_DIR, prefix="squid-shell-", suffix=".log")
        spool_file = os.fdopen(fd, "wb")
        _active_spool_paths.add(spool_path)

    async def spool_write(data: bytes) -> None:
        """Append to the spool file, opening it lazily. Honors the total
        spool-size ceiling and flags spool_capped instead of silently
        dropping bytes without a trace."""
        nonlocal spool_bytes, spool_capped
        if not data or spool_capped:
            return
        if spool_file is None:
            await open_spool()
        room = NATIVE_SHELL_MAX_SPOOL_BYTES - spool_bytes
        if len(data) > room:
            data = data[:room]
            spool_capped = True
        if data:
            spool_file.write(data)
            spool_bytes += len(data)

    def spool_footer() -> str:
        if not spool_path:
            return ""
        if spool_capped:
            return (
                f"\n[output saved to: {spool_path} "
                f"(truncated at {NATIVE_SHELL_MAX_SPOOL_BYTES} bytes — command "
                "produced more)]\n"
            )
        return f"\n[full output saved to: {spool_path}]\n"

    async def stop_proc() -> None:
        if terminal:
            terminal.close()
        async def drain_and_wait():
            if proc.stdout:
                while chunk := await proc.stdout.read(65536):
                    if truncated:
                        await spool_write(chunk)
            await proc.wait()

        _signal_process_group(proc.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(drain_and_wait(), timeout=2)
        except asyncio.TimeoutError:
            if terminal:
                _signal_process_group(proc.pid, signal.SIGKILL)
            else:
                # setpgrp made the shell the group leader. Its children can
                # still hold stdout after the leader exits and getpgid fails.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                await asyncio.wait_for(drain_and_wait(), timeout=2)
            except asyncio.TimeoutError:
                # A detached descendant may still own a copy of the pipe.
                if proc.returncode is None:
                    raise

    try:
        while True:
            extra = terminal.allowance() if terminal else 0
            remaining = deadline + extra - asyncio.get_running_loop().time()
            try:
                if remaining <= 0:
                    raise asyncio.TimeoutError
                read = terminal.read(65536, allowance=extra) if terminal else proc.stdout.read(65536)
                chunk = await asyncio.wait_for(read, timeout=remaining)
                if terminal:
                    terminal.resume()
                    if chunk is None:
                        continue
                    if chunk and not truncated:
                        terminal.observe(chunk)
                if not chunk:
                    if terminal:
                        terminal.close()
                    # Closing the terminal doesn't guarantee that the process exited.
                    remaining = deadline + (terminal.paused if terminal else 0) - asyncio.get_running_loop().time()
                    returncode = await asyncio.wait_for(proc.wait(), max(0, remaining))
                    break
            except asyncio.TimeoutError:
                await stop_proc()
                elapsed = time.monotonic() - started
                if not truncated and (tail := display.feed(final=True)):
                    yield tail
                yield timeout_notice()
                if spool_path:
                    yield spool_footer()
                yield f"\n[exit {proc.returncode} · {elapsed:.2f}s · cwd: {cwd}]\n"
                return
            if truncated:
                # Display cap already hit — keep the process running and spool
                # further output to disk instead of showing or discarding it
                # (matches pi/OpenCode: only the display truncates, not
                # execution). Once the spool itself is full, further output
                # is discarded but the process is still left running — the
                # spool ceiling bounds disk usage, not the command's
                # lifetime. Only the real timeout or natural exit stops it
                # from here.
                await spool_write(chunk)
                continue

            raw_buffer.extend(chunk)
            lines_left = NATIVE_SHELL_MAX_OUTPUT_LINES - output_lines
            newline_positions = [i for i, byte in enumerate(chunk) if byte == 10]
            line_cutoff = None
            if lines_left <= 0:
                line_cutoff = 0
            elif len(newline_positions) > lines_left:
                line_cutoff = newline_positions[lines_left - 1] + 1
            elif len(newline_positions) == lines_left and newline_positions[-1] + 1 < len(chunk):
                line_cutoff = newline_positions[-1] + 1
            remaining_bytes = NATIVE_SHELL_MAX_OUTPUT_BYTES - output_bytes
            byte_cutoff = max(0, remaining_bytes) if len(chunk) > remaining_bytes else None
            if line_cutoff is not None or byte_cutoff is not None:
                stopped_by_lines = line_cutoff is not None and (
                    byte_cutoff is None or line_cutoff <= byte_cutoff
                )
                cutoff = line_cutoff if stopped_by_lines else byte_cutoff
                if text := display.feed(chunk[:cutoff], final=True):
                    yield text
                truncated = True
                if stopped_by_lines:
                    reason = f"output exceeded {NATIVE_SHELL_MAX_OUTPUT_LINES} lines"
                else:
                    reason = f"{NATIVE_SHELL_MAX_OUTPUT_BYTES} byte output limit"
                yield (
                    f"\n[display stopped: {reason} — command keeps running; "
                    "output will be saved to disk]\n"
                )
                await spool_write(bytes(raw_buffer))
                raw_buffer = bytearray()
                continue
            output_lines += len(newline_positions)
            output_bytes += len(chunk)
            if text := display.feed(chunk):
                yield text
        if not truncated and (tail := display.feed(final=True)):
            yield tail
        elapsed = time.monotonic() - started
        if env_owner and returncode == 0:
            saved = (capture and proc.pid in _proc_registry
                     and not (terminal and terminal.interrupted)
                     and len(capture.frames) == 2
                     and store.commit(key, generation, *capture.frames))
            if capture:
                capture.close()
            if not saved:
                yield "\n[exports were not saved]\n"
        if truncated:
            yield spool_footer()
        footer = f"\n[exit {returncode} · {elapsed:.2f}s · cwd: {cwd}]\n"
        yield footer
        if returncode:
            raise CLIError(f"Shell command exited with status {returncode}")
    finally:
        if capture:
            capture.close()
        if terminal:
            terminal.close()
        if proc.returncode is None:
            await stop_proc()
        context_dir.cleanup()
        if spool_file:
            spool_file.close()
        if spool_path:
            _active_spool_paths.discard(spool_path)
        _deregister_proc(proc.pid)


class CLIAuthRequired(CLIError):
    """A CLIError whose root cause is a missing/expired login for `harness_id`.

    Raised per harness (ADR-0035) since each CLI fails differently on missing
    auth — there is no shared detector. Subclasses CLIError so existing
    `except CLIError` handling keeps working unchanged; callers that want to
    offer the in-app auth-session flow can additionally catch this specific
    type and read `harness_id`.
    """

    def __init__(self, harness_id: str, message: str):
        super().__init__(message)
        self.harness_id = harness_id


# Substrings observed in each harness's own failure output when the CLI
# isn't logged in (or the token expired), gathered by actually running each
# CLI unauthenticated rather than guessing at error text:
#   - codex: an {"type":"error"} event whose message is the 401 the CLI got
#     back from api.openai.com while reconnecting.
#   - cursor: a plain "Error: Authentication required. ..." line on stderr,
#     which surfaces through _stream_lines' generic non-zero-exit CLIError.
# opencode has no equivalent reliable text — its failures come back as an
# opaque {"name":"UnknownError","message":"Unexpected server error..."}
# regardless of cause — so it isn't handled by text matching here; see
# `_opencode_auth_required` below, which checks `opencode auth list` instead.
_CODEX_AUTH_MARKERS = ("401 Unauthorized", "Missing bearer or basic authentication")
_CURSOR_AUTH_MARKER = "Authentication required"


def _codex_auth_message(message: str) -> bool:
    return all(marker in message for marker in _CODEX_AUTH_MARKERS)


_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_OPENCODE_CREDENTIAL_COUNT_RE = re.compile(r"(\d+)\s+credentials?")


def _claude_auth_result(text: str) -> bool:
    # Anchored to the start of the (ANSI-stripped) text, not a bare substring
    # check: the banner is short and always leads, but a normal answer can
    # legitimately *mention* "Not logged in" and "/login" while discussing
    # something else entirely, and that must not be misdetected as the CLI's
    # own auth-failure banner.
    normalized = _ANSI_RE.sub("", text or "").strip()
    return (
        normalized.startswith("Not logged in") and "/login" in normalized
    ) or normalized.startswith(
        "Failed to authenticate: OAuth session expired and could not be refreshed"
    )


async def _opencode_auth_required() -> bool:
    """Heuristic for opencode: its own run failures come back as an opaque
    {"name":"UnknownError", ...} regardless of cause (verified empirically —
    even a provider needing a plain env var and one needing `opencode auth
    login` produce the identical generic error), so there's no reliable
    substring to match in the failure itself. Instead, proactively ask
    opencode's own credential store how many providers it has logged in —
    zero is a reasonable signal that `opencode auth login` is the fix.
    False on any error from the check itself, since this only gates whether
    to offer the auth-session flow, not whether the original error surfaces.
    """
    if not OPENCODE_PATH:
        return False
    try:
        proc = await asyncio.create_subprocess_exec(
            OPENCODE_PATH, "auth", "list",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
    except Exception:
        return False
    text = _ANSI_RE.sub("", out.decode(errors="replace"))
    match = _OPENCODE_CREDENTIAL_COUNT_RE.search(text)
    return bool(match) and int(match.group(1)) == 0


def _claude_child_env(backend_id: str, backend_env: Optional[dict]) -> dict:
    env_for_claude = dict(backend_env) if backend_env else {}
    if backend_id == "claudecode":
        # Claude Code owns its OAuth credentials and refresh lifecycle. Inherited
        # API/gateway variables take precedence over its claude.ai login, so remove
        # them only for the native harness+provider. Gateway providers such as
        # deepseek keep their explicitly resolved child-process environment.
        for name in (
            "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL",
            "SQUID_NATIVE_CLAUDE_TOKEN",
        ):
            env_for_claude.setdefault(name, None)
    return env_for_claude


def _apply_env_overrides(env: dict, overrides: Optional[dict]) -> None:
    """Merge overrides into env in place. A None value pops the key instead
    of setting it literally -- subprocess env dicts can't hold None, only
    str/bytes (see sandbox_home.home_override_env's XDG-clearing contract)."""
    if not overrides:
        return
    for name, value in overrides.items():
        if value is None:
            env.pop(name, None)
        else:
            env[name] = value


def _apply_topic_exports(env, overrides, *managed):
    # Apply after async setup. Explicit removals are protected too. GitHub
    # routing and turn controls use names excluded by topic_env.eligible.
    for name, value in overrides.items():
        if name not in (PROXY_ENV or {}) and not any(layer and name in layer for layer in managed):
            env[name] = value


def _child_env(extra_env: Optional[dict] = None) -> dict:
    env = os.environ.copy()
    if config.linux_desktop_enabled():
        env["DISPLAY"] = ":1"
        env.pop("WAYLAND_DISPLAY", None)
        # Provider-specific HOME overrides must still reach the X session.
        env.setdefault("XAUTHORITY", str(Path.home() / ".Xauthority"))
    for name in ("SQUID_WATCH_CONTROL_TOKEN", "SQUID_INTERNAL_WATCH_CONTROL_DIGEST", "SQUID_TURN_TOKEN", "SQUID_CONTINUE_TOKEN", "SQUID_HISTORY_TOKEN", "SQUID_API_URL"):
        env.pop(name, None)
    if PROXY_ENV:
        env.update(PROXY_ENV)
    _apply_env_overrides(env, extra_env)
    return env


def _claude_replayed_user_content(event: dict) -> Optional[str]:
    if event.get("type") != "user" or not event.get("isReplay"):
        return None
    message = event.get("message")
    if not isinstance(message, dict) or message.get("role") != "user":
        return None
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
        if parts:
            return "".join(parts)
    return None


def _xmlish_tag_value(text: str, tag: str) -> Optional[str]:
    start = f"<{tag}>"
    end = f"</{tag}>"
    i = text.find(start)
    if i < 0:
        return None
    i += len(start)
    j = text.find(end, i)
    if j < 0:
        return None
    return text[i:j]


def _claude_task_notification_tool_use_id(content: Optional[str]) -> Optional[str]:
    if not content or not content.lstrip().startswith("<task-notification>"):
        return None
    return _xmlish_tag_value(content, "tool-use-id")


def _claude_event_task_notification_tool_use_id(event: dict) -> Optional[str]:
    tool_use_id = _claude_task_notification_tool_use_id(_claude_replayed_user_content(event))
    if tool_use_id:
        return tool_use_id
    if event.get("type") == "queue-operation":
        content = event.get("content")
        if isinstance(content, str):
            return _claude_task_notification_tool_use_id(content)
    return None


class _ClaudeStreamParser:
    def __init__(self, history: Optional[List[dict]], emit_init_diag: bool = False):
        self.history = history
        self.emit_init_diag = emit_init_diag
        self.session_id: Optional[str] = None
        self.tool_blocks: dict[int, dict] = {}
        self.emitted_tool_ids: set[str] = set()
        self.done = False
        self.done_from_assistant_text = False

    def _stats_chunk(self, event: dict) -> dict:
        message = event.get("message")
        usage = event.get("usage", {})
        if not usage and isinstance(message, dict):
            usage = message.get("usage", {})
        return {
            "_stats": {
                "session_id": self.session_id or event.get("session_id"),
                "model": event.get("model"),
                "input_tokens": usage.get("input_tokens", 0),
                "output_tokens": usage.get("output_tokens", 0),
                "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
                "cache_write_tokens": usage.get("cache_creation_input_tokens", 0),
                "history_input_tokens": _estimate_history_tokens(self.history),
                "cost_usd": event.get("total_cost_usd"),
                "duration_ms": event.get("duration_ms"),
            }
        }

    def feed_line(self, line: str) -> list[Union[str, dict]]:
        if not line:
            return []
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            return []

        chunks: list[Union[str, dict]] = []
        t = event.get("type")

        if t == "system":
            self.session_id = event.get("session_id")

        elif t == "assistant":
            message = event.get("message", {})
            content = message.get("content", []) if isinstance(message, dict) else []
            stop_reason = message.get("stop_reason") if isinstance(message, dict) else None
            text_parts: list[str] = []
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    block_type = block.get("type")
                    if block_type == "text":
                        text = block.get("text", "")
                        if text:
                            text_parts.append(text)
                    elif block_type == "tool_use":
                        tool_id = block.get("id")
                        if tool_id and tool_id in self.emitted_tool_ids:
                            # Already emitted via the granular stream_event path below;
                            # this consolidated "assistant" event repeats the same
                            # tool_use blocks and would otherwise duplicate the entry.
                            continue
                        name = block.get("name", "")
                        tool_input = block.get("input", {})
                        input_json = json.dumps(tool_input) if isinstance(tool_input, dict) else str(tool_input or "")
                        chunks.append({"_tool": _tool_data(name, input_json, tool_id)})

            text = "".join(text_parts)
            if text:
                if stop_reason == "end_turn":
                    chunks.append(text)
                else:
                    chunks.append({"_status": text})
            if stop_reason == "end_turn" and text:
                chunks.append(self._stats_chunk(event))
                self.done = True
                self.done_from_assistant_text = True

        elif t == "stream_event":
            inner = event.get("event", {})
            inner_type = inner.get("type", "")
            idx = inner.get("index", 0)

            if inner_type == "content_block_start":
                block = inner.get("content_block", {})
                if block.get("type") == "tool_use":
                    self.tool_blocks[idx] = {
                        "id": block.get("id", ""),
                        "name": block.get("name", ""),
                        "input_json": "",
                    }

            elif inner_type == "content_block_delta":
                delta = inner.get("delta", {})
                dtype = delta.get("type", "")
                if dtype == "text_delta":
                    text = delta.get("text", "")
                    if text:
                        # Claude can emit assistant text, continue with tool calls,
                        # and revise or replace that text before the turn completes.
                        # Keep these in-progress deltas in Squid's status bubble;
                        # the result event below is the completed response.
                        chunks.append({"_status": text})
                elif dtype == "input_json_delta" and idx in self.tool_blocks:
                    self.tool_blocks[idx]["input_json"] += delta.get("partial_json", "")

            elif inner_type == "content_block_stop" and idx in self.tool_blocks:
                block = self.tool_blocks.pop(idx)
                tool_id = block.get("id")
                if tool_id:
                    self.emitted_tool_ids.add(tool_id)
                chunks.append({"_tool": _tool_data(block["name"], block["input_json"], tool_id)})

        elif t == "result":
            subtype = event.get("subtype")
            final_text = event.get("result", "")
            # Check the structured error fields first -- `subtype` can lie.
            # Observed live: a revoked-token 401 came back as
            # {"is_error": true, "api_error_status": 401, "subtype": "success", ...},
            # which would otherwise skip the subtype-error branch below and let
            # the raw failure text through as if it were the assistant's answer.
            if event.get("is_error"):
                self.done = True
                if event.get("api_error_status") == 401 or _claude_auth_result(final_text):
                    raise CLIAuthRequired(
                        "claudecode",
                        "Claude auth failed (network down or token expired) — run: claude login",
                    )
                raise CLIError(final_text or f"Claude result: {subtype}")
            if subtype and subtype != "success":
                self.done = True
                raise CLIError(final_text or f"Claude result: {subtype}")
            if final_text:
                if _claude_auth_result(final_text):
                    raise CLIAuthRequired(
                        "claudecode",
                        "Claude auth failed (network down or token expired) — run: claude login",
                    )
                chunks.append(final_text)
            # ── Claude token semantics (verified via stream-json output, 2026-06) ──────────
            # The Anthropic API / Claude Code CLI splits input into THREE buckets:
            #
            #   input_tokens                → tiny uncacheable residual (~2–4 tokens).
            #   cache_creation_input_tokens → tokens written to the prompt cache this turn.
            #   cache_read_input_tokens     → tokens served from a previous cache entry.
            #
            # True total processed this turn = input + cache_creation + cache_read.
            #
            # Codex is the OPPOSITE: input_tokens = full total (cache already included);
            # cache_read_tokens is a subset breakdown. See run_codex() for that path.
            # ─────────────────────────────────────────────────────────────────────────────
            chunks.append(self._stats_chunk(event))
            self.done = True

        return chunks


def _attach_session(msg_id: Optional[int], session_id: Optional[str]) -> None:
    """Persist a harness-reported session id the moment it is known, so a turn
    that later fails or is cancelled still links back to its raw session log.

    COALESCE — never overwrites an already-attached id. Best-effort: a failure
    to attach must not fail the turn itself.
    """
    if not msg_id or not session_id:
        return
    from .stats_db import attach_assistant_session
    try:
        attach_assistant_session(msg_id, session_id)
    except Exception:
        log.warning("attach_assistant_session failed msg_id=%s", msg_id, exc_info=True)


def _session_attacher(msg_id: Optional[int]):
    """Bind msg_id once and return a callable that fires _attach_session at
    most one time per streamed turn. attach_assistant_session's own COALESCE
    already makes a repeat attach a safe no-op, so this guard exists purely
    to skip the redundant DB round-trip on every subsequent line/event a
    turn's session id keeps appearing on — the same 3-line
    `session_attached` flag was previously duplicated at each call site."""
    attached = False

    def attach(session_id: Optional[str]) -> None:
        nonlocal attached
        if attached or not session_id:
            return
        _attach_session(msg_id, session_id)
        attached = True

    return attach


async def _stream_lines(
    cmd: List[str],
    cwd: Optional[str] = None,
    *,
    backend: str = "",
    topic: str = "",
    agent: str = "",
    adhoc: bool = False,
    msg_id: Optional[int] = None,
    response_timeout: Optional[int] = None,
    prompt: str = "",
    prompt_preview: Optional[str] = None,
    extra_env: Optional[dict] = None,
    codex_home: Optional[Path] = None,
    codex_account: Optional[str] = None,
    subscription_revision: Optional[int] = None,
    env_owner: Optional[str] = None,
) -> AsyncGenerator[str, None]:
    """Run cmd and yield stdout line by line.

    Drains stderr concurrently to prevent the 64KB pipe buffer from filling
    and blocking the subprocess before it can write to stdout.
    """
    from .topic_env import store
    env = _child_env(extra_env)
    home_env = None
    guard = None
    if codex_home is not None:
        from . import codex_subscription
        home_env = codex_subscription.environment(codex_home, backend)
        _apply_env_overrides(env, home_env)
        guard = codex_subscription.lock(codex_home, login=False)
        try:
            if backend == "claudecode":
                from .watch_async import call as settled_thread_call
                current_account = await settled_thread_call(codex_subscription.account_identity, codex_home, backend)
            else:
                current_account = codex_subscription.account_identity(codex_home, backend)
            if (
                subscription_revision is not None
                and subscription_revision != codex_subscription.agent_revision(agent)
            ):
                raise CLIError("Subscription provider changed before launch. Resubmit the turn.")
            if not current_account:
                raise CLIAuthRequired(backend, "Sign in to this subscription provider.")
            if current_account != codex_account:
                raise CLIError("Subscription account changed before launch. Resubmit the turn.")
        except BaseException:
            guard.close()
            raise
    elif agent:
        home_env = sandbox_home.home_override_env(agent, backend)
        _apply_env_overrides(env, home_env)
    if topic:
        env["SQUID_TOPIC"] = topic
    if agent:
        env["SQUID_AGENT"] = agent
    if msg_id is not None:
        env["SQUID_MSG_ID"] = str(msg_id)

    try:
        await asyncio.to_thread(github_auth.configure, env, topic)
        if env_owner:
            _, overrides = store.snapshot((env_owner, topic))
            _apply_topic_exports(env, overrides, extra_env, home_env)
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            cwd=cwd,
            preexec_fn=os.setpgrp,  # new process group (killpg works) without new session (keychain stays accessible)
            limit=8 * 1024 * 1024,  # 8 MB — default 64 KB overflows on long Claude responses
        )
    except BaseException:
        if guard is not None:
            guard.close()
        raise

    assert proc.stdout is not None
    assert proc.stderr is not None
    pid = proc.pid
    _register_proc(pid, backend=backend, topic=topic, agent=agent, adhoc=adhoc, msg_id=msg_id, prompt=prompt_preview or prompt)

    # Drain stderr concurrently — prevents buffer-full deadlock if the
    # subprocess writes > 64KB of diagnostics before exiting.
    stderr_buf: list[bytes] = []

    async def _drain() -> None:
        try:
            while chunk := await proc.stderr.read(4096):
                stderr_buf.append(chunk)
        except Exception:
            pass

    drain_task = asyncio.create_task(_drain(), name=f"stderr-drain-{pid}")
    timeout = response_timeout if response_timeout is not None else RESPONSE_TIMEOUT
    deadline = asyncio.get_event_loop().time() + timeout
    first_byte = True
    stdout_exhausted = False

    try:
        while True:
            remaining = deadline - asyncio.get_event_loop().time()
            if remaining <= 0:
                proc.kill()
                raise CLIError("Response timeout exceeded")
            # FIRST_BYTE_TIMEOUT guards only the initial response; subsequent lines
            # use the full remaining deadline so agentic multi-turn runs aren't cut
            # off mid-stream while the CLI is processing a slow tool call.
            per_line = min(FIRST_BYTE_TIMEOUT if first_byte else remaining, remaining)
            try:
                line = await asyncio.wait_for(
                    proc.stdout.readline(),
                    timeout=per_line,
                )
            except asyncio.TimeoutError:
                proc.kill()
                raise CLIError("Timed out waiting for CLI response")
            if not line:
                stdout_exhausted = True
                break
            first_byte = False
            yield line.decode(errors="replace").rstrip("\n")
    finally:
        try:
            # Stop the CLI before releasing its credential lock.
            if (guard is not None or backend in {"codex", "claudecode"}) and not stdout_exhausted:
                if proc.returncode is None and not _signal_process_group(pid, signal.SIGKILL):
                    proc.kill()
            _deregister_proc(pid)
            try:
                await asyncio.wait_for(proc.wait(), timeout=30)
            except asyncio.TimeoutError:
                if not _signal_process_group(pid, signal.SIGKILL):
                    proc.kill()
                await proc.wait()
            # Wait for stderr drain to complete now that the process has exited;
            # cancel only if it somehow stalls.
            try:
                await asyncio.wait_for(drain_task, timeout=3)
            except Exception:
                drain_task.cancel()
        finally:
            if guard is not None:
                guard.close()

    if proc.returncode != 0:
        err = b"".join(stderr_buf).decode(errors="replace").strip()
        if backend == "cursor" and _CURSOR_AUTH_MARKER in err:
            raise CLIAuthRequired("cursor", err)
        if backend == "claudecode" and _claude_auth_result(err):
            raise CLIAuthRequired(
                "claudecode",
                "Claude auth failed (network down or token expired) — run: claude login",
            )
        raise CLIError(f"CLI exited {proc.returncode}: {err}")


def _build_prompt(prompt: str, history: Optional[List[dict]]) -> str:
    if not history:
        return prompt
    lines = [
        "The following is the conversation so far. Continue it naturally.\n",
        "<conversation_history>",
    ]
    for msg in history:
        if msg.get("role") == "user":
            lines.append(f"User: {msg.get('content', '').strip()}")
        else:
            label = msg.get("model") or msg.get("backend") or "Assistant"
            lines.append(f"Assistant ({label}): {msg.get('content', '').strip()}")
    lines.append("</conversation_history>")
    lines.append("")
    lines.append(f"User: {prompt}")
    return "\n".join(lines)


def _estimate_history_tokens(history: Optional[List[dict]]) -> int:
    """Rough token estimate for injected history (4 chars ≈ 1 token)."""
    if not history:
        return 0
    total_chars = sum(len(m.get("content", "")) for m in history)
    return total_chars // 4


def _tool_data(name: str, input_json: str, tool_use_id: Optional[str] = None) -> dict:
    """Parse a completed tool call into structured data for the client to render."""
    try:
        inp = json.loads(input_json) if input_json.strip() else {}
    except json.JSONDecodeError:
        inp = {}
    base: dict = {"name": name}
    if tool_use_id:
        base["tool_use_id"] = tool_use_id
    if name == "Edit":
        return {**base, "file": inp.get("file_path", ""),
                "old": inp.get("old_string", ""), "new": inp.get("new_string", "")}
    if name == "MultiEdit":
        return {**base, "file": inp.get("file_path", ""), "edits": inp.get("edits", [])}
    if name == "Write":
        return {**base, "file": inp.get("file_path", ""), "content": inp.get("content", "")}
    if name == "Read":
        return {**base, "file": inp.get("file_path", "")}
    if name == "Bash":
        return {**base, "command": inp.get("command", "")}
    if name == "Agent":
        return {**base, "description": (inp.get("description") or inp.get("prompt") or "")[:300]}
    if name == "ask_followup_question":
        result: dict = {**base, "question": inp.get("question", "")}
        if inp.get("options"):
            result["options"] = inp["options"]
        return result
    if name in ("WebFetch", "WebSearch"):
        return {**base, "query": inp.get("url", inp.get("query", ""))}
    if name == "TodoWrite":
        return {**base, "todos": inp.get("todos", [])}
    if inp:
        k, v = next(iter(inp.items()))
        return {**base, "key": k, "value": str(v)[:300]}
    return base


def _codex_diff_tool(payload: dict) -> Optional[dict]:
    """Extract a Codex file-change event into a UI diff tool when possible."""
    item = payload.get("item") if isinstance(payload.get("item"), dict) else payload
    diff = (
        item.get("unified_diff")
        or item.get("unifiedDiff")
        or item.get("diff")
        or payload.get("unified_diff")
        or payload.get("unifiedDiff")
        or payload.get("diff")
    )
    if not diff:
        return None
    file_path = (
        item.get("path")
        or item.get("file")
        or item.get("file_path")
        or item.get("filePath")
        or payload.get("path")
        or payload.get("file")
        or payload.get("file_path")
        or payload.get("filePath")
        or ""
    )
    return {"name": "Diff", "file": file_path, "diff": str(diff)}


def _codex_agent_message(payload: dict) -> tuple[Optional[str], Optional[str]]:
    """Return (text, phase) for Codex agent message event shapes."""
    if payload.get("type") == "agent_message":
        text = payload.get("message")
        if text is None:
            text = payload.get("text")
        return (str(text), payload.get("phase")) if text else (None, None)

    if payload.get("type") == "message" and payload.get("role") == "assistant":
        content = payload.get("content")
        parts: list[str] = []
        if isinstance(content, list):
            for item in content:
                if isinstance(item, dict) and item.get("type") == "output_text":
                    text = item.get("text")
                    if text:
                        parts.append(str(text))
        elif isinstance(content, str):
            parts.append(content)
        return ("".join(parts), payload.get("phase")) if parts else (None, None)

    return None, None


def _codex_message_chunk(text: str, phase: Optional[str]) -> Union[str, dict]:
    # Codex emits progress and final answers as assistant messages. The phase is
    # the reliable separator; missing phase is the legacy CLI response shape.
    if phase == "commentary":
        return {"_status": text}
    return text


def _codex_image_markdown(payload: dict, *, thread_id: Optional[str], index: int) -> Optional[str]:
    """Persist a Codex image-generation result and return markdown to render it."""
    if payload.get("type") not in ("image_generation_call", "image_generation_end"):
        return None
    result = payload.get("result")
    if not isinstance(result, str) or not result:
        return None
    try:
        data = base64.b64decode(result, validate=True)
    except Exception:
        return None
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return None

    image_id = str(payload.get("id") or payload.get("call_id") or f"image-{index}")
    safe_thread = re.sub(r"[^A-Za-z0-9_.-]+", "-", thread_id or "unknown").strip(".-") or "unknown"
    safe_image = re.sub(r"[^A-Za-z0-9_.-]+", "-", image_id).strip(".-") or f"image-{index}"
    out_dir = Path.home() / ".squid" / "artifacts" / "codex-images" / safe_thread
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{index:02d}-{safe_image}.png"
    out_path.write_bytes(data)
    return f"![Generated image {index}]({out_path})\n\n"


async def run_claude(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "claudecode", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
    codex_home: Optional[Path] = None,
    codex_account: Optional[str] = None,
    subscription_revision: Optional[int] = None,
    env_owner: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream text chunks from claude CLI, then yield a stats dict."""
    if not CLAUDE_PATH:
        raise CLINotFoundError(
            "claude CLI not found in PATH. Install with: curl -fsSL https://claude.ai/install.sh | bash"
        )

    cmd = [
        CLAUDE_PATH, "--print",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--dangerously-skip-permissions",
    ]
    if codex_home is not None:
        from . import codex_subscription
        if resume_session_id and not codex_subscription.account_verified(codex_account):
            raise CLIError("Cannot resume without a verified Claude credential")
        cmd += codex_subscription.config_args(codex_home, "claudecode")
    cmd += list(backend_args)
    if model:
        cmd += ["--model", model]

    if resume_session_id:
        cmd += ["--resume", resume_session_id]
        cmd += ["--", prompt]
    else:
        cmd += ["--", _build_prompt(prompt, history)]

    parser = _ClaudeStreamParser(history, emit_init_diag=msg_id is not None)
    env_for_claude = _claude_child_env(backend_id, backend_env)

    attach_session = _session_attacher(msg_id)
    async with aclosing(_stream_lines(
        cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc,
        msg_id=msg_id, response_timeout=response_timeout, prompt=prompt,
        prompt_preview=prompt_preview, extra_env=env_for_claude, codex_home=codex_home,
        codex_account=codex_account, subscription_revision=subscription_revision,
        env_owner=env_owner,
    )) as lines:
        async for line in lines:
            chunks = parser.feed_line(line)
            # Attach before yielding this line's chunks, not after: if the
            # consumer cancels/closes this generator while suspended at one of
            # those yields, GeneratorExit skips everything past it, and this is
            # the only line where parser.session_id first became available.
            attach_session(parser.session_id)
            for chunk in chunks:
                yield chunk


# After ask_followup_question tool use is detected, wait this long for a result
# event before assuming Claude Code is blocking on stdin (soft-complete the turn).
_ASK_FOLLOWUP_RESULT_WAIT: float = 10.0


def _format_followup_text(tool: dict) -> str:
    """Render an ask_followup_question tool into the plain text shown to the user:
    the question, plus any offered options as a bulleted list."""
    text = tool.get("question", "") or ""
    options = tool.get("options")
    if isinstance(options, (list, tuple)) and options:
        lines = [f"- {opt}" for opt in options if str(opt).strip()]
        if lines:
            text = (text + "\n\n" + "\n".join(lines)) if text else "\n".join(lines)
    return text


class _ClaudeInteractiveCLI:
    def __init__(
        self,
        *,
        key: tuple,
        cwd: Optional[str],
        backend_id: str,
        backend_env: Optional[dict],
        backend_args: tuple[str, ...],
        model: Optional[str],
        topic: str,
        agent: str,
        idle_timeout_s: float,
    ):
        self.key = key
        self.cwd = cwd
        self.backend_id = backend_id
        self.backend_env = backend_env
        self.backend_args = backend_args
        self.model = model
        self.topic = topic
        self.agent = agent
        self.idle_timeout_s = idle_timeout_s
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.stderr_buf: list[bytes] = []
        self.drain_task: Optional[asyncio.Task] = None
        self.idle_task: Optional[asyncio.Task] = None
        self.lock = asyncio.Lock()
        self.pending_followup: Optional[dict] = None

    async def _start(self, resume_session_id: Optional[str], prompt: str, msg_id: Optional[int], prompt_preview: Optional[str]) -> None:
        self._cancel_idle_close()
        if self.proc and self.proc.returncode is None and self.proc.pid in _proc_registry:
            return
        if self.proc:
            await self.close()
        if not CLAUDE_PATH:
            raise CLINotFoundError(
                "claude CLI not found in PATH. Install with: curl -fsSL https://claude.ai/install.sh | bash"
            )
        cmd = [
            CLAUDE_PATH, "--print",
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--include-partial-messages",
            "--replay-user-messages",
            "--verbose",
            "--dangerously-skip-permissions",
        ]
        cmd += list(self.backend_args)
        if self.model:
            cmd += ["--model", self.model]
        if resume_session_id:
            cmd += ["--resume", resume_session_id]

        env = _child_env(_claude_child_env(self.backend_id, self.backend_env))
        if self.agent:
            _apply_env_overrides(env, sandbox_home.home_override_env(self.agent, self.backend_id))

        await asyncio.to_thread(github_auth.configure, env, self.topic)
        self.proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            cwd=self.cwd,
            preexec_fn=os.setpgrp,
            limit=8 * 1024 * 1024,
        )
        assert self.proc.stdout is not None
        assert self.proc.stdin is not None
        assert self.proc.stderr is not None
        self.stderr_buf = []
        _register_proc(self.proc.pid, backend=self.backend_id, topic=self.topic, agent=self.agent,
                       adhoc=False, msg_id=msg_id, prompt=prompt_preview or prompt, state="running")

        async def _drain() -> None:
            try:
                assert self.proc is not None and self.proc.stderr is not None
                while chunk := await self.proc.stderr.read(4096):
                    self.stderr_buf.append(chunk)
            except Exception:
                pass

        self.drain_task = asyncio.create_task(_drain(), name=f"claude-interactive-stderr-{self.proc.pid}")

    def _cancel_idle_close(self) -> None:
        task = self.idle_task
        self.idle_task = None
        if task and task is not asyncio.current_task():
            task.cancel()

    def _schedule_idle_close(self) -> None:
        self._cancel_idle_close()
        if not self.proc or self.proc.returncode is not None or self.idle_timeout_s <= 0:
            return

        async def _close_after_idle() -> None:
            try:
                await asyncio.sleep(self.idle_timeout_s)
                async with self.lock:
                    if self.proc and self.proc.returncode is None:
                        await self.close()
            except asyncio.CancelledError:
                pass

        self.idle_task = asyncio.create_task(
            _close_after_idle(),
            name=f"claude-interactive-idle-close-{self.proc.pid}",
        )

    async def close(self) -> None:
        self._cancel_idle_close()
        proc = self.proc
        self.proc = None
        if not proc:
            return
        _deregister_proc(proc.pid)
        try:
            if proc.returncode is None:
                if not _signal_process_group(proc.pid, signal.SIGTERM):
                    proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=10)
        except Exception:
            try:
                if proc.returncode is None:
                    if not _signal_process_group(proc.pid, signal.SIGKILL):
                        proc.kill()
                    await proc.wait()
            except Exception:
                pass
        if self.drain_task:
            try:
                await asyncio.wait_for(self.drain_task, timeout=3)
            except Exception:
                self.drain_task.cancel()
            self.drain_task = None

    async def query(
        self,
        prompt: str,
        *,
        history: Optional[List[dict]],
        resume_session_id: Optional[str],
        msg_id: Optional[int],
        response_timeout: Optional[int],
        prompt_preview: Optional[str],
    ) -> AsyncGenerator[Union[str, dict], None]:
        async with self.lock:
            had_live_process = bool(self.proc and self.proc.returncode is None)
            await self._start(resume_session_id, prompt, msg_id, prompt_preview)
            assert self.proc is not None
            assert self.proc.stdin is not None
            assert self.proc.stdout is not None
            _update_proc(
                self.proc.pid,
                state="running",
                msg_id=msg_id,
                prompt_preview=((prompt_preview or prompt)[:80] + "…") if len(prompt_preview or prompt) > 80 else (prompt_preview or prompt),
            )
            content = prompt if resume_session_id or had_live_process else _build_prompt(prompt, history)
            # If the previous turn ended with ask_followup_question, send this
            # message as the tool result (via parent_tool_use_id). This unblocks
            # Claude Code which was waiting for the user's answer on stdin.
            # Only valid when reusing the same live process; a restarted process
            # has no memory of the pending tool call.
            followup_id = self.pending_followup.get("tool_use_id") if (self.pending_followup and had_live_process) else None
            self.pending_followup = None
            payload = {
                "type": "user",
                "message": {"role": "user", "content": content},
            }
            if followup_id:
                payload["parent_tool_use_id"] = followup_id
            try:
                self.proc.stdin.write((json.dumps(payload, separators=(",", ":")) + "\n").encode())
                await self.proc.stdin.drain()
            except Exception as exc:
                await self.close()
                raise CLIError(f"Claude interactive stdin failed: {exc}") from exc

            parser = _ClaudeStreamParser(history, emit_init_diag=msg_id is not None)
            WAIT_PROMPT_REPLAY = "wait_prompt_replay"
            READ_PROMPT_TURN = "read_prompt_turn"
            WAIT_AGENT_NOTIFICATION = "wait_agent_notification"
            READ_AGENT_COMPLETION_TURN = "read_agent_completion_turn"
            phase = WAIT_PROMPT_REPLAY
            pending_agent_tool_use_id: Optional[str] = None
            turn_live_chunks: list[dict] = []
            turn_result_chunks: list[Union[str, dict]] = []
            turn_agent_tool_use_id: Optional[str] = None
            turn_agent_label: str = "Agent"
            ask_followup_tool_use_id: Optional[str] = None
            ask_followup_question_text: str = ""
            timeout = response_timeout if response_timeout is not None else RESPONSE_TIMEOUT
            deadline = asyncio.get_event_loop().time() + timeout
            first_byte = True

            def is_reading_accepted_turn() -> bool:
                return phase in (READ_PROMPT_TURN, READ_AGENT_COMPLETION_TURN)

            def has_visible_response() -> bool:
                return any(isinstance(c, str) and c.strip() for c in turn_result_chunks)

            def reset_turn(next_phase: str) -> None:
                nonlocal parser, phase, turn_live_chunks, turn_result_chunks
                nonlocal turn_agent_tool_use_id, turn_agent_label
                nonlocal ask_followup_tool_use_id, ask_followup_question_text
                parser = _ClaudeStreamParser(history, emit_init_diag=msg_id is not None)
                phase = next_phase
                turn_live_chunks = []
                turn_result_chunks = []
                turn_agent_tool_use_id = None
                turn_agent_label = "Agent"
                ask_followup_tool_use_id = None
                ask_followup_question_text = ""

            def agent_status_chunks() -> list[dict]:
                text = "".join(c for c in turn_result_chunks if isinstance(c, str)).strip()
                if not text:
                    return []
                label = turn_agent_label.strip() or "Agent"
                return [{"_status": f"[{label}] {text}\n"}]

            attach_session = _session_attacher(msg_id)
            try:
                while True:
                    remaining = deadline - asyncio.get_event_loop().time()
                    if remaining <= 0:
                        await self.close()
                        raise CLIError("Response timeout exceeded")
                    per_line = min(FIRST_BYTE_TIMEOUT if first_byte else remaining, remaining)
                    if ask_followup_tool_use_id:
                        # Claude Code is likely blocking on stdin waiting for the
                        # user's answer; use a short window before soft-completing.
                        per_line = min(_ASK_FOLLOWUP_RESULT_WAIT, per_line)
                    try:
                        line = await asyncio.wait_for(self.proc.stdout.readline(), timeout=per_line)
                    except asyncio.TimeoutError:
                        if ask_followup_tool_use_id:
                            # Claude Code is blocked waiting for a tool result on
                            # stdin. Soft-complete: surface the question as the
                            # turn response, keep the process alive, and store the
                            # pending tool_use_id so the next query() sends the
                            # user's reply as parent_tool_use_id (unblocking it).
                            self.pending_followup = {"tool_use_id": ask_followup_tool_use_id}
                            if ask_followup_question_text:
                                turn_result_chunks.append(ask_followup_question_text)
                            if is_reading_accepted_turn():
                                for chunk in turn_result_chunks:
                                    yield chunk
                            break
                        await self.close()
                        raise CLIError("Timed out waiting for CLI response")
                    if not line:
                        returncode = self.proc.returncode
                        await self.close()
                        err = b"".join(self.stderr_buf).decode(errors="replace").strip()
                        if returncode:
                            raise CLIError(f"CLI exited {returncode}: {err}")
                        raise CLIError("Claude interactive stream closed before result")
                    first_byte = False
                    line_text = line.decode(errors="replace").rstrip("\n")
                    try:
                        event = json.loads(line_text)
                    except json.JSONDecodeError:
                        event = {}
                    replayed = _claude_replayed_user_content(event)
                    if replayed == content:
                        phase = READ_PROMPT_TURN
                        for chunk in turn_live_chunks:
                            yield chunk
                        turn_live_chunks = []
                    elif (
                        pending_agent_tool_use_id
                        and _claude_event_task_notification_tool_use_id(event) == pending_agent_tool_use_id
                    ):
                        phase = READ_AGENT_COMPLETION_TURN
                        for chunk in turn_live_chunks:
                            yield chunk
                        turn_live_chunks = []

                    chunks = parser.feed_line(line_text)
                    attach_session(parser.session_id)
                    for chunk in chunks:
                        if isinstance(chunk, dict) and "_diag" in chunk:
                            yield chunk
                            continue
                        if isinstance(chunk, dict) and ("_status" in chunk or "_tool" in chunk):
                            tool = chunk.get("_tool")
                            if isinstance(tool, dict) and tool.get("name") == "Agent":
                                turn_agent_tool_use_id = tool.get("tool_use_id") or ""
                                description = (tool.get("description") or "").strip()
                                turn_agent_label = f"Agent: {description}" if description else "Agent"
                            if isinstance(tool, dict) and tool.get("name") == "ask_followup_question":
                                # Record tool info; don't emit as a tool widget.
                                # The question text is surfaced as plain response text.
                                ask_followup_tool_use_id = tool.get("tool_use_id") or ""
                                ask_followup_question_text = _format_followup_text(tool)
                                continue
                            if is_reading_accepted_turn():
                                yield chunk
                            else:
                                turn_live_chunks.append(chunk)
                        else:
                            turn_result_chunks.append(chunk)

                    if parser.done:
                        if (
                            phase == READ_PROMPT_TURN
                            and turn_agent_tool_use_id
                            and not parser.done_from_assistant_text
                        ):
                            pending_agent_tool_use_id = turn_agent_tool_use_id
                            for chunk in agent_status_chunks():
                                yield chunk
                            reset_turn(WAIT_AGENT_NOTIFICATION)
                            continue
                        if is_reading_accepted_turn():
                            if ask_followup_tool_use_id and ask_followup_question_text:
                                # Claude Code auto-handled ask_followup_question (result
                                # fired normally). Ensure the question is visible when the
                                # result body is absent (Claude Code returned empty text).
                                if not has_visible_response():
                                    turn_result_chunks.insert(0, ask_followup_question_text)
                            elif phase == READ_AGENT_COMPLETION_TURN and not has_visible_response():
                                # Claude can emit a successful, result-empty thinking-only
                                # assistant turn immediately after replaying an async Agent
                                # task notification, then emit the actual user-visible
                                # answer as the next assistant result. Do not complete the
                                # Squid turn on stats-only output from that internal turn.
                                reset_turn(READ_AGENT_COMPLETION_TURN)
                                continue
                            for chunk in turn_result_chunks:
                                yield chunk
                            break
                        # Claude may have processed a queued task-notification
                        # before the prompt Squid just wrote. Discard that turn
                        # and keep reading until the replayed prompt matches.
                        reset_turn(phase)
            finally:
                if self.proc:
                    _update_proc(self.proc.pid, state="idle", msg_id=None)
                    self._schedule_idle_close()


_claude_interactive_sessions: dict[tuple, _ClaudeInteractiveCLI] = {}


async def retire_claude_session(topic, agent):
    """A one-shot resume advances the transcript beyond any cached child."""
    for key, session in list(_claude_interactive_sessions.items()):
        if key[1:3] == (topic, agent):
            async with session.lock:
                if _claude_interactive_sessions.get(key) is session:
                    _claude_interactive_sessions.pop(key)
                    await session.close()


async def run_claude_interactive_cli(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "claudecode", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    interactive_idle_timeout_s: float = 3600,
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream one turn through a persistent Claude Code stream-json process."""
    if adhoc:
        async for chunk in run_claude(
            prompt, cwd=cwd, history=history, model=model, topic=topic, agent=agent,
            response_timeout=response_timeout, resume_session_id=resume_session_id,
            adhoc=adhoc, msg_id=msg_id, backend_id=backend_id, backend_env=backend_env,
            backend_settings=backend_settings, backend_args=backend_args,
            prompt_preview=prompt_preview,
        ):
            yield chunk
        return
    # home_mode is an agent-level setting but still belongs in the per-(topic,
    # agent) cache key so toggling it (User Home <-> Blank Home) doesn't
    # silently reuse a live process spawned under the old HOME.
    home_mode = sandbox_home.current_home_mode(agent)
    key = (backend_id, topic, agent, cwd, model, tuple(backend_args), home_mode)
    session = _claude_interactive_sessions.get(key)
    if session is None:
        session = _ClaudeInteractiveCLI(
            key=key, cwd=cwd, backend_id=backend_id, backend_env=backend_env,
            backend_args=backend_args, model=model, topic=topic, agent=agent,
            idle_timeout_s=interactive_idle_timeout_s,
        )
        _claude_interactive_sessions[key] = session
    else:
        if not resume_session_id and session.proc and session.proc.returncode is None:
            # No stored session (cleared or first use) but a live process exists — its
            # accumulated context is stale. Kill it so the next turn starts fresh.
            await session.close()
        session.idle_timeout_s = interactive_idle_timeout_s
    response_text = ""
    try:
        async for chunk in session.query(
            prompt, history=history, resume_session_id=resume_session_id,
            msg_id=msg_id, response_timeout=response_timeout, prompt_preview=prompt_preview,
        ):
            if isinstance(chunk, str):
                response_text += chunk
            yield chunk
        if response_text.strip().lower() == "prompt is too long":
            await session.close()
            _claude_interactive_sessions.pop(key, None)
    except Exception:
        await session.close()
        _claude_interactive_sessions.pop(key, None)
        raise


def _codex_config_args(settings: dict) -> list[str]:
    """Flatten structured YAML settings into Codex `-c key=value` arguments."""
    result: list[str] = []

    def visit(prefix: str, value) -> None:
        if isinstance(value, dict):
            for key, child in value.items():
                visit(f"{prefix}.{key}" if prefix else str(key), child)
            return
        result.extend(["-c", f"{prefix}={json.dumps(value, separators=(',', ':'))}"])

    visit("", settings)
    return result


async def run_codex(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "codex", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
    codex_home: Optional[Path] = None,
    codex_account: Optional[str] = None,
    subscription_revision: Optional[int] = None,
    env_owner: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream a response from codex CLI using non-interactive exec mode."""
    if not CODEX_PATH:
        raise CLINotFoundError(
            "codex CLI not found in PATH. Install with: curl -fsSL https://chatgpt.com/codex/install.sh | sh"
        )

    config_args = _codex_config_args(backend_settings or {})
    if codex_home is not None:
        from . import codex_subscription
        config_args += codex_subscription.config_args(codex_home)
    if resume_session_id:
        cmd = [CODEX_PATH, "exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"]
        cmd += config_args + list(backend_args)
        if model:
            cmd += ["--model", model]
        cmd += [resume_session_id, prompt]
    else:
        cmd = [CODEX_PATH, "exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"]
        cmd += config_args + list(backend_args)
        if model:
            cmd += ["--model", model]
        cmd.append(_build_prompt(prompt, history))

    start_ms = time.monotonic() * 1000
    thread_id: Optional[str] = None
    last_agent_message: Optional[tuple[str, str]] = None
    pending_unphased_message: Optional[str] = None
    emitted_image_ids: set[str] = set()
    image_count = 0

    def flush_pending_unphased_as_status() -> Optional[dict]:
        nonlocal pending_unphased_message
        if not pending_unphased_message:
            return None
        chunk = {"_status": pending_unphased_message}
        pending_unphased_message = None
        return chunk

    async with aclosing(_stream_lines(
        cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc,
        msg_id=msg_id, response_timeout=response_timeout, prompt=prompt,
        prompt_preview=prompt_preview, extra_env=backend_env, codex_home=codex_home,
        codex_account=codex_account, subscription_revision=subscription_revision,
        env_owner=env_owner,
    )) as lines:
        async for line in lines:
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            t = event.get("type", "")
            method = event.get("method", "")
            params = event.get("params") if isinstance(event.get("params"), dict) else {}
            if t == "thread.started":
                thread_id = event.get("thread_id")
                _attach_session(msg_id, thread_id)
            elif t == "session_meta":
                payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                thread_id = payload.get("id") or thread_id
                _attach_session(msg_id, thread_id)
            elif t in ("event_msg", "response_item"):
                payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                if payload.get("type") in ("image_generation_call", "image_generation_end"):
                    image_id = str(payload.get("id") or payload.get("call_id") or "")
                    if image_id and image_id not in emitted_image_ids:
                        pending = flush_pending_unphased_as_status()
                        if pending:
                            yield pending
                        image_count += 1
                        markdown = _codex_image_markdown(payload, thread_id=thread_id, index=image_count)
                        if markdown:
                            emitted_image_ids.add(image_id)
                            yield markdown
                    continue
                text, phase = _codex_agent_message(payload)
                if text:
                    key = (phase or "", text)
                    if key != last_agent_message:
                        last_agent_message = key
                        if phase:
                            pending = flush_pending_unphased_as_status()
                            if pending:
                                yield pending
                            yield _codex_message_chunk(text, phase)
                        else:
                            pending = flush_pending_unphased_as_status()
                            if pending:
                                yield pending
                            pending_unphased_message = text
            elif t == "item.completed" or method == "item/completed":
                item = event.get("item") or params.get("item") or {}
                if not isinstance(item, dict):
                    item = {}
                if item.get("type") == "agent_message":
                    text, phase = _codex_agent_message(item)
                    if text:
                        last_agent_message = (phase or "", text)
                        if phase:
                            pending = flush_pending_unphased_as_status()
                            if pending:
                                yield pending
                            yield _codex_message_chunk(text, phase)
                        else:
                            pending = flush_pending_unphased_as_status()
                            if pending:
                                yield pending
                            pending_unphased_message = text
                elif item.get("type") == "command_execution":
                    pending = flush_pending_unphased_as_status()
                    if pending:
                        yield pending
                    cmd_str = item.get("command", "")
                    # Strip /bin/zsh -lc "..." or /bin/bash -lc "..." wrapper
                    if cmd_str and " -lc " in cmd_str:
                        inner = cmd_str.split(" -lc ", 1)[-1].strip()
                        if len(inner) >= 2 and inner[0] == inner[-1] == '"':
                            cmd_str = inner[1:-1].replace('\\"', '"')
                    if cmd_str:
                        yield {"_tool": {"name": "Bash", "command": cmd_str}}
                diff_tool = _codex_diff_tool(item)
                if diff_tool:
                    pending = flush_pending_unphased_as_status()
                    if pending:
                        yield pending
                    yield {"_tool": diff_tool}
            elif method in ("item/fileChange/patchUpdated", "turn/diff/updated"):
                diff_tool = _codex_diff_tool(params)
                if diff_tool:
                    pending = flush_pending_unphased_as_status()
                    if pending:
                        yield pending
                    yield {"_tool": diff_tool}
            elif t == "turn.completed" or method == "turn/completed":
                if pending_unphased_message:
                    yield pending_unphased_message
                    pending_unphased_message = None
                usage = event.get("usage") or params.get("usage") or {}
                # ── Codex token semantics (opposite of Claude — do not conflate) ───────────────
                # Codex reports input_tokens as the FULL total, cache already included.
                # cached_input_tokens is a subset breakdown of input_tokens, not additive.
                # True total = input_tokens (do NOT add cache_read on top).
                # ─────────────────────────────────────────────────────────────────────────────
                total_in = int(usage.get("input_tokens", 0) or 0)
                cached_in = int(usage.get("cached_input_tokens", 0) or 0)
                # output_tokens already includes reasoning_output_tokens — no need to track separately.
                yield {
                    "_stats": {
                        "session_id": thread_id,
                        "model": event.get("model") or params.get("model"),
                        "input_tokens": total_in,
                        "output_tokens": int(usage.get("output_tokens", 0) or 0),
                        "cache_read_tokens": cached_in,
                        "cache_write_tokens": 0,
                        "history_input_tokens": _estimate_history_tokens(history),
                        "cost_usd": None,
                        "duration_ms": int(time.monotonic() * 1000 - start_ms),
                    }
                }
            elif t == "error":
                msg = event.get("message", "codex error")
                if _codex_auth_message(msg):
                    raise CLIAuthRequired("codex", msg)
                raise CLIError(msg)


async def run_copilot(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream a response from GitHub Copilot CLI using one-shot -p mode with JSONL output."""
    if not COPILOT_PATH:
        raise CLINotFoundError(
            "copilot CLI not found in PATH. Install with: brew install gh-copilot"
        )
    cmd = [
        COPILOT_PATH,
        "-p", prompt if resume_session_id else _build_prompt(prompt, history),
        "--allow-all-tools",
        "--output-format", "json",
    ]
    if resume_session_id:
        cmd.append(f"--resume={resume_session_id}")
    if model:
        cmd += ["--model", model]

    start_ms = time.monotonic() * 1000
    output_tokens: int = 0
    streamed_text: bool = False
    stats_yielded = False
    session_error: Optional[str] = None

    async for line in _stream_lines(cmd, cwd=cwd, backend="copilot", topic=topic, agent=agent, adhoc=adhoc, msg_id=msg_id, response_timeout=response_timeout, prompt=prompt, prompt_preview=prompt_preview):
        if not line:
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue

        t = ev.get("type", "")
        data = ev.get("data", {}) if isinstance(ev.get("data"), dict) else {}

        if t == "assistant.reasoning_delta":
            text = data.get("deltaContent", "")
            if text:
                yield {"_status": text}

        elif t == "assistant.message_delta":
            text = data.get("deltaContent", "")
            if text:
                streamed_text = True
                yield text

        elif t == "assistant.message":
            # Non-ephemeral summary — carries outputTokens and the canonical content.
            # Only yield content here if deltas were not streamed (shouldn't happen but safe).
            output_tokens = data.get("outputTokens", 0)
            if not streamed_text:
                content = data.get("content", "")
                if content:
                    streamed_text = True
                    yield content

        elif t == "session.error":
            session_error = data.get("message") or data.get("errorType") or "Unknown error"

        elif t == "result":
            exit_code = ev.get("exitCode", 0)
            if exit_code != 0 and not streamed_text:
                raise CLIError(f"copilot: {session_error or 'CLI exited with no output'}")
            usage = ev.get("usage", {}) or {}
            # premiumRequests is the only cost signal copilot exposes (input tokens not available)
            premium = usage.get("premiumRequests")
            yield {
                "_stats": {
                    "session_id": ev.get("sessionId"),
                    "input_tokens": 0,  # not exposed by copilot CLI
                    "output_tokens": output_tokens,
                    "cache_read_tokens": 0,
                    "cache_write_tokens": 0,
                    "history_input_tokens": _estimate_history_tokens(history),
                    "cost_usd": premium,  # fractional premium request count used as cost proxy
                    "duration_ms": usage.get("totalApiDurationMs") or int(time.monotonic() * 1000 - start_ms),
                }
            }
            stats_yielded = True
            return

    if not stats_yielded:
        yield {
            "_stats": {
                "session_id": None,
                "input_tokens": 0,
                "output_tokens": output_tokens,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "history_input_tokens": _estimate_history_tokens(history),
                "cost_usd": None,
                "duration_ms": int(time.monotonic() * 1000 - start_ms),
            }
        }


async def run_cursor(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "cursor", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream text chunks from cursor-agent CLI, then yield a stats dict."""
    if not CURSOR_PATH:
        raise CLINotFoundError(
            "cursor-agent CLI not found in PATH. Install: curl -fsS https://cursor.com/install | bash"
        )

    cmd = [
        CURSOR_PATH, "--print",
        "--output-format", "stream-json",
        "--stream-partial-output",
    ]
    has_workspace_arg = any(arg == "--workspace" or arg.startswith("--workspace=") for arg in backend_args)
    if cwd and not has_workspace_arg:
        cmd += ["--workspace", cwd]
    cmd += list(backend_args)
    # Headless trust + run-everything; cli-config allowlist still wins without --force.
    if "--trust" not in backend_args:
        cmd.append("--trust")
    if "--force" not in backend_args and "--yolo" not in backend_args:
        cmd.append("--force")
    if resume_session_id:
        cmd += ["--resume", resume_session_id]
    if model:
        cmd += ["--model", model]
    cmd.append(prompt if resume_session_id else _build_prompt(prompt, history))

    session_id: Optional[str] = None
    text_started = False
    partial_text = ""
    pending_text = ""

    async for line in _stream_lines(cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc, msg_id=msg_id, response_timeout=response_timeout, prompt=prompt, prompt_preview=prompt_preview, extra_env=backend_env):
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue

        t = event.get("type")
        # Retry/query flushes omit model_call_id. Hold an ambiguous repeat
        # until the following event distinguishes a flush from a real delta.
        flush_boundary = t in ("retry", "interaction_query")
        if pending_text:
            if not flush_boundary:
                partial_text += pending_text
                yield pending_text
            pending_text = ""
        if flush_boundary:
            partial_text = ""

        if t == "system":
            session_id = event.get("session_id")
            _attach_session(msg_id, session_id)

        elif t == "thinking" and event.get("subtype") == "delta":
            text = event.get("text", "")
            if text:
                yield {"_status": text}

        elif t == "assistant":
            content = event.get("message", {}).get("content", [])
            for block in content:
                if block.get("type") == "text":
                    text = block.get("text", "")
                    if not text:
                        continue
                    # Timestamped deltas have no model_call_id. Completed blocks
                    # carry that ID, or omit the timestamp on older CLI versions.
                    is_block = "model_call_id" in event or "timestamp_ms" not in event
                    if is_block:
                        remainder = text[len(partial_text):] if partial_text and text.startswith(partial_text) else text
                        partial_text = ""
                        if remainder:
                            text_started = True
                            yield remainder
                    elif partial_text and text == partial_text:
                        pending_text = text
                    else:
                        text_started = True
                        partial_text += text
                        yield text

        elif t == "result":
            if not text_started:
                final_text = event.get("result", "")
                if final_text:
                    text_started = True
                    yield final_text
            usage = event.get("usage") or {}
            yield {
                "_stats": {
                    "session_id": session_id or event.get("session_id"),
                    "input_tokens": usage.get("inputTokens", 0),
                    "output_tokens": usage.get("outputTokens", 0),
                    "cache_read_tokens": usage.get("cacheReadTokens", 0),
                    "cache_write_tokens": usage.get("cacheWriteTokens", 0),
                    "history_input_tokens": _estimate_history_tokens(history),
                    "cost_usd": None,
                    "duration_ms": event.get("duration_ms"),
                }
            }

    if pending_text:
        yield pending_text


async def run_antigravity(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "antigravity", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
    codex_home: Optional[Path] = None, codex_account: Optional[str] = None,
    subscription_revision: Optional[int] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Run agy's native headless NDJSON protocol (init/step_update/result)."""
    if not AGY_PATH:
        raise CLINotFoundError(
            "agy CLI not found in PATH. Install: "
            "curl -fsSL https://antigravity.google/cli/install.sh | bash"
        )

    cmd = [AGY_PATH, *backend_args, "--output-format", "stream-json"]
    # Print mode soft-denies every tool confirmation (commands, file writes), so
    # auto-approve like the other harnesses do.
    if "--dangerously-skip-permissions" not in backend_args:
        cmd.append("--dangerously-skip-permissions")
    if not any(arg == "--print-timeout" or arg.startswith("--print-timeout=") for arg in backend_args):
        timeout = response_timeout if response_timeout is not None else RESPONSE_TIMEOUT
        cmd += ["--print-timeout", f"{timeout}s"]
    if resume_session_id:
        cmd += ["--conversation", resume_session_id]
    if model:
        cmd += ["--model", model]
    cmd += ["-p", prompt if resume_session_id else _build_prompt(prompt, history)]

    from .agy_logs import Capture
    capture = Capture(agent, resume_session_id, cmd[-1], msg_id)

    start_ms = time.monotonic() * 1000
    session_id = resume_session_id
    attach_session = _session_attacher(msg_id)
    attach_session(session_id)
    streamed_text = False
    completed_tools = set()
    tool_error = None
    result = None
    async with aclosing(_stream_lines(
        cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc,
        msg_id=msg_id, response_timeout=response_timeout, prompt=prompt,
        prompt_preview=prompt_preview, extra_env=backend_env,
        codex_home=codex_home, codex_account=codex_account,
        subscription_revision=subscription_revision,
    )) as lines:
        async for line in lines:
            capture.record(line)
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            kind = event.get("event")
            if kind == "init":
                session_id = event.get("conversation_id") or session_id
                attach_session(session_id)
            elif kind == "step_update":
                step = event.get("step_update")
                if not isinstance(step, dict):
                    continue
                # A truncated stream may identify its session only in a step.
                # Attach before yielding so cancellation cannot orphan its log.
                if isinstance(step.get("conversation_id"), str) and step["conversation_id"]:
                    session_id = step["conversation_id"]
                    attach_session(session_id)
                if step.get("step_type") == "agent_response":
                    text = step.get("text_delta")
                    if isinstance(text, str) and text:
                        streamed_text = True
                        yield text
                elif step.get("step_type") == "tool" and step.get("state") == "ERROR":
                    info = step.get("tool_info") if isinstance(step.get("tool_info"), dict) else {}
                    error = info.get("error") if isinstance(info.get("error"), dict) else {}
                    name = info.get("name") or step.get("tool_name") or "tool"
                    tool_error = f"{name}: {(error.get('message') or 'failed').splitlines()[0]}"
                elif step.get("step_type") == "tool" and step.get("state") == "DONE":
                    index = step.get("step_index")
                    if index is not None and index in completed_tools:
                        continue
                    if index is not None:
                        completed_tools.add(index)
                    info = step.get("tool_info") or {}
                    if not isinstance(info, dict):
                        continue
                    name = info.get("name") or step.get("tool_name", "tool")
                    parameters = info.get("parameters") or {}
                    if not isinstance(parameters, dict):
                        continue
                    if name == "run_command":
                        yield {"_tool": _tool_data("Bash", json.dumps({
                            "command": parameters.get("CommandLine", ""),
                        }))}
                    else:
                        yield {"_tool": _tool_data(name, json.dumps(parameters))}
            elif kind == "result":
                result = event.get("result")
                if isinstance(result, dict):
                    session_id = result.get("conversation_id") or session_id
                    attach_session(session_id)
                if not isinstance(result, dict) or result.get("status") != "SUCCESS":
                    detail = (result.get("error") or result.get("status")
                              if isinstance(result, dict) else "invalid result")
                    raise CLIError(f"Antigravity run failed: {detail}")
                if not streamed_text and result.get("response"):
                    yield result["response"]
                elif not streamed_text and tool_error:
                    # agy reports SUCCESS with no reply when a tool call fails and it gives up.
                    raise CLIError(f"Antigravity stopped without a reply after a tool error ({tool_error})")
    # Drain to EOF so the shared runner checks the exit code and owns cleanup.
    if result is None:
        raise CLIError("Antigravity stream ended without a result")
    usage = result.get("usage") or {}
    yield {"_stats": {
        "session_id": session_id,
        "input_tokens": usage.get("input_tokens", 0),
        "output_tokens": usage.get("output_tokens", 0),
        "cache_read_tokens": usage.get("cache_read_tokens", 0),
        "cache_write_tokens": 0,
        "history_input_tokens": _estimate_history_tokens(history),
        "cost_usd": None,
        "duration_ms": (int(result["duration_seconds"] * 1000)
                        if isinstance(result.get("duration_seconds"), (int, float))
                        else int(time.monotonic() * 1000 - start_ms)),
    }}


def _opencode_tool(part: dict) -> Optional[dict]:
    """Map an opencode tool_use part to a squid _tool dict."""
    tool = part.get("tool", "")
    state = part.get("state", {})
    if state.get("status") != "completed":
        return None
    inp = state.get("input") or {}
    if tool == "bash":
        return {"name": "Bash", "command": inp.get("command", "")}
    if tool == "read":
        return {"name": "Read", "file": inp.get("filePath", inp.get("path", ""))}
    if tool == "write":
        return {"name": "Write", "file": inp.get("filePath", inp.get("path", "")),
                "content": inp.get("content", "")}
    if tool == "edit":
        return {"name": "Edit", "file": inp.get("filePath", inp.get("path", "")),
                "old": inp.get("oldString", ""), "new": inp.get("newString", "")}
    if inp:
        k, v = next(iter(inp.items()))
        return {"name": tool, "key": k, "value": str(v)[:300]}
    return {"name": tool}


def _opencode_text_is_likely_answer(text: str) -> bool:
    value = (text or "").strip()
    if not value:
        return False
    if re.search(r"(?m)^#{1,6}\s+\S", value):
        return True
    if re.search(r"(?m)^\*\*\d+\.", value):
        return True
    if re.search(r"(?m)^##\s+\S", value):
        return True
    return len(value) >= 350 and "\n\n" in value


async def run_opencode(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "opencode", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream text chunks from opencode CLI, then yield a stats dict."""
    if not OPENCODE_PATH:
        raise CLINotFoundError(
            "opencode CLI not found in PATH. Install with: curl -fsSL https://opencode.ai/install | bash"
        )

    cmd = [OPENCODE_PATH, "run", "--format", "json", "--dangerously-skip-permissions"]
    has_dir_arg = any(arg == "--dir" or arg.startswith("--dir=") for arg in backend_args)
    if cwd and not has_dir_arg:
        cmd += ["--dir", cwd]
    cmd += list(backend_args)
    provider = (backend_settings or {}).get("provider")
    if model:
        cmd += ["-m", model if not provider or model.startswith(f"{provider}/") else f"{provider}/{model}"]
    if resume_session_id:
        cmd += ["--session", resume_session_id]
    cmd.append(prompt if resume_session_id else _build_prompt(prompt, history))

    start_ms = time.monotonic() * 1000
    session_id: Optional[str] = None
    # Accumulate tokens across all steps (opencode emits one step_finish per tool call)
    total_input = total_output = total_cache_read = total_cache_write = 0
    total_cost: float = 0.0
    pending_text: list[str] = []

    async for line in _stream_lines(cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc, msg_id=msg_id, response_timeout=response_timeout, prompt=prompt, prompt_preview=prompt_preview, extra_env=backend_env):
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue

        t = event.get("type", "")

        if session_id is None:
            session_id = event.get("sessionID")
            _attach_session(msg_id, session_id)

        if t == "text":
            text = event.get("part", {}).get("text", "")
            if text:
                pending_text.append(text)

        elif t == "tool_use":
            if pending_text:
                text = "".join(pending_text)
                pending_text = []
                if text.strip():
                    yield text
            tool_dict = _opencode_tool(event.get("part", {}))
            if tool_dict:
                yield {"_tool": tool_dict}

        elif t == "step_finish":
            reason = event.get("part", {}).get("reason")
            if pending_text:
                text = "".join(pending_text)
                pending_text = []
                if text.strip():
                    if reason in (None, "stop") or _opencode_text_is_likely_answer(text):
                        yield text
                    else:
                        yield {"_status": text}
            tokens = event.get("part", {}).get("tokens", {})
            total_input       += int(tokens.get("input", 0) or 0)
            total_output      += int(tokens.get("output", 0) or 0)
            cache             = tokens.get("cache") or {}
            total_cache_read  += int(cache.get("read", 0) or 0)
            total_cache_write += int(cache.get("write", 0) or 0)
            total_cost        += float(event.get("part", {}).get("cost", 0) or 0)

        elif t == "error":
            err = event.get("error", {})
            msg = (err.get("data", {}) or {}).get("message") or err.get("message") or "opencode error"
            if await _opencode_auth_required():
                raise CLIAuthRequired("opencode", msg)
            raise CLIError(msg)

    if pending_text:
        text = "".join(pending_text)
        if text.strip():
            yield text

    yield {
        "_stats": {
            "session_id": session_id,
            "input_tokens": total_input,
            "output_tokens": total_output,
            "cache_read_tokens": total_cache_read,
            "cache_write_tokens": total_cache_write,
            "history_input_tokens": _estimate_history_tokens(history),
            "cost_usd": total_cost if total_cost else None,
            "duration_ms": int(time.monotonic() * 1000 - start_ms),
        }
    }


async def run_pi(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "pi", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None,
    backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Stream text chunks from pi CLI, then yield a stats dict."""
    if not PI_PATH:
        raise CLINotFoundError(
            "pi CLI not found in PATH. Install with: curl -fsSL https://pi.dev/install.sh | sh"
        )

    cmd = [PI_PATH, "-p", "--mode", "json"]
    cmd += list(backend_args)
    provider = (backend_settings or {}).get("provider")
    # pi resolves the provider straight from the "provider/model" pattern in
    # --model rather than a separate flag — same convention opencode's -m uses.
    if model:
        pi_model = model if not provider or model.startswith(f"{provider}/") else f"{provider}/{model}"
        cmd += ["--model", pi_model]
    if resume_session_id:
        cmd += ["--session-id", resume_session_id]
    cmd.append(prompt if resume_session_id else _build_prompt(prompt, history))

    start_ms = time.monotonic() * 1000
    session_id: Optional[str] = None
    attach_session = _session_attacher(msg_id)
    final_text_yielded = False
    final_message: dict = {}
    total_input = total_output = total_cache_read = total_cache_write = 0
    total_cost: float = 0.0

    async for line in _stream_lines(cmd, cwd=cwd, backend=backend_id, topic=topic, agent=agent, adhoc=adhoc, msg_id=msg_id, response_timeout=response_timeout, prompt=prompt, prompt_preview=prompt_preview, extra_env=backend_env):
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue

        t = event.get("type", "")
        if t == "session":
            session_id = event.get("id") or session_id
            attach_session(session_id)
        elif t == "message_update":
            update = event.get("assistantMessageEvent") or {}
            if not isinstance(update, dict):
                continue
            update_type = update.get("type")
            if update_type == "text_delta":
                signature = ((update.get("partial") or {}).get("content") or [{}])[-1].get("textSignature")
                if signature and "final_answer" not in str(signature):
                    delta = update.get("delta", "")
                    if delta:
                        yield {"_status": delta}
            elif update_type == "toolcall_end":
                tool_call = update.get("toolCall") or {}
                if not isinstance(tool_call, dict):
                    continue
                name = str(tool_call.get("name", ""))
                display_name = {"bash": "Bash", "read": "Read", "edit": "Edit", "write": "Write"}.get(name, name)
                args = tool_call.get("arguments") or {}
                input_json = json.dumps(args) if isinstance(args, dict) else str(args)
                yield {"_tool": _tool_data(display_name, input_json, tool_call.get("id"))}
        elif t == "message_end":
            message = event.get("message") if isinstance(event.get("message"), dict) else {}
            if message.get("role") != "assistant":
                continue
            usage = message.get("usage") or {}
            total_input += int(usage.get("input", 0) or 0)
            total_output += int(usage.get("output", 0) or 0)
            total_cache_read += int(usage.get("cacheRead", 0) or 0)
            total_cache_write += int(usage.get("cacheWrite", 0) or 0)
            cost = usage.get("cost") or {}
            total_cost += float(cost.get("total", 0) or 0)
            final_message = message
            if message.get("stopReason") != "stop":
                continue
            content = message.get("content") or []
            text = "".join(
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") == "text"
            )
            if text and not final_text_yielded:
                final_text_yielded = True
                yield text
        elif t == "agent_end":
            if event.get("willRetry"):
                continue
            stop_reason = final_message.get("stopReason")
            if stop_reason in {"error", "aborted"}:
                raise CLIError(final_message.get("errorMessage") or f"pi {stop_reason}")
            yield {
                "_stats": {
                    "session_id": session_id,
                    "model": final_message.get("model"),
                    "input_tokens": total_input,
                    "output_tokens": total_output,
                    "cache_read_tokens": total_cache_read,
                    "cache_write_tokens": total_cache_write,
                    "history_input_tokens": _estimate_history_tokens(history),
                    "cost_usd": total_cost if total_cost else None,
                    "duration_ms": int(time.monotonic() * 1000 - start_ms),
                }
            }
        elif t == "auto_retry_end" and not event.get("success", False):
            raise CLIError(event.get("finalError") or "pi error")
        elif t == "error":
            raise CLIError(event.get("message", "pi error"))


async def run_echo(
    prompt: str, cwd: Optional[str] = None, history: Optional[List[dict]] = None,
    model: Optional[str] = None, topic: str = "", agent: str = "",
    response_timeout: Optional[int] = None,
    resume_session_id: Optional[str] = None,
    adhoc: bool = False, msg_id: Optional[int] = None,
    backend_id: str = "echo", backend_env: Optional[dict] = None,
    backend_settings: Optional[dict] = None, backend_args: tuple[str, ...] = (),
    prompt_preview: Optional[str] = None,
) -> AsyncGenerator[Union[str, dict], None]:
    """Squid Echo — no subprocess, no network call, echoes the prompt straight
    back. Exists purely so Squid Flow chains and other dispatch-graph behavior
    (attribution, races, fan-out/fan-in) can be exercised through the real
    HTTP/queue/completion-hook path without a real coding-agent CLI. Opt-in
    only — see config.py's TEST_HARNESS_ENABLED / SQUID_TEST_HARNESS.

    Waits a random 5-10s before responding — a real CLI never answers
    instantly, and an always-zero-latency echo makes it too easy to miss
    timing-dependent bugs (dispatch races, thinking-bubble/marker placement,
    ...) that only show up when turns actually overlap in time."""
    start = time.monotonic()
    await asyncio.sleep(random.uniform(5, 10))
    # Reuse the caller's session if this is a resumed persistent turn, else
    # mint one from msg_id — deterministic and unique per turn, and (like a
    # real CLI) becomes "the" session for this topic+agent once
    # topic_queue.py persists it, so the *next* persistent turn naturally
    # resumes it instead of getting a fresh one each time.
    session_id = resume_session_id or f"echo-{msg_id if msg_id is not None else 'adhoc'}"
    yield f"echo: {prompt}"
    yield {
        "_stats": {
            "session_id": session_id,
            "model": model,
            "input_tokens": len(prompt.split()),
            "output_tokens": len(prompt.split()) + 1,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
            "history_input_tokens": _estimate_history_tokens(history),
            "cost_usd": 0,
            "duration_ms": int((time.monotonic() - start) * 1000),
        }
    }


RUNNER_NAMES_BY_HARNESS = {
    "claudecode": "run_claude",
    "codex": "run_codex",
    "cursor": "run_cursor",
    "copilot": "run_copilot",
    "antigravity": "run_antigravity",
    "opencode": "run_opencode",
    "pi": "run_pi",
    "echo": "run_echo",
}

RUNNER_NAMES_BY_HARNESS_PROTOCOL = {
    ("claudecode", "oneshot-cli"): "run_claude",
    ("claudecode", "interactive-cli"): "run_claude_interactive_cli",
    ("codex", "oneshot-cli"): "run_codex",
    ("cursor", "oneshot-cli"): "run_cursor",
    ("opencode", "oneshot-cli"): "run_opencode",
    ("pi", "oneshot-cli"): "run_pi",
    ("antigravity", "oneshot-cli"): "run_antigravity",
    ("echo", "oneshot-cli"): "run_echo",
}


def runner_for_harness(harness: str):
    name = RUNNER_NAMES_BY_HARNESS.get(harness)
    return globals().get(name) if name else None


def effective_protocol(resolved, *, adhoc: bool = False) -> str:
    protocol = getattr(resolved, "protocol", "oneshot-cli") or "oneshot-cli"
    if adhoc and protocol != "oneshot-cli":
        protocol = "oneshot-cli"
    return protocol


def runner_for_agent(resolved, *, adhoc: bool = False):
    protocol = effective_protocol(resolved, adhoc=adhoc)
    harness = getattr(resolved, "harness", None)
    name = RUNNER_NAMES_BY_HARNESS_PROTOCOL.get((harness, protocol))
    return globals().get(name) if name else None


def runner_for_backend(backend, *, adhoc: bool = False):
    return runner_for_agent(backend, adhoc=adhoc)
