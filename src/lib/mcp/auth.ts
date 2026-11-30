/**
 * ═══ MAVLY MCP — AUTHENTICATION ═════════════════════════════════════════════
 *
 * Resolves the authenticated principal for an MCP request.
 *
 * ── THE ONE RULE ────────────────────────────────────────────────────────────
 *
 * ⚠️ THE PRINCIPAL COMES FROM A VERIFIED SESSION, NEVER FROM THE REQUEST BODY.
 *
 * No tool argument, no header, no resource URI and no model output may name the
 * user. `getCurrentUser()` calls Supabase's `getUser()`, which validates the token
 * against the auth server — a cookie that merely exists is not a session.
 *
 * ── WHY THERE IS NO TOKEN PATH ──────────────────────────────────────────────
 *
 * The brief asks for OAuth or a scoped API key for third-party clients. The audit
 * established that Mavly's scoped key system was decommissioned in migration 27 and
 * no OAuth authorization server exists. Rather than invent a credential system in a
 * security-sensitive subsystem, this module supports exactly one honest mechanism —
 * the session — and reports `no_credential` for anything else.
 *
 * The permission model is already scope-based, so adding a token layer later means
 * changing this file, not the tools.
 */

import { getCurrentUser } from "@/lib/supabase/server";

import type { PermissionScope } from "./tool-permissions";

// ── Principal ───────────────────────────────────────────────────────────────

export interface McpPrincipal {
  userId: string;
  email: string | null;
  /** Scopes this principal holds for this request. */
  scopes: PermissionScope[];
  /** How the principal was authenticated. */
  method: "session";
  /**
   * Project ids this principal may act on. `null` means "any project the principal
   * owns", which is still re-checked per request — this is a narrowing hint, never
   * an authorization.
   */
  projectIds: string[] | null;
}

export type McpAuthFailureCode =
  | "no_credential"
  | "invalid_credential"
  | "expired_credential"
  | "auth_unavailable"
  | "insufficient_scope";

export interface McpAuthFailure {
  ok: false;
  code: McpAuthFailureCode;
  message: string;
  /** HTTP status the transport should use. */
  status: number;
}

export type McpAuthResult = { ok: true; principal: McpPrincipal } | McpAuthFailure;

function authFailure(
  code: McpAuthFailureCode,
  message: string,
  status: number,
): McpAuthFailure {
  return { ok: false, code, message, status };
}

// ── Scope derivation ────────────────────────────────────────────────────────

/**
 * Scopes a session-authenticated owner holds.
 *
 * ⚠️ A SESSION IS THE OWNER'S OWN AUTHORITY, NOT AN UNLIMITED ONE. The owner of a
 * project may read, write and deploy their own project. They may not perform
 * destructive operations through MCP unless that is separately enabled, because a
 * model-driven client should not be able to delete a runtime on the strength of a
 * cookie alone.
 */
export function scopesForSession(env: NodeJS.ProcessEnv = process.env): PermissionScope[] {
  const scopes: PermissionScope[] = ["read"];

  const mutations = parseBoolean(env.MAVLY_MCP_ALLOW_MUTATIONS);
  if (mutations) scopes.push("write");

  const production = parseBoolean(env.MAVLY_MCP_ALLOW_PRODUCTION);
  if (production && mutations) scopes.push("deploy");

  // ⚠️ `destructive` IS NEVER GRANTED FROM A SESSION. It requires an explicit,
  // separately-issued credential that does not exist yet. This is deliberate: the
  // brief asks for an elevated permission, and the honest implementation is to have
  // the level exist and be unreachable rather than to hand it out.
  return scopes;
}

function parseBoolean(raw: string | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

// ── Resolution ──────────────────────────────────────────────────────────────

export interface ResolvePrincipalOptions {
  /** Injected for tests. Production uses `getCurrentUser`. */
  resolveUser?: () => Promise<{ id: string; email?: string | null } | null>;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the principal for this request.
 *
 * ⚠️ NO CREDENTIAL IS A REFUSAL, NOT AN ANONYMOUS PRINCIPAL. There is no anonymous
 * MCP mode; an unauthenticated request never reaches a tool.
 */
export async function resolveMcpPrincipal(
  options: ResolvePrincipalOptions = {},
): Promise<McpAuthResult> {
  const env = options.env ?? process.env;
  const resolveUser = options.resolveUser ?? getCurrentUser;

  let user: { id: string; email?: string | null } | null;
  try {
    user = await resolveUser();
  } catch {
    return authFailure(
      "auth_unavailable",
      "The authentication service could not be reached.",
      503,
    );
  }

  if (!user || typeof user.id !== "string" || user.id.trim() === "") {
    return authFailure(
      "no_credential",
      "MCP requires an authenticated Mavly session. Sign in and retry.",
      401,
    );
  }

  return {
    ok: true,
    principal: {
      userId: user.id,
      email: user.email ?? null,
      scopes: scopesForSession(env),
      method: "session",
      projectIds: null,
    },
  };
}

// ── Audience ────────────────────────────────────────────────────────────────

/**
 * Whether this request is from Mavly's own agent or an external client.
 *
 * ⚠️ EXTERNAL BY DEFAULT. An internal caller must prove itself with a server-set
 * header that a browser cannot forge, because the consequence of getting this wrong
 * is that a third-party client is treated as first-party.
 */
export const INTERNAL_CALLER_HEADER = "x-mavly-mcp-internal";

export function resolveAudience(input: {
  headers: Headers;
  /** Server-side secret proving an internal call. */
  internalSecret?: string | null;
}): "internal" | "external" {
  const presented = input.headers.get(INTERNAL_CALLER_HEADER);
  if (!presented || !input.internalSecret) return "external";
  // Constant-time-ish comparison; length check first to avoid leaking length.
  if (presented.length !== input.internalSecret.length) return "external";
  let mismatch = 0;
  for (let index = 0; index < presented.length; index += 1) {
    mismatch |= presented.charCodeAt(index) ^ input.internalSecret.charCodeAt(index);
  }
  return mismatch === 0 ? "internal" : "external";
}
