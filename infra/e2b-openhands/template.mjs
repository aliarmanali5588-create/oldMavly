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
  // ⚠️ The checksum line is verified BEFORE extraction and the archive is
  // removed. Do not replace this with `curl | tar` or a floating version.
  .runCmd(
    `curl -fsSLo /tmp/${NODE_TARBALL} https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}`,
  )
  .runCmd(
    `printf '%s  %s\\n' '${NODE_SHA256}' '/tmp/${NODE_TARBALL}' | sha256sum -c -`,
  )
  // ⚠️ Do NOT extract into /usr/local as the build user. E2B runs template
  // build commands as the unprivileged `user` (uid 1000) unless a command
  // explicitly passes `{ user: "root" }` (which is why the SDK's own
  // `aptInstall` / global `npmInstall` helpers do exactly that). `/usr/local`
  // is a root-owned system prefix, and the archive's first entries are the
  // top-level files, which is why the previous build failed with:
  //   tar: LICENSE: Cannot open: Permission denied
  //   tar: CHANGELOG.md: Cannot open: Permission denied
  //   tar: Exiting with failure status
  // Extract into a dedicated, writable staging directory as the build user,
  // sanity-check the result, then install over the prefix as root. The system
  // prefix is never chmod-ed.
  .runCmd(`rm -rf /tmp/node-extract && mkdir -p /tmp/node-extract`)
  .runCmd(
    `tar -xJf /tmp/${NODE_TARBALL} -C /tmp/node-extract --strip-components=1`,
  )
  .runCmd(
    `test -x /tmp/node-extract/bin/node && test -f /tmp/node-extract/lib/node_modules/npm/bin/npm-cli.js`,
  )
  .runCmd(
    `cp -a --no-preserve=ownership /tmp/node-extract/. /usr/local/`,
    { user: "root" },
  )
  .runCmd(`rm -rf /tmp/node-extract && rm -f /tmp/${NODE_TARBALL}`)
  .npmInstall("bun@1.4.4", { g: true })
  .npmInstall("pnpm@12.18.0", { g: true })
  // The E2B default command user is uid 1000. The generator writes only under
  // /home/user/project, so that directory must belong to the same user.
  .runCmd("id -u user >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/bash user")
  .runCmd("mkdir -p /home/user/project && chown -R 1000:1000 /home/user")
  .copy("verify.sh", "/tmp/mavly-openhands-verify.sh", { mode: 0o755 })
  .runCmd("bash /tmp/mavly-openhands-verify.sh && rm -f /tmp/mavly-openhands-verify.sh")
  .setStartCmd("sleep infinity", waitForProcess("sleep"));

export const buildConfig = {
  alias: TEMPLATE_ALIAS,
  nodeVersion: NODE_VERSION,
  pythonVersion: "3.12",
  bunVersion: "1.4.4",
  pnpmVersion: "12.18.0",
};
