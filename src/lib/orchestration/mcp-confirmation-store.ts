/**
 * ═══ MCP TOOL CONFIRMATIONS — STORE ═════════════════════════════════════════
 *
 * Every read and write here uses the CALLER'S RLS client. The table has no
 * authenticated INSERT/UPDATE/DELETE grant: the SECURITY DEFINER RPCs in migration
 * 98 check `auth.uid()` ownership themselves, and `consume_mcp_tool_confirmation`
 * is the single atomic claim.
 *
 * ⚠️ THE CONFIRMATION ID IS NOT A CAPABILITY. Holding one proves nothing. The
 * consume RPC re-checks the project, tool and argument hash that the MCP executor
 * re-derived from the current call, so a stolen id cannot be replayed against
 * different arguments or a different project.
 *
 * ⚠️ THIS IS A SIBLING OF `src/lib/orchestration/approval-store.ts`, NOT A
 * REPLACEMENT. That store binds an approval to a deployable artifact (target +
 * snapshot + source hash) and is consumed by the deploy path. This one binds an
 * approval to a tool invocation (tool name + argument hash). They share the same
 * discipline — owner-scoped RPCs, atomic consume, fail-closed codes — because they
 * are the same idea applied to two different units of work.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { PermissionScope } from "@/lib/mcp/tool-permissions";

/** The environments a confirmation can target. */
export const CONFIRMATION_ENVIRONMENTS = ["preview", "staging", "production"] as const;
export type ConfirmationEnvironment = (typeof CONFIRMATION_ENVIRONMENTS)[number];

export const CONFIRMATION_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
] as const;
export type ConfirmationStatus = (typeof CONFIRMATION_STATUSES)[number];

export type ConfirmationStoreCode =
  | "unavailable"
  | "migration_required"
  | "unauthorized"
  | "not_found"
  | "validation"
  | "expired"
  | "denied"
  | "consumed"
  | "mismatch"
  | "error";

export interface ConfirmationStoreFailure {
  ok: false;
  code: ConfirmationStoreCode;
  error: string;
}

export type ConfirmationStoreResult<T> =
  | { ok: true; data: T }
  | ConfirmationStoreFailure;

export function isConfirmationStoreFailure<T>(
  result: ConfirmationStoreResult<T>,
): result is ConfirmationStoreFailure {
  return result.ok === false;
}

export interface ConfirmationRow {
  id: string;
  project_id: string;
  user_id: string;
  tool_name: string;
  arguments_hash: string;
  scope: PermissionScope;
  environment: ConfirmationEnvironment;
  impact: Record<string, unknown>;
  status: ConfirmationStatus;
  requested_by: string;
  decided_by: string | null;
  decided_at: string | null;
  consumed_at: string | null;
  expires_at: string;
  created_at: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

const CONFIRMATION_COLUMNS =
  "id,project_id,user_id,tool_name,arguments_hash,scope,environment,impact,status,requested_by,decided_by,decided_at,consumed_at,expires_at,created_at";

function failure(code: ConfirmationStoreCode, error: string): ConfirmationStoreFailure {
  return { ok: false, code, error };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mapError(
  scope: string,
  error: { code?: string; message?: string } | null,
): ConfirmationStoreFailure {
  const code = error?.code ?? "unknown";
  console.warn(`[mcp] confirmation ${scope} failed (${code})`);
  if (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    (error?.message ?? "").toLowerCase().includes("could not find the function")
  ) {
    return failure(
      "migration_required",
      "MCP tool confirmations are not installed. Apply supabase/migrations/98_mcp_tool_confirmations.sql.",
    );
  }
  if (code === "28000" || code === "42501") {
    return failure("unauthorized", "This project is not authorized for that confirmation.");
  }
  return failure("error", "Could not complete the confirmation operation.");
}

/** Map an RPC's own `code` string onto the store's closed set. */
function rpcCode(value: unknown): ConfirmationStoreCode {
  switch (value) {
    case "not_found":
    case "unauthorized":
    case "validation":
    case "expired":
    case "denied":
    case "consumed":
    case "mismatch":
      return value;
    default:
      return "error";
  }
}

function confirmationFromRow(row: Record<string, unknown>): ConfirmationRow {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    user_id: String(row.user_id),
    tool_name: String(row.tool_name),
    arguments_hash: String(row.arguments_hash),
    scope: row.scope as PermissionScope,
    environment: row.environment as ConfirmationEnvironment,
    impact: record(row.impact) ?? {},
    status: row.status as ConfirmationStatus,
    requested_by: String(row.requested_by),
    decided_by: typeof row.decided_by === "string" ? row.decided_by : null,
    decided_at: typeof row.decided_at === "string" ? row.decided_at : null,
    consumed_at: typeof row.consumed_at === "string" ? row.consumed_at : null,
    expires_at: String(row.expires_at),
    created_at: String(row.created_at),
  };
}

async function resolveClient(client?: SupabaseClient | null): Promise<SupabaseClient | null> {
  return client ?? (await createSupabaseServerClient());
}

// ── Request ─────────────────────────────────────────────────────────────────

export interface RequestConfirmationInput {
  projectId: string;
  toolName: string;
  argumentsHash: string;
  scope: PermissionScope;
  environment: ConfirmationEnvironment;
  impact: Record<string, unknown>;
  expiresAt: string;
}

export async function requestToolConfirmation(
  input: RequestConfirmationInput,
  client?: SupabaseClient | null,
): Promise<ConfirmationStoreResult<ConfirmationRow>> {
  // ⚠️ Cheap local rejection before a round trip. The RPC re-checks all of it.
  if (!SHA256.test(input.argumentsHash)) {
    return failure("validation", "Invalid argument hash.");
  }
  if (!/^mavly_[a-z0-9_]{1,80}$/.test(input.toolName)) {
    return failure("validation", "Invalid tool name.");
  }

  const supabase = await resolveClient(client);
  if (!supabase) return failure("unavailable", "Supabase is not configured.");

  const { data, error } = await supabase.rpc("request_mcp_tool_confirmation", {
    p_project_id: input.projectId,
    p_tool_name: input.toolName,
    p_arguments_hash: input.argumentsHash,
    p_scope: input.scope,
    p_environment: input.environment,
    p_impact: input.impact,
    p_expires_at: input.expiresAt,
  });
  if (error) return mapError("request", error);

  const payload = record(data);
  const row = record(payload?.confirmation);
  if (payload?.ok !== true || !row) {
    return failure(
      rpcCode(payload?.code),
      typeof payload?.error === "string" ? payload.error : "The confirmation was refused.",
    );
  }
  return { ok: true, data: confirmationFromRow(row) };
}

// ── Decide ──────────────────────────────────────────────────────────────────

export async function decideToolConfirmation(
  confirmationId: string,
  approve: boolean,
  client?: SupabaseClient | null,
): Promise<ConfirmationStoreResult<ConfirmationRow>> {
  if (!UUID.test(confirmationId)) {
    return failure("not_found", "No such confirmation exists.");
  }
  const supabase = await resolveClient(client);
  if (!supabase) return failure("unavailable", "Supabase is not configured.");

  const { data, error } = await supabase.rpc("decide_mcp_tool_confirmation", {
    p_confirmation_id: confirmationId,
    p_approve: approve,
  });
  if (error) return mapError("decide", error);

  const payload = record(data);
  const row = record(payload?.confirmation);
  if (payload?.ok !== true || !row) {
    return failure(
      rpcCode(payload?.code),
      typeof payload?.error === "string" ? payload.error : "The decision was refused.",
    );
  }
  return { ok: true, data: confirmationFromRow(row) };
}

// ── Consume ─────────────────────────────────────────────────────────────────

export interface ConsumeConfirmationInput {
  confirmationId: string;
  projectId: string;
  toolName: string;
  argumentsHash: string;
}

export interface ConsumeConfirmationResult {
  consumedAt: string;
  scope: PermissionScope;
  environment: ConfirmationEnvironment;
}

export async function consumeToolConfirmation(
  input: ConsumeConfirmationInput,
  client?: SupabaseClient | null,
): Promise<ConfirmationStoreResult<ConsumeConfirmationResult>> {
  if (!UUID.test(input.confirmationId)) {
    return failure("not_found", "No such confirmation exists.");
  }
  if (!SHA256.test(input.argumentsHash)) {
    return failure("validation", "Invalid argument hash.");
  }
  const supabase = await resolveClient(client);
  if (!supabase) return failure("unavailable", "Supabase is not configured.");

  const { data, error } = await supabase.rpc("consume_mcp_tool_confirmation", {
    p_confirmation_id: input.confirmationId,
    p_project_id: input.projectId,
    p_tool_name: input.toolName,
    p_arguments_hash: input.argumentsHash,
  });
  if (error) return mapError("consume", error);

  const payload = record(data);
  if (payload?.ok !== true) {
    return failure(
      rpcCode(payload?.code),
      typeof payload?.error === "string" ? payload.error : "The confirmation was refused.",
    );
  }
  return {
    ok: true,
    data: {
      consumedAt:
        typeof payload.consumedAt === "string" ? payload.consumedAt : new Date().toISOString(),
      scope: payload.scope as PermissionScope,
      environment: payload.environment as ConfirmationEnvironment,
    },
  };
}

// ── Read ────────────────────────────────────────────────────────────────────

export async function listToolConfirmations(
  projectId: string,
  client?: SupabaseClient | null,
  limit = 20,
): Promise<ConfirmationStoreResult<ConfirmationRow[]>> {
  const supabase = await resolveClient(client);
  if (!supabase) return failure("unavailable", "Supabase is not configured.");

  const { data, error } = await supabase
    .from("mcp_tool_confirmations")
    .select(CONFIRMATION_COLUMNS)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(50, limit)));
  if (error) return mapError("list", error);
  return {
    ok: true,
    data: (data ?? []).map((row) => confirmationFromRow(row as Record<string, unknown>)),
  };
}

export async function getToolConfirmation(
  projectId: string,
  confirmationId: string,
  client?: SupabaseClient | null,
): Promise<ConfirmationStoreResult<ConfirmationRow | null>> {
  if (!UUID.test(confirmationId)) {
    return failure("not_found", "No such confirmation exists.");
  }
  const supabase = await resolveClient(client);
  if (!supabase) return failure("unavailable", "Supabase is not configured.");

  const { data, error } = await supabase
    .from("mcp_tool_confirmations")
    .select(CONFIRMATION_COLUMNS)
    .eq("project_id", projectId)
    .eq("id", confirmationId)
    .maybeSingle();
  if (error) return mapError("read", error);
  return {
    ok: true,
    data: data ? confirmationFromRow(data as Record<string, unknown>) : null,
  };
}
