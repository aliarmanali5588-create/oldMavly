# Mavly E2B base runtime template

This directory defines Mavly's lightweight `mavly-base-runtime` E2B template
using E2B Build System 2.0 and the repository's existing `e2b@2.62.0` SDK.
It is a disposable execution environment, not customer hosting. It contains no
application source, no installed project `node_modules`, no credentials and no
customer data.

It does contain a **pre-warmed npm tarball cache** (`/home/user/.npm/_cacache`),
built from `warm-cache/package.json`. Every project start runs
`npm install --ignore-scripts` inside the sandbox; the warmed cache removes most
of the registry download from that step. The warm install happens in `/tmp` at
image build time, its `node_modules` and lockfile are deleted, and only the
content-addressed cache is kept. The cache is keyed by package version, so a
project that resolves a version the template did not warm still works — it just
downloads that package normally.

## Pinned runtime

| Component | Version |
|---|---|
| Base image | `node:24.22.2-bookworm-slim`, pinned to OCI digest `sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9` |
| Node.js | 24.22.2 (LTS) |
| npm | 11.19.1 (bundled with the base image) |
| Bun | 1.4.4 |
| pnpm | 12.18.0 |
| Git, curl, wget, Bash, process/port tools | Debian Bookworm packages from the base image's configured repositories |

Build System 2.0 installs the listed system utilities, the pinned package-manager
binaries, and the warm-cache dependency set. It never installs a customer
project and never executes generated package scripts (`--ignore-scripts`).
`verify.sh` checks the pinned Node/npm/Bun/pnpm versions, the availability of
Git, curl, wget, Bash, `ps`, `ss`, `lsof` and archive utilities, and that the
warmed npm cache exists and the warm working directory is gone.

The Node.js 24.22.2 release metadata lists npm 11.19.1, which is bundled in
the official Node image. The official `bun@1.4.4` npm package runs its
postinstall and declares the matching Linux x64/arm64 `@oven/bun-*` optional
binary packages. The `pnpm@12.18.0` npm package declares matching Linux
`@pnpm/exe-*` optional packages and an install script that links the platform
binary. E2B SDK 2.62.0's `npmInstall(packages, { g: true })` emits
`npm install -g <packages>` and runs it as root. The template uses separate
exact specs:

```text
npm install -g bun@1.4.4
npm install -g pnpm@12.18.0
```

The build fails unless `bun --version` and `pnpm --version` report the pinned
values. These checks are build-stage safeguards, not evidence that a remote
build has already succeeded.

Version sources: [Node.js release index](https://nodejs.org/dist/index.json),
[Bun 1.4.4 package](https://registry.npmjs.org/bun/1.4.4), and
[pnpm 12.18.0 package](https://registry.npmjs.org/pnpm/12.18.0).

Having Bun and pnpm installed does not change Mavly's project eligibility:
the current runtime policy still refuses project files with Bun or pnpm
lockfiles and installs supported projects with npm.

The template's startup command is an idle `sleep` process. It opens no port;
the existing runtime adapter starts the project process with its fixed,
validated command and preview controls.

## Warmed npm cache

`warm-cache/package.json` is a throwaway manifest listing the dependencies of both
project starters (Next.js App Router and Expo Router). The template installs it in
`/tmp` with `--ignore-scripts --legacy-peer-deps` and `--cache /home/user/.npm`,
then deletes the install tree and lockfile. Only the content-addressed cache is
left in the image. Rebuild the template whenever a starter dependency range
changes, and expect the image to grow by the size of those tarballs (several
hundred MB). The cache is a download shortcut, not a dependency guarantee: a
project that resolves a different version simply downloads it.

## Build

Use Node.js 22.19.0 or newer (the installed E2B SDK declares `>=22.19.0`).
From the repository root, with the E2B key available only in the operator's
environment or an ignored local env file, run:

```bash
node --env-file-if-exists=.env.local infra/e2b/build.mjs
```

The script refuses to start without `E2B_API_KEY`. It builds the stable alias
`mavly-base-runtime`, prints the actual template ID returned by E2B, and never
changes Mavly deployment configuration. Treat the ID as an operator-owned
configuration value; do not put the API key in a `NEXT_PUBLIC_*` variable, the
template, this repository, or customer runtime settings.

Before using the new template, an operator must create a sandbox from the
returned template ID, confirm the tool versions, run a minimal Node HTTP-server
request inside it, and terminate the sandbox. Configure the ID as
`MAVLY_RUNTIME_SANDBOX_TEMPLATE` on the Mavly server only after that acceptance
check. Until then, leave production unchanged; `base` remains available only
when explicitly selected as a temporary test template.

No E2B build or sandbox smoke test is performed as part of static repository
changes.
