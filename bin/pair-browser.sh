#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
link=$("$ROOT/.venv/bin/python" -c 'from agent.instance_auth import pair_browser_cli; pair_browser_cli([])')
echo "Browser pairing link (single use, expires in 5 minutes):"
printf '%s\n' "$link"
printf 'Browser pairing key: %s\n' "${link##*#code=}"
