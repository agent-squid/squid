from concurrent.futures import ThreadPoolExecutor
import os
import subprocess

import pytest

from agent import auth_sessions, github_auth as gh, memory


@pytest.fixture
def cli(tmp_path, monkeypatch):
    monkeypatch.setattr(memory, "TOPICS_CONTEXT_DIR", tmp_path / "topics")
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("GH_TOKEN", "inherited")
    monkeypatch.setenv("GITHUB_TOKEN", "ambient")
    path = tmp_path / "gh"
    path.write_text("""#!/bin/sh
case "$1 $2" in
"auth token")
  [ "$3" = --help ] && { echo --user; exit; }
  [ -z "$GH_TOKEN$GITHUB_TOKEN" ] || exit 2
  case "$6" in alice|bob) echo "test-$6";; *) exit 1;; esac;;
"auth status")
  echo 'Logged in to github.com account alice (keyring)
  - Active account: true
  - Token: masked
Logged in to github.com account bob (keyring)
  - Active account: false' >&2;;
api*) echo "${GH_TOKEN#test-}";;
esac
""")
    path.chmod(0o755)
    return path


def repository(cli, name):
    repo = cli.parent / name
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    memory.write_topic_memory_squid_code_roots(repo.name, code_roots=[str(repo)])
    return repo


def invoke(env, cwd, *args):
    return subprocess.run(["gh", "api", "user", *args], env=env, cwd=cwd,
                          text=True, capture_output=True)


def test_concurrent_topics(cli):
    def identity(name):
        repo = repository(cli, name)
        gh.save(repo, name, topic=name)
        env = os.environ.copy()
        gh.configure(env, name + ".sub")
        assert "GH_TOKEN" not in env and "GITHUB_TOKEN" not in env
        return invoke(env, repo).stdout.strip()

    with ThreadPoolExecutor(2) as pool:
        assert list(pool.map(identity, ["alice", "bob"])) == ["alice", "bob"]


def test_routing(cli, monkeypatch):
    from agent import worktree
    monkeypatch.setattr(worktree, "_WORKTREES_HOME", cli.parent / "isolated")
    first = repository(cli, "first")
    second = repository(cli, "first/second")
    memory.write_topic_memory_squid_code_roots("both", code_roots=[str(first), str(second)])
    env = dict(os.environ, HOME=str(cli.parent / "provider"))
    gh.configure(env, "both")
    gh.save(first, "alice", topic="both")
    gh.save(second, "bob", topic="both")
    nested = worktree.worktree_bucket(second) / "sqd-turn" / "src"
    nested.mkdir(parents=True)
    for cwd in [second, nested]:
        assert invoke(env, cwd, "-R", "owner/other").stdout.strip() == "bob"
    assert invoke(env, first, "--repo=owner/other").stdout.strip() == "alice"
    assert invoke(env, cli.parent).stdout == "\n"
    gh.local_config(first, "--replace-all", "github.account", "revoked")
    result = invoke(env, first)
    assert result.returncode and not result.stdout and "unavailable" in result.stderr
    gh.save(first, None, topic="both")
    assert invoke(env, first).stdout == "\n"


def test_discovery_and_selection(cli):
    assert gh.accounts() == [{"login": "alice", "active": True}, {"login": "bob", "active": False}]
    gh.verify("alice")
    for invalid in ("revoked", "--help"):
        with pytest.raises(ValueError):
            gh.verify(invalid)


def test_login(cli):
    assert auth_sessions._login_argv("gh") == [str(cli), "auth", "login", "--hostname", "github.com", "--web"]
    env = auth_sessions._login_env("gh")
    assert env["GH_PROMPT_DISABLED"] == "1"
    assert "GH_TOKEN" not in env and "GITHUB_TOKEN" not in env
    cli.write_text("#!/bin/sh\nexit 1\n")
    with pytest.raises(ValueError, match="Upgrade"):
        gh.check_cli()
    cli.unlink()
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("PATH", str(cli.parent))
        with pytest.raises(ValueError, match="Install"):
            gh.check_cli()


def test_github_route(cli, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from agent.server import topic_github
    app = FastAPI()
    app.add_api_route("/topics/{topic}/github", topic_github, methods=["GET", "PUT"])
    with TestClient(app) as client:
        url = "/topics/example/github"
        assert client.get(url).json()["repositories"] == []
        repo = repository(cli, "example")
        (repo / "subdir").mkdir()
        memory.write_topic_memory_squid_code_roots("example", code_roots=[str(repo), str(repo / "subdir")])
        payload = {"repo": str(repo), "account": "bob"}
        assert client.put(url, json=dict(payload, repo=str(cli.parent))).status_code == 400
        assert client.put(url, json=payload).json() == payload
        assert client.put(url, json=dict(payload, account="revoked")).status_code == 400
        response = client.get(url)
        assert response.json()["repositories"] == [payload]
        assert "masked" not in response.text
        assert client.put(url, json=dict(payload, account=None)).json()["account"] is None

        def remove_root_during_verify(account):
            memory.write_topic_memory("example", "No repositories")

        monkeypatch.setattr(gh, "verify", remove_root_during_verify)
        assert client.put(url, json=payload).status_code == 400
        assert gh.selection(repo) is None


def test_login_serialized(cli):
    import asyncio
    cli.write_text("""#!/bin/sh
if [ "$2" = token ]; then echo --user; exit; fi
echo 'First copy your one-time code: ABCD-1234'
sleep 30
""")

    async def login():
        session = await auth_sessions.create_session("gh", 80, 24)
        try:
            with pytest.raises(auth_sessions.AuthSessionError, match="already running"):
                await auth_sessions.create_session("gh", 80, 24)
        finally:
            await auth_sessions.cancel_session(session.id)

    asyncio.run(login())


def test_pr_lookup_routes_by_task(cli, monkeypatch):
    from agent.task_publication import GitHub
    repo = repository(cli, "project")
    gh.save(repo, "alice", topic=repo.name)
    cli.write_text(cli.read_text().replace('api*) echo "${GH_TOKEN#test-}";;', 'api*) [ "$GH_TOKEN" = test-alice ] && echo "[]";;'))
    scope = {"repository": str(repo), "push_url": "https://github.com/test/project.git", "base_branch": "main"}
    assert GitHub().find(scope, {"topic": "other", "branch": "feature"}) == []


def test_migration(cli):
    repo = repository(cli, "example")
    original = f"---\nsquid:\n  gh_account: bob\n  code_roots: [{repo}]\n---\nBody"
    memory.write_topic_memory("legacy", original)
    env = os.environ.copy()
    gh.configure(env, "legacy")
    assert "Legacy" in invoke(env, repo).stderr
    gh.save(repo, "alice", topic=repo.name)
    assert invoke(env, repo).stdout.strip() == "alice"
    assert memory.read_topic_memory("legacy")["content"] == original


@pytest.mark.parametrize("key", ["SQUID_GH_ACCOUNT", "SQUID_GH_REAL", "SQUID_GH_CONFIG"])
def test_filtered_environment_cannot_use_default(cli, key):
    env = os.environ.copy()
    gh.route(env, "alice", str(cli))
    env.pop(key)
    result = gh.run(["gh", "api", "user"], env)
    assert result.returncode and not result.stdout
    assert "Incomplete Squid GitHub" in result.stderr


@pytest.mark.parametrize("setting", ["GH_CONFIG_DIR", "XDG_CONFIG_HOME"])
def test_relative_config_follows_host_across_worktrees(cli, monkeypatch, setting):
    monkeypatch.chdir(cli.parent)
    monkeypatch.delenv("GH_CONFIG_DIR", raising=False)
    monkeypatch.setenv(setting, "profiles")
    store = cli.parent / "profiles"
    if setting == "XDG_CONFIG_HOME":
        store /= "gh"
    worktree = cli.parent / "worktree"
    worktree.mkdir()
    cli.write_text("""#!/bin/sh
if [ "$1" = auth ]; then
    [ "$GH_CONFIG_DIR" = "$EXPECTED_STORE" ] || exit 1
    echo test-alice
else
    echo "$GH_CONFIG_DIR"
fi
""")
    env = dict(os.environ, HOME=str(worktree), EXPECTED_STORE=str(store))
    gh.route(env, "alice", str(cli))
    result = subprocess.check_output(["gh", "api", "user"], cwd=worktree, env=env, text=True)
    assert result.strip() == str(store)


def test_missing_cli_defers_failure(cli, monkeypatch):
    repo = repository(cli, "project")
    cli.unlink()
    monkeypatch.setattr(gh.shutil, "which", lambda name: None)
    env = os.environ.copy()
    gh.configure(env, "project")
    result = invoke(env, repo)
    assert result.returncode and "Install GitHub CLI" in result.stderr


@pytest.mark.parametrize("topic", [None, "empty"])
def test_no_repository_does_not_inherit_tokens(cli, topic):
    env = os.environ.copy()
    gh.configure(env, topic)
    assert "GH_TOKEN" not in env and "GITHUB_TOKEN" not in env
    assert env["PATH"] == os.environ["PATH"]
