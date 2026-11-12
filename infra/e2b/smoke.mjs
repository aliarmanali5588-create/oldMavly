#!/usr/bin/env node
/**
 * ═══ MAVLY E2B TEMPLATE ACCEPTANCE SMOKE TEST (OPERATOR-RUN, TEMPORARY) ═══════
 *
 * Proves that ONE sandbox created from an explicitly named E2B template can do
 * everything Mavly's live runtime depends on:
 *
 *   · Node.js and npm on PATH (Mavly installs with `npm ci|install`)
 *   · Bun and Git (guaranteed by infra/e2b/template.mjs; reported here)
 *   · file creation + read-back through the SDK filesystem API
 *   · command execution with a real exit code
 *   · outbound HTTPS (npm registry / package installs)
 *
 * It is a diagnostic, not part of the application. It is never imported by
 * src/ and changes no Mavly configuration.
 *
 * ⚠️ `E2B_API_KEY` IS READ FROM THE ENVIRONMENT AND NEVER PRINTED. The script
 * also never prints the raw provider error body; only the error class/status,
 * so a provider URL cannot leak into logs.
 *
 * ⚠️ THE TEMPLATE IS EXPLICIT. There is no `base` default here on purpose: an
 * acceptance check that silently tested the wrong template would be worse than
 * no check.
 *
 * ⚠️ THE SANDBOX IS ALWAYS DESTROYED in `finally`, including on a failed check.
 *
 * Usage (Node.js >= 22.19.0, from the repository root):
 *
 *   node --env-file-if-exists=.env.local infra/e2b/smoke.mjs \
 *     --template ova8i9wkir9pgsoccb13
 *
 * Optional: --keep-on-failure (leaves the sandbox alive for inspection; the
 * script then prints its ID and does NOT terminate it).
 */

import { CommandExitError, Sandbox } from "e2b";

const SANDBOX_TIMEOUT_MS = 120_000;
const CHECK_TIMEOUT_MS = 30_000;
const HTTPS_TARGET = "https://example.com";
const FILE_DIR = "/tmp/mavly-e2b-smoke";
const FILE_PATH = `${FILE_DIR}/marker.txt`;
const FILE_CONTENT = "MAVLY_E2B_FILE_OK";
const COMMAND_MARKER = "MAVLY_E2B_COMMAND_OK";

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  return typeof value === "string" && value.trim() && !value.startsWith("--")
    ? value.trim()
    : null;
}

const template = argValue("--template");
const keepOnFailure = process.argv.includes("--keep-on-failure");
const apiKey = process.env.E2B_API_KEY?.trim();

if (!apiKey) {
  console.error("Missing E2B_API_KEY in the operator environment.");
  process.exit(2);
}
if (!template) {
  console.error(
    "Missing --template. Pass the exact E2B template ID from the dashboard/build output.",
  );
  process.exit(2);
}

const results = [];
let failures = 0;

function record(name, ok, detail) {
  results.push({ check: name, ok, detail });
  if (!ok) failures += 1;
}

/** Run one shell command, preserving a non-zero exit as a result. */
async function run(sandbox, command) {
  try {
    const result = await sandbox.commands.run(command, {
      cwd: "/home/user",
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode ?? null,
      stdout: (result.stdout ?? "").trim(),
      stderr: (result.stderr ?? "").trim(),
    };
  } catch (error) {
    if (error instanceof CommandExitError) {
      return {
        exitCode: error.exitCode ?? null,
        stdout: (error.stdout ?? "").trim(),
        stderr: (error.stderr ?? "").trim(),
      };
    }
    throw error;
  }
}

function safeError(error) {
  const name = error && typeof error === "object" && "name" in error
    ? String(error.name)
    : "Error";
  const status =
    error && typeof error === "object" && "statusCode" in error
      ? Number(error.statusCode)
      : null;
  return Number.isFinite(status) ? `${name} (HTTP ${status})` : name;
}

async function checkTool(sandbox, commandName) {
  const probe = await run(sandbox, `command -v ${commandName} >/dev/null 2>&1; echo $?`);
  const present = probe.stdout.split("\n").filter(Boolean).pop() === "0";
  if (!present) {
    record(`${commandName}.available`, false, "not found on PATH");
    return null;
  }
  const version = await run(sandbox, `${commandName} --version 2>&1 | head -n 1`);
  const value = version.stdout.split("\n")[0] ?? "";
  record(`${commandName}.available`, true, value);
  return value;
}

let sandbox = null;
let sandboxId = null;

try {
  sandbox = await Sandbox.create({
    apiKey,
    template,
    timeoutMs: SANDBOX_TIMEOUT_MS,
    metadata: { mavly: "smoke-test", purpose: "template-acceptance" },
  });
  sandboxId = sandbox.sandboxId;

  const info = await sandbox.getInfo();
  console.log(
    JSON.stringify(
      {
        requestedTemplate: template,
        sandboxId: info.sandboxId,
        actualTemplateId: info.templateId,
        templateName: info.name ?? null,
        cpuCount: info.cpuCount,
        memoryMB: info.memoryMB,
        state: info.state,
        startedAt: info.startedAt?.toISOString?.() ?? null,
        endAt: info.endAt?.toISOString?.() ?? null,
      },
      null,
      2,
    ),
  );

  record(
    "template.id",
    info.templateId === template || info.name === template,
    `requested=${template} actual=${info.templateId} name=${info.name ?? "null"}`,
  );

  const nodeVersion = await checkTool(sandbox, "node");
  const nodeMajor = nodeVersion ? Number(nodeVersion.replace(/^v/, "").split(".")[0]) : NaN;
  record(
    "node.version>=20",
    Number.isInteger(nodeMajor) && nodeMajor >= 20,
    nodeVersion ?? "unknown",
  );
  await checkTool(sandbox, "npm");
  await checkTool(sandbox, "bun");
  await checkTool(sandbox, "git");

  // ── filesystem: create + read back ──────────────────────────────────────
  await sandbox.files.makeDir(FILE_DIR);
  await sandbox.files.write(FILE_PATH, FILE_CONTENT);
  const readBack = await sandbox.files.read(FILE_PATH);
  record("files.write+read", readBack === FILE_CONTENT, `read ${readBack.length} byte(s)`);

  // ── command execution ───────────────────────────────────────────────────
  const echoed = await run(sandbox, `printf '%s' '${COMMAND_MARKER}'`);
  record(
    "commands.run",
    echoed.exitCode === 0 && echoed.stdout === COMMAND_MARKER,
    `exit=${echoed.exitCode} stdout=${JSON.stringify(echoed.stdout)}`,
  );

  // ── outbound HTTPS ──────────────────────────────────────────────────────
  const curlStatus = await run(
    sandbox,
    `curl -sS -o /dev/null -w '%{http_code}' --max-time 20 ${HTTPS_TARGET}`,
  );
  record(
    "https.curl",
    curlStatus.exitCode === 0 && /^[23]\d\d$/.test(curlStatus.stdout),
    `http=${curlStatus.stdout || "none"} exit=${curlStatus.exitCode}`,
  );

  const nodeStatus = await run(
    sandbox,
    `node -e 'fetch(${JSON.stringify(HTTPS_TARGET)},{method:"HEAD"}).then(r=>console.log(r.status)).catch(()=>process.exit(1))'`,
  );
  record(
    "https.node-fetch",
    nodeStatus.exitCode === 0 && /^[23]\d\d$/.test(nodeStatus.stdout),
    `http=${nodeStatus.stdout || "none"} exit=${nodeStatus.exitCode}`,
  );

  const npmRegistry = await run(
    sandbox,
    `curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://registry.npmjs.org/`,
  );
  record(
    "https.npm-registry",
    npmRegistry.exitCode === 0 && /^[23]\d\d$/.test(npmRegistry.stdout),
    `http=${npmRegistry.stdout || "none"} exit=${npmRegistry.exitCode}`,
  );
} catch (error) {
  record("sandbox.lifecycle", false, safeError(error));
} finally {
  if (sandbox && sandboxId) {
    if (failures > 0 && keepOnFailure) {
      console.error(
        `Checks failed; leaving sandbox ${sandboxId} alive because --keep-on-failure was passed.`,
      );
      console.error("Terminate it manually when finished.");
    } else {
      try {
        await sandbox.kill();
        record("sandbox.cleanup", true, "kill() accepted");
      } catch (error) {
        record("sandbox.cleanup", false, safeError(error));
      }
    }
  }
}

console.log(JSON.stringify({ ok: failures === 0, failures, results }, null, 2));
process.exitCode = failures === 0 ? 0 : 1;
