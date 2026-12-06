#!/usr/bin/env bash
# Build-time verification for the experimental OpenHands benchmark template.
# It checks the pinned toolchain only. It does not generate or build a website.
set -euo pipefail

expected_node="v24.22.2"
expected_bun="1.4.4"
expected_pnpm="12.18.0"

fail() {
  echo "openhands-bench template verification failed: $*" >&2
  exit 1
}

node_version="$(node --version)"
[ "$node_version" = "$expected_node" ] || fail "node is $node_version, expected $expected_node"

npm_version="$(npm --version)"
[ -n "$npm_version" ] || fail "npm is not on PATH"

bun_version="$(bun --version)"
[ "$bun_version" = "$expected_bun" ] || fail "bun is $bun_version, expected $expected_bun"

pnpm_version="$(pnpm --version)"
[ "$pnpm_version" = "$expected_pnpm" ] || fail "pnpm is $pnpm_version, expected $expected_pnpm"

python3 - <<'PY'
import sys
if sys.version_info[:2] != (3, 12):
    raise SystemExit(f"python is {sys.version.split()[0]}, expected 3.12.x")
PY

for tool in git curl wget make g++ unzip zip lsof ps ss; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not on PATH"
done

# The generator writes only under /home/user/project, as uid 1000.
mkdir -p /home/user/project
runuser -u user -- test -w /home/user/project || fail "/home/user/project is not writable by user"

test ! -e /home/user/.npmrc || fail "an npmrc was unexpectedly present"

echo "openhands-bench template OK: node=$node_version npm=$npm_version bun=$bun_version pnpm=$pnpm_version python=3.12"
