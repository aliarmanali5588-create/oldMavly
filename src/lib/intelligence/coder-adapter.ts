/**
 * ═══ THE CODER EXECUTION ADAPTER (READ-ONLY I/O) ═════════════════════════════
 *
 * This is the narrow bridge between the adaptive orchestrator and the EXISTING
 * generation engine. It reads what the real `generateApp` pipeline durably
 * produced for one already-admitted run and returns a typed evidence record.
 *
 * ═══⚠️ WHAT IT DELIBERATELY DOES NOT DO ══════════════════════════════════════
 *
 *   · it does NOT admit a generation job — `create_generation_job` and the
 *     credit-aware wrapper remain the only admission authority;
 *   · it does NOT create a project or a run;
 *   · it does NOT call `generateApp`;
 *   · it does NOT write `project_files`, a checkpoint, a snapshot or any
 *     `project_runs` column;
 *   · it does NOT reserve, settle or refund a credit;
 *   · it does NOT clear, extend or inspect a worker lease as an authority, and it
 *     does NOT touch a cancellation flag.
 *
 * The engine stays the only writer. This adapter is a READER, which is what makes
 * `engineExecuted` a fact instead of a claim.
 *
 * ═══⚠️ OWNERSHIP ════════════════════════════════════════════════════════════
 *
 * `getRun` filters by both `project_id` and `id` through the caller's RLS-scoped
 * client, so a foreign project yields no row rather than another owner's run.
 *
 * The derivation itself lives in `coder-evidence.ts` and is pure, so it can be
 * tested with no database client.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { getRun, isStoreFailure } from "@/lib/mavly/store";
import {
  coderEvidenceFromRun,
  summarizeCoderEvidence,
  unavailableCoderEvidence,
  type CoderExecutionEvidence,
  type CoderExecutionSpec,
} from "./coder-evidence";

export type {
  CoderEvidenceCode,
  CoderExecutionEvidence,
  CoderExecutionSpec,
} from "./coder-evidence";
export { summarizeCoderEvidence } from "./coder-evidence";

/**
 * Read the durable evidence of ONE existing run.
 *
 * No network, no model, no write. A missing run is `run_not_found`; a foreign
 * project is `ownership_denied`; an absent/failed store is `store_unavailable`.
 * In all three cases `engineExecuted` stays false and no execution is implied.
 */
export async function readCoderExecution(
  spec: CoderExecutionSpec,
  supabase?: SupabaseClient | null,
): Promise<CoderExecutionEvidence> {
  const result = await getRun(spec.projectId, spec.runId, supabase);

  if (isStoreFailure(result)) {
    const denied = result.code === "FORBIDDEN" || result.code === "NOT_FOUND";
    return unavailableCoderEvidence(
      spec,
      denied ? "ownership_denied" : "store_unavailable",
      [
        denied
          ? "The run does not belong to a project this caller owns."
          : `The run store could not be read (${result.code ?? "UNKNOWN"}).`,
        "No execution is implied: the adapter only reports durable evidence.",
      ],
    );
  }

  if (!result.data) {
    return unavailableCoderEvidence(spec, "run_not_found", [
      "No durable run exists for this project and run id.",
      "The adapter does not admit work, so it cannot and does not create one.",
    ]);
  }

  return coderEvidenceFromRun(spec, result.data);
}

export { summarizeCoderEvidence as describeCoderEvidence };
