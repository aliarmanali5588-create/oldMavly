/**
 * ═══ ONE RETRY POLICY: THE COMPLETE FAILURE-CLASS MATRIX ════════════════════
 *
 * These pin the corrected provider failure taxonomy. The defect they exist to
 * prevent:
 *
 *   `requiresScopeReduction` listed `provider_timeout_idle`, so an idle stall was
 *   treated as an oversized request and the manifest call's explicit
 *   `retryTimeoutAsIs` opt-in could never fire. `identicalRetryAllowed` listed
 *   only `provider_connection` and `rate_limited`, so `provider_error` — the class
 *   a transient HTTP 5xx becomes — was refused even though the adapter marks it
 *   retryable.
 *
 * The correction is at the source: the helpers now take the two facts that live
 * outside the class (the adapter's verdict and the call class's opt-in), and the
 * production call site reads one decision instead of patching two.
 *
 * Every assertion is pure arithmetic over the real modules. No provider call, no
 * file write, no database.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  classifyProviderFailureClass,
  identicalRetryAllowed,
  recoveryActionFor,
  requiresScopeReduction,
  type ProviderFailureClass,
  type RecoveryAction,
  type RetryContext,
} from "../src/lib/ai/timeout-classification";
import { classifyHttpFailure } from "../src/lib/ai/chat-contract";
import { providerCallPolicyFor } from "../src/lib/ai/agent";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const agent = read("src/lib/ai/agent.ts");

/** Every class in the union. A missing entry fails the exhaustiveness check. */
const CLASSES: readonly ProviderFailureClass[] = [
  "provider_timeout_idle",
  "provider_timeout_absolute",
  "provider_cancelled",
  "worker_deadline",
  "output_limit",
  "malformed_response",
  "provider_connection",
  "provider_error",
  "rate_limited",
  "unknown",
];

/** The call classes, as `providerCallPolicyFor` actually configures them. */
const manifestPolicy = providerCallPolicyFor("manifest", { modelMaxTokens: 24_000 });
const batchPolicy = providerCallPolicyFor("batch", { modelMaxTokens: 24_000 });
const repairPolicy = providerCallPolicyFor("repair", { modelMaxTokens: 24_000 });

const ctx = (retryable: boolean, retryTimeoutAsIs: boolean): RetryContext => ({
  retryable,
  retryTimeoutAsIs,
});

/**
 * ═══ THE POLICY TABLE ═══════════════════════════════════════════════════════
 *
 * For each class: does it need a reduced scope, and may it be repeated as-is
 * when the adapter says retryable and the call class opted in?
 */
const TABLE: ReadonlyArray<{
  failureClass: ProviderFailureClass;
  scopeReduction: boolean;
  identicalWithOptIn: boolean;
  /** Why this row is what it is, in terms of the production code. */
  evidence: string;
}> = [
  {
    failureClass: "provider_timeout_idle",
    scopeReduction: false,
    identicalWithOptIn: true,
    evidence:
      "An idle stall is not an oversized request: the manifest call sets retryTimeoutAsIs true and the batch loop reduces scope when it does not.",
  },
  {
    failureClass: "provider_timeout_absolute",
    scopeReduction: true,
    identicalWithOptIn: false,
    evidence:
      "The request exceeded its absolute window; repeating it reproduces the same failure at the same cost.",
  },
  {
    failureClass: "provider_cancelled",
    scopeReduction: false,
    identicalWithOptIn: false,
    evidence:
      "The caller cancelled. `openrouter.ts` returns retryable:false for an external abort.",
  },
  {
    failureClass: "worker_deadline",
    scopeReduction: true,
    identicalWithOptIn: false,
    evidence: "The run is out of time budget; a retry cannot finish inside it.",
  },
  {
    failureClass: "output_limit",
    scopeReduction: true,
    identicalWithOptIn: false,
    evidence:
      "`finish_reason: length` is answered by the compact retry and batch splitting, never by the same request.",
  },
  {
    failureClass: "malformed_response",
    scopeReduction: true,
    identicalWithOptIn: false,
    evidence:
      "Malformed output gets the bounded repair path; a generic transient retry would bypass it.",
  },
  {
    failureClass: "provider_connection",
    scopeReduction: false,
    identicalWithOptIn: true,
    evidence: "A dropped connection is the canonical identical-retry case.",
  },
  {
    failureClass: "provider_error",
    scopeReduction: false,
    identicalWithOptIn: true,
    evidence:
      "Class of TRANSIENT (5xx/408) AND of AUTHENTICATION/CONTENT_FILTER. The adapter's verdict decides; the class alone must not.",
  },
  {
    failureClass: "rate_limited",
    scopeReduction: false,
    identicalWithOptIn: true,
    evidence: "HTTP 429 is retryable with the provider's retryAfterMs honored.",
  },
  {
    failureClass: "unknown",
    scopeReduction: false,
    identicalWithOptIn: true,
    evidence:
      "An unclassified failure carries no evidence of being oversized; the adapter's verdict decides.",
  },
];

test("the policy table covers every class in the union", () => {
  assert.deepEqual(
    [...TABLE.map((row) => row.failureClass)].sort(),
    [...CLASSES].sort(),
    "every ProviderFailureClass must have a row",
  );
  assert.equal(new Set(TABLE.map((row) => row.failureClass)).size, CLASSES.length);
});

test("requiresScopeReduction matches the table for every class", () => {
  for (const row of TABLE) {
    assert.equal(
      requiresScopeReduction(row.failureClass),
      row.scopeReduction,
      `${row.failureClass}: ${row.evidence}`,
    );
  }
});

test("identicalRetryAllowed matches the table for every class", () => {
  for (const row of TABLE) {
    assert.equal(
      identicalRetryAllowed(row.failureClass, ctx(true, true)),
      row.identicalWithOptIn,
      `${row.failureClass} with opt-in: ${row.evidence}`,
    );
  }
});

test("a non-retryable failure is never retried, whatever its class", () => {
  /**
   * The adapter's verdict is the outer gate. This is what keeps
   * AUTHENTICATION, CONTENT_FILTER and 402 non-retryable even though they
   * classify as `provider_error`.
   */
  for (const failureClass of CLASSES) {
    assert.equal(
      identicalRetryAllowed(failureClass, ctx(false, true)),
      false,
      `${failureClass} must not be retried when the adapter refused it`,
    );
  }
});

test("the idle opt-in cannot be reached without the call class opting in", () => {
  for (const policy of [batchPolicy, repairPolicy]) {
    assert.equal(policy.retryTimeoutAsIs, false, "batch and repair must not opt in");
    assert.equal(
      identicalRetryAllowed("provider_timeout_idle", ctx(true, policy.retryTimeoutAsIs)),
      false,
      "an idle timeout is not retried identically by a call class that did not opt in",
    );
  }
  assert.equal(manifestPolicy.retryTimeoutAsIs, true, "the manifest call opts in");
  assert.equal(
    identicalRetryAllowed("provider_timeout_idle", ctx(true, manifestPolicy.retryTimeoutAsIs)),
    true,
    "the manifest call's idle opt-in must work",
  );
});

test("an absolute timeout is never retried identically, even with the opt-in", () => {
  /**
   * ⚠️ THE DISTINCTION THE DEFECT BLURRED. `retryTimeoutAsIs` is a per-class
   * opt-in for IDLE stalls only; an absolute cap must not ride on it.
   */
  assert.equal(
    identicalRetryAllowed("provider_timeout_absolute", ctx(true, true)),
    false,
  );
  assert.equal(
    identicalRetryAllowed("provider_timeout_absolute", ctx(true, manifestPolicy.retryTimeoutAsIs)),
    false,
  );
});

test("a transient HTTP 5xx keeps the adapter's retryability", () => {
  /**
   * The second half of the original defect: `provider_error` was refused by name.
   * A 500/503 classifies as TRANSIENT and must still retry.
   */
  for (const status of [500, 502, 503, 504]) {
    const verdict = classifyHttpFailure(status);
    assert.equal(verdict.retryable, true, `${status} must be retryable`);
    const failureClass = classifyProviderFailureClass({ errorCode: verdict.code });
    assert.equal(failureClass, "provider_error", `${status} classifies as provider_error`);
    assert.equal(
      identicalRetryAllowed(failureClass, ctx(verdict.retryable, false)),
      true,
      `${status} (TRANSIENT) must retry`,
    );
  }
});

test("a non-retryable HTTP error stays non-retryable", () => {
  for (const status of [400, 401, 402, 403, 404, 405, 409, 422, 501, 505]) {
    const verdict = classifyHttpFailure(status);
    assert.equal(verdict.retryable, false, `${status} must not be retryable`);
    const failureClass = classifyProviderFailureClass({ errorCode: verdict.code });
    assert.equal(
      identicalRetryAllowed(failureClass, ctx(verdict.retryable, true)),
      false,
      `${status} (${verdict.code}) must not retry`,
    );
  }
});

test("classification returns the expected class for each production signal", () => {
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "idle" }),
    "provider_timeout_idle",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "absolute" }),
    "provider_timeout_absolute",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "external" }),
    "provider_cancelled",
  );
  /** A timeout with no classification is treated as absolute — the safe default. */
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT" }),
    "provider_timeout_absolute",
  );
  assert.equal(classifyProviderFailureClass({ finishReason: "length" }), "output_limit");
  assert.equal(classifyProviderFailureClass({ errorCode: "OUTPUT_LIMIT" }), "output_limit");
  assert.equal(
    classifyProviderFailureClass({ errorCode: "EMPTY_COMPLETION" }),
    "malformed_response",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "GENERATION_MALFORMED" }),
    "malformed_response",
  );
  assert.equal(classifyProviderFailureClass({ errorCode: "RATE_LIMITED" }), "rate_limited");
  assert.equal(classifyProviderFailureClass({ errorCode: "NETWORK" }), "provider_connection");
  assert.equal(
    classifyProviderFailureClass({ message: "fetch failed" }),
    "provider_connection",
  );
  assert.equal(
    classifyProviderFailureClass({ retryReason: "deadline" }),
    "worker_deadline",
  );
  assert.equal(classifyProviderFailureClass({ errorCode: "TRANSIENT" }), "provider_error");
  assert.equal(classifyProviderFailureClass({}), "unknown");
});

test("output limit is never an identical retry, with or without the opt-in", () => {
  /**
   * The compact retry and batch splitting own this class. A generic identical
   * retry would pay for the same truncation again.
   */
  for (const optIn of [true, false]) {
    assert.equal(identicalRetryAllowed("output_limit", ctx(true, optIn)), false);
  }
  assert.equal(requiresScopeReduction("output_limit"), true);
});

test("malformed output is repaired, never retried as a transient failure", () => {
  for (const optIn of [true, false]) {
    assert.equal(identicalRetryAllowed("malformed_response", ctx(true, optIn)), false);
  }
  assert.equal(requiresScopeReduction("malformed_response"), true);
});

test("cancellation is never retried, even when the adapter marks it retryable", () => {
  /**
   * `openrouter.ts` returns retryable:false for an external abort, so the outer
   * gate already refuses. This asserts the class rule independently, so a future
   * adapter change cannot turn a user's cancel into a retry.
   */
  assert.equal(identicalRetryAllowed("provider_cancelled", ctx(true, true)), false);
  assert.equal(identicalRetryAllowed("provider_cancelled", ctx(false, true)), false);
});

test("the production call site reads one decision, not two patched helpers", () => {
  /**
   * The caller must not restate policy. It passes the class and the two context
   * facts to `identicalRetryAllowed` and uses the answer directly.
   */
  assert.match(
    agent,
    /const retryable = identicalRetryAllowed\(failureClass, \{[\s\S]{0,200}retryTimeoutAsIs: policy\.retryTimeoutAsIs,/,
  );
  /** The old patchwork must be gone. */
  assert.doesNotMatch(agent, /taxonomyRefuses/);
  assert.doesNotMatch(agent, /scopeReductionRefuses/);
  assert.doesNotMatch(agent, /idleRetryOptIn/);
  /** The adapter's verdict is passed through, never recomputed. */
  assert.match(agent, /retryable: result\.retryable,/);
});

test("the bounded retry machinery is untouched", () => {
  /**
   * Every retry still passes the attempt ceiling, the remaining-budget floor and
   * the cancellation check. This fix changed the classification, not the bounds.
   */
  assert.match(agent, /maxAttempts: 2/);
  assert.match(agent, /cumulativeProviderAttempts\(state\) >= attemptCeiling/);
  assert.match(agent, /refusedBeforeSending = true/);
  assert.match(agent, /const reducible = call\.code === "OUTPUT_LIMIT" \|\| call\.code === "TIMEOUT"/);
  assert.match(agent, /truncationRecoveries > truncationLimit/);
});

test("the helpers are pure and deterministic", () => {
  /** Same input, same answer — no clock, no I/O, no module state. */
  for (const failureClass of CLASSES) {
    const first = identicalRetryAllowed(failureClass, ctx(true, true));
    const second = identicalRetryAllowed(failureClass, ctx(true, true));
    assert.equal(first, second);
    assert.equal(typeof requiresScopeReduction(failureClass), "boolean");
  }
});

/**
 * ═══ ONE RECOVERY POLICY ════════════════════════════════════════════════════
 *
 * `identicalRetryAllowed` answers "may this exact request be sent again?". The
 * generation loop asks a second question right after it: what must the next
 * attempt change? That answer used to live in two places — this module and a
 * local `reducible = OUTPUT_LIMIT || TIMEOUT` in `agent.ts`.
 *
 * These pin `recoveryActionFor` as the single answer, and pin the two behaviors
 * that the old local condition got wrong.
 */

/** The recovery each class must produce, with a repair still available. */
const RECOVERY_TABLE: ReadonlyArray<{
  failureClass: ProviderFailureClass;
  retryable: boolean | null;
  retryTimeoutAsIs: boolean;
  repairConsumed: boolean;
  expected: RecoveryAction;
  evidence: string;
}> = [
  {
    failureClass: "output_limit",
    retryable: false,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_reduced_scope",
    evidence:
      "`outputLimitFailure` is retryable:false on purpose; recovery is the compact retry or a split, never a repeat.",
  },
  {
    failureClass: "malformed_response",
    retryable: false,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "repair_output",
    evidence: "One bounded repair for a malformed or empty response.",
  },
  {
    failureClass: "malformed_response",
    retryable: false,
    retryTimeoutAsIs: false,
    repairConsumed: true,
    expected: "stop",
    evidence: "The repair was already spent; a second one is an unbounded loop.",
  },
  {
    failureClass: "provider_cancelled",
    retryable: false,
    retryTimeoutAsIs: true,
    repairConsumed: false,
    expected: "stop",
    evidence: "A cancelled run never continues, whatever the call class allows.",
  },
  {
    failureClass: "worker_deadline",
    retryable: false,
    retryTimeoutAsIs: true,
    repairConsumed: false,
    expected: "stop",
    evidence:
      "The run refused to start an attempt it could not finish; splitting cannot buy back the budget.",
  },
  {
    failureClass: "provider_timeout_idle",
    retryable: true,
    retryTimeoutAsIs: true,
    repairConsumed: false,
    expected: "retry_identical",
    evidence: "The manifest call opts in to one identical idle retry.",
  },
  {
    failureClass: "provider_timeout_idle",
    retryable: true,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_reduced_scope",
    evidence: "Batch and repair do not opt in, so they reduce scope instead.",
  },
  {
    failureClass: "provider_timeout_absolute",
    retryable: true,
    retryTimeoutAsIs: true,
    repairConsumed: false,
    expected: "retry_reduced_scope",
    evidence: "An absolute cap repeats the same wall-clock window, opt-in or not.",
  },
  {
    failureClass: "rate_limited",
    retryable: true,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_after_backoff",
    evidence: "HTTP 429 honors the provider's own retryAfterMs.",
  },
  {
    failureClass: "provider_connection",
    retryable: true,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_identical",
    evidence: "A dropped connection is the canonical identical retry.",
  },
  {
    failureClass: "provider_error",
    retryable: true,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_identical",
    evidence: "A transient 5xx may succeed on the same request.",
  },
  {
    failureClass: "unknown",
    retryable: true,
    retryTimeoutAsIs: false,
    repairConsumed: false,
    expected: "retry_identical",
    evidence: "The adapter's verdict is authoritative for an unclassified failure.",
  },
];

test("recoveryActionFor matches the table for every row", () => {
  for (const row of RECOVERY_TABLE) {
    assert.equal(
      recoveryActionFor({
        failure: row.failureClass,
        retryable: row.retryable,
        retryTimeoutAsIs: row.retryTimeoutAsIs,
        repairConsumed: row.repairConsumed,
      }),
      row.expected,
      `${row.failureClass}: ${row.evidence}`,
    );
  }
});

test("the recovery table covers every class", () => {
  assert.deepEqual(
    [...new Set(RECOVERY_TABLE.map((row) => row.failureClass))].sort(),
    [...CLASSES].sort(),
  );
});

test("no class without a retryable verdict is authorized to retry", () => {
  /**
   * The policy can only refuse. A non-retryable verdict stops every class whose
   * recovery is a provider call — the scope-reducing and repair classes are the
   * only exceptions, and they are decided before retryability on purpose.
   */
  for (const failureClass of CLASSES) {
    const action = recoveryActionFor({
      failure: failureClass,
      retryable: false,
      retryTimeoutAsIs: true,
      repairConsumed: false,
    });
    if (
      failureClass === "output_limit" ||
      failureClass === "malformed_response"
    ) {
      assert.notEqual(action, "stop", `${failureClass} is recovered by doing less work`);
      continue;
    }
    assert.equal(action, "stop", `${failureClass} must stop when the adapter refused it`);
  }
});

test("a missing verdict is treated as a refusal, never as permission", () => {
  for (const failureClass of CLASSES) {
    const action = recoveryActionFor({
      failure: failureClass,
      retryable: null,
      retryTimeoutAsIs: true,
      repairConsumed: false,
    });
    assert.notEqual(
      action,
      "retry_identical",
      `${failureClass} must not retry without an adapter verdict`,
    );
  }
});

test("an identical retry is only ever chosen where identicalRetryAllowed agrees", () => {
  /**
   * ⚠️ THE TWO SURFACES MUST NOT DISAGREE. This is the defect the task exists to
   * remove: one helper permitting a repeat while the loop reduced scope instead.
   */
  for (const failureClass of CLASSES) {
    for (const retryable of [true, false]) {
      for (const retryTimeoutAsIs of [true, false]) {
        const action = recoveryActionFor({
          failure: failureClass,
          retryable,
          retryTimeoutAsIs,
          repairConsumed: false,
        });
        if (action !== "retry_identical") continue;
        assert.equal(
          identicalRetryAllowed(failureClass, { retryable, retryTimeoutAsIs }),
          true,
          `${failureClass} is retried identically by the loop but refused by the helper`,
        );
      }
    }
  }
});

test("a scope reduction is never paired with an identical retry", () => {
  for (const failureClass of CLASSES) {
    for (const retryable of [true, false]) {
      for (const retryTimeoutAsIs of [true, false]) {
        const action = recoveryActionFor({
          failure: failureClass,
          retryable,
          retryTimeoutAsIs,
          repairConsumed: false,
        });
        if (action !== "retry_reduced_scope") continue;
        assert.equal(
          identicalRetryAllowed(failureClass, { retryable, retryTimeoutAsIs }),
          false,
          `${failureClass} reduces scope yet the helper would allow an identical retry`,
        );
      }
    }
  }
});

test("a locally refused timeout is a worker deadline, not a provider cap", () => {
  /**
   * ⚠️ THE CLASSIFICATION GAP THIS TASK CLOSED. `deadlineFailure` is a TIMEOUT
   * with `retryable: false` that never reached the provider. Classified as an
   * absolute cap, the loop answered it by splitting the batch — spending the
   * finalization reserve to reproduce the same refusal.
   */
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", retryable: false }),
    "worker_deadline",
  );
  /** A real provider timeout keeps its own class. */
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", retryable: true }),
    "provider_timeout_absolute",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT" }),
    "provider_timeout_absolute",
  );
  assert.equal(
    classifyProviderFailureClass({
      errorCode: "TIMEOUT",
      timeoutClassification: "idle",
      retryable: true,
    }),
    "provider_timeout_idle",
  );
  /** The refusal stops; the provider cap reduces. */
  assert.equal(
    recoveryActionFor({
      failure: classifyProviderFailureClass({ errorCode: "TIMEOUT", retryable: false }),
      retryable: false,
      retryTimeoutAsIs: false,
      repairConsumed: false,
    }),
    "stop",
  );
  assert.equal(
    recoveryActionFor({
      failure: classifyProviderFailureClass({ errorCode: "TIMEOUT", retryable: true }),
      retryable: true,
      retryTimeoutAsIs: false,
      repairConsumed: false,
    }),
    "retry_reduced_scope",
  );
});

test("the batch loop reads the policy instead of restating it", () => {
  /**
   * The old local condition is gone. The loop asks the taxonomy, and the only
   * thing it derives from the answer is whether this failure reduces scope.
   */
  assert.match(agent, /const recovery = recoveryActionFor\(\{/);
  assert.match(agent, /const reducible = recovery === "retry_reduced_scope";/);
  assert.doesNotMatch(
    agent,
    /const reducible = call\.code === "OUTPUT_LIMIT" \|\| call\.code === "TIMEOUT"/,
  );
  /** The batch call class does not opt in to an identical timeout retry. */
  assert.match(agent, /retryTimeoutAsIs: batchPolicy\.retryTimeoutAsIs/);
});

test("the repair path reports its repair as already consumed", () => {
  assert.match(agent, /const repairRecovery = recoveryActionFor\(\{/);
  assert.match(agent, /repairConsumed: true,/);
});

test("the planner asks the same policy as the batch loop", () => {
  assert.match(agent, /retryTimeoutAsIs: manifestPolicy\.retryTimeoutAsIs/);
});

test("the recorded attempt class uses the same verdict the loop acted on", () => {
  /**
   * Telemetry must not contradict the run: a locally refused timeout is recorded
   * as `worker_deadline`, which is what the loop did.
   */
  assert.match(agent, /isChatCompletionFailure\(result\) \? result\.retryable : null/);
  assert.match(agent, /retryable,\n\s*\}\)/);
});

test("every recovery action is reachable from real production behavior", () => {
  /**
   * No speculative action. Each one is produced by at least one class above, and
   * each maps to a branch the loop actually implements.
   */
  const produced = new Set(
    RECOVERY_TABLE.map((row) => row.expected),
  );
  for (const action of [
    "stop",
    "retry_identical",
    "retry_reduced_scope",
    "repair_output",
    "retry_after_backoff",
  ] as const) {
    assert.equal(produced.has(action), true, `${action} has no producing class`);
  }
});
