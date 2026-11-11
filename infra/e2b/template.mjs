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
  .copy("verify.sh", "/tmp/mavly-e2b-verify.sh", { mode: 0o755 })
  .runCmd("bash /tmp/mavly-e2b-verify.sh && rm -f /tmp/mavly-e2b-verify.sh")
  .setStartCmd("sleep infinity", waitForProcess("sleep"));
