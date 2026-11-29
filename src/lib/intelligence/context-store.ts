/**
 * ═══ DURABLE ENGINEERING CONTEXT PERSISTENCE (migration 91) ══════════════════
 *
 * Every write goes through a migration-91 SECURITY DEFINER RPC that re-checks
 * the caller's ownership of `public.projects`. The caller's RLS-scoped client is
 * the only client used here; this module never creates a service-role client and
 * the browser never supplies a user id.
 *
 * ⚠️ FAILURE IS REPORTED, NEVER SWALLOWED INTO A FALSE SUCCESS. A missing
 * migration returns `MIGRATION_REQUIRED`; the caller reports that context was
 * not persisted rather than implying it was.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseServerClient } from "@/lib/supabase/server";
import type {
  ContextEntry,
  ContextLayer,
  ContextSourceRef,
  ContextVerification,
} from "./context-manifest";

export type ContextStoreCode =
  | "UNAVAILABLE"
  | "MIGRATION_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "FAILED";

export type ContextStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ContextStoreCode; error: string };

async function client(supabase?: SupabaseClient | null): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  return createSupabaseServerClient();
}

function classify(error: { code?: string | null; message?: string | null } | null): {
  code: ContextStoreCode;
  error: string;
} {
  const message = (error?.message ?? "").toLowerCase();
  const pgCode = error?.code ?? "";
  if (pgCode === "42P01" || pgCode === "42883" || message.includes("does not exist")) {
    return {
      code: "MIGRATION_REQUIRED",
      error: "The durable engineering-context schema is not installed. Apply migration 91.",
    };
  }
  if (pgCode === "42501" || message.includes("project_not_owned") || message.includes("auth_required")) {
    return { code: "FORBIDDEN", error: "You do not have access to this project." };
  }
  if (pgCode === "PGRST116" || message.includes("no rows")) {
    return { code: "NOT_FOUND", error: "This context record could not be found." };
  }
  return { code: "FAILED", error: "The engineering context could not be saved." };
}

const DOCUMENT_COLUMNS =
  "id,context_layer,document_type,title,content,content_hash,refs,source_revision,verification,status,run_id,updated_at";

interface DocumentRow {
  id: string;
  context_layer: string;
  document_type: string;
  title: string;
  content: string;
  content_hash: string | null;
  refs: unknown;
  source_revision: string | null;
  verification: string;
  status: string;
  run_id: string | null;
  updated_at: string;
}

function refsOf(value: unknown): ContextSourceRef[] {
  if (!Array.isArray(value)) return [];
  const refs: ContextSourceRef[] = [];
  for (const item of value.slice(0, 40)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path.slice(0, 400) : "";
    const hash = typeof record.hash === "string" ? record.hash.slice(0, 128) : "";
    if (!path) continue;
    refs.push({ path, hash });
  }
  return refs;
}

function layerOf(value: string): ContextLayer {
  return value === "task" || value === "history" || value === "global" ? value : "project";
}

function verificationOf(row: DocumentRow): ContextVerification {
  if (row.status === "stale" || row.verification === "stale") return "stale";
  return row.verification === "verified" ? "verified" : "derived";
}

function mapDocument(row: DocumentRow): ContextEntry {
  return {
    version: 1,
    layer: layerOf(row.context_layer),
    key: `${row.document_type}/${row.title}`,
    summary: row.content.slice(0, 4_000),
    refs: refsOf(row.refs),
    projectId: null,
    sourceRevision: row.source_revision,
    updatedAt: row.updated_at,
    verification: verificationOf(row),
  };
}

export interface ContextDocumentRecord extends ContextEntry {
  id: string;
  projectId: string;
  documentType: string;
  title: string;
  status: string;
  runId: string | null;
}

/**
 * Read this project's durable context documents. RLS restricts the rows to the
 * caller's own projects, so a foreign project id yields an empty set rather
 * than another owner's knowledge.
 */
export async function listContextDocuments(
  projectId: string,
  limit = 60,
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<ContextDocumentRecord[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db
    .from("engineering_context_documents")
    .select(DOCUMENT_COLUMNS)
    .eq("project_id", projectId)
    .in("status", ["active", "stale"])
    .order("updated_at", { ascending: false })
    .limit(Math.max(1, Math.min(200, limit)));

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }

  return {
    ok: true,
    data: (data ?? []).map((raw) => {
      const row = raw as unknown as DocumentRow;
      const entry = mapDocument(row);
      return {
        ...entry,
        id: row.id,
        projectId,
        documentType: row.document_type,
        title: row.title,
        status: row.status,
        runId: row.run_id,
      };
    }),
  };
}

export interface DecisionRecord {
  id: string;
  decisionType: string;
  decision: string;
  rationale: string;
  status: string;
  runId: string | null;
  createdAt: string;
}

export async function listEngineeringDecisions(
  projectId: string,
  limit = 10,
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<DecisionRecord[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db
    .from("engineering_decisions")
    .select("id,decision_type,decision,rationale,status,run_id,created_at")
    .eq("project_id", projectId)
    .in("status", ["accepted", "proposed"])
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(40, limit)));

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }

  return {
    ok: true,
    data: (data ?? []).map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        decisionType: String(row.decision_type ?? "general"),
        decision: String(row.decision ?? ""),
        rationale: String(row.rationale ?? ""),
        status: String(row.status ?? "accepted"),
        runId: (row.run_id as string | null) ?? null,
        createdAt: String(row.created_at),
      };
    }),
  };
}

export interface UpsertContextDocumentInput {
  projectId: string;
  layer: Exclude<ContextLayer, "global">;
  documentType: string;
  title: string;
  content: string;
  contentHash: string;
  refs: readonly ContextSourceRef[];
  sourceRevision?: string | null;
  runId?: string | null;
  taskId?: string | null;
  verification?: ContextVerification;
}

export async function upsertContextDocument(
  input: UpsertContextDocumentInput,
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<string>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db.rpc("upsert_engineering_context_document", {
    p_project_id: input.projectId,
    p_context_layer: input.layer,
    p_document_type: input.documentType,
    p_title: input.title,
    p_content: input.content,
    p_content_hash: input.contentHash,
    p_refs: input.refs,
    p_source_revision: input.sourceRevision ?? null,
    p_run_id: input.runId ?? null,
    p_task_id: input.taskId ?? null,
    p_verification: input.verification ?? "derived",
  });

  if (error || typeof data !== "string") {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data };
}

export interface RecordDecisionInput {
  projectId: string;
  runId?: string | null;
  taskId?: string | null;
  decisionType: string;
  decision: string;
  rationale: string;
  evidenceReferences?: readonly string[];
  alternatives?: readonly string[];
  status?: "proposed" | "accepted" | "rejected" | "superseded";
}

export async function recordEngineeringDecision(
  input: RecordDecisionInput,
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<string>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db.rpc("record_engineering_decision", {
    p_project_id: input.projectId,
    p_run_id: input.runId ?? null,
    p_task_id: input.taskId ?? null,
    p_decision_type: input.decisionType,
    p_decision: input.decision,
    p_rationale: input.rationale,
    p_evidence_references: input.evidenceReferences ?? [],
    p_alternatives: input.alternatives ?? [],
    p_status: input.status ?? "accepted",
  });

  if (error || typeof data !== "string") {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data };
}

export type ValidationStatus = "unverified" | "derived" | "verified" | "failed";

export interface RecordContextUpdateInput {
  projectId: string;
  runId?: string | null;
  changeSummary: string;
  affectedPaths?: readonly string[];
  sourceRevision?: string | null;
  validationStatus?: ValidationStatus;
}

export async function recordContextUpdate(
  input: RecordContextUpdateInput,
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<string>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db.rpc("record_engineering_context_update", {
    p_project_id: input.projectId,
    p_run_id: input.runId ?? null,
    p_change_summary: input.changeSummary,
    p_affected_paths: input.affectedPaths ?? [],
    p_source_revision: input.sourceRevision ?? null,
    p_validation_status: input.validationStatus ?? "unverified",
  });

  if (error || typeof data !== "string") {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data };
}

/** Incremental invalidation: only documents whose refs include a changed path. */
export async function markContextStale(
  projectId: string,
  paths: readonly string[],
  supabase?: SupabaseClient | null,
): Promise<ContextStoreResult<number>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db.rpc("mark_engineering_context_stale", {
    p_project_id: projectId,
    p_paths: paths.slice(0, 200),
  });

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data: typeof data === "number" ? data : 0 };
}
