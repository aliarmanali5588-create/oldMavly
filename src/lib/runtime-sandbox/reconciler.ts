/**
 * ═══ BOUNDED SERVER-SIDE PREVIEW RECOVERY ═══════════════════════════════════
 *
 * The worker already sweeps expiry and cleanup. This adds the missing half: a
 * terminal runtime row whose source is still valid can be recovered without a
 * browser tab. It calls the SAME `ensureRuntimeSandbox` entry point the
 * workspace uses, so reuse, single-flight locks, source hashing and the bounded
 * recovery budget stay in one place.
 *
 * ⚠️ It never calls a model, reserves credits, edits project files, or changes
 * the requested version. It never trusts a browser-supplied sandbox id.
 * ⚠️ It is intentionally bounded: at most `limit` rows per worker tick, and
 * only rows whose recovery policy says `start` now.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { newTraceId } from "@/lib/observability/correlation";
import { isProjectInRuntimeCohort, runtimeSandboxConfig } from "./config";
import { decideRuntimeRecovery } from "./recovery";
import { ensureRuntimeSandbox } from "./service";
import { normalizeRuntimeSandboxRow, RUNTIME_ROW_COLUMNS } from "./store";

/**
 * A preview actively used in the last idle window. The worker's own tick is the
 * clock; this is deliberately shorter than the configured sandbox idle timeout
 * so recovery can happen before a returning user sees a dead frame.
 */
const ACTIVE_LEASE_MS = 15 * 60_000;

export interface PreviewRecoverySummary {
  candidates: number;
  started: number;
  reused: number;
  waiting: number;
  exhausted: number;
  failed: number;
  error: string | null;
}

/**
 * Recover eligible terminal runtime rows from the worker. The caller supplies
 * the service-role client; project ownership is enforced by the same project
 * lookup inside `ensureRuntimeSandbox` as for an owner request.
 */
export async function reconcilePreviewSandboxes(input: {
  client: SupabaseClient;
  limit?: number;
  nowMs?: number;
}): Promise<PreviewRecoverySummary> {
  const summary: PreviewRecoverySummary = {
    candidates: 0,
    started: 0,
    reused: 0,
    waiting: 0,
    exhausted: 0,
    failed: 0,
    error: null,
  };
  const config = runtimeSandboxConfig();
  if (!config.requested || config.problems.length > 0) return summary;

  const limit = Math.min(10, Math.max(1, input.limit ?? 3));
  const nowMs = input.nowMs ?? Date.now();
  /** Only terminal rows are candidates; active rows belong to their current owner. */
  const { data, error } = await input.client
    .from("project_runtime_sandboxes")
    .select(RUNTIME_ROW_COLUMNS)
    .in("state", ["expired", "failed"])
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error) {
    summary.error = error.message;
    return summary;
  }

  for (const raw of data ?? []) {
    const record = normalizeRuntimeSandboxRow(raw);
    if (!record) continue;
    if (!isProjectInRuntimeCohort(record.projectId, config)) continue;
    /**
     * Cost gate: only a preview with recent authoritative activity is eligible
     * for unattended background recovery. A historical project stays expired
     * until the user opens it, which triggers on-demand `ensureRuntimeSandbox`.
     * `ensure` reuse extends `last_activity_at`, so an actively viewed preview
     * keeps its lease fresh without a new table or column.
     */
    const activityMs = Date.parse(record.lastActivityAt);
    if (!Number.isFinite(activityMs) || nowMs - activityMs > ACTIVE_LEASE_MS) continue;
    summary.candidates += 1;

    /**
     * The stored hash is used ONLY to read the recovery budget. The authoritative
     * hash and the authoritative files are re-read inside `ensureRuntimeSandbox`
     * before any provider operation, so a stale row can never restore a wrong
     * version.
     */
    const decision = decideRuntimeRecovery({
      record,
      sourceHash: record.sourceHash ?? "",
      nowMs,
    });
    if (decision.action === "exhausted") {
      summary.exhausted += 1;
      continue;
    }
    if (decision.action === "wait") {
      summary.waiting += 1;
      continue;
    }

    const outcome = await ensureRuntimeSandbox({
      client: input.client,
      projectId: record.projectId,
      projectType: "website",
      deps: { traceId: newTraceId(), signal: null },
    });
    if (!outcome.ok) {
      summary.failed += 1;
      continue;
    }
    if (outcome.outcome === "reused") summary.reused += 1;
    else summary.started += 1;
  }
  return summary;
}
