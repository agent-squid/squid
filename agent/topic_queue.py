"""
topic_queue.py — Per-topic FIFO queues with parallel execution across topics.
"""
from contextlib import asynccontextmanager
import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from . import topic_provider_policy as provider_policy
from .codex_subscription import Binding

log = logging.getLogger(__name__)


def _ollama_model_key(model: str) -> str:
    """Treat Ollama's implicit ``:latest`` tag as the untagged model."""
    return model[:-len(":latest")] if model.endswith(":latest") else model


def remap_worktree_paths(text: str, worktree_sources: dict[str, str]) -> str:
    """Replace ephemeral Squid worktree path prefixes with source repo paths."""
    if not text or not worktree_sources:
        return text
    remapped = text
    for worktree_path, source_path in sorted(
        worktree_sources.items(), key=lambda item: len(item[0]), reverse=True
    ):
        remapped = remapped.replace(str(worktree_path), str(source_path))
    return remapped


def _longest_worktree_path_prefix_suffix(text: str, worktree_paths: list[str]) -> int:
    """Length of the longest text suffix that could become a worktree path."""
    max_len = 0
    for path in worktree_paths:
        limit = min(len(text), len(path) - 1)
        for size in range(limit, 0, -1):
            if size <= max_len:
                break
            if text.endswith(path[:size]):
                max_len = size
                break
    return max_len


class _StreamingWorktreePathRemapper:
    def __init__(self, worktree_sources: dict[str, str]):
        self._sources = worktree_sources
        self._paths = sorted(worktree_sources, key=len, reverse=True)
        self._pending = ""

    def feed(self, text: str) -> str:
        if not text or not self._sources:
            return text
        combined = self._pending + text
        keep = _longest_worktree_path_prefix_suffix(combined, self._paths)
        if keep:
            self._pending = combined[-keep:]
            combined = combined[:-keep]
        else:
            self._pending = ""
        return remap_worktree_paths(combined, self._sources)

    def flush(self) -> str:
        pending = self._pending
        self._pending = ""
        return remap_worktree_paths(pending, self._sources)


def worktree_blocker_tools(blockers: list[dict]) -> list[dict]:
    tools: list[dict] = []
    for blocker in blockers:
        conflicts = blocker.get("conflicts") if isinstance(blocker.get("conflicts"), list) else []
        files = (
            [{"status": "U", "path": path} for path in conflicts if isinstance(path, str) and path]
        )
        tools.append({
            "name": "GitDiff",
            "repo": blocker.get("repo_root"),
            "source": blocker.get("repo_root"),
            "worktree_repo": blocker.get("worktree_path"),
            "worktree_status": blocker.get("status") or "pending",
            "worktree_conflicts": conflicts,
            "integration_worktree_path": blocker.get("integration_worktree_path") or "",
            "worktree_blocker": True,
            "worktree_reason": blocker.get("reason", ""),
            "worktree_msg_id": blocker.get("msg_id"),
            "files": files,
            "file_count": len(files),
            "additions": 0,
            "deletions": 0,
            "diff": "",
        })
    return tools


async def _repo_roots_for_code_roots(code_roots: list[str]) -> list[Path]:
    from .worktree import repo_root_for

    repo_roots: list[Path] = []
    seen: set[str] = set()
    for root in code_roots:
        repo_root = await asyncio.to_thread(repo_root_for, root)
        if not repo_root:
            continue
        key = str(repo_root.resolve())
        if key in seen:
            continue
        seen.add(key)
        repo_roots.append(repo_root)
    return repo_roots


async def _setup_worktrees(
    code_roots: list[str],
    cwd: Optional[str],
    topic: str,
    agent: str,
) -> tuple[list[str], Optional[str], bool]:
    """
    Create worktrees for each unique git repo in code_roots and remap paths.
    CWD is kept as the source repo path for session continuity.
    """
    from .stats_db import save_worktree
    from .worktree import (
        repo_root_for,
        ensure_worktree,
        map_to_worktree,
        branch_name,
        base_commit_for,
        integration_worktree_path,
        _WORKTREES_HOME,
    )

    worktree_map: dict[Path, Path] = {}
    repo_roots: list[Path] = []
    for root in code_roots:
        try:
            repo_root = await asyncio.to_thread(repo_root_for, root)
            if not repo_root:
                log.warning("worktree setup skipped non-git root=%s topic=%s agent=%s", root, topic, agent)
                return code_roots, cwd, False
            if repo_root not in repo_roots:
                repo_roots.append(repo_root)
        except Exception:
            log.exception("worktree setup failed for root=%s topic=%s agent=%s", root, topic, agent)
            return code_roots, cwd, False

    # Validate all destinations before writing into a sibling code root.
    home = _WORKTREES_HOME.resolve()
    if any(home.is_relative_to(repo) for repo in repo_roots):
        raise RuntimeError("worktree.directory must be outside all code repositories")

    for repo_root in repo_roots:
        try:
            wt_path = await asyncio.to_thread(ensure_worktree, repo_root, topic, agent)
            worktree_map[repo_root] = wt_path
            await asyncio.to_thread(
                save_worktree, topic, agent,
                str(repo_root), str(wt_path), branch_name(topic, agent),
                await asyncio.to_thread(base_commit_for, repo_root, topic, agent),
                str(integration_worktree_path(repo_root, topic, agent)),
                "active",
            )
        except Exception as exc:
            log.exception("worktree setup failed for repo=%s topic=%s agent=%s", repo_root, topic, agent)
            raise RuntimeError(f"Could not create isolated worktree for {repo_root}: {exc}") from exc

    if not worktree_map or len(worktree_map) != len(repo_roots):
        return code_roots, cwd, False

    effective_roots = [map_to_worktree(r, worktree_map) or r for r in code_roots]
    return effective_roots, cwd, True


@dataclass
class QueueItem:
    seq: int
    topic: str
    agent: Optional[str]
    prompt: str
    context_history: list[dict]
    harness: Optional[str] = None
    provider: Optional[str] = None
    model: Optional[str] = None
    effort: Optional[str] = None
    backend: Optional[str] = None
    cwd: Optional[str] = None
    source_cwd: Optional[str] = None
    configured_cwd: Optional[str] = None
    code_roots: Optional[list[str]] = None
    timeout: Optional[int] = None
    resume_session_id: Optional[str] = None
    adhoc: bool = False
    lookback: int = 0
    msg_id: Optional[int] = None
    display_prompt: Optional[str] = None
    worktree_setup_elapsed_ms: Optional[float] = None
    worktree_isolated: bool = False
    native_shell: bool = False
    shell_pinned_contents: Optional[list[str]] = None
    shell_attached_paths: Optional[list[str]] = None
    env_owner: Optional[str] = field(default=None, repr=False)
    prior_shells: tuple = field(default=(), repr=False)
    release_shell: Optional[Callable] = field(default=None, repr=False)
    shell_owner: Optional[str] = field(default=None, repr=False)
    shell_topic_memory: Optional[str] = None
    watch_run_id: Optional[str] = None
    refresh_session_at_start: bool = False
    codex_binding: Optional[Binding] = None
    approved_runtime: Optional[provider_policy.Runtime] = None
    out_q: asyncio.Queue = field(default_factory=asyncio.Queue)
    peer_runtime_fingerprint: Optional[str] = None


class TopicWorker:
    def __init__(self, topic: str, on_queue_changed: Optional[Callable[[], None]] = None, coordinator=None):
        self.topic = topic
        self.coordinator = coordinator
        self._on_queue_changed = on_queue_changed
        self.q: asyncio.Queue = asyncio.Queue()
        self._processing_seq: Optional[int] = None
        self._next_seq: int = 0
        # ADR-0037: last model this lane dispatched — only meaningful for a
        # provider-scoped (parallel: false) lane, unused/always None otherwise.
        self._last_local_model: Optional[str] = None

    def start(self):
        asyncio.create_task(self._run(), name=f"squid-worker-{self.topic}")

    def position_of(self, seq: int) -> int:
        """Returns 0 if the item is being processed (or worker is idle), N if N items are ahead.
        Counts actual live queue entries rather than subtracting seq numbers — a
        cancelled/drained item's seq isn't reassigned to the items behind it, so
        seq arithmetic overcounts by however many ahead-of-it items were removed.
        """
        if self._processing_seq is None or seq == self._processing_seq:
            return 0  # worker is idle, or this is the item currently running
        for idx, item in enumerate(self.q._queue):
            if item is not None and item.seq == seq:
                return idx + 1
        return 0

    def queue_depth(self) -> int:
        return self.q.qsize()

    def queue_items(self) -> list[dict]:
        """Peek at pending items without consuming them."""
        items = list(self.q._queue)  # deque peek — non-destructive
        return [
            {
                "topic": it.topic,
                "agent": it.agent,
                "msg_id": it.msg_id,
                "position": idx + 1,
                "prompt_preview": (
                    ((it.display_prompt or it.prompt)[:80] + "…")
                    if len(it.display_prompt or it.prompt) > 80
                    else (it.display_prompt or it.prompt)
                ),
            }
            for idx, it in enumerate(items) if it is not None
        ]

    async def enqueue(self, item: QueueItem) -> int:
        item.seq = self._next_seq
        self._next_seq += 1
        await self.q.put(item)
        if self._on_queue_changed:
            self._on_queue_changed()
        return item.seq

    def drain(
        self,
        pos: Optional[int] = None,
        topic: Optional[str] = None,
        msg_id: Optional[int] = None,
        *,
        agent: Optional[str] = None,
        adhoc: Optional[bool] = None,
    ) -> int:
        """Remove pending items from the queue (not the currently-running one).
        msg_id=N  → remove that exact queued message
        pos=None  → drain all
        pos=N>0   → remove Nth item (1-based, from front)
        pos=N<0   → remove Nth item from end (-1=last, -2=second-to-last, …)
        Cancelled items get an error sentinel so waiting SSE clients close cleanly.

        topic, if given, scopes both pos indexing and the pos=None case to only
        that topic's items. Needed for provider-scoped lanes (ADR-0037) shared
        by multiple topics — draining topic A must not touch topic B's items
        sitting in the same shared lane. No-op filter for exclusive lanes,
        where every item already belongs to the one topic that owns them.
        """
        from .stats_db import mark_assistant_cancelled
        pending = []
        while not self.q.empty():
            try:
                pending.append(self.q.get_nowait())
            except asyncio.QueueEmpty:
                break

        def _cancel(item):
            if item.release_shell:
                item.release_shell()
            if item.msg_id:
                mark_assistant_cancelled(item.msg_id, "Cancelled before start")
            item.out_q.put_nowait({"_error": "Cancelled"})
            item.out_q.put_nowait(None)

        def _in_scope(item):
            return ((topic is None or item.topic == topic)
                    and (agent is None or item.agent == agent)
                    and (adhoc is None or item.adhoc == adhoc))

        real = [i for i in pending if i is not None]

        if msg_id is not None:
            removed = 0
            for item in real:
                if _in_scope(item) and item.msg_id == msg_id:
                    _cancel(item)
                    removed += 1
                else:
                    self.q.put_nowait(item)
            if removed and self._on_queue_changed:
                self._on_queue_changed()
            return removed

        if pos is None:
            removed = 0
            for item in real:
                if _in_scope(item):
                    _cancel(item)
                    removed += 1
                else:
                    self.q.put_nowait(item)
            if removed and self._on_queue_changed:
                self._on_queue_changed()
            return removed

        scoped_indices = [i for i, item in enumerate(real) if _in_scope(item)]
        if not scoped_indices:
            for item in real:
                self.q.put_nowait(item)
            return 0

        # Convert to 0-based index within the scoped subsequence.
        idx = (pos - 1) if pos > 0 else pos
        if idx < -len(scoped_indices) or idx >= len(scoped_indices):
            for item in real:
                self.q.put_nowait(item)
            return 0

        target_idx = scoped_indices[idx]
        for i, item in enumerate(real):
            if i == target_idx:
                _cancel(item)
            else:
                self.q.put_nowait(item)
        if self._on_queue_changed:
            self._on_queue_changed()
        return 1

    async def _sync_local_model(self, provider, model: str, out_q: asyncio.Queue, msg_id: Optional[int] = None) -> None:
        """ADR-0037: active load/unload for a provider-scoped local-model
        lane. Checks residency via Ollama's `GET /api/ps`, emits a
        `"loading"` event (before dispatch) if the target model isn't
        resident or this lane is switching to a different model than it
        last dispatched, and actively unloads the outgoing model
        (`keep_alive: 0`) on a switch instead of waiting on Ollama's own
        idle-eviction timer. Ollama-specific — `/api/ps`/`keep_alive` are
        its API, not a generic local-model-server contract; fine since it's
        the only local backend in scope for this ADR."""
        import httpx
        base_url = (provider.base_url or "").rstrip("/")
        native_base = base_url[:-3] if base_url.endswith("/v1") else base_url
        prev_model = self._last_local_model

        resident: set[str] = set()
        try:
            async with httpx.AsyncClient(timeout=5) as client:
                r = await client.get(f"{native_base}/api/ps")
            if r.status_code == 200:
                resident = {
                    _ollama_model_key(m["model"])
                    for m in r.json().get("models", []) if m.get("model")
                }
        except Exception:
            log.debug("Ollama /api/ps check failed for provider=%s", provider.id, exc_info=True)

        model_key = _ollama_model_key(model)
        switching = bool(prev_model) and _ollama_model_key(prev_model) != model_key
        if model_key not in resident or switching:
            payload = {"to": model}
            if switching:
                payload["from"] = prev_model
            if msg_id is not None:
                from .stats_db import insert_run_event
                # seq=3: reserved slot before _process's own run_seq counter
                # (which starts at 4, see below) so a reconnecting/
                # flow-dispatched client can see load state on replay. Must be
                # >= 0 since get_run_events()'s default after_seq=-1 filter is
                # seq > after_seq, which would silently drop negative seqs.
                insert_run_event(msg_id, 3, "loading", json.dumps(payload))
            await out_q.put({"_loading": payload})

        if switching:
            try:
                async with httpx.AsyncClient(timeout=5) as client:
                    await client.post(
                        f"{native_base}/api/chat",
                        json={"model": prev_model, "messages": [], "keep_alive": 0},
                    )
            except Exception:
                log.debug("Ollama unload failed for model=%s provider=%s", prev_model, provider.id, exc_info=True)

        self._last_local_model = model

    async def _run(self):
        while True:
            item = await self.q.get()
            if item is None:
                break
            if self._on_queue_changed:
                self._on_queue_changed()
            self._processing_seq = item.seq
            try:
                # The processing event starts the detached shell drain timeout.
                for done in item.prior_shells:
                    await done.wait()
                if item.msg_id is not None:
                    from .stats_db import insert_run_event
                    insert_run_event(item.msg_id, 2, "processing", json.dumps({"topic": item.topic}))
                await item.out_q.put({"_processing": {"topic": item.topic}})
                if self.coordinator is None:
                    await self._process(item)
                else:
                    async with self.coordinator(item) as admitted:
                        if admitted:
                            await self._process(item)
                        else:
                            from .watch_dispatch import defer_run
                            await defer_run(item.watch_run_id)
                            await item.out_q.put({'_error': 'Watch deferred for user work'})
                            await item.out_q.put(None)
            except Exception as exc:
                log.exception("Worker bug (topic=%s)", self.topic)
                await item.out_q.put({"_error": str(exc)})
                await item.out_q.put(None)
            finally:
                if item.release_shell:
                    item.release_shell()
                self._processing_seq = None
                if item.msg_id is not None:
                    from .routes import worker_finished
                    from .watch_async import call
                    try:
                        await call(worker_finished, item.msg_id)
                    except Exception:
                        log.exception('Route worker accounting failed msg_id=%s', item.msg_id)
            self.q.task_done()

    def _trigger_chain_continuation(self, msg_id: int, error: Optional[str] = None) -> None:
        """Fire-and-forget: if msg_id is a step in a Squid Flow route chain
        with more steps to run, dispatch the next one server-side. Runs
        independent of this worker's own queue so it never blocks the next
        queued item. See agent/flow.py."""
        from . import flow

        async def _run():
            try:
                if error and await flow.complete_durable_step(msg_id, error=error):
                    return
                await flow.continue_chain(msg_id)
            except Exception:
                log.exception("flow completion hook failed msg_id=%s", msg_id)

        asyncio.create_task(_run(), name=f"squid-chain-{msg_id}")

    async def _process(self, item: QueueItem):
        completion_success = False
        completion_reason = "turn_failed_or_cancelled"
        from .runners import CLIError, CLIAuthRequired, effective_protocol, runner_for_agent
        from .config import SQUID_HOME, WORKTREE_ISOLATION_ENABLED
        from .continuations import child_owner
        continuation_owner = await asyncio.to_thread(child_owner, item.msg_id)
        if item.watch_run_id and not continuation_owner:
            from .watch_dispatch import refresh_run
            refreshed = await refresh_run(item.watch_run_id)
            if refreshed is None:
                await item.out_q.put({'_error': 'Watch authorization or source changed'})
                await item.out_q.put(None)
                return
            item.prompt = refreshed
            item.display_prompt = refreshed
        from .context import assemble_runtime, runtime_prompt
        from .resolve import resolve_agent, split_agent_ref
        from .stats_db import (
            get_completed_run_status_raw,
            get_agent_home_mode,
            get_completed_run_text,
            get_topic_session,
            rebind_pending_assistant_session,
            insert_run_event,
            _utc_now_iso,
            update_assistant_message,
            save_stats,
            set_topic_session,
            clear_topic_session,
            get_message,
            get_worktrees,
        )
        from .git_changes import prepare_trackers
        from . import task_workspaces
        try:
            task = await asyncio.to_thread(task_workspaces.for_turn, item.msg_id)
            if task:
                if not WORKTREE_ISOLATION_ENABLED or item.native_shell:
                    raise RuntimeError('task workspace requires isolated editing')
                if item.worktree_isolated:
                    raise RuntimeError('task turn isolation must be prepared by worker')
                item.code_roots = [task['worktree_path']]
                item.cwd = item.source_cwd = task['worktree_path']
                item.adhoc, item.resume_session_id = True, None
        except RuntimeError as exc:
            update_assistant_message(item.msg_id, str(exc), None, 'error', only_if_pending=True)
            await item.out_q.put({'_error': str(exc)})
            await item.out_q.put(None)
            return

        from . import codex_subscription, sandbox_home
        binding = item.codex_binding
        def check_provider_policy(resolved, rule):
            if item.peer_runtime_fingerprint is not None and resolved.fingerprint != item.peer_runtime_fingerprint:
                raise ValueError("Remote provider settings changed. Refresh the host before retrying.")
            decision = rule.decision(resolved.provider.id) if rule else None
            if decision:
                fingerprint = (codex_subscription.session_fingerprint(resolved.fingerprint, binding)
                               if binding else resolved.fingerprint)
                runtime = provider_policy.Runtime(item.topic, item.agent, fingerprint, item.model,
                                                  codex_subscription.agent_revision(item.agent))
                if decision != "provider_approval_required" or item.approved_runtime != runtime:
                    raise ValueError(provider_policy.detail(decision, item.topic, item.agent, resolved.provider.id))

        try:
            if binding is not None and binding.revision != codex_subscription.agent_revision(item.agent):
                raise ValueError("Subscription provider changed while queued. Resubmit the turn.")
            harness, provider = split_agent_ref(item.harness or item.backend, item.provider)
            resolved = resolve_agent(harness, provider)
            rule = None if item.native_shell else provider_policy.rule_for(item.topic)
            check_provider_policy(resolved, rule)
            # Reject revoked or stale peer scope before touching a worktree.
            if "." in item.topic:
                from .peer_conversations import check_launch
                await asyncio.to_thread(check_launch, item.topic, item.agent, item.msg_id, item.code_roots)
            from .effort import effort_args
            selected_effort_args = () if item.native_shell else effort_args(
                harness, resolved.provider.id, item.model, item.effort
            )
        except ValueError as exc:
            if item.msg_id is not None and (binding is not None or item.peer_runtime_fingerprint is not None):
                if binding is not None:
                    rebind_pending_assistant_session(item.msg_id, None)
                update_assistant_message(item.msg_id, str(exc), None, "error", only_if_pending=True)
            await item.out_q.put({"_error": str(exc)})
            await item.out_q.put(None)
            return
        from .runners import run_native_shell
        runner = run_native_shell if item.native_shell else runner_for_agent(resolved, adhoc=item.adhoc)
        if runner is None:
            await item.out_q.put({"_error": f"Harness {resolved.harness!r} protocol {resolved.protocol!r} is not supported"})
            await item.out_q.put(None)
            return
        try:
            backend_env = resolved.execution_env(model=item.model)
        except ValueError as exc:
            await item.out_q.put({"_error": str(exc)})
            await item.out_q.put(None)
            return

        codex_home = None
        session_codex_home = None
        runtime_fingerprint = resolved.fingerprint
        check_codex_binding = not item.native_shell and (
            harness in {"codex", "claudecode"} or binding is not None
            or (harness == "antigravity" and resolved.provider.dedicated_login)
        )
        if check_codex_binding and resolved.provider.dedicated_login and binding is None:
            await item.out_q.put({"_error": "Dedicated subscription turn is missing its provider binding. Resubmit the turn."})
            await item.out_q.put(None)
            return
        dedicated = bool(binding and binding.dedicated)
        if check_codex_binding and binding is not None:
            try:
                if binding.error:
                    raise ValueError(binding.error)
                if binding.account == codex_subscription.CLAUDE_UNVERIFIED:
                    raise ValueError(codex_subscription.CLAUDE_UNVERIFIED_DETAIL)
                if resolved.provider.dedicated_login != dedicated or binding.harness != harness:
                    raise ValueError("Subscription provider changed while queued. Resubmit the turn.")
                mode = get_agent_home_mode(item.agent) if item.agent else "user_home"
                if dedicated:
                    if mode != "user_home":
                        raise ValueError("Dedicated subscription login requires User Home")
                    codex_home = codex_subscription.ensure_home(resolved.provider.id, harness)
                    if codex_home != binding.home:
                        raise ValueError("Subscription store changed while queued. Resubmit the turn.")
                    runtime_fingerprint = codex_subscription.session_fingerprint(resolved.fingerprint, binding)
                    session_codex_home = str(codex_home)
                elif harness == "codex":
                    effective_home = sandbox_home.sandbox_home_path(item.agent) if mode == "blank_home" else Path.home()
                    configured_home = backend_env.get("CODEX_HOME", os.environ.get("CODEX_HOME"))
                    session_codex_home = str(Path(configured_home or effective_home / ".codex").expanduser().resolve())
            except (ValueError, OSError) as exc:
                if item.msg_id is not None:
                    rebind_pending_assistant_session(item.msg_id, None)
                update_assistant_message(item.msg_id, str(exc), None, "error", only_if_pending=True)
                await item.out_q.put({"_error": str(exc)})
                await item.out_q.put(None)
                return

        # Session-dependent state is authoritative when this FIFO item starts,
        # not when its HTTP request entered the queue. A prior queued turn may
        # have established or replaced the session (and its cwd) meanwhile.
        if item.refresh_session_at_start and item.agent and not item.adhoc:
            item.resume_session_id = None
            item.cwd = item.configured_cwd
            item.source_cwd = item.configured_cwd
            stored = get_topic_session(item.topic, item.agent)
            if stored:
                stored_fingerprint = stored.get("runtime_fingerprint")
                # Shell turns borrow the cwd without binding to the model's login.
                if not item.native_shell and (
                    (binding and not binding.can_reuse)
                    or ((stored_fingerprint or dedicated) and stored_fingerprint != runtime_fingerprint)
                ):
                    clear_topic_session(item.topic, item.agent)
                else:
                    item.cwd = stored["cwd"]
                    item.source_cwd = stored["cwd"]
                    if not item.native_shell:
                        item.resume_session_id = stored["session_id"]
            if not item.native_shell and item.msg_id is not None:
                if not rebind_pending_assistant_session(item.msg_id, item.resume_session_id):
                    # The row was cancelled or otherwise finalized after it
                    # left the FIFO. Do not start a runner for a dead turn.
                    await item.out_q.put({"_error": "Cancelled before start"})
                    await item.out_q.put(None)
                    return

        if not resolved.provider.parallel and item.model:
            await self._sync_local_model(resolved.provider, item.model, item.out_q, msg_id=item.msg_id)

        # 0, 1, 2, and 3 are reserved for meta, queued, processing, and loading.
        run_seq = 4
        raw = ""
        status_raw = ""
        tool_events: list[dict] = []
        session_id: Optional[str] = None

        async def _emit_tool(tool: dict):
            nonlocal run_seq
            tool_events.append(tool)
            insert_run_event(item.msg_id, run_seq, "tool", json.dumps(tool))
            await item.out_q.put({"_tool": tool})
            run_seq += 1

        async def _emit_text(text: str):
            nonlocal run_seq, raw
            if not text:
                return
            raw += text
            insert_run_event(item.msg_id, run_seq, "text", text)
            await item.out_q.put(text)
            run_seq += 1

        proc_cwd = item.cwd or SQUID_HOME  # subprocess working dir (may be a worktree path)
        display_cwd = item.source_cwd or proc_cwd  # source repo path for stats/UI
        tracking_roots = item.code_roots or []
        if WORKTREE_ISOLATION_ENABLED and item.agent and item.msg_id and item.code_roots and not item.worktree_isolated:
            repo_roots = await _repo_roots_for_code_roots(item.code_roots)
            if repo_roots:
                from .worktree import blocker_message, settle_worktrees_before_turn

                blockers = await settle_worktrees_before_turn(item.topic, repo_roots)
                if blockers:
                    for tool in worktree_blocker_tools(blockers):
                        await _emit_tool(tool)
                    blocker_desc = "; ".join(
                        f"{b.get('worktree_path') or b.get('repo_root')} ({b.get('status')})" for b in blockers
                    )
                    err_text = f"Blocked: {blocker_message(blockers)} — {blocker_desc}"
                    update_assistant_message(
                        item.msg_id, err_text, None, "error",
                        context=json.dumps(tool_events) if tool_events else None,
                        status_raw=status_raw,
                        only_if_pending=True,
                    )
                    await item.out_q.put({"_error": err_text})
                    await item.out_q.put(None)
                    return

            setup_started_at = time.perf_counter()
            try:
                tracking_roots, proc_cwd, item.worktree_isolated = await _setup_worktrees(
                    item.code_roots, item.cwd, item.topic, str(item.msg_id)
                )
            except (RuntimeError, OSError) as exc:
                error = f"Worktree setup failed: {exc}"
                update_assistant_message(item.msg_id, error, None, "error", only_if_pending=True)
                await item.out_q.put({"_error": error})
                await item.out_q.put(None)
                return
            item.worktree_setup_elapsed_ms = (time.perf_counter() - setup_started_at) * 1000
            display_cwd = item.source_cwd or (item.cwd or SQUID_HOME)
        if task:
            if not item.worktree_isolated:
                error = 'task workspace isolation failed; execution blocked'
                update_assistant_message(item.msg_id, error, None, 'error', only_if_pending=True)
                await item.out_q.put({'_error': error})
                await item.out_q.put(None)
                return
            proc_cwd = tracking_roots[0]

        worktree_sources: dict[str, str] = {}
        if item.msg_id:
            try:
                wt_records = await asyncio.to_thread(get_worktrees, item.topic, str(item.msg_id))
                worktree_sources = {
                    rec["worktree_path"]: rec["repo_root"]
                    for rec in wt_records
                }
            except Exception:
                log.debug("worktree lookup skipped topic=%s msg_id=%s", item.topic, item.msg_id, exc_info=True)
        source_roots = [remap_worktree_paths(root, worktree_sources) for root in item.code_roots or []]
        from .topic_env import store
        env_owner = item.env_owner if not continuation_owner else None
        scoped_agent = (env_owner and not item.native_shell
                        and resolved.harness in {"codex", "claudecode"})
        protocol = effective_protocol(resolved, adhoc=item.adhoc)
        if scoped_agent and protocol == "interactive-cli" and store.snapshot((env_owner, item.topic))[1]:
            # Never put credentials in an interactive process or its cache key.
            if resolved.harness == "claudecode":
                from .runners import retire_claude_session
                await retire_claude_session(item.topic, item.agent or "")
            runner = runner_for_agent(resolved, adhoc=True)
            protocol = "oneshot-cli"
        runtime_blocks = assemble_runtime(
            protocol=protocol,
            native_shell=item.native_shell,
            code_roots=tracking_roots,
            worktree_isolated=item.worktree_isolated,
            backing_roots=item.code_roots if item.worktree_isolated else None,
        )
        effective_prompt = runtime_prompt(runtime_blocks, item.prompt)

        # A stop can arrive while worktree/session preparation is still in
        # progress, before the CLI process exists in the process registry.
        # Honour the durable message status at the last boundary before spawn
        # so that a successfully cancelled turn cannot start afterward.
        if item.msg_id is not None:
            message_row = await asyncio.to_thread(get_message, item.msg_id)
            if message_row and message_row.get("status") != "pending":
                await item.out_q.put({"_error": "Cancelled before start"})
                await item.out_q.put(None)
                return

        git_trackers = await asyncio.to_thread(
            prepare_trackers,
            tracking_roots,
            topic=item.topic,
            agent=item.agent,
            adhoc=item.adhoc,
            msg_id=item.msg_id,
            worktree_sources=worktree_sources,
        )
        effective_cwd = proc_cwd
        kwargs: dict = dict(
            history=item.context_history, model=item.model,
            cwd=effective_cwd,
            topic=item.topic, agent=item.agent or "",
            response_timeout=item.timeout,
            adhoc=item.adhoc, msg_id=item.msg_id,
            prompt_preview=item.display_prompt,
            backend_id=resolved.harness, backend_env=backend_env,
            backend_settings=resolved.harness_settings(), backend_args=resolved.args + selected_effort_args,
        )
        if codex_home is not None:
            kwargs.update(
                codex_home=codex_home, codex_account=binding.account,
                subscription_revision=binding.revision,
            )
        if item.native_shell:
            kwargs = dict(
                cwd=effective_cwd, topic=item.topic, agent=item.agent or "",
                msg_id=item.msg_id,
                pinned_contents=item.shell_pinned_contents or [],
                attached_paths=item.shell_attached_paths or [],
                shell_owner=item.shell_owner, topic_memory=item.shell_topic_memory,
            )
        if env_owner and (item.native_shell or (scoped_agent and protocol == "oneshot-cli")):
            kwargs["env_owner"] = env_owner
        if protocol.startswith("interactive-") and not item.adhoc:
            kwargs["interactive_idle_timeout_s"] = resolved.interactive.idle_timeout_seconds
        if item.resume_session_id:
            kwargs["resume_session_id"] = item.resume_session_id

        response_remapper = _StreamingWorktreePathRemapper(worktree_sources)
        worktree_turn_trees: dict[tuple[str, str], str] = {}
        stream_error = False

        async def _emit_git_diff():
            if not git_trackers:
                return
            emitted = False
            no_change_tool: Optional[dict] = None
            for tracker in git_trackers:
                try:
                    try:
                        tool = await asyncio.to_thread(tracker.build_event)
                        work_tree = getattr(tracker, "work_tree", None)
                        event_repo_root = getattr(tracker, "event_repo_root", None)
                        head_tree = getattr(tracker, "head_tree", None)
                        if work_tree and event_repo_root and work_tree != event_repo_root and head_tree:
                            worktree_turn_trees[
                                (str(event_repo_root.resolve()), str(work_tree.resolve()))
                            ] = head_tree
                        if not tool and no_change_tool is None:
                            no_change_tool = tracker.build_no_change_event()
                    finally:
                        await asyncio.to_thread(tracker.cleanup)
                except Exception:
                    log.exception("Failed to build git diff for msg_id=%s", item.msg_id)
                    continue
                if tool:
                    await _emit_tool(tool)
                    emitted = True
            if not emitted and no_change_tool:
                await _emit_tool(no_change_tool)

        async def _check_launch_scope():
            from .peer_conversations import check_launch
            if "." in item.topic:
                await asyncio.to_thread(check_launch, item.topic, item.agent, item.msg_id, item.code_roots)
            from . import continuations, flow
            if not await asyncio.to_thread(flow.execution_allowed, item.msg_id):
                raise RuntimeError('Flow execution no longer authorized')
            await asyncio.to_thread(task_workspaces.for_turn, item.msg_id)
            await asyncio.to_thread(task_workspaces.check_recovery, item.msg_id, effective_cwd)
            if not await asyncio.to_thread(continuations.check_execution_scope, item.msg_id,
                                           execution_scope['code_roots'], execution_scope['configured_cwd'],
                                           protocol=protocol):
                raise RuntimeError('Continuation execution is no longer authorized.')
            if item.watch_run_id:
                from .watch_dispatch import authorized_run
                if not await authorized_run(item.watch_run_id):
                    raise RuntimeError('Watch authorization changed before execution')

        async def _stream(prompt, **kw):
            nonlocal run_seq, session_id, raw, status_raw, stream_error
            delivery = None
            # Every launch, including fresh-session fallback, needs current
            # authority. A failed resume may have yielded to a stop or revoke.
            await _check_launch_scope()
            if not item.native_shell:
                from .turn_context import bound_continuation_context, launch_context
                additions, delivery = await asyncio.to_thread(
                    launch_context, item.msg_id, kw.get('resume_session_id'), runtime_blocks, kw.get('history'))
                prompt, kw['history'] = bound_continuation_context(prompt, additions, delivery, kw.get('history'))
            if item.msg_id is not None:
                message = await asyncio.to_thread(get_message, item.msg_id)
                if message and message['status'] != 'pending':
                    raise RuntimeError('Cancelled before start')
            if not item.native_shell:
                from .continuations import launch_timeout
                now = None
                if item.watch_run_id:
                    from .server import app
                    now = app.state.watch_service.clock()
                kw['response_timeout'] = await asyncio.to_thread(launch_timeout, item.msg_id,
                    kw['response_timeout'], item.watch_run_id, now)
            # Record after cancellation/timeout checks, immediately before the
            # attempt. Fresh retries get their own source delivery snapshot.
            async def record_launch_tools(tools):
                nonlocal run_seq
                if binding is not None and binding.revision != codex_subscription.agent_revision(item.agent):
                    raise CLIError("Subscription provider changed before launch. Resubmit the turn.")
                if not item.native_shell:
                    try:
                        rule = provider_policy.rule_for(item.topic)
                        if rule or item.peer_runtime_fingerprint is not None:
                            current_runtime = resolve_agent(harness, provider)
                            check_provider_policy(current_runtime, rule)
                            if current_runtime.fingerprint != resolved.fingerprint:
                                raise ValueError("Provider changed before launch. Resubmit the turn.")
                    except ValueError as exc:
                        raise CLIError(str(exc)) from exc
                if delivery is not None and item.msg_id is not None:
                    tools = dict(tools)
                    delivery['instructions'] = tools.pop('instructions', []) + delivery['instructions']
                    delivery['tools'] = tools
                    insert_run_event(item.msg_id, run_seq, 'context', json.dumps(delivery))
                    run_seq += 1
            from .watch_launch import run as run_with_watch_credentials
            from contextlib import aclosing
            async with aclosing(run_with_watch_credentials(
                runner, prompt,
                persistent=not item.native_shell and protocol != "oneshot-cli",
                shell=item.native_shell,
                continuation_scope=execution_scope,
                on_launch=record_launch_tools,
                request_text=item.display_prompt if item.display_prompt is not None else item.prompt,
                **kw,
            )) as stream:
                async for chunk in stream:
                    if isinstance(chunk, dict):
                        if "_stats" in chunk:
                            inner = chunk["_stats"]
                            session_id = inner.get("session_id")
                            enriched = {k: v for k, v in inner.items() if k != "session_id"}
                            enriched["adhoc"] = item.adhoc
                            enriched["lookback"] = item.lookback
                            enriched["harness"] = resolved.harness
                            enriched["provider"] = resolved.provider.id
                            if session_id:
                                turn_model = enriched.get("model") or item.model
                                save_stats(session_id, enriched, topic=item.topic, agent=item.agent,
                                           harness=resolved.harness, provider=resolved.provider.id,
                                           model=turn_model,
                                           cwd=display_cwd,
                                           lookback=item.lookback, codex_home=session_codex_home,
                                           dedicated_codex=dedicated)
                                if item.agent and not item.adhoc and (
                                    binding is None or (binding.can_reuse and binding.revision
                                    == codex_subscription.agent_revision(item.agent))
                                ):
                                    set_topic_session(
                                        item.topic, item.agent, session_id,
                                        display_cwd,
                                        runtime_fingerprint,
                                    )
                                enriched["session_id"] = session_id
                                enriched["cwd"] = display_cwd
                                enriched["model"] = turn_model
                            completed_at = _utc_now_iso()
                            enriched["completed_at"] = completed_at
                            insert_run_event(item.msg_id, run_seq, "stats", json.dumps(enriched), created_at=completed_at)
                            await item.out_q.put({"_stats": enriched})
                        elif "_tool" in chunk:
                            await _emit_tool(chunk["_tool"])
                            continue
                        elif "_status" in chunk:
                            status_raw += chunk["_status"]
                            insert_run_event(item.msg_id, run_seq, "status", chunk["_status"])
                            await item.out_q.put(chunk)
                        elif "_error" in chunk:
                            stream_error = True
                            insert_run_event(item.msg_id, run_seq, "error", chunk["_error"])
                            await item.out_q.put(chunk)
                        elif "_diag" in chunk:
                            insert_run_event(item.msg_id, run_seq, "diag", json.dumps(chunk["_diag"]))
                    else:
                        await _emit_text(response_remapper.feed(chunk))
                        continue
                    run_seq += 1
            await _emit_text(response_remapper.flush())

        try:
            from . import continuations
            execution_scope = await asyncio.to_thread(task_workspaces.execution_scope, item.msg_id,
                                                      source_roots, item.configured_cwd)
            # Revalidate the immutable destination after filesystem/tracker setup.
            await _check_launch_scope()
            # prepare_trackers may perform filesystem and git work after the
            # earlier cancellation check. Recheck at the final async boundary
            # before asking the runner to create its process.
            if item.msg_id is not None:
                message_row = await asyncio.to_thread(get_message, item.msg_id)
                if message_row and message_row.get("status") != "pending":
                    for tracker in git_trackers:
                        await asyncio.to_thread(tracker.cleanup)
                    await item.out_q.put({"_error": "Cancelled before start"})
                    await item.out_q.put(None)
                    return
            if item.watch_run_id and not continuation_owner:
                from .watch_dispatch import confirm_run
                if not await confirm_run(item.watch_run_id):
                    for tracker in git_trackers:
                        await asyncio.to_thread(tracker.cleanup)
                    await item.out_q.put({'_error': 'Watch authorization changed before execution'})
                    await item.out_q.put(None)
                    return
            try:
                await _stream(effective_prompt, **kwargs)
            except CLIError as exc:
                exc_str = str(exc)
                if item.resume_session_id and "No conversation found" in exc_str:
                    status = (
                        f"Session not found — starting fresh\n"
                        f"  session: {item.resume_session_id}\n"
                        f"  cwd: {effective_cwd}\n"
                        f"  harness: {item.harness}"
                        + (f"  model: {item.model}" if item.model else "")
                    )
                    insert_run_event(item.msg_id, run_seq, "status", status)
                    run_seq += 1
                    await item.out_q.put({"_status": status})
                    kwargs.pop("resume_session_id", None)
                    await _stream(effective_prompt, **kwargs)
                elif item.resume_session_id and "prompt is too long" in exc_str.lower():
                    if item.agent and not item.adhoc and (
                        binding is None or binding.revision == codex_subscription.agent_revision(item.agent)
                    ):
                        clear_topic_session(item.topic, item.agent)
                    status = (
                        f"Session context window exceeded — starting fresh\n"
                        f"  session: {item.resume_session_id}\n"
                        f"  cwd: {effective_cwd}\n"
                        f"  harness: {item.harness}"
                        + (f"  model: {item.model}" if item.model else "")
                    )
                    insert_run_event(item.msg_id, run_seq, "status", status)
                    run_seq += 1
                    await item.out_q.put({"_status": status})
                    kwargs.pop("resume_session_id", None)
                    await _stream(effective_prompt, **kwargs)
                else:
                    raise

            if raw.strip().lower() == "prompt is too long" and item.agent and not item.adhoc and (
                binding is None or binding.revision == codex_subscription.agent_revision(item.agent)
            ):
                clear_topic_session(item.topic, item.agent)

            await _emit_git_diff()
            from . import continuations
            if continuations.read_only(item.msg_id) and any(
                    tool.get('name') == 'GitDiff' and tool.get('files') for tool in tool_events):
                # Reuse the existing manual-attention status so both cleanup and
                # admission settlement retain these edits without promoting them.
                from .stats_db import mark_worktree_status
                for rec in await asyncio.to_thread(get_worktrees, item.topic, str(item.msg_id)):
                    await asyncio.to_thread(mark_worktree_status, item.topic, str(item.msg_id),
                                            rec['repo_root'], 'promotion_failed')
                    await _emit_tool(dict(name='WorktreeSync', status='promotion_failed',
                                          repo=rec['repo_root'], worktree_repo=rec['worktree_path'],
                                          reason='git_only_edit'))
                raise RuntimeError('Git-only continuation changed files; sync blocked. Inspect any Git effects before retrying.')

            worktree_sync_elapsed_ms: Optional[float] = None
            worktree_sync_statuses: list[str] = []
            worktree_sync_repo_count = 0
            sync_evidence_valid = True
            if item.agent and item.msg_id and item.worktree_isolated:
                wt_key = str(item.msg_id)
                from .stats_db import mark_worktree_synced, mark_worktree_status
                from .worktree import base_failure_reason, sync_after_turn, sync_failure_status
                sync_started_at = time.perf_counter() if item.worktree_setup_elapsed_ms is not None else None
                try:
                    wt_records = await asyncio.to_thread(get_worktrees, item.topic, wt_key)
                except Exception:
                    wt_records = []
                    log.debug("worktree sync lookup skipped topic=%s msg_id=%s", item.topic, item.msg_id, exc_info=True)
                worktree_sync_repo_count = len(wt_records)
                sync_evidence_valid = all(
                    any(Path(root).resolve().is_relative_to(Path(rec['worktree_path']).resolve())
                        for rec in wt_records) for root in tracking_roots
                ) and all(Path(rec['worktree_path']).is_dir() for rec in wt_records)
                for rec in wt_records:
                    repo_root = rec["repo_root"]
                    worktree_repo = rec["worktree_path"]
                    sync_status = "pending"
                    sync_reason = ""
                    try:
                        turn_tree = worktree_turn_trees.get(
                            (str(Path(repo_root).resolve()), str(Path(worktree_repo).resolve()))
                        )
                        conflicts = await asyncio.to_thread(
                            sync_after_turn, Path(repo_root), item.topic, wt_key, item.msg_id,
                            request_text=(item.display_prompt or item.prompt),
                            response_text=raw,
                            turn_tree=turn_tree,
                        )
                        if conflicts:
                            log.warning("worktree merge conflicts after turn msg_id=%s: %s", item.msg_id, conflicts)
                            sync_status = "conflict"
                            await asyncio.to_thread(mark_worktree_status, item.topic, wt_key, repo_root, sync_status)
                            await _emit_tool({
                                "name": "WorktreeSync",
                                "status": sync_status,
                                "repo": repo_root,
                                "worktree_repo": worktree_repo,
                                "integration_worktree_path": rec.get("integration_worktree_path"),
                                "conflicts": conflicts,
                            })
                        else:
                            # Merge is done, so the source repo is current — but the worktree
                            # dir itself is left in place. A tool the turn ran may have spawned
                            # a background process still using it as cwd; removal happens later
                            # via worktree.cleanup_worktrees (see TopicDispatcher.dispatch).
                            sync_status = "synced"
                            await asyncio.to_thread(mark_worktree_synced, item.topic, wt_key, repo_root)
                            await _emit_tool({
                                "name": "WorktreeSync",
                                "status": sync_status,
                                "repo": repo_root,
                                "worktree_repo": worktree_repo,
                            })
                    except Exception as exc:
                        sync_status = sync_failure_status(exc)
                        await asyncio.to_thread(mark_worktree_status, item.topic, wt_key, repo_root, sync_status)
                        failed = dict(rec, status=sync_status, agent=wt_key)
                        sync_reason = await asyncio.to_thread(base_failure_reason, failed)
                        if sync_reason and not any(
                            t.get("name") == "GitDiff" and t.get("worktree_repo") == worktree_repo
                            for t in tool_events
                        ):
                            blocker = dict(failed, reason=sync_reason, msg_id=wt_key)
                            await _emit_tool(worktree_blocker_tools([blocker])[0])
                        await _emit_tool({
                            "name": "WorktreeSync",
                            "worktree_reason": sync_reason,
                            "status": sync_status,
                            "repo": repo_root,
                            "worktree_repo": worktree_repo,
                            "integration_worktree_path": rec.get("integration_worktree_path"),
                        })
                        log.exception("worktree sync failed after turn msg_id=%s", item.msg_id)
                    finally:
                        worktree_sync_statuses.append(sync_status)
                        for tool in tool_events:
                            if tool.get("name") == "GitDiff" and tool.get("worktree_repo") == worktree_repo:
                                tool["worktree_status"] = sync_status
                                if sync_reason:
                                    tool["worktree_reason"] = sync_reason
                                if rec.get("integration_worktree_path"):
                                    tool["integration_worktree_path"] = rec.get("integration_worktree_path")
                if sync_started_at is not None:
                    worktree_sync_elapsed_ms = (time.perf_counter() - sync_started_at) * 1000

            if item.worktree_setup_elapsed_ms is not None:
                log.info(
                    "worktree turn timing topic=%s agent=%s msg_id=%s isolated=%s repos=%d setup_ms=%.1f sync_ms=%.1f statuses=%s",
                    item.topic, item.agent, item.msg_id, item.worktree_isolated,
                    worktree_sync_repo_count, item.worktree_setup_elapsed_ms,
                    worktree_sync_elapsed_ms or 0.0,
                    ",".join(worktree_sync_statuses) if worktree_sync_statuses else "-",
                )

            content = raw
            context_json = json.dumps(tool_events) if tool_events else None
            update_assistant_message(item.msg_id, content or "Agent returned no output.", session_id,
                                     "done" if content else "error", context=context_json,
                                     status_raw=status_raw, only_if_pending=True)
            completion_success = bool(content) and not stream_error and sync_evidence_valid and (
                not item.worktree_isolated or (
                    worktree_sync_repo_count > 0 and
                    all(status == 'synced' for status in worktree_sync_statuses)))
            completion_reason = 'completed_and_synced' if completion_success else 'completion_or_sync_failed'
            if not completion_success:
                insert_run_event(item.msg_id, run_seq, "error", completion_reason)
                run_seq += 1
            insert_run_event(item.msg_id, run_seq, "done", None)
            if item.msg_id:
                self._trigger_chain_continuation(
                    item.msg_id, None if completion_success else completion_reason if content else "agent returned no output",
                )

        except Exception as exc:
            completion_success = False
            completion_reason = "turn_failed"
            err_text = str(exc)
            if not isinstance(exc, CLIError):
                log.exception("Unexpected error processing msg_id=%s", item.msg_id)
            if isinstance(exc, CLIAuthRequired):
                # Session isn't corrupted, only auth is missing — clearing it
                # would just throw away context for no benefit once the user
                # logs in and retries.
                # Stable, greppable prefix (not a DB schema change) so the
                # error text alone tells a reconnecting/reloading client
                # which harness needs the in-app auth-session flow, without
                # a separate out-of-band signal that a page reload would lose.
                auth_target = exc.harness_id
                if dedicated:
                    auth_target += f":{resolved.provider.id}"
                err_text = f"[[cli-auth-required:{auth_target}]] {err_text}"
            recovered_content = get_completed_run_text(item.msg_id) if not raw else None
            content = raw or recovered_content or err_text
            try:
                await _emit_git_diff()
            except Exception:
                log.exception("Failed to emit git diff for msg_id=%s", item.msg_id)
            context_json = json.dumps(tool_events) if tool_events else None
            try:
                update_assistant_message(item.msg_id, content, session_id,
                                         "done" if raw or recovered_content else "error", context=context_json,
                                         status_raw=status_raw or get_completed_run_status_raw(item.msg_id),
                                         only_if_pending=True)
                insert_run_event(item.msg_id, run_seq, "error", err_text)
            except Exception:
                pass
            if item.msg_id:
                self._trigger_chain_continuation(item.msg_id, err_text)
            await item.out_q.put({"_error": err_text})

        finally:
            from . import continuations
            if item.msg_id:
                await asyncio.to_thread(continuations.complete, item.msg_id,
                                        completion_success, completion_reason)
            await item.out_q.put(None)


class TopicDispatcher:
    def __init__(self, queue_change_listener: Optional[Callable[[list[dict]], None]] = None):
        self._workers: dict[str, TopicWorker] = {}
        self._adhoc_counter: int = 0
        self._queue_change_listener = queue_change_listener
        self._topic_condition = asyncio.Condition()
        self._normal_active = {}
        self._normal_waiting = {}
        self._watch_active = set()
        self._pending_shells = {}

    def busy_topics(self):
        queued = {item.topic for worker in self._workers.values() for item in worker.q._queue
                  if item is not None and not item.watch_run_id}
        return (queued | {topic for topic, count in self._normal_active.items() if count}
                | {topic for topic, count in self._normal_waiting.items() if count} | self._watch_active)

    @asynccontextmanager
    async def coordinate(self, item):
        topic = item.topic
        admitted = False
        async with self._topic_condition:
            if item.watch_run_id:
                if topic not in self.busy_topics():
                    self._watch_active.add(topic)
                    admitted = True
            else:
                self._normal_waiting[topic] = self._normal_waiting.get(topic, 0) + 1
                try:
                    await self._topic_condition.wait_for(lambda: topic not in self._watch_active)
                finally:
                    self._normal_waiting[topic] -= 1
                self._normal_active[topic] = self._normal_active.get(topic, 0) + 1
                admitted = True
        try:
            yield admitted
        finally:
            if admitted:
                async with self._topic_condition:
                    if item.watch_run_id:
                        self._watch_active.discard(topic)
                    else:
                        self._normal_active[topic] -= 1
                    self._topic_condition.notify_all()

    def set_queue_change_listener(self, listener: Optional[Callable[[list[dict]], None]]) -> None:
        self._queue_change_listener = listener

    def _notify_queue_changed(self) -> None:
        if self._queue_change_listener:
            self._queue_change_listener(self.all_queued_items())

    def _get_or_create(self, key: str, topic: str) -> TopicWorker:
        if key not in self._workers:
            worker = TopicWorker(topic, self._notify_queue_changed, self.coordinate)
            worker.start()
            self._workers[key] = worker
        return self._workers[key]

    def _sweep_worktrees(self, topic: str) -> None:
        """Best-effort, non-blocking sweep of worktrees left over from prior
        turns of this topic. Never delays admitting the new turn."""
        from .config import WORKTREE_ISOLATION_ENABLED
        if not WORKTREE_ISOLATION_ENABLED:
            return

        async def _run():
            from .worktree import cleanup_worktrees
            try:
                await cleanup_worktrees(topic)
            except Exception:
                log.exception("worktree sweep failed for topic=%s", topic)
        asyncio.create_task(_run(), name=f"squid-worktree-sweep-{topic}")

    async def dispatch(
        self,
        topic: str,
        prompt: str,
        context_history: list[dict],
        harness: Optional[str] = None,
        provider: Optional[str] = None,
        backend: Optional[str] = None,
        model: Optional[str] = None,
        effort: Optional[str] = None,
        agent: Optional[str] = None,
        cwd: Optional[str] = None,
        source_cwd: Optional[str] = None,
        configured_cwd: Optional[str] = None,
        response_timeout: Optional[int] = None,
        resume_session_id: Optional[str] = None,
        adhoc: bool = False,
        lookback: int = 0,
        msg_id: Optional[int] = None,
        code_roots: Optional[list[str]] = None,
        display_prompt: Optional[str] = None,
        worktree_setup_elapsed_ms: Optional[float] = None,
        worktree_isolated: bool = False,
        native_shell: bool = False,
        shell_pinned_contents: Optional[list[str]] = None,
        shell_attached_paths: Optional[list[str]] = None,
        shell_owner: Optional[str] = None,
        env_owner: Optional[str] = None,
        shell_topic_memory: Optional[str] = None,
        watch_run_id: Optional[str] = None,
        codex_binding: Optional[Binding] = None,
        approved_runtime: Optional[provider_policy.Runtime] = None,
        peer_runtime_fingerprint: Optional[str] = None,
    ) -> tuple[asyncio.Queue, int, TopicWorker]:
        from .resolve import split_agent_ref
        resolved_harness, resolved_provider = split_agent_ref(harness or backend, provider)
        # ADR-0037: agents on a provider marked `parallel: false` (e.g. a
        # single-GPU local Ollama box) share one FIFO lane keyed by provider
        # name — regardless of topic, agent, harness, or adhoc-ness — since
        # the backing resource can't actually serve concurrent requests
        # without thrashing. This is independent of auth.type: a
        # credential-free provider on beefier hardware can set
        # `parallel: true` to opt back into concurrency, and a shared
        # api_key-auth endpoint can set `parallel: false` if it needs
        # serialization too. This is checked before the adhoc branch so
        # adhoc prompts against a serial-only provider queue behind session
        # traffic on that same provider instead of firing in parallel and
        # contending for the same resource. Every other provider keeps
        # today's behavior (adhoc always parallel, session traffic
        # per-(topic, agent) parallel lanes).
        from .harnesses import default_provider_for
        from .providers import get_provider
        try:
            provider_id = resolved_provider or default_provider_for(resolved_harness)
            provider_obj = get_provider(provider_id)
        except KeyError:
            # Unknown harness — let resolve_agent() inside _process
            # surface the real error to the caller as it does today,
            # rather than failing before the item is even enqueued.
            provider_obj = None
        if native_shell:
            # Native commands do not inherit provider-wide serialization: no
            # provider is involved. Normal commands remain sequential in the
            # resolved lane; an explicit adhoc selector opts into parallelism.
            if adhoc:
                self._adhoc_counter += 1
                queue_key = f"__adhoc_{self._adhoc_counter}"
            else:
                queue_key = f"{topic}@{agent}" if agent else topic
        elif provider_obj is not None and not provider_obj.parallel:
            queue_key = f"provider:{provider_obj.id}"
        elif adhoc:
            # Each adhoc message gets its own ephemeral worker — never queued, always parallel.
            self._adhoc_counter += 1
            queue_key = f"__adhoc_{self._adhoc_counter}"
        else:
            queue_key = f"{topic}@{agent}" if agent else topic
        worker = self._get_or_create(queue_key, topic)
        self._sweep_worktrees(topic)
        try:
            rule = None if native_shell else provider_policy.rule_for(topic)
            decision = rule.decision(provider_obj.id if provider_obj else None) if rule else None
            can_bind = decision is None or (decision == "provider_approval_required" and approved_runtime is not None)
        except provider_policy.InvalidPolicy:
            can_bind = False  # The worker reports the policy error before launch.
        if (can_bind and provider_obj is not None and not native_shell
                and (resolved_harness in {"codex", "claudecode"}
                     or (resolved_harness == "antigravity" and provider_obj.dedicated_login))):
            from . import codex_subscription
            if codex_binding is None:
                revision = codex_subscription.agent_revision(agent)
                codex_binding = await asyncio.to_thread(
                    codex_subscription.bind, provider_obj, agent, resolved_harness, revision=revision,
                )
            if codex_binding.dedicated and msg_id is not None:
                from .stats_db import record_codex_provider_home
                record_codex_provider_home(msg_id, str(codex_binding.home), codex_binding.recorded_account, codex_binding.harness)
        item = QueueItem(
            seq=0, topic=topic, agent=agent,
            prompt=prompt, display_prompt=display_prompt, context_history=context_history,
            harness=resolved_harness, provider=resolved_provider, backend=backend,
            model=model, effort=effort, cwd=cwd, source_cwd=source_cwd,
            configured_cwd=configured_cwd,
            code_roots=code_roots, timeout=response_timeout,
            resume_session_id=resume_session_id,
            adhoc=adhoc, lookback=lookback, msg_id=msg_id,
            worktree_setup_elapsed_ms=worktree_setup_elapsed_ms,
            worktree_isolated=worktree_isolated,
            native_shell=native_shell,
            shell_pinned_contents=shell_pinned_contents,
            shell_attached_paths=shell_attached_paths,
            shell_owner=shell_owner, shell_topic_memory=shell_topic_memory,
            refresh_session_at_start=True,
            codex_binding=codex_binding, approved_runtime=approved_runtime,
            peer_runtime_fingerprint=peer_runtime_fingerprint,
            watch_run_id=watch_run_id,
        )
        # Parallel agent and adhoc lanes wait only on earlier shell writes.
        if env_owner and not watch_run_id and peer_runtime_fingerprint is None:
            item.env_owner = env_owner
            key = (env_owner, topic)
            item.prior_shells = tuple(self._pending_shells.get(key, ()))
            if native_shell:
                done = asyncio.Event()
                pending = self._pending_shells.setdefault(key, set())
                pending.add(done)

                def release():
                    pending.discard(done)
                    if not pending:
                        self._pending_shells.pop(key, None)
                    done.set()

                item.release_shell = release
        seq = await worker.enqueue(item)
        position = worker.position_of(seq)
        if msg_id is not None and position > 0:
            from .stats_db import insert_run_event
            # seq=1: ahead of processing/loading (seq=2/3) and _process's own
            # run_seq counter (starts at 4, see _process), so a
            # reconnecting/flow-dispatched client (which never sees the live
            # SSE "queued" poll loop in stream_response) can still tell this
            # turn sat behind others in a FIFO lane. seq=0 is the meta event.
            insert_run_event(msg_id, 1, "queued", json.dumps({"topic": topic, "position": position}))
        return item.out_q, seq, worker

    def _workers_for_topic(self, topic: str) -> list[TopicWorker]:
        """Return all workers holding items for this topic: exclusive
        per-(topic, agent) lanes (key match), plus any provider-scoped
        shared lane (ADR-0037, key f"provider:{name}") currently holding at
        least one queued item for this topic."""
        result = []
        for k, w in self._workers.items():
            if k == topic or k.startswith(f"{topic}@"):
                result.append(w)
            elif k.startswith("provider:") and any(
                item is not None and item.topic == topic for item in w.q._queue
            ):
                result.append(w)
        return result

    def stop_topic(self, topic: str, agent: Optional[str] = None,
                   adhoc: Optional[bool] = None) -> int:
        """Kill running processes matching topic + optional agent/adhoc filters.
        Adhoc stop is LIFO — kills only the most recently started adhoc process."""
        from .runners import active_msg_ids_by_topic, kill_procs_by_topic
        from .stats_db import mark_assistant_cancelled
        for msg_id in active_msg_ids_by_topic(topic, agent=agent, adhoc=adhoc, lifo=(adhoc is True)):
            mark_assistant_cancelled(msg_id, "Cancelled")
        return kill_procs_by_topic(topic, agent=agent, adhoc=adhoc, lifo=(adhoc is True))

    def stopall_topic(self, topic: str, agent: Optional[str] = None,
                      adhoc: Optional[bool] = None) -> dict:
        """Kill running processes + drain queues for topic (scoped by agent/adhoc)."""
        from .runners import active_msg_ids_by_topic, kill_procs_by_topic
        from .stats_db import mark_assistant_cancelled
        for msg_id in active_msg_ids_by_topic(topic, agent=agent, adhoc=adhoc):
            mark_assistant_cancelled(msg_id, "Cancelled")
        killed = kill_procs_by_topic(topic, agent=agent, adhoc=adhoc)
        drained = sum(w.drain(topic=topic, agent=agent, adhoc=adhoc) for w in self._workers_for_topic(topic))
        return {"killed": killed, "drained": drained}

    def drain_topic(
        self,
        topic: str,
        pos: Optional[int] = None,
        msg_id: Optional[int] = None,
    ) -> int:
        """Drain pending items for topic across all agent lanes."""
        return sum(
            w.drain(pos, topic=topic, msg_id=msg_id)
            for w in self._workers_for_topic(topic)
        )

    def all_queued_items(self) -> list[dict]:
        """Return pending (not yet running) items across all topic workers."""
        result = []
        for w in self._workers.values():
            result.extend(w.queue_items())
        return result

    def topics_info(self) -> list[dict]:
        return [
            {
                "name": w.topic,
                "queue_key": k,
                "queue_depth": w.queue_depth(),
                "active": w._processing_seq is not None,
            }
            for k, w in self._workers.items()
        ]
