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

import {
  buildContextEntry,
  buildContextManifest,
  contentHash,
  markStaleEntries,
  renderContextManifest,
  selectContextEntries,
  type ContextEntry,
  type ContextSelectionResult,
  type ContextManifest,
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

/** Layer A is code-authored so it can never drift from the release it ships in. */
const GLOBAL_INVARIANTS: readonly string[] = [
  "OpenRouter is the only text provider and the generation engine's model is the canonical verified one.",
  "A session is verified server-side; project access is an owned row in public.projects read through RLS.",
  "Generated source is data. Only the existing generation engine writes project_files.",
  "One durable run per logical request; the worker lease and claim fencing are authoritative.",
  "Credit accounting is append-only and server-only; unknown provider cost is NULL, never zero.",
  "Migrations are additive and are applied by a human operator, never by an agent.",
  "The verification sandbox is off by default and a running preview is not a build, a test or a deployment.",
];

export const GLOBAL_CONTEXT_ENTRY: ContextEntry = buildContextEntry(
  {
    layer: "global",
    key: "mavly/architecture-invariants",
    summary: GLOBAL_INVARIANTS.map((line) => `- ${line}`).join("\n"),
    verification: "verified",
    updatedAt: "2026-11-29T00:00:00.000Z",
  },
  "2026-11-29T00:00:00.000Z",
);

export function globalContextManifest(): ContextManifest {
  return buildContextManifest({
    sourceRevision: "release",
    architectureDocs: [
      "AGENTS.md",
      "MAVLY_CLEAN_BASELINE.md",
      "docs/architecture/ADAPTIVE_MULTI_AGENT_ARCHITECTURE.md",
      "docs/architecture/MAVLY_CONTEXT_ENGINEERING.md",
    ],
    importantPaths: [
      "src/lib/ai/agent.ts",
      "src/lib/mavly/run-agent.ts",
      "src/lib/intelligence/orchestrator.ts",
      "src/lib/intelligence/coder-adapter.ts",
    ],
    protectedSubsystems: [
      "src/lib/generation",
      "src/lib/credits",
      "src/lib/sandbox",
      "src/lib/runtime-sandbox",
      "supabase/migrations",
    ],
    invariants: [...GLOBAL_INVARIANTS],
    testLocations: ["tests/"],
    entries: [GLOBAL_CONTEXT_ENTRY],
    generatedAt: "2026-11-29T00:00:00.000Z",
  });
}

export type ContextLoadStatus = "ok" | "migration_required" | "unavailable";

export interface EngineeringContextLoad {
  status: ContextLoadStatus;
  code: ContextStoreCode | null;
  block: string;
  selection: ContextSelectionResult;
  storedDocuments: number;
  staleDocuments: number;
  decisions: DecisionRecord[];
  manifest: ContextManifest;
  notes: string[];
}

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
}): Promise<EngineeringContextLoad> {
  const notes: string[] = [];
  const documents = await listContextDocuments(input.projectId);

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

  const decisionsResult = await listEngineeringDecisions(input.projectId);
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
