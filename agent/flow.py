"""
flow.py — Server-side Squid Flow (route chain) continuation.

Route chains (ADR-0032) execute one explicit turn per step, but the step
sequence itself must not depend on a browser tab staying open: TopicWorker
already runs every turn to completion independent of any connected client
(agent/topic_queue.py), persisting through to `chat_messages`/`run_events`.
This module hooks into that same completion point so the *next* chain step
is dispatched the same way, entirely server-side.

Only the v0.1 live subset of ADR-0032 is handled here: zero or one immediate
handoff operator, with origin broadcasts, target fan-out, bare-topic targets,
origin-side joins, and single-round `<>`. Scheduled/repeated edges remain
playground/spec-only until a delayed/repeat dispatcher exists.
"""
import json
import logging
import re
import asyncio
from datetime import datetime, timedelta, timezone
from typing import Optional

from .topic_provider_policy import BLOCK_REASONS
from .stats_db import (
    claim_flow_step,
    get_due_flow_steps,
    get_flow_run,
    get_flow_run_messages,
    get_flow_run_id_for_message,
    get_flow_run_ids_with_row_counts,
    get_flow_step_for_message,
    get_prepared_flow_step_messages,
    get_flow_steps,
    get_running_flow_steps,
    get_active_durable_flow_run_ids,
    get_stale_flow_claims,
    get_message,
    link_flow_step_messages,
    transition_flow_step,
    _utc_now_iso,
)

log = logging.getLogger(__name__)

_NAME = r"[A-Za-z0-9_.-]+"
_ATOM_RE = re.compile(rf"^(?:#({_NAME}))?(?:@({_NAME}))?(!?)$")
_DURATION_RE = re.compile(r"^(\d+)([smhd])$")
_SCHEDULED_DISPATCHES: set[tuple] = set()
_DURABLE_WAKEUPS: set[tuple[str, str]] = set()
_DURABLE_STALE_CLAIM_SECONDS = 600


def chain_route_text(
    topic: str, origin_agent: str, target_agent: str,
    target_fresh: bool = False, origin_fresh: bool = False, operator: str = ">",
    target_topic: Optional[str] = None,
) -> str:
    target_prefix = f"#{target_topic}" if target_topic and target_topic != topic else ""
    return (
        f"#{topic}@{origin_agent}{'!' if origin_fresh else ''}{operator}"
        f"{target_prefix}@{target_agent}{'!' if target_fresh else ''}"
    )


def _parse_atom(text: str) -> Optional[dict]:
    match = _ATOM_RE.match(text)
    if not match or (not match.group(1) and not match.group(2)):
        return None
    if match.group(3) and not match.group(2):
        return None
    return {
        "topic": match.group(1).lower() if match.group(1) else None,
        "agent": match.group(2) or None,
        "fresh": bool(match.group(3)),
    }


def _parse_group(text: str, allow_plus: bool) -> Optional[dict]:
    sep = "+" if "+" in text else "," if "," in text else None
    if "+" in text and "," in text:
        return None
    if sep == "+" and not allow_plus:
        return None
    raw_atoms = text.split(sep) if sep else [text]
    atoms = [_parse_atom(raw) for raw in raw_atoms]
    if any(atom is None for atom in atoms):
        return None
    return {"kind": "plus" if sep == "+" else "comma" if sep == "," else "single", "atoms": atoms}


def _resolve_origin_group(group: dict) -> Optional[list[dict]]:
    first = next((a for a in group["atoms"] if a["topic"] and a["agent"]), None)
    if not first:
        return None
    root = {"topic": first["topic"], "agent": first["agent"]}
    resolved = []
    for atom in group["atoms"]:
        if atom["topic"] and atom["agent"]:
            root = {"topic": atom["topic"], "agent": atom["agent"]}
        resolved.append({
            "topic": atom["topic"] or root["topic"],
            "agent": atom["agent"] or root["agent"],
            "fresh": atom["fresh"],
            "written": atom,
        })
    return resolved


def _join_forward_state(origins: list[dict]) -> dict:
    topics = {a["topic"] for a in origins}
    agents = {a["agent"] for a in origins}
    return {
        "topic": origins[0]["topic"] if len(topics) == 1 else None,
        "agent": origins[0]["agent"] if len(agents) == 1 else None,
    }


def _resolve_target_group(group: dict, state: dict) -> Optional[list[dict]]:
    resolved = []
    for atom in group["atoms"]:
        topic = atom["topic"] or state.get("topic")
        agent = atom["agent"] or state.get("agent")
        if not topic or not agent:
            return None
        resolved.append({"topic": topic, "agent": agent, "fresh": atom["fresh"], "written": atom})
    return resolved


def _minimal_grouped_text(atoms: list[dict], sep: str) -> str:
    remaining = atoms[:]
    runs = []
    while remaining:
        anchor = None
        anchor_cover = None
        for cand in remaining:
            cover = [a for a in remaining if a["topic"] == cand["topic"] or a["agent"] == cand["agent"]]
            better = (
                anchor is None
                or len(cover) > len(anchor_cover)
                or (
                    len(cover) == len(anchor_cover)
                    and (cand["topic"], cand["agent"]) < (anchor["topic"], anchor["agent"])
                )
            )
            if better:
                anchor = cand
                anchor_cover = cover
        runs.append({"anchor": anchor, "members": anchor_cover})
        covered = {id(a) for a in anchor_cover}
        remaining = [a for a in remaining if id(a) not in covered]
    runs.sort(key=lambda r: (r["anchor"]["topic"], r["anchor"]["agent"]))
    parts = []
    for run in runs:
        anchor = run["anchor"]
        parts.append(f"#{anchor['topic']}@{anchor['agent']}{'!' if anchor.get('fresh') else ''}")
        for atom in run["members"]:
            if atom is anchor:
                continue
            suffix = "!" if atom.get("fresh") else ""
            parts.append(f"@{atom['agent']}{suffix}" if atom["topic"] == anchor["topic"] else f"#{atom['topic']}{suffix}")
    return sep.join(parts)


def _drop_against_parent_text(atoms: list[dict], state: Optional[dict], sep: str) -> str:
    parts = []
    for atom in atoms:
        drop_topic = bool(state and state.get("topic") and state["topic"] == atom["topic"])
        drop_agent = bool(state and state.get("agent") and state["agent"] == atom["agent"])
        text = ""
        if not drop_topic:
            text += f"#{atom['topic']}"
        if not drop_agent:
            text += f"@{atom['agent']}"
        if not text:
            text = f"@{atom['agent']}"
        if atom.get("fresh"):
            text += "!"
        parts.append(text)
    return sep.join(parts)


def _parse_operator_token(op: str) -> Optional[dict]:
    # '>' and '=>' are both just the count=1/wait=None case of the scheduled
    # production below, spelled with the '=' omitted or the count+wait
    # omitted respectively — one type, not three (see ADR-0032, "Edge types").
    if op == ">":
        return {"type": "scheduled", "raw": op, "count": 1, "wait": None}
    match = re.fullmatch(r"<(\d+)?(?::(\d+[smhd]))?>", op)
    if match:
        return {
            "type": "roundtrip",
            "raw": op,
            "rounds": int(match.group(1) or "1"),
            "wait": match.group(2),
        }
    match = re.fullmatch(r"=(\d+)?(?::(\d+[smhd]))?>", op)
    if match:
        return {
            "type": "scheduled",
            "raw": op,
            "count": int(match.group(1) or "1"),
            "wait": match.group(2),
        }
    return None


def _op_to_text(op: dict) -> str:
    """Canonical (shortest) spelling for a parsed operator — port of the UI's
    opToText/canonicalKeyForClause roundtrip branch (ui/flow-lang.js); must
    stay in sync with it. Never echoes `op["raw"]` (whatever the route was
    literally typed as) — two spellings of the same edge (e.g. '=1>' and
    '=>') must canonicalize identically so they dedup to the same key."""
    if op["type"] == "roundtrip":
        rounds = op.get("rounds", 1)
        wait = op.get("wait")
        if rounds == 1 and not wait:
            return "<>"
        return f"<{rounds}{':' + wait if wait else ''}>"
    count = op.get("count", 1)
    wait = op.get("wait")
    if count == 1 and not wait:
        return ">"
    n = "" if count == 1 else str(count)
    t = f":{wait}" if wait else ""
    return f"={n}{t}>"


def _split_operator(route: str) -> Optional[tuple[str, dict, str]]:
    match = re.search(r"(?:<\d*(?::\d+[smhd])?>|=\d*(?::\d+[smhd])?>|>)", route)
    if not match:
        return None
    op = _parse_operator_token(match.group(0))
    if not op:
        return None
    lhs = route[:match.start()]
    rhs = route[match.end():]
    if not lhs or not rhs:
        return None
    if re.search(r"(?:<\d*(?::\d+[smhd])?>|=\d*(?::\d+[smhd])?>|>)", rhs):
        return None
    return lhs, op, rhs


def parse_flow_route(route: Optional[str]) -> Optional[dict]:
    """Parse the live v0.1 Squid Flow subset. Stored route text is reduced."""
    text = re.sub(r"\s+", "", str(route or ""))
    split = _split_operator(text)
    if not split:
        return None
    origin_text, operator, target_text = split
    origin_group = _parse_group(origin_text, allow_plus=True)
    # A round-trip's return leg is a real consumer of a joined target (see
    # ADR-0032, "Principle of join") — every other operator is terminal, so
    # '+' stays illegal on their target side.
    target_group = _parse_group(target_text, allow_plus=(operator["type"] == "roundtrip"))
    if not origin_group or not target_group:
        return None
    origins = _resolve_origin_group(origin_group)
    if not origins:
        return None
    if operator["type"] == "roundtrip" and origin_group["kind"] == "plus":
        return None
    target_join = operator["type"] == "roundtrip" and target_group["kind"] == "plus"

    branches = []
    if origin_group["kind"] == "plus":
        targets = _resolve_target_group(target_group, _join_forward_state(origins))
        if not targets:
            return None
        if target_join:
            branches.append({"origins": origins, "targets": targets, "target_join": True, "operator": operator["type"], "op": operator})
        else:
            for target in targets:
                branches.append({"origins": origins, "targets": [target], "target_join": False, "operator": operator["type"], "op": operator})
    else:
        for origin_atom in origins:
            targets = _resolve_target_group(target_group, origin_atom)
            if not targets:
                return None
            if target_join:
                branches.append({"origins": [origin_atom], "targets": targets, "target_join": True, "operator": operator["type"], "op": operator})
            else:
                for target in targets:
                    branches.append({
                        "origins": [origin_atom],
                        "targets": [target],
                        "target_join": False,
                        "operator": operator["type"],
                        "op": operator,
                    })

    origin_sep = "+" if origin_group["kind"] == "plus" else ","
    key = _minimal_grouped_text(origins, origin_sep)
    if origin_group["kind"] == "plus":
        uniform_state = _join_forward_state(origins)
    else:
        topics = {a["topic"] for a in origins}
        agents = {a["agent"] for a in origins}
        uniform_state = {
            "topic": origins[0]["topic"] if len(topics) == 1 else None,
            "agent": origins[0]["agent"] if len(agents) == 1 else None,
        }
    key_targets = _resolve_target_group(target_group, uniform_state)
    target_sep = "+" if target_group["kind"] == "plus" else ","
    op_text = _op_to_text(operator)
    if key_targets:
        key += op_text + _drop_against_parent_text(key_targets, uniform_state, target_sep)
    else:
        key += op_text + target_text

    first_origin = origins[0]
    first_target = branches[0]["targets"][0]
    return {
        "topic": first_origin["topic"],
        "origin": first_origin["agent"],
        "origin_fresh": bool(first_origin["fresh"]),
        "operator": "<>" if operator["type"] == "roundtrip" else ">",
        "operator_raw": operator["raw"],
        "rounds": operator.get("rounds", 0) if operator["type"] == "roundtrip" else 0,
        "target_topic": first_target["topic"],
        "target": first_target["agent"],
        "target_fresh": bool(first_target["fresh"]),
        "origins": origins,
        "branches": branches,
        "join": origin_group["kind"] == "plus",
        "target_join": target_join,
        "route": key,
    }


def durable_flow_plan(route: Optional[str]) -> list[dict]:
    """Compile a parsed route into the complete ADR-0042 step DAG."""
    chain = parse_flow_route(route)
    if not chain:
        return []
    steps: list[dict] = []
    origin_ids: dict[int, str] = {}

    for branch in chain["branches"]:
        for origin in branch["origins"]:
            key = id(origin)
            if key in origin_ids:
                continue
            step_id = f"origin:{len(origin_ids)}"
            origin_ids[key] = step_id
            steps.append({
                "step_id": step_id,
                # Origins can be shared by fan-out branches or joined into one
                # branch, so they do not truthfully belong to one branch.
                "branch_index": -1,
                "leg": "origin",
                "topic": origin["topic"],
                "agent": origin["agent"],
                "fresh": origin["fresh"],
                "dispatch_key": step_id,
            })

    for branch_index, branch in enumerate(chain["branches"]):
        dependencies = [origin_ids[id(origin)] for origin in branch["origins"]]
        op = branch["op"]
        if op["type"] == "scheduled":
            delay = _duration_seconds(op.get("wait"))
            target = branch["targets"][0]
            for repeat_index in range(op["count"]):
                step_id = f"branch:{branch_index}:target:{repeat_index}"
                step = {
                    "step_id": step_id,
                    "branch_index": branch_index,
                    "leg": "target",
                    "repeat_index": repeat_index,
                    "dependencies": dependencies,
                    "topic": target["topic"],
                    "agent": target["agent"],
                    "fresh": target["fresh"],
                    "dispatch_key": step_id,
                }
                if delay:
                    step["delay_seconds"] = delay * (repeat_index + 1)
                steps.append(step)
            continue

        previous = dependencies
        delay = _duration_seconds(op.get("wait"))
        for round_index in range(op.get("rounds", 1)):
            target_ids = []
            for target_index, target in enumerate(branch["targets"]):
                step_id = f"branch:{branch_index}:round:{round_index}:target:{target_index}"
                step = {
                    "step_id": step_id,
                    "branch_index": branch_index,
                    "leg": "target",
                    "repeat_index": round_index,
                    "dependencies": previous,
                    "topic": target["topic"],
                    "agent": target["agent"],
                    "fresh": target["fresh"],
                    "dispatch_key": step_id,
                }
                if delay:
                    step["delay_seconds"] = delay
                steps.append(step)
                target_ids.append(step_id)
            origin = branch["origins"][0]
            return_id = f"branch:{branch_index}:round:{round_index}:return"
            return_step = {
                "step_id": return_id,
                "branch_index": branch_index,
                "leg": "return",
                "repeat_index": round_index,
                "dependencies": target_ids,
                "topic": origin["topic"],
                "agent": origin["agent"],
                "fresh": origin["fresh"],
                "dispatch_key": return_id,
            }
            if delay:
                return_step["delay_seconds"] = delay
            steps.append(return_step)
            previous = [return_id]
    return steps


def chain_handoff_prompt(route: str, previous_agent: str, next_agent: str, next_fresh: bool, original_prompt: str,
                         original_prompt_msg_id: Optional[int] = None) -> str:
    """Legacy UI handoff wording, with source-ID references for durable steps."""
    target_suffix = "!" if next_fresh else ""
    previous_label = previous_agent if previous_agent.startswith("@") else f"@{previous_agent}"
    return "\n".join([
        "Squid route chain handoff.",
        f"Route: {route}",
        f"Previous step: {previous_label}",
        f"Current step: @{next_agent}{target_suffix}",
        (f"Original prompt: message #{original_prompt_msg_id}" if original_prompt_msg_id
         else f"Original prompt: {original_prompt}"),
        ("Continue from the source messages supplied in context or already in this session."
         if original_prompt_msg_id else "Previous output: injected context <previous_step_output>. Use it to continue."),
    ])


def _done_assistant_for_user(rows: list[dict], user_id: int) -> Optional[dict]:
    for row in rows:
        if row["role"] == "assistant" and row.get("reply_to") == user_id:
            if row["status"] == "done" and (row.get("content") or "").strip():
                return row
            return None
    return None


def _origin_assistant(rows: list[dict], origin: dict, claimed: set[int], resolved: dict[int, Optional[int]]) -> Optional[dict]:
    # Two *different* origin atoms (distinct dict objects — one per comma/plus
    # entry in the origin group) can resolve to the identical (topic, agent),
    # e.g. `#t@a!,@a!` under the rolling anchor (ADR-0032). Matching by value
    # alone would point both at the same (first) row. But the same single
    # origin atom is also legitimately *shared* across multiple branches for
    # target fan-out (`#a>@b,@c` — one origin atom, two branches) and must
    # keep resolving to that one row every time it's looked up, not grab a
    # second distinct row.
    #
    # `resolved` memoizes by origin-atom identity (id(origin)) so a shared
    # atom always maps to the same row; `claimed` tracks which rows are
    # already spoken for by some *other* atom, so distinct-but-equal atoms
    # each claim their own row in turn. (Can't also match on origin["fresh"]
    # here — insert_user_message never writes the `adhoc` column, so every
    # user row reads back adhoc=0 regardless of whether it was a fresh send.)
    key = id(origin)
    if key in resolved:
        row_id = resolved[key]
        return _done_assistant_for_user(rows, row_id) if row_id is not None else None
    for row in rows:
        if row["role"] != "user" or row.get("source") != "human":
            continue
        if row["id"] in claimed:
            continue
        if row["topic"] == origin["topic"] and row["agent"] == origin["agent"]:
            claimed.add(row["id"])
            resolved[key] = row["id"]
            return _done_assistant_for_user(rows, row["id"])
    resolved[key] = None
    return None


def _row_pins(row: dict) -> Optional[frozenset[int]]:
    """The message ids this row was dispatched with as pinned context
    (server.py stores step["previous_msg_ids"] into insert_user_message's
    context_ids, so every flow-dispatched target/return row carries exactly
    its own branch's previous_ids here). None means "no pin info" — either a
    human-authored row, or one from before this field existed — which callers
    should treat as inconclusive rather than a non-match."""
    raw = row.get("context")
    if not raw:
        return None
    try:
        pins = json.loads(raw).get("pins")
    except (TypeError, ValueError, AttributeError):
        return None
    if not isinstance(pins, list) or not pins:
        return None
    return frozenset(pins)


def _row_belongs_to_branch(row: dict, previous_ids: Optional[list[int]]) -> bool:
    """Whether `row` is plausibly *this* branch's own dispatched turn, not a
    sibling branch's — needed because two branches can share the identical
    (topic, agent) target (rolling-anchor duplicate origins resolve their
    targets identically too), which makes the topic/agent/after_id filters in
    _system_users/_system_assistant/_system_user_exists alone ambiguous.
    Falls back to "yes" when either side has no pin info to compare, so the
    ordinary single-branch case (or a manually-typed human message) is
    unaffected."""
    if not previous_ids:
        return True
    pins = _row_pins(row)
    if pins is None:
        return True
    return pins == frozenset(previous_ids)


def _system_user_exists(rows: list[dict], *, after_id: int, topic: str, agent: str, route: str, exclude_ids: frozenset[int] = frozenset(), previous_ids: Optional[list[int]] = None) -> bool:
    # exclude_ids: this chain's own origin rows (see next_chain_steps) — a
    # degenerate route can give a target the identical (topic, agent) as
    # another branch's origin (e.g. rolling-anchor duplicates), and that
    # origin's human-authored user row must never be mistaken for a
    # already-dispatched target leg just because it shares topic/agent.
    route_line = f"Route: {route}"
    for row in rows:
        if row["id"] <= after_id or row["role"] != "user" or row["id"] in exclude_ids:
            continue
        if not _row_belongs_to_branch(row, previous_ids):
            continue
        content = row.get("content") or ""
        if row["topic"] == topic and row["agent"] == agent and (route_line in content or row.get("source") != "workflow"):
            return True
    return False


def _system_assistant(rows: list[dict], *, after_id: int, topic: str, agent: str, route: str, exclude_ids: frozenset[int] = frozenset(), previous_ids: Optional[list[int]] = None) -> Optional[dict]:
    route_line = f"Route: {route}"
    for user in rows:
        if user["id"] <= after_id or user["role"] != "user" or user["id"] in exclude_ids:
            continue
        if not _row_belongs_to_branch(user, previous_ids):
            continue
        content = user.get("content") or ""
        if user["topic"] != topic or user["agent"] != agent:
            continue
        if user.get("source") == "workflow" and route_line not in content:
            continue
        return _done_assistant_for_user(rows, user["id"])
    return None


def _system_users(rows: list[dict], *, after_id: int, topic: str, agent: str, route: str, exclude_ids: frozenset[int] = frozenset(), previous_ids: Optional[list[int]] = None) -> list[dict]:
    route_line = f"Route: {route}"
    out = []
    for row in rows:
        if row["id"] <= after_id or row["role"] != "user" or row["id"] in exclude_ids:
            continue
        if not _row_belongs_to_branch(row, previous_ids):
            continue
        content = row.get("content") or ""
        if row["topic"] != topic or row["agent"] != agent:
            continue
        if row.get("source") == "workflow" and route_line not in content:
            continue
        out.append(row)
    return out


def _duration_seconds(wait: Optional[str]) -> int:
    if not wait:
        return 0
    match = _DURATION_RE.match(wait)
    if not match:
        return 0
    value = int(match.group(1))
    unit = match.group(2)
    return value * {"s": 1, "m": 60, "h": 3600, "d": 86400}[unit]


def _step(
    *,
    chain: dict,
    target: dict,
    previous_label: str,
    previous_ids: list[int],
    original_prompt: str,
    delay_seconds: int = 0,
    schedule_key: Optional[tuple] = None,
) -> dict:
    return {
        "topic": target["topic"],
        "agent": target["agent"],
        "fresh": target["fresh"],
        "previous_agent": previous_label,
        "previous_msg_ids": previous_ids,
        "original_prompt": original_prompt,
        "route": chain["route"],
        "delay_seconds": delay_seconds,
        "schedule_key": schedule_key,
    }


def next_chain_steps(flow_run_id: str) -> list[dict]:
    """What to send next for this flow_run_id, or None if the chain is
    complete, stalled (last step not done/empty — fail-stop), or not a route
    chain this module understands.
    """
    rows = get_flow_run_messages(flow_run_id)
    if not rows:
        return []

    chain = parse_flow_route(rows[0].get("flow_route"))
    if not chain:
        return []

    original_prompt = rows[0]["content"]
    ready = []
    # Both shared across every branch below (not reset per-branch) — see
    # _origin_assistant for why a memoized identity map and a claimed-rows
    # set are both needed.
    claimed_origins: set[int] = set()
    resolved_origins: dict[int, Optional[int]] = {}
    # Resolve every branch's origin(s) up front so claimed_origins is
    # complete (the full set of rows that are *this chain's own origins*)
    # before any branch below checks whether one of its target legs was
    # already dispatched — otherwise a branch processed early wouldn't yet
    # know about a later branch's origin row and could mistake it for a
    # dispatched target (see _system_users/_system_assistant exclude_ids).
    for branch in chain["branches"]:
        for origin in branch["origins"]:
            _origin_assistant(rows, origin, claimed_origins, resolved_origins)

    for branch in chain["branches"]:
        origin_assistants = [_origin_assistant(rows, origin, claimed_origins, resolved_origins) for origin in branch["origins"]]
        if any(row is None for row in origin_assistants):
            continue
        previous_ids = [row["id"] for row in origin_assistants]
        previous_label = branch["origins"][0]["agent"] if len(branch["origins"]) == 1 else "+".join(f"@{origin['agent']}" for origin in branch["origins"])
        # scheduled branches always carry exactly one target (target fan-out
        # decomposes into one branch per target at parse time); only a
        # round-trip branch can have more than one, via target_join.
        target = branch["targets"][0]
        op = branch["op"]
        after_origin = max(previous_ids)

        if op["type"] == "scheduled":
            sent = len(_system_users(rows, after_id=after_origin, topic=target["topic"], agent=target["agent"], route=chain["route"], exclude_ids=claimed_origins, previous_ids=previous_ids))
            delay_unit = _duration_seconds(op.get("wait"))
            for i in range(sent, op["count"]):
                schedule_key = (flow_run_id, chain["route"], "scheduled", target["topic"], target["agent"], tuple(previous_ids), i + 1)
                if schedule_key in _SCHEDULED_DISPATCHES:
                    continue
                ready.append(_step(
                    chain=chain,
                    target=target,
                    previous_label=previous_label,
                    previous_ids=previous_ids,
                    original_prompt=original_prompt,
                    delay_seconds=delay_unit * (i + 1) if delay_unit else 0,
                    # Always set — including for an immediate (zero-delay)
                    # dispatch. Several messages in a multi-origin chain can
                    # each complete and call continue_chain() within the same
                    # narrow window, and each independently calls
                    # next_chain_steps() and can conclude the same branch is
                    # still undispatched before any of them has committed a
                    # row proving otherwise. schedule_key is how
                    # _dispatch_or_schedule claims a step atomically (no
                    # `await` between the check and the claim) so only the
                    # first of those racing calls actually dispatches.
                    schedule_key=schedule_key,
                ))
            continue

        if op["type"] != "roundtrip":
            continue

        origin = branch["origins"][0]
        current_previous_ids = previous_ids
        current_after = after_origin
        current_previous_label = previous_label
        wait_seconds = _duration_seconds(op.get("wait"))
        for leg in range(op.get("rounds", 1) * 2):
            # The "out" leg is every joined target at once for a target_join
            # branch (dispatched in parallel), or the single target
            # otherwise; the "return" leg is always the single origin.
            leg_targets = branch["targets"] if leg % 2 == 0 else [origin]
            done = []
            pending = []
            for leg_target in leg_targets:
                assistant = _system_assistant(rows, after_id=current_after, topic=leg_target["topic"], agent=leg_target["agent"], route=chain["route"], exclude_ids=claimed_origins, previous_ids=current_previous_ids)
                (done if assistant else pending).append((leg_target, assistant))
            if not pending:
                # Every member of this leg completed — advance past it,
                # pinning all of them (mirrors the origin-side join gate above).
                current_previous_ids = [assistant["id"] for _, assistant in done]
                current_after = max(current_previous_ids)
                current_previous_label = (
                    leg_targets[0]["agent"] if len(leg_targets) == 1
                    else "+".join(f"@{t['agent']}" for t in leg_targets)
                )
                continue
            # Not every member is done yet — dispatch whichever haven't been
            # sent, in parallel, and leave the rest for a later call (each
            # completion re-triggers next_chain_steps via the completion hook).
            for leg_target, _ in pending:
                if _system_user_exists(rows, after_id=current_after, topic=leg_target["topic"], agent=leg_target["agent"], route=chain["route"], exclude_ids=claimed_origins, previous_ids=current_previous_ids):
                    continue
                schedule_key = (flow_run_id, chain["route"], "roundtrip", leg_target["topic"], leg_target["agent"], tuple(current_previous_ids), leg + 1)
                if schedule_key in _SCHEDULED_DISPATCHES:
                    continue
                ready.append(_step(
                    chain=chain,
                    target=leg_target,
                    previous_label=current_previous_label,
                    previous_ids=current_previous_ids,
                    original_prompt=original_prompt,
                    delay_seconds=wait_seconds,
                    # Always set — see the scheduled branch above for why.
                    schedule_key=schedule_key,
                ))
            break
    return ready


def next_chain_step(flow_run_id: str) -> Optional[dict]:
    steps = next_chain_steps(flow_run_id)
    if not steps:
        return None
    step = dict(steps[0])
    previous_ids = step.pop("previous_msg_ids", [])
    if len(previous_ids) == 1:
        step["previous_msg_id"] = previous_ids[0]
    else:
        step["previous_msg_ids"] = previous_ids
    if not step.get("delay_seconds"):
        step.pop("delay_seconds", None)
    # schedule_key is next_chain_steps/_dispatch_or_schedule's internal
    # dedup claim (always set now, even for an immediate dispatch — see
    # next_chain_steps) — not part of this legacy-compatible single-step
    # summary shape.
    step.pop("schedule_key", None)
    return step


def expected_row_count(route: Optional[str]) -> int:
    chain = parse_flow_route(route)
    if not chain:
        return 0
    origin_ids = {
        id(origin)
        for branch in chain["branches"]
        for origin in branch["origins"]
    }
    count = len(origin_ids) * 2
    for branch in chain["branches"]:
        op = branch["op"]
        if op["type"] == "scheduled":
            # count=1/wait=None ('>'/'=>') falls out of this the same as any
            # other repeat count — no separate case needed.
            count += 2 * op["count"]
        else:  # roundtrip
            # Each round is every target (2 rows apiece — usually one, but a
            # target_join branch dispatches all of them in parallel) plus one
            # return leg (2 rows); reduces to the old `4 * rounds` when there's
            # only one target.
            count += op.get("rounds", 1) * (len(branch["targets"]) * 2 + 2)
    return count


def parse_route_chain(route: Optional[str]) -> Optional[dict]:
    """Legacy-compatible summary of a live Squid Flow route."""
    chain = parse_flow_route(route)
    if not chain:
        return None
    return {
        "topic": chain["topic"],
        "origin": chain["origin"],
        "origin_fresh": chain["origin_fresh"],
        "operator": chain["operator"],
        "rounds": chain["rounds"],
        "target_topic": chain["target_topic"],
        "target": chain["target"],
        "target_fresh": chain["target_fresh"],
        "route": chain["route"],
    }


async def _dispatch_next_step(flow_run_id: str, step: dict) -> None:
    # Lazy import: server.py imports topic_queue.py at module scope, and
    # topic_queue.py calls into this module — importing server.py here (not
    # at module scope) avoids the import cycle.
    from .server import _prepare_chat_turn, stream_response
    from .context_sync import maybe_sync
    from fastapi.responses import JSONResponse

    prompt = chain_handoff_prompt(
        step["route"], step["previous_agent"], step["agent"], step["fresh"], step["original_prompt"],
    )
    prepared = await _prepare_chat_turn(
        message=prompt,
        topic=step["topic"],
        agent=step["agent"],
        adhoc=step["fresh"],
        lookback=0,
        pinned_ids=step["previous_msg_ids"],
        source="workflow",
        flow_run_id=flow_run_id,
        flow_route=step["route"],
    )
    if isinstance(prepared, JSONResponse):
        reason = json.loads(prepared.body).get("error")
        log.warning("flow continuation failed to prepare turn: route=%s flow_run_id=%s reason=%s",
                    step["route"], flow_run_id, reason if reason in BLOCK_REASONS else "preparation_failed")
        return

    log.info(
        "flow continuation dispatch route=%s flow_run_id=%s agent=%s msg_id=%s",
        step["route"], flow_run_id, step["agent"], prepared["asst_msg_id"],
    )
    await maybe_sync()
    async for _event in stream_response(
        prepared["effective_message"], prepared["topic"], prepared["agent"], prepared["backend"], prepared["model"], prepared["cwd"],
        prepared["context_history"], prepared["asst_msg_id"], prepared["response_timeout"],
        resume_session_id=prepared["resume_session_id"],
        adhoc=prepared["adhoc"],
        lookback=prepared["lookback"],
        code_roots=prepared["code_roots"],
        display_prompt=prepared["display_prompt"],
        source_cwd=prepared["source_cwd"],
        configured_cwd=prepared["configured_cwd"],
        harness=prepared["harness"],
        provider=prepared["provider"],
        codex_binding=prepared.get("codex_binding"),
    ):
        pass  # no live client — TopicWorker + this generator already persisted everything


def _durable_dispatch_step(flow_run_id: str, step: dict) -> Optional[dict]:
    """Build the existing handoff input from authoritative durable state."""
    run = get_flow_run(flow_run_id)
    if not run or run.get("execution_mode") != "durable":
        return None
    steps = {item["step_id"]: item for item in get_flow_steps(flow_run_id)}
    dependencies = [steps.get(step_id) for step_id in step.get("dependencies", [])]
    if any(not dependency or not dependency.get("assistant_msg_id") for dependency in dependencies):
        return None
    original = get_message(run["original_prompt_msg_id"]) if run.get("original_prompt_msg_id") else None
    previous_agents = [dependency["agent"] for dependency in dependencies]
    return {
        **step,
        "route": run["route"],
        "previous_agent": previous_agents[0] if len(previous_agents) == 1 else "+".join(
            f"@{agent}" for agent in previous_agents
        ),
        "previous_msg_ids": [dependency["assistant_msg_id"] for dependency in dependencies],
        "original_prompt": (original or {}).get("content", ""),
        "original_prompt_msg_id": (original or {}).get("id"),
    }


async def _dispatch_claimed_durable_step(flow_run_id: str, step: dict) -> bool:
    """Prepare, link, and start one already-claimed durable continuation."""
    from .server import _prepare_chat_turn, stream_response
    from .context_sync import maybe_sync
    from fastapi.responses import JSONResponse

    dispatch = _durable_dispatch_step(flow_run_id, step)
    if not dispatch:
        transition_flow_step(
            flow_run_id, step["step_id"], "claimed", "error", _utc_now_iso(),
            error="durable Flow dependencies could not be resolved",
        )
        return False
    from .routes import dispatch_context
    route_prompt = dispatch_context(flow_run_id)
    prompt = chain_handoff_prompt(
        dispatch["route"], dispatch["previous_agent"], dispatch["agent"],
        dispatch["fresh"], dispatch["original_prompt"],
        original_prompt_msg_id=dispatch['original_prompt_msg_id'],
    )
    if route_prompt:
        if dispatch['previous_msg_ids']:
            prompt = route_prompt + '\n\n' + prompt
        else:
            prompt = route_prompt + '\nRoute: ' + dispatch['route'] + '\nCurrent origin step: @' + dispatch['agent']
    running = False
    prepared = None
    try:
        from . import peer_orchestration
        if step.get('peer_revision') != peer_orchestration.target(dispatch['agent']):
            raise RuntimeError('Flow destination changed')
        prepared = await _prepare_chat_turn(
            message=prompt, topic=dispatch["topic"], agent=dispatch["agent"],
            adhoc=dispatch["fresh"], lookback=0,
            pinned_ids=dispatch["previous_msg_ids"], source="workflow",
            flow_run_id=flow_run_id, flow_route=dispatch["route"],
            flow_step_id=step["step_id"],
        )
        if isinstance(prepared, JSONResponse):
            reason = json.loads(prepared.body).get("error")
            raise RuntimeError(reason if reason in BLOCK_REASONS else "chat turn preparation was rejected")
        if not link_flow_step_messages(
            flow_run_id, step["step_id"], prepared["user_msg_id"], prepared["asst_msg_id"],
        ):
            raise RuntimeError("prepared chat turn could not be linked")
        if not transition_flow_step(
            flow_run_id, step["step_id"], "claimed", "running", _utc_now_iso(),
        ):
            raise RuntimeError("claimed step could not enter running state")
        running = True
        if prepared.get('peer_dispatch'):
            if step.get('peer_revision') != peer_orchestration.target(dispatch['agent']):
                raise RuntimeError('Flow destination changed')
            peer_orchestration.start(prepared)
            return True
        await maybe_sync()
        async for _event in stream_response(
            prepared["effective_message"], prepared["topic"], prepared["agent"],
            prepared["backend"], prepared["model"], prepared["cwd"],
            prepared["context_history"], prepared["asst_msg_id"], prepared["response_timeout"],
            resume_session_id=prepared["resume_session_id"], adhoc=prepared["adhoc"],
            lookback=prepared["lookback"], code_roots=prepared["code_roots"],
            display_prompt=prepared["display_prompt"], source_cwd=prepared["source_cwd"],
            configured_cwd=prepared["configured_cwd"], harness=prepared["harness"],
            provider=prepared["provider"],
            codex_binding=prepared.get("codex_binding"),
        ):
            pass
        return True
    except Exception as exc:
        run = get_flow_run(flow_run_id)
        if isinstance(prepared, dict) and run and run["status"] == "cancelled":
            from .stats_db import mark_assistant_cancelled
            mark_assistant_cancelled(prepared["asst_msg_id"], "Flow stopped")
            return False
        if isinstance(prepared, dict) and prepared.get('peer_dispatch'):
            from .stats_db import update_assistant_message
            update_assistant_message(prepared['asst_msg_id'], 'Remote Flow dispatch failed', None,
                                     'error', only_if_pending=True)
        log.exception("durable Flow dispatch failed flow_run_id=%s step_id=%s", flow_run_id, step["step_id"])
        transition_flow_step(
            flow_run_id, step["step_id"], "running" if running else "claimed",
            "error", _utc_now_iso(), error=str(exc),
        )
        return False
    finally:
        from .routes import dispatch_finished
        await asyncio.to_thread(dispatch_finished, flow_run_id, step['step_id'], started=running)


async def _dispatch_ready_durable_steps(flow_run_id: str) -> int:
    from .routes import managed
    if managed(flow_run_id):
        return 0
    from .watch_flows import owned
    if owned(flow_run_id):
        return 0
    now = _utc_now_iso()
    claimed_steps = []
    for step in get_due_flow_steps(now, flow_run_id=flow_run_id):
        if step.get("leg") == "origin":
            log.error(
                "refusing scheduler dispatch of client-owned Flow origin flow_run_id=%s step_id=%s",
                flow_run_id, step["step_id"],
            )
            continue
        claimed = claim_flow_step(flow_run_id, step["step_id"], now)
        if claimed:
            claimed_steps.append(claimed)
    if not claimed_steps:
        return 0
    results = await asyncio.gather(*(
        _dispatch_claimed_durable_step(flow_run_id, step) for step in claimed_steps
    ))
    return sum(bool(result) for result in results)


def _schedule_durable_wakeups(flow_run_id: str) -> None:
    """Use persisted due times for live wake-up; recovery owns restart safety."""
    from .watch_flows import owned
    if owned(flow_run_id):
        return
    now = datetime.now(timezone.utc)
    for step in get_flow_steps(flow_run_id):
        if step["status"] != "scheduled" or not step.get("due_at"):
            continue
        key = (flow_run_id, step["step_id"])
        if key in _DURABLE_WAKEUPS:
            continue
        due = datetime.fromisoformat(step["due_at"].replace("Z", "+00:00"))
        delay = max(0.0, (due - now).total_seconds())
        _DURABLE_WAKEUPS.add(key)

        async def wake(wakeup_key: tuple[str, str] = key, wait: float = delay) -> None:
            try:
                await asyncio.sleep(wait)
                await _dispatch_ready_durable_steps(wakeup_key[0])
            except Exception:
                log.exception(
                    "durable Flow due-time wake failed flow_run_id=%s step_id=%s",
                    wakeup_key[0], wakeup_key[1],
                )
            finally:
                _DURABLE_WAKEUPS.discard(wakeup_key)

        asyncio.create_task(wake(), name=f"squid-flow-durable-delay-{flow_run_id}-{step['step_id']}")


def execution_allowed(msg_id: int) -> bool:
    """Queued turns and retries must still belong to a live durable Flow step."""
    from . import stats_db
    with stats_db._connection() as conn:
        from .routes import execution_allowed as route_allowed
        if not route_allowed(conn, msg_id):
            return False
        row = conn.execute('''SELECT m.flow_run_id,m.flow_step_id,m.topic,m.agent,
            r.execution_mode,r.status AS run_status,s.flow_run_id AS step_run_id,
            s.step_id,s.status AS step_status,s.topic AS step_topic,s.agent AS step_agent
            FROM chat_messages m LEFT JOIN flow_runs r ON r.flow_run_id=m.flow_run_id
            LEFT JOIN flow_steps s ON s.assistant_msg_id=m.id WHERE m.id=?''', (msg_id,)).fetchone()
    if row is None or not row['flow_run_id']:
        return True
    if row['execution_mode'] == 'shadow':
        return True
    # Older transcript-driven chains have neither a durable plan nor a step
    # identity. A saved durable step identity must never fall back to that path.
    if row['execution_mode'] is None and not row['flow_step_id'] and row['step_run_id'] is None:
        return True
    return (row['execution_mode'] == 'durable' and row['run_status'] in {'scheduled', 'running'}
            and row['step_status'] == 'running' and row['step_run_id'] == row['flow_run_id']
            and row['step_id'] == row['flow_step_id'] and row['step_topic'] == row['topic']
            and row['step_agent'] == row['agent'])


async def complete_durable_step(msg_id: int, *, error: Optional[str] = None) -> bool:
    """Persist a worker terminal outcome and dispatch newly eligible work."""
    step = get_flow_step_for_message(msg_id)
    from .watch_flows import owned
    if step and owned(step['flow_run_id']):
        return True
    if not step:
        return False
    if step["status"] in {"done", "error", "cancelled"}:
        return True
    from .continuations import sequence_outcome, sequence_owner_valid
    from . import stats_db
    with stats_db._connection() as conn:
        from .routes import request_for_flow
        if request_for_flow(conn, step['flow_run_id']):
            gate = conn.execute('SELECT * FROM turn_completion_gates WHERE parent_id=?', (msg_id,)).fetchone()
            # Transcript completion precedes the worker's final sync/result gate.
            if gate is None and not error:
                return True
            if gate is not None and not gate['success']:
                error = gate['reason']
        descendant, reason = sequence_outcome(conn, msg_id)
        if descendant == 'succeeded' and not sequence_owner_valid(conn, msg_id):
            descendant, reason = 'failed', 'owner_authorization_changed'
        if descendant == 'succeeded' and not error:
            from .watch_flows import turn_outcome
            evidence, evidence_reason = turn_outcome(conn, msg_id)
            if evidence != 'succeeded':
                error = evidence_reason
    # A failed parent cannot make its waiting descendants eligible. Settle
    # that failure even if the worker has not persisted their blocked gate yet.
    if descendant == 'pending' and not error:
        return True
    if descendant not in {'succeeded', 'pending'}:
        error = reason
    target = "error" if error else "done"
    if not transition_flow_step(
        step["flow_run_id"], step["step_id"], step["status"], target,
        _utc_now_iso(), error=error,
    ):
        return True
    if not error:
        await _dispatch_ready_durable_steps(step["flow_run_id"])
        _schedule_durable_wakeups(step["flow_run_id"])
    return True


def _reconcile_durable_step(step: dict, *, startup: bool) -> bool:
    """Resolve one abandoned claim/running step from its durable chat state."""
    flow_run_id = step["flow_run_id"]
    from .watch_flows import owned
    if owned(flow_run_id):
        return False
    step_id = step["step_id"]
    assistant_id = step.get("assistant_msg_id")
    if not assistant_id and step["status"] == "claimed":
        prepared = get_prepared_flow_step_messages(flow_run_id, step_id)
        if prepared and link_flow_step_messages(
            flow_run_id, step_id, prepared["user_msg_id"], prepared["assistant_msg_id"],
        ):
            assistant_id = prepared["assistant_msg_id"]
    message = get_message(assistant_id) if assistant_id else None
    now = _utc_now_iso()

    if (not message and startup and step["status"] == "claimed"
            and step["leg"] != "origin"):
        from .routes import managed
        if managed(flow_run_id):
            return transition_flow_step(flow_run_id, step_id, 'claimed', 'error', now,
                                        error='Route claim ambiguous after restart')
        released_status = "scheduled" if step.get("due_at") else "pending"
        return transition_flow_step(
            flow_run_id, step_id, "claimed", released_status, now,
        )

    message_status = (message or {}).get("status")
    if message_status == 'pending' and message.get('destination'):
        return False
    from .routes import managed
    if managed(flow_run_id) and message_status == 'done':
        from . import stats_db
        with stats_db._connection() as conn:
            gate = conn.execute('SELECT * FROM turn_completion_gates WHERE parent_id=?', (assistant_id,)).fetchone()
        if gate is None:
            if not startup:
                return False
            return transition_flow_step(flow_run_id, step_id, step['status'], 'error', now,
                                        error='Route completion/sync unverified after restart')
        if not gate['success']:
            return transition_flow_step(flow_run_id, step_id, step['status'], 'error', now, error=gate['reason'])
    from .continuations import sequence_outcome, sequence_owner_valid
    from . import stats_db
    with stats_db._connection() as conn:
        descendant, descendant_reason = sequence_outcome(conn, assistant_id)
        if descendant == 'succeeded' and not sequence_owner_valid(conn, assistant_id):
            descendant, descendant_reason = 'failed', 'owner_authorization_changed'
    from .routes import managed
    if (descendant == 'pending' and message_status not in {'error', 'cancelled'}
            and (not startup or message.get('destination') or (managed(flow_run_id) and message_status == 'done'))):
        return False
    if descendant != 'succeeded' and message_status not in {'error', 'cancelled'}:
        return transition_flow_step(flow_run_id, step_id, step['status'], 'error', now,
                                    error=descendant_reason)
    if message_status == "done":
        from .watch_flows import outcome
        evidence, evidence_reason = outcome(assistant_id)
        if evidence != 'succeeded':
            return transition_flow_step(flow_run_id, step_id, step['status'], 'error', now,
                                        error=evidence_reason)
        target, error = "done", None
    elif message_status == "cancelled":
        target, error = "cancelled", "Cancelled before durable Flow recovery"
    elif message_status == "error":
        target = "error"
        error = (message or {}).get("content") or "Flow turn failed before recovery"
    else:
        target = "error"
        error = (
            "Flow turn state was ambiguous after server restart"
            if startup else "Flow claim expired before dispatch state became durable"
        )
    return transition_flow_step(
        flow_run_id, step_id, step["status"], target, now, error=error,
    )


async def recover_durable_flows(*, startup: bool = False) -> dict[str, int]:
    """Reconcile abandoned work, dispatch due steps, and restore delay wakeups."""
    from . import routes
    await asyncio.to_thread(routes.reconcile, startup=startup)
    now = datetime.now(timezone.utc)
    before = (
        now + timedelta(seconds=1) if startup
        else now - timedelta(seconds=_DURABLE_STALE_CLAIM_SECONDS)
    ).isoformat(timespec="microseconds").replace("+00:00", "Z")
    recoverable = get_stale_flow_claims(before)
    if startup:
        recoverable.extend(get_running_flow_steps())
    else:
        # A descendant can be blocked before it has a child/worker callback.
        # Reconcile its waiting Flow owner through the existing safety scan.
        from . import stats_db
        for step in get_running_flow_steps():
            message = get_message(step.get('assistant_msg_id')) if step.get('assistant_msg_id') else None
            if message and message['status'] in {'done', 'error', 'cancelled'}:
                with stats_db._connection() as conn:
                    has_descendants = message.get('destination') or conn.execute(
                        'SELECT 1 FROM continuations WHERE parent_id=? UNION ALL SELECT 1 FROM route_requests WHERE parent_id=?',
                        (message['id'], message['id'])).fetchone()
                if has_descendants:
                    recoverable.append(step)

    reconciled = 0
    for step in recoverable:
        try:
            reconciled += int(_reconcile_durable_step(step, startup=startup))
        except Exception:
            log.exception(
                "durable Flow recovery failed flow_run_id=%s step_id=%s",
                step["flow_run_id"], step["step_id"],
            )

    now_iso = _utc_now_iso()
    due_run_ids = {step["flow_run_id"] for step in get_due_flow_steps(now_iso)}
    dispatched = sum(await asyncio.gather(*(
        _dispatch_ready_durable_steps(flow_run_id) for flow_run_id in due_run_ids
    ))) if due_run_ids else 0

    active_run_ids = get_active_durable_flow_run_ids()
    for flow_run_id in active_run_ids:
        _schedule_durable_wakeups(flow_run_id)
    return {"reconciled": reconciled, "dispatched": dispatched}


FLOW_STOP_REASON = "Stopped by user"


async def drain_stopped_flows(dispatcher, flow_run_id=None):
    """Retry stopping active turns after the durable Flow freeze commits."""
    from . import continuations, stats_db
    from .runners import get_active_msg_ids

    def pending():
        active = set(get_active_msg_ids())
        with stats_db._connection() as conn:
            rows = conn.execute("""
                SELECT m.id AS child_id,m.topic,m.status
                FROM flow_runs r JOIN flow_steps s USING (flow_run_id)
                JOIN chat_messages m ON m.id=s.assistant_msg_id
                WHERE r.status='cancelled' AND r.cancellation_reason=?
                  AND NOT EXISTS (SELECT 1 FROM remote_turns WHERE msg_id=m.id)
                  AND (? IS NULL OR r.flow_run_id=?)
                  AND m.status IN ('pending','cancelled')
            """, (FLOW_STOP_REASON, flow_run_id, flow_run_id))
            return [dict(row, cancel_requested=True) for row in rows
                    if row['status'] == 'pending' or row['child_id'] in active]

    await continuations.cancel_descendants(dispatcher, await continuations.call(pending), reason="Flow stopped")


async def maintain_durable_flows() -> None:
    """Periodic safety scan; notifications and sleepers remain optimizations."""
    from .server import dispatcher

    while True:
        await asyncio.sleep(20)
        try:
            await drain_stopped_flows(dispatcher)
        except Exception:
            log.exception("durable Flow stop maintenance failed")
        try:
            await recover_durable_flows()
        except Exception:
            log.exception("durable Flow periodic recovery failed")


async def _dispatch_or_schedule(flow_run_id: str, step: dict) -> bool:
    delay = int(step.get("delay_seconds") or 0)
    schedule_key = step.get("schedule_key")
    # Claim synchronously — check-then-add with no `await` between them, so
    # this can't interleave with another coroutine doing the same check for
    # the identical step (see next_chain_steps' scheduled branch for why
    # that race is real: several messages in one multi-origin chain can each
    # complete and independently decide the same branch still needs
    # dispatching before any of them has committed proof otherwise). Only
    # the first caller to reach this line for a given schedule_key wins.
    if schedule_key in _SCHEDULED_DISPATCHES:
        return False
    _SCHEDULED_DISPATCHES.add(schedule_key)
    if delay <= 0:
        try:
            await _dispatch_next_step(flow_run_id, step)
        finally:
            _SCHEDULED_DISPATCHES.discard(schedule_key)
        return True

    async def later() -> None:
        try:
            await asyncio.sleep(delay)
            await _dispatch_next_step(flow_run_id, step)
        except Exception:
            log.exception("delayed flow dispatch failed flow_run_id=%s route=%s", flow_run_id, step.get("route"))
        finally:
            _SCHEDULED_DISPATCHES.discard(schedule_key)

    asyncio.create_task(later(), name=f"squid-flow-delay-{flow_run_id}")
    return True


async def continue_chain(msg_id: int) -> None:
    """Called after a message finishes successfully. If it's a step in a
    Squid Flow route chain with more steps to run, dispatch the next one —
    entirely server-side, independent of any connected browser tab."""
    try:
        if await complete_durable_step(msg_id):
            return
        flow_run_id = get_flow_run_id_for_message(msg_id)
        if not flow_run_id:
            return
        steps = next_chain_steps(flow_run_id)
        if not steps:
            return
        # No "is msg_id still the last row" re-check here (there used to be
        # one) — that was only ever valid for a single linear branch, where
        # nothing else could complete concurrently. A join's origins run in
        # parallel and are dispatched (and therefore id-ordered) up front,
        # so they can *finish* in any order: whichever origin finishes last
        # chronologically is not guaranteed to hold the highest id, and that
        # stale check silently dropped the dispatch whenever it didn't (the
        # join would then never fire its target). The real
        # boot-sweep-vs-live-hook race is already handled per-step by
        # _dispatch_or_schedule's atomic schedule_key claim below.
        for step in steps:
            await _dispatch_or_schedule(flow_run_id, step)
    except Exception:
        log.exception("flow continuation failed for msg_id=%s", msg_id)


async def sweep_incomplete_flows() -> int:
    """Boot-time recovery: resume any Squid Flow chain whose last known step
    finished but whose next step was never dispatched — e.g. the server
    restarted mid-chain, or (pre-existing bug) the step used to depend on a
    client JS closure that never fired. Safe to call repeatedly."""
    resumed = 0
    try:
        for flow_run_id in get_flow_run_ids_with_row_counts(tuple(range(2, 41))):
            try:
                steps = next_chain_steps(flow_run_id)
            except Exception:
                log.exception("flow sweep failed to evaluate flow_run_id=%s", flow_run_id)
                continue
            if not steps:
                continue
            log.warning("flow sweep resuming stalled chain flow_run_id=%s route=%s", flow_run_id, steps[0]["route"])
            try:
                for step in steps:
                    if await _dispatch_or_schedule(flow_run_id, step):
                        resumed += 1
            except Exception:
                log.exception("flow sweep failed to dispatch flow_run_id=%s", flow_run_id)
    except Exception:
        log.exception("flow sweep failed")
    return resumed
