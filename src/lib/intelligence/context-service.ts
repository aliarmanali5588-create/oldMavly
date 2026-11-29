/**
 * ═══ ENGINEERING CONTEXT SERVICE — LOAD, FRESHEN, RETRIEVE, RECORD ═══════════
 *
 * This is the one place that answers "what does an agent know before it works?"
 * It assembles the four layers:
 *
 *   A — GLOBAL: code-authored Mavly architecture facts, versioned with the build.
 *   B — PROJECT: durable rows from migration 91, owner-isolated by RLS.
 *   C — TASK: retrieval output for THIS request (never stored as new fact).
 *   D — HISTORY: durable decisions and the recent changes they explain.
 *
 * ═══⚠️ SOURCE OF TRUTH ORDER IS ENFORCED IN THE RENDERED BLOCK ═══════════════
 *
 * Current source files outrank every stored summary. A document whose recorded
 * path hashes no longer match the current files is marked `stale` and EXCLUDED
 * from selection — a stale summary is a hazard, not context.
 *
 * ═══⚠️ CONTEXT FAILURE NEVER BREAKS A REVIEW ═════════════════════════════════
 *
 * If migration 91 is absent or the read fails, `status` says so, the block falls
 * back to Layer A plus whatever the caller supplied, and generation/review keeps
 * working. The caller reports the degraded status; nothing is fabricated.
 *
 * ═══⚠️ A GENERATED CHANGE IS NEVER RECORDED AS VERIFIED ══════════════════════
 *
 * `recordReviewContext` writes with `validationStatus: "unverified"` deliberately.
 * Generating or reviewing code does not verify it against a build, a runtime or a
 * deployment.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { getProject, isStoreFailure } from "@/lib/mavly/store";
import {
  GLOBAL_CONTEXT_ENTRY,
  buildContextEntry,
  contentHash,
  globalContextManifest,
  markStaleEntries,
  renderContextManifest,
  selectContextEntries,
  unavailableEngineeringContext,
  type ContextEntry,
  type ContextLoadStatus,
  type EngineeringContextLoad,
} from "./context-manifest";
import {
  listContextDocuments,
  listEngineeringDecisions,
  recordContextUpdate,
  recordEngineeringDecision,
  upsertContextDocument,
  type ContextStoreCode,
  type DecisionRecord,
} from "./context-store";

/**
 * The code-authored Layer A and the degraded fallback live in the pure manifest
 * module so a missing migration 91 cannot depend on a Supabase client. Re-export
 * them here for existing callers; the generation helper below is the only new
 * entry point.
 */
export {
  GLOBAL_CONTEXT_ENTRY,
  globalContextManifest,
  unavailableEngineeringContext,
} from "./context-manifest";
export type { ContextLoadStatus, EngineeringContextLoad } from "./context-manifest";

function decisionsAsEntries(decisions: readonly DecisionRecord[]): ContextEntry[] {
  return decisions.map((decision) =>
    buildContextEntry(
      {
        layer: "history",
        key: `decision/${decision.decisionType}/${decision.id}`,
        summary: `${decision.decision}${decision.rationale ? ` — rationale: ${decision.rationale}` : ""}`,
        verification: "derived",
        updatedAt: decision.createdAt,
      },
      decision.createdAt,
    ),
  );
}

/**
 * Assemble the context for one request. `files` are the CURRENT saved files the
 * caller already read; their hashes decide freshness, so this never re-reads the
 * project and never trusts a stored claim of freshness.
 */
export async function loadEngineeringContext(input: {
  projectId: string;
  files: readonly { path: string; content: string }[];
  terms: readonly string[];
  maxEntries?: number;
  /** Caller-scoped client. When omitted the existing server client is used. */
  supabase?: SupabaseClient | null;
}): Promise<EngineeringContextLoad> {
  const notes: string[] = [];
  const documents = await listContextDocuments(input.projectId, 60, input.supabase ?? null);

  let stored: ContextEntry[] = [];
  let status: ContextLoadStatus = "ok";
  let code: ContextStoreCode | null = null;

  if ("code" in documents) {
    status = documents.code === "MIGRATION_REQUIRED" ? "migration_required" : "unavailable";
    code = documents.code;
    notes.push(`context_store_${documents.code.toLowerCase()}`);
  } else {
    /**
     * ⚠️ FRESHNESS IS COMPUTED FROM THE CURRENT FILES, NOT FROM `status`. A row
     * that still says `active` but references a changed file is stale.
     */
    stored = markStaleEntries(documents.data, input.files);
  }

  const decisionsResult = await listEngineeringDecisions(input.projectId, 10, input.supabase ?? null);
  const decisions = decisionsResult.ok ? decisionsResult.data : [];
  if ("code" in decisionsResult && status === "ok") {
    notes.push(`decision_store_${decisionsResult.code.toLowerCase()}`);
  }

  const entries = [GLOBAL_CONTEXT_ENTRY, ...stored, ...decisionsAsEntries(decisions)];
  const selection = selectContextEntries(entries, {
    projectId: input.projectId,
    terms: input.terms,
    ...(input.maxEntries ? { maxEntries: input.maxEntries } : {}),
  });

  if (selection.stale > 0) notes.push(`stale_context_withheld=${selection.stale}`);
  if (selection.crossProjectRejected > 0) {
    notes.push(`cross_project_context_rejected=${selection.crossProjectRejected}`);
  }

  const block = renderContextManifest(selection, { projectId: input.projectId });

  return {
    status,
    code,
    block,
    selection,
    storedDocuments: stored.length,
    staleDocuments: selection.stale,
    decisions,
    manifest: globalContextManifest(),
    notes,
  };
}

/**
 * The generation path's read-only entry point.
 *
 * The durable worker uses a service-role client, which is not RLS-scoped. The
 * owner is therefore re-verified through the same `(project_id, user_id)` lookup
 * the rest of the run uses before any context row is read. An unverifiable owner
 * never yields project context; it yields only the code-authored Layer A block.
 *
 * This helper performs no model call, no write and no run-state mutation. A
 * missing migration 91 is reported in `status` and the run continues with the
 * degraded block, because durable context is subordinate evidence, not authority.
 */
export async function loadGenerationEngineeringContext(input: {
  projectId: string;
  userId: string;
  files: readonly { path: string; content: string }[];
  terms: readonly string[];
  client: SupabaseClient | null;
  maxEntries?: number;
}): Promise<EngineeringContextLoad> {
  const base = {
    projectId: input.projectId,
    terms: input.terms,
    maxEntries: input.maxEntries,
  };
  if (!input.client) {
    return unavailableEngineeringContext({
      ...base,
      notes: ["context_unavailable_no_client"],
    });
  }

  const owned = await getProject(input.userId, input.projectId, input.client);
  if (isStoreFailure(owned) || !owned.data) {
    return unavailableEngineeringContext({
      ...base,
      notes: ["context_owner_not_verified"],
    });
  }

  return loadEngineeringContext({ ...base, files: input.files, supabase: input.client });
}

export interface ReviewContextRecordInput {
  projectId: string;
  runId: string | null;
  taskId: string | null;
  verdict: string;
  files: readonly { path: string; content: string }[];
  affectedPaths: readonly string[];
  findingsCount: number;
  blockingCount: number;
  decisions: readonly string[];
}

export interface ReviewContextRecordResult {
  ok: boolean;
  code: ContextStoreCode | null;
  documentId: string | null;
  updateId: string | null;
  decisionIds: string[];
  notes: string[];
}

/**
 * Record what a review actually established. This updates the DUABLE context,
 * not the source, and it never records verification it did not perform.
 */
export async function recordReviewContext(
  input: ReviewContextRecordInput,
): Promise<ReviewContextRecordResult> {
  const notes: string[] = [];
  const refs = input.files.slice(0, 40).map((file) => ({
    path: file.path,
    hash: contentHash(file.content),
  }));

  const summary = [
    `Review verdict: ${input.verdict}.`,
    `Findings: ${input.findingsCount} total, ${input.blockingCount} blocking.`,
    input.runId ? `Generation run: ${input.runId}.` : "No generation run attached.",
    input.affectedPaths.length
      ? `Affected paths: ${input.affectedPaths.slice(0, 40).join(", ")}.`
      : "No affected paths were recorded.",
    "Validation: unverified. A review is not a build, runtime check or deployment.",
  ].join("\n");

  const document = await upsertContextDocument({
    projectId: input.projectId,
    layer: "history",
    documentType: "review",
    title: input.runId ? `run:${input.runId}` : `task:${input.taskId ?? "unattached"}`,
    content: summary,
    contentHash: contentHash(summary),
    refs,
    runId: input.runId,
    taskId: input.taskId,
    verification: "derived",
  });

  if ("code" in document) {
    notes.push(`context_document_${document.code.toLowerCase()}`);
  }

  const update = await recordContextUpdate({
    projectId: input.projectId,
    runId: input.runId,
    changeSummary: summary,
    affectedPaths: input.affectedPaths,
    sourceRevision: input.runId,
    /** ⚠️ Never "verified": nothing was built, run or deployed by this call. */
    validationStatus: "unverified",
  });

  if ("code" in update) notes.push(`context_update_${update.code.toLowerCase()}`);

  const decisionIds: string[] = [];
  for (const decision of input.decisions.slice(0, 4)) {
    const recorded = await recordEngineeringDecision({
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      decisionType: "review_outcome",
      decision: decision.slice(0, 4_000),
      rationale: summary,
      evidenceReferences: input.affectedPaths.slice(0, 40),
      status: "accepted",
    });
    if ("data" in recorded) decisionIds.push(recorded.data);
    else notes.push(`decision_${recorded.code.toLowerCase()}`);
  }

  return {
    ok: document.ok || update.ok || decisionIds.length > 0,
    code: "code" in document ? document.code : null,
    documentId: document.ok ? document.data : null,
    updateId: update.ok ? update.data : null,
    decisionIds,
    notes,
  };
}
