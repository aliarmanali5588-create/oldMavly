/**
 * ═══ E2B RUNTIME PROVIDER ADAPTER ══════════════════════════════════════════
 *
 * The only real implementation of `RuntimeSandboxProvider`. It uses the official
 * E2B JavaScript SDK (`e2b` 2.x) and nothing else: no HTTP calls of its own, no
 * second vendor, no local execution fallback.
 *
 * Verified against `e2b@2.62.0`'s type definitions:
 *   · `Sandbox.create({ template, timeoutMs, metadata, idempotencyKey, apiKey })`
 *   · `Sandbox.list({ query: { metadata, startedAfter } })` and `Sandbox.kill(id)`
 *   · `Sandbox.connect(sandboxId, { timeoutMs, apiKey })`
 *   · `sandbox.commands.run(cmd, { cwd, timeoutMs, background })` →
 *     `CommandResult { exitCode, stdout, stderr }` or a `CommandHandle { pid }`
 *   · `sandbox.commands.kill(pid)` / `sandbox.commands.list()`
 *   · `sandbox.files.write([{ path, data }])`, `files.read(path)`, `files.remove(path)`
 *   · `sandbox.getHost(port)`, `sandbox.setTimeout(ms)`, `sandbox.kill()`
 *
 * ⚠️ ERRORS ARE NORMALIZED. A provider exception can carry a request URL or a
 * response body, so it is classified and replaced with a fixed message. No
 * exception, key or provider body ever reaches a route, a store or a log line.
 *
 * ⚠️ NO BROWSER INPUT REACHES A COMMAND. Every command is produced by
 * `policy.ts`; arguments are shell-quoted here as defence in depth, and the
 * working directory is fixed by the caller.
 */

import { CommandExitError, Sandbox, type CommandHandle } from "e2b";

import {
  commandLine,
  quoteShellArg,
} from "./policy";
import {
  isRuntimeProviderOk,
  runtimeProviderError,
  type RuntimeCommandOutcome,
  type RuntimeCommandSpec,
  type RuntimeCreateOptions,
  type RuntimeProviderError,
  type RuntimeProviderResult,
  type RuntimeSandboxProvider,
} from "./types";

export interface E2bProviderOptions {
  apiKey: string;
  template: string;
  /** E2B API domain (default e2b.app). Never a preview host. */
  domain?: string | null;
  /**
   * Deadline for one control-plane call (connect/isRunning/files/host/kill).
   * `create`, `run` and the background dev server keep their own larger command
   * budgets, because they are expected to take minutes.
   */
  operationTimeoutMs?: number;
  /**
   * Deadline for one provider sandbox creation. It is larger than a control-plane
   * call (the provider provisions a microVM) but still bounded, so a hung create
   * cannot consume the whole request or sweep budget.
   */
  createTimeoutMs?: number;
}

const MAX_CAPTURED_CHARS = 64 * 1024;
const DEFAULT_OPERATION_TIMEOUT_MS = 20_000;
const MAX_OPERATION_TIMEOUT_MS = 60_000;
const DEFAULT_CREATE_TIMEOUT_MS = 120_000;
const MAX_CREATE_TIMEOUT_MS = 300_000;

function bound(value: string | null | undefined): string {
  if (!value) return "";
  return value.length > MAX_CAPTURED_CHARS ? value.slice(0, MAX_CAPTURED_CHARS) : value;
}

/**
 * Classify a provider failure WITHOUT forwarding its message. E2B classes are
 * imported by the SDK; status codes are also checked so a version skew still
 * yields a truthful classification.
 */
function classify(error: unknown): RuntimeProviderError {
  const record =
    error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const name = typeof record.name === "string" ? record.name : "";
  const status =
    typeof record.statusCode === "number" ? record.statusCode : undefined;

  /**
   * ⭐ E2B's proxy answers a missing/killed sandbox with HTTP 502 and a body
   * containing "was not found"; the SDK maps that to `SandboxNotRunningError`,
   * a subclass of `TimeoutError`. Checking `TimeoutError` first would misclassify
   * the screenshot's exact failure as a transient timeout. This name check is
   * the SDK's own structured result, not a substring match on untrusted HTML.
   */
  if (
    name === "SandboxNotFoundError" ||
    name === "SandboxNotRunningError" ||
    name === "NotFoundError" ||
    status === 404
  ) {
    return runtimeProviderError("not_found", "The runtime sandbox no longer exists.");
  }
  if (
    name === "TimeoutError" ||
    name === "SandboxUnreachableError" ||
    name === "ServiceBusyError" ||
    status === 408 ||
    status === 503
  ) {
    return runtimeProviderError("timeout", "The runtime provider timed out.");
  }
  if (name === "RateLimitError" || status === 429) {
    return runtimeProviderError("rate_limited", "The runtime provider is rate limiting requests.");
  }
  if (name === "InvalidArgumentError" || status === 400) {
    return runtimeProviderError("invalid_input", "The runtime provider rejected the request.");
  }
  if (name === "AuthenticationError" || status === 401 || status === 403) {
    return runtimeProviderError(
      "not_configured",
      "The runtime provider credentials were rejected.",
    );
  }
  return runtimeProviderError("provider_error", "The runtime provider rejected the operation.");
}

async function guard<T>(
  operation: () => Promise<T>,
  timeoutMs = 0,
): Promise<RuntimeProviderResult<T>> {
  try {
    if (!(timeoutMs > 0)) return { ok: true, value: await operation() };
    /**
     * ⚠️ THE PROVIDER EXPOSES NO PER-CALL ABORT. A bounded `Promise.race` is the
     * only way to keep one hung control-plane request from consuming a route's
     * or the sweep's whole budget. The losing promise is ignored; its eventual
     * result cannot mutate Mavly's state because only this awaited value is used.
     */
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("operation timeout")), timeoutMs);
        }),
      ]);
      return { ok: true, value };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error) {
    const classified = classify(error);
    if (classified.code === "provider_error" && /operation timeout/i.test(
      error instanceof Error ? error.message : "",
    )) {
      return { ok: false, error: runtimeProviderError("timeout", "The runtime provider did not answer in time.") };
    }
    return { ok: false, error: classified };
  }
}

export function createE2bRuntimeProvider(options: E2bProviderOptions): RuntimeSandboxProvider {
  const defaults = options.domain ? { domain: options.domain } : {};
  const requestedTimeout =
    typeof options.operationTimeoutMs === "number" && Number.isFinite(options.operationTimeoutMs)
      ? options.operationTimeoutMs
      : DEFAULT_OPERATION_TIMEOUT_MS;
  const operationTimeoutMs = Math.min(
    MAX_OPERATION_TIMEOUT_MS,
    Math.max(1_000, Math.trunc(requestedTimeout)),
  );
  const requestedCreateTimeout =
    typeof options.createTimeoutMs === "number" && Number.isFinite(options.createTimeoutMs)
      ? options.createTimeoutMs
      : DEFAULT_CREATE_TIMEOUT_MS;
  const createTimeoutMs = Math.min(
    MAX_CREATE_TIMEOUT_MS,
    Math.max(5_000, Math.trunc(requestedCreateTimeout)),
  );

  /** A control-plane call: bounded by the configured per-operation deadline. */
  function opGuard<T>(operation: () => Promise<T>): Promise<RuntimeProviderResult<T>> {
    return guard(operation, operationTimeoutMs);
  }

  /**
   * ⚠️ THE KEY IS PASSED EXPLICITLY ON EVERY CONNECT. Mavly reads it from its own
   * server-side configuration; relying on the SDK's `E2B_API_KEY` environment
   * lookup would make a correctly configured deployment fail depending on how
   * the process was started.
   */
  function connection(sandboxId: string) {
    return Sandbox.connect(sandboxId, { ...defaults, apiKey: options.apiKey });
  }

  return {
    name: "e2b",

    async create(create: RuntimeCreateOptions) {
      const startedAt = Date.now();
      const created = await guard(async () => {
        const sandbox = await Sandbox.create({
          ...defaults,
          apiKey: options.apiKey,
          template: create.template,
          timeoutMs: create.timeoutMs,
          metadata: create.metadata,
          idempotencyKey: create.idempotencyKey,
        });
        return { sandboxId: sandbox.sandboxId };
      }, createTimeoutMs);
      if (isRuntimeProviderOk(created)) return created;

      /**
       * ⚠️ A LOCAL TIMEOUT IS NOT PROOF OF A PROVIDER FAILURE. E2B supports
       * metadata-filtered listing, so a timed-out create can be reconciled
       * instead of leaving an untracked microVM. The lookup is bounded, uses
       * the SAME key/metadata as the create, and refuses ambiguous answers:
       * adopting another project's sandbox would be worse than the leak.
       */
      if (created.error.code !== "timeout") return created;
      const adopted = await opGuard(async () => {
        const paginator = Sandbox.list({
          ...defaults,
          apiKey: options.apiKey,
          query: {
            metadata: create.adoptionMetadata,
            state: ["running", "paused"],
            startedAfter: new Date(startedAt - 60_000),
          },
          limit: 10,
        });
        const matches: string[] = [];
        // Bounded even if the provider returns many pages: the lookup only
        // needs one exact match or proof that the answer is ambiguous.
        const MAX_LOOKUP_PAGES = 3;
        for (let pageIndex = 0; pageIndex < MAX_LOOKUP_PAGES && paginator.hasNext && matches.length <= 1; pageIndex++) {
          const page = await paginator.nextItems();
          for (const info of page) {
            const metadata = info.metadata ?? {};
            const exact =
              Object.keys(create.adoptionMetadata).length > 0 &&
              Object.entries(create.adoptionMetadata).every(
                ([key, value]) => metadata[key] === value,
              );
            if (exact) matches.push(info.sandboxId);
            if (matches.length > 1) break;
          }
        }
        return matches;
      });
      if (!isRuntimeProviderOk(adopted)) return created;
      if (adopted.value.length !== 1) return created;
      return { ok: true, value: { sandboxId: adopted.value[0] } };
    },

    async connect(sandboxId, connectOptions) {
      return opGuard(async () => {
        const sandbox = await Sandbox.connect(sandboxId, {
          ...defaults,
          apiKey: options.apiKey,
          ...(connectOptions?.timeoutMs ? { timeoutMs: connectOptions.timeoutMs } : {}),
        });
        return { sandboxId: sandbox.sandboxId };
      });
    },

    async isRunning(sandboxId) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        return sandbox.isRunning();
      });
    },

    async writeFiles(sandboxId, directory, files) {
      return opGuard(async () => {
        if (!directory.startsWith("/")) {
          throw new Error("invalid directory");
        }
        /** The adapter re-checks every relative path; a caller bug cannot escape. */
        for (const file of files) {
          if (
            !file.path ||
            file.path.startsWith("/") ||
            file.path.includes("\\") ||
            file.path.split("/").some((segment) => segment === ".." || segment === "")
          ) {
            throw new Error("invalid file path");
          }
        }
        const sandbox = await connection(sandboxId);
        await sandbox.files.makeDir(directory);
        if (files.length === 0) return { written: 0 };
        await sandbox.files.write(
          files.map((file) => ({
            path: `${directory}/${file.path}`,
            data: file.content,
          })),
        );
        return { written: files.length };
      });
    },

    async removeFiles(sandboxId, directory, paths) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        let removed = 0;
        const failed: string[] = [];
        /**
         * ⚠️ A FAILURE IS NAMED, NOT SWALLOWED. The previous version returned
         * only a count, so a permission/transport failure looked like success.
         * "Already absent" is not a failure; anything else is reported so the
         * service can decide whether a required file is still stale.
         */
        for (const path of paths.slice(0, 50)) {
          if (!path || path.startsWith("/") || path.includes("..") || path.includes("\\")) {
            failed.push(path || "(empty)");
            continue;
          }
          try {
            await sandbox.files.remove(`${directory}/${path}`);
            removed += 1;
          } catch (error) {
            const classified = classify(error);
            if (classified.code === "not_found") {
              removed += 1;
            } else {
              failed.push(path);
            }
          }
        }
        return failed.length > 0 ? { removed, failed } : { removed };
      });
    },

    async run(sandboxId, command: RuntimeCommandSpec) {
      return guard(async () => {
        const sandbox = await connection(sandboxId);
        const started = Date.now();
        try {
          const result = await sandbox.commands.run(commandLine(command), {
            cwd: command.cwd,
            timeoutMs: command.timeoutMs,
          });
          const outcome: RuntimeCommandOutcome = {
            exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
            stdout: bound(result.stdout),
            stderr: bound(result.stderr),
            durationMs: Date.now() - started,
          };
          return outcome;
        } catch (error) {
          /**
           * ⚠️ A NON-ZERO EXIT IS A RESULT, NOT A TRANSPORT FAILURE. The SDK
           * throws `CommandExitError` from `run()`; without this branch a
           * normal failing install would be classified as a provider error and
           * its output would be lost.
           */
          if (error instanceof CommandExitError) {
            return {
              exitCode: error.exitCode,
              stdout: bound(error.stdout),
              stderr: bound(error.stderr),
              durationMs: Date.now() - started,
            };
          }
          throw error;
        }
      });
    },

    async startBackground(sandboxId, command, logPath) {
      return guard(async () => {
        if (!logPath.startsWith("/") || logPath.includes("..")) {
          throw new Error("invalid log path");
        }
        const sandbox = await connection(sandboxId);
        /** The redirect target's directory must exist before the shell opens it. */
        const logDir = logPath.slice(0, logPath.lastIndexOf("/"));
        if (logDir) await sandbox.files.makeDir(logDir);
        const line = `${commandLine(command)} > ${quoteShellArg(logPath)} 2>&1`;
        const handle = (await sandbox.commands.run(line, {
          cwd: command.cwd,
          background: true,
          // 0 disables the per-command timeout; the sandbox lifetime bounds it.
          timeoutMs: 0,
        })) as CommandHandle;
        return { pid: handle.pid };
      });
    },

    async killProcess(sandboxId, pid) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        return sandbox.commands.kill(pid);
      });
    },

    async listProcesses(sandboxId) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        const processes = await sandbox.commands.list();
        return processes.slice(0, 100).map((process) => ({
          pid: process.pid,
          command: bound(`${process.cmd} ${(process.args ?? []).join(" ")}`).slice(0, 300),
        }));
      });
    },

    async readText(sandboxId, path, maxBytes) {
      return opGuard(async () => {
        if (!path.startsWith("/") || path.includes("..")) return null;
        const sandbox = await connection(sandboxId);
        if (!(await sandbox.files.exists(path))) return null;
        const text = await sandbox.files.read(path);
        if (typeof text !== "string") return null;
        const limit = Math.max(256, Math.min(maxBytes, 256 * 1024));
        return text.length > limit ? text.slice(text.length - limit) : text;
      });
    },

    async previewHost(sandboxId, port) {
      return opGuard(async () => {
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error("invalid port");
        }
        const sandbox = await connection(sandboxId);
        return sandbox.getHost(port);
      });
    },

    async denyEgress(sandboxId) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        await sandbox.updateNetwork({ denyOut: ["0.0.0.0/0"] });
      });
    },

    async setLifetime(sandboxId, timeoutMs) {
      return opGuard(async () => {
        const sandbox = await connection(sandboxId);
        await sandbox.setTimeout(Math.max(60_000, Math.min(timeoutMs, 86_400_000)));
      });
    },

    async destroy(sandboxId) {
      const killed = await opGuard(async () => {
        const sandbox = await connection(sandboxId);
        return sandbox.kill();
      });
      /**
       * ⚠️ EXPLICIT SUCCESS GUARD. This project compiles with
       * `strictNullChecks: false`, where a bare `.ok` check does not narrow the
       * provider result union, so the error branch is not visible to the checker.
       */
      if (isRuntimeProviderOk(killed)) {
        return {
          ok: true,
          value: killed.value ? ("deleted" as const) : ("absent" as const),
        };
      }
      const failure = killed as { ok: false; error: RuntimeProviderError };
      /** A sandbox the provider already dropped is a completed cleanup. */
      if (failure.error.code === "not_found") {
        return { ok: true, value: "absent" as const };
      }
      return { ok: false, error: failure.error };
    },
  };
}

export { isRuntimeProviderOk };
