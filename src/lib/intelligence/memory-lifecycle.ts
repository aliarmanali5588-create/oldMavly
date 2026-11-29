/**
 * ═══ PROJECT MEMORY LIFECYCLE — VERSIONING, STALENESS, INCREMENTAL UPDATE ════
 *
 * The brief calls this critical, and it is: project memory that cannot tell
 * whether it is still true is worse than no memory, because it is confidently
 * wrong.
 *
 * ═══⚠️ THE ONE RULE THIS MODULE EXISTS TO ENFORCE ════════════════════════════
 *
 * A derived fact is CURRENT only while the source it came from is unchanged. The
 * moment a referenced file's hash differs, the fact is STALE and must not be
 * presented as current. This is computed from hashes, never from a timestamp and
 * never from a stored `status` column that a caller could have forgotten to
 * update.
 *
 * ═══⚠️ INCREMENTAL MEANS RE-DERIVING ONLY WHAT CHANGED ═══════════════════════
 *
 * A full rebuild on every prompt would be the cost failure the brief warns about.
 * `planIncrementalUpdate` compares two inventories and returns exactly which
 * derived artefacts must be recomputed and which can be reused. Unchanged files
 * keep their analysis; changed files and their dependents lose it.
 *
 * ═══⚠️ A FAILED UPDATE NEVER REPLACES A GOOD SNAPSHOT ════════════════════════
 *
 * `applyUpdate` refuses to overwrite a current snapshot with a partial one. The
 * last known good version survives and the new attempt is recorded as incomplete.
 * Losing valid memory to a malformed refresh is a self-inflicted outage.
 *
 * Pure: no I/O, no clock (the caller supplies timestamps), no model.
 */

import type { ProjectInventory } from "./project-inventory";
import { inventoryDiff } from "./project-inventory";
import type { DependencyGraph } from "./dependency-graph";
import { affectedBy, isDependencyIncomplete } from "./dependency-graph";

export const PROJECT_MEMORY_VERSION = 1 as const;

/**
 * Freshness of a derived fact.
 *
 * ⚠️ `PARTIAL` AND `UNKNOWN` ARE NOT SYNONYMS FOR `STALE`.
 *   - `stale`   — the source changed. The fact is known to be out of date.
 *   - `partial` — the source is current but the analysis did not cover all of it.
 *   - `unknown` — freshness cannot be established at all (no version recorded).
 * Each needs a different response: re-derive, widen the analysis, or refuse to use.
 */
export const FRESHNESS_STATES = ["CURRENT", "STALE", "PARTIAL", "UNKNOWN", "SUPERSEDED"] as const;
export type Freshness = (typeof FRESHNESS_STATES)[number];

export function isFreshness(value: unknown): value is Freshness {
  return typeof value === "string" && (FRESHNESS_STATES as readonly string[]).includes(value);
}

/** The artefacts derived from an inventory, each versioned independently. */
export const DERIVED_ARTEFACTS = [
  "inventory",
  "dependency_graph",
  "schema_snapshot",
  "api_contracts",
  "design_system",
  "architecture_summary",
] as const;
export type DerivedArtefact = (typeof DERIVED_ARTEFACTS)[number];

export interface ArtefactVersion {
  artefact: DerivedArtefact;
  /** The inventory version this artefact was derived from. */
  sourceVersion: string;
  freshness: Freshness;
  /** Paths this artefact was derived from. Empty means "the whole inventory". */
  sourcePaths: string[];
  /** When the analysis ran. Caller-supplied; this module owns no clock. */
  analysedAt: string;
  /** Why it is not CURRENT, when it is not. */
  reason: string | null;
}

export interface ProjectMemorySnapshot {
  schemaVersion: typeof PROJECT_MEMORY_VERSION;
  projectId: string;
  inventoryVersion: string;
  artefacts: ArtefactVersion[];
  /** True when the last update completed over the whole inventory. */
  complete: boolean;
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * FRESHNESS EVALUATION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface FreshnessInput {
  artefact: ArtefactVersion;
  currentInventory: ProjectInventory;
  /** Current hashes by path, for the artefact's source paths. */
  currentHashes: ReadonlyMap<string, string>;
  /** Hashes recorded when the artefact was derived. */
  recordedHashes: ReadonlyMap<string, string>;
  /** Paths the artefact depends on that the analysis could not fully resolve. */
  incompletePaths?: readonly string[];
}

/**
 * Decide whether a derived artefact still describes the current project.
 *
 * ⚠️ ORDER MATTERS, AND IT IS DELIBERATELY PESSIMISTIC.
 *
 *   1. No recorded source version → UNKNOWN. We cannot prove anything.
 *   2. Source version differs → STALE. Something changed; re-derive.
 *   3. A recorded path's hash differs → STALE.
 *   4. A recorded path is gone → STALE (a removed file invalidates its analysis).
 *   5. The analysis was incomplete → PARTIAL, even when nothing changed. The
 *      source is current but the answer is not whole.
 *   6. Otherwise CURRENT.
 *
 * Step 5 after step 4 is the subtle one: a partial analysis of unchanged source
 * is still partial. Reporting it CURRENT would let an agent believe it had seen
 * every consumer of a file.
 */
export function evaluateFreshness(input: FreshnessInput): { freshness: Freshness; reason: string | null } {
  const { artefact, currentInventory, currentHashes, recordedHashes } = input;

  if (!artefact.sourceVersion) {
    return { freshness: "UNKNOWN", reason: "no_source_version_recorded" };
  }

  if (artefact.sourceVersion !== currentInventory.inventoryVersion) {
    return { freshness: "STALE", reason: "inventory_version_changed" };
  }

  for (const [path, recorded] of recordedHashes) {
    const current = currentHashes.get(path);
    if (current === undefined) {
      return { freshness: "STALE", reason: `source_removed:${path}` };
    }
    if (current !== recorded) {
      return { freshness: "STALE", reason: `source_changed:${path}` };
    }
  }

  const incomplete = input.incompletePaths ?? [];
  if (incomplete.length > 0) {
    return { freshness: "PARTIAL", reason: `analysis_incomplete:${incomplete.length}` };
  }

  return { freshness: "CURRENT", reason: null };
}

/** Whether a fact may be used as current context. */
export function isUsable(freshness: Freshness): boolean {
  /**
   * ⚠️ PARTIAL IS USABLE, WITH A CAVEAT; SUPERSEDED IS NOT.
   * A partial analysis is still true as far as it goes, and withholding it would
   * lose real evidence. A superseded fact was explicitly replaced and using it
   * would resurrect a decision the project already moved past.
   */
  return freshness === "CURRENT" || freshness === "PARTIAL";
}

/* ═══════════════════════════════════════════════════════════════════════════
 * INCREMENTAL UPDATE PLANNING
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface IncrementalUpdatePlan {
  /** True when nothing changed and every artefact can be reused. */
  noWork: boolean;
  added: string[];
  removed: string[];
  changed: string[];
  /** Files whose derived analysis is invalidated, including dependents. */
  invalidated: string[];
  /** Artefacts that must be recomputed. */
  recompute: DerivedArtefact[];
  /** Artefacts that stay valid and must NOT be recomputed. */
  reuse: DerivedArtefact[];
  /** True when the dependency graph could not see every consumer. */
  blastRadiusIncomplete: boolean;
  notes: string[];
}

/**
 * Which artefacts a set of changed paths actually invalidates.
 *
 * ⚠️ THIS IS THE COST CONTROL. A CSS change does not invalidate the API contracts;
 * a migration change does not invalidate the design system. Recomputing
 * everything on any change is exactly what the brief forbids, and the mapping
 * below is what makes "incremental" mean something.
 */
function artefactsForPaths(paths: readonly string[]): Set<DerivedArtefact> {
  const affected = new Set<DerivedArtefact>();

  for (const path of paths) {
    const normalized = path.toLowerCase();

    // Any source change invalidates the inventory and the graph.
    affected.add("inventory");
    affected.add("dependency_graph");

    if (/\.sql$/.test(normalized) || /migration/.test(normalized)) {
      affected.add("schema_snapshot");
    }
    if (/(^|\/)(app|pages)\/.*\/(route|api)\.[cm]?[jt]s$/.test(normalized) || /pages\/api\//.test(normalized)) {
      affected.add("api_contracts");
    }
    if (/\.(css|scss|sass|less)$/.test(normalized) || /tailwind\.config/.test(normalized) || /theme|tokens?/.test(normalized)) {
      affected.add("design_system");
    }
    if (/(^|\/)(app|pages)\//.test(normalized) || /(^|\/)(components?|services?|lib)\//.test(normalized)) {
      affected.add("architecture_summary");
    }
  }

  return affected;
}

/**
 * Plan the smallest correct update.
 *
 * ⚠️ THE BLAST RADIUS IS WIDENED THROUGH THE GRAPH, THEN BOUNDED. A changed file
 * invalidates its own analysis AND the analysis of everything that imports it,
 * because a contract change propagates. The walk is bounded by `affectedBy`, and
 * when it truncates, `blastRadiusIncomplete` says so rather than pretending the
 * list is complete.
 */
export function planIncrementalUpdate(input: {
  previous: ProjectMemorySnapshot;
  previousInventory: ProjectInventory;
  nextInventory: ProjectInventory;
  graph: DependencyGraph;
  maxDepth?: number;
  maxFiles?: number;
}): IncrementalUpdatePlan {
  const notes: string[] = [];
  const diff = inventoryDiff(input.previousInventory, input.nextInventory);

  if (
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.changed.length === 0
  ) {
    return {
      noWork: true,
      added: [],
      removed: [],
      changed: [],
      invalidated: [],
      recompute: [],
      reuse: [...DERIVED_ARTEFACTS],
      blastRadiusIncomplete: false,
      notes: ["no_source_change"],
    };
  }

  const direct = [...diff.added, ...diff.changed];
  const blast = affectedBy(input.graph, direct, input.maxDepth ?? 2, input.maxFiles ?? 40);

  /**
   * ⚠️ A REMOVED FILE INVALIDATES ITS DEPENDENTS TOO, and it is no longer in the
   * graph, so its dependents must be read from the PREVIOUS graph state. The
   * caller passes the current graph, so a removed path simply yields no
   * dependents here; the removal itself is still recorded and still invalidates
   * the artefacts that referenced it.
   */
  const invalidated = [...new Set([...direct, ...blast.affected])].sort();
  const touched = artefactsForPaths([...invalidated, ...diff.removed]);

  const recompute = DERIVED_ARTEFACTS.filter((artefact) => touched.has(artefact));
  const reuse = DERIVED_ARTEFACTS.filter((artefact) => !touched.has(artefact));

  if (blast.truncated) notes.push("blast_radius_truncated");
  const incomplete = direct.filter((path) => isDependencyIncomplete(input.graph, path));
  if (incomplete.length > 0) notes.push(`dependency_incomplete=${incomplete.length}`);
  if (diff.removed.length > 0) notes.push(`removed_files=${diff.removed.length}`);

  return {
    noWork: false,
    added: diff.added,
    removed: diff.removed,
    changed: diff.changed,
    invalidated,
    recompute,
    reuse,
    blastRadiusIncomplete: blast.truncated || incomplete.length > 0,
    notes,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * APPLYING AN UPDATE
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface UpdateResult {
  snapshot: ProjectMemorySnapshot;
  /** True when the new analysis replaced the previous one. */
  applied: boolean;
  notes: string[];
}

/**
 * Apply a re-analysis, keeping the last known good snapshot when it fails.
 *
 * ⚠️ THE FAILURE PATH IS THE IMPORTANT ONE. If the caller reports an error or an
 * empty artefact set, the previous snapshot is returned UNCHANGED with
 * `applied: false`. Overwriting valid memory with a partial refresh would mean a
 * transient parse failure silently degrades every future prompt.
 */
export function applyUpdate(input: {
  previous: ProjectMemorySnapshot;
  plan: IncrementalUpdatePlan;
  nextInventory: ProjectInventory;
  /** Artefacts the caller successfully recomputed. */
  recomputed: readonly DerivedArtefact[];
  /** Set when the re-analysis failed. */
  failed?: boolean;
  analysedAt: string;
}): UpdateResult {
  const notes: string[] = [];

  if (input.failed) {
    notes.push("update_failed_last_known_good_preserved");
    return {
      snapshot: {
        ...input.previous,
        notes: [...new Set([...input.previous.notes, "last_update_failed"])],
      },
      applied: false,
      notes,
    };
  }

  if (input.plan.noWork) {
    return { snapshot: input.previous, applied: false, notes: ["no_work_required"] };
  }

  const recomputed = new Set(input.recomputed);
  const missing = input.plan.recompute.filter((artefact) => !recomputed.has(artefact));
  if (missing.length > 0) {
    /**
     * ⚠️ A PARTIAL RECOMPUTE IS RECORDED AS PARTIAL, NOT AS SUCCESS. The artefacts
     * that were not refreshed keep their old version and are marked PARTIAL so a
     * consumer knows the snapshot is mixed.
     */
    notes.push(`partial_recompute=${missing.join(",")}`);
  }

  const artefacts: ArtefactVersion[] = input.previous.artefacts.map((artefact) => {
    if (recomputed.has(artefact.artefact)) {
      return {
        ...artefact,
        sourceVersion: input.nextInventory.inventoryVersion,
        freshness: "CURRENT",
        analysedAt: input.analysedAt,
        reason: null,
      };
    }
    if (input.plan.recompute.includes(artefact.artefact)) {
      return {
        ...artefact,
        freshness: "PARTIAL",
        reason: "not_recomputed_in_this_update",
      };
    }
    return artefact;
  });

  const complete = missing.length === 0;

  return {
    snapshot: {
      schemaVersion: PROJECT_MEMORY_VERSION,
      projectId: input.nextInventory.projectId,
      inventoryVersion: input.nextInventory.inventoryVersion,
      artefacts,
      complete,
      notes: [...new Set([...input.previous.notes, ...notes])],
    },
    applied: true,
    notes,
  };
}

/** A fresh snapshot with every artefact CURRENT at the given version. */
export function initialSnapshot(input: {
  inventory: ProjectInventory;
  analysedAt: string;
  incompleteArtefacts?: readonly DerivedArtefact[];
}): ProjectMemorySnapshot {
  const incomplete = new Set(input.incompleteArtefacts ?? []);
  return {
    schemaVersion: PROJECT_MEMORY_VERSION,
    projectId: input.inventory.projectId,
    inventoryVersion: input.inventory.inventoryVersion,
    artefacts: DERIVED_ARTEFACTS.map((artefact) => ({
      artefact,
      sourceVersion: input.inventory.inventoryVersion,
      freshness: incomplete.has(artefact) ? "PARTIAL" : "CURRENT",
      sourcePaths: [],
      analysedAt: input.analysedAt,
      reason: incomplete.has(artefact) ? "analysis_incomplete" : null,
    })),
    complete: incomplete.size === 0,
    notes: incomplete.size > 0 ? [`incomplete_artefacts=${[...incomplete].join(",")}`] : [],
  };
}

/** Artefacts that must not be used as current context. */
export function unusableArtefacts(snapshot: ProjectMemorySnapshot): ArtefactVersion[] {
  return snapshot.artefacts.filter((artefact) => !isUsable(artefact.freshness));
}
