"""Browser-bound exports. Access confined to the server event loop."""
import asyncio
from dataclasses import dataclass, field
import os
import re
import secrets
import shlex
import sys
import tempfile
import json
import sqlite3

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.exceptions import InvalidTag

from . import instance_auth

MAX_SAVED = 64 * 1024
MAX_FRAME = 1024 * 1024

_RESERVED = set("""
_ PWD OLDPWD SHLVL HOME PATH SHELL IFS ENV USER LOGNAME UID EUID GROUPS
TMP TMPDIR TEMP CDPATH FPATH ZDOTDIR SHELLOPTS PS1 PS2 PS3 PS4 PROMPT_COMMAND
TERM TERMINFO TTY HISTFILE XTRACEFD OPTIND RANDOM SECONDS LINENO PPID
LANG LANGUAGE LOCPATH GCONV_PATH CHARSET LOCALDOMAIN HOSTALIASES RES_OPTIONS
EDITOR VISUAL PAGER MANPAGER INPUTRC MAIL MAILPATH HOSTNAME HOST OSTYPE
DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS
RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER RUSTFLAGS CARGO_HOME RUSTUP_HOME
LUA_PATH LUA_CPATH LUA_INIT TCLLIBPATH JAVA_HOME JDK_HOME
VIRTUAL_ENV CONDA_PREFIX RUBYOPT RUBYLIB PERL5OPT PERL5LIB JAVA_TOOL_OPTIONS
_JAVA_OPTIONS JDK_JAVA_OPTIONS CLASSPATH NODE_OPTIONS NODE_PATH GODEBUG GOFLAGS
HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY FTP_PROXY SSL_CERT_FILE SSL_CERT_DIR
REQUESTS_CA_BUNDLE CURL_CA_BUNDLE SSH_AUTH_SOCK SSH_AGENT_PID
""".split())
_PREFIXES = (
    "SQUID_", "BASH", "ZSH", "LD_", "DYLD_", "PYTHON", "GIT_", "GH_",
    "GITHUB_", "XDG_", "CODEX_", "OPENAI_", "CLAUDE", "ANTHROPIC_",
    "COPILOT_", "GEMINI_", "GOOGLE_", "CURSOR_", "OPENCODE_", "SSH_",
    "AGY_", "ANTIGRAVITY_", "AZURE_OPENAI_", "OPENROUTER_", "DEEPSEEK_",
    "NPM_CONFIG_", "NODE_", "RUBY_", "PERL_", "LC_", "VSCODE_",
)


def eligible(name):
    key = name.upper()
    return (bool(re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*", name))
            and key not in _RESERVED and not key.startswith(_PREFIXES)
            and not key.endswith("_PROXY"))


@dataclass
class Entry:
    values: dict = field(default_factory=dict, repr=False)
    generation: object = field(default_factory=object)


class Store:
    def __init__(self, *, require_binding=False):
        self.require_binding = require_binding
        self.entries = {}
        self._ciphers = {}

    def bind(self, owner, connection):
        # Called only after instance_auth verifies the cookie. The database
        # holds its digest, which cannot be used to derive this key.
        token = connection.cookies.get(instance_auth.SESSION_COOKIE)
        if token and owner not in self._ciphers:
            key = HKDF(algorithm=hashes.SHA256(), length=32, salt=owner.encode(),
                       info=b"squid/topic-exports/v1").derive(token.encode())
            self._ciphers[owner] = AESGCM(key)

    def owners(self):
        return self._ciphers.keys() | {key[0] for key in self.entries}

    def clear(self):
        self.entries.clear()
        self._ciphers.clear()

    def sweep(self, active):
        for owner in self.owners() - active:
            self._ciphers.pop(owner, None)
        for key in list(self.entries):
            if key[0] not in active:
                self.entries.pop(key)

    def reset(self, key):
        if key[0] in self._ciphers:
            instance_auth.instance_credentials().save_exports(*key, None)
        self.entries.pop(key, None)

    def clear_topic(self, topic):
        instance_auth.instance_credentials().delete_topic_exports(topic)
        for key in list(self.entries):
            if key[1] == topic:
                self.entries.pop(key)

    def _entry(self, key):
        if key not in self.entries:
            owner, topic = key
            entry = Entry()
            cipher = self._ciphers.get(owner)
            if self.require_binding and cipher is None:
                # A queued command may start after cleanup removed its owner.
                # Leave this generation detached so it cannot commit.
                return entry
            if cipher:
                payload = instance_auth.instance_credentials().load_exports(*key)
                if payload is not None:
                    try:
                        data = cipher.decrypt(payload[:12], payload[12:], topic.encode())
                        entry.values = {k: v for k, v in json.loads(data).items() if eligible(k)}
                    except (InvalidTag, ValueError, TypeError, AttributeError):
                        raise RuntimeError("Cannot restore topic exports. Use ! env-reset.") from None
            self.entries[key] = entry
        return self.entries[key]

    def generation(self, key):
        return self._entry(key).generation

    def _active(self, owner):
        # A queued launch can outlive the session that authorized it. Check
        # cached exports at use time, independently of the periodic sweep.
        if owner not in self._ciphers:
            return True
        if instance_auth.instance_credentials().session_active(owner):
            return True
        self.sweep(self.owners() - {owner})
        return False

    def current_values(self, key, generation):
        entry = self.entries.get(key)
        if entry is None or entry.generation is not generation or not self._active(key[0]):
            return None
        return entry.values.copy()

    def snapshot(self, key):
        if key in self.entries and not self._active(key[0]):
            return None, {}
        entry = self._entry(key)
        return entry.generation, entry.values.copy()

    def commit(self, key, generation, before, after):
        try:
            values = self.current_values(key, generation)
        except (OSError, sqlite3.Error):
            return False
        if values is None:
            return False
        for name in before.keys() | after.keys():
            if not eligible(name) or before.get(name) == after.get(name):
                continue
            if name in after:
                values[name] = after[name]
            else:
                values.pop(name, None)
        if sum(len(os.fsencode(v)) + len(k) + 2 for k, v in values.items()) > MAX_SAVED:
            return False
        if values == self.entries[key].values:
            return True
        cipher = self._ciphers.get(key[0])
        if cipher:
            payload = None
            if values:
                nonce = secrets.token_bytes(12)
                payload = nonce + cipher.encrypt(nonce, json.dumps(values).encode(), key[1].encode())
            try:
                if not instance_auth.instance_credentials().save_exports(*key, payload):
                    return False
            except (OSError, sqlite3.Error):
                return False
        self.entries[key] = Entry(values)
        return True


store = Store(require_binding=True)

# Each helper waits for acknowledgement so process exit implies delivery.
# No inherited descriptor, shell expansion of values or files containing exports.
_HELPER = """
import os,socket,sys
data = b''.join(k+b'='+v+b'\\0' for k,v in os.environb.items())
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(3)
    s.connect(sys.argv[1])
    s.sendall(sys.argv[2].encode()+len(data).to_bytes(4,'big')+data)
    s.recv(1)
"""


def decode(data):
    if not data.endswith(b'\0'):
        raise ValueError
    env = {}
    for pair in data[:-1].split(b'\0'):
        name, value = pair.split(b'=', 1)
        name = os.fsdecode(name)
        if not name or name in env:
            raise ValueError
        env[name] = os.fsdecode(value)
    return env


class Capture:
    def __init__(self):
        self.frames = []
        self.server = None
        self.connections = set()
        self.short_dir = None
        self.token = secrets.token_hex(24)

    async def _read_frame(self, reader):
        header = await reader.readexactly(len(self.token) + 1 + 4)
        size = int.from_bytes(header[-4:], "big")
        if size > MAX_FRAME:
            raise ValueError
        data = await reader.readexactly(size)
        expected = (self.token + str(len(self.frames))).encode()
        if len(self.frames) >= 2 or header[:-4] != expected:
            raise ValueError
        self.frames.append(decode(data))

    async def receive(self, reader, writer):
        self.connections.add(writer)
        try:
            await asyncio.wait_for(self._read_frame(reader), 4)
            writer.write(b"1")
            await writer.drain()
        except (OSError, ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            self.connections.discard(writer)

    async def wrap(self, directory, command):
        path = directory + '/env'
        # Unix socket paths have a small platform-dependent byte limit.
        # Long TMPDIR values are common on macOS and in isolated test runs.
        if len(os.fsencode(path)) >= 104:
            self.short_dir = tempfile.TemporaryDirectory(prefix="sqd-", dir="/tmp")
            path = self.short_dir.name + "/env"
        self.server = await asyncio.start_unix_server(self.receive, path)

        def send(index):
            argv = [sys.executable, '-I', '-S', '-c', _HELPER, path, self.token + str(index)]
            # Redirect the group so xtrace cannot print the helper or nonce.
            return '{ ' + shlex.join(argv) + '; } </dev/null >/dev/null 2>&1 || :'

        return f"{send(0)}\n{command}\ncase $? in 0) {send(1)} ;; *) exit $? ;; esac"

    def close(self):
        if self.server:
            self.server.close()
        for writer in self.connections:
            writer.close()
        self.frames.clear()
        if self.short_dir:
            self.short_dir.cleanup()
            self.short_dir = None
