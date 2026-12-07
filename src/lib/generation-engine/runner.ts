/**
 * ═══ ENGINE RUN ORCHESTRATION — SUBMIT ONCE, THEN POLL ══════════════════════
 *
 * The only order of operations that cannot duplicate a paid execution:
 *
 *   1. if a durable run handle already exists, POLL it — never submit again;
 *   2. otherwise submit exactly once;
 *   3. persist the returned handle before the first poll;
 *   4. poll to a terminal state, or return `pending` so the caller keeps the
 *      durable Mavly run resumable against the SAME handle.
 *
 * `uncertain` is a first-class answer, not an error to retry:
 *   · `stage: "submit"` means bytes may have reached the engine and no handle is
 *     durable. Re-submitting could pay twice, so the caller must end the run
 *     without an automatic retry.
 *   · `stage: "poll"` means the handle IS durable; the engine run continues and a
 *     later attempt may poll it safely.
 */

import {
  cancelEngineRun,
  getEngineRun,
  submitEngineRun,
  type EngineClientErrorCode,
  type EngineStatusView,
} from "./client";
import { type EngineLimits, type EngineRequestV1 } from "./contract";import type { EngineConfig } from "./config";
import type { EngineRunCheckpoint } from "./checkpoint";

export type EngineRunOutcome =
  | { status: "completed"; view: EngineStatusView }
  | { status: "failed"; view: EngineStatusView }
  | { status: "cancelled"; view: EngineStatusView | null }
  | { status: "pending"; view: EngineStatusView }
  | {
      status: "uncertain";
      stage: "submit" | "poll" | "checkpoint";
      code: EngineClientErrorCode | "CHECKPOINT_WRITE_FAILED";
      error: string;
    }
  | { status: "rejected"; code: EngineClientErrorCode; error: string };

export interface RunEngineInput {
  config: EngineConfig;
  request: EngineRequestV1;
  limits: Pick<
    EngineLimits,
    "maxFiles" | "maxFileBytes" | "maxTotalBytes" | "maxProviderAttempts"
  >;
  /** Existing durable handle, if a previous attempt already submitted. */
  checkpoint: EngineRunCheckpoint | null;
  /** Persist a newly received handle. `false` means the claim fence was lost. */
  onCheckpoint: (checkpoint: EngineRunCheckpoint) => Promise<boolean>;
  /** Checked between polls; a true result asks the engine to cancel. */
  isCancelled?: () => Promise<boolean>;
  deadlineAt: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A submit answered by the engine with a client error did not start a run.
 * A transport failure, a 5xx or an unparseable 2xx body may have.
 */
function submitFailureIsAmbiguous(code: EngineClientErrorCode, httpStatus: number): boolean {
  if (code === "ENGINE_NOT_CONFIGURED") return false;
  if (code === "ENGINE_REJECTED" || code === "ENGINE_CONTRACT_MISMATCH") {
    return httpStatus >= 500;
  }
  // ENGINE_TIMEOUT, ENGINE_UNREACHABLE, ENGINE_INVALID_RESPONSE
  return true;
}

export async function runEngineRun(input: RunEngineInput): Promise<EngineRunOutcome> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cancelled = input.isCancelled ?? (async () => false);

  let runId = input.checkpoint?.runId ?? null;

  if (!runId) {
    const submitted = await submitEngineRun(input.config, input.request);
    if (submitted.ok === false) {
      if (submitFailureIsAmbiguous(submitted.code, submitted.status)) {
        return {
          status: "uncertain",
          stage: "submit",
          code: submitted.code,
          error: submitted.error,
        };
      }
      return { status: "rejected", code: submitted.code, error: submitted.error };
    }
    runId = submitted.data.runId;
    const persisted = await input.onCheckpoint({
      runId,
      idempotencyKey: input.request.idempotencyKey,
      submittedAt: submitted.data.createdAt,
    });
    if (!persisted) {
      /**
       * ⚠️ THE RUN EXISTS BUT MAVLY CANNOT REMEMBER IT. Retrying would submit a
       * second paid run, so this is terminal for the attempt. The engine still
       * owns cleanup of the sandbox it started.
       */
      return {
        status: "uncertain",
        stage: "checkpoint",
        code: "CHECKPOINT_WRITE_FAILED",
        error: "The engine run started, but its handle could not be recorded.",
      };
    }
  }

  for (;;) {
    if (await cancelled()) {
      await cancelEngineRun(input.config, runId);
      return { status: "cancelled", view: null };
    }

    const polled = await getEngineRun(input.config, runId, input.limits);
    if (polled.ok === false) {
      /**
       * The handle is durable: the remote run is not lost, and a later attempt
       * polls it. Never resubmit on a poll failure.
       */
      return {
        status: "uncertain",
        stage: "poll",
        code: polled.code,
        error: polled.error,
      };
    }

    const view = polled.data;
    if (view.status === "completed") return { status: "completed", view };
    if (view.status === "failed") return { status: "failed", view };
    if (view.status === "cancelled") return { status: "cancelled", view };

    const remaining = input.deadlineAt - now();
    if (remaining <= input.config.pollIntervalMs) {
      return { status: "pending", view };
    }
    await sleep(input.config.pollIntervalMs);
  }
}
