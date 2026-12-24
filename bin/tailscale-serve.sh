# Shared by start.sh and standalone install.sh. Never elevate Squid itself.
if command -v tailscale &>/dev/null; then
  python3 "$(dirname "${BASH_SOURCE[0]}")/../agent/tailscale_serve.py" "$PORT" ||
    echo "warning: Tailscale setup failed. Check tailscale serve status." >&2
fi
