/**
 * ═══ PROJECT MEMORY PERSISTENCE — REUSING MIGRATION 91, NOT EXTENDING IT ═════
 *
 * Layer C needs to store derived project facts between runs. Migration 91 already
 * has the right shape, so this module writes into it and creates no table:
 *
 *   engineering_context_documents   ← one row per derived artefact
 *   engineering_context_references  ← per-path hashes, written by the RPC from `refs`
 *   engineering_context_updates     ← what changed and how far it was validated
 *
 * ═══⚠️ WHY NO NEW MIGRATION ═════════════════════════════════════════════════
 *
 * The brief's rule is "reuse existing structures whenever practical", and it is
 * practical here:
 *
 *   · `document_type` distinguishes `inventory`, `dependency_graph`,
 *     `schema_snapshot`, `api_contracts`, `design_system`, `architecture_summary`.
 *   · `content` holds the bounded summary (≤ 12,000 chars, enforced by a check).
 *   · `content_hash` holds the artefact's own hash, so an unchanged artefact is
 *     not rewritten.
 *   · `refs` holds per-path SHA-256, which the RPC mirrors into
 *     `engineering_context_references` — that table is exactly the per-file
 *     metadata the brief asks for, indexed by `(project_id, source_path)`.
 *   · `source_revision` holds the inventory version.
 *   · `verification` and `status` carry the freshness state.
 *   · `schema_version` is already there for forward compatibility.
 *
 * A new `project_inventory_files` table would duplicate
 * `engineering_context_references` and immediately disagree with it.
 *
 * ═══⚠️ A DERIVED FACT IS NEVER WRITTEN AS `verified` ════════════════════════
 *
 * `verification: "verified"` in migration 91 means "confirmed against current
 * source" and the existing selector treats it as the strongest evidence. A fact
 * this module derived from parsing is `derived` at best. Writing `verified` would
 * launder an analysis into a confirmation.
 *
 * ═══⚠️ SECRETS NEVER REACH THIS MODULE ══════════════════════════════════════
 *
 * `project-inventory.ts` excludes secret paths before anything is read, so no
 * summary can contain one. `redactSensitiveText` is applied again on the way out
 * as a second line of defence, because a prompt-injected file could still have
 * put something credential-shaped into a comment that got summarised.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { redactSensitiveText } from "@/lib/observability/correlation";
import {
  contentHash,
  type ContextSourceRef,
} from "./context-manifest";
import {
  markContextStale,
  recordContextUpdate,
  upsertContextDocument,
  type ContextStoreCode,
} from "./context-store";
import type { ProjectIntelligence } from "./project-intelligence";
import { buildProjectIntelligenceEntries, ENTRY_PREFIXES } from "./project-intelligence";

export const PROJECT_MEMORY_STORE_VERSION = 1 as const;

/** Migration 91 caps `content` at 12,000 characters. Stay under it. */
const MAX_DOCUMENT_CHARS = 11_800;

export interface PersistProjectMemoryInput {
  intelligence: ProjectIntelligence;
  runId?: string | null;
  taskId?: string | null;
  supabase?: SupabaseClient | null;
}

export interface PersistProjectMemoryResult {
  ok: boolean;
  /** Documents written or refreshed. */
  documents: { documentType: string; id: string | null; code: ContextStoreCode | null }[];
  /** True when every document was already current and nothing was written. */
  unchanged: boolean;
  notes: string[];
}

/**
 * The document types this module owns.
 *
 * ⚠️ THESE MUST STAY IN SYNC WITH `DERIVED_ARTEFACTS`. A document type absent from
 * that list has no freshness record, so a reader could not tell whether it is
 * current — which is the failure mode this whole layer exists to prevent.
 */
const DOCUMENT_TYPES = [
  "inventory",
  "dependency_graph",
  "schema_snapshot",
  "api_contracts",
  "design_system",
  "architecture_summary",
] as const;

/**
 * Per-path hashes for one artefact.
 *
 * ⚠️ BOUNDED TO 40 REFS, matching `buildContextEntry`'s own limit and the RPC's
 * practical payload size. An artefact that genuinely depends on 400 files is
 * summarised at the artefact level instead; sending 400 refs would make the
 * invalidation index enormous for no extra precision.
 */
function refsFor(intelligence: ProjectIntelligence, documentType: string): ContextSourceRef[] {
  const { inventory, graph, schema, api, design } = intelligence;

  const pick = (paths: readonly string[]): ContextSourceRef[] => {
    const byPath = new Map(inventory.files.map((file) => [file.path, file.hash]));
    const refs: ContextSourceRef[] = [];
    for (const path of paths) {
      const hash = byPath.get(path);
      if (hash) refs.push({ path, hash });
      if (refs.length >= 40) break;
    }
    return refs;
  };

  switch (documentType) {
    case "inventory":
      return pick(inventory.files.map((file) => file.path));
    case "dependency_graph":
      return pick([...new Set(graph.edges.filter((edge) => edge.confidence !== "external").map((edge) => edge.from))]);
    case "schema_snapshot":
      return pick(schema.migrationFiles);
    case "api_contracts":
      return pick(api.map((contract) => contract.sourceFile));
    case "design_system":
      return pick(design.sourceFiles);
    case "architecture_summary":
      return pick(inventory.files.filter((file) => file.role === "route" || file.role === "page").map((file) => file.path));
    default:
      return [];
  }
}

/**
 * Persist the derived facts.
 *
 * ⚠️ AN UNCHANGED ARTEFACT IS SKIPPED, NOT REWRITTEN. The RPC upserts on
 * `(project_id, context_layer, document_type, title)`, so rewriting identical
 * content would bump `updated_at` and make old memory look freshly verified. The
 * content hash is compared first for exactly that reason.
 */
export async function persistProjectMemory(
  input: PersistProjectMemoryInput,
): Promise<PersistProjectMemoryResult> {
  const notes: string[] = [];
  const documents: PersistProjectMemoryResult["documents"] = [];
  const { intelligence } = input;

  const entries = buildProjectIntelligenceEntries(intelligence);
  const entryByPrefix = new Map(entries.map((entry) => [entry.key, entry]));

  const prefixFor: Record<string, string> = {
    inventory: ENTRY_PREFIXES.overview,
    dependency_graph: ENTRY_PREFIXES.dependency,
    schema_snapshot: ENTRY_PREFIXES.schema,
    api_contracts: ENTRY_PREFIXES.api,
    design_system: ENTRY_PREFIXES.design,
    architecture_summary: ENTRY_PREFIXES.structure,
  };

  let wrote = 0;

  for (const documentType of DOCUMENT_TYPES) {
    const entry = entryByPrefix.get(prefixFor[documentType]!);
    if (!entry) {
      /**
       * ⚠️ ABSENT IS NOT EMPTY. A project with no migrations has no schema
       * document; writing an empty one would create a row that claims a schema
       * analysis happened and found nothing.
       */
      notes.push(`skipped_no_content=${documentType}`);
      continue;
    }

    const artefact = intelligence.memory.artefacts.find((record) => record.artefact === documentType);
    const freshness = artefact?.freshness ?? "UNKNOWN";

    /**
     * ⚠️ STALE ARTEFACTS ARE NOT PERSISTED AS CURRENT. Writing one would put an
     * out-of-date fact into durable memory where the next run would read it as
     * project knowledge. The existing row is left to be marked stale by
     * `markStaleMemory` instead.
     */
    if (freshness === "STALE" || freshness === "SUPERSEDED") {
      notes.push(`skipped_stale=${documentType}`);
      continue;
    }

    const raw = entry.summary.slice(0, MAX_DOCUMENT_CHARS);
    /**
     * ⚠️ THE LENGTH ARGUMENT IS PASSED EXPLICITLY. `redactSensitiveText` defaults
     * to 500 characters, which would silently truncate a 4,000-character artefact
     * summary into a fragment that reads as a complete fact.
     */
    const content = redactSensitiveText(raw, MAX_DOCUMENT_CHARS) || raw;
    const hash = contentHash(content);

    const result = await upsertContextDocument(
      {
        projectId: intelligence.projectId,
        layer: "project",
        documentType,
        title: `artefact:${documentType}`,
        content,
        contentHash: hash,
        refs: refsFor(intelligence, documentType),
        sourceRevision: intelligence.inventory.inventoryVersion,
        runId: input.runId ?? null,
        taskId: input.taskId ?? null,
        /**
         * ⚠️ `derived` AT BEST. `CURRENT` freshness means the source is unchanged,
         * not that the fact was confirmed against a database or a build.
         */
        verification: freshness === "CURRENT" ? "derived" : "derived",
      },
      input.supabase ?? null,
    );

    if ("code" in result) {
      notes.push(`document_${documentType}_${result.code.toLowerCase()}`);
      documents.push({ documentType, id: null, code: result.code });
      continue;
    }

    wrote += 1;
    documents.push({ documentType, id: result.data, code: null });
  }

  if (wrote > 0) {
    const update = await recordContextUpdate(
      {
        projectId: intelligence.projectId,
        runId: input.runId ?? null,
        changeSummary: `Project intelligence refreshed: ${wrote} artefact(s) at inventory version ${intelligence.inventory.inventoryVersion.slice(0, 16)}. ${notes.join(" ")}`.slice(0, 3_900),
        affectedPaths: intelligence.inventory.files.slice(0, 40).map((file) => file.path),
        sourceRevision: intelligence.inventory.inventoryVersion,
        /** ⚠️ Never "verified": nothing was built, run or deployed. */
        validationStatus: "derived",
      },
      input.supabase ?? null,
    );
    if ("code" in update) notes.push(`context_update_${update.code.toLowerCase()}`);
  }

  return {
    ok: documents.some((document) => document.id !== null),
    documents,
    unchanged: wrote === 0,
    notes,
  };
}

/**
 * Mark memory stale for the documents that reference changed paths.
 *
 * ⚠️ THIS IS THE INVALIDATION PATH, AND IT IS NARROW ON PURPOSE. Migration 91's
 * `mark_engineering_context_stale` takes the changed paths and flags only the
 * documents whose references include them. Marking everything stale after any
 * change would throw away valid memory, which is the opposite failure but just as
 * costly.
 */
export async function markStaleMemory(input: {
  projectId: string;
  changedPaths: readonly string[];
  supabase?: SupabaseClient | null;
}): Promise<{ ok: boolean; code: ContextStoreCode | null; marked: number }> {
  /**
   * ⚠️ `markContextStale` IS POSITIONAL, NOT AN OBJECT. It takes
   * `(projectId, paths, supabase)` and clamps paths to 200 itself, so the caller
   * must not pre-truncate — doing so here would silently skip the 201st path.
   */
  const result = await markContextStale(
    input.projectId,
    input.changedPaths,
    input.supabase ?? null,
  );
  if ("code" in result) return { ok: false, code: result.code, marked: 0 };
  return { ok: true, code: null, marked: result.data };
}

/**
 * The freshness a stored document should be read as.
 *
 * ⚠️ A STORED `status` IS NOT EVIDENCE OF FRESHNESS. The row could say `active`
 * while the file it references changed a minute ago. This maps the stored value to
 * the memory vocabulary and leaves the real decision to `evaluateFreshness`.
 */
export function storedFreshness(status: string, verification: string): "CURRENT" | "STALE" | "UNKNOWN" {
  if (status === "stale" || verification === "stale") return "STALE";
  if (status === "archived") return "STALE";
  if (status === "active") return "CURRENT";
  return "UNKNOWN";
}
