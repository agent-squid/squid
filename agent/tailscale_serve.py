"""Tailscale Serve setup shared by the source scripts and installed CLI."""
import json
import shutil
import subprocess
import sys
from typing import Optional


def _tailscale_serve_status(port: int, *, report=False) -> Optional[dict]:
    """Read-only snapshot of Tailscale/`tailscale serve` state for `port`.
    Returns None if the `tailscale` binary isn't available or a status call
    fails. Never mutates anything — safe to call just for reporting.
    """
    if not shutil.which("tailscale"):
        return None
    try:
        status_raw = subprocess.run(
            ["tailscale", "status", "--json"], capture_output=True, text=True, timeout=5,
        )
        serve_raw = subprocess.run(
            ["tailscale", "serve", "status", "--json"], capture_output=True, text=True, timeout=5,
        )
        for result in (status_raw, serve_raw):
            if result.returncode:
                if report:
                    print("Tailscale status failed:", result.stderr.strip() or result.stdout.strip(), file=sys.stderr)
                return None
        status = json.loads(status_raw.stdout)
        serve_cfg = json.loads(serve_raw.stdout)
        web = serve_cfg.get("Web", {})
        tcp = serve_cfg.get("TCP", {})
    except Exception as exc:
        if report:
            print(f"Tailscale status failed: {exc}", file=sys.stderr)
        return None

    https_ready = any(
        host_port.endswith(":443")
        and entry.get("Handlers", {}).get("/", {}).get("Proxy") == f"http://127.0.0.1:{port}"
        for host_port, entry in web.items()
    )
    # Deliberately a --tcp forward, not --http: `tailscale serve --http`
    # routes by Host header (like name-based virtual hosting) even for plain
    # HTTP, so a client hitting the raw Tailscale IP sends `Host: <ip>:<port>`,
    # which matches no rule — tailscaled's own mux 404s before squid ever
    # sees the request. `--tcp` is a raw L4 forward with no Host matching, so
    # it works by IP.
    ip_ready = tcp.get(str(port), {}).get("TCPForward") == f"127.0.0.1:{port}"

    return {
        "https_ready": https_ready,
        "ip_ready": ip_ready,
        "legacy_http": any(
            name.endswith(f":{port}") and entry.get("Handlers", {}).get("/", {}).get("Proxy") == f"http://127.0.0.1:{port}"
            for name, entry in web.items()
        ),
        "dns_name": status.get("Self", {}).get("DNSName", "").rstrip("."),
        "magic_dns": bool(status.get("CurrentTailnet", {}).get("MagicDNSEnabled")),
        "tailscale_ip": next(iter(status.get("TailscaleIPs", [])), ""),
    }


def _confirm_sudo(port):
    # curl | bash installs redirect stdin, but still have a controlling terminal.
    if not sys.stderr.isatty() or not shutil.which("sudo"):
        return False
    try:
        with open("/dev/tty", "r") as tty:
            print(f"Retry denied Tailscale Serve changes for HTTPS and TCP port {port} "
                  "with sudo? [y/N] ", end="", flush=True, file=sys.stderr)
            return tty.readline().strip().lower() in {"y", "yes"}
    except OSError:
        return False


def _configure_tailscale_serve(port: int) -> None:
    info = _tailscale_serve_status(port, report=True)
    if not info:
        return
    consent = None

    def serve(*args):
        nonlocal consent
        cmd = ["tailscale", "serve", *args]
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
            if not result.returncode:
                return
            error = result.stderr.strip() or result.stdout.strip()
            denied = any(msg in error.lower() for msg in
                         ("access denied", "permission denied", "serve config denied"))
            print(f"{' '.join(cmd)} failed: {error or result.returncode}", file=sys.stderr)
            if denied:
                if consent is None:
                    consent = _confirm_sudo(port)
                if consent:
                    # Let sudo use the terminal for authentication and diagnostics.
                    if subprocess.run(["sudo", *cmd], timeout=90).returncode == 0:
                        return
                print("To retry manually: sudo", *cmd, file=sys.stderr)
        except (OSError, subprocess.TimeoutExpired) as exc:
            print(f"Tailscale Serve failed: {exc}", file=sys.stderr)

    if not info["https_ready"]:
        serve("--bg", f"127.0.0.1:{port}")
    if not info["ip_ready"]:
        if info["legacy_http"]:
            serve(f"--http={port}", "off")
        serve("--bg", f"--tcp={port}", f"tcp://127.0.0.1:{port}")


def _print_tailscale_access(port: int) -> None:
    """Print whatever tailnet URLs are currently configured for `port`, if
    any. Read-only — reports what _configure_tailscale_serve already set up
    during startup; does not itself change any config.
    """
    info = _tailscale_serve_status(port)
    if not info:
        return
    if info["https_ready"]:
        dns = info["dns_name"] or "<machine-name>"
        suffix = "" if info["magic_dns"] else "  (MagicDNS is off — may not resolve)"
        print(f"  https://{dns}/{suffix}", flush=True)
    if info["ip_ready"] and info["tailscale_ip"]:
        print(f"  http://{info['tailscale_ip']}:{port}/", flush=True)


if __name__ == "__main__":
    port = int(sys.argv[1])
    _configure_tailscale_serve(port)
    _print_tailscale_access(port)
