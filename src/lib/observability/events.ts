/**
 * ═══ STRUCTURED GENERATION EVENTS ════════════════════════════════════════════
 *
 * One JSON object per line, with an allowlisted set of fields. There is no
 * metrics vendor and no database event table: these lines are what the
 * operator's log pipeline receives, and they are the source for the runbook's
 * thresholds.
 *
 * ⚠️ NEVER LOG THE PROMPT, GENERATED CODE, A CREDENTIAL, AN EMAIL OR A PROVIDER
 * RESPONSE BODY. This module is the boundary that enforces that: only known
 * event names and scalar allowlisted fields are emitted, and every string is
 * redacted before it is serialized.
 */

import { isTraceId, isUuid, redactSensitiveText } from "./correlation";

export const GENERATION_EVENTS = [
  "generation.accepted",
  "generation.rejected",
  "generation.claimed",
  "generation.claim_failed",
  "generation.heartbeat_failed",
  "generation.checkpoint",
  "generation.retry_scheduled",
  "generation.lease_recovered",
  "generation.orphaned_run_recovered",
  /**
   * One bounded recovery pass over the durable queue. Carries counts only —
   * never a prompt, a file body or a credential. `recovered` is the number of
   * runs the existing queue can still recover with no human input; `cleaned` is
   * the number that need a human.
   */
  "generation.recovery_scan",
  /**
   * One per-run recovery verdict. `status` is the decision, `reason` is the
   * closed-vocabulary cause. Emitted only for runs that are not healthy, so a
   * normal tick does not flood the log.
   */
  "generation.recovery_decision",
  "generation.lease_lost",
  "generation.completed",
  /**
   * One measured execution stage of a generation run (queue wait, planning, a
   * batch, a checkpoint, the image stage, static verification, completion).
   * Carries a duration and the cold/warm path — never a prompt or a file body.
   */
  "generation.stage_timing",
  /**
   * ═══ ONE WORKER INVOCATION BOUNDARY ═══════════════════════════════════════
   *
   * A durable run is executed by one or more worker ticks. Every other duration
   * event measures a slice INSIDE one invocation, so a 15–20 minute run that
   * spans several ticks could not previously be reconstructed: the terminal
   * `durationMs` only described the last tick.
   *
   * This event closes that gap without a schema change. It is emitted once per
   * invocation with that invocation's own duration (`invocationMs`) and the
   * run's wall clock since the durable admission (`runElapsedMs`). Summing
   * `invocationMs` across a run gives total AI/local execution time; comparing
   * it with `runElapsedMs` gives the time spent waiting between invocations.
   */
  "generation.invocation",
  /** One truthful, user-visible agent activity event persisted by migration 80. */
  "generation.agent_activity",
  /** An activity event could not be persisted; generation itself continues. */
  "generation.agent_activity_unavailable",
  /** The run's cumulative provider usage and reported cost, once at the end. */
  "generation.usage_summary",
  /**
   * One durable write of a run's cumulative reported cost outside the worker
   * (migration 76's inline path), including the truthful reason it was skipped
   * or unavailable. Never carries a prompt, a file body or a credential.
   */
  "generation.provider_cost",
  /** One durable per-request OpenRouter usage row (migration 86). */
  "generation.provider_usage",
  "generation.failed",
  /**
   * A run whose source changed but whose result snapshot could not be persisted.
   * It is refused BEFORE any terminal success, message, settlement or hand-off,
   * so the run fails with an explicit reason instead of claiming completion.
   */
  "generation.finalization_failed",
  /**
   * The normal-generation review gate's decision for one run: whether the
   * Architect/Reviewer/Tester verdict let the run proceed, and the exact
   * refusal reason when it did not. Never carries a prompt or a file body.
   */
  "generation.agent_review_gate",
  "generation.cancelled",
  "generation.dead_letter",
  "generation.worker_empty",
  "generation.worker_unavailable",
  "generation.worker_error",
  "generation.workflow_reconciled",
  "generation.security_review",
  /**
   * One bounded load of migration-91 engineering context. Carries only status,
   * counts and deterministic reason codes — never a stored summary, a file body
   * or a prompt.
   */
  "generation.context",
  "generation.provider_attempt",
  "generation.provider_response_diagnostic",
  "generation.scheduler.heartbeat",
  "generation.scheduler.completed",
  "generation.scheduler.failed",
  /**
   * One bounded-fairness decision: which queue this tick advances and why.
   * Carries the chosen turn, the reason and the verification head's wait —
   * never a prompt, a source file or a credential.
   */
  "generation.scheduler.turn",
  /** An inline run that could not finish was moved onto the durable worker queue. */
  "generation.handoff_scheduled",
  /** A hand-off was considered and refused, with the exact reason. */
  "generation.handoff_skipped",
  "orchestration.skipped",
  /**
   * ═══ LAYER B — ADAPTIVE ORCHESTRATION ═════════════════════════════════════
   *
   * One plan was built for one request. Carries the counts and the workflow kind
   * — never a prompt, a source file or a credential. `tasks` is how many agent
   * tasks were staffed; `groups` is how many may run concurrently; `skipped` is
   * how many roles were considered and deliberately not staffed.
   */
  "orchestration.plan_created",
  /** One agent task reached a terminal state, with its role and status. */
  "orchestration.task_outcome",
  /**
   * Two coder tasks were found to share a write scope. `status` is
   * `serialised` when the plan kept them apart, or `refused` when ownership
   * could not be bounded at all.
   */
  "orchestration.ownership_conflict",
  /**
   * Two agents disagreed. `status` is the resolution kind
   * (resolved_by_authority / resolved_by_evidence / needs_evidence /
   * needs_architect / needs_human). An unresolved critical contradiction is
   * reported as `blocking`.
   */
  "orchestration.contradiction",
  /** A review finding produced a targeted rework task. */
  "orchestration.rework_requested",
  /**
   * ═══ LAYER C — PROJECT INTELLIGENCE ═══════════════════════════════════════
   *
   * A project inventory was built or refreshed. Carries counts, the inventory
   * version and whether a previous snapshot was reused — never a file body, a
   * path list or a dependency name.
   */
  "project.inventory_built",
  /** A derived artefact changed freshness state (CURRENT/STALE/PARTIAL/...). */
  "project.memory_freshness",
  /**
   * An incremental update was planned. `recompute` and `reuse` are counts of
   * artefacts, `changed`/`added`/`removed` are counts of files. This is the cost
   * signal: a large `recompute` for a one-file change means the mapping is wrong.
   */
  "project.incremental_update",
  /** A dependency graph was built, with its edge and incompleteness counts. */
  "project.dependency_graph",
  /**
   * A schema or API snapshot was derived. `status` is the deployment status, which
   * is `not_verified` for anything read from a migration file.
   */
  "project.contract_snapshot",
  /** Design-system facts were extracted, with extracted/inferred counts. */
  "project.design_system",
  /** Project context was assembled for one agent role. */
  "project.context_retrieved",
  /** Stored memory was invalidated because a referenced file changed. */
  "project.memory_invalidated",
  /** A conversation-only routing decision. Never a generation run. */
  "conversation.routed",
  /** Durable conversation lifecycle facts. Never a generation run. */
  "conversation.created",
  "conversation.message_saved",
  "conversation.listed",
  "conversation.resumed",
  "image.plan",
  "image.asset",
  "managed_backend.stage",
  /**
   * ═══ ENROLLMENT (migration 37) ════════════════════════════════════════════
   *
   * One event per enrollment transition, plus the two decisions that matter
   * operationally: an authorization refusal and a successful provisioning
   * authorization. These carry a cohort, a policy version and a reason code —
   * never a salt, a connection URI or an operator note.
   */
  "managed_backend.enrollment.requested",
  "managed_backend.enrollment.approved",
  "managed_backend.enrollment.rejected",
  "managed_backend.enrollment.revoked",
  "managed_backend.enrollment.suspended",
  "managed_backend.enrollment.resumed",
  "managed_backend.cohort.assigned",
  "managed_backend.authorization.denied",
  "managed_backend.provisioning.authorized",
  "image.stage",
  "credits.reserved",
  "credits.settled",
  "credits.released",
  "credits.refused",
  "credits.settlement_deferred",
  "credits.usage_recorded",
] as const;

export type GenerationEventName = (typeof GENERATION_EVENTS)[number];

/**
 * Verification lifecycle events. They share this module's allowlist, redaction
 * and transport, so a verification log line can never contain more than a
 * generation line can.
 */
export const VERIFICATION_EVENTS = [
  "verification.enqueued",
  "verification.enqueue_skipped",
  "verification.enqueue_failed",
  "verification.claimed",
  "verification.stage",
  "verification.runtime",
  "verification.health",
  "verification.screenshot",
  "verification.repair",
  "verification.completed",
  "verification.cleanup",
  "verification.recovered",
  "verification.unavailable",
  "verification.lease_lost",
  "verification.error",
] as const;

export type VerificationEventName = (typeof VERIFICATION_EVENTS)[number];

/**
 * ═══ LAYER D — QUALITY LIFECYCLE EVENTS ═════════════════════════════════════
 *
 * A separate channel from verification on purpose. Verification is the sandbox
 * lifecycle (install, build, runtime, health). Quality is the judgement layer on
 * top: which checks were selected, what they found, what repair was planned.
 * Mixing them would make "verification.repair" mean two different things.
 *
 * ⚠️ EVERY FIELD IS A COUNT, A CLOSED VOCABULARY OR A REVISION DIGEST. There is
 * no field here that can carry a file body, a secret, a prompt or a path list.
 */
export const QUALITY_EVENTS = [
  "quality.cycle_created",
  "quality.profile_selected",
  "quality.check_scheduled",
  "quality.check_started",
  "quality.check_completed",
  "quality.check_failed",
  "quality.evidence_captured",
  "quality.repair_planned",
  "quality.repair_started",
  "quality.repair_completed",
  "quality.reverification_started",
  "quality.reverification_completed",
  "quality.repair_budget_exhausted",
  "quality.cycle_finalized",
  "quality.result_rejected",
] as const;

export type QualityEventName = (typeof QUALITY_EVENTS)[number];

export interface QualityEventFields {
  traceId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  workerId?: string | null;
  verificationId?: string | null;
  /** A short digest of the checked revision. Never the file set. */
  projectRevision?: string | null;
  /** minimal | standard | comprehensive */
  profile?: string | null;
  /** A CheckType from the quality contract. */
  checkType?: string | null;
  /** A CheckStatus from the quality contract. */
  checkStatus?: string | null;
  /** A QualityState from the quality contract. */
  qualityState?: string | null;
  /** Why a check was selected, skipped or refused. Closed vocabulary. */
  reason?: string | null;
  /** Counts only. */
  planned?: number | null;
  passed?: number | null;
  failed?: number | null;
  blocked?: number | null;
  notRun?: number | null;
  unsupported?: number | null;
  findings?: number | null;
  repairs?: number | null;
  defects?: number | null;
  durationMs?: number | null;
  /** The agent role a repair was assigned to. */
  agentRole?: string | null;
  /** True when a human must act before any automatic repair. */
  requiresHuman?: boolean | null;
}

/**
 * Emit one quality lifecycle line under the same allowlist and redaction as every
 * other event. An unknown event name is dropped rather than logged.
 */
export function emitQualityEvent(
  event: QualityEventName,
  fields: QualityEventFields = {},
): void {
  if (!(QUALITY_EVENTS as readonly string[]).includes(event)) return;

  const line = serializeEvent(event, fields as Record<string, unknown>);
  try {
    if (event === "quality.check_failed" || event === "quality.result_rejected") {
      console.warn(line);
    } else {
      console.info(line);
    }
  } catch {
    // Logging must never break a quality cycle.
  }
}

/**
 * Live runtime sandbox lifecycle events (Phase 13). Same allowlist, redaction
 * and transport; a sandbox line can never contain more than a generation line.
 */
export const RUNTIME_SANDBOX_EVENTS = [
  "sandbox.created",
  "sandbox.sync.completed",
  "sandbox.install.completed",
  "sandbox.server.started",
  "sandbox.ready",
  "sandbox.command.failed",
  "sandbox.start_failed",
  "sandbox.expired",
  "sandbox.stopped",
  "sandbox.unavailable",
  "sandbox.cleanup.pending",
  "sandbox.cleanup.completed",
  /** A created provider sandbox could not be persisted or destroyed durably. */
  "sandbox.cleanup.untracked",
  /** Periodic cleanup-outbox backlog snapshot. */
  "sandbox.cleanup.backlog",
  /** A stale start was durably failed and queued for provider cleanup. */
  "sandbox.stale_recovered",
  /** Whether outbound egress was actually denied for a preview. */
  "sandbox.egress",
  /** The provider could not be reached; the row was preserved, not destroyed. */
  "sandbox.provider_unreachable",
] as const;

export type RuntimeSandboxEventName = (typeof RUNTIME_SANDBOX_EVENTS)[number];

/** Every field a log line may carry. Anything else is dropped. */
const ALLOWED_FIELDS = new Set([
  "traceId",
  "runId",
  "projectId",
  "workerId",
  "verificationId",
  "snapshotId",
  "provider",
  "providerStatus",
  /**
   * The provider's own HTTP status for a non-completion provider call (the
   * model-access gate). Separate from `httpStatus`, which the allowlist only
   * permits on `generation.provider_response_diagnostic`; this one distinguishes
   * a 401 credential refusal from a 403 permission refusal on the worker's
   * fail-closed gate.
   */
  "providerHttpStatus",
  "stage",
  "status",
  "dispatchMode",
  "attempt",
  "phaseAttempt",
  "maxAttempts",
  "errorClass",
  "reason",
  "durationMs",
  /**
   * One worker invocation's own wall clock. Unlike `durationMs` on the terminal
   * event (which describes only the invocation that finished the run), this is
   * emitted per invocation so the slices sum to the run's real execution time.
   */
  "invocationMs",
  /**
   * The run's wall clock since its durable admission, measured at the end of an
   * invocation. `runElapsedMs - Σ invocationMs` is the time the run spent
   * waiting for a worker rather than executing.
   */
  "runElapsedMs",
  "queueLagMs",
  "coldStart",
  "providerRequests",
  "retryRequests",
  "repairRequests",
  "retryAfterSeconds",
  "filesWritten",
  "checkpoints",
  "recovered",
  "cleaned",
  "noteCount",
  "exitCode",
  "cleanupComplete",
  "scheduledTime",
  "model",
  "requestedModel",
  /** Trusted server-side Coder attribution; never accepted from a client. */
  "role",
  "taskKey",
  "surface",
  "phase",
  "providerRequestId",
  "providerAttemptId",
  "generationId",
  "responseId",
  "upstreamProvider",
  "batchIndex",
  "maxTokens",
  "startedAt",
  "endedAt",
  "latencyMs",
  "remainingBudgetMs",
  "httpStatus",
  "finishReason",
  "timeoutClassification",
  "retryReason",
  "runAttempt",
  "promptTokens",
  "completionTokens",
  "totalTokens",
  "reasoningTokens",
  "costUsd",
  "costKnown",
  /**
   * Whether the provider request actually left Mavly, and what the evidence says
   * about its usage. Separate from `costKnown`, which only says whether a cost
   * was reported: a refused attempt has no usage at all, while a dispatched one
   * may have tokens but no cost.
   */
  "dispatchState",
  "usageState",
  /** INR evidence derived from the exact provider amount, never a charge. */
  "inrPaise",
  "inrCredits",
  "inrEvidenceCode",
  "inrKnown",
  "runtimePort",
  "healthHttpStatus",
  "repairAttempt",
  "repairStatus",
  "credits",
  "imageAssets",
  "imageReady",
  /**
   * ═══ LAYER B — ORCHESTRATION ATTRIBUTION ══════════════════════════════════
   *
   * `planId` and `taskId` are opaque server-generated identifiers, never client
   * input. `agentRole` is one of the five fixed roles. `tasks`, `groups`,
   * `skipped`, `conflicts` and `findings` are counts. None of these can carry a
   * prompt, a file body or a credential, which is why they are safe to allow.
   */
  "planId",
  "taskId",
  "verdict",
  "agentRole",
  "tasks",
  "groups",
  "skipped",
  "conflicts",
  "findings",
  "noteCount",
  "resolution",
  /**
   * ═══ LAYER C — PROJECT INTELLIGENCE ATTRIBUTION ═══════════════════════════
   *
   * `inventoryVersion` is a SHA-256 of the file set, so it identifies a source
   * state without revealing any of it. `freshness` is one of the five closed
   * states. `artefact` is one of six fixed names. `recompute`/`reuse`/`extracted`/
   * `inferred`/`edges`/`incomplete`/`tables`/`contracts` are counts. None of these
   * can carry a path, a file body or a credential.
   */
  "inventoryVersion",
  "freshness",
  "artefact",
  "recompute",
  "reuse",
  "extracted",
  "inferred",
  "edges",
  "incomplete",
  "tables",
  "contracts",
  "added",
  "removed",
  "changed",
  "invalidated",
  "generationMode",
  "strategy",
  "conversationId",
  "reused",
  "resultCount",
  "hasMore",
  "action",
  "language",
  "responseLanguage",
  "routingFallback",
  "retrievedFiles",
  "retrievedBytes",
  "omittedFiles",
  "contextChars",
  "instructionChars",
  "projectContextChars",
  "contextFileCount",
  /** Deterministic migration-91 load code, e.g. `MIGRATION_REQUIRED`. */
  "contextStoreCode",
  /** Durable documents considered, stale rows withheld and rows selected. */
  "contextDocuments",
  "contextStale",
  "contextSelected",
  /** Comma-joined bounded reason codes; never a stored summary or file body. */
  "contextNotes",
  "runtimeSandboxId",
  "commandMs",
  "fileCount",
  "fileBytes",
  /** Enrollment cohort, e.g. `percentage`. Never a salt. */
  "cohort",
  /** The enrollment policy version that produced a decision. */
  "policyVersion",
  /** The deterministic 0–99 rollout bucket. */
  "rolloutBucket",
  /** Cleanup-outbox rows still `pending`. */
  "cleanupPending",
  /** Cleanup-outbox rows currently `processing` under a lease. */
  "cleanupProcessing",
  /** Age in seconds of the oldest unfinished cleanup row. */
  "cleanupOldestSeconds",
  /** Bounded retry attempts recorded on the oldest unfinished cleanup row. */
  "cleanupFailedAttempts",
  /** Expired cleanup leases recovered by this sweep. */
  "cleanupExpiredLeases",
  /** Whether the backlog crossed the operator threshold. */
  "cleanupThresholdExceeded",
  /** Same-host readiness redirect hops followed during one probe. */
  "redirects",
  /** Seconds since the stale row last recorded progress. */
  "staleSeconds",
  /** Whether the request was interrupted/aborted before it completed. */
  "interrupted",
  "server",
  "via",
  "x-request-id",
  "x-openrouter-request-id",
  "openrouter-processing-id",
  "providerErrorCode",
  "providerErrorMessage",
  "findingCount",
  "criticalFindingCount",
  "highFindingCount",
  "instructionProfile",
  "instructionHash",
  "instructionChars",
  "projectContextChars",
  "contextFileCount",
]);

const NUMERIC_FIELDS = new Set([
  "attempt",
  "phaseAttempt",
  "batchIndex",
  "maxTokens",
  "maxAttempts",
  "durationMs",
  "invocationMs",
  "runElapsedMs",
  "providerRequests",
  "retryRequests",
  "repairRequests",
  "scheduledTime",
  "queueLagMs",
  "retryAfterSeconds",
  "filesWritten",
  "checkpoints",
  "recovered",
  "cleaned",
  "exitCode",
  "promptTokens",
  "completionTokens",
  "totalTokens",
  "reasoningTokens",
  "costUsd",
  "runtimePort",
  "healthHttpStatus",
  "repairAttempt",
  "credits",
  "imageAssets",
  "imageReady",
  "latencyMs",
  "remainingBudgetMs",
  "httpStatus",
  "providerHttpStatus",
  "runAttempt",
  "rolloutBucket",
  "cleanupPending",
  "cleanupProcessing",
  "cleanupOldestSeconds",
  "cleanupFailedAttempts",
  "cleanupExpiredLeases",
  "findingCount",
  "criticalFindingCount",
  "highFindingCount",
  "contextDocuments",
  "contextStale",
  "contextSelected",
  "redirects",
  "staleSeconds",
]);

const BOOLEAN_FIELDS = new Set([
  "coldStart",
  "costKnown",
  "inrKnown",
  "cleanupComplete",
  "cleanupThresholdExceeded",
  "interrupted",
]);

const RUNTIME_NUMERIC_FIELDS = new Set(["commandMs", "fileCount", "fileBytes"]);

type EmitValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Record<string, string | number | boolean | null>;

function sanitize(name: string, value: EmitValue): string | number | boolean | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object") {
    if (name !== "strategy") return undefined;
    const entries = Object.entries(value).filter(
      ([key, item]) =>
        /^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(key) &&
        (typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null),
    );
    if (entries.length === 0 || entries.length > 12) return undefined;
    const limited = Object.fromEntries(
      entries.map(([key, item]) => [
        key,
        typeof item === "string" ? redactSensitiveText(item.slice(0, 80), 80) || "" : item,
      ]),
    );
    return JSON.stringify(limited).slice(0, 800);
  }

  if (RUNTIME_NUMERIC_FIELDS.has(name)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
    return Math.round(value);
  }
  if (NUMERIC_FIELDS.has(name)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
    return Math.round(value * 1_000_000) / 1_000_000;
  }
  if (BOOLEAN_FIELDS.has(name)) {
    return typeof value === "boolean" ? value : undefined;
  }
  if (typeof value !== "string") return undefined;

  if (name === "conversationId") return isUuid(value) ? value : undefined;
  if (name === "reused" || name === "hasMore") return typeof value === "boolean" ? value : undefined;
  if (name === "resultCount") {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  }
  if (name === "routingFallback") return typeof value === "boolean" ? value : undefined;
  if (name === "retrievedFiles" || name === "retrievedBytes" || name === "omittedFiles" || name === "contextChars") {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  }
  if (name === "action" || name === "language" || name === "responseLanguage") {
    return typeof value === "string" && /^[a-zA-Z_]{1,40}$/.test(value) ? value : undefined;
  }
  if (name === "runId") return isUuid(value) ? value : undefined;
  if (name === "verificationId" || name === "snapshotId" || name === "runtimeSandboxId") {
    return isUuid(value) ? value : undefined;
  }
  if (name === "provider") {
    return value === "vercel" || value === "e2b" ? value : undefined;
  }
  if (name === "traceId") return isTraceId(value) ? value : undefined;
  if (name === "projectId") {
    return /^[a-z0-9][a-z0-9-]{0,62}$/.test(value) ? value : undefined;
  }
  if (name === "workerId") {
    return /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : undefined;
  }
  if (name === "providerAttemptId") return isUuid(value) ? value : undefined;
  if (name === "providerRequestId") {
    return /^[A-Za-z0-9._:-]{1,200}$/.test(value) ? value : undefined;
  }
  if (name === "server") {
    return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(value) ? value : undefined;
  }
  if (name === "via") {
    return /^[A-Za-z0-9][A-Za-z0-9._:/,-]*(?: [A-Za-z0-9][A-Za-z0-9._:/,-]*){0,8}$/.test(value)
      ? value
      : undefined;
  }
  if (
    name === "x-request-id" ||
    name === "x-openrouter-request-id" ||
    name === "openrouter-processing-id"
  ) {
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value) ? value : undefined;
  }
  if (name === "providerErrorCode") {
    return SAFE_PROVIDER_ERROR_CODES.has(value)
      ? value
      : undefined;
  }
  if (name === "providerErrorMessage") {
    return SAFE_PROVIDER_ERROR_MESSAGES.has(value)
      ? value
      : undefined;
  }
  if (name === "requestedModel") {
    return /^[A-Za-z0-9._:/-]{1,120}$/.test(value) ? value : undefined;
  }
  if (name === "phase") {
    return SAFE_PROVIDER_DIAGNOSTIC_PHASES.has(value) ? value : undefined;
  }
  if (name === "startedAt" || name === "endedAt") {
    return Number.isFinite(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value)
      ? value.slice(0, 40)
      : undefined;
  }
  if (name === "finishReason") {
    return /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : undefined;
  }
  if (name === "timeoutClassification") {
    return value === "idle" || value === "absolute" || value === "external"
      ? value
      : undefined;
  }
  if (name === "retryReason") {
    return /^[a-z0-9_:-]{1,80}$/.test(value) ? value : undefined;
  }
  if (name === "inrPaise" || name === "inrCredits") {
    return /^\d{1,20}$/.test(value) ? value : undefined;
  }
  if (name === "inrEvidenceCode") {
    return /^[a-z_]{1,40}$/.test(value) ? value : undefined;
  }
  if (
    name === "stage" ||
    name === "status" ||
    name === "providerStatus" ||
    name === "dispatchMode" ||
    name === "generationMode" ||
    name === "role" ||
    name === "taskKey" ||
    name === "surface" ||
    name === "strategy" ||
    name === "errorClass" ||
    name === "reason" ||
    name === "repairStatus" ||
    /**
     * Layer B identifiers and closed-vocabulary values. A plan id, task id,
     * agent role and resolution kind are all server-generated tokens, so the same
     * character class applies: no whitespace, no punctuation that could smuggle
     * a sentence into a log line.
     */
    name === "planId" ||
    name === "taskId" ||
    name === "verdict" ||
    name === "agentRole" ||
    name === "resolution" ||
    /**
     * Layer C. `inventoryVersion` is a hex digest, `freshness` and `artefact` are
     * closed vocabularies. Same character class: no whitespace, so no sentence can
     * be smuggled into a log line.
     */
    name === "inventoryVersion" ||
    name === "freshness" ||
    name === "artefact" ||
    /**
     * Layer D. Every one of these is a closed vocabulary from the quality
     * contract (`profile`, `checkType`, `checkStatus`, `qualityState`, `reason`)
     * or a revision digest. None can carry a file body or a secret, and the
     * character class forbids whitespace so no sentence can be smuggled in.
     */
    name === "profile" ||
    name === "checkType" ||
    name === "checkStatus" ||
    name === "qualityState" ||
    name === "projectRevision"
  ) {
    return /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : undefined;
  }
  if (name === "model") {
    return /^[A-Za-z0-9._:/-]{1,120}$/.test(value) ? value : undefined;
  }
  return redactSensitiveText(value, 200) || undefined;
}

const SAFE_PROVIDER_ERROR_CODES = new Set([
  "user_not_found",
  "invalid_api_key",
  "authentication_error",
  "unauthorized",
  "forbidden",
  "model_not_found",
  "rate_limit_exceeded",
  "insufficient_quota",
  "insufficient_credits",
  "invalid_request",
  "provider_error",
]);

const SAFE_PROVIDER_ERROR_MESSAGES = new Set([
  "User not found.",
  "Authentication rejected.",
  "Requested model unavailable.",
  "Rate limited.",
  "Provider quota or balance issue.",
]);

const SAFE_PROVIDER_DIAGNOSTIC_PHASES = new Set([
  "manifest",
  "batch",
  "repair",
  "planner",
  "ui_ux",
  "coding",
  "qa",
  "security",
  "deployment",
  "unknown",
]);

const PROVIDER_RESPONSE_DIAGNOSTIC_FIELDS = new Set([
  "requestedModel",
  "phase",
  "httpStatus",
  "endedAt",
  "server",
  "via",
  "x-request-id",
  "x-openrouter-request-id",
  "openrouter-processing-id",
  "providerErrorCode",
  "providerErrorMessage",
]);

export interface GenerationEventFields {
  traceId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  workerId?: string | null;
  /** The review task this event belongs to, when it belongs to one. */
  taskId?: string | null;
  /** The review gate verdict: completed, blocked or needs_changes. */
  verdict?: string | null;
  stage?: string | null;
  status?: string | null;
  dispatchMode?: string | null;
  attempt?: number | null;
  phaseAttempt?: number | null;
  maxAttempts?: number | null;
  errorClass?: string | null;
  reason?: string | null;
  durationMs?: number | null;
  /** This worker invocation's own wall clock, summed across invocations. */
  invocationMs?: number | null;
  /** Wall clock since durable admission, measured at the invocation boundary. */
  runElapsedMs?: number | null;
  /** True when this sample is the first execution for a source state. */
  coldStart?: boolean | null;
  /** Cumulative provider requests for the run. */
  providerRequests?: number | null;
  /** Cumulative provider retries for the run. */
  retryRequests?: number | null;
  /**
   * Repair requests derived from RETAINED attempt records (bounded at 60), so it
   * is a floor, never a claim of completeness.
   */
  repairRequests?: number | null;
  scheduledTime?: number | null;
  model?: string | null;
  requestedModel?: string | null;
  /** Trusted server-side Coder attribution; never accepted from a client. */
  role?: string | null;
  taskKey?: string | null;
  surface?: string | null;
  phase?: string | null;
  providerRequestId?: string | null;
  providerAttemptId?: string | null;
  generationId?: string | null;
  responseId?: string | null;
  upstreamProvider?: string | null;
  batchIndex?: number | null;
  maxTokens?: number | null;
  /**
   * The exit code of one measured subprocess (a sandbox build/runtime stage).
   * Used by the independent generation engine's stage telemetry; no other
   * generation event writes it, and it can never carry output.
   */
  exitCode?: number | null;
  /**
   * True only when provider cleanup was scheduled or completed. Used by the
   * engine's cleanup stage; false is an operational defect, not a warning.
   */
  cleanupComplete?: boolean | null;
  providerStatus?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  latencyMs?: number | null;
  remainingBudgetMs?: number | null;
  httpStatus?: number | null;
  /** The model-access gate's own provider HTTP status (401 vs 403). */
  providerHttpStatus?: number | null;
  server?: string | null;
  via?: string | null;
  "x-request-id"?: string | null;
  "x-openrouter-request-id"?: string | null;
  "openrouter-processing-id"?: string | null;
  providerErrorCode?: string | null;
  providerErrorMessage?: string | null;
  findingCount?: number | null;
  criticalFindingCount?: number | null;
  highFindingCount?: number | null;
  finishReason?: string | null;
  timeoutClassification?: string | null;
  retryReason?: string | null;
  runAttempt?: number | null;
  queueLagMs?: number | null;
  retryAfterSeconds?: number | null;
  filesWritten?: number | null;
  checkpoints?: number | null;
  recovered?: number | null;
  /** Notes the review gate left on the run. */
  noteCount?: number | null;
  /** Records the recovery scan found that need manual intervention. */
  cleaned?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  reasoningTokens?: number | null;
  costUsd?: number | null;
  costKnown?: boolean | null;
  /**
   * Whether the provider request actually left Mavly, and what the evidence says
   * about its usage. Separate from `costKnown`, which only says whether a cost
   * was reported.
   */
  dispatchState?: string | null;
  usageState?: string | null;
  /** INR evidence derived from the exact provider amount, never a charge. */
  inrPaise?: string | null;
  inrCredits?: string | null;
  inrEvidenceCode?: string | null;
  inrKnown?: boolean | null;
  /** Whole credits for a reservation/settlement/release event. */
  credits?: number | null;
  /** Image assets approved/planned for one stage. */
  imageAssets?: number | null;
  /** Image assets durably persisted as ready. */
  imageReady?: number | null;
  /** Validated generation strategy for a run. Omitted on legacy Standard runs. */
  generationMode?: "standard" | "3d" | null;
  /** Deterministic strategy metadata (no prompt or source). */
  strategy?: Record<string, string | number | boolean | null> | null;
  /** Conversation-only session id. Never a project id. */
  conversationId?: string | null;
  /** Whether an idempotent write returned an already-persisted row. */
  reused?: boolean | null;
  /** Result count for a bounded conversation listing. */
  resultCount?: number | null;
  /** Whether a listing continued to a next cursor. */
  hasMore?: boolean | null;
  /** Routed action from the typed action contract. */
  action?: string | null;
  /** Detected or response language code. */
  language?: string | null;
  responseLanguage?: string | null;
  routingFallback?: boolean | null;
  retrievedFiles?: number | null;
  retrievedBytes?: number | null;
  omittedFiles?: number | null;
  contextChars?: number | null;
  /** Deterministic migration-91 load code. Never a stored summary or file body. */
  contextStoreCode?: string | null;
  contextDocuments?: number | null;
  contextStale?: number | null;
  contextSelected?: number | null;
  contextNotes?: string | null;
  instructionProfile?: string | null;
  instructionHash?: string | null;
  instructionChars?: number | null;
  projectContextChars?: number | null;
  contextFileCount?: number | null;
  /** Enrollment rollout cohort. Never a salt, never a secret. */
  cohort?: string | null;
  /** The enrollment policy version that produced the decision. */
  policyVersion?: string | null;
  /** The deterministic 0–99 rollout bucket, when the percentage policy ran. */
  rolloutBucket?: number | null;
}

/**
 * Emit one structured line. Emitting NEVER throws: a logging failure must not
 * fail a generation. Unknown/oversized fields are dropped, not truncated into
 * something misleading.
 */
export function emitGenerationEvent(
  event: GenerationEventName,
  fields: GenerationEventFields = {},
): void {
  if (!(GENERATION_EVENTS as readonly string[]).includes(event)) return;

  const line = serializeEvent(event, fields);
  try {
    if (
      event === "generation.failed" ||
      event === "generation.finalization_failed" ||
      event === "generation.dead_letter" ||
      event === "generation.worker_error" ||
      event === "generation.scheduler.failed"
    ) {
      console.error(`[generation] ${line}`);
    } else if (
      event === "generation.retry_scheduled" ||
      event === "generation.lease_lost" ||
      event === "generation.heartbeat_failed" ||
      event === "generation.provider_response_diagnostic" ||
      event === "generation.recovery_decision"
    ) {
      console.warn(`[generation] ${line}`);
    } else {
      console.info(`[generation] ${line}`);
    }
  } catch {
    // A console transport failure is not a generation failure.
  }
}

function serializeEvent(event: string, fields: object): string {
  const body: Record<string, string | number | boolean> = {
    event,
    at: new Date().toISOString(),
  };

  for (const [name, raw] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(name)) continue;
    const diagnosticField = PROVIDER_RESPONSE_DIAGNOSTIC_FIELDS.has(name);
    if (
      (event === "generation.provider_response_diagnostic" && !diagnosticField) ||
      (event !== "generation.provider_response_diagnostic" && diagnosticField)
    ) {
      continue;
    }
    const value = sanitize(name, raw as EmitValue);
    if (value !== undefined) body[name] = value;
  }

  return JSON.stringify(body);
}

export interface RuntimeSandboxEventFields {
  traceId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  workerId?: string | null;
  runtimeSandboxId?: string | null;
  provider?: string | null;
  stage?: string | null;
  status?: string | null;
  errorClass?: string | null;
  reason?: string | null;
  durationMs?: number | null;
  commandMs?: number | null;
  exitCode?: number | null;
  runtimePort?: number | null;
  /** The readiness probe's HTTP status, when a response was received. */
  healthHttpStatus?: number | null;
  /** The bounded startup budget left when this line was emitted. */
  remainingBudgetMs?: number | null;
  fileCount?: number | null;
  fileBytes?: number | null;
  cleanupPending?: number | null;
  cleanupProcessing?: number | null;
  cleanupOldestSeconds?: number | null;
  cleanupFailedAttempts?: number | null;
  cleanupExpiredLeases?: number | null;
  cleanupThresholdExceeded?: boolean | null;
  redirects?: number | null;
  staleSeconds?: number | null;
  interrupted?: boolean | null;
}

/** Emit one live-runtime sandbox line under the same allowlist. */
export function emitRuntimeSandboxEvent(
  event: RuntimeSandboxEventName,
  fields: RuntimeSandboxEventFields = {},
): void {
  if (!(RUNTIME_SANDBOX_EVENTS as readonly string[]).includes(event)) return;

  const line = serializeEvent(event, fields);
  try {
    if (
      event === "sandbox.command.failed" ||
      event === "sandbox.start_failed" ||
      event === "sandbox.unavailable" ||
      event === "sandbox.cleanup.untracked" ||
      event === "sandbox.provider_unreachable" ||
      event === "sandbox.cleanup.backlog" ||
      event === "sandbox.stale_recovered"
    ) {
      console.warn(`[runtime-sandbox] ${line}`);
    } else if (event === "sandbox.expired" || event === "sandbox.cleanup.pending") {
      console.warn(`[runtime-sandbox] ${line}`);
    } else {
      console.info(`[runtime-sandbox] ${line}`);
    }
  } catch {
    // A console transport failure is not a sandbox failure.
  }
}

export interface VerificationEventFields {
  traceId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  workerId?: string | null;
  verificationId?: string | null;
  snapshotId?: string | null;
  provider?: string | null;
  stage?: string | null;
  status?: string | null;
  attempt?: number | null;
  maxAttempts?: number | null;
  errorClass?: string | null;
  reason?: string | null;
  durationMs?: number | null;
  recovered?: number | null;
  cleaned?: number | null;
  exitCode?: number | null;
  cleanupComplete?: boolean | null;
  runtimePort?: number | null;
  healthHttpStatus?: number | null;
  /**
   * ⚠️ A BYTE COUNT, NEVER THE IMAGE. The screenshot itself never enters a log
   * line; this records only that a capture happened and how large it was.
   */
  screenshotBytes?: number | null;
  repairAttempt?: number | null;
  repairStatus?: string | null;
  model?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  costUsd?: number | null;
  costKnown?: boolean | null;
}

/** Emit one verification lifecycle line under the same allowlist. */
export function emitVerificationEvent(
  event: VerificationEventName,
  fields: VerificationEventFields = {},
): void {
  if (!(VERIFICATION_EVENTS as readonly string[]).includes(event)) return;

  const line = serializeEvent(event, fields);
  try {
    if (event === "verification.error" || event === "verification.enqueue_failed") {
      console.error(`[verification] ${line}`);
    } else if (
      event === "verification.lease_lost" ||
      event === "verification.unavailable" ||
      (event === "verification.cleanup" && fields.status === "failed")
    ) {
      console.warn(`[verification] ${line}`);
    } else {
      console.info(`[verification] ${line}`);
    }
  } catch {
    // A console transport failure is not a verification failure.
  }
}
