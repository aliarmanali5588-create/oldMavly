/**
 * ═══ LIVE RUNTIME SANDBOX SERVICE ══════════════════════════════════════════
 *
 * One bounded lifecycle: authoritative files → isolated E2B sandbox → npm
 * install (no lifecycle scripts) → fixed Vite dev server → server-side readiness
 * → durable `ready`. Stop, expiry and cleanup are idempotent.
 *
 * ⚠️ THE SANDBOX IS NOT A SOURCE OF TRUTH. It is populated from
 * `project_files`; nothing it produces is ever written back to them. A failed
 * sandbox records a truthful failure and is destroyed; it does not change the
 * generation run, its checkpoints, its images or a credit settlement.
 *
 * ⚠️ NO GENERATED CODE RUNS ON A MAVLY HOST. Every command executes inside the
 * provider microVM, and the readiness request is an HTTPS request to the
 * provider's own preview host.
 *
 * ⚠️ DEPENDENCY INJECTION IS THE TEST SEAM. Routes pass the caller's Supabase
 * client; tests pass an in-memory store, a mocked provider and a fake probe.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { emitRuntimeSandboxEvent } from "@/lib/observability/events";
import { newTraceId } from "@/lib/observability/correlation";

import {
  isProjectInRuntimeCohort,
  runtimeSandboxConfig,
  runtimeProblemSummary,
  type RuntimeSandboxConfig,
} from "./config";
import {
  appendTerminalOutput,
  buildCommandFor,
  detectRuntimeProject,
  devServerCommandFor,
  installCommand,
  isReadyStatus,
  networkIsolationOf,
  previewHostMatchesPort,
  previewUrlFromProvider,
  readinessRedirectTarget,
  requiredSyncFilesFor,
  sanitizeTerminalOutput,
  type RuntimeCommand,
} from "./policy";
import {
  planProjectSync,
  sourceHashForFiles,
  syncMissingRequiredFiles,
  RUNTIME_DEV_LOG,
  RUNTIME_PROJECT_DIR,
  type SyncSourceFile,
} from "./paths";
import { runtimeStartBudgetMs, runtimeStartBudgetSeconds, isStaleStart } from "./start-budget";
import {
  MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
  decideRuntimeRecovery,
  isSchedulingFailureCode,
  readRuntimeRecoveryState,
  recoveryDiagnostics,
  stateAfterRuntimeAttempt,
  type RuntimeRecoveryDecision,
} from "./recovery";

/** Re-exported so callers keep one import; the implementation is pure. */
export { sourceHashForFiles };

/**
 * Recover the per-file hashes a previous materialization recorded. A missing or
 * malformed value simply means "unknown", which makes the next sync rewrite the
 * file instead of wrongly skipping it.
 */
function fileHashesFromDiagnostics(
  diagnostics: Record<string, unknown>,
): Record<string, string> {
  const raw = diagnostics.fileHashes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const hashes: Record<string, string> = {};
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) {
      hashes[path] = value;
    }
  }
  return hashes;
}
import {
  createRuntimeSandboxCleanupProvider,
  createRuntimeSandboxProvider,
} from "./provider";
import {
  claimRuntimeSandboxCleanupJobs,
  completeRuntimeSandboxCleanupJob,
  createSupabaseRuntimeStore,
  enqueueRuntimeSandboxCleanup,
  isRuntimeStoreFailure,
  recordRuntimeSandboxCleanup,
  retryRuntimeSandboxCleanupJob,
  type RuntimeSandboxStore,
  type RuntimeStoreResult,
} from "./store";
import {
  canTransitionRuntimeState,
  isActiveRuntimeState,
  isRuntimeProviderOk,
  runtimeCapabilityReasonMessage,
  type RuntimeCheck,
  type RuntimeFramework,
  type RuntimeProjectSupport,
  type RuntimeSandboxProvider,
  type RuntimeSandboxRecord,
  type RuntimeSandboxState,
  type RuntimeSandboxStatus,
  type RuntimeSandboxView,
} from "./types";
import { runtimeChecksFor } from "./evidence";

export type RuntimeFileLoader = (
  client: SupabaseClient,
  projectId: string,
) => Promise<RuntimeStoreResult<readonly SyncSourceFile[]>>;

export interface ReadinessProbeResult {
  status: number;
  /** Same-host provider redirects followed before the final answer. */
  redirects?: number;
}

export type ReadinessProbe = (url: string) => Promise<ReadinessProbeResult | null>;

export interface RuntimeServiceDeps {
  config?: RuntimeSandboxConfig;
  store?: RuntimeSandboxStore;
  provider?: RuntimeSandboxProvider | null;
  cleanupClient?: SupabaseClient | null;
  /**
   * Server-role client for lifecycle writes only (migration 64). Never used for
   * an owner read or for an owner start/stop RPC.
   */
  lifecycleClient?: SupabaseClient | null;
  ownerUserId?: string | null;
  loader?: RuntimeFileLoader;
  probe?: ReadinessProbe;
  now?: () => number;
  /** Test seam for the readiness poll interval. */
  pollIntervalMs?: number;
  /** Server-generated correlation id carried by every event. */
  traceId?: string | null;
  /**
   * The request's abort signal. A client disconnect stops Mavly from starting
   * more provider work; it does NOT leave an orphan, because cleanup is durable.
   */
  signal?: AbortSignal | null;
  /** Absolute epoch-ms deadline for this request's provider work. */
  deadlineAt?: number | null;
}

export type RuntimeFailureCode =
  | "RUNTIME_SANDBOX_NOT_CONFIGURED"
  | "RUNTIME_SANDBOX_UNSUPPORTED"
  | "RUNTIME_SANDBOX_BUSY"
  | "RUNTIME_SANDBOX_QUOTA"
  | "RUNTIME_SANDBOX_RATE_LIMITED"
  | "RUNTIME_PLATFORM_CAPACITY"
  | "RUNTIME_SANDBOX_FAILED"
  | "RUNTIME_CLEANUP_PENDING"
  | "MIGRATION_REQUIRED"
  | "FORBIDDEN";

export interface RuntimeStartOutcome {
  ok: boolean;
  code: RuntimeFailureCode | null;
  message: string | null;
  /**
   * `waiting` means the server accepted the request and will not act yet (an
   * attempt is in flight, a cleanup is pending, or automatic recovery is
   * backing off). It is NOT an error: the caller should ask again after
   * `retryAfterMs`.
   */
  outcome:
    | "started"
    | "reused"
    | "synced"
    | "busy"
    | "waiting"
    | "stopped"
    | "already_stopped"
    | "failed";
  /** Suggested wait before asking again; `null`/absent when not applicable. */
  retryAfterMs?: number | null;
  status: RuntimeSandboxStatus | null;
}

async function defaultFileLoader(
  client: SupabaseClient,
  projectId: string,
): Promise<RuntimeStoreResult<readonly SyncSourceFile[]>> {
  const { listFiles } = await import("@/lib/mavly/store");
  const files = await listFiles(projectId, client);
  if (files.ok === false) {
    return { ok: false, error: files.error, code: files.code };
  }
  return {
    ok: true,
    data: files.data.map((file) => ({ path: file.path, content: file.content })),
  };
}

/**
 * ═══ READINESS PROBE (M6) ═══════════════════════════════════════════════════
 *
 * A provider may answer with a same-host redirect (e.g. `/` → `/index.html`).
 * Blindly refusing every redirect turns a healthy app into a false failure, and
 * blindly following one lets a provider redirect the probe off-host. Mavly
 * follows at most three hops, revalidating each destination as an exact
 * `https://<label>.e2b.app` host on the SAME hostname. Anything else ends the
 * probe without a request to the new location.
 */
const MAX_READINESS_REDIRECTS = 3;

async function defaultProbe(url: string): Promise<ReadinessProbeResult | null> {
  let current = url;
  let redirects = 0;
  try {
    for (;;) {
      const response = await fetch(current, {
        method: "GET",
        // Redirects are handled explicitly so each hop can be validated.
        redirect: "manual",
        cache: "no-store",
        headers: { accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status >= 300 && response.status < 400) {
        if (redirects >= MAX_READINESS_REDIRECTS) return { status: response.status, redirects };
        const next = readinessRedirectTarget(current, response.headers.get("location"));
        if (!next) return { status: response.status, redirects };
        redirects += 1;
        current = next;
        continue;
      }
      return { status: response.status, redirects };
    }
  } catch {
    return null;
  }
}

function toView(record: RuntimeSandboxRecord): RuntimeSandboxView {
  return {
    id: record.id,
    state: record.state,
    framework: record.framework,
    port: record.port,
    previewUrl: record.previewUrl,
    failureCode: record.failureCode,
    failureReason: record.failureReason,
    logs: record.logs,
    checks: runtimeChecksFor(record),
    networkIsolation: networkIsolationOf(record.diagnostics),
    installMs: record.installMs,
    startupMs: record.startupMs,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastActivityAt: record.lastActivityAt,
    expiresAt: record.expiresAt,
  };
}

/**
 * Stable fingerprint of the provider runtime configuration. A sandbox created
 * with an older template or start configuration must not be reused merely
 * because the project's source hash is unchanged. It lives in the existing
 * diagnostics object, so no migration is needed. Rows without a fingerprint
 * predate this check and are treated as compatible.
 */
export function runtimeFingerprint(config: RuntimeSandboxConfig): string {
  return createHash("sha256")
    .update([
      "e2b",
      config.template,
      config.port,
      config.maxLifetimeSeconds,
      config.idleSeconds,
    ].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

function runtimeFingerprintCompatible(
  record: RuntimeSandboxRecord | null,
  fingerprint: string,
): boolean {
  const stored = record?.diagnostics?.runtimeFingerprint;
  return typeof stored !== "string" || stored === fingerprint;
}

export function runtimeSessionView(record: RuntimeSandboxRecord | null): RuntimeSandboxView | null {
  return record ? toView(record) : null;
}

function capabilityOf(input: {
  config: RuntimeSandboxConfig;
  projectId: string;
  projectType: "website" | "android" | null;
  schemaVersion: number | null;
}): RuntimeSandboxStatus["capability"] {
  const unavailable = (reason: string, provider: "e2b" | null = null) => ({
    available: false,
    reason,
    message: runtimeCapabilityReasonMessage(reason),
    provider,
    framework: null,
  });

  if (input.projectType === "android") return unavailable("unsupported_project_type");
  if (!input.config.requested) return unavailable("disabled");
  if (!input.config.ready) {
    return {
      available: false,
      reason: "misconfigured",
      message: runtimeProblemSummary(input.config),
      provider: null,
      framework: null,
    };
  }
  if (!isProjectInRuntimeCohort(input.projectId, input.config)) {
    return unavailable("project_not_enabled", "e2b");
  }
  if (input.schemaVersion === null || input.schemaVersion < 64) {
    return unavailable("migration_required", "e2b");
  }
  return {
    available: true,
    reason: null,
    message: null,
    provider: "e2b",
    framework: "react_vite",
  };
}

interface ServiceContext {
  client: SupabaseClient;
  projectId: string;
  config: RuntimeSandboxConfig;
  store: RuntimeSandboxStore;
  provider: RuntimeSandboxProvider | null;
  cleanupClient: SupabaseClient | null;
  ownerUserId: string | null;
  loadFiles: RuntimeFileLoader;
  probe: ReadinessProbe;
  now: () => number;
  pollIntervalMs: number;
  traceId: string;
  signal: AbortSignal | null;
  deadlineAt: number | null;
}

async function contextFor(
  input: { client: SupabaseClient; projectId: string },
  deps: RuntimeServiceDeps,
): Promise<ServiceContext> {
  const config = deps.config ?? runtimeSandboxConfig();
  const provider =
    deps.provider !== undefined
      ? deps.provider
      : await createRuntimeSandboxProvider(config);
  return {
    client: input.client,
    projectId: input.projectId,
    config,
    store:
      deps.store ??
      createSupabaseRuntimeStore(input.client, deps.lifecycleClient ?? input.client),
    provider,
    cleanupClient: deps.cleanupClient ?? null,
    ownerUserId: deps.ownerUserId ?? null,
    loadFiles: deps.loader ?? defaultFileLoader,
    probe: deps.probe ?? defaultProbe,
    now: deps.now ?? (() => Date.now()),
    pollIntervalMs: deps.pollIntervalMs ?? 1_000,
    traceId: deps.traceId ?? newTraceId(),
    signal: deps.signal ?? null,
    deadlineAt: deps.deadlineAt ?? null,
  };
}

/**
 * Emit one runtime event with the request correlation id. Callers must not
 * repeat `traceId`; this is the only place it is attached.
 */
function emit(
  ctx: ServiceContext,
  event: Parameters<typeof emitRuntimeSandboxEvent>[0],
  fields: Omit<Parameters<typeof emitRuntimeSandboxEvent>[1], "traceId"> = {},
): void {
  emitRuntimeSandboxEvent(event, { ...fields, traceId: ctx.traceId });
}

/**
 * The event allowlist accepts only `[A-Za-z0-9._:-]` in `reason`. Failure codes
 * are already stable safe tokens, so they survive serialization; a human sentence
 * does not. Never pass a raw provider message here.
 */
function safeEventReason(failureCode: string): string {
  return /^[A-Za-z0-9._:-]{1,80}$/.test(failureCode) ? failureCode : "startup_failed";
}

/** True only when the caller's request was aborted (disconnect or deadline). */
function interrupted(ctx: ServiceContext): boolean {
  if (ctx.signal?.aborted) return true;
  return ctx.deadlineAt !== null && ctx.now() >= ctx.deadlineAt;
}

/**
 * Stop before the next provider mutation. An interrupted request is reported as
 * a failure, but any provider sandbox it already created stays reachable through
 * the durable cleanup outbox; the request path never punishes the user.
 */
function abortIfInterrupted(ctx: ServiceContext): boolean {
  if (!interrupted(ctx)) return false;
  emit(ctx, "sandbox.unavailable", {
    projectId: ctx.projectId,
    status: "interrupted",
    reason: ctx.signal?.aborted ? "client_aborted" : "deadline",
    interrupted: true,
  });
  return true;
}

function failure(
  code: RuntimeFailureCode,
  message: string,
  status: RuntimeSandboxStatus | null = null,
  outcome: RuntimeStartOutcome["outcome"] = "failed",
): RuntimeStartOutcome {
  return { ok: false, code, message, outcome, status };
}

async function persistFailure(
  ctx: ServiceContext,
  record: RuntimeSandboxRecord,
  failureCode: string,
  reason: string,
  logs: string,
  diagnostics: Record<string, unknown> = {},
): Promise<RuntimeSandboxRecord | null> {
  const updated = await ctx.store.update({
    id: record.id,
    state: "failed",
    failureCode,
    failureReason: reason.slice(0, 300),
    logs: sanitizeTerminalOutput(logs),
    diagnostics: {
      ...record.diagnostics,
      ...diagnostics,
      ...(record.sandboxId ? { cleanupIncomplete: true } : {}),
      failedAt: new Date(ctx.now()).toISOString(),
    },
  });

  let cleanupJobId: string | null = null;
  if (record.sandboxId && ctx.provider) {
    const queued = await (ctx.store.enqueueCleanup
      ? ctx.store.enqueueCleanup(record.id)
      : enqueueRuntimeSandboxCleanup(ctx.client, record.id));
    if (isRuntimeStoreFailure(queued)) {
      emit(ctx, "sandbox.cleanup.pending", {
        projectId: ctx.projectId,
        runtimeSandboxId: record.id,
        status: "pending",
        reason: "failed_start_enqueue",
      });
    } else {
      cleanupJobId = queued.data?.id ?? null;
    }

    const destroyed = await ctx.provider.destroy(record.sandboxId);
    if (isRuntimeProviderOk(destroyed) && cleanupJobId && ctx.cleanupClient) {
      const completed = await completeRuntimeSandboxCleanupJob(ctx.cleanupClient, {
        id: cleanupJobId,
        ownerUserId: ctx.ownerUserId,
      });
      if (isRuntimeStoreFailure(completed) || !completed.data) {
        emit(ctx, "sandbox.cleanup.pending", {
          projectId: ctx.projectId,
          runtimeSandboxId: record.id,
          status: "pending",
          reason: "confirmed_cleanup_finalize",
        });
      }
    } else if (!isRuntimeProviderOk(destroyed)) {
      emit(ctx, "sandbox.cleanup.pending", {
        projectId: ctx.projectId,
        runtimeSandboxId: record.id,
        status: "pending",
        errorClass: destroyed.error.code,
        reason: "failed_start_provider_destroy",
      });
    }
  }

  emit(ctx, "sandbox.start_failed", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "failed",
    stage: record.state,
    errorClass: failureCode,
    // `reason` is an allowlisted safe-token field: a prose sentence is dropped
    // by the event sanitizer. The durable failureReason keeps the full text.
    reason: safeEventReason(failureCode),
    runtimePort: ctx.config.port,
    healthHttpStatus: typeof diagnostics.healthHttpStatus === "number" ? diagnostics.healthHttpStatus : null,
    redirects: typeof diagnostics.redirects === "number" ? diagnostics.redirects : null,
    commandMs: typeof diagnostics.commandMs === "number" ? diagnostics.commandMs : null,
    remainingBudgetMs:
      typeof diagnostics.remainingBudgetMs === "number" ? diagnostics.remainingBudgetMs : null,
  });

  return isRuntimeStoreFailure(updated) ? record : updated.data;
}

async function transition(
  ctx: ServiceContext,
  record: RuntimeSandboxRecord,
  state: RuntimeSandboxState,
): Promise<RuntimeSandboxRecord | null> {
  if (!canTransitionRuntimeState(record.state, state)) {
    console.warn(
      `[runtime-sandbox] refused transition ${record.state} -> ${state} for ${record.id}`,
    );
    return null;
  }
  const updated = await ctx.store.update({ id: record.id, state });
  return isRuntimeStoreFailure(updated) ? null : updated.data;
}

function devPidOf(record: RuntimeSandboxRecord): number | null {
  const value = record.diagnostics.devPid;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

async function runCommand(
  ctx: ServiceContext,
  record: RuntimeSandboxRecord,
  command: RuntimeCommand,
  timeoutMs: number,
): Promise<{
  exitCode: number | null;
  logs: string;
  /** The provider reported a timeout, not a normal non-zero exit. */
  timedOut: boolean;
  /** The command never produced an exit status at all. */
  providerError: boolean;
} | null> {
  if (!record.sandboxId || !ctx.provider) return null;
  const result = await ctx.provider.run(record.sandboxId, {
    ...command,
    timeoutMs,
  });
  if (!isRuntimeProviderOk(result)) {
    emit(ctx, "sandbox.command.failed", {
      projectId: ctx.projectId,
      runtimeSandboxId: record.id,
      status: "failed",
      errorClass: result.error.code,
      reason: "provider_command_failed",
    });
    return {
      exitCode: null,
      logs: `The provider could not run ${command.command}: ${result.error.message}`,
      timedOut: result.error.code === "timeout",
      providerError: true,
    };
  }
  const logs = sanitizeTerminalOutput(`${result.value.stdout}\n${result.value.stderr}`);
  emit(ctx,
    result.value.exitCode === 0 ? "sandbox.install.completed" : "sandbox.command.failed",
    {
      projectId: ctx.projectId,
      runtimeSandboxId: record.id,
      status: result.value.exitCode === 0 ? "completed" : "failed",
      commandMs: result.value.durationMs,
      exitCode: result.value.exitCode ?? -1,
    },
  );
  return {
    exitCode: result.value.exitCode,
    logs,
    timedOut: false,
    providerError: false,
  };
}

async function refreshStoredLogs(
  ctx: ServiceContext,
  record: RuntimeSandboxRecord,
  extra = "",
): Promise<string> {
  let text = extra;
  if (record.sandboxId && ctx.provider) {
    const read = await ctx.provider.readText(record.sandboxId, RUNTIME_DEV_LOG, 32_768);
    if (isRuntimeProviderOk(read) && read.value) text = `${text}\n${read.value}`;
  }
  return sanitizeTerminalOutput(text);
}

/**
 * ═══ STALE-PATH REMOVAL (M7) ════════════════════════════════════════════════
 *
 * The provider's `removeFiles` used to swallow every failure, so a stale file
 * could remain in the sandbox while Mavly recorded a successful sync. Failures
 * are now named. A failure on a REQUIRED path is a sync failure (a previous
 * version of that file is still there and the dev server would serve it); any
 * other failure is recorded as bounded diagnostics and does not invent success.
 */
async function removeStalePaths(
  ctx: ServiceContext,
  record: RuntimeSandboxRecord,
  removed: readonly string[],
  required: readonly string[],
): Promise<{ failed: string[]; requiredFailed: string[] }> {
  if (removed.length === 0 || !record.sandboxId || !ctx.provider) {
    return { failed: [], requiredFailed: [] };
  }
  const result = await ctx.provider.removeFiles(
    record.sandboxId,
    RUNTIME_PROJECT_DIR,
    removed,
  );
  if (isRuntimeProviderOk(result)) {
    const failed = (result.value.failed ?? []).slice(0, 40);
    return {
      failed,
      requiredFailed: failed.filter((path) => required.includes(path)),
    };
  }
  // An unsupported provider operation is reported for every path rather than
  // pretending the stale files are gone.
  return { failed: removed.slice(0, 40), requiredFailed: [] };
}

/**
 * GET status. It never creates a sandbox. An active row whose provider sandbox
 * is gone (provider expiry) is reconciled to `expired` here, so the workspace
 * cannot keep showing a dead preview as live.
 */
export async function getRuntimeSandboxStatus(input: {
  client: SupabaseClient;
  projectId: string;
  projectType: "website" | "android" | null;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeSandboxStatus> {
  const ctx = await contextFor(input, input.deps ?? {});
  const config = ctx.config;

  let schemaVersion: number | null = null;
  if (config.requested) {
    schemaVersion = await ctx.store.schemaVersion();
  }
  const capability = capabilityOf({
    config,
    projectId: ctx.projectId,
    projectType: input.projectType,
    schemaVersion,
  });

  let support: RuntimeProjectSupport = {
    supported: false,
    framework: null,
    reason: null,
    detail: null,
    entryHtml: null,
    hasLockfile: false,
    lockfileStale: false,
    hasViteConfig: false,
    scriptWarnings: [],
  };
  /**
   * The exact source state this read observed. It is used only to decide whether
   * a terminal session's automatic-recovery budget still belongs to the current
   * code; it is never returned to the browser.
   */
  let sourceHash: string | null = null;
  if (input.projectType !== "android" && (capability.available || config.requested)) {
    const files = await ctx.loadFiles(ctx.client, ctx.projectId);
    if (!isRuntimeStoreFailure(files)) {
      support = detectRuntimeProject(files.data);
      sourceHash = sourceHashForFiles(files.data);
    } else {
      support = {
        ...support,
        detail: "Mavly could not read this project's saved files.",
      };
    }
  }

  let record: RuntimeSandboxRecord | null = null;
  if (capability.available || config.requested) {
    const latest = await ctx.store.latest(ctx.projectId);
    if (isRuntimeStoreFailure(latest) && latest.code === "MIGRATION_REQUIRED") {
      return {
        capability: {
          ...capability,
          available: false,
          reason: "migration_required",
          message: runtimeCapabilityReasonMessage("migration_required"),
          provider: "e2b",
        },
        support: {
          supported: support.supported,
          reason: support.reason,
          detail: support.detail,
        },
        session: null,
        pending: false,
        autoRecovery: null,
      };
    }
    if (!isRuntimeStoreFailure(latest)) record = latest.data;
  }

  let providerHealth: RuntimeSandboxStatus["providerHealth"] = null;
  if (record && isActiveRuntimeState(record.state)) {
    if (record.state === "stopping") {
      /**
       * ═══ L6: A PENDING STOP BELONGS TO THE CLEANUP OUTBOX ═════════════════
       *
       * `stopping → expired` is not a legal transition, and the lifetime sweep
       * deliberately ignores `stopping`. A read must not finalize a stop on its
       * own either: only confirmed provider termination may move it to
       * `stopped`. The read is limited to making sure the outbox still has the
       * job (idempotent), so a lost enqueue cannot strand the sandbox.
       */
      if (record.sandboxId) {
        const queued = await (ctx.store.enqueueCleanup
          ? ctx.store.enqueueCleanup(record.id)
          : enqueueRuntimeSandboxCleanup(ctx.client, record.id));
        if (isRuntimeStoreFailure(queued)) {
          emit(ctx, "sandbox.cleanup.pending", {
            projectId: ctx.projectId,
            runtimeSandboxId: record.id,
            status: "pending",
            reason: "stop_enqueue",
          });
        }
      }
    } else {
      const expired = record.expiresAt ? Date.parse(record.expiresAt) <= ctx.now() : false;
      if (expired) {
        const finalized = await ctx.store.update({
          id: record.id,
          state: "expired",
          failureCode: record.failureCode ?? "EXPIRED",
          failureReason: record.failureReason ?? "The sandbox reached its lifetime limit.",
          ...(record.sandboxId
            ? {
                diagnostics: {
                  ...record.diagnostics,
                  cleanupIncomplete: true,
                },
              }
            : {}),
        });
        if (!isRuntimeStoreFailure(finalized)) record = finalized.data;
        if (record.sandboxId) {
          const queued = await (ctx.store.enqueueCleanup
            ? ctx.store.enqueueCleanup(record.id)
            : enqueueRuntimeSandboxCleanup(ctx.client, record.id));
          if (isRuntimeStoreFailure(queued)) {
            emit(ctx, "sandbox.cleanup.pending", {
              projectId: ctx.projectId,
              runtimeSandboxId: record.id,
              status: "pending",
              reason: "expired_enqueue",
            });
          }
        }
        emit(ctx, "sandbox.expired", {
          projectId: ctx.projectId,
          runtimeSandboxId: record.id,
          status: "expired",
          reason: "lifetime",
        });
      } else if (record.sandboxId && ctx.provider) {
        const running = await ctx.provider.isRunning(record.sandboxId);
        /**
         * A provider `not_found` is expired, not "unknown". Otherwise the
         * workspace would keep offering a ready preview whose sandbox is gone.
         * Any OTHER provider error (timeout, rate limit, 5xx, network) is a
         * transient outage: the row is preserved and reported as unhealthy, never
         * destroyed by a read.
         */
        const gone = isRuntimeProviderOk(running)
          ? running.value === false
          : running.error.code === "not_found";
        if (isRuntimeProviderOk(running)) {
          providerHealth = { reachable: true, errorClass: null };
        } else {
          providerHealth = {
            reachable: false,
            errorClass: running.error.code,
          };
          if (!gone) {
            emit(ctx, "sandbox.provider_unreachable", {
              projectId: ctx.projectId,
              runtimeSandboxId: record.id,
              status: "unknown",
              errorClass: running.error.code,
            });
          }
        }
        if (gone) {
          const finalized = await ctx.store.update({
            id: record.id,
            state: "expired",
            failureCode: "PROVIDER_EXPIRED",
            failureReason: "The provider sandbox is no longer running.",
          });
          if (!isRuntimeStoreFailure(finalized)) record = finalized.data;
          if (record.sandboxId) {
            const queued = await (ctx.store.enqueueCleanup
              ? ctx.store.enqueueCleanup(record.id)
              : enqueueRuntimeSandboxCleanup(ctx.client, record.id));
            if (isRuntimeStoreFailure(queued)) {
              emit(ctx, "sandbox.cleanup.pending", {
                projectId: ctx.projectId,
                runtimeSandboxId: record.id,
                status: "pending",
                reason: "provider_expired_enqueue",
              });
            }
          }
          emit(ctx, "sandbox.expired", {
            projectId: ctx.projectId,
            runtimeSandboxId: record.id,
            status: "expired",
            reason: "provider",
          });
        }
      }
    }
  }

  /**
   * ═══ AUTOMATIC RECOVERY VIEW ═════════════════════════════════════════════
   *
   * The workspace no longer offers a Start button, so a read must tell it
   * whether the backend still intends to bring the preview back (`scheduled` /
   * `waiting`) or has stopped trying (`exhausted`). This read never starts or
   * retries anything; it only reports the pure decision for the current source.
   */
  let autoRecovery: RuntimeSandboxStatus["autoRecovery"] = null;
  if (
    record &&
    sourceHash &&
    (record.state === "failed" || record.state === "expired" || record.state === "stopped")
  ) {
    const decision = decideRuntimeRecovery({ record, sourceHash, nowMs: ctx.now() });
    autoRecovery = autoRecoveryView(decision);
  }

  return {
    capability: {
      ...capability,
      framework: support.supported ? support.framework : capability.framework,
    },
    support: {
      supported: support.supported,
      reason: support.reason,
      detail: support.detail,
    },
    session: record ? toView(record) : null,
    pending: !!record && isActiveRuntimeState(record.state) && record.state !== "ready",
    autoRecovery,
    providerHealth,
  };
}

/** Project a pure recovery decision into the client-safe, provider-free view. */
function autoRecoveryView(
  decision: RuntimeRecoveryDecision,
): NonNullable<RuntimeSandboxStatus["autoRecovery"]> {
  return {
    status:
      decision.action === "exhausted"
        ? "exhausted"
        : decision.action === "wait"
          ? "waiting"
          : "scheduled",
    attempt: decision.attempts,
    maxAttempts: decision.maxAttempts,
    retryAfterMs: decision.retryAfterMs,
    reason: decision.reason,
    message: decision.message,
  };
}

/**
 * Start or reconnect. A ready session with the same source hash is REUSED; it
 * never creates a second sandbox or re-runs install. Concurrent requests are
 * serialized by the database's advisory lock plus the partial unique index.
 */
export async function startRuntimeSandbox(input: {
  client: SupabaseClient;
  projectId: string;
  runId?: string | null;
  projectType: "website" | "android" | null;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeStartOutcome> {
  const ctx = await contextFor(input, input.deps ?? {});

  const status = await getRuntimeSandboxStatus({
    client: input.client,
    projectId: input.projectId,
    projectType: input.projectType,
    deps: {
      config: ctx.config,
      store: ctx.store,
      provider: ctx.provider,
      loader: ctx.loadFiles,
      probe: ctx.probe,
      now: ctx.now,
      pollIntervalMs: ctx.pollIntervalMs,
      traceId: ctx.traceId,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
    },
  });
  if (!status.capability.available) {
    const code: RuntimeFailureCode =
      status.capability.reason === "migration_required"
        ? "MIGRATION_REQUIRED"
        : "RUNTIME_SANDBOX_NOT_CONFIGURED";
    return failure(code, status.capability.message ?? "Live runtime previews are unavailable.", status, "failed");
  }
  if (!status.support.supported) {
    return failure(
      "RUNTIME_SANDBOX_UNSUPPORTED",
      status.support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects.",
      status,
      "failed",
    );
  }
  if (!ctx.provider) {
    return failure(
      "RUNTIME_SANDBOX_NOT_CONFIGURED",
      "The runtime provider is not configured.",
      status,
      "failed",
    );
  }

  const files = await ctx.loadFiles(ctx.client, input.projectId);
  if (files.ok === false) {
    return failure("RUNTIME_SANDBOX_FAILED", files.error, status, "failed");
  }
  const support = detectRuntimeProject(files.data);
  if (!support.supported) {
    return failure(
      "RUNTIME_SANDBOX_UNSUPPORTED",
      support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects.",
      status,
      "failed",
    );
  }
  const sourceHash = sourceHashForFiles(files.data);
  const existing = status.session
    ? await ctx.store.latest(input.projectId)
    : null;
  const activeRecord = existing && existing.ok === true ? existing.data : null;

  if (activeRecord && isActiveRuntimeState(activeRecord.state)) {
    if (
      activeRecord.state === "ready" &&
      activeRecord.sourceHash === sourceHash &&
      runtimeFingerprintCompatible(activeRecord, runtimeFingerprint(ctx.config)) &&
      activeRecord.previewUrl
    ) {
      /** Reuse must also renew the provider lifetime, not only the DB expiry. */
      if (activeRecord.sandboxId) {
        await ctx.provider.setLifetime(
          activeRecord.sandboxId,
          ctx.config.maxLifetimeSeconds * 1000,
        );
      }
      const touched = await ctx.store.update({
        id: activeRecord.id,
        extendSeconds: ctx.config.idleSeconds,
      });
      return {
        ok: true,
        code: null,
        message: null,
        outcome: "reused",
        status: {
          ...status,
          session: touched.ok === true ? toView(touched.data) : status.session,
          pending: false,
        },
      };
    }
    /**
     * ═══ STALE-START DETECTION (H2) ═════════════════════════════════════════
     *
     * The threshold is DERIVED from the configured create + install + startup
     * budgets plus provider latency and a safety margin — never a hard-coded
     * three minutes, which could abandon a healthy slow install. Progress is
     * measured from `updatedAt` (the durable heartbeat each stage writes), and a
     * second read must confirm the row did not move before it is abandoned.
     *
     * A `stopping` row is never a stale start: the cleanup outbox owns its final
     * state, and abandon-on-top would race the provider deletion.
     */
    if (activeRecord.state === "stopping") {
      return failure(
        "RUNTIME_CLEANUP_PENDING",
        "The previous live sandbox is still being terminated. Start it again once cleanup is confirmed.",
        { ...status, pending: true },
        "busy",
      );
    }
    const budgetMs = runtimeStartBudgetMs({
      createTimeoutMs: ctx.config.createTimeoutMs,
      installTimeoutMs: ctx.config.installTimeoutMs,
      startupTimeoutMs: ctx.config.startupTimeoutMs,
    });
    const maybeStale = isStaleStart(
      activeRecord.updatedAt || activeRecord.createdAt,
      ctx.now(),
      budgetMs,
    );
    if (maybeStale) {
      // Re-read: another request may have recorded progress between our read
      // and this decision. Only a row that is STILL stale is abandoned.
      const reread = await ctx.store.latest(input.projectId);
      const current = reread.ok === true ? reread.data : null;
      if (
        !current ||
        current.id !== activeRecord.id ||
        !isStaleStart(current.updatedAt || current.createdAt, ctx.now(), budgetMs)
      ) {
        return failure(
          "RUNTIME_SANDBOX_BUSY",
          "A live sandbox is already being prepared for this project.",
          { ...status, pending: true },
          "busy",
        );
      }
      emit(ctx, "sandbox.stale_recovered", {
        projectId: ctx.projectId,
        runtimeSandboxId: current.id,
        status: "failed",
        reason: "stale_start",
        staleSeconds: Math.max(
          0,
          Math.round(
            (ctx.now() - (Date.parse(current.updatedAt || current.createdAt) || ctx.now())) / 1000,
          ),
        ),
      });
      await persistFailure(
        ctx,
        current,
        "STALE_START",
        "The previous sandbox start did not record progress and was abandoned.",
        "",
      );
    } else {
      return failure(
        "RUNTIME_SANDBOX_BUSY",
        "A live sandbox is already being prepared for this project.",
        { ...status, pending: true },
        "busy",
      );
    }
  }

  if (abortIfInterrupted(ctx)) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The request ended before the live preview could be started.",
      { ...status, pending: false },
    );
  }

  const begun = await ctx.store.begin({
    projectId: input.projectId,
    runId: input.runId ?? null,
    provider: "e2b",
    framework: support.framework ?? "react_vite",
    sourceHash,
    maxLifetimeSeconds: ctx.config.maxLifetimeSeconds,
    maxActivePerUser: ctx.config.maxActivePerUser,
    maxActiveGlobal: ctx.config.maxActiveGlobal,
    creationsPerWindow: ctx.config.creationsPerWindow,
    creationWindowSeconds: ctx.config.creationWindowSeconds,
  });
  if (begun.ok === false) {
    const code: RuntimeFailureCode =
      begun.code === "MIGRATION_REQUIRED"
        ? "MIGRATION_REQUIRED"
        : begun.code === "RUNTIME_SANDBOX_QUOTA" ||
            begun.code === "RUNTIME_SANDBOX_RATE_LIMITED" ||
            begun.code === "RUNTIME_PLATFORM_CAPACITY"
          ? begun.code
          : begun.code === "FORBIDDEN"
            ? "FORBIDDEN"
            : "RUNTIME_SANDBOX_FAILED";
    const outcome: RuntimeStartOutcome["outcome"] =
      code === "RUNTIME_SANDBOX_QUOTA" ||
      code === "RUNTIME_SANDBOX_RATE_LIMITED" ||
      code === "RUNTIME_PLATFORM_CAPACITY"
        ? "busy"
        : "failed";
    return failure(code, begun.error, status, outcome);
  }
  if (!begun.data.created) {
    const current = begun.data.record;
    const reuse =
      current.state === "ready" &&
      current.sourceHash === sourceHash &&
      !!current.previewUrl;
    return {
      ok: reuse,
      code: reuse ? null : "RUNTIME_SANDBOX_BUSY",
      message: reuse ? null : "A live sandbox is already being prepared for this project.",
      outcome: reuse ? "reused" : "busy",
      status: {
        ...status,
        session: toView(current),
        pending: !reuse && isActiveRuntimeState(current.state),
      },
    };
  }

  let record = begun.data.record;
  emit(ctx, "sandbox.created", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "created",
    provider: "e2b",
  });

  if (abortIfInterrupted(ctx)) {
    await persistFailure(
      ctx,
      record,
      "REQUEST_ABORTED",
      "The request ended before the provider sandbox was created.",
      "",
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The request ended before the provider sandbox was created.",
      { ...status, pending: false },
    );
  }

  /**
   * A per-record key makes a timed-out create safe to reconcile. The key is a
   * lowercase UUID-derived string, valid for E2B's Idempotency-Key header, and
   * is never a credential or a user-supplied value.
   */
  const creationKey = `mavly-${record.id.toLowerCase().replace(/[^a-z0-9-]/g, "")}`;
  const creationMetadata = {
    mavly: "runtime-preview",
    purpose: "preview",
    "mavly-record": record.id,
    "mavly-project": ctx.projectId,
    "mavly-create-key": creationKey,
  };
  const created = await ctx.provider.create({
    template: ctx.config.template,
    /**
     * This is the PROVIDER SANDBOX LIFETIME, not the create-call deadline. The
     * adapter bounds the create API call separately from `createTimeoutMs`, so a
     * 120 s create budget can never make the sandbox expire during install.
     */
    timeoutMs: ctx.config.maxLifetimeSeconds * 1000,
    metadata: creationMetadata,
    idempotencyKey: creationKey,
    adoptionMetadata: creationMetadata,
    createTimeoutMs: ctx.config.createTimeoutMs,
  });
  if (!isRuntimeProviderOk(created)) {
    const failed = await persistFailure(
      ctx,
      record,
      created.error.code === "rate_limited" ? "PROVIDER_RATE_LIMITED" : "PROVIDER_CREATE_FAILED",
      created.error.message,
      "",
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The isolated runtime could not be created.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }
  record = { ...record, sandboxId: created.value.sandboxId };

  /**
   * Persist the provider reference immediately. A crash before the next stage
   * must leave a row the expiry sweep can find, instead of an orphan sandbox
   * nothing can delete.
   */
  const bridged = await ctx.store.update({
    id: record.id,
    sandboxId: record.sandboxId,
    extendSeconds: 60,
  });
  if (isRuntimeStoreFailure(bridged)) {
    const cleanup = ctx.cleanupClient && ctx.ownerUserId
      ? await recordRuntimeSandboxCleanup(ctx.cleanupClient, {
          runtimeSandboxId: record.id,
          sandboxId: record.sandboxId,
          projectId: ctx.projectId,
          ownerUserId: ctx.ownerUserId,
          reason: "start_failed",
        })
      : null;
    if (cleanup && isRuntimeStoreFailure(cleanup)) {
      console.warn("[runtime-sandbox] could not persist cleanup after sandbox creation");
    }
    const destroyed = await ctx.provider.destroy(record.sandboxId);
    if (
      isRuntimeProviderOk(destroyed) &&
      cleanup &&
      cleanup.ok === true &&
      ctx.cleanupClient &&
      ctx.ownerUserId
    ) {
      const completed = await completeRuntimeSandboxCleanupJob(ctx.cleanupClient, {
        id: cleanup.data.id,
        ownerUserId: ctx.ownerUserId,
      });
      if (isRuntimeStoreFailure(completed) || !completed.data) {
        console.warn("[runtime-sandbox] created sandbox cleanup remains pending");
      }
    } else if (!isRuntimeProviderOk(destroyed)) {
      console.warn("[runtime-sandbox] created sandbox cleanup remains pending");
    }
    return failure("RUNTIME_SANDBOX_FAILED", bridged.error, status);
  }

  const syncing = await transition(ctx, record, "syncing");
  if (!syncing) {
    await persistFailure(ctx, record, "STATE_REJECTED", "The sandbox could not enter syncing.", "");
    return failure("RUNTIME_SANDBOX_FAILED", "The sandbox lifecycle was rejected.", status);
  }
  record = { ...syncing, sandboxId: created.value.sandboxId };

  const plan = planProjectSync(files.data, {
    maxFiles: ctx.config.maxFiles,
    maxFileBytes: ctx.config.maxFileBytes,
    maxTotalBytes: ctx.config.maxTotalBytes,
  }, record.syncedPaths);
  const requiredFiles = requiredSyncFilesFor(support.framework ?? "react_vite");
  const missing = syncMissingRequiredFiles(plan, requiredFiles);
  if (missing.length > 0) {
    const failed = await persistFailure(
      ctx,
      record,
      "SYNC_INCOMPLETE",
      `These required files could not be materialized: ${missing.join(", ")}.`,
      "",
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      `The runtime is missing ${missing.join(", ")}.`,
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }

  if (plan.files.length > 0) {
    const written = await ctx.provider.writeFiles(
      record.sandboxId as string,
      RUNTIME_PROJECT_DIR,
      plan.files,
    );
    if (!isRuntimeProviderOk(written)) {
      const failed = await persistFailure(
        ctx,
        record,
        "SYNC_FAILED",
        written.error.message,
        "",
      );
      return failure(
        "RUNTIME_SANDBOX_FAILED",
        "The project files could not be copied into the runtime.",
        { ...status, session: runtimeSessionView(failed), pending: false },
      );
    }
  }
  const removal = await removeStalePaths(ctx, record, plan.removed, requiredFiles);
  if (removal.requiredFailed.length > 0) {
    const failed = await persistFailure(
      ctx,
      record,
      "SYNC_REMOVE_FAILED",
      `Stale required files could not be removed: ${removal.requiredFailed.join(", ")}.`,
      "",
      { staleRemoveFailed: removal.requiredFailed },
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The runtime could not replace a required project file.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }

  const syncLogs = sanitizeTerminalOutput(
    `Synced ${plan.files.length} file(s), ${plan.writtenBytes} bytes. Removed ${plan.removed.length} stale path(s).`,
  );
  const synced = await ctx.store.update({
    id: record.id,
    sandboxId: record.sandboxId,
    syncedPaths: plan.authoritativePaths,
    logs: syncLogs,
    diagnostics: {
      ...record.diagnostics,
      entryHtml: support.entryHtml,
      hasLockfile: support.hasLockfile,
      hasViteConfig: support.hasViteConfig,
      scriptWarnings: support.scriptWarnings,
      skippedFiles: plan.skipped.slice(0, 40),
      fileHashes: plan.fileHashes,
      staleRemoveFailed: removal.failed,
      egressRestricted: false,
    },
  });
  if (isRuntimeStoreFailure(synced)) {
    return failure("RUNTIME_SANDBOX_FAILED", synced.error, status);
  }
  record = synced.data;
  emit(ctx, "sandbox.sync.completed", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "synced",
    fileCount: plan.files.length,
    fileBytes: plan.writtenBytes,
  });

  const installing = await transition(ctx, record, "installing");
  if (!installing) return failure("RUNTIME_SANDBOX_FAILED", "The lifecycle was rejected.", status);
  record = installing;

  const installStarted = ctx.now();
  const install = await runCommand(
    ctx,
    record,
    installCommand({ hasLockfile: support.hasLockfile, lockfileStale: support.lockfileStale }),
    ctx.config.installTimeoutMs,
  );
  if (!install || install.exitCode !== 0) {
    const timedOut = install?.timedOut === true;
    const providerError = install?.providerError === true;
    const failed = await persistFailure(
      ctx,
      record,
      timedOut ? "INSTALL_TIMEOUT" : providerError ? "PROVIDER_COMMAND_FAILED" : "INSTALL_FAILED",
      timedOut
        ? "Dependency installation did not finish within its limit."
        : providerError
          ? "The provider did not report a result for dependency installation."
          : "Dependency installation failed.",
      appendTerminalOutput("", install?.logs ?? ""),
      { installExitCode: install?.exitCode ?? null },
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "Dependency installation failed in the isolated runtime.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }
  const installMs = ctx.now() - installStarted;

  /**
   * Egress is denied after install. The dev server serves inbound traffic and
   * has no legitimate need to reach the internet; if the provider will not
   * apply the restriction, the sandbox still runs and records the weaker
   * guarantee instead of pretending it was applied.
   */
  const egress = await ctx.provider.denyEgress(record.sandboxId as string);
  const egressRestricted = isRuntimeProviderOk(egress);
  emit(ctx, "sandbox.egress", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: egressRestricted ? "restricted" : "not_restricted",
    reason: egressRestricted ? null : egress.error.code,
  });

  const starting = await transition(ctx, record, "starting");
  if (!starting) return failure("RUNTIME_SANDBOX_FAILED", "The lifecycle was rejected.", status);
  record = starting;

  const devCommand = devServerCommandFor(
    (support.framework ?? "react_vite") as RuntimeFramework,
    { port: ctx.config.port },
  );
  const started = await ctx.provider.startBackground(
    record.sandboxId as string,
    { ...devCommand, timeoutMs: 0 },
    RUNTIME_DEV_LOG,
  );
  if (!isRuntimeProviderOk(started)) {
    const failed = await persistFailure(
      ctx,
      record,
      "DEV_SERVER_START_FAILED",
      started.error.message,
      install.logs,
      { installMs, egressRestricted },
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The development server could not be started.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }

  const devPid = started.value.pid;
  emit(ctx, "sandbox.server.started", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "process_spawned",
    stage: "process_start",
    runtimePort: ctx.config.port,
  });

  const host = await ctx.provider.previewHost(record.sandboxId as string, ctx.config.port);
  const previewUrl = isRuntimeProviderOk(host)
    ? previewUrlFromProvider(host.value)
    : null;
  /**
   * The host must also belong to the port Mavly started. A provider host for a
   * different port is refused, so a validated-but-wrong host cannot be embedded.
   */
  const previewHost = previewUrl ? new URL(previewUrl).hostname : null;
  if (!previewUrl || !previewHostMatchesPort(previewHost, ctx.config.port)) {
    const failed = await persistFailure(
      ctx,
      record,
      "PREVIEW_HOST_INVALID",
      "The provider returned a preview host Mavly will not embed.",
      install.logs,
      { installMs, devPid, egressRestricted },
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The runtime preview address could not be validated.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }

  const startupStarted = ctx.now();
  let logs = install.logs;
  let ready = false;
  let lastStatus: number | null = null;
  let exitObserved = false;
  let redirects = 0;
  let lastHeartbeat = ctx.now();
  let lastReadinessOutcome: string | null = null;

  while (ctx.now() - startupStarted < ctx.config.startupTimeoutMs) {
    // A disconnected request must not keep polling forever. Existing provider
    // state remains reachable through the durable cleanup path.
    if (interrupted(ctx)) {
      const failed = await persistFailure(
        ctx,
        record,
        "REQUEST_ABORTED",
        "The request ended before the dev server became ready.",
        install.logs,
        { installMs, devPid, egressRestricted, healthHttpStatus: lastStatus },
      );
      return failure(
        "RUNTIME_SANDBOX_FAILED",
        "The request ended before the dev server became ready.",
        { ...status, session: runtimeSessionView(failed), pending: false },
      );
    }
    /**
     * Durably record progress on a long-but-healthy start. The stale check reads
     * `updated_at`, so this heartbeat is what makes "another request may abandon
     * this start" correct instead of a guess about a fixed age.
     */
    if (ctx.now() - lastHeartbeat >= 15_000) {
      const heartbeat = await ctx.store.update({ id: record.id, extendSeconds: 0 });
      if (isRuntimeStoreFailure(heartbeat)) {
        console.warn("[runtime-sandbox] startup heartbeat failed");
      }
      lastHeartbeat = ctx.now();
    }
    // A process that exited immediately is a failure, not a slow start.
    const processes = await ctx.provider.listProcesses(record.sandboxId as string);
    if (isRuntimeProviderOk(processes)) {
      const alive = processes.value.some((process) => process.pid === devPid);
      if (!alive) {
        exitObserved = true;
        break;
      }
    }
    const probed = await ctx.probe(previewUrl);
    if (probed) {
      lastStatus = probed.status;
      redirects = probed.redirects ?? 0;
      if (isReadyStatus(probed.status)) {
        ready = true;
        break;
      }
    }
    /**
     * Bounded readiness evidence: one line per distinct outcome, not per poll.
     * Without this, a healthy process whose HTTP answer never arrives produces
     * only `server.started` then `start_failed`, which cannot distinguish a
     * transport failure from a wrong status or a redirect loop.
     */
    const readinessOutcome = probed ? `http_${probed.status}` : "no_response";
    if (readinessOutcome !== lastReadinessOutcome) {
      lastReadinessOutcome = readinessOutcome;
      emit(ctx, "sandbox.command.failed", {
        projectId: ctx.projectId,
        runtimeSandboxId: record.id,
        stage: "readiness",
        status: "failed",
        errorClass: "READINESS_PROBE_FAILED",
        reason: readinessOutcome,
        runtimePort: ctx.config.port,
        redirects,
        commandMs: ctx.now() - startupStarted,
        remainingBudgetMs: Math.max(0, ctx.config.startupTimeoutMs - (ctx.now() - startupStarted)),
      });
    }
    await new Promise((resolve) => setTimeout(resolve, ctx.pollIntervalMs));
  }

  logs = await refreshStoredLogs(ctx, record, logs);

  if (!ready) {
    const failed = await persistFailure(
      ctx,
      record,
      exitObserved ? "DEV_SERVER_EXITED" : "STARTUP_TIMEOUT",
      exitObserved
        ? "The development server exited before it became ready."
        : lastStatus
          ? `The development server answered HTTP ${lastStatus} instead of a ready page.`
          : "The development server did not become ready within its limit.",
      logs,
      {
        installMs,
        devPid,
        egressRestricted,
        healthHttpStatus: lastStatus,
        redirects,
        commandMs: ctx.now() - startupStarted,
        remainingBudgetMs: 0,
      },
    );
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      exitObserved
        ? "The development server exited before it was ready."
        : "The development server did not become ready in time.",
      { ...status, session: runtimeSessionView(failed), pending: false },
    );
  }

  const startupMs = ctx.now() - startupStarted;
  const finished = await ctx.store.update({
    id: record.id,
    state: "ready",
    sandboxId: record.sandboxId,
    port: ctx.config.port,
    previewUrl,
    logs,
    installMs,
    startupMs,
    syncedPaths: plan.files.map((file) => file.path),
    extendSeconds: ctx.config.idleSeconds,
    diagnostics: {
      ...record.diagnostics,
      devPid,
      installMs,
      startupMs,
      egressRestricted,
      healthHttpStatus: lastStatus,
      redirects,
      readyAt: new Date(ctx.now()).toISOString(),
      runtimeFingerprint: runtimeFingerprint(ctx.config),
      scriptWarnings: support.scriptWarnings,
    },
  });
  if (isRuntimeStoreFailure(finished)) {
    return failure("RUNTIME_SANDBOX_FAILED", finished.error, status);
  }

  emit(ctx, "sandbox.ready", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "ready",
    runtimePort: ctx.config.port,
    durationMs: startupMs,
  });

  return {
    ok: true,
    code: null,
    message: null,
    outcome: "started",
    status: {
      ...status,
      capability: { ...status.capability, available: true },
      support: { supported: true, reason: null, detail: null },
      session: toView(finished.data),
      pending: false,
    },
  };
}

/**
 * ═══ LIVE FILE SYNC (HMR) ═══════════════════════════════════════════════════
 *
 * Copy the current authoritative files into an ALREADY READY sandbox and let
 * the framework's own file watcher apply the change (Vite/Next/Expo HMR). This
 * is the difference between "the preview shows the source it was started with"
 * and "the preview follows the code".
 *
 * ⚠️ IT NEVER CREATES A SANDBOX, INSTALLS DEPENDENCIES OR STARTS A SERVER. A
 * project without a ready session is told to start one; a failed session stays
 * failed. Source changes still enter only through `generateApp` — the sandbox
 * never writes back.
 */
export async function syncRuntimeSandbox(input: {
  client: SupabaseClient;
  projectId: string;
  projectType?: "website" | "android" | null;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeStartOutcome> {
  const ctx = await contextFor(input, input.deps ?? {});
  const latest = await ctx.store.latest(input.projectId);
  if (isRuntimeStoreFailure(latest)) {
    return failure(
      latest.code === "MIGRATION_REQUIRED" ? "MIGRATION_REQUIRED" : "RUNTIME_SANDBOX_FAILED",
      latest.error,
    );
  }
  const record = latest.data;
  if (!record) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "Start the live preview before syncing changes.",
    );
  }
  const status = await getRuntimeSandboxStatus({
    client: input.client,
    projectId: input.projectId,
    projectType: input.projectType ?? "website",
    deps: {
      config: ctx.config,
      store: ctx.store,
      provider: ctx.provider,
      loader: ctx.loadFiles,
      probe: ctx.probe,
      now: ctx.now,
      pollIntervalMs: ctx.pollIntervalMs,
      traceId: ctx.traceId,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
    },
  });
  if (!status.capability.available) {
    return failure(
      "RUNTIME_SANDBOX_NOT_CONFIGURED",
      status.capability.message ?? "Live runtime previews are unavailable.",
      status,
    );
  }
  const currentState = status.session?.state ?? record.state;
  if (currentState !== "ready" || !record.sandboxId || !ctx.provider) {
    return failure(
      isActiveRuntimeState(currentState) ? "RUNTIME_SANDBOX_BUSY" : "RUNTIME_SANDBOX_FAILED",
      isActiveRuntimeState(currentState)
        ? "The live sandbox is still being prepared."
        : "The live preview is not running; start it again to pick up these changes.",
      { ...status, pending: isActiveRuntimeState(currentState) },
      isActiveRuntimeState(currentState) ? "busy" : "failed",
    );
  }

  /**
   * ═══ SYNC MUST PROVE THE PROVIDER SANDBOX EXISTS (M3) ═════════════════════
   *
   * Writing files into a dead sandbox used to "succeed" and then update the
   * durable source hash, so the workspace believed the preview matched the code.
   * A missing sandbox is reconciled to `expired`; a transient provider outage
   * refuses the sync without destroying anything.
   */
  const running = await ctx.provider.isRunning(record.sandboxId);
  if (!isRuntimeProviderOk(running)) {
    if (running.error.code === "not_found") {
      const finalized = await ctx.store.update({
        id: record.id,
        state: "expired",
        failureCode: "PROVIDER_EXPIRED",
        failureReason: "The provider sandbox is no longer running.",
      });
      const expired = finalized.ok === true ? finalized.data : record;
      const queued = await (ctx.store.enqueueCleanup
        ? ctx.store.enqueueCleanup(record.id)
        : enqueueRuntimeSandboxCleanup(ctx.client, record.id));
      if (isRuntimeStoreFailure(queued)) {
        emit(ctx, "sandbox.cleanup.pending", {
          projectId: ctx.projectId,
          runtimeSandboxId: record.id,
          status: "pending",
          reason: "provider_expired_sync_enqueue",
        });
      }
      emit(ctx, "sandbox.expired", {
        projectId: ctx.projectId,
        runtimeSandboxId: record.id,
        status: "expired",
        reason: "provider",
      });
      return failure(
        "RUNTIME_SANDBOX_FAILED",
        "The provider sandbox is no longer running. Start the live preview again.",
        { ...status, session: toView(expired), pending: false },
      );
    }
    emit(ctx, "sandbox.provider_unreachable", {
      projectId: ctx.projectId,
      runtimeSandboxId: record.id,
      status: "unknown",
      errorClass: running.error.code,
    });
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The provider could not be reached to verify the running sandbox. Nothing was changed; try again.",
      status,
    );
  }
  if (running.value === false) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The provider reports the sandbox is no longer running. Start the live preview again.",
      status,
    );
  }

  const files = await ctx.loadFiles(ctx.client, input.projectId);
  if (files.ok === false) {
    return failure("RUNTIME_SANDBOX_FAILED", files.error, status);
  }
  const support = detectRuntimeProject(files.data);
  if (!support.supported || !support.framework) {
    return failure(
      "RUNTIME_SANDBOX_UNSUPPORTED",
      support.detail ?? "These files are not a supported live-preview project.",
      status,
    );
  }
  if (support.framework !== record.framework) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The project's framework changed. Restart the live preview instead of syncing it.",
      status,
    );
  }
  if (!runtimeFingerprintCompatible(record, runtimeFingerprint(ctx.config))) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      "The live preview runtime configuration changed. Restart the live preview instead of syncing it.",
      status,
    );
  }

  const sourceHash = sourceHashForFiles(files.data);
  if (record.sourceHash === sourceHash) {
    return {
      ok: true,
      code: null,
      message: null,
      outcome: "reused",
      status: { ...status, session: toView(record), pending: false },
    };
  }

  const plan = planProjectSync(
    files.data,
    {
      maxFiles: ctx.config.maxFiles,
      maxFileBytes: ctx.config.maxFileBytes,
      maxTotalBytes: ctx.config.maxTotalBytes,
    },
    record.syncedPaths,
    fileHashesFromDiagnostics(record.diagnostics),
  );
  const requiredFiles = requiredSyncFilesFor(support.framework);
  const missing = syncMissingRequiredFiles(plan, requiredFiles);
  if (missing.length > 0) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      `These required files could not be materialized: ${missing.join(", ")}.`,
      status,
    );
  }

  if (plan.files.length > 0) {
    const written = await ctx.provider.writeFiles(
      record.sandboxId,
      RUNTIME_PROJECT_DIR,
      plan.files,
    );
    if (!isRuntimeProviderOk(written)) {
      return failure(
        "RUNTIME_SANDBOX_FAILED",
        "The changed files could not be copied into the running sandbox.",
        status,
      );
    }
  }
  const removal = await removeStalePaths(ctx, record, plan.removed, requiredFiles);
  if (removal.requiredFailed.length > 0) {
    return failure(
      "RUNTIME_SANDBOX_FAILED",
      `A stale required file could not be removed: ${removal.requiredFailed.join(", ")}.`,
      status,
    );
  }

  const logs = appendTerminalOutput(
    record.logs,
    `Synced ${plan.files.length} file(s) into the running sandbox. The dev server's file watcher applies them.`,
  );
  const synced = await ctx.store.sync({
    id: record.id,
    sourceHash,
    syncedPaths: plan.authoritativePaths,
    logs,
    diagnostics: {
      ...record.diagnostics,
      lastSyncAt: new Date(ctx.now()).toISOString(),
      lastSyncFileCount: plan.files.length,
      lastSyncRemoved: plan.removed.slice(0, 40),
      staleRemoveFailed: removal.failed,
      skippedFiles: plan.skipped.slice(0, 40),
      fileHashes: plan.fileHashes,
    },
    extendSeconds: ctx.config.idleSeconds,
  });
  if (isRuntimeStoreFailure(synced)) {
    return failure(
      synced.code === "MIGRATION_REQUIRED" ? "MIGRATION_REQUIRED" : "RUNTIME_SANDBOX_FAILED",
      synced.error,
      status,
    );
  }

  emit(ctx, "sandbox.sync.completed", {
    projectId: ctx.projectId,
    runtimeSandboxId: record.id,
    status: "synced",
    fileCount: plan.files.length,
    fileBytes: plan.writtenBytes,
  });

  return {
    ok: true,
    code: null,
    message: null,
    outcome: "synced",
    status: { ...status, session: toView(synced.data), pending: false },
  };
}

/**
 * Owner-requested stop. It kills the fixed dev-server process, destroys the
 * provider sandbox and finalizes the row. A second stop is a confirmed no-op.
 */
export async function stopRuntimeSandbox(input: {
  client: SupabaseClient;
  projectId: string;
  ownerUserId?: string | null;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeStartOutcome> {
  const ctx = await contextFor(input, input.deps ?? {});
  const latest = await ctx.store.latest(input.projectId);
  if (latest.ok === false) {
    return failure(
      latest.code === "MIGRATION_REQUIRED" ? "MIGRATION_REQUIRED" : "RUNTIME_SANDBOX_FAILED",
      latest.error,
    );
  }
  const record = latest.data;
  if (!record) {
    return {
      ok: true,
      code: null,
      message: null,
      outcome: "already_stopped",
      status: null,
    };
  }
  if (!isActiveRuntimeState(record.state) && !record.sandboxId) {
    return {
      ok: true,
      code: null,
      message: null,
      outcome: "already_stopped",
      status: null,
    };
  }

  const prequeued = await (ctx.store.enqueueCleanup
    ? ctx.store.enqueueCleanup(record.id)
    : enqueueRuntimeSandboxCleanup(input.client, record.id));
  if (isRuntimeStoreFailure(prequeued)) {
    return failure(
      prequeued.code === "MIGRATION_REQUIRED" ? "MIGRATION_REQUIRED" : "RUNTIME_CLEANUP_PENDING",
      prequeued.code === "MIGRATION_REQUIRED"
        ? prequeued.error
        : "Sandbox termination could not be durably queued. The runtime was not marked stopped.",
    );
  }

  const stopping = await ctx.store.stop(input.projectId, record.id);
  if (isRuntimeStoreFailure(stopping) || !stopping.data) {
    return failure(
      stopping.ok === false && stopping.code === "MIGRATION_REQUIRED"
        ? "MIGRATION_REQUIRED"
        : stopping.ok === false
          ? "RUNTIME_SANDBOX_FAILED"
          : "RUNTIME_CLEANUP_PENDING",
      "The runtime stop could not be recorded. The project was not deleted.",
    );
  }
  const current = stopping.data;

  if (!current.sandboxId) {
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "The runtime is still being created. Stop remains pending until provider cleanup is confirmed.",
      {
        capability: {
          available: ctx.config.ready,
          reason: ctx.config.ready ? null : "disabled",
          message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
          provider: current.provider,
          framework: current.framework,
        },
        support: { supported: true, reason: null, detail: null },
        session: runtimeSessionView(current),
        pending: true,
      },
    );
  }

  const queued = await (ctx.store.enqueueCleanup
    ? ctx.store.enqueueCleanup(current.id)
    : enqueueRuntimeSandboxCleanup(input.client, current.id));
  if (isRuntimeStoreFailure(queued) || !queued.data) {
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "Sandbox termination is not yet durably queued. The runtime remains available for retry.",
      { capability: {
        available: ctx.config.ready,
        reason: ctx.config.ready ? null : "disabled",
        message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
        provider: current.provider,
        framework: current.framework,
      }, support: { supported: true, reason: null, detail: null }, session: runtimeSessionView(current), pending: true },
    );
  }

  const provider = ctx.provider ?? (await createRuntimeSandboxCleanupProvider(ctx.config));
  if (!provider) {
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "E2B termination could not be attempted because server-side cleanup credentials are unavailable. Cleanup is queued for retry.",
      { capability: {
        available: ctx.config.ready,
        reason: ctx.config.ready ? null : "disabled",
        message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
        provider: current.provider,
        framework: current.framework,
      }, support: { supported: true, reason: null, detail: null }, session: runtimeSessionView(current), pending: true },
    );
  }

  const devPid = devPidOf(current);
  if (devPid) await provider.killProcess(current.sandboxId, devPid);

  const destroyed = await provider.destroy(current.sandboxId);
  if (!isRuntimeProviderOk(destroyed)) {
    emit(ctx, "sandbox.cleanup.pending", {
      projectId: ctx.projectId,
      runtimeSandboxId: current.id,
      status: "pending",
      errorClass: destroyed.error.code,
    });
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "E2B did not confirm sandbox termination. Cleanup is queued for retry; the runtime was not marked stopped.",
      {
        capability: {
          available: ctx.config.ready,
          reason: ctx.config.ready ? null : "disabled",
          message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
          provider: current.provider,
          framework: current.framework,
        },
        support: { supported: true, reason: null, detail: null },
        session: runtimeSessionView(current),
        pending: true,
      },
    );
  }

  const ownerUserId = input.ownerUserId ?? ctx.ownerUserId;
  if (!ctx.cleanupClient || !ownerUserId) {
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "E2B confirmed termination, but Mavly could not finalize the durable cleanup record. The cleanup worker will reconcile it.",
      {
        capability: {
          available: ctx.config.ready,
          reason: ctx.config.ready ? null : "disabled",
          message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
          provider: current.provider,
          framework: current.framework,
        },
        support: { supported: true, reason: null, detail: null },
        session: runtimeSessionView(current),
        pending: true,
      },
    );
  }

  const completed = await completeRuntimeSandboxCleanupJob(ctx.cleanupClient, {
    id: queued.data.id,
    ownerUserId,
  });
  if (isRuntimeStoreFailure(completed) || !completed.data) {
    return failure(
      "RUNTIME_CLEANUP_PENDING",
      "E2B confirmed termination, but Mavly could not finalize the durable cleanup record. The cleanup worker will reconcile it.",
      {
        capability: {
          available: ctx.config.ready,
          reason: ctx.config.ready ? null : "disabled",
          message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
          provider: current.provider,
          framework: current.framework,
        },
        support: { supported: true, reason: null, detail: null },
        session: runtimeSessionView(current),
        pending: true,
      },
    );
  }

  const finalizedRecord: RuntimeSandboxRecord = {
    ...current,
    state: current.state === "stopping" ? "stopped" : current.state,
    diagnostics: {
      ...current.diagnostics,
      cleanupIncomplete: false,
      cleanupConfirmedAt: new Date(ctx.now()).toISOString(),
    },
    updatedAt: new Date(ctx.now()).toISOString(),
    lastActivityAt: new Date(ctx.now()).toISOString(),
    stoppedAt: current.state === "stopping" ? new Date(ctx.now()).toISOString() : current.stoppedAt,
  };

  emit(ctx, "sandbox.stopped", {
    projectId: ctx.projectId,
    runtimeSandboxId: current.id,
    status: "stopped",
  });

  return {
    ok: true,
    code: null,
    message: null,
    outcome: "stopped",
    status: {
      capability: {
        available: ctx.config.ready,
        reason: ctx.config.ready ? null : "disabled",
        message: ctx.config.ready ? null : runtimeProblemSummary(ctx.config),
        provider: ctx.config.ready ? "e2b" : null,
        framework: current.framework,
      },
      support: { supported: true, reason: null, detail: null },
      session: runtimeSessionView(finalizedRecord),
      pending: false,
    },
  };
}

/**
 * Refresh the bounded terminal log for an owner-visible session. Reading logs
 * never starts, restarts or installs anything.
 */
export async function refreshRuntimeLogs(input: {
  client: SupabaseClient;
  projectId: string;
  deps?: RuntimeServiceDeps;
}): Promise<{ ok: boolean; logs: string; error: string | null }> {
  const ctx = await contextFor(input, input.deps ?? {});
  const latest = await ctx.store.latest(input.projectId);
  if (latest.ok === false) return { ok: false, logs: "", error: latest.error };
  const record = latest.data;
  if (!record) return { ok: true, logs: "", error: null };
  if (!record.sandboxId || !ctx.provider || !isActiveRuntimeState(record.state)) {
    return { ok: true, logs: record.logs, error: null };
  }
  const logs = await refreshStoredLogs(ctx, record);
  const updated = await ctx.store.update({ id: record.id, logs, extendSeconds: ctx.config.idleSeconds });
  return { ok: true, logs: updated.ok === true ? updated.data.logs : logs, error: null };
}

/**
 * Run one bounded production build inside an existing ready sandbox. This is an
 * approved QA operation, never a browser-supplied command.
 */
export async function runRuntimeBuildCheck(input: {
  client: SupabaseClient;
  projectId: string;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeCheck> {
  const ctx = await contextFor(input, input.deps ?? {});
  if (!ctx.config.qaBuild) {
    return {
      id: "build",
      label: "Production build",
      status: "unavailable",
      detail: "Approved QA builds are not enabled for this deployment.",
    };
  }
  if (!ctx.config.ready) {
    return {
      id: "build",
      label: "Production build",
      status: "unavailable",
      detail: runtimeProblemSummary(ctx.config),
    };
  }
  if (!isProjectInRuntimeCohort(input.projectId, ctx.config)) {
    return {
      id: "build",
      label: "Production build",
      status: "unavailable",
      detail: "Live runtime previews are restricted by this deployment's project list.",
    };
  }
  const latest = await ctx.store.latest(input.projectId);
  const record = latest.ok === true ? latest.data : null;
  if (!record || record.state !== "ready" || !record.sandboxId || !ctx.provider) {
    return {
      id: "build",
      label: "Production build",
      status: "unavailable",
      detail: "A ready runtime sandbox is required before a build can run.",
    };
  }

  const result = await ctx.provider.run(record.sandboxId, {
    ...buildCommandFor(record.framework),
    timeoutMs: Math.min(ctx.config.installTimeoutMs, 240_000),
  });
  if (!isRuntimeProviderOk(result)) {
    return {
      id: "build",
      label: "Production build",
      status: "unavailable",
      detail: result.error.message,
    };
  }
  const passed = result.value.exitCode === 0;
  const logs = appendTerminalOutput(record.logs, `${result.value.stdout}\n${result.value.stderr}`);
  await ctx.store.update({
    id: record.id,
    logs,
    diagnostics: {
      ...record.diagnostics,
      build: {
        exitCode: result.value.exitCode,
        durationMs: result.value.durationMs,
        at: new Date(ctx.now()).toISOString(),
      },
    },
  });
  return {
    id: "build",
    label: "Production build",
    status: passed ? "passed" : "failed",
    detail: passed
      ? "The isolated sandbox built the project successfully."
      : `The isolated sandbox build exited with code ${result.value.exitCode ?? "unknown"}.`,
  };
}

/**
 * ═══ BOUNDED SERVICE-ROLE SWEEP (M10/M11/L6) ════════════════════════════════
 *
 * One worker tick, bounded by `sweepBudgetMs`:
 *   1. expire rows past their durable lifetime;
 *   2. fail starts that stopped recording progress, using the SAME derived
 *      threshold as the request path;
 *   3. drain the cleanup outbox until the wall-clock budget is spent;
 *   4. emit a backlog snapshot so an operator can see a queue that is not
 *      draining.
 *
 * ⚠️ The budget is checked BEFORE each provider call. A slow provider can never
 * make one tick consume the generation tick's own budget. Anything left remains
 * durably queued for the next tick — nothing is forgotten or marked successful.
 *
 * ⚠️ `stopping` rows are NOT expired by the lifetime sweep. Only confirmed
 * provider cleanup finalizes them, so a stop cannot be bypassed into `expired`.
 */
export interface RuntimeSweepSummary {
  expired: number;
  stale: number;
  attempted: number;
  destroyed: number;
  pending: number;
  budgetExhausted: boolean;
  backlog: { pending: number; processing: number; oldestSeconds: number; failedAttempts: number } | null;
  error: string | null;
}

export async function sweepExpiredRuntimeSandboxes(input: {
  client: SupabaseClient;
  deps?: RuntimeServiceDeps;
  limit?: number;
}): Promise<RuntimeSweepSummary> {
  const config = input.deps?.config ?? runtimeSandboxConfig();
  const traceId = input.deps?.traceId ?? newTraceId();
  const now = input.deps?.now ?? (() => Date.now());
  const startedAt = now();
  const budgetMs = Math.max(1_000, config.sweepBudgetMs);
  const store = input.deps?.store ?? createSupabaseRuntimeStore(input.client);
  const provider =
    input.deps?.provider !== undefined
      ? input.deps.provider
      : await createRuntimeSandboxCleanupProvider(config);

  const summary: RuntimeSweepSummary = {
    expired: 0,
    stale: 0,
    attempted: 0,
    destroyed: 0,
    pending: 0,
    budgetExhausted: false,
    backlog: null,
    error: null,
  };

  const limit = Math.max(1, input.limit ?? 10);

  // 1. Lifetime expiry.
  const expired = store.expire
    ? await store.expire(limit)
    : { ok: false as const, error: "The runtime store does not support expiry.", code: "UNKNOWN" };
  if (expired.ok === false) {
    summary.error = expired.error;
  } else {
    summary.expired = expired.data.length;
    for (const row of expired.data) {
      emitRuntimeSandboxEvent("sandbox.expired", {
        traceId,
        projectId: row.projectId,
        runtimeSandboxId: row.id,
        status: "expired",
        reason: "sweep",
      });
    }
  }

  // 2. Stale starts that stopped recording progress.
  const staleSeconds = runtimeStartBudgetSeconds({
    createTimeoutMs: config.createTimeoutMs,
    installTimeoutMs: config.installTimeoutMs,
    startupTimeoutMs: config.startupTimeoutMs,
  });
  if (store.failStale) {
    const stale = await store.failStale(staleSeconds, limit);
    if (isRuntimeStoreFailure(stale)) {
      summary.error ??= stale.error;
    } else {
      summary.stale = stale.data.length;
      for (const row of stale.data) {
        emitRuntimeSandboxEvent("sandbox.stale_recovered", {
          traceId,
          projectId: row.projectId,
          runtimeSandboxId: row.id,
          status: "failed",
          reason: "stale_start",
          staleSeconds: row.staleSeconds,
        });
      }
    }
  }

  if (!provider) {
    summary.error ??= "E2B cleanup credentials are unavailable.";
    return summary;
  }

  // 3. Drain the cleanup outbox inside the wall-clock budget.
  while (now() - startedAt < budgetMs) {
    const claimed = await claimRuntimeSandboxCleanupJobs(
      input.client,
      Math.min(limit, 5),
    );
    if (isRuntimeStoreFailure(claimed)) {
      summary.error ??= claimed.error;
      break;
    }
    if (claimed.data.length === 0) break;

    for (const job of claimed.data) {
      if (now() - startedAt >= budgetMs) {
        summary.budgetExhausted = true;
        // A claimed lease that we do not touch returns after its lease expires;
        // it is never lost. Stop rather than exceed the tick budget.
        break;
      }
      summary.attempted += 1;
      const result = await provider.destroy(job.sandboxId);
      if (isRuntimeProviderOk(result)) {
        const completed = await completeRuntimeSandboxCleanupJob(input.client, {
          id: job.id,
          claimToken: job.claimToken,
        });
        if (completed.ok === true && completed.data) {
          summary.destroyed += 1;
          emitRuntimeSandboxEvent("sandbox.cleanup.completed", {
            traceId,
            projectId: job.projectId,
            runtimeSandboxId: job.runtimeSandboxId ?? undefined,
            status: "completed",
          });
        } else {
          summary.pending += 1;
          summary.error ??= "A confirmed sandbox cleanup could not be finalized.";
          console.warn("[runtime-sandbox] cleanup completion could not be recorded");
        }
        continue;
      }

      summary.pending += 1;
      const retried = await retryRuntimeSandboxCleanupJob(
        input.client,
        job.id,
        job.claimToken,
        result.error.code,
      );
      if (isRuntimeStoreFailure(retried) || !retried.data) {
        summary.error ??= "A failed sandbox cleanup could not be scheduled for retry.";
        console.warn("[runtime-sandbox] cleanup retry scheduling failed");
      }
      emitRuntimeSandboxEvent("sandbox.cleanup.pending", {
        traceId,
        projectId: job.projectId,
        runtimeSandboxId: job.runtimeSandboxId ?? undefined,
        status: "pending",
        errorClass: result.error.code,
      });
    }
    if (summary.budgetExhausted) break;
  }
  if (!summary.budgetExhausted && now() - startedAt >= budgetMs) {
    summary.budgetExhausted = true;
  }
  // 4. Backlog snapshot. Thresholds are operator-facing, not a kill switch.
  if (store.cleanupBacklog) {
    const backlog = await store.cleanupBacklog();
    if (isRuntimeStoreFailure(backlog)) {
      summary.error ??= backlog.error;
    } else {
      summary.backlog = backlog.data;
      const thresholdExceeded =
        backlog.data.pending >= 20 ||
        backlog.data.processing >= 20 ||
        backlog.data.oldestSeconds >= 300 ||
        backlog.data.failedAttempts >= 5;
      emitRuntimeSandboxEvent("sandbox.cleanup.backlog", {
        traceId,
        status: thresholdExceeded ? "backlog" : "ok",
        cleanupPending: backlog.data.pending,
        cleanupProcessing: backlog.data.processing,
        cleanupOldestSeconds: backlog.data.oldestSeconds,
        cleanupFailedAttempts: backlog.data.failedAttempts,
        cleanupThresholdExceeded: thresholdExceeded,
      });
    }
  }

  return summary;
}

/** Read one project's stored runtime record for orchestration evidence. */
export async function readRuntimeSandboxRecord(
  client: SupabaseClient,
  projectId: string,
  deps: RuntimeServiceDeps = {},
): Promise<RuntimeSandboxRecord | null> {
  const store = deps.store ?? createSupabaseRuntimeStore(client);
  const latest = await store.latest(projectId);
  if (isRuntimeStoreFailure(latest)) return null;
  return latest.data;
}

/**
 * ═══ AUTOMATIC RUNTIME ORCHESTRATION ═══════════════════════════════════════
 *
 * One idempotent entry point for "this project's live preview should exist and
 * match its saved files". The workspace calls it when it opens and after a
 * generation finishes; the user never starts, restarts or syncs a sandbox.
 *
 * The decision table (all server-side):
 *
 *   active `ready`, same source       → renew the lifetime and reuse
 *   active `ready`, changed source    → copy changed files into the running
 *                                       sandbox (the framework's HMR applies them)
 *   active `ready`, unusable          → confirmed stop, then one fresh start
 *   active, still starting            → wait (another request owns the start)
 *   active `stopping`                 → wait for confirmed provider cleanup
 *   terminal / absent                  → bounded automatic start
 *   exhausted recovery                 → report the failure, do not loop
 *
 * ⚠️ IT DOES NOT RUN GENERATED CODE OUTSIDE THE PROVIDER, and it never writes
 * to `project_files`. The sandbox is disposable: every start re-materializes
 * the authoritative files, so "resume after expiry" is a fresh, equivalent
 * runtime rather than a claim about a sandbox that no longer exists.
 *
 * ⚠️ A DISCONNECTED REQUEST DOES NOT CANCEL PROVISIONING. The browser merely
 * asks; the lifecycle must not die because a tab was closed. Cleanup is still
 * durable, so an abandoned sandbox is destroyed by expiry/cleanup.
 */
export async function ensureRuntimeSandbox(input: {
  client: SupabaseClient;
  projectId: string;
  projectType: "website" | "android" | null;
  /** An explicit owner retry restarts the bounded automatic-recovery budget. */
  resetRecovery?: boolean;
  deps?: RuntimeServiceDeps;
}): Promise<RuntimeStartOutcome> {
  /** Detached from the request signal on purpose: see the note above. */
  const ctx = await contextFor(input, { ...(input.deps ?? {}), signal: null });
  const passthrough: RuntimeServiceDeps = {
    config: ctx.config,
    store: ctx.store,
    provider: ctx.provider,
    cleanupClient: ctx.cleanupClient,
    lifecycleClient: input.deps?.lifecycleClient ?? null,
    ownerUserId: ctx.ownerUserId,
    loader: ctx.loadFiles,
    probe: ctx.probe,
    now: ctx.now,
    pollIntervalMs: ctx.pollIntervalMs,
    traceId: ctx.traceId,
    signal: null,
    deadlineAt: ctx.deadlineAt,
  };

  const status = await getRuntimeSandboxStatus({
    client: input.client,
    projectId: input.projectId,
    projectType: input.projectType,
    deps: passthrough,
  });

  if (!status.capability.available) {
    const code: RuntimeFailureCode =
      status.capability.reason === "migration_required"
        ? "MIGRATION_REQUIRED"
        : "RUNTIME_SANDBOX_NOT_CONFIGURED";
    return failure(code, status.capability.message ?? "Live runtime previews are unavailable.", status);
  }
  if (!status.support.supported) {
    return failure(
      "RUNTIME_SANDBOX_UNSUPPORTED",
      status.support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects.",
      status,
    );
  }
  if (!ctx.provider) {
    return failure("RUNTIME_SANDBOX_NOT_CONFIGURED", "The runtime provider is not configured.", status);
  }

  const files = await ctx.loadFiles(ctx.client, input.projectId);
  if (files.ok === false) {
    return failure("RUNTIME_SANDBOX_FAILED", files.error, status);
  }
  const support = detectRuntimeProject(files.data);
  if (!support.supported) {
    return failure(
      "RUNTIME_SANDBOX_UNSUPPORTED",
      support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects.",
      status,
    );
  }
  const sourceHash = sourceHashForFiles(files.data);

  /**
   * The durable row behind `status.session`. The status read has just reconciled
   * provider expiry, so this reflects it. It also carries the source hash and
   * the provider reference that the owner-facing view deliberately omits.
   */
  const latest = await ctx.store.latest(input.projectId);
  if (latest.ok === false) {
    return failure(
      latest.code === "MIGRATION_REQUIRED" ? "MIGRATION_REQUIRED" : "RUNTIME_SANDBOX_FAILED",
      latest.error,
      status,
    );
  }
  const record = latest.data;

  /** 1. A live sandbox already exists for this project. */
  const session = status.session;
  if (session && isActiveRuntimeState(session.state)) {
    if (session.state === "stopping") {
      return waitOutcome(
        "The previous live preview is still shutting down.",
        status,
        10_000,
      );
    }

    if (
      session.state === "ready" &&
      session.previewUrl &&
      record &&
      record.id === session.id &&
      record.state === "ready" &&
      record.sourceHash === sourceHash &&
      runtimeFingerprintCompatible(record, runtimeFingerprint(ctx.config))
    ) {
      /**
       * Reuse also renews the PROVIDER lifetime, not only the database expiry,
       * so a workspace that stays open does not lose the preview at its original
       * provider timeout.
       */
      if (record.sandboxId) {
        await ctx.provider.setLifetime(
          record.sandboxId,
          ctx.config.maxLifetimeSeconds * 1000,
        );
      }
      const touched = await ctx.store.update({
        id: record.id,
        extendSeconds: ctx.config.idleSeconds,
      });
      return {
        ok: true,
        code: null,
        message: null,
        outcome: "reused",
        status: {
          ...status,
          session: touched.ok === true ? toView(touched.data) : status.session,
          pending: false,
          autoRecovery: null,
        },
      };
    }

    /**
     * 2. The code changed while the sandbox is ready: copy the changed files in
     * and let the framework's own file watcher apply them. A failed sync of a
     * live sandbox means the running preview is no longer trustworthy, so the
     * only honest recovery is a confirmed stop and one fresh start.
     */
    if (session.state === "ready") {
      if (session.previewUrl && record && record.id === session.id && record.sourceHash !== sourceHash) {
        const synced = await syncRuntimeSandbox({
          client: input.client,
          projectId: input.projectId,
          projectType: input.projectType,
          deps: passthrough,
        });
        if (synced.ok) return synced;
        if (
          synced.code !== "RUNTIME_SANDBOX_FAILED" &&
          synced.code !== "RUNTIME_SANDBOX_UNSUPPORTED"
        ) {
          return waitOutcome(synced.message, synced.status ?? status, 10_000);
        }
      }
      const restarted = await restartRuntimeSandbox({
        client: input.client,
        projectId: input.projectId,
        projectType: input.projectType,
        passthrough,
        status,
      });
      if (restarted.ok) return restarted;
      if (
        restarted.code === "RUNTIME_SANDBOX_BUSY" ||
        restarted.code === "RUNTIME_CLEANUP_PENDING" ||
        isSchedulingFailureCode(restarted.code)
      ) {
        return waitOutcome(restarted.message, restarted.status ?? status, 30_000);
      }
      /**
       * A restart is still a real attempt: carry the budget the ready row held
       * for this source so a stop/start cycle cannot become an unbudgeted loop.
       */
      const carried = readRuntimeRecoveryState(record?.diagnostics ?? null);
      const carriedAttempts = carried.sourceHash === sourceHash ? carried.attempts : 0;
      const restartDecision: RuntimeRecoveryDecision = {
        action: "start",
        reason: "failed_retry",
        attempts: carriedAttempts,
        maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
        retryAfterMs: null,
        message: null,
        next: {
          attempts: carriedAttempts,
          sourceHash,
          fingerprint: carried.sourceHash === sourceHash ? carried.fingerprint : null,
          repeatedFailures: carried.sourceHash === sourceHash ? carried.repeatedFailures : 0,
          lastFailureAt: carried.lastFailureAt,
        },
      };
      return {
        ...restarted,
        status: await recordRuntimeFailureAttempt({
          ctx,
          decision: restartDecision,
          sourceHash,
          status: restarted.status ?? status,
          nowMs: ctx.now(),
        }),
      };
    }

    /** 3. Another request owns the start (provisioning/syncing/installing/starting). */
    return waitOutcome(
      status.pending ? "The live preview is starting." : null,
      status,
      4_000,
    );
  }

  /**
   * 4. Nothing is running. Decide whether one more automatic attempt is
   * justified for THIS source state, and refuse honestly when it is not.
   */
  const decision = decideRuntimeRecovery({
    record,
    sourceHash,
    nowMs: ctx.now(),
    resetBudget: input.resetRecovery === true,
  });

  if (decision.action === "wait") {
    return waitOutcome(decision.message, withAutoRecovery(status, decision), decision.retryAfterMs);
  }
  if (decision.action === "exhausted") {
    return {
      ok: false,
      code: "RUNTIME_SANDBOX_FAILED",
      message: decision.message ?? "The live preview could not be started.",
      outcome: "failed",
      status: withAutoRecovery(status, decision),
    };
  }

  const started = await startRuntimeSandbox({
    client: input.client,
    projectId: input.projectId,
    projectType: input.projectType,
    runId: null,
    deps: passthrough,
  });
  if (started.ok) {
    return {
      ...started,
      status: started.status ? { ...started.status, autoRecovery: null } : null,
    };
  }
  if (
    started.code === "RUNTIME_SANDBOX_BUSY" ||
    started.code === "RUNTIME_CLEANUP_PENDING" ||
    isSchedulingFailureCode(started.code)
  ) {
    return waitOutcome(started.message, started.status ?? status, 30_000);
  }

  /**
   * 5. A real attempt ran and failed. Record the spent budget on the durable
   * failed row so the next automatic attempt (or the stop) is bounded by facts,
   * not by a client remembering how many times it asked.
   */
  return {
    ...started,
    status: await recordRuntimeFailureAttempt({
      ctx,
      decision,
      sourceHash,
      status: started.status ?? status,
      nowMs: ctx.now(),
    }),
  };
}

/**
 * Persist one spent automatic attempt on the durable failed row and return the
 * status carrying the resulting decision. Persisting is what makes the budget
 * survive a page reload, another tab and a different server instance.
 */
async function recordRuntimeFailureAttempt(input: {
  ctx: ServiceContext;
  decision: RuntimeRecoveryDecision;
  sourceHash: string;
  status: RuntimeSandboxStatus;
  nowMs: number;
}): Promise<RuntimeSandboxStatus> {
  const failed = await input.ctx.store.latest(input.ctx.projectId);
  if (
    failed.ok !== true ||
    !failed.data ||
    (failed.data.state !== "failed" && failed.data.state !== "expired")
  ) {
    return input.status;
  }
  const after = stateAfterRuntimeAttempt({
    decision: input.decision,
    failedRecord: failed.data,
    nowMs: input.nowMs,
  });
  const updated = await input.ctx.store.update({
    id: failed.data.id,
    diagnostics: recoveryDiagnostics(recoveryDiagnosticBase(failed.data), after),
  });
  const row = updated.ok === true ? updated.data : failed.data;
  const next = decideRuntimeRecovery({
    record: row,
    sourceHash: input.sourceHash,
    nowMs: input.nowMs,
  });
  return withAutoRecovery(input.status, next);
}

function waitOutcome(
  message: string | null,
  status: RuntimeSandboxStatus | null,
  retryAfterMs: number | null,
): RuntimeStartOutcome {
  return {
    ok: true,
    code: null,
    message,
    outcome: "waiting",
    retryAfterMs: typeof retryAfterMs === "number" && retryAfterMs >= 0 ? retryAfterMs : 5_000,
    status,
  };
}

function withAutoRecovery(
  status: RuntimeSandboxStatus,
  decision: RuntimeRecoveryDecision,
): RuntimeSandboxStatus {
  return { ...status, autoRecovery: autoRecoveryView(decision) };
}

/**
 * Keep only the small, diagnostic facts a failed row already carried. The full
 * diagnostics object can hold per-file hashes and is near the store's 8 KB cap;
 * forwarding it would make the recovery write silently fail and the retry loop
 * unbounded.
 */
function recoveryDiagnosticBase(record: RuntimeSandboxRecord): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  const diagnostics = record.diagnostics ?? {};
  for (const key of [
    "failedAt",
    "installMs",
    "startupMs",
    "healthHttpStatus",
    "redirects",
    "cleanupIncomplete",
  ]) {
    const value = diagnostics[key];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      base[key] = value;
    }
  }
  if (diagnostics.build && typeof diagnostics.build === "object" && !Array.isArray(diagnostics.build)) {
    base.build = diagnostics.build;
  }
  return base;
}

/**
 * Stop a live-but-unusable sandbox and start one fresh. Stop only "succeeds"
 * when the provider confirmed termination, so a pending cleanup becomes a wait
 * rather than a second sandbox.
 */
async function restartRuntimeSandbox(input: {
  client: SupabaseClient;
  projectId: string;
  projectType: "website" | "android" | null;
  passthrough: RuntimeServiceDeps;
  status: RuntimeSandboxStatus;
}): Promise<RuntimeStartOutcome> {
  const stopped = await stopRuntimeSandbox({
    client: input.client,
    projectId: input.projectId,
    ownerUserId: input.passthrough.ownerUserId ?? null,
    deps: input.passthrough,
  });
  if (!stopped.ok) {
    return waitOutcome(
      stopped.message ?? "The previous live preview is still shutting down.",
      stopped.status ?? input.status,
      10_000,
    );
  }
  return startRuntimeSandbox({
    client: input.client,
    projectId: input.projectId,
    projectType: input.projectType,
    runId: null,
    deps: input.passthrough,
  });
}
