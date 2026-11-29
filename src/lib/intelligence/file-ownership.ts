/**
 * ═══ FILE OWNERSHIP AND SAFE PARALLEL CODING ══════════════════════════════════
 *
 * Two coding models must NEVER concurrently write the same file. That is not a
 * preference, it is the one rule that makes parallel coding safe at all: two
 * models editing one file produce a last-writer-wins result where the loser's
 * work vanishes with no error anywhere.
 *
 * This module answers three questions and nothing else:
 *
 *   1. Do these tasks' declared file scopes overlap?
 *   2. If so, which tasks may still run together?
 *   3. If ownership cannot be established, what is the safe fallback?
 *
 * ═══⚠️ IT DOES NOT WRITE, CLAIM OR RESERVE ANYTHING ══════════════════════════
 *
 * There is no lock, no lease and no database row here. `generateApp` remains the
 * only writer of `project_files`, and the durable lease fence in migration 16 is
 * what actually prevents a stale worker from overwriting newer work. This module
 * is the PLANNING decision that keeps two concurrent model calls from being
 * pointed at one path in the first place. A lock would be a second concurrency
 * system beside the one that already exists, which is exactly what the
 * architecture forbids.
 *
 * ═══⚠️ THE BIAS IS ALWAYS TOWARDS SEQUENTIAL ═════════════════════════════════
 *
 * Every uncertain case resolves to "run these one at a time":
 *
 *   · a scope with no literal prefix (`**`, `*`) is refused as a wildcard that
 *     hides conflicts rather than being trusted;
 *   · two glob patterns are treated as overlapping unless their literal prefixes
 *     are provably disjoint;
 *   · a task that declares no paths at all is unknown ownership, and unknown
 *     ownership never runs in parallel.
 *
 * The cost of a wrong "sequential" is latency. The cost of a wrong "parallel" is
 * silently destroyed work. Those are not symmetric, so the tie goes one way.
 *
 * Pure: no I/O, no clock, no model.
 */

export const OWNERSHIP_SCHEMA_VERSION = 1 as const;

/** Which layer a task writes. Mirrors the Coder surface split. */
export type OwnershipSurface = "frontend" | "backend" | "shared";

export interface OwnershipClaim {
  taskId: string;
  surface: OwnershipSurface;
  /**
   * Concrete paths or glob patterns this task may write. A pattern is
   * `src/components/booking/**` style: literal segments, then optional wildcards.
   */
  paths: readonly string[];
  /** Where the claim came from, so a conflict can be traced to its source. */
  source: "manifest" | "classification" | "declared";
}

export type OwnershipConflictKind = "exact" | "glob_overlap" | "wildcard_scope";

export interface OwnershipConflict {
  /** The concrete path, or the two patterns that provably can match one path. */
  path: string;
  leftTaskId: string;
  rightTaskId: string;
  kind: OwnershipConflictKind;
  detail: string;
}

export interface OwnershipGroup {
  index: number;
  /** Tasks in this group may run concurrently: no two of them conflict. */
  taskIds: string[];
  surfaces: OwnershipSurface[];
  /** The union of the group's declared scopes, for the audit record. */
  paths: string[];
}

export type OwnershipPlan =
  | {
      ok: true;
      schemaVersion: typeof OWNERSHIP_SCHEMA_VERSION;
      groups: OwnershipGroup[];
      /** True when only one group exists, so the caller must not parallelise. */
      sequential: boolean;
      /** Every conflict found, even when it was resolved by grouping. */
      conflicts: OwnershipConflict[];
      reasons: string[];
    }
  | {
      ok: false;
      schemaVersion: typeof OWNERSHIP_SCHEMA_VERSION;
      reason: "no_claims" | "unknown_ownership";
      conflicts: OwnershipConflict[];
      reasons: string[];
    };

/** One normalized scope segment: a literal, or a wildcard. */
type Segment = { kind: "literal"; value: string } | { kind: "single" } | { kind: "deep" };

interface Scope {
  taskId: string;
  surface: OwnershipSurface;
  raw: string;
  segments: Segment[];
  /** Leading literal segments, before any wildcard. */
  prefix: string[];
  /** True when the scope ends in `**` and may match anything beneath. */
  openEnded: boolean;
  /** True when the scope has no literal prefix at all. */
  pureWildcard: boolean;
}

const WILDCARDS = new Set(["*", "**"]);

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").trim();
}

function parseScope(taskId: string, surface: OwnershipSurface, raw: string): Scope {
  const normalized = normalizePath(raw);
  const parts = normalized.split("/").filter((part) => part.length > 0);
  const segments: Segment[] = parts.map((part) => {
    if (part === "**") return { kind: "deep" };
    if (part === "*") return { kind: "single" };
    return { kind: "literal", value: part };
  });
  const prefix: string[] = [];
  for (const segment of segments) {
    if (segment.kind !== "literal") break;
    prefix.push(segment.value);
  }
  return {
    taskId,
    surface,
    raw: normalized,
    segments,
    prefix,
    openEnded: segments.length > 0 && segments[segments.length - 1]!.kind === "deep",
    pureWildcard: prefix.length === 0,
  };
}

function prefixIsPrefixOf(short: readonly string[], long: readonly string[]): boolean {
  if (short.length > long.length) return false;
  return short.every((value, index) => value === long[index]);
}

/**
 * Conservative overlap test.
 *
 * Two scopes overlap when one literal prefix contains the other, or when their
 * full segment lists are identical. Anything the test cannot settle is reported
 * as overlapping, because a false positive only costs latency.
 */
function scopesOverlap(a: Scope, b: Scope): OwnershipConflictKind | null {
  if (a.raw === b.raw) return "exact";

  const aHasWildcard = a.segments.some((segment) => segment.kind !== "literal");
  const bHasWildcard = b.segments.some((segment) => segment.kind !== "literal");

  /** Two fully literal paths are equal or disjoint. Nothing in between. */
  if (!aHasWildcard && !bHasWildcard) return null;

  /**
   * A wildcard scope whose literal prefix contains the other scope's prefix can
   * match one of its paths. `src/components/**` contains `src/components/ui`.
   */
  if (a.prefix.length > 0 && b.prefix.length > 0) {
    if (prefixIsPrefixOf(a.prefix, b.prefix) || prefixIsPrefixOf(b.prefix, a.prefix)) {
      return "glob_overlap";
    }
    /** Disjoint literal prefixes cannot match a common path. */
    return null;
  }

  /**
   * One side has no literal prefix. It was already refused as a pure wildcard
   * before this point, so reaching here means a malformed scope; treat it as
   * overlapping rather than guessing.
   */
  return "glob_overlap";
}

function conflictFor(a: Scope, b: Scope, kind: OwnershipConflictKind): OwnershipConflict {
  return {
    path: `${a.raw} ↔ ${b.raw}`,
    leftTaskId: a.taskId,
    rightTaskId: b.taskId,
    kind,
    detail:
      kind === "exact"
        ? `Both tasks declare the same scope ${a.raw}.`
        : `The scopes ${a.raw} and ${b.raw} can match a common path.`,
  };
}

/**
 * Build the ownership plan.
 *
 * A conflict does NOT fail the plan: it forces the conflicting tasks into
 * different groups, which the caller runs sequentially. Only a claim set that
 * cannot be reasoned about at all (no claims, or a wildcard scope) is refused.
 */
export function planFileOwnership(claims: readonly OwnershipClaim[]): OwnershipPlan {
  const reasons: string[] = [];
  const conflicts: OwnershipConflict[] = [];

  if (claims.length === 0) {
    return {
      ok: false,
      schemaVersion: OWNERSHIP_SCHEMA_VERSION,
      reason: "no_claims",
      conflicts,
      reasons: ["no_ownership_claims"],
    };
  }

  /** ⚠️ A WILDCARD SCOPE IS REFUSED, NOT TRUSTED. `**` claims everything, which
   * makes every other claim conflict and tells the caller nothing useful. */
  const wildcards = claims.filter((claim) =>
    claim.paths.some((path) => {
      const scope = parseScope(claim.taskId, claim.surface, path);
      return scope.pureWildcard;
    }),
  );
  if (wildcards.length > 0) {
    for (const claim of wildcards) {
      conflicts.push({
        path: claim.paths.join(","),
        leftTaskId: claim.taskId,
        rightTaskId: claim.taskId,
        kind: "wildcard_scope",
        detail: `Task ${claim.taskId} declares a wildcard scope with no literal prefix, which hides every conflict beneath it.`,
      });
    }
    return {
      ok: false,
      schemaVersion: OWNERSHIP_SCHEMA_VERSION,
      reason: "unknown_ownership",
      conflicts,
      reasons: ["wildcard_ownership_refused"],
    };
  }

  /** ⚠️ A TASK THAT DECLARES NOTHING IS UNKNOWN, NOT EMPTY. */
  const undeclared = claims.filter((claim) => claim.paths.length === 0);
  if (undeclared.length > 0) {
    for (const claim of undeclared) {
      conflicts.push({
        path: "",
        leftTaskId: claim.taskId,
        rightTaskId: claim.taskId,
        kind: "wildcard_scope",
        detail: `Task ${claim.taskId} declares no file scope, so its writes cannot be bounded.`,
      });
    }
    return {
      ok: false,
      schemaVersion: OWNERSHIP_SCHEMA_VERSION,
      reason: "unknown_ownership",
      conflicts,
      reasons: ["undeclared_ownership_refused"],
    };
  }

  const scopes: Scope[] = claims.flatMap((claim) =>
    claim.paths.map((path) => parseScope(claim.taskId, claim.surface, path)),
  );

  /** Pairwise conflict discovery, used both for grouping and for the audit. */
  const conflictingPairs = new Set<string>();
  for (let i = 0; i < scopes.length; i += 1) {
    for (let j = i + 1; j < scopes.length; j += 1) {
      const a = scopes[i]!;
      const b = scopes[j]!;
      if (a.taskId === b.taskId) continue;
      const kind = scopesOverlap(a, b);
      if (!kind) continue;
      conflicts.push(conflictFor(a, b, kind));
      conflictingPairs.add(`${a.taskId}|${b.taskId}`);
      conflictingPairs.add(`${b.taskId}|${a.taskId}`);
    }
  }

  /**
   * Greedy grouping in declaration order. A task joins the first group where it
   * conflicts with nobody already placed; otherwise it opens a new group. Order
   * is preserved so the caller's dependency order is never reordered.
   */
  const groups: OwnershipGroup[] = [];
  for (const claim of claims) {
    let placed = false;
    for (const group of groups) {
      const clashes = group.taskIds.some((taskId) =>
        conflictingPairs.has(`${taskId}|${claim.taskId}`),
      );
      if (clashes) continue;
      group.taskIds.push(claim.taskId);
      if (!group.surfaces.includes(claim.surface)) group.surfaces.push(claim.surface);
      group.paths.push(...claim.paths);
      placed = true;
      break;
    }
    if (!placed) {
      groups.push({
        index: groups.length,
        taskIds: [claim.taskId],
        surfaces: [claim.surface],
        paths: [...claim.paths],
      });
    }
  }

  if (conflicts.length > 0) {
    reasons.push(`ownership_conflicts=${conflicts.length}`);
    reasons.push("conflicting_tasks_are_serialised_not_parallelised");
  }
  if (groups.length > 1) reasons.push(`parallel_groups=${groups.length}`);
  else reasons.push("single_group_sequential_only");

  return {
    ok: true,
    schemaVersion: OWNERSHIP_SCHEMA_VERSION,
    groups,
    sequential: groups.length <= 1,
    conflicts,
    reasons,
  };
}

/**
 * The guard a caller runs immediately before launching a parallel group.
 *
 * ⚠️ THIS EXISTS BECAUSE A PLAN CAN GO STALE. The plan is computed from declared
 * scopes; by the time a group launches, a task may have widened its scope. Asking
 * again with the actual claims is cheap and is the difference between "we planned
 * it safely" and "it was safe when we planned it".
 */
export function assertNoOverlap(
  claims: readonly OwnershipClaim[],
): { ok: true } | { ok: false; conflicts: OwnershipConflict[] } {
  const scopes = claims.flatMap((claim) =>
    claim.paths.map((path) => parseScope(claim.taskId, claim.surface, path)),
  );
  const conflicts: OwnershipConflict[] = [];
  for (let i = 0; i < scopes.length; i += 1) {
    for (let j = i + 1; j < scopes.length; j += 1) {
      const a = scopes[i]!;
      const b = scopes[j]!;
      if (a.taskId === b.taskId) continue;
      const kind = scopesOverlap(a, b);
      if (kind) conflicts.push(conflictFor(a, b, kind));
    }
  }
  return conflicts.length === 0 ? { ok: true } : { ok: false, conflicts };
}

/**
 * Whether two Coder surfaces may ever run concurrently.
 *
 * Frontend and backend are disjoint by construction only when their declared
 * scopes are disjoint. This helper exists so a caller does not assume the surface
 * split alone makes parallelism safe — it does not, because a shared contract file
 * can belong to either layer.
 */
export function surfacesMayRunConcurrently(
  a: OwnershipSurface,
  b: OwnershipSurface,
): boolean {
  if (a === "shared" || b === "shared") return false;
  return a !== b;
}
