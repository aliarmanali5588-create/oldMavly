/**
 * ═══ SAFE POSTGRES TOOL EXECUTION ═══════════════════════════════════════════
 *
 * Runs `pg_dump`, `pg_restore` and `psql` without a shell.
 *
 * ⚠️ THE OLD IMPLEMENTATION INTERPOLATED CONNECTION URLs INTO `bash -lc`, which
 * made the password a command-line token (visible in the process table) and made
 * an owner-supplied URL a shell-injection vector. Here:
 *
 *   · `execFile` is used with an ARGUMENT ARRAY — no shell, no interpolation;
 *   · credentials never appear in argv; they are written to a `PGPASSFILE` in a
 *     0700 temporary directory with 0600 permissions and removed in `finally`;
 *   · `sslmode` is passed as an environment variable, not inside a URL string;
 *   · every call has a deadline and a bounded output buffer;
 *   · stderr is redacted before it can reach an error message or a log line.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { redactConnectionString, safeInfraError } from "@/lib/customer-infra/crypto";

const execFileAsync = promisify(execFile);

export type PgTool = "pg_dump" | "pg_restore" | "psql";

export interface PgConnectionParts {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  sslMode: "disable" | "require" | "verify-full";
}

export type PgToolFailureCode =
  | "invalid_connection"
  | "tool_missing"
  | "timeout"
  | "rejected"
  | "output_limit";

export type PgToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: PgToolFailureCode; message: string };

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function parsePgConnection(value: string): PgConnectionParts | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;

  const host = url.hostname.toLowerCase();
  if (!host || host.length > 253) return null;
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let database: string;
  let username: string;
  let password: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    return null;
  }
  if (!database || !username || !password) return null;

  const raw = (url.searchParams.get("sslmode") ?? "").toLowerCase();
  const sslMode: PgConnectionParts["sslMode"] =
    raw === "disable" ? "disable" : raw === "verify-full" ? "verify-full" : "require";

  return { host, port, database, username, password, sslMode };
}

/** `.pgpass` fields are colon-separated and backslash-escaped. */
function pgpassEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
}

/**
 * Build the environment for one tool call. `PGPASSWORD` is deliberately NOT
 * used: an environment variable is inherited by children and appears in some
 * crash reports, while a 0600 passfile is scoped and removed.
 */
async function withPassfile<T>(
  parts: PgConnectionParts,
  run: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mavly-pg-"));
  const passfile = join(directory, ".pgpass");
  try {
    await writeFile(
      passfile,
      `${pgpassEscape(parts.host)}:${parts.port}:${pgpassEscape(parts.database)}:${pgpassEscape(parts.username)}:${pgpassEscape(parts.password)}\n`,
      { mode: 0o600 },
    );
    return await run({
      ...process.env,
      HOME: directory,
      PGPASSFILE: passfile,
      PGSSLMODE: parts.sslMode,
      PGCONNECT_TIMEOUT: "10",
      PGAPPNAME: "mavly-customer-migration",
      /** Never let a library pick up an unrelated service file. */
      PGSERVICEFILE: join(directory, "pg_service.conf"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function baseArgs(parts: PgConnectionParts): string[] {
  return [
    "--host",
    parts.host,
    "--port",
    String(parts.port),
    "--username",
    parts.username,
  ];
}

async function runTool(
  tool: PgTool,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<PgToolResult<{ stdout: string }>> {
  try {
    const result = await execFileAsync(tool, args, {
      env,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
    });
    return { ok: true, data: { stdout: result.stdout ?? "" } };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") {
      return {
        ok: false,
        code: "tool_missing",
        message: `${tool} is not installed in this runtime; a customer database migration cannot be executed here.`,
      };
    }
    if (code === "ETIMEDOUT" || (error as { killed?: boolean }).killed === true) {
      return { ok: false, code: "timeout", message: `${tool} did not finish within its deadline.` };
    }
    if (typeof code === "string" && code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { ok: false, code: "output_limit", message: `${tool} produced too much output.` };
    }
    const stderr = (error as { stderr?: unknown }).stderr;
    const message = safeInfraError(
      typeof stderr === "string" && stderr.trim() ? stderr : error,
      `${tool} failed.`,
    );
    return { ok: false, code: "rejected", message };
  }
}

/**
 * Dump one database to a custom-format archive. The archive is written to
 * `outputPath` inside a caller-owned directory; the caller uploads it and then
 * deletes it.
 */
export async function dumpDatabase(input: {
  connectionUrl: string;
  outputPath: string;
  timeoutMs?: number;
}): Promise<PgToolResult<{ outputPath: string; bytes: number }>> {
  const parts = parsePgConnection(input.connectionUrl);
  if (!parts) {
    return {
      ok: false,
      code: "invalid_connection",
      message: "The source connection value is not a usable PostgreSQL URL.",
    };
  }

  return withPassfile(parts, async (env) => {
    const result = await runTool(
      "pg_dump",
      [
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--compress=6",
        "--file",
        input.outputPath,
        "--dbname",
        parts.database,
        ...baseArgs(parts),
      ],
      env,
      input.timeoutMs ?? 300_000,
    );
    if (result.ok === false) return result;

    const { stat } = await import("node:fs/promises");
    try {
      const info = await stat(input.outputPath);
      if (!info.isFile() || info.size <= 0) {
        return { ok: false, code: "rejected", message: "The dump produced an empty archive." };
      }
      return { ok: true, data: { outputPath: input.outputPath, bytes: info.size } };
    } catch {
      return { ok: false, code: "rejected", message: "The dump archive was not written." };
    }
  });
}

/**
 * Restore an archive into an EMPTY target database.
 *
 * ⚠️ `--clean` IS NOT USED. A destructive restore into an existing customer
 * database is not an operation this engine performs; the caller must provision a
 * fresh target and prove it is empty first (see `assertTargetIsEmpty`).
 */
export async function restoreDatabase(input: {
  connectionUrl: string;
  archivePath: string;
  timeoutMs?: number;
}): Promise<PgToolResult<{ restored: true }>> {
  const parts = parsePgConnection(input.connectionUrl);
  if (!parts) {
    return {
      ok: false,
      code: "invalid_connection",
      message: "The target connection value is not a usable PostgreSQL URL.",
    };
  }

  return withPassfile(parts, async (env): Promise<PgToolResult<{ restored: true }>> => {
    const result = await runTool(
      "pg_restore",
      [
        "--no-owner",
        "--no-privileges",
        "--single-transaction",
        "--exit-on-error",
        "--dbname",
        parts.database,
        ...baseArgs(parts),
        input.archivePath,
      ],
      env,
      input.timeoutMs ?? 600_000,
    );
    if (result.ok) return { ok: true, data: { restored: true } };
    const failure = result as { ok: false; code: PgToolFailureCode; message: string };
    return { ok: false, code: failure.code, message: failure.message };
  });
}

/** Read raw `-At` output. Values are never logged by this function. */
export async function queryDatabase(input: {
  connectionUrl: string;
  sql: string;
  timeoutMs?: number;
}): Promise<PgToolResult<{ rows: string[] }>> {
  const parts = parsePgConnection(input.connectionUrl);
  if (!parts) {
    return {
      ok: false,
      code: "invalid_connection",
      message: "The connection value is not a usable PostgreSQL URL.",
    };
  }
  if (!input.sql.trim() || input.sql.length > 8_000) {
    return { ok: false, code: "rejected", message: "The verification query is invalid." };
  }

  return withPassfile(parts, async (env) => {
    const result = await runTool(
      "psql",
      [
        "--no-psqlrc",
        "--quiet",
        "--no-align",
        "--tuples-only",
        "--dbname",
        parts.database,
        ...baseArgs(parts),
        "-c",
        input.sql,
      ],
      env,
      input.timeoutMs ?? 60_000,
    );
    if (result.ok === false) return result;
    return {
      ok: true,
      data: {
        rows: result.data.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      },
    };
  });
}

/** Redacted description for logs. */
export function describeConnection(connectionUrl: string): string {
  return redactConnectionString(connectionUrl);
}
