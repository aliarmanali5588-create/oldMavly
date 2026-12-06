# Experimental E2B template for the OpenHands benchmark

This directory defines a **separate** E2B template, `mavly-openhands-bench`,
used only by the admin-only OpenHands sidecar (`openhands-bench/`). It does not
replace, modify or share a template with the production live-preview runtime
(`infra/e2b/` + `MAVLY_RUNTIME_SANDBOX_TEMPLATE`).

## Pinned environment

| Component | Pin |
|---|---|
| Base image | `python:3.12.8-slim-bookworm@sha256:2199a62885a12290dc9c5be3ca0681d367576ab7bf037da120e564723292a2f0` |
| Python | 3.12.8 |
| Node.js | 24.22.2, official `linux-x64` tarball verified against SHA-256 `48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75` |
| npm | bundled with Node 24.22.2 (`11.x`) |
| Bun | 1.4.4 (exact npm package) |
| pnpm | 12.18.0 (exact npm package) |
| Build tools | `build-essential`, `pkg-config`, `git`, `curl`, `wget`, `unzip`, `zip`, `xz-utils`, `lsof`, `ps`, `ss` |

The template contains no application source, no `node_modules`, no credentials,
no customer data and no Mavly code. It starts an idle `sleep` and opens no port.

## Build

Use Node.js 22.19.0 or newer (the E2B SDK's requirement). From the repository
root, with `E2B_API_KEY` available only in the operator environment:

```bash
node --env-file-if-exists=.env.local infra/e2b-openhands/build.mjs
```

The script refuses to start without a key, builds the alias
`mavly-openhands-bench`, prints the returned template ID, and changes no
deployment configuration.

### Build-user constraint (why Node is staged, not extracted in place)

E2B runs template build commands as the unprivileged `user` (uid 1000) unless a
command passes `{ user: "root" }`; the SDK's own `aptInstall` and global
`npmInstall` helpers do exactly that. `/usr/local` is a root-owned system prefix,
so extracting the Node archive straight into it as the build user fails at the
archive's first entries:

```
tar: LICENSE: Cannot open: Permission denied
tar: CHANGELOG.md: Cannot open: Permission denied
tar: Exiting with failure status
```

The template therefore performs the whole Node install in **one** step: it
downloads to `/tmp`, fails with a clear message if the archive is missing or
empty, verifies the SHA-256, extracts into `/tmp/node-extract`, checks that
`bin/node` and the bundled npm are present, copies the staged tree over
`/usr/local` as root, and removes only the staging directory and archive. The
system prefix is never `chmod`-ed.

### One step, not several (why the download is not its own step)

E2B commits build instructions as separate layers and reuses a layer by
instruction hash, so a file written to `/tmp` by one step is not a reliable
input for a later step. Splitting download, checksum and extraction allowed a
cache hit to leave extraction with no archive:

```
tar: /tmp/node-v24.22.2-linux-x64.tar.xz: Cannot open: No such file or directory
```

Keeping download → verify → extract → install in one command also means a
failed or empty download terminates the build with an explicit error instead of
a later, misleading extraction failure.

### Runtime user and permissions

The runtime user is `user`, uid 1000 — the E2B default command user and the uid
the benchmark's generator runs as. The build creates `/home/user/project` and
sets ownership of `/home/user` and that one directory to `user:user` from an
explicit root step (non-recursive, mode `0755`; never `0777`). No recursive
`chown` and no broad `chmod` is used.

`verify.sh` runs **as** that user rather than switching to it, so it proves the
real identity instead of trusting a privilege-drop tool. It does not need
`runuser` (which lives in `/usr/sbin` and requires root, so it cannot work from
an unprivileged build step and is not on the unprivileged `PATH`).

## Accept before use

1. Create a sandbox from the returned template ID.
2. Run `node --version`, `npm --version`, `bun --version`, `pnpm --version`,
   `python3 --version` and `git --version`; confirm the pins above.
3. As uid 1000, create a file under `/home/user/project`.
4. Terminate the sandbox.

Then set the ID as `MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE` on the **Python
sidecar** only. `POST /v1/preflight {"liveSandbox": true}` performs steps 1–4
automatically after deployment.

⚠️ A template build has **not** been run from this repository. The pin values
are verified against their upstream sources, but the remote image build and the
in-sandbox checks remain operator-run tasks.
