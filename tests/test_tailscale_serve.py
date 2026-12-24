import subprocess
from unittest.mock import patch

import pytest

from agent import tailscale_serve as ts


@pytest.mark.parametrize("allow", [True, False])
def test_retry_only_denied_rules_with_one_decision(allow, capsys):
    commands = []

    def run(cmd, **kwargs):
        commands.append(cmd)
        if cmd[0] == "sudo":
            return subprocess.CompletedProcess(cmd, 0)
        return subprocess.CompletedProcess(cmd, 1, "", "Access denied: serve config denied")

    info = dict(https_ready=False, ip_ready=False, legacy_http=False)
    with patch.object(ts, "_tailscale_serve_status", return_value=info), \
         patch.object(ts, "_confirm_sudo", return_value=allow) as confirm, \
         patch.object(ts.subprocess, "run", side_effect=run):
        ts._configure_tailscale_serve(8000)
    confirm.assert_called_once_with(8000)
    rules = [["tailscale", "serve", "--bg", "127.0.0.1:8000"],
             ["tailscale", "serve", "--bg", "--tcp=8000", "tcp://127.0.0.1:8000"]]
    assert commands == [cmd for rule in rules for cmd in ([rule, ["sudo", *rule]] if allow else [rule])]
    assert "Access denied" in capsys.readouterr().err


def test_other_failure_does_not_elevate_or_replace_working_tcp(capsys):
    info = dict(https_ready=False, ip_ready=True, legacy_http=False)
    result = subprocess.CompletedProcess([], 1, "", "Serve is disabled")
    with patch.object(ts, "_tailscale_serve_status", return_value=info), \
         patch.object(ts, "_confirm_sudo") as confirm, \
         patch.object(ts.subprocess, "run", return_value=result) as run:
        ts._configure_tailscale_serve(8000)
    confirm.assert_not_called()
    assert run.call_count == 1
    assert "Serve is disabled" in capsys.readouterr().err


def test_noninteractive_never_prompts(monkeypatch):
    monkeypatch.setattr(ts.sys.stderr, "isatty", lambda: False)
    with patch("builtins.open") as tty:
        assert not ts._confirm_sudo(8000)
        tty.assert_not_called()
