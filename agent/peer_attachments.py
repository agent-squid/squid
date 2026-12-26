"""Bounded, per-turn file snapshots for authenticated Squid peers."""
import base64
import os
from pathlib import Path
import stat
import tempfile

MAX_FILES = 16
MAX_BYTES = 8 << 20  # Leave room for base64 and prompt in the 16 MiB peer frame.


def _check_count(files):
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_FILES:
        raise ValueError(f"Remote turns accept 1 to {MAX_FILES} files.")


def _check_name(name):
    if (not isinstance(name, str) or not name.isprintable() or not name
            or name in (".", "..") or "/" in name or "\\" in name or len(name.encode()) > 255):
        raise ValueError("Invalid remote attachment name.")


def snapshot(paths):
    _check_count(paths)
    remaining = MAX_BYTES
    files = []
    for raw in paths:
        path = Path(raw).expanduser()
        _check_name(path.name)
        if not path.is_file():
            raise ValueError("Remote attachments must be regular files.")
        with open(path, "rb", opener=lambda p, flags: os.open(p, flags | os.O_NONBLOCK)) as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise ValueError("Remote attachments must be regular files.")
            data = source.read(remaining + 1)
        remaining -= len(data)
        if remaining < 0:
            raise ValueError("Remote attachments exceed 8 MiB total.")
        files.append({"name": path.name, "data": base64.b64encode(data).decode("ascii")})
    return files


def stage(files):
    _check_count(files)
    remaining = MAX_BYTES
    directory = tempfile.TemporaryDirectory(prefix="squid-peer-")
    paths = []
    try:
        for index, item in enumerate(files):
            if not isinstance(item, dict) or set(item) != {"name", "data"} or not isinstance(item["data"], str):
                raise ValueError("Invalid remote attachment.")
            _check_name(item["name"])
            data = base64.b64decode(item["data"], validate=True)
            remaining -= len(data)
            if remaining < 0:
                raise ValueError("Remote attachments exceed 8 MiB total.")
            path = Path(directory.name) / str(index) / item["name"]
            path.parent.mkdir(mode=0o700)
            path.write_bytes(data)
            path.chmod(0o400)
            paths.append(str(path))
        return directory, paths
    except BaseException:
        directory.cleanup()
        raise
