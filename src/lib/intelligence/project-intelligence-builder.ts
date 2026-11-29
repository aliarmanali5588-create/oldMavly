/**
 * ═══ PROJECT INTELLIGENCE BUILDER — ONE ENTRY POINT ══════════════════════════
 *
 * Composes the Layer C modules in dependency order and returns a single
 * `ProjectIntelligence`. Callers should not assemble the pieces themselves: the
 * order matters (the graph needs the inventory, freshness needs the graph) and a
 * caller that gets it wrong produces a snapshot that disagrees with itself.
 *
 * ═══⚠️ IT MAKES NO MODEL CALL AND NO DATABASE CALL ══════════════════════════
 *
 * Everything is derived from the file set the caller already read. That is what
 * keeps this affordable: a project with 400 files costs one pass of string
 * parsing, not 400 summarisation calls.
 *
 * ═══⚠️ IT REUSES THE PREVIOUS SNAPSHOT WHEN IT CAN ═══════════════════════════
 *
 * `buildProjectIntelligence` accepts the previous snapshot. When the inventory
 * version is unchanged it returns the previous derived artefacts untouched and
 * says so, rather than re-deriving identical facts. That is the "reuse previously
 * verified analysis when inputs are unchanged" requirement, implemented as a
 * short-circuit rather than as a cache with its own invalidation bugs.
 *
 * Pure: no I/O, no network, no model, no clock.
 */

import type { ProjectInventory } from "./project-inventory";
import { buildProjectInventory } from "./project-inventory";
import type { DependencyGraph } from "./dependency-graph";
import { buildDependencyGraph } from "./dependency-graph";
import type { ApiContract, DatabaseSchemaSnapshot } from "./contract-intelligence";
import { buildApiContracts, buildSchemaSnapshot } from "./contract-intelligence";
import type { DesignSystemSnapshot } from "./design-system";
import { buildDesignSystemSnapshot } from "./design-system";
import type { DerivedArtefact, ProjectMemorySnapshot } from "./memory-lifecycle";
import { initialSnapshot, planIncrementalUpdate } from "./memory-lifecycle";
import type { ProjectIntelligence } from "./project-intelligence";
import { PROJECT_INTELLIGENCE_VERSION } from "./project-intelligence";

export interface BuildProjectIntelligenceInput {
  projectId: string;
  files: readonly { path: string; content: string }[];
  /** The snapshot from the previous analysis, when one exists. */
  previous?: ProjectMemorySnapshot | null;
  /** The inventory the previous snapshot was built from, when known. */
  previousInventory?: ProjectInventory | null;
  /** Caller-supplied timestamp. This module owns no clock. */
  analysedAt: string;
  /** Artefacts the caller knows are incomplete before analysis even starts. */
  knownIncomplete?: readonly DerivedArtefact[];
}

export interface BuiltProjectIntelligence {
  intelligence: ProjectIntelligence;
  /** True when the previous snapshot was reused instead of re-deriving. */
  reused: boolean;
  notes: string[];
}

/**
 * Build everything.
 *
 * ⚠️ THE REUSE SHORT-CIRCUIT IS GUARDED BY THE VERSION HASH, NOT BY A FLAG. If the
 * caller passes a previous snapshot whose version differs from the current
 * inventory, it is ignored and a full derivation runs. Trusting a caller's
 * "nothing changed" claim would let a stale snapshot survive a real change.
 */
export function buildProjectIntelligence(
  input: BuildProjectIntelligenceInput,
): BuiltProjectIntelligence {
  const notes: string[] = [];

  const inventory = buildProjectInventory({
    projectId: input.projectId,
    files: input.files,
  });

  const graph = buildDependencyGraph({ inventory, files: input.files });
  const schema = buildSchemaSnapshot({ inventory, files: input.files });
  const api = buildApiContracts({ inventory, files: input.files });
  const design = buildDesignSystemSnapshot({ inventory, files: input.files });

  let memory: ProjectMemorySnapshot;
  let reused = false;

  const previous = input.previous ?? null;
  const previousInventory = input.previousInventory ?? null;

  if (previous && previousInventory && previous.inventoryVersion === inventory.inventoryVersion) {
    /**
     * ⚠️ THE SOURCE IS IDENTICAL, SO THE DERIVED FACTS ARE TOO. Re-deriving would
     * produce byte-identical output at real CPU cost, and re-stamping timestamps
     * would make unchanged memory look freshly verified — which is worse than
     * wasteful, because it hides how old the analysis actually is.
     */
    memory = previous;
    reused = true;
    notes.push("previous_snapshot_reused");
  } else if (previous && previousInventory) {
    const plan = planIncrementalUpdate({
      previous,
      previousInventory,
      nextInventory: inventory,
      graph,
    });
    notes.push(...plan.notes);
    if (plan.noWork) {
      memory = previous;
      reused = true;
      notes.push("no_source_change");
    } else {
      /**
       * ⚠️ THE PLAN NAMES WHAT MUST BE RECOMPUTED. This builder recomputes all of
       * them in one pass because it already has the files in memory, so the plan's
       * value here is the RECORD of what changed and what was invalidated — which
       * is what the caller needs for observability and for deciding whether the
       * change was small enough to skip a model call.
       */
      memory = initialSnapshot({
        inventory,
        analysedAt: input.analysedAt,
        incompleteArtefacts: [
          ...(input.knownIncomplete ?? []),
          ...(plan.blastRadiusIncomplete ? (["dependency_graph"] as const) : []),
          ...(graph.incomplete.length > 0 ? (["dependency_graph"] as const) : []),
        ],
      });
      notes.push(`recomputed=${plan.recompute.join(",")}`);
      notes.push(`reused=${plan.reuse.join(",")}`);
    }
  } else {
    memory = initialSnapshot({
      inventory,
      analysedAt: input.analysedAt,
      incompleteArtefacts: [
        ...(input.knownIncomplete ?? []),
        ...(graph.incomplete.length > 0 ? (["dependency_graph"] as const) : []),
      ],
    });
    notes.push("initial_analysis");
  }

  notes.push(...inventory.notes, ...graph.notes, ...schema.notes, ...design.notes);

  const intelligence: ProjectIntelligence = {
    schemaVersion: PROJECT_INTELLIGENCE_VERSION,
    projectId: input.projectId,
    inventory,
    graph,
    schema,
    api,
    design,
    memory,
    notes: [...new Set(notes)].sort(),
  };

  return { intelligence, reused, notes: intelligence.notes };
}

/** The inventory alone, for callers that need nothing else. */
export function inventoryOnly(projectId: string, files: readonly { path: string; content: string }[]): ProjectInventory {
  return buildProjectInventory({ projectId, files });
}

export type { ApiContract, DatabaseSchemaSnapshot, DependencyGraph, DesignSystemSnapshot, ProjectInventory };
