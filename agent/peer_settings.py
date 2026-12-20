"""Browser-managed direct Squid credentials. Public settings never include saved tokens."""
import asyncio
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time
from functools import lru_cache
from contextlib import contextmanager

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from websockets.exceptions import WebSocketException

from . import instance_auth, stats_db
from .config import _cfg

router = APIRouter(prefix="/config/peers")
ALIAS_PREFIX = re.compile(r"[a-zA-Z0-9_]{1,41}")
KEY = re.compile(r"sqd_([a-f0-9]{24})_[a-f0-9]{64}")


@contextmanager
def store(*, write=False):
    with instance_auth.instance_credentials()._connect() as conn:
        conn.row_factory = sqlite3.Row
        # CLI callers and isolated tests may open the store before server startup.
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peer_imports'").fetchone():
            _create_tables(conn)
        if write and not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        yield conn


def _create_tables(conn):
    conn.execute("BEGIN IMMEDIATE")
    conn.execute("""CREATE TABLE IF NOT EXISTS peer_keys (
        id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, digest BLOB NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS peer_hosts (
        host TEXT PRIMARY KEY, prefix TEXT UNIQUE NOT NULL, token TEXT NOT NULL,
        epoch TEXT NOT NULL, agents TEXT NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS peer_profiles (
        prefix TEXT PRIMARY KEY, epoch TEXT NOT NULL, profiles TEXT NOT NULL,
        mappings TEXT NOT NULL, checked TEXT NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS peer_aliases (
        prefix TEXT PRIMARY KEY, stem TEXT NOT NULL, overrides TEXT NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS peer_imports (
        prefix TEXT PRIMARY KEY, providers TEXT NOT NULL, removed TEXT NOT NULL)""")
    if conn.execute("SELECT 1 FROM peer_hosts WHERE prefix NOT IN (SELECT prefix FROM peer_profiles)").fetchone():
        conn.execute("""INSERT OR IGNORE INTO peer_profiles
                        SELECT prefix,epoch,'{}','{}','' FROM peer_hosts""")


def initialize():
    with store():
        pass


def authenticate(token):
    match = KEY.fullmatch(token)
    if match:
        with store() as conn:
            row = conn.execute("SELECT digest FROM peer_keys WHERE id=?", (match[1],)).fetchone()
        if row and secrets.compare_digest(row["digest"], hashlib.sha256(token.encode()).digest()):
            return match[1]
    raise PermissionError


def fingerprint(provider, token):
    """Scope comparisons to a pairing. Never compare login generations or API secrets."""
    from . import codex_subscription as sub, creds, server
    if not provider:
        return None
    try:
        if provider.gauge.type == "codex":
            if provider.dedicated_login:
                tokens = sub._codex_tokens(sub.home_for(provider.id))
            else:
                tokens = creds.get_codex_cli_auth()
                if server._host_codex_quota_credentials() != (tokens.get("access_token"), tokens.get("account_id")):
                    return None
            if not tokens.get("account_id") or not tokens.get("id_token"):
                return None
            account = sub._codex_account(tokens, stable_only=True)
        elif provider.gauge.type == "claude" and provider.dedicated_login:
            home = sub.home_for(provider.id, "claudecode")
            if not home.is_dir():
                return None
            details = sub.claude_account_details(home)
            account = json.dumps([details["email"].strip().casefold(), details["org_id"]]) if details else None
        else:
            return None
    except (OSError, ValueError, RuntimeError, TimeoutError):
        return None
    if account:
        return hmac.new(token.encode(), f"{provider.gauge.type}/{account}".encode(), "sha256").hexdigest()


def _compatible(profile, provider):
    if "subscription_harness" not in profile:
        return provider.gauge.type == profile.get("gauge")
    harness = profile["subscription_harness"]
    return bool(harness) and harness == provider.subscription_harness


def match_profile(profile, token, manual=None, *, fingerprints=None):
    from .providers import PROVIDERS
    account = profile.get("account")
    if fingerprints is None:
        fingerprints = {}
    for name, provider in list(PROVIDERS.items()):
        if not account:
            if name == manual and _compatible(profile, provider):
                return name
            continue
        if provider.gauge.type != profile.get("gauge"):
            continue
        if account:
            # A dedicated Claude check runs the CLI. Probe once per provider
            # within this pairing and Settings request, including failed probes.
            if name not in fingerprints:
                fingerprints[name] = fingerprint(provider, token)
            if fingerprints[name] == account:
                return name
    return None


@lru_cache(maxsize=64)
def _display_fingerprints(pairing_digest, minute):
    # Display only. Avoid repeated CLI probes when refreshing composer data.
    return {}


def _display_cache(token):
    return _display_fingerprints(hashlib.sha256(token.encode()).digest(), int(time.monotonic() // 60))


def alias_provider_color(record, agent):
    from .providers import get_provider
    if not record or agent not in record["profiles"]:
        return None
    token = record["token"]
    fingerprints = _display_cache(token)
    name = match_profile(record["profiles"][agent], token, record["mappings"].get(agent),
                         fingerprints=fingerprints)
    provider = get_provider(name) if name else None
    return provider.color if provider else None


def manual_target(record, agent, provider, execution):
    """Only use a mapping for the remote provider and meter it was made for."""
    from .providers import get_provider
    if not provider or record.get("providers", {}).get(agent) != provider:
        return None
    profile = record.get("profiles", {}).get(agent, {})
    if (profile.get("account") or execution.get("account") or not execution.get("gauge")
            or profile.get("gauge") != execution["gauge"]):
        return None
    name = record.get("mappings", {}).get(agent)
    local = get_provider(name) if name else None
    return name if local and _compatible(profile, local) and _compatible(execution, local) else None


def turn_mapping(mid):
    with stats_db._connection() as conn:
        row = conn.execute("SELECT p.local_provider, p.account, r.endpoint, r.principal, r.agent_uid, "
                           "json_extract(r.payload,'$.provider') AS provider, json_extract(r.payload,'$.reverse') AS reverse FROM remote_progress p "
                           "JOIN remote_turns r USING(msg_id) WHERE msg_id=?", (mid,)).fetchone()
    if not row or not row["local_provider"]:
        return {}
    from .remote_squid import identity
    from .providers import get_provider
    host, agent = row["endpoint"].split("/")
    record = outgoing(host)
    if not record or identity(record) != row["principal"]:
        return {}
    if row["agent_uid"] and record.get("profiles", {}).get(agent, {}).get("agent_uid") != row["agent_uid"]:
        return {}
    name = row["local_provider"]
    if row["account"]:
        salt = "shared/" + hashlib.sha256(record["token"].encode()).hexdigest() if row["reverse"] else record["token"]
        if fingerprint(get_provider(name), salt) != row["account"]:
            return {}
    else:
        profile = record["profiles"].get(agent, {})
        if manual_target(record, agent, row["provider"], profile) != name:
            return {}
    return {"provider": name}


@router.get("/conversation")
def conversation(topic: str, agent: str = "", destination: str = ""):
    """Expose only the selected route's labels and recent feed activity."""
    from . import peer_conversations, peer_replay, remote_squid
    link = peer_conversations.lookup(topic)
    if link and not destination and (not agent or agent == link["agent"]):
        with stats_db._connection() as conn:
            if not conn.execute("SELECT 1 FROM peer_conversation_turns WHERE conversation_id=? LIMIT 1",
                                (link["id"],)).fetchone():
                return {}
        try:
            name = peer_conversations.peer_label(link["peer"])
        except PermissionError:
            return dict(host="This host", topic=link["origin_topic"], status="Revoked")
        valid = stats_db.peer_agent(link["agent"]).get("uid") == link["agent_uid"]
        return dict(host="This host", peer=name, topic=link["origin_topic"],
                    status="Connected" if valid and peer_replay.connected(link["id"]) else "Offline")
    endpoint = destinations().get(agent)
    if not endpoint or (destination and endpoint != destination):
        return {}
    host, name = endpoint.split("/")
    record = outgoing(host)
    if not record:
        return {}
    uid = record["profiles"].get(name, {}).get("agent_uid")
    with stats_db._connection() as conn:
        row = conn.execute("""SELECT id, remote_topic FROM remote_conversations
            WHERE principal=? AND agent_uid=? AND topic=? AND endpoint=?""",
            (remote_squid.identity(record), uid, topic, endpoint)).fetchone()
    if not row:
        return {"pending": True}
    return dict(host=host, topic=row["remote_topic"],
                status="Connected" if peer_replay.connected(row["id"]) else "Offline")


@router.get("/turn/{mid}")
def quota_target(mid: int):
    return turn_mapping(mid)


def outgoing(host):
    with store() as conn:
        row = conn.execute("SELECT * FROM peer_hosts JOIN peer_profiles USING(prefix,epoch) WHERE host=?", (host,)).fetchone()
    if row:
        return dict(prefix=row["prefix"], mappings=json.loads(row["mappings"]),
                    profiles=json.loads(row["profiles"]), checked=row["checked"],
                    token=row["token"], epoch=row["epoch"], providers=json.loads(row["agents"]))


def _alias(agent, stem, overrides):
    override = overrides.get(agent, {})
    return {"name": override.get("name", stem + agent), "enabled": override.get("enabled", True)}


def _selection(conn, prefix):
    row = conn.execute("SELECT providers,removed FROM peer_imports WHERE prefix=?", (prefix,)).fetchone()
    return (json.loads(row["providers"]), json.loads(row["removed"])) if row else (None, [])


def _included(agents, providers, removed):
    excluded = set(removed)
    allowed = None if providers is None else set(providers)
    return [agent for agent, provider in agents.items()
            if agent not in excluded and (allowed is None or provider in allowed)]


def _hosts(conn, *, reporting=False):
    rows = conn.execute("SELECT host,prefix,agents,stem,overrides FROM peer_hosts "
                        "LEFT JOIN peer_aliases USING(prefix) ORDER BY prefix")
    for row in rows:
        stem = row["stem"] or row["prefix"] + "_"
        overrides = json.loads(row["overrides"] or "{}")
        catalog = json.loads(row["agents"])
        providers, removed = _selection(conn, row["prefix"])
        agents = list(catalog) if reporting else _included(catalog, providers, removed)
        aliases = {agent: _alias(agent, stem, overrides) for agent in agents}
        yield dict(host=row["host"], prefix=row["prefix"], agents=list(catalog), importProviders=providers, removed=removed,
                   aliasPrefix=stem, aliases=aliases)


def hosts(*, reporting=False):
    with store() as conn:
        return list(_hosts(conn, reporting=reporting))


def reporting_aliases():
    """Use one snapshot of the manual discovery cache for each statistics query."""
    labels = {}
    with store() as conn:
        for host in _hosts(conn, reporting=True):
            row = conn.execute("SELECT epoch,profiles FROM peer_profiles WHERE prefix=?",
                               (host["prefix"],)).fetchone()
            if row:
                for agent, profile in json.loads(row["profiles"]).items():
                    if profile.get("agent_uid") and agent in host["aliases"]:
                        labels[row["epoch"], profile["agent_uid"]] = host["aliases"][agent]["name"]
    return labels


def destinations():
    return {alias["name"]: f"{h['host']}/{agent}" for h in hosts()
            for agent, alias in h["aliases"].items() if alias["enabled"]}


def _reserved_names():
    configured = _cfg.get("remote_agents")
    names = set(configured) if isinstance(configured, dict) else set()
    names.update(item["name"] for item in stats_db.list_agents())
    return names


def _conflict(conn, prefix, agents, stem, overrides, names):
    for other in _hosts(conn):
        if other["prefix"] != prefix:
            names.update(alias["name"] for alias in other["aliases"].values())
    for agent in _included(agents, *_selection(conn, prefix)):
        name = _alias(agent, stem, overrides)["name"]
        if name in names:
            return JSONResponse({"error": f"Agent @{name} already exists. Choose another alias or prefix."}, 409)
        names.add(name)
    return None


def _valid_providers(value):
    return value is None or (isinstance(value, list) and all(
        provider is None or isinstance(provider, str) for provider in value))


@router.post("/imports")
def edit_imports(body: dict):
    prefix = body.get("prefix")
    if not isinstance(prefix, str) or not _valid_providers(body.get("providers")):
        return JSONResponse({"error": "Invalid provider selection."}, 400)
    names = _reserved_names()
    with store(write=True) as conn:
        row = conn.execute("SELECT agents,stem,overrides FROM peer_hosts LEFT JOIN peer_aliases USING(prefix) "
                           "WHERE prefix=?", (prefix,)).fetchone()
        if not row:
            return JSONResponse({"error": "Host no longer connected."}, 409)
        agents = json.loads(row["agents"])
        providers, removed = _selection(conn, prefix)
        if "providers" in body:
            providers = body["providers"]
        elif isinstance(body.get("agent"), str) and isinstance(body.get("remove"), bool):
            agent = body["agent"]
            if body["remove"]:
                if agent not in agents:
                    return JSONResponse({"error": "Agent no longer available."}, 409)
                if agent not in removed:
                    removed.append(agent)
            elif agent in removed:
                removed.remove(agent)
        else:
            return JSONResponse({"error": "Invalid import settings."}, 400)
        conn.execute("INSERT OR REPLACE INTO peer_imports VALUES (?,?,?)",
                     (prefix, json.dumps(providers), json.dumps(removed)))
        if error := _conflict(conn, prefix, agents, row["stem"] or prefix + "_",
                              json.loads(row["overrides"] or "{}"), names):
            conn.rollback()
            return error
    return {"ok": True}


@router.post("/aliases")
def edit_alias(body: dict):
    prefix, agent, name, enabled = (body.get(k) for k in ("prefix", "agent", "name", "enabled"))
    new_stem = body.get("aliasPrefix")
    if not isinstance(prefix, str):
        return JSONResponse({"error": "Invalid host name."}, 400)
    if new_stem is not None:
        if not isinstance(new_stem, str) or not ALIAS_PREFIX.fullmatch(new_stem):
            return JSONResponse({"error": "Use letters, digits or underscores for the alias prefix."}, 400)
    elif not isinstance(agent, str) or not isinstance(name, str) or not isinstance(enabled, bool):
        return JSONResponse({"error": "Invalid alias settings."}, 400)
    names = _reserved_names()
    with store(write=True) as conn:
        row = conn.execute("SELECT agents,stem,overrides FROM peer_hosts LEFT JOIN peer_aliases USING(prefix) "
                           "WHERE prefix=?", (prefix,)).fetchone()
        agents = json.loads(row["agents"]) if row else {}
        if not row or (new_stem is None and agent not in agents):
            return JSONResponse({"error": "This remote agent is no longer available."}, 409)
        stem = row["stem"] or prefix + "_"
        overrides = json.loads(row["overrides"] or "{}")
        if new_stem is not None:
            # Older disabled defaults stored the full name. Only explicit
            # overrides should stay fixed when the host prefix changes.
            for key, alias in overrides.items():
                if not alias["enabled"] and not alias.get("custom") and alias.get("name") == stem + key:
                    alias.pop("name")
                elif "name" in alias:
                    alias["custom"] = True
            stem = new_stem
        else:
            current = _alias(agent, stem, overrides)
            if name != current["name"] and not re.fullmatch(r"[a-zA-Z0-9_]+", name):
                return JSONResponse({"error": "Use letters, digits or underscores for the alias."}, 400)
            if name != stem + agent or (name == current["name"] and overrides.get(agent, {}).get("custom")):
                overrides[agent] = dict(name=name, enabled=enabled, custom=True)
            elif enabled:
                overrides.pop(agent, None)
            else:
                overrides[agent] = dict(enabled=False)
        if error := _conflict(conn, prefix, agents, stem, overrides, names):
            return error
        conn.execute("INSERT OR REPLACE INTO peer_aliases VALUES (?,?,?)", (prefix, stem, json.dumps(overrides)))
    return {"ok": True}


@router.get("")
def settings():
    with store() as conn:
        keys = [dict(row) for row in conn.execute("SELECT id,name FROM peer_keys ORDER BY name")]
    from .providers import PROVIDERS
    items = hosts(reporting=True)
    for item in items:
        record = outgoing(item["host"])
        if not record:
            continue
        item["checked"] = record["checked"]
        item["providers"] = record["providers"]
        item["accounts"] = {}
        seen_accounts = set()
        fingerprints = {}
        for agent, profile in record["profiles"].items():
            name = match_profile(profile, record["token"], record["mappings"].get(agent),
                                 fingerprints=fingerprints)
            choices = [] if profile.get("account") else [
                key for key, provider in PROVIDERS.items() if _compatible(profile, provider)]
            pool = profile.get("account") or record["providers"].get(agent)
            used = profile.get("used") if pool not in seen_accounts else None
            if used is not None:
                seen_accounts.add(pool)
            item["accounts"][agent] = dict(local=name, choices=choices, used=used, gauge=profile.get("gauge"),
                                            changed=profile.get("changed", False))
        _display_cache(record["token"]).update(fingerprints)
        matches = {a: account["local"] for a, account in item["accounts"].items()}
        item.update(_saved_review(record["providers"], record["profiles"], record["mappings"], matches,
                                  (item["importProviders"], item["removed"]), item["aliasPrefix"],
                                  item["aliases"], record["token"], record["epoch"]))
    return {"keys": keys, "hosts": items}


@router.post("/mapping")
def map_account(body: dict):
    from .providers import get_provider
    prefix, remote, gauge, name = (body.get(k) for k in ("prefix", "remote", "gauge", "provider"))
    if not all(isinstance(x, str) for x in (prefix, remote, gauge, name)) or not remote or not gauge:
        return JSONResponse({"error": "Invalid account mapping."}, 400)
    with store(write=True) as conn:
        row = conn.execute("SELECT * FROM peer_profiles JOIN peer_hosts USING(prefix,epoch) WHERE prefix=?", (prefix,)).fetchone()
        agents = json.loads(row["agents"]) if row else {}
        profiles = json.loads(row["profiles"]) if row else {}
        targets = [agent for agent, profile in profiles.items()
                   if agents.get(agent) == remote and profile.get("gauge") == gauge and not profile.get("account")]
        local = get_provider(name) if name else None
        if not targets or (name and (not local or any(
                not _compatible(profiles[a], local) for a in targets))):
            return JSONResponse({"error": "Refresh the host and check the provider."}, 409)
        mappings = json.loads(row["mappings"])
        for agent in targets:
            if name:
                mappings[agent] = name
            else:
                mappings.pop(agent, None)
        conn.execute("UPDATE peer_profiles SET mappings=? WHERE prefix=?", (json.dumps(mappings), prefix))
    return {"ok": True}


@router.post("/keys")
def generate(body: dict):
    name = body.get("name")
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
        return JSONResponse({"error": "Enter a key name."}, 400)
    kid = secrets.token_hex(12)
    token = f"sqd_{kid}_{secrets.token_hex(32)}"
    try:
        with store() as conn:
            conn.execute("INSERT INTO peer_keys VALUES(?,?,?)",
                         (kid, name.strip(), hashlib.sha256(token.encode()).digest()))
    except sqlite3.IntegrityError:
        return JSONResponse({"error": "That key name is already in use."}, 409)
    return JSONResponse({"token": token}, headers={"Cache-Control": "no-store"})


@router.delete("/keys/{kid}")
def revoke(kid: str):
    with store() as conn:
        conn.execute("DELETE FROM peer_keys WHERE id=?", (kid,))
    return {"ok": True}


@router.delete("/hosts/{prefix}")
def remove(prefix: str):
    with store() as conn:
        conn.execute("DELETE FROM peer_hosts WHERE prefix=?", (prefix,))
        conn.execute("DELETE FROM peer_aliases WHERE prefix=?", (prefix,))
        conn.execute("DELETE FROM peer_imports WHERE prefix=?", (prefix,))
        # Retain only the identity pin so a replacement cannot inherit topic permissions.
        conn.execute("UPDATE peer_profiles SET profiles='{}', mappings='{}', checked='' WHERE prefix=?", (prefix,))
    return {"ok": True}


def meter_window(data):
    if not isinstance(data, dict):
        return None
    used = data.get("used_percent")
    if type(used) not in (int, float) or not 0 <= used <= 100:
        return None
    window = {"used_percent": used}
    reset = data.get("reset_at")
    if (type(reset) in (int, float) and 0 < reset < 10**11
            or isinstance(reset, str) and re.fullmatch(r"[0-9T:.+Z-]{10,40}", reset)):
        window["reset_at"] = reset
    return window


@router.get("/quota/{alias}")
async def remote_quota(alias: str, tz_offset_minutes: int = 0):
    from . import remote_squid, server
    endpoint = remote_squid.aliases().get(alias, {}).get("destination")
    if not endpoint:
        return JSONResponse({"error": "Unknown remote agent"}, status_code=404)
    host, agent = endpoint.split("/", 1)
    record = outgoing(host)
    profile = (record or {}).get("profiles", {}).get(agent, {})
    if profile:
        token = record["token"]
        local = await asyncio.to_thread(match_profile, profile, token, record["mappings"].get(agent),
                                        fingerprints=_display_cache(token))
        if local:
            return {"local": local}
        provider = record["providers"].get(agent)
        if provider and profile.get("gauge") in ("claude", "codex"):
            try:
                epoch, agents, profiles = await discover(host, token, meter_provider=provider)
                live = profiles.get(agent, {})
                window = meter_window(live.get("meter") or {"used_percent": live.get("used")})
                if (window and epoch == record["epoch"] and agents.get(agent) == provider
                        and live.get("gauge") == profile["gauge"]
                        and live.get("agent_uid") == profile.get("agent_uid")
                        and outgoing(host) == record):
                    color = live.get("color")
                    return dict(window, gauge=live["gauge"], seven_day=meter_window(live.get("weekly")),
                                color=color if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color) else None)
            except (WebSocketException, OSError, TimeoutError, ValueError, TypeError, KeyError):
                pass
    return await server._daily_usage(tz_offset_minutes, agent=alias, host=host)


async def discover(host, token, *, meter_provider=None):
    from .remote_squid import DirectConnection
    async with DirectConnection(f"wss://{host}/ws/peer/v1", open_timeout=6, close_timeout=2) as ws:
        request = {"token": token, "discover": True, "meters": True}
        if meter_provider:
            request["meter_provider"] = meter_provider
        await ws.send(json.dumps(request))
        hello = json.loads(await asyncio.wait_for(ws.recv(), 18))
        agents = hello["agents"]
        if (hello["v"] != 1 or not re.fullmatch("[a-f0-9]{64}", hello["epoch"])
                or not isinstance(agents, dict) or not all(
                    re.fullmatch("[a-zA-Z0-9_.-]+", name) and (provider is None or isinstance(provider, str))
                    for name, provider in agents.items())):
            raise ValueError
        profiles = hello.get("profiles", {})
        if not isinstance(profiles, dict) or any(
                k not in agents or not isinstance(v, dict) or not isinstance(v.get("gauge"), str)
                or ("revision" in v and not re.fullmatch("[a-f0-9]{64}", v["revision"]))
                or ("agent_uid" in v and not re.fullmatch("[a-f0-9]{32}", v["agent_uid"]))
                or (v.get("account") is not None and not re.fullmatch("[a-f0-9]{64}", v["account"]))
                for k, v in profiles.items()):
            raise ValueError
        profiles = {k: {field: v.get(field) for field in ("account", "gauge", "used", "subscription_harness", "agent_uid", "revision")
                        if field in v} for k, v in profiles.items()}
        if meter_provider:
            for key, profile in profiles.items():
                for field in ("meter", "weekly", "color"):
                    profile[field] = hello["profiles"][key].get(field)
        ids = [v["agent_uid"] for v in profiles.values() if "agent_uid" in v]
        if len(ids) != len(set(ids)):
            raise ValueError
        return hello["epoch"], agents, profiles


def _review_matches(profiles, token):
    # Dedicated login probes may run a CLI. Keep them outside the SQLite transaction.
    fingerprints = {}
    matches = {agent: match_profile(profile, token, fingerprints=fingerprints)
               for agent, profile in profiles.items() if profile.get("account")}
    _display_cache(token).update(fingerprints)
    return matches


def _refresh_review(agents, profiles, old_agents, old_profiles, mappings, choices, matches, selection, stem, overrides):
    from .providers import PROVIDERS

    allowed, removed = selection
    groups = {}
    for agent in sorted(agents.keys() | old_agents.keys()):
        provider = agents[agent] if agent in agents else old_agents[agent]
        group = groups.setdefault(provider, dict(provider=provider, agents=[], changes=[], manual=[],
                                                  enabled=allowed is None or provider in allowed,
                                                  automatic=[], choices=[], local=""))
        if agent not in agents:
            group["changes"].append(f"Removed · {agent}")
            continue
        profile = profiles.get(agent, {})
        old = old_profiles.get(agent, {})
        alias = _alias(agent, stem, overrides)
        label = "@" + alias["name"]
        if not alias["enabled"]:
            label += " (disabled)"
        group["agents"].append(dict(name=agent, label=label, selected=agent not in removed))
        if agent not in old_agents:
            group["changes"].append(f"Added · {label}")
        elif old_agents[agent] != provider:
            group["changes"].append(f"Changed · {label} from {old_agents[agent] or 'unknown'}")
        elif any(old.get(k) != profile.get(k) for k in
                 ("account", "gauge", "subscription_harness", "agent_uid", "revision")):
            group["changes"].append(f"Changed · {label}")
        if profile.get("account"):
            local = matches[agent]
            status = f"Matched automatically · {local}" if local else "No local account match · Separate"
            if status not in group["automatic"]:
                group["automatic"].append(status)
        elif provider and profile.get("gauge"):
            group["manual"].append(agent)
        elif "No meter · Separate" not in group["automatic"]:
            group["automatic"].append("No meter · Separate")

    for provider, group in groups.items():
        manual = group["manual"]
        if not manual:
            continue
        group["choices"] = [name for name, local in PROVIDERS.items()
                            if all(_compatible(profiles[a], local) for a in manual)]
        values = {mappings.get(a, "") for a in manual}
        group["mixed"] = len(values) > 1
        group["suggested"] = provider in group["choices"] and all(
            (provider, profiles[a]["gauge"]) not in choices for a in manual)
        group["local"] = provider if group["suggested"] else mappings.get(manual[0], "")
    return dict(groups=list(groups.values()))


def _saved_review(agents, profiles, mappings, matches, selection, stem, overrides, token, epoch):
    existing = {(agents[a], p.get("gauge")) for a, p in profiles.items()}
    review = _refresh_review(agents, profiles, agents, profiles, mappings, existing,
                             matches, selection, stem, overrides)
    state = [epoch, agents, profiles, mappings, selection, stem, review]
    review["review"] = hmac.new(token.encode(), json.dumps(state, sort_keys=True).encode(),
                                "sha256").hexdigest()
    return review


def _review_imports(groups, selections, current):
    allowed, removed = current
    if not isinstance(selections, list) or len(selections) != len(groups):
        return None
    providers = set(allowed or [])
    excluded = set(removed)
    restrict = allowed is not None
    for group, choice in zip(groups, selections):
        if not isinstance(choice, dict) or not isinstance(choice.get("enabled"), bool):
            return None
        names = {a["name"] for a in group["agents"]}
        skip = choice.get("excluded")
        if not isinstance(skip, list) or not all(isinstance(a, str) and a in names for a in skip):
            return None
        if not names:
            continue
        if choice["enabled"]:
            providers.add(group["provider"])
            excluded.difference_update(names)
            excluded.update(skip)
        else:
            restrict = True
            providers.discard(group["provider"])
    return (sorted(providers, key=str) if restrict else None, sorted(excluded))


@router.post("/hosts")
async def add(body: dict):
    prefix = body.get("prefix")
    host = body.get("host")
    if not isinstance(prefix, str) or not re.fullmatch("[a-z0-9-]{1,40}", prefix):
        return JSONResponse({"error": "Use lowercase letters, digits or hyphens for the host name."}, 400)
    with store() as conn:
        saved = conn.execute("SELECT peer_hosts.*, profiles FROM peer_hosts "
                             "JOIN peer_profiles USING(prefix,epoch) WHERE prefix=?", (prefix,)).fetchone()
    cached = body.get("cached") is True
    reviewing = cached or "preview" in body or "review" in body or "targets" in body
    if reviewing and (not saved or body.get("refresh") is not True):
        return JSONResponse({"error": "Refresh an existing connection."}, 409)
    if reviewing and not (body.get("preview") is True or isinstance(body.get("review"), str)):
        return JSONResponse({"error": "Missing refresh preview."}, 400)
    providers = body.get("importProviders")
    if not _valid_providers(providers):
        return JSONResponse({"error": "Invalid provider selection."}, 400)
    requested_stem = body.get("aliasPrefix") or prefix.replace("-", "_") + "_"
    if not isinstance(requested_stem, str) or not ALIAS_PREFIX.fullmatch(requested_stem):
        return JSONResponse({"error": "Use letters, digits or underscores for the alias prefix."}, 400)
    if body.get("refresh") is True and saved:
        host, token = saved["host"], saved["token"]
    else:
        if saved:
            return JSONResponse({"error": "That name is already in use."}, 409)
        token = body.get("token")
        if not isinstance(host, str) or not isinstance(token, str) or not KEY.fullmatch(token):
            return JSONResponse({"error": "Enter the host address and a Squid API key."}, 400)
        host = host.strip().lower().removeprefix("https://").rstrip("/")
        if ":" not in host:
            host += ":443"
        if not re.fullmatch(r"[a-z0-9.-]+:[0-9]{1,5}", host) or not 0 < int(host.split(":")[1]) <= 65535:
            return JSONResponse({"error": "Enter a hostname with an optional port."}, 400)
    try:
        if cached:
            epoch, agents, profiles = saved["epoch"], json.loads(saved["agents"]), json.loads(saved["profiles"])
        else:
            epoch, agents, profiles = await discover(host, token)
        if reviewing:
            matches = await asyncio.to_thread(_review_matches, profiles, token)
        names = _reserved_names()
        with store(write=True) as conn:
            previous = conn.execute("SELECT * FROM peer_profiles WHERE prefix=?", (prefix,)).fetchone()
            if previous and previous["epoch"] != epoch:
                return JSONResponse({"error": "This name belongs to a different host. Use a new name and authorize its providers."}, 409)
            alias_row = conn.execute("SELECT stem,overrides FROM peer_aliases WHERE prefix=?", (prefix,)).fetchone()
            stem = (alias_row["stem"] if alias_row else prefix + "_") if saved else requested_stem
            overrides = json.loads(alias_row["overrides"]) if alias_row else {}
            if not saved and providers is not None:
                conn.execute("INSERT INTO peer_imports VALUES (?,?,?)", (prefix, json.dumps(providers), "[]"))
            if not reviewing and (error := _conflict(conn, prefix, agents, stem, overrides, names)):
                conn.rollback()
                return error
            mappings = {}
            if saved:
                if epoch != saved["epoch"]:
                    return JSONResponse({"error": "Host identity changed. Verify the host before reconnecting."}, 409)
                # A login or meter can change without changing the agent list.
                if not previous or previous["profiles"] != saved["profiles"]:
                    return JSONResponse({"error": "The connection changed during refresh."}, 409)
                old_profiles = json.loads(previous["profiles"])
                old_agents = json.loads(saved["agents"])
                for agent, profile in profiles.items():
                    if agent in old_agents and (old_agents[agent] != agents[agent] or
                            any(old_profiles.get(agent, {}).get(field) != profile.get(field)
                                for field in ("account", "agent_uid", "subscription_harness", "gauge"))):
                        profile["changed"] = True
                # Inherit a provider choice on discovery only when old agents agree.
                previous_mappings = json.loads(previous["mappings"])
                choices = {}
                for agent, profile in old_profiles.items():
                    if not profile.get("account") and old_agents.get(agent):
                        group = (old_agents[agent], profile.get("gauge"))
                        choices.setdefault(group, set()).add(previous_mappings.get(agent))
                for agent, profile in profiles.items():
                    if profile.get("account") or not agents[agent]:
                        continue
                    group = (agents[agent], profile["gauge"])
                    options = choices.get(group, set())
                    if len(options) == 1:
                        target = next(iter(options))
                    elif old_agents.get(agent) == group[0] and old_profiles.get(agent, {}).get("gauge") == group[1]:
                        target = previous_mappings.get(agent)
                    else:
                        continue
                    from .providers import get_provider
                    local = get_provider(target) if target else None
                    if local and _compatible(profile, local):
                        mappings[agent] = target
                if reviewing:
                    selection = _selection(conn, prefix)
                    if cached:
                        mappings = previous_mappings.copy()
                        review = _saved_review(agents, profiles, mappings, matches, selection, stem, overrides, token, epoch)
                        revision = review.pop("review")
                    else:
                        review = _refresh_review(agents, profiles, old_agents, old_profiles, mappings, choices,
                                                 matches, selection, stem, overrides)
                        # Recheck both sides on confirmation. Meter readings can drift while reviewing.
                        stable = {a: {k: v for k, v in p.items() if k != "used"} for a, p in profiles.items()}
                        state = [host, epoch, old_agents, old_profiles, previous_mappings, agents, stable,
                                 selection, stem, overrides, review]
                        revision = hmac.new(token.encode(), json.dumps(state, sort_keys=True).encode(),
                                            "sha256").hexdigest()
                    if body.get("preview") is True:
                        return dict(review=revision, **review)
                    if body["review"] != revision:
                        return JSONResponse({"error": "Settings changed. Refresh again to review."}, 409)
                    if "imports" in body:
                        selection = _review_imports(review["groups"], body["imports"], selection)
                        if selection is None:
                            return JSONResponse({"error": "Invalid agent selection."}, 400)
                        if body.get("allProviders") is True:
                            if any(g["agents"] and not c["enabled"] for g, c in zip(review["groups"], body["imports"])):
                                return JSONResponse({"error": "Conflicting provider selection."}, 400)
                            selection = (None, selection[1])
                        elif body.get("allProviders") is False and selection[0] is None:
                            selection = (list(dict.fromkeys(agents.values())), selection[1])
                    targets = body.get("targets")
                    if not isinstance(targets, list) or len(targets) != len(review["groups"]):
                        return JSONResponse({"error": "Missing quota decisions."}, 400)
                    for group, target in zip(review["groups"], targets):
                        if target is None:
                            if (group["choices"] and not group["mixed"] and
                                    (selection[0] is None or group["provider"] in selection[0])):
                                return JSONResponse({"error": "Missing quota decision."}, 400)
                            continue
                        if not group["choices"] or (target != "" and target not in group["choices"]):
                            return JSONResponse({"error": "Invalid quota choice."}, 400)
                        for agent in group["manual"]:
                            if target:
                                mappings[agent] = target
                            else:
                                mappings.pop(agent, None)
                    if "imports" in body:
                        conn.execute("INSERT OR REPLACE INTO peer_imports VALUES (?,?,?)",
                                     (prefix, json.dumps(selection[0]), json.dumps(selection[1])))
                    if error := _conflict(conn, prefix, agents, stem, overrides, names):
                        conn.rollback()
                        return error
                # Discovery runs outside the transaction. Reject a stale provider list
                # rather than pairing it with another refresh's quota mappings.
                changed = conn.execute("UPDATE peer_hosts SET agents=? WHERE prefix=? AND token=? AND host=? AND agents=?",
                                       (json.dumps(agents), prefix, token, host, saved["agents"]))
                if not changed.rowcount:
                    conn.rollback()
                    return JSONResponse({"error": "The connection changed during refresh."}, 409)
            else:
                conn.execute("INSERT INTO peer_hosts VALUES(?,?,?,?,?)",
                             (host, prefix, token, epoch, json.dumps(agents)))
                conn.execute("INSERT INTO peer_aliases VALUES (?,?,?)", (prefix, stem, "{}"))
            if cached:
                conn.execute("UPDATE peer_profiles SET mappings=? WHERE prefix=?", (json.dumps(mappings), prefix))
                return {"ok": True}
            conn.execute("INSERT OR REPLACE INTO peer_profiles VALUES(?,?,?,?,strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                         (prefix, epoch, json.dumps(profiles), json.dumps(mappings)))
    except sqlite3.IntegrityError:
        return JSONResponse({"error": "Host or name already connected."}, 409)
    except (OSError, WebSocketException, ValueError, KeyError, TypeError):
        return JSONResponse({"error": "Connection failed. Check the address, TLS certificate and API key."}, 400)
    return {"ok": True}
