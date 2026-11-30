/**
 * ═══ MAVLY MCP — PERMISSIONS ════════════════════════════════════════════════
 *
 * The permission model. Four scopes, ordered, with a strict subset rule.
 *
 * ── THE ORDERING IS THE SECURITY PROPERTY ───────────────────────────────────
 *
 * `read ⊂ write ⊂ deploy ⊂ destructive`. A principal holding `deploy` may invoke
 * `read` and `write` tools; a principal holding `read` may invoke nothing else. The
 * subset check is a single function so it cannot drift between call sites.
 *
 * ⚠️ `destructive` IS NOT "deploy WITH A WARNING". It covers operations that remove
 * or replace something a user cannot trivially get back: deleting a runtime, removing
 * a secret, changing DNS. Those are separated so a token can be issued that deploys
 * but cannot delete.
 */

export const PERMISSION_SCOPES = ["read", "write", "deploy", "destructive"] as const;

export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

const SCOPE_RANK: Record<PermissionScope, number> = {
  read: 0,
  write: 1,
  deploy: 2,
  destructive: 3,
};

export function isPermissionScope(value: unknown): value is PermissionScope {
  return typeof value === "string" && (PERMISSION_SCOPES as readonly string[]).includes(value);
}

/**
 * Does `held` cover `required`?
 *
 * ⚠️ AN UNKNOWN SCOPE COVERS NOTHING. Failing closed here means a typo in a tool
 * declaration or a token's scope list cannot accidentally grant access.
 */
export function scopeCovers(held: PermissionScope, required: PermissionScope): boolean {
  const heldRank = SCOPE_RANK[held];
  const requiredRank = SCOPE_RANK[required];
  if (heldRank === undefined || requiredRank === undefined) return false;
  return heldRank >= requiredRank;
}

/** The highest scope in a set, or null when the set is empty or invalid. */
export function highestScope(scopes: readonly string[]): PermissionScope | null {
  let best: PermissionScope | null = null;
  for (const scope of scopes) {
    if (!isPermissionScope(scope)) continue;
    if (best === null || SCOPE_RANK[scope] > SCOPE_RANK[best]) best = scope;
  }
  return best;
}

/** Does any held scope cover the requirement? */
export function anyScopeCovers(
  held: readonly PermissionScope[],
  required: PermissionScope,
): boolean {
  return held.some((scope) => scopeCovers(scope, required));
}

// ── Tool classification ─────────────────────────────────────────────────────

/**
 * Who may call a tool.
 *
 * `internal` — Mavly's own agents, with server-verified context.
 * `external` — third-party MCP clients.
 * `both`     — either.
 *
 * ⚠️ THIS IS NOT A PERMISSION LEVEL. A tool can be `external` and `read`; the two
 * axes are independent. Conflating them would mean every external tool is privileged.
 */
export type McpAudience = "internal" | "external" | "both";

export function audienceAllows(audience: McpAudience, caller: "internal" | "external"): boolean {
  if (audience === "both") return true;
  return audience === caller;
}

/**
 * Whether a tool needs explicit user confirmation before it runs.
 *
 * ⚠️ CONFIRMATION IS REQUIRED BY DEFAULT FOR ANYTHING THAT MUTATES. A tool must opt
 * out deliberately, and the registry refuses a mutating tool that claims not to need
 * confirmation unless it also declares itself idempotent and non-destructive.
 */
export interface ConfirmationPolicy {
  required: boolean;
  /** Why confirmation is needed, shown to the user. */
  reason: string;
}

export function requiresConfirmation(input: {
  mutating: boolean;
  scope: PermissionScope;
  productionAffecting: boolean;
}): ConfirmationPolicy {
  if (input.scope === "destructive") {
    return { required: true, reason: "This operation removes or replaces data that cannot be trivially restored." };
  }
  if (input.productionAffecting) {
    return { required: true, reason: "This operation changes a production deployment." };
  }
  if (input.mutating) {
    return { required: true, reason: "This operation changes project state." };
  }
  return { required: false, reason: "Read-only." };
}
