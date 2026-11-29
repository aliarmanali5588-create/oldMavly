/**
 * ═══ PROJECT CONTEXT FOR AN AGENT — THE LAYER B INTEGRATION SEAM ═════════════
 *
 * This module answers one question: "given this project and this agent role, what
 * should the agent know about the project?"
 *
 * ═══⚠️ IT COMPOSES; IT DOES NOT REIMPLEMENT ══════════════════════════════════
 *
 * The pipeline is entirely existing machinery:
 *
 *   Layer C facts  →  ContextEntry[]  →  selectContextEntries  →  renderContextManifest
 *                     (this module)      (existing, ranked)       (existing, subordinate)
 *
 * Layer C's only contribution is the first arrow. Selection, budgeting, layer
 * priority, stale exclusion and cross-project rejection all stay where they are.
 *
 * ═══⚠️ IT ADDS TO THE CONTEXT, IT DOES NOT REPLACE IT ════════════════════════
 *
 * The caller already has entries from `loadEngineeringContext` — global rules,
 * stored documents, durable decisions. Those are passed in and merged, so project
 * intelligence sits BESIDE the existing context rather than displacing it. A
 * module that returned only its own entries would silently drop every durable
 * decision the project had recorded.
 *
 * ═══⚠️ NO MODEL CALL ═════════════════════════════════════════════════════════
 *
 * Building intelligence is string parsing. The only cost is CPU, and the reuse
 * short-circuit means an unchanged project costs almost nothing.
 *
 * Pure except for the optional persistence call, which is explicit and separate.
 */

import type { AgentRole } from "./agent-roles";
import type { ContextEntry } from "./context-manifest";
import { renderContextManifest, selectContextEntries } from "./context-manifest";
import type { ProjectIntelligence } from "./project-intelligence";
import {
  buildProjectIntelligenceEntries,
  entriesForPaths,
  entriesForRole,
} from "./project-intelligence";
import { buildProjectIntelligence } from "./project-intelligence-builder";
import type { ProjectMemorySnapshot } from "./memory-lifecycle";
import type { ProjectInventory } from "./project-inventory";

export const PROJECT_CONTEXT_VERSION = 1 as const;

export interface ProjectContextInput {
  projectId: string;
  /** The current saved files. The caller already read them; this never re-reads. */
  files: readonly { path: string; content: string }[];
  /** The Layer B role that will consume the context. */
  role: AgentRole;
  /** Terms from the user request, used by the existing keyword ranking. */
  terms: readonly string[];
  /** Entries the caller already assembled (global, stored, decisions). */
  existing?: readonly ContextEntry[];
  /** Paths this task is expected to touch, for targeted retrieval. */
  focusPaths?: readonly string[];
  previous?: ProjectMemorySnapshot | null;
  previousInventory?: ProjectInventory | null;
  analysedAt?: string;
  maxEntries?: number;
  maxChars?: number;
}

export interface ProjectContextResult {
  intelligence: ProjectIntelligence;
  /** Every entry produced, before role filtering. */
  allEntries: ContextEntry[];
  /** The entries this role receives. */
  roleEntries: ContextEntry[];
  /** The rendered, subordinate context block. Empty when nothing was selected. */
  block: string;
  /** True when the previous snapshot was reused rather than re-derived. */
  reused: boolean;
  notes: string[];
}

/**
 * Build the project context for one agent.
 *
 * ⚠️ ROLE FILTERING HAPPENS BEFORE SELECTION, NOT AFTER. If it happened after, the
 * selector would spend its entry and character budget on categories this role
 * cannot use, and the role would receive fewer relevant facts than it should.
 */
export function buildProjectContext(input: ProjectContextInput): ProjectContextResult {
  const built = buildProjectIntelligence({
    projectId: input.projectId,
    files: input.files,
    previous: input.previous ?? null,
    previousInventory: input.previousInventory ?? null,
    analysedAt: input.analysedAt ?? new Date().toISOString(),
  });

  const intelligence = built.intelligence;
  const allEntries = buildProjectIntelligenceEntries(intelligence);

  /**
   * ⚠️ TARGETED RETRIEVAL IS ADDED, NOT SUBSTITUTED. When the task names paths, the
   * affected-file entry is the most valuable fact available, so it joins the role
   * set. It is never used INSTEAD of the role set: a targeted rework still needs to
   * know the project's API conventions.
   */
  const targeted = input.focusPaths?.length
    ? entriesForPaths(intelligence, input.focusPaths)
    : [];

  const roleEntries = [...entriesForRole(allEntries, input.role), ...targeted];

  const merged = [...(input.existing ?? []), ...roleEntries];

  const selection = selectContextEntries(merged, {
    projectId: input.projectId,
    terms: input.terms,
    ...(input.maxEntries ? { maxEntries: input.maxEntries } : {}),
    ...(input.maxChars ? { maxChars: input.maxChars } : {}),
  });

  const block = renderContextManifest(selection, { projectId: input.projectId });

  const notes = [...built.notes];
  if (selection.stale > 0) notes.push(`stale_entries_withheld=${selection.stale}`);
  if (selection.crossProjectRejected > 0) {
    notes.push(`cross_project_rejected=${selection.crossProjectRejected}`);
  }
  if (selection.omitted > 0) notes.push(`entries_omitted=${selection.omitted}`);

  return {
    intelligence,
    allEntries,
    roleEntries,
    block,
    reused: built.reused,
    notes: [...new Set(notes)].sort(),
  };
}

/**
 * A compact, human-readable summary for a log line or a review record.
 *
 * ⚠️ IT CONTAINS NO FILE CONTENT AND NO SECRET. Only counts, the version and the
 * freshness states — enough to answer "did the agent get project context, and was
 * it current?" without putting source into a log.
 */
export function projectContextSummary(result: ProjectContextResult): string {
  const { intelligence } = result;
  return [
    `inventory=${intelligence.inventory.files.length}`,
    `version=${intelligence.inventory.inventoryVersion.slice(0, 12)}`,
    `entries=${result.roleEntries.length}`,
    `selected=${result.block ? "yes" : "no"}`,
    `reused=${result.reused ? "yes" : "no"}`,
    `freshness=${intelligence.memory.artefacts.map((artefact) => `${artefact.artefact}:${artefact.freshness}`).join("|")}`,
  ].join(" ");
}

/**
 * Which roles actually benefit from project context.
 *
 * ⚠️ A CONVERSATIONAL TURN DOES NOT NEED IT. The existing planner already returns
 * a one-stage `converse` plan for `CHAT`/`CLARIFY`, and building a full inventory
 * for "hello" would be pure waste. The caller checks this before calling
 * `buildProjectContext`, so the cost is paid only when the work is real.
 */
export function roleNeedsProjectContext(role: AgentRole, hasFiles: boolean): boolean {
  if (!hasFiles) return false;
  return role === "planner" || role === "architect" || role === "coder" || role === "reviewer" || role === "tester";
}
