"""Browser-managed direct Squid credentials. Public settings never include saved tokens."""
import asyncio
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
from contextlib import contextmanager

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from websockets.exceptions import WebSocketException

from . import instance_auth, stats_db
from .config import _cfg

router = APIRouter(prefix="/config/peers")
KEY = re.compile(r"sqd_([a-f0-9]{24})_[a-f0-9]{64}")


@contextmanager
def store():
    with instance_auth.instance_credentials()._connect() as conn:
        conn.row_factory = sqlite3.Row
        # CLI callers and isolated tests may open the store before server startup.
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peer_profiles'").fetchone():
            _create_tables(conn)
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


def match_profile(profile, token, manual=None, *, fingerprints=None):
    from .providers import PROVIDERS
    account = profile.get("account")
    if fingerprints is None:
        fingerprints = {}
    for name, provider in list(PROVIDERS.items()):
        if provider.gauge.type != profile.get("gauge"):
            continue
        if account:
            # A dedicated Claude check runs the CLI. Probe once per provider
            # within this pairing and Settings request, including failed probes.
            if name not in fingerprints:
                fingerprints[name] = fingerprint(provider, token)
            if fingerprints[name] == account:
                return name
        if not account and name == manual:
            return name
    return None


def manual_target(record, agent, provider, gauge):
    """Only use a mapping for the remote provider and meter it was made for."""
    from .providers import get_provider
    if not provider or record.get("providers", {}).get(agent) != provider:
        return None
    profile = record.get("profiles", {}).get(agent, {})
    if profile.get("account") or not gauge or profile.get("gauge") != gauge:
        return None
    name = record.get("mappings", {}).get(agent)
    local = get_provider(name) if name else None
    return name if local and local.gauge.type == gauge else None


def turn_mapping(mid):
    with stats_db._connection() as conn:
        row = conn.execute("SELECT p.local_provider, p.account, r.endpoint, r.principal, "
                           "json_extract(r.payload,'$.provider') AS provider FROM remote_progress p "
                           "JOIN remote_turns r USING(msg_id) WHERE msg_id=?", (mid,)).fetchone()
    if not row or not row["local_provider"]:
        return {}
    from .remote_squid import identity
    from .providers import get_provider
    host, agent = row["endpoint"].split("/")
    record = outgoing(host)
    if not record or identity(record) != row["principal"]:
        return {}
    name = row["local_provider"]
    if row["account"]:
        if fingerprint(get_provider(name), record["token"]) != row["account"]:
            return {}
    else:
        gauge = record["profiles"].get(agent, {}).get("gauge")
        if manual_target(record, agent, row["provider"], gauge) != name:
            return {}
    return {"provider": name}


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


def hosts():
    with store() as conn:
        rows = conn.execute("SELECT host,prefix,agents FROM peer_hosts ORDER BY prefix").fetchall()
    return [dict(host=r["host"], prefix=r["prefix"], agents=list(json.loads(r["agents"]))) for r in rows]


def destinations():
    return {f"{h['prefix']}_{agent}": f"{h['host']}/{agent}" for h in hosts() for agent in h["agents"]}


@router.get("")
def settings():
    with store() as conn:
        keys = [dict(row) for row in conn.execute("SELECT id,name FROM peer_keys ORDER BY name")]
    from .providers import PROVIDERS
    items = hosts()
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
                key for key, provider in PROVIDERS.items() if provider.gauge.type == profile.get("gauge")]
            pool = profile.get("account") or record["providers"].get(agent)
            used = profile.get("used") if pool not in seen_accounts else None
            if used is not None:
                seen_accounts.add(pool)
            item["accounts"][agent] = dict(local=name, choices=choices, used=used,
                                            changed=profile.get("changed", False))
    return {"keys": keys, "hosts": items}


@router.post("/mapping")
def map_account(body: dict):
    from .providers import get_provider
    prefix, agent, name = (body.get(k) for k in ("prefix", "agent", "provider"))
    if not all(isinstance(x, str) for x in (prefix, agent, name)):
        return JSONResponse({"error": "Invalid account mapping."}, 400)
    with store() as conn:
        row = conn.execute("SELECT * FROM peer_profiles JOIN peer_hosts USING(prefix,epoch) WHERE prefix=?", (prefix,)).fetchone()
        profile = json.loads(row["profiles"]).get(agent) if row else None
        if (not profile or profile.get("account") or (name and
                (not get_provider(name) or get_provider(name).gauge.type != profile.get("gauge")))):
            return JSONResponse({"error": "Refresh the host and check the provider."}, 409)
        mappings = json.loads(row["mappings"])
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
        # Retain only the identity pin so a replacement cannot inherit topic permissions.
        conn.execute("UPDATE peer_profiles SET profiles='{}', mappings='{}', checked='' WHERE prefix=?", (prefix,))
    return {"ok": True}


async def discover(host, token):
    from .remote_squid import DirectConnection
    async with DirectConnection(f"wss://{host}/ws/peer/v1", open_timeout=6, close_timeout=2) as ws:
        await ws.send(json.dumps({"token": token, "discover": True, "meters": True}))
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
                or (v.get("account") is not None and not re.fullmatch("[a-f0-9]{64}", v["account"]))
                for k, v in profiles.items()):
            raise ValueError
        profiles = {k: {field: v.get(field) for field in ("account", "gauge", "used")} for k, v in profiles.items()}
        return hello["epoch"], agents, profiles


@router.post("/hosts")
async def add(body: dict):
    prefix = body.get("prefix")
    host = body.get("host")
    if not isinstance(prefix, str) or not re.fullmatch("[a-z0-9-]{1,40}", prefix):
        return JSONResponse({"error": "Use lowercase letters, digits or hyphens for the host name."}, 400)
    with store() as conn:
        saved = conn.execute("SELECT * FROM peer_hosts WHERE prefix=?", (prefix,)).fetchone()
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
        epoch, agents, profiles = await discover(host, token)
        configured = _cfg.get("remote_agents")
        names = set(configured) if isinstance(configured, dict) else set()
        names.update(item["name"] for item in stats_db.list_agents())
        if any(f"{prefix}_{agent}" in names for agent in agents):
            return JSONResponse({"error": "Agent name already in use. Choose another host name."}, 409)
        with store() as conn:
            previous = conn.execute("SELECT * FROM peer_profiles WHERE prefix=?", (prefix,)).fetchone()
            if previous and previous["epoch"] != epoch:
                return JSONResponse({"error": "This name belongs to a different host. Use a new name and authorize its providers."}, 409)
            mappings = {}
            if saved:
                if epoch != saved["epoch"]:
                    return JSONResponse({"error": "Host identity changed. Verify the host before reconnecting."}, 409)
                old_profiles = json.loads(previous["profiles"])
                old_agents = json.loads(saved["agents"])
                for agent, profile in profiles.items():
                    if agent in old_agents and (old_agents[agent] != agents[agent] or
                            old_profiles.get(agent, {}).get("account") != profile.get("account")):
                        profile["changed"] = True
                mappings = {k: v for k, v in json.loads(previous["mappings"]).items()
                            if k in profiles and not profiles[k].get("account")
                            and old_profiles.get(k, {}).get("gauge") == profiles[k]["gauge"]
                            and agents[k] == old_agents.get(k)}
                changed = conn.execute("UPDATE peer_hosts SET agents=? WHERE prefix=? AND token=? AND host=?",
                                       (json.dumps(agents), prefix, token, host))
                if not changed.rowcount:
                    return JSONResponse({"error": "The connection changed during refresh."}, 409)
            else:
                conn.execute("INSERT INTO peer_hosts VALUES(?,?,?,?,?)",
                             (host, prefix, token, epoch, json.dumps(agents)))
            conn.execute("INSERT OR REPLACE INTO peer_profiles VALUES(?,?,?,?,strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                         (prefix, epoch, json.dumps(profiles), json.dumps(mappings)))
    except sqlite3.IntegrityError:
        return JSONResponse({"error": "Host or name already connected."}, 409)
    except (OSError, WebSocketException, ValueError, KeyError, TypeError):
        return JSONResponse({"error": "Connection failed. Check the address, TLS certificate and API key."}, 400)
    return {"ok": True}
