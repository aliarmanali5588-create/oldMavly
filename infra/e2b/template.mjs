import { fileURLToPath } from "node:url";
import { Template, waitForProcess } from "e2b";

export const TEMPLATE_ALIAS = "mavly-base-runtime";

const NODE_IMAGE =
  "node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9";
const FILE_CONTEXT_PATH = fileURLToPath(new URL(".", import.meta.url));

export const template = Template({ fileContextPath: FILE_CONTEXT_PATH })
  .fromImage(NODE_IMAGE)
  .aptInstall(
    [
      "bash",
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
      "procps",
      "sed",
      "unzip",
      "wget",
      "xz-utils",
      "zip",
    ],
    { noInstallRecommends: true },
  )
  .npmInstall("bun@1.4.4", { g: true })
  .npmInstall("pnpm@12.18.0", { g: true })
  /**
   * ═══ NPM TARBALL CACHE WARM ═══════════════════════════════════════════════
   *
   * Every project start runs `npm install --ignore-scripts` inside the sandbox
   * (`installCommand` in `src/lib/runtime-sandbox/policy.ts`). Warming npm's
   * content-addressed cache at image build time removes most of the registry
   * download from that step, so a fresh starter installs in seconds instead of
   * waiting on the network.
   *
   * ⚠️ THIS INSTALLS NOTHING FOR A PROJECT AND LEAVES NO `node_modules`.
   * `warm-cache/package.json` is a throwaway manifest that exists only here; the
   * install happens in `/tmp`, its tree is deleted, and only
   * `/home/user/.npm/_cacache` survives. No project source, credential or
   * customer data is in the image.
   */
  .runCmd("mkdir -p /tmp/mavly-warm /home/user/.npm")
  .copy("warm-cache/package.json", "/tmp/mavly-warm/package.json")
  .runCmd(
    "cd /tmp/mavly-warm && npm install --ignore-scripts --no-audit --no-fund --no-progress --legacy-peer-deps --cache /home/user/.npm",
  )
  .runCmd("chown -R 1000:1000 /home/user/.npm && rm -rf /tmp/mavly-warm /home/user/.npm/_logs")
  .copy("verify.sh", "/tmp/mavly-e2b-verify.sh", { mode: 0o755 })
  .runCmd("bash /tmp/mavly-e2b-verify.sh && rm -f /tmp/mavly-e2b-verify.sh")
  .setStartCmd("sleep infinity", waitForProcess("sleep"));
