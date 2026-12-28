"""Local github.com account routing. The agent environment carries only identifiers."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

BIN = Path(__file__).with_name("gh_bin")
LOGIN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}")


def executable():
    path = shutil.which("gh")
    if not path:
        raise ValueError("Install GitHub CLI 2.40 or newer.")
    return os.path.abspath(path)


def clean_env():
    env = os.environ.copy()
    for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_DEBUG", "GH_FORCE_TTY"):
        env.pop(key, None)
    env.update(GH_PROMPT_DISABLED="1", NO_COLOR="1", GH_NO_UPDATE_NOTIFIER="1")
    return env


def run(args, env):
    try:
        return subprocess.run(args, env=env, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL, timeout=15)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError("GitHub CLI unavailable or timed out.") from exc


def check_cli():
    gh = executable()
    if "--user" not in run([gh, "auth", "token", "--help"], clean_env()).stdout:
        raise ValueError("GitHub CLI needs auth token --user support. Upgrade gh.")
    return gh


def accounts():
    gh = check_cli()
    result = run([gh, "auth", "status", "--hostname", "github.com"], clean_env())
    # Older gh emits human-readable status on stderr, including masked tokens.
    rows = []
    current = None
    for line in (result.stdout + "\n" + result.stderr).splitlines():
        match = re.search(r"Logged in to github\.com account (\S+)", line)
        if match and LOGIN.fullmatch(match[1]):
            current = {"login": match[1], "active": False}
            rows.append(current)
        elif current and "Active account:" in line:
            current["active"] = "Active account: true" in line
            current = None
    if not rows and "not logged" not in (result.stdout + result.stderr).lower():
        raise ValueError("Cannot verify GitHub accounts. Check gh auth status.")
    return rows


def route(env, account, gh):
    if not os.access(BIN / "gh", os.X_OK):
        raise ValueError("Squid GitHub wrapper missing or not executable.")
    for key in ("GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(key, None)
    # gh resolves relative config paths against cwd. Keep the same store
    # when a runner changes to a worktree or overrides HOME.
    default = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "gh"
    config = os.path.abspath(os.getenv("GH_CONFIG_DIR") or default)
    env.update(SQUID_GH_PYTHON=sys.executable, SQUID_GH_REAL=gh, SQUID_GH_ACCOUNT=account,
               SQUID_GH_CONFIG=config,
               PATH=str(BIN) + os.pathsep + env.get("PATH", os.defpath))


def configure(env, topic, *, repository=None):
    from . import memory, worktree

    # Even topics without a repository launch an agent under the host user.
    for key in ("GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(key, None)
    if not topic and not repository:
        return
    config = memory.topic_memory_squid_config(topic) if topic else {}
    legacy = "gh_account" in config
    paths = {}
    if repository:
        target = str(Path(repository).resolve())
    else:
        target = None
        for root in config.get("code_roots") or []:
            repo = worktree.repo_root_for(root)
            if repo:
                paths[str(repo)] = str(repo)
                # Persistent runners serve successive turns under the same bucket.
                bucket = worktree.worktree_bucket(repo)
                paths[str(bucket.resolve())] = str(repo)
    if not paths and not target and not legacy:
        return
    gh = shutil.which("gh")
    route(env, "@repository", os.path.abspath(gh) if gh else "@missing")
    env["SQUID_GH_ROUTES"] = json.dumps([paths, target, legacy])


def local_config(repo, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    if not (Path(repo) / ".git").exists():
        raise ValueError("Backing repository unavailable.")
    result = run(["git", "-C", str(repo), "config", "--local", *args], env)
    if result.returncode and not (args[0] == "--get" and result.returncode == 1):
        raise ValueError("Cannot access repository GitHub account configuration.")
    return result.stdout.removesuffix("\n") if not result.returncode else None


def selection(repo):
    value = local_config(repo, "--get", "github.account")
    if value is not None and not LOGIN.fullmatch(value):
        return ""
    return value


def save(repo, account, *, topic):
    from . import memory, worktree

    if account is not None:
        verify(account)
    # Online verification can take seconds. Resolve the current roots again
    # before writing, including when a configured symlink has changed.
    roots = memory.topic_memory_squid_config(topic).get("code_roots") or []
    if not any(worktree.repo_root_for(root) == repo for root in roots):
        raise ValueError("Repository is no longer a topic code root.")
    if account is None:
        if selection(repo) is not None:
            local_config(repo, "--unset-all", "github.account")
    else:
        local_config(repo, "--replace-all", "github.account", account)


def verify(account):
    if not isinstance(account, str) or not LOGIN.fullmatch(account):
        raise ValueError("Invalid GitHub login.")
    env = clean_env()
    route(env, account, check_cli())
    result = run([str(BIN / "gh"), "api", "--hostname", "github.com", "user", "--jq", ".login"], env)
    if result.returncode or result.stdout.strip().lower() != account.lower():
        raise ValueError("Cannot verify that account. Check connectivity or use /gh login.")


def dispatch():
    env = os.environ.copy()
    for key in ("GH_DEBUG", "GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(key, None)
    account = env.get("SQUID_GH_ACCOUNT")
    gh = env.get("SQUID_GH_REAL")
    if not account or not gh or not env.get("SQUID_GH_CONFIG"):
        raise ValueError("Incomplete Squid GitHub account configuration.")
    if gh == "@missing":
        raise ValueError("Install GitHub CLI 2.40 or newer.")
    env["GH_CONFIG_DIR"] = env["SQUID_GH_CONFIG"]
    if account == "@repository":
        paths, target, legacy = json.loads(env["SQUID_GH_ROUTES"])
        cwd = Path.cwd()
        repo = target or next((paths[str(p)] for p in (cwd, *cwd.parents) if str(p) in paths), None)
        account = selection(repo) if repo else None
        if legacy and account is None:
            raise ValueError("Legacy gh_account detected. Select a repository with /gh or remove gh_account from topic memory.")
    if account is not None:
        if not LOGIN.fullmatch(account):
            raise ValueError("Invalid repository GitHub account. Use /gh.")
        result = run([gh, "auth", "token", "--hostname", "github.com", "--user", account], env)
        if result.returncode or not result.stdout.strip():
            raise ValueError(f"GitHub account {account} unavailable. Use /gh login or /gh default.")
        env["GH_TOKEN"] = result.stdout.strip()
    os.execve(gh, [gh, *sys.argv[1:]], env)


if __name__ == "__main__":
    try:
        dispatch()
    except (ValueError, OSError, KeyError) as exc:
        sys.exit(str(exc) if type(exc) is ValueError else "Incomplete Squid GitHub configuration.")
