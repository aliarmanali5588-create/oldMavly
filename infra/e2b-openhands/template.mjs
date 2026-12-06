import { fileURLToPath } from "node:url";
import { Template, waitForProcess } from "e2b";

/**
 * ═══ EXPERIMENTAL OPENHANDS BENCHMARK TEMPLATE ═══════════════════════════════
 *
 * This is a SEPARATE template from the production `mavly-base-runtime` one.
 * It exists only for the admin-only OpenHands greenfield benchmark, and it is
 * never configured as MAVLY_RUNTIME_SANDBOX_TEMPLATE.
 *
 * Environment:
 *   - Python 3.12.8 (base image, digest-pinned)
 *   - Node.js 24.22.2 (official tarball, SHA-256 pinned)
 *   - npm (bundled with Node), Bun 1.4.4, pnpm 12.18.0
 *   - Git and the build utilities Vite/native modules expect
 *
 * The template contains no application source, no credentials, no project
 * dependencies and no customer data. It opens no port; the benchmark only runs
 * `npm install` and `npm run build`, then captures files.
 */

export const TEMPLATE_ALIAS = "mavly-openhands-bench";

const PYTHON_IMAGE =
  "python:3.12.8-slim-bookworm@sha256:2199a62885a12290dc9c5be3ca0681d367576ab7bf037da120e564723292a2f0";
const NODE_VERSION = "24.22.2";
const NODE_TARBALL = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
const NODE_SHA256 =
  "48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75";

const FILE_CONTEXT_PATH = fileURLToPath(new URL(".", import.meta.url));

export const template = Template({ fileContextPath: FILE_CONTEXT_PATH })
  .fromImage(PYTHON_IMAGE)
  .aptInstall(
    [
      "bash",
      "build-essential",
      "ca-certificates",
      "coreutils",
      "curl",
      "file",
      "findutils",
      "gawk",
      "git",
      "grep",
      "iproute2",
      "less",
      "lsof",
      "net-tools",
      "passwd",
      "pkg-config",
      "procps",
      "sed",
      "unzip",
      "util-linux",
      "wget",
      "xz-utils",
      "zip",
    ],
    { noInstallRecommends: true },
  )
  // ⚠️ The Node install is ONE atomic step, deliberately. Two reasons:
  //
  //  1. E2B commits build instructions as separate layers and reuses a layer by
  //     instruction hash. A file written to /tmp by one step is NOT a reliable
  //     input for a later step: the extraction step could not see the archive
  //     even though the preceding checksum step had just passed, i.e. the file
  //     written by the earlier download step did not survive into the later
  //     step (cached layers do not re-run the download). That produced:
  //       tar: /tmp/node-v24.22.2-linux-x64.tar.xz: Cannot open:
  //       No such file or directory
  //     Keeping download / checksum / extract in separate steps lets a cache
  //     hit on any of them leave a later step with no archive to read.
  //  2. /usr/local is a root-owned system prefix, so the install half must run
  //     as root (E2B runs build commands as the unprivileged `user` unless
  //     `{ user: "root" }` is passed).
  //
  // So download, integrity check, staging extraction and install happen in the
  // same command. The SDK joins the array with `&&`, so any failure stops the
  // step; the explicit size check turns a silent/empty download into a clear
  // build error. The archive is still SHA-256 verified before extraction, and
  // only the paths this step created are removed. The system prefix is never
  // chmod-ed.
  .runCmd(
    [
      `archive=/tmp/${NODE_TARBALL}`,
      `staging=/tmp/node-extract`,
      `url=https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}`,
      `rm -rf "$staging"`,
      `rm -f "$archive"`,
      `curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 300 -o "$archive" "$url"`,
      `if [ ! -s "$archive" ]; then echo "openhands-bench template: Node archive download failed or is empty: $url" >&2; exit 1; fi`,
      `printf '%s  %s\\n' '${NODE_SHA256}' "$archive" | sha256sum -c -`,
      `mkdir -p "$staging"`,
      `tar -xJf "$archive" -C "$staging" --strip-components=1`,
      `test -x "$staging/bin/node" && test -f "$staging/lib/node_modules/npm/bin/npm-cli.js"`,
      `cp -a --no-preserve=ownership "$staging/." /usr/local/`,
      `rm -rf "$staging"`,
      `rm -f "$archive"`,
    ],
    { user: "root" },
  )
  .npmInstall("bun@1.4.4", { g: true })
  .npmInstall("pnpm@12.18.0", { g: true })
  // The intended runtime user is the E2B default command user: `user`, uid
  // 1000. It exists in the base image, but create it defensively. The generator
  // writes only under /home/user/project, and npm/bun need a writable HOME, so
  // those two paths must belong to that exact user. This runs as root on
  // purpose: an unprivileged process cannot chown. The change is deliberately
  // NOT recursive — only /home/user and /home/user/project are touched, and the
  // directory keeps a normal 0755 mode (never 0777).
  .runCmd(
    [
      "id -u user >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/bash user",
      "install -d -m 0755 /home/user/project",
      "chown user:user /home/user /home/user/project",
    ],
    { user: "root" },
  )
  .copy("verify.sh", "/tmp/mavly-openhands-verify.sh", { mode: 0o755 })
  // Run the verification as the intended runtime user itself, so the
  // writability check is a real test of that user rather than a privilege
  // switch (there is no `runuser`/`su` dependency).
  .runCmd("bash /tmp/mavly-openhands-verify.sh", { user: "user" })
  .runCmd("rm -f /tmp/mavly-openhands-verify.sh", { user: "root" })
  .setStartCmd("sleep infinity", waitForProcess("sleep"));

export const buildConfig = {
  alias: TEMPLATE_ALIAS,
  nodeVersion: NODE_VERSION,
  pythonVersion: "3.12",
  bunVersion: "1.4.4",
  pnpmVersion: "12.18.0",
};
