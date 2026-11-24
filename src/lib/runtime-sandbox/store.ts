/**
 * ═══ RUNTIME SANDBOX STORE (migration 34) ══════════════════════════════════
 *
 * Typed wrappers around the lifecycle RPCs. The caller supplies the client:
 *
 *   · the authenticated routes use the caller's own RLS-scoped client, so the
 *     RPCs' ownership check and the row policies are the boundary;
 *   · the worker's bounded expiry sweep uses the confined service-role client.
 *
 * ⚠️ NO PROVIDER KEY APPEARS HERE. This module moves already-sanitized rows.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  isRuntimeFramework,
  type RuntimeFramework,
  isRuntimeSandboxState,
  type RuntimeSandboxRecord,
  type RuntimeSandboxState,
} from "./types";
import { previewHostFromUrl, previewHostMatchesPort } from "./policy";

export type RuntimeStoreFailure = { ok: false; error: string; code?: string };
export type RuntimeStoreResult<T> = { ok: true; data: T } | RuntimeStoreFailure;

export function isRuntimeStoreFailure<T>(
  result: RuntimeStoreResult<T>,
): result is RuntimeStoreFailure {
  return result.ok === false;
}

export const RUNTIME_ROW_COLUMNS = [
  "id",
  "project_id",
  "run_id",
  "provider",
  "provider_sandbox_id",
  "framework",
  "state",
  "source_hash",
  "synced_paths",
  "port",
  "preview_url",
  "failure_code",
  "failure_reason",
  "logs",
  "diagnostics",
  "install_ms",
  "startup_ms",
  "command_count",
  "max_lifetime_seconds",
  "created_at",
  "updated_at",
  "last_activity_at",
  "expires_at",
  "stopped_at",
].join(",");

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").slice(0, 1000)
    : [];
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parse one RPC row (camelCase) into the server-side record. */
export function normalizeRuntimeSandboxRecord(value: unknown): RuntimeSandboxRecord | null {
  const row = recordOf(value);
  if (!row) return null;
  if (typeof row.id !== "string" || typeof row.projectId !== "string") return null;
  if (!isRuntimeSandboxState(row.state)) return null;
  if (!isRuntimeFramework(row.framework)) return null;
  /**
   * ⚠️ A STORED PREVIEW URL IS RE-VALIDATED ON READ. The owner can call the
   * update RPC directly, so a forged row must never turn into an iframe target:
   * only a canonical `https://<label>.e2b.app` URL whose label belongs to the
   * port Mavly started survives normalization. A host minted for another port
   * is discarded, so a row cannot point the frame at a different service.
   */
  const port = numberOrNull(row.port);
  const storedPreviewUrl = stringOrNull(row.previewUrl);
  const previewHost = previewHostFromUrl(storedPreviewUrl);
  const previewUrl =
    previewHost && previewHostMatchesPort(previewHost, port) ? storedPreviewUrl : null;

  return {
    id: row.id,
    projectId: row.projectId,
    runId: stringOrNull(row.runId),
    provider: "e2b",
    sandboxId: stringOrNull(row.sandboxId),
    framework: row.framework,
    state: row.state,
    sourceHash: stringOrNull(row.sourceHash),
    syncedPaths: stringArray(row.syncedPaths),
    port,
    previewUrl,
    failureCode: stringOrNull(row.failureCode),
    failureReason: stringOrNull(row.failureReason),
    logs: typeof row.logs === "string" ? row.logs.slice(-16_384) : "",
    diagnostics: recordOf(row.diagnostics) ?? {},
    installMs: numberOrNull(row.installMs),
    startupMs: numberOrNull(row.startupMs),
    commandCount: numberOrNull(row.commandCount) ?? 0,
    maxLifetimeSeconds: numberOrNull(row.maxLifetimeSeconds) ?? 1800,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
    lastActivityAt: typeof row.lastActivityAt === "string" ? row.lastActivityAt : "",
    expiresAt: typeof row.expiresAt === "string" ? row.expiresAt : "",
    stoppedAt: stringOrNull(row.stoppedAt),
  };
}

/** Parse a snake_case table row, used by the owner-visible read. */
export function normalizeRuntimeSandboxRow(value: unknown): RuntimeSandboxRecord | null {
  const row = recordOf(value);
  if (!row) return null;
  return normalizeRuntimeSandboxRecord({
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    sandboxId: row.provider_sandbox_id,
    framework: row.framework,
    state: row.state,
    sourceHash: row.source_hash,
    syncedPaths: row.synced_paths,
    port: row.port,
    previewUrl: row.preview_url,
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    logs: row.logs,
    diagnostics: row.diagnostics,
    installMs: row.install_ms,
    startupMs: row.startup_ms,
    commandCount: row.command_count,
    maxLifetimeSeconds: row.max_lifetime_seconds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    expiresAt: row.expires_at,
    stoppedAt: row.stopped_at,
  });
}

function isMissingFunction(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  return (
    /function .*does not exist|Could not find the function/i.test(error.message ?? "") ||
    error.code === "PGRST202" ||
    error.code === "42883"
  );
}

function mapRpcFailure(scope: string, error: { message?: string; code?: string }): RuntimeStoreFailure {
  const message = error.message ?? `${scope} failed`;
  if (isMissingFunction(error)) {
    const cleanupMigration = scope.includes("runtime sandbox cleanup");
    return {
      ok: false,
      error: cleanupMigration
        ? "Reliable runtime cleanup needs supabase/migrations/58_runtime_sandbox_cleanup_reliability.sql."
        : "Live runtime previews need database migration 64. Apply supabase/migrations/64_runtime_sandbox_hardening.sql.",
      code: "MIGRATION_REQUIRED",
    };
  }
  if (/SERVICE_ROLE_REQUIRED/i.test(message)) {
    return {
      ok: false,
      error:
        "Live runtime previews require the server deployment to hold SUPABASE_SERVICE_ROLE_KEY for lifecycle writes (migration 64).",
      code: "RUNTIME_SANDBOX_NOT_CONFIGURED",
    };
  }
  if (error.code === "42501" || /PROJECT_FORBIDDEN/i.test(message)) {
    return { ok: false, error: "You don't have access to this project.", code: "FORBIDDEN" };
  }
  if (/RUNTIME_PLATFORM_CAPACITY|RUNTIME_SANDBOX_PLATFORM_CAPACITY/i.test(message)) {
    return {
      ok: false,
      error:
        "The platform's live-preview capacity is currently full. This is a deployment limit, not a problem with your project. Try again later.",
      code: "RUNTIME_PLATFORM_CAPACITY",
    };
  }
  if (/RUNTIME_SANDBOX_RATE_LIMITED/i.test(message)) {
    return {
      ok: false,
      error: "This project has started too many live previews recently. Try again later.",
      code: "RUNTIME_SANDBOX_RATE_LIMITED",
    };
  }
  if (/RUNTIME_SANDBOX_QUOTA/i.test(message)) {
    return {
      ok: false,
      error: "You already have the maximum number of live sandboxes running.",
      code: "RUNTIME_SANDBOX_QUOTA",
    };
  }
  if (/RUNTIME_SANDBOX_TERMINAL|RUNTIME_(?:STATE_TRANSITION|STATE|PORT|PREVIEW|SOURCE|SANDBOX_ID)_INVALID|RUNTIME_PROJECT_TYPE_UNSUPPORTED/i.test(message)) {
    return {
      ok: false,
      error: "The runtime sandbox rejected an invalid lifecycle update.",
      code: "RUNTIME_SANDBOX_INVALID",
    };
  }
  return { ok: false, error: message, code: error.code };
}

export async function runtimeSandboxSchemaVersion(
  client: SupabaseClient,
): Promise<number | null> {
  const { data, error } = await client.rpc("runtime_sandbox_schema_version");
  if (error) {
    if (isMissingFunction(error)) return null;
    console.error("[runtime-sandbox] schema check:", error.message);
    return null;
  }
  const version = typeof data === "number" ? data : Number(data);
  return Number.isInteger(version) ? version : 0;
}

/** The owner-visible latest session for one project (RLS applies). */
export async function latestRuntimeSandbox(
  client: SupabaseClient,
  projectId: string,
): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>> {
  const { data, error } = await client
    .from("project_runtime_sandboxes")
    .select(RUNTIME_ROW_COLUMNS)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    if (isMissingFunction(error) || /does not exist/i.test(error.message ?? "")) {
      return {
        ok: false,
        error:
          "Live runtime previews need database migration 64. Apply supabase/migrations/64_runtime_sandbox_hardening.sql.",
        code: "MIGRATION_REQUIRED",
      };
    }
    return { ok: false, error: error.message, code: error.code };
  }
  return { ok: true, data: normalizeRuntimeSandboxRow(data) };
}

export interface BeginRuntimeSandboxInput {
  projectId: string;
  runId: string | null;
  provider: "e2b";
  framework: RuntimeFramework;
  sourceHash: string | null;
  maxLifetimeSeconds: number;
  maxActivePerUser: number;
  /** Platform-wide active ceiling, enforced atomically (migration 64). */
  maxActiveGlobal?: number;
  /** Per-user creation budget inside `creationWindowSeconds` (migration 64). */
  creationsPerWindow?: number;
  creationWindowSeconds?: number;
}

export interface BeginRuntimeSandboxAnswer {
  created: boolean;
  record: RuntimeSandboxRecord;
}

/**
 * Atomic admission. Migration 64's `begin_runtime_sandbox_v2` additionally
 * enforces a platform-wide active ceiling and a per-user creation-rate window,
 * both under the SAME advisory-lock discipline as the per-user quota, so a
 * concurrent burst cannot exceed either. The legacy 7-argument function remains
 * as a backward-compatible wrapper for an old caller during rollout.
 */
export async function beginRuntimeSandbox(
  client: SupabaseClient,
  input: BeginRuntimeSandboxInput,
): Promise<RuntimeStoreResult<BeginRuntimeSandboxAnswer>> {
  const { data, error } = await client.rpc("begin_runtime_sandbox_v2", {
    p_project_id: input.projectId,
    p_run_id: input.runId,
    p_provider: input.provider,
    p_framework: input.framework,
    p_source_hash: input.sourceHash,
    p_max_lifetime_seconds: input.maxLifetimeSeconds,
    p_max_active_per_user: input.maxActivePerUser,
    p_max_active_global: input.maxActiveGlobal ?? 20,
    p_creations_per_window: input.creationsPerWindow ?? 10,
    p_creation_window_seconds: input.creationWindowSeconds ?? 3600,
  });
  if (error) return mapRpcFailure("begin runtime sandbox", error);

  const answer = recordOf(data);
  const record = normalizeRuntimeSandboxRecord(answer?.sandbox);
  if (!answer || !record) {
    return {
      ok: false,
      error: "The runtime sandbox store returned an unexpected record.",
      code: "UNKNOWN",
    };
  }
  return { ok: true, data: { created: answer.created === true, record } };
}

export interface UpdateRuntimeSandboxInput {
  id: string;
  state?: RuntimeSandboxState;
  sandboxId?: string | null;
  port?: number | null;
  previewUrl?: string | null;
  failureCode?: string | null;
  failureReason?: string | null;
  logs?: string | null;
  diagnostics?: Record<string, unknown> | null;
  syncedPaths?: string[] | null;
  installMs?: number | null;
  startupMs?: number | null;
  extendSeconds?: number | null;
}

export async function updateRuntimeSandbox(
  client: SupabaseClient,
  input: UpdateRuntimeSandboxInput,
): Promise<RuntimeStoreResult<RuntimeSandboxRecord>> {
  const { data, error } = await client.rpc("update_runtime_sandbox", {
    p_id: input.id,
    p_state: input.state ?? null,
    p_sandbox_id: input.sandboxId ?? null,
    p_port: input.port ?? null,
    p_preview_url: input.previewUrl ?? null,
    p_failure_code: input.failureCode ?? null,
    p_failure_reason: input.failureReason ?? null,
    p_logs: input.logs ?? null,
    p_diagnostics: input.diagnostics ?? null,
    p_synced_paths: input.syncedPaths ?? null,
    p_install_ms: input.installMs ?? null,
    p_startup_ms: input.startupMs ?? null,
    p_extend_seconds: input.extendSeconds ?? null,
  });
  if (error) return mapRpcFailure("update runtime sandbox", error);

  const record = normalizeRuntimeSandboxRecord(data);
  if (!record) {
    return {
      ok: false,
      error: "The runtime sandbox no longer exists.",
      code: "NOT_FOUND",
    };
  }
  return { ok: true, data: record };
}

export interface SyncRuntimeSandboxInput {
  id: string;
  sourceHash: string;
  syncedPaths: string[];
  logs: string;
  diagnostics: Record<string, unknown>;
  extendSeconds: number | null;
}

/**
 * Persist a live-file sync (migration 57). This RPC updates only the source
 * hash, synced-path manifest, bounded log/diagnostics and expiry of an
 * already-`ready` row; it cannot change state or preview URL.
 */
export async function syncRuntimeSandbox(
  client: SupabaseClient,
  input: SyncRuntimeSandboxInput,
): Promise<RuntimeStoreResult<RuntimeSandboxRecord>> {
  const { data, error } = await client.rpc("sync_runtime_sandbox", {
    p_id: input.id,
    p_source_hash: input.sourceHash,
    p_synced_paths: input.syncedPaths,
    p_logs: input.logs,
    p_diagnostics: input.diagnostics,
    p_extend_seconds: input.extendSeconds,
  });
  if (error) return mapRpcFailure("sync runtime sandbox", error);
  const record = normalizeRuntimeSandboxRecord(data);
  if (!record) {
    return {
      ok: false,
      error: "The runtime sandbox no longer exists.",
      code: "NOT_FOUND",
    };
  }
  return { ok: true, data: record };
}

export async function stopRuntimeSandbox(
  client: SupabaseClient,
  projectId: string,
  id: string,
): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>> {
  const { data, error } = await client.rpc("stop_runtime_sandbox", {
    p_project_id: projectId,
    p_id: id,
  });
  if (error) return mapRpcFailure("stop runtime sandbox", error);
  return { ok: true, data: normalizeRuntimeSandboxRecord(data) };
}

export interface ExpiredRuntimeSandbox {
  id: string;
  projectId: string;
  sandboxId: string | null;
}

export async function expireRuntimeSandboxes(
  client: SupabaseClient,
  limit = 20,
): Promise<RuntimeStoreResult<ExpiredRuntimeSandbox[]>> {
  const { data, error } = await client.rpc("expire_runtime_sandboxes", {
    p_limit: limit,
  });
  if (error) return mapRpcFailure("expire runtime sandboxes", error);
  if (!Array.isArray(data)) return { ok: true, data: [] };
  return {
    ok: true,
    data: data
      .map((entry) => {
        const row = recordOf(entry);
        if (!row || typeof row.id !== "string" || typeof row.projectId !== "string") return null;
        return {
          id: row.id,
          projectId: row.projectId,
          sandboxId: stringOrNull(row.sandboxId),
        };
      })
      .filter((entry): entry is ExpiredRuntimeSandbox => entry !== null),
  };
}

export interface StaleRuntimeSandbox {
  id: string;
  projectId: string;
  sandboxId: string | null;
  staleSeconds: number;
}

/**
 * Service-role-only stale-start recovery (migration 64). A row that has not
 * recorded progress for longer than the derived start budget is marked failed
 * and queued for provider cleanup. Postgres decides which rows are stale from a
 * supplied threshold, so two sweeps cannot both abandon one start.
 */
export async function failStaleRuntimeSandboxes(
  client: SupabaseClient,
  staleSeconds: number,
  limit = 10,
): Promise<RuntimeStoreResult<StaleRuntimeSandbox[]>> {
  const { data, error } = await client.rpc("fail_stale_runtime_sandboxes", {
    p_stale_seconds: staleSeconds,
    p_limit: limit,
  });
  if (error) return mapRpcFailure("fail stale runtime sandboxes", error);
  if (!Array.isArray(data)) return { ok: true, data: [] };
  return {
    ok: true,
    data: data
      .map((entry) => {
        const row = recordOf(entry);
        if (!row || typeof row.id !== "string" || typeof row.projectId !== "string") return null;
        return {
          id: row.id,
          projectId: row.projectId,
          sandboxId: stringOrNull(row.sandboxId),
          staleSeconds: numberOrNull(row.staleSeconds) ?? 0,
        };
      })
      .filter((entry): entry is StaleRuntimeSandbox => entry !== null),
  };
}

export interface RuntimeSandboxCleanupBacklog {
  pending: number;
  processing: number;
  oldestSeconds: number;
  failedAttempts: number;
}

/** Service-role-only cleanup-outbox backlog snapshot (migration 64). */
export async function runtimeSandboxCleanupBacklog(
  client: SupabaseClient,
): Promise<RuntimeStoreResult<RuntimeSandboxCleanupBacklog>> {
  const { data, error } = await client.rpc("runtime_sandbox_cleanup_backlog");
  if (error) return mapRpcFailure("runtime sandbox cleanup backlog", error);
  const row = recordOf(data);
  if (!row) {
    return {
      ok: false,
      error: "The runtime cleanup store returned an unexpected backlog record.",
      code: "UNKNOWN",
    };
  }
  return {
    ok: true,
    data: {
      pending: numberOrNull(row.pending) ?? 0,
      processing: numberOrNull(row.processing) ?? 0,
      oldestSeconds: numberOrNull(row.oldestSeconds) ?? 0,
      failedAttempts: numberOrNull(row.failedAttempts) ?? 0,
    },
  };
}

export interface RuntimeSandboxCleanupJob {
  id: string;
  sandboxId: string;
  projectId: string;
  runtimeSandboxId: string | null;
  claimToken: string;
}

export async function enqueueRuntimeSandboxCleanup(
  client: SupabaseClient,
  runtimeSandboxId: string,
): Promise<RuntimeStoreResult<{ id: string; sandboxId: string } | null>> {
  const { data, error } = await client.rpc("enqueue_runtime_sandbox_cleanup", {
    p_runtime_sandbox_id: runtimeSandboxId,
  });
  if (error) return mapRpcFailure("enqueue runtime sandbox cleanup", error);
  if (data === null) return { ok: true, data: null };
  const row = recordOf(data);
  if (!row || typeof row.id !== "string" || typeof row.sandboxId !== "string") {
    return {
      ok: false,
      error: "The runtime cleanup store returned an unexpected record.",
      code: "UNKNOWN",
    };
  }
  return { ok: true, data: { id: row.id, sandboxId: row.sandboxId } };
}

export async function recordRuntimeSandboxCleanup(
  client: SupabaseClient,
  input: {
    runtimeSandboxId: string;
    sandboxId: string;
    projectId: string;
    ownerUserId: string;
    reason: "start_failed" | "owner_stop";
  },
): Promise<RuntimeStoreResult<{ id: string; sandboxId: string }>> {
  const { data, error } = await client.rpc("record_runtime_sandbox_cleanup", {
    p_runtime_sandbox_id: input.runtimeSandboxId,
    p_sandbox_id: input.sandboxId,
    p_project_id: input.projectId,
    p_owner_user_id: input.ownerUserId,
    p_reason: input.reason,
  });
  if (error) return mapRpcFailure("record runtime sandbox cleanup", error);
  const row = recordOf(data);
  if (!row || typeof row.id !== "string" || typeof row.sandboxId !== "string") {
    return {
      ok: false,
      error: "The runtime cleanup store returned an unexpected record.",
      code: "UNKNOWN",
    };
  }
  return { ok: true, data: { id: row.id, sandboxId: row.sandboxId } };
}

export async function claimRuntimeSandboxCleanupJobs(
  client: SupabaseClient,
  limit = 5,
): Promise<RuntimeStoreResult<RuntimeSandboxCleanupJob[]>> {
  const { data, error } = await client.rpc("claim_runtime_sandbox_cleanup_jobs", {
    p_limit: limit,
  });
  if (error) return mapRpcFailure("claim runtime sandbox cleanup jobs", error);
  if (!Array.isArray(data)) {
    return {
      ok: false,
      error: "The runtime cleanup store returned an unexpected job list.",
      code: "UNKNOWN",
    };
  }

  const jobs: RuntimeSandboxCleanupJob[] = [];
  for (const entry of data) {
    const row = recordOf(entry);
    if (
      !row ||
      typeof row.id !== "string" ||
      typeof row.sandboxId !== "string" ||
      typeof row.projectId !== "string" ||
      typeof row.claimToken !== "string"
    ) {
      continue;
    }
    jobs.push({
      id: row.id,
      sandboxId: row.sandboxId,
      projectId: row.projectId,
      runtimeSandboxId:
        typeof row.runtimeSandboxId === "string" ? row.runtimeSandboxId : null,
      claimToken: row.claimToken,
    });
  }
  return { ok: true, data: jobs };
}

export async function retryRuntimeSandboxCleanupJob(
  client: SupabaseClient,
  id: string,
  claimToken: string,
  errorCode: string,
): Promise<RuntimeStoreResult<boolean>> {
  const { data, error } = await client.rpc("retry_runtime_sandbox_cleanup_job", {
    p_id: id,
    p_claim_token: claimToken,
    p_error_code: errorCode,
  });
  if (error) return mapRpcFailure("retry runtime sandbox cleanup job", error);
  return { ok: true, data: data === true };
}

export async function completeRuntimeSandboxCleanupJob(
  client: SupabaseClient,
  input: {
    id: string;
    claimToken?: string | null;
    ownerUserId?: string | null;
  },
): Promise<RuntimeStoreResult<boolean>> {
  const { data, error } = await client.rpc("complete_runtime_sandbox_cleanup_job", {
    p_id: input.id,
    p_claim_token: input.claimToken ?? null,
    p_owner_user_id: input.ownerUserId ?? null,
  });
  if (error) return mapRpcFailure("complete runtime sandbox cleanup job", error);
  return { ok: true, data: data === true };
}

/**
 * The interface the service depends on. Production builds it from one client;
 * tests supply an in-memory implementation so no Supabase or provider call is
 * needed.
 */
export interface RuntimeSandboxStore {
  schemaVersion(): Promise<number | null>;
  latest(projectId: string): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>>;
  begin(input: BeginRuntimeSandboxInput): Promise<RuntimeStoreResult<BeginRuntimeSandboxAnswer>>;
  update(input: UpdateRuntimeSandboxInput): Promise<RuntimeStoreResult<RuntimeSandboxRecord>>;
  sync(input: SyncRuntimeSandboxInput): Promise<RuntimeStoreResult<RuntimeSandboxRecord>>;
  stop(projectId: string, id: string): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>>;
  enqueueCleanup?(
    runtimeSandboxId: string,
  ): Promise<RuntimeStoreResult<{ id: string; sandboxId: string } | null>>;
  /** Service-role-only (migration 64); absent in an in-memory test store. */
  expire?(limit: number): Promise<RuntimeStoreResult<ExpiredRuntimeSandbox[]>>;
  failStale?(staleSeconds: number, limit: number): Promise<RuntimeStoreResult<StaleRuntimeSandbox[]>>;
  cleanupBacklog?(): Promise<RuntimeStoreResult<RuntimeSandboxCleanupBacklog>>;
}

/**
 * Build the production store.
 *
 * ⚠️ `lifecycleClient` is the SERVER-ROLE client used for lifecycle writes.
 * Migration 64 revokes `update_runtime_sandbox` from `authenticated`: a browser
 * can request a start/stop, but only the server may move a lifecycle row. The
 * owner-scoped reads and the owner start/stop/sync RPCs keep using the caller's
 * client, so ownership is still checked by Postgres.
 */
export function createSupabaseRuntimeStore(
  client: SupabaseClient,
  lifecycleClient: SupabaseClient = client,
): RuntimeSandboxStore {
  return {
    schemaVersion: () => runtimeSandboxSchemaVersion(client),
    latest: (projectId) => latestRuntimeSandbox(client, projectId),
    begin: (input) => beginRuntimeSandbox(client, input),
    update: (input) => updateRuntimeSandbox(lifecycleClient, input),
    sync: (input) => syncRuntimeSandbox(client, input),
    stop: (projectId, id) => stopRuntimeSandbox(client, projectId, id),
    enqueueCleanup: (id) => enqueueRuntimeSandboxCleanup(client, id),
    expire: (limit) => expireRuntimeSandboxes(client, limit),
    failStale: (staleSeconds, limit) =>
      failStaleRuntimeSandboxes(client, staleSeconds, limit),
    cleanupBacklog: () => runtimeSandboxCleanupBacklog(client),
  };
}
