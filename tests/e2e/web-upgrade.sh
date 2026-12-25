#!/usr/bin/env bash
# Run against disposable packages built from this checkout, never the host server.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
uv build --sdist --out-dir "$tmp"
python3 scripts/check_release_files.py "$tmp"/*.tar.gz
container=$(docker run -d --init -p 127.0.0.1::8080 debian:bookworm-slim sleep 900)
docker cp "$tmp"/*.tar.gz "$container:/tmp/source.tar.gz"
docker exec -i "$container" bash -e <<'SETUP'
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -yqq --no-install-recommends curl ca-certificates procps rsync socat >/dev/null
useradd -m tester
cd /home/tester
mkdir source
tar xzf /tmp/source.tar.gz --strip-components=1 -C source
chown -R tester source
runuser -u tester -- bash -e <<'USER'
export PATH="$HOME/.local/bin:$PATH"
curl -fsSL https://astral.sh/uv/install.sh -o /tmp/uv-install.sh
sh /tmp/uv-install.sh
uv python install 3.13
cd source
# Both versions are private fixtures. Only the package version changes.
for version in 9999.0.0rc1 9999.0.0; do
  sed -i "s/^version = .*/version = \"$version\"/" pyproject.toml
  uv build --wheel --out-dir "$HOME/wheels"
done
cd "$HOME"
export UV_FIND_LINKS="$HOME/wheels"
uv tool install --python 3.13 agentsquid==9999.0.0rc1
agentsquid start >/dev/null
USER
SETUP
docker exec -d "$container" socat TCP-LISTEN:8080,reuseaddr,fork TCP:127.0.0.1:8000
origin="http://$(docker port "$container" 8080/tcp)"
node tests/e2e/web-upgrade.cjs "$container" "$origin"
