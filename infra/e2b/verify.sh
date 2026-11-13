#!/usr/bin/env bash
set -euo pipefail

check_version() {
  local command_name="$1"
  local expected="$2"
  local actual

  actual="$("$command_name" --version)"
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected %s %s, got %s\n' "$command_name" "$expected" "$actual" >&2
    exit 1
  fi
  printf '%s %s\n' "$command_name" "$actual"
}

for command_name in node npm bun pnpm git curl wget; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf 'Required executable is unavailable: %s\n' "$command_name" >&2
    exit 1
  fi
done

check_version node "v24.22.2"
check_version npm "11.19.1"
check_version bun "1.4.4"
check_version pnpm "12.18.0"

git --version
curl --version | sed -n '1p'
wget --version | sed -n '1p'

for command_name in bash ps ss lsof tar unzip zip; do
  command -v "$command_name" >/dev/null
done

# The npm tarball cache is warmed at build time so a starter install skips most
# registry downloads. It is a cache only: no project source or node_modules.
if [[ ! -d /home/user/.npm/_cacache ]]; then
  printf 'The warmed npm cache is missing at /home/user/.npm/_cacache\n' >&2
  exit 1
fi
if [[ -z "$(ls -A /home/user/.npm/_cacache 2>/dev/null)" ]]; then
  printf 'The warmed npm cache is empty\n' >&2
  exit 1
fi
if [[ -d /tmp/mavly-warm ]]; then
  printf 'The cache-warm working directory was not removed\n' >&2
  exit 1
fi

printf 'Mavly E2B runtime tools are available.\n'
