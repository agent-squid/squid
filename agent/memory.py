import hashlib
import os
import re
import tempfile
from pathlib import Path
from typing import Optional

import yaml

from .topics import memory_root_slug


_SQUID_HOME = Path.home() / ".squid"
TOPICS_CONTEXT_DIR = _SQUID_HOME / "context" / "topics"


def _content_revision(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def _split_frontmatter(content: str) -> tuple[Optional[str], str]:
    if not content.startswith("---"):
        return None, content
    lines = content.splitlines(keepends=True)
    if not lines:
        return None, content
    if lines[0].strip() != "---":
        return None, content

    offset = len(lines[0])
    for line in lines[1:]:
        if line.strip() == "---":
            yaml_text = content[len(lines[0]):offset]
            body_start = offset + len(line)
            return yaml_text, content[body_start:]
        offset += len(line)
    return None, content


def _load_frontmatter(content: str, *, strict: bool = False) -> dict:
    yaml_text, _body = _split_frontmatter(content)
    if yaml_text is None:
        if strict and content.startswith("---") and content.split("\n", 1)[0].strip() == "---":
            raise ValueError("Topic memory front matter is missing its closing delimiter.")
        return {}
    try:
        data = yaml.safe_load(yaml_text)
    except yaml.YAMLError:
        if strict:
            raise ValueError("Topic memory front matter contains invalid YAML.") from None
        return {}
    if strict and data is not None and not isinstance(data, dict):
        raise ValueError("Topic memory front matter must be a mapping.")
    return data if isinstance(data, dict) else {}


_CODE_ROOTS_HINT_LINES = [
    "  # Repository paths for code context; relative paths use Squid's working directory.",
    "  # Keep repositories on a local SSD for faster turn startup.",
    "  # code_roots:",
    "  #   - ~/Work/my-repo",
]

_SQUID_HINTS = {
    "tag_color": (
        "  # Sky #60a5fa · Mint #34d399 · Lavender #c4a7ff · Rose #fda4af · Peach #f5a060 · Gold #f5d078\n"
        '  # tag_color: "#60a5fa"'
    ),
    "tag_colors": '  # tag_colors: {"project.docs": "#34d399"}',
    "allow_providers": "  # allow_providers: [anthropic_pers, openai_pers]",
    "deny_providers": "  # deny_providers: [anthropic, openai]",
}

_PLACEHOLDER_MEMORY = (
    "---\n"
    "squid:\n"
    + "\n".join(_CODE_ROOTS_HINT_LINES)
    + "\n"
    "  # code_roots_skipped: true  # set if this topic has no local codebase\n"
    + "\n".join(_SQUID_HINTS.values())
    + "\n---\n"
)


def _dump_memory(frontmatter: dict, body: str) -> str:
    yaml_text = yaml.safe_dump(frontmatter, sort_keys=False, default_flow_style=False).strip()
    squid = frontmatter.get("squid")
    if isinstance(squid, dict):
        hints = [] if squid.get("code_roots") else list(_CODE_ROOTS_HINT_LINES)
        hints.extend(hint for field, hint in _SQUID_HINTS.items() if field not in squid)
        yaml_text = "\n".join(
            "\n".join([line, *hints]) if line == "squid:" else line
            for line in yaml_text.splitlines()
        )
    if body:
        return f"---\n{yaml_text}\n---\n{body}"
    return f"---\n{yaml_text}\n---\n"


def _normalize_code_roots(value) -> list[str]:
    if isinstance(value, str):
        raw = [value]
    elif isinstance(value, list):
        raw = value
    else:
        raw = []
    roots: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        text = item.strip()
        if text:
            roots.append(text)
    return roots


def _display_path(path: Path) -> str:
    try:
        return "~/.squid/" + str(path.relative_to(_SQUID_HOME))
    except ValueError:
        return str(path)


def topic_memory_path(topic: str) -> Path:
    slug = memory_root_slug(topic)
    return TOPICS_CONTEXT_DIR / slug / "memory.md"


def read_topic_memory(topic: str) -> dict:
    slug = memory_root_slug(topic)
    path = topic_memory_path(slug)
    if not path.exists():
        return {
            "topic": slug,
            "exists": False,
            "content": "",
            "revision": _content_revision(""),
            "path": _display_path(path),
            "squid": topic_memory_squid_config_from_content(""),
        }
    content = path.read_text(encoding="utf-8")
    return {
        "topic": slug,
        "exists": True,
        "content": content,
        "revision": _content_revision(content),
        "path": _display_path(path),
        "squid": topic_memory_squid_config_from_content(content),
    }


def ensure_topic_memory_placeholder(topic: str) -> dict:
    slug = memory_root_slug(topic)
    path = topic_memory_path(slug)
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("x", encoding="utf-8") as stream:
                stream.write(_PLACEHOLDER_MEMORY)
        except FileExistsError:
            pass
    return read_topic_memory(slug)


def _write_memory(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(content)
            stream.close()
            if path.exists():
                temporary.chmod(path.stat().st_mode & 0o777)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def write_topic_memory(topic: str, content: str) -> dict:
    slug = memory_root_slug(topic)
    path = topic_memory_path(slug)
    _write_memory(path, content)
    return read_topic_memory(slug)


def write_topic_memory_squid_code_roots(
    topic: str,
    *,
    code_roots: Optional[list[str]] = None,
    code_roots_skipped: bool = False,
) -> dict:
    slug = memory_root_slug(topic)
    path = topic_memory_path(slug)
    content = path.read_text(encoding="utf-8") if path.exists() else ""
    yaml_text, body = _split_frontmatter(content)
    frontmatter = _load_frontmatter(content, strict=True)
    squid = frontmatter.get("squid")
    if not isinstance(squid, dict):
        squid = {}
    roots = _normalize_code_roots(code_roots or [])
    if roots:
        squid["code_roots"] = roots
        squid.pop("code_roots_skipped", None)
    elif code_roots_skipped:
        squid.pop("code_roots", None)
        squid["code_roots_skipped"] = True
    else:
        squid.pop("code_roots", None)
        squid.pop("code_roots_skipped", None)
    if squid:
        frontmatter["squid"] = squid
    else:
        frontmatter.pop("squid", None)
    _write_memory(path, _dump_memory(frontmatter, body if yaml_text is not None else content))
    return read_topic_memory(slug)


def topic_memory_prompt_block(topic: str) -> Optional[str]:
    data = read_topic_memory(topic)
    content = data["content"].strip()
    if not content:
        return None
    slug = data["topic"]
    return "\n".join([
        "Persistent user-editable topic memory:",
        f'<topic_memory topic="{slug}">',
        content,
        "</topic_memory>",
    ])


def oneshot_protocol_prompt_block() -> str:
    from .context import assemble_runtime
    return next(block.content for block in assemble_runtime(protocol="oneshot-cli")
                if block.id == "runtime.oneshot")


def topic_memory_squid_config_from_content(content: str) -> dict:
    frontmatter = _load_frontmatter(content)
    squid = frontmatter.get("squid")
    if not isinstance(squid, dict):
        squid = {}
    code_roots = _normalize_code_roots(squid.get("code_roots"))
    skipped = bool(squid.get("code_roots_skipped"))
    colors = {}
    hex_color = re.compile(r"#[0-9a-fA-F]{6}")
    color = squid.get("tag_color")
    if isinstance(color, str) and hex_color.fullmatch(color):
        colors["tag_color"] = color
    overrides = squid.get("tag_colors")
    if isinstance(overrides, dict):
        valid = {
            name.lower(): value for name, value in overrides.items()
            if isinstance(name, str) and isinstance(value, str) and hex_color.fullmatch(value)
        }
        if valid:
            colors["tag_colors"] = valid
    # YAML can produce dates, mappings and recursive aliases. Keep invalid
    # overrides JSON-safe while still blocking execution under the default.
    account = squid.get("gh_account")
    return {
        **colors,
        **({"gh_account": account if isinstance(account, str) else ""} if account is not None else {}),
        "code_roots": code_roots,
        "code_roots_skipped": skipped and not code_roots,
        "code_roots_missing": not code_roots and not skipped,
    }


def topic_memory_squid_config(topic: str) -> dict:
    return topic_memory_squid_config_from_content(read_topic_memory(topic)["content"])


def code_roots_prompt_block(
    code_roots: list[str],
    isolated: bool = False,
    topic: Optional[str] = None,
    backing_roots: Optional[list[str]] = None,
) -> Optional[str]:
    from .context import assemble_runtime
    blocks = assemble_runtime(
        code_roots=_normalize_code_roots(code_roots),
        worktree_isolated=isolated,
        backing_roots=_normalize_code_roots(backing_roots or []),
    )
    return "\n".join(block.content for block in blocks) or None
