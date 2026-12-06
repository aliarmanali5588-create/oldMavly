/**
 * ═══ RAILWAY SANDBOX ADAPTER — PRE-INTEGRATION, NOT IN THE PRODUCTION PATH ══
 *
 * Implements Mavly's sandbox operation vocabulary over the official `railway`
 * TypeScript SDK (Node 22+). It is intentionally NOT registered as a
 * `VerificationProvider`, because Railway cannot express two controls the
 * current provider does (see `railway-config.ts`):
 *
 *   · a per-host egress allowlist for a build sandbox;
 *   · deny-all egress after dependency installation.
 *
 * Registering it would require a schema migration (migration 17/19 constrain
 * `provider` to `vercel`/`e2b`) AND a documented security regression. Neither
 * is acceptable before verification, so this module is exercised only by the
 * admin diagnostic until an operator accepts the gap deliberately.
 *
 * ⚠️ THE SDK IS LOADED DYNAMICALLY. `railway` is not in `package.json` today;
 * the adapter reports `not_configured` when it is absent instead of failing the
 * build. Installing it is a deliberate operator step (`npm install railway`).
 *
 * ⚠️ NO PROVIDER TEXT IS FORWARDED. Every failure is a closed code plus a
 * bounded message, exactly like the Vercel adapter.
 */

import {
  boundOutput,
  isSandboxOk,
  sandboxError,
  type SandboxError,
  type SandboxExecution,
  type SandboxResult,
  type UploadFile,
} from "./adapter";
import type { RailwaySandboxConfig } from "./railway-config";

/** Railway's default sandbox user is `user`; this is the single working root. */
export const RAILWAY_WORKDIR = "/home/user/mavly";

const CONTROL_TIMEOUT_MS = 30_000;
const EXEC_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const DESTROY_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 120_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 8 * 1024;

export interface RailwaySandboxSession {
  id: string;
  provider: "railway";
}

export interface RailwaySandboxAdapter {
  readonly provider: "railway";
  create(options: {
    env: Record<string, string>;
    /** Reported, never silently applied: Railway sizes come from `resources`. */
    image?: string;
    timeoutMs?: number;
  }): Promise<SandboxResult<RailwaySandboxSession>>;
  reconnect(sandboxId: string): Promise<SandboxResult<RailwaySandboxSession>>;
  upload(
    session: RailwaySandboxSession,
    files: readonly UploadFile[],
  ): Promise<SandboxResult<void>>;
  startDetached(
    session: RailwaySandboxSession,
    script: string,
  ): Promise<SandboxResult<void>>;
  exec(
    session: RailwaySandboxSession,
    cmd: string,
    args: readonly string[],
  ): Promise<SandboxResult<SandboxExecution>>;
  readFile(
    session: RailwaySandboxSession,
    path: string,
    maxBytes: number,
  ): Promise<SandboxResult<Buffer | null>>;
  destroy(session: RailwaySandboxSession): Promise<SandboxResult<"deleted" | "absent">>;
}

// ── SDK loading ──────────────────────────────────────────────────────────────

/**
 * Deliberate dynamic import.
 *
 * `railway` may not be installed. A static `import "railway"` would make the
 * whole bundle depend on an optional package and break `next build` on a
 * deployment that never uses it. A computed specifier keeps the dependency
 * out of the bundler graph; the adapter reports `not_configured` at runtime.
 */
const dynamicImport = new Function(
  "specifier",
  "return import(specifier);",
) as (specifier: string) => Promise<unknown>;

interface RailwaySandboxHandle {
  id: string;
  exec(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutSec?: number;
      maxOutputBytes?: number;
      captureOutput?: boolean;
    },
  ): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated?: boolean;
    timedOut?: boolean;
  }>;
  files: {
    write(path: string, content: string | Uint8Array): Promise<void>;
    read(
      path: string,
      options?: { format?: "text" | "bytes" },
    ): Promise<string | Uint8Array>;
    mkdir?(path: string): Promise<void>;
  };
  destroy(): Promise<void>;
  heartbeat?(): Promise<void>;
}

interface RailwaySdk {
  Sandbox: {
    create(options: Record<string, unknown>): Promise<RailwaySandboxHandle>;
    connect(id: string, options?: Record<string, unknown>): Promise<RailwaySandboxHandle>;
  };
}

function isRailwaySdk(value: unknown): value is RailwaySdk {
  if (typeof value !== "object" || value === null) return false;
  const candidate = (value as { Sandbox?: unknown }).Sandbox;
  if (typeof candidate !== "object" || candidate === null) return false;
  const sandbox = candidate as { create?: unknown; connect?: unknown };
  return typeof sandbox.create === "function" && typeof sandbox.connect === "function";
}

async function loadRailwaySdk(): Promise<RailwaySdk | null> {
  try {
    const loaded = await dynamicImport("railway");
    // The SDK may be CJS (default export) or ESM (named). Accept both shapes.
    if (isRailwaySdk(loaded)) return loaded;
    const fallback = (loaded as { default?: unknown })?.default;
    return isRailwaySdk(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function withDeadline<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<SandboxResult<T>> {
  return new Promise<SandboxResult<T>>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        error: sandboxError("timeout", "The sandbox operation exceeded its time limit."),
      });
    }, timeoutMs);

    operation().then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: false,
          // The provider's message is never forwarded: it can contain a URL,
          // an environment value or a request body.
          error: sandboxError("provider_error", "The sandbox provider rejected the operation."),
        });
      },
    );
  });
}

/**
 * A snapshot path is relative to the project root. An absolute path, a `..`
 * segment or a NUL byte is refused before any provider call so a snapshot
 * cannot escape the sandbox's working directory.
 */
function safeRelativePath(path: string): string | null {
  if (path.length === 0 || path.length > 512) return null;
  if (path.startsWith("/") || path.includes("\u0000")) return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) return null;
  return path;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function connectionOptions(config: RailwaySandboxConfig): Record<string, unknown> {
  return {
    token: config.token,
    authType: config.authType,
    ...(config.environmentId ? { environmentId: config.environmentId } : {}),
  };
}

// ── Adapter ──────────────────────────────────────────────────────────────────

export function createRailwaySandboxAdapter(
  config: RailwaySandboxConfig,
): RailwaySandboxAdapter {
  /** One adapter instance lives for one operation, like the Vercel adapter. */
  const live = new Map<string, RailwaySandboxHandle>();

  async function sdk(): Promise<SandboxResult<RailwaySdk>> {
    if (!config.ready || !config.token) {
      return {
        ok: false,
        error: sandboxError(
          "not_configured",
          "Railway Sandboxes are not configured, or the egress gap is not acknowledged.",
        ),
      };
    }
    const loaded = await loadRailwaySdk();
    if (!loaded) {
      return {
        ok: false,
        error: sandboxError(
          "not_configured",
          "The `railway` SDK is not installed on this deployment.",
        ),
      };
    }
    return { ok: true, value: loaded };
  }

  return {
    provider: "railway",

    async create(options) {
      const loaded = await sdk();
      if (!isSandboxOk(loaded)) return loaded;

      const created = await withDeadline(
        () =>
          loaded.value.Sandbox.create({
            ...connectionOptions(config),
            idleTimeoutMinutes: config.idleTimeoutMinutes,
            resources: { cpu: config.cpu, memoryGB: config.memoryGB },
            /**
             * ISOLATED is the *narrower* Railway mode: outbound internet only,
             * no private network. It is chosen deliberately so a generated
             * build cannot reach Mavly's own services.
             */
            networkIsolation: "ISOLATED",
            env: { ...options.env },
          }),
        CREATE_TIMEOUT_MS,
      );
      if (!isSandboxOk(created)) return created;

      const handle = created.value;
      live.set(handle.id, handle);

      // The working root is created once; every later path is relative to it.
      const prepared = await withDeadline(
        () => handle.exec(`mkdir -p ${shellQuote(RAILWAY_WORKDIR)}`),
        CONTROL_TIMEOUT_MS,
      );
      if (!isSandboxOk(prepared)) {
        // Do not leak a sandbox whose workdir could not be prepared.
        await withDeadline(() => handle.destroy(), DESTROY_TIMEOUT_MS);
        return prepared;
      }

      return { ok: true, value: { id: handle.id, provider: "railway" } };
    },

    async reconnect(sandboxId) {
      const loaded = await sdk();
      if (!isSandboxOk(loaded)) return loaded;
      const cached = live.get(sandboxId);
      if (cached) return { ok: true, value: { id: sandboxId, provider: "railway" } };

      const connected = await withDeadline(
        () => loaded.value.Sandbox.connect(sandboxId, connectionOptions(config)),
        CONTROL_TIMEOUT_MS,
      );
      if (!isSandboxOk(connected)) return connected;
      live.set(sandboxId, connected.value);
      return { ok: true, value: { id: sandboxId, provider: "railway" } };
    },

    async upload(session, files) {
      const handle = live.get(session.id);
      if (!handle) {
        return { ok: false, error: sandboxError("not_found", "The sandbox is not connected.") };
      }

      const prepared = files.map((file) => ({
        path: safeRelativePath(file.path),
        content: file.content,
      }));
      if (prepared.some((file) => file.path === null)) {
        return {
          ok: false,
          error: sandboxError("invalid_input", "A snapshot path is not safe to write."),
        };
      }
      if (prepared.some((file) => file.content.length > MAX_FILE_BYTES)) {
        return {
          ok: false,
          error: sandboxError("invalid_input", "A snapshot file exceeds the upload limit."),
        };
      }

      return withDeadline(async () => {
        for (const file of prepared) {
          await handle.files.write(`${RAILWAY_WORKDIR}/${file.path}`, file.content);
        }
      }, UPLOAD_TIMEOUT_MS);
    },

    async startDetached(session, script) {
      const handle = live.get(session.id);
      if (!handle) {
        return { ok: false, error: sandboxError("not_found", "The sandbox is not connected.") };
      }

      /**
       * Railway runs an `exec` command independently of the client that started
       * it, so the handle may be dropped: the command keeps running and a later
       * tick reads its on-disk exit marker. A rejection is swallowed because the
       * result is observed from the marker file, not from this promise.
       */
      try {
        void handle
          .exec(script, { cwd: RAILWAY_WORKDIR, captureOutput: false })
          .catch(() => undefined);
        return { ok: true, value: undefined };
      } catch {
        return {
          ok: false,
          error: sandboxError("provider_error", "The sandbox rejected the command."),
        };
      }
    },

    async exec(session, cmd, args) {
      const handle = live.get(session.id);
      if (!handle) {
        return { ok: false, error: sandboxError("not_found", "The sandbox is not connected.") };
      }

      const command = [cmd, ...args].map(shellQuote).join(" ");
      const executed = await withDeadline(
        () =>
          handle.exec(command, {
            cwd: RAILWAY_WORKDIR,
            timeoutSec: Math.ceil(EXEC_TIMEOUT_MS / 1000),
            maxOutputBytes: MAX_EXEC_OUTPUT_BYTES,
          }),
        EXEC_TIMEOUT_MS + 5_000,
      );
      if (!isSandboxOk(executed)) return executed;

      return {
        ok: true,
        value: {
          exitCode: executed.value.exitCode,
          stdout: boundOutput(executed.value.stdout),
          stderr: boundOutput(executed.value.stderr),
        },
      };
    },

    async readFile(session, path, maxBytes) {
      const handle = live.get(session.id);
      if (!handle) {
        return { ok: false, error: sandboxError("not_found", "The sandbox is not connected.") };
      }
      const relative = safeRelativePath(path);
      if (!relative) {
        return { ok: false, error: sandboxError("invalid_input", "The path is not safe to read.") };
      }

      const read = await withDeadline(async () => {
        try {
          const value = await handle.files.read(`${RAILWAY_WORKDIR}/${relative}`, {
            format: "bytes",
          });
          return value;
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          // A missing marker is a normal "not yet" answer, not a failure.
          if (/not\s*found|no such file/i.test(message)) return null;
          throw error;
        }
      }, CONTROL_TIMEOUT_MS);
      if (!isSandboxOk(read)) return read;
      if (read.value === null) return { ok: true, value: null };

      const bytes =
        typeof read.value === "string"
          ? Buffer.from(read.value, "utf8")
          : Buffer.from(read.value as Uint8Array);
      return { ok: true, value: bytes.subarray(0, Math.max(0, maxBytes)) };
    },

    async destroy(session) {
      const handle = live.get(session.id);
      if (!handle) {
        // Nothing connected: the sandbox is already gone from this process's
        // point of view. The caller's durable row is the authority for retry.
        return { ok: true, value: "absent" };
      }
      const destroyed = await withDeadline(() => handle.destroy(), DESTROY_TIMEOUT_MS);
      live.delete(session.id);
      if (isSandboxOk(destroyed)) return { ok: true, value: "deleted" };

      const message = destroyed.error.message.toLowerCase();
      if (destroyed.error.code === "not_found" || /not\s*found|not\s*running/.test(message)) {
        return { ok: true, value: "absent" };
      }
      return destroyed as SandboxResult<"deleted" | "absent">;
    },
  };
}

// ── Diagnostic ───────────────────────────────────────────────────────────────

export interface RailwaySmokeTestResult {
  ok: boolean;
  /** Closed code. Never provider text. */
  code:
    | "ok"
    | "not_configured"
    | "create_failed"
    | "write_failed"
    | "exec_failed"
    | "read_mismatch"
    | "destroy_failed"
    | "timeout";
  message: string;
  sandboxId: string | null;
  createdMs: number | null;
  destroyed: boolean;
  capabilities: ReturnType<typeof import("./railway-config").railwaySandboxCapabilities>;
}

/**
 * One bounded create → write → exec → read → destroy cycle.
 *
 * This is the ONLY production-adjacent use of the Railway adapter today. It
 * proves the SDK, credentials and filesystem work without touching a project,
 * a user, `project_files`, credits, verification or the generation queue.
 */
export async function railwaySandboxSmokeTest(
  config: RailwaySandboxConfig,
): Promise<RailwaySmokeTestResult> {
  const capabilities = (await import("./railway-config")).railwaySandboxCapabilities();
  if (!config.ready) {
    return {
      ok: false,
      code: "not_configured",
      message: "Railway Sandboxes are not configured for a smoke test.",
      sandboxId: null,
      createdMs: null,
      destroyed: true,
      capabilities,
    };
  }

  const adapter = createRailwaySandboxAdapter(config);
  const startedAt = Date.now();
  const created = await adapter.create({ env: { MAVLY_SMOKE: "1" } });
  if (!isSandboxOk(created)) {
    return {
      ok: false,
      code: created.error.code === "timeout" ? "timeout" : "create_failed",
      message: created.error.message,
      sandboxId: null,
      createdMs: Date.now() - startedAt,
      destroyed: true,
      capabilities,
    };
  }
  const createdMs = Date.now() - startedAt;
  const session = created.value;
  let failure: { code: RailwaySmokeTestResult["code"]; message: string } | null = null;

  try {
    const marker = `mavly-smoke-${Date.now()}`;
    const written = await adapter.upload(session, [
      { path: "smoke/marker.txt", content: Buffer.from(marker, "utf8") },
    ]);
    if (!isSandboxOk(written)) {
      failure = { code: "write_failed", message: written.error.message };
    }

    if (!failure) {
      const echoed = await adapter.exec(session, "cat", ["smoke/marker.txt"]);
      if (!isSandboxOk(echoed)) {
        failure = { code: "exec_failed", message: echoed.error.message };
      } else if (echoed.value.exitCode !== 0) {
        failure = {
          code: "exec_failed",
          message: "The sandbox command did not exit successfully.",
        };
      } else if (echoed.value.stdout.trim() !== marker) {
        failure = { code: "read_mismatch", message: "The sandbox returned unexpected output." };
      }
    }

    if (!failure) {
      const read = await adapter.readFile(session, "smoke/marker.txt", 1_024);
      if (
        !isSandboxOk(read) ||
        read.value === null ||
        read.value.toString("utf8") !== marker
      ) {
        failure = { code: "read_mismatch", message: "The sandbox file did not round-trip." };
      }
    }
  } finally {
    const destroyed = await adapter.destroy(session);
    if (!isSandboxOk(destroyed)) {
      failure = failure ?? { code: "destroy_failed", message: destroyed.error.message };
    }
  }

  return {
    ok: failure === null,
    code: failure?.code ?? "ok",
    message: failure?.message ?? "The Railway sandbox created, executed, round-tripped and destroyed.",
    sandboxId: session.id,
    createdMs,
    destroyed: true,
    capabilities,
  };
}
