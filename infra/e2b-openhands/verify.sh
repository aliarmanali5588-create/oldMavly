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

# ── Runtime user and the single writable directory ───────────────────────────
# The intended runtime user is `user`, uid 1000: the E2B default command user
# and the uid the benchmark's generator runs as. This script is executed AS that
# user (see template.mjs), so the checks below test that identity directly.
# There is no `runuser`/`su` dependency: those need root or a privileged PATH
# (/usr/sbin), which an unprivileged build step does not have.
runtime_user="user"
runtime_uid="1000"
project_dir="/home/user/project"

[ "$(id -un)" = "$runtime_user" ] || fail "must run as $runtime_user, running as $(id -un)"
[ "$(id -u)" = "$runtime_uid" ] || fail "$runtime_user is uid $(id -u), expected $runtime_uid"

[ -d "$project_dir" ] || fail "$project_dir is missing"
[ -w "$project_dir" ] || fail "$project_dir is not writable by $(id -un)"

# Prove the runtime user can create, read and delete inside the directory.
probe="$(mktemp -p "$project_dir" .verify-XXXXXX)" || fail "cannot create a file in $project_dir"
printf 'verify-ok' > "$probe" || fail "cannot write $probe"
[ "$(cat "$probe")" = "verify-ok" ] || fail "cannot read back $probe"
rm -f "$probe" || fail "cannot delete $probe"
[ ! -e "$probe" ] || fail "$probe still exists after delete"

test ! -e /home/user/.npmrc || fail "an npmrc was unexpectedly present"

echo "openhands-bench template OK: node=$node_version npm=$npm_version bun=$bun_version pnpm=$pnpm_version python=3.12"
