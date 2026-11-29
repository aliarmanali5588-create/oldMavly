/**
 * ═══ LAYER D — QUALITY CONTRACTS ═════════════════════════════════════════════
 *
 * The evidence model. Everything else in Layer D produces or consumes these.
 *
 * ═══⚠️ THE ONE RULE THIS FILE EXISTS TO ENFORCE ══════════════════════════════
 *
 * A check that did not execute can never be `PASSED`. Not "should not" — cannot:
 * `validateCheckResult` refuses it, and every consumer runs that validator.
 *
 * The failure mode being prevented is specific and common: a model reads the
 * source, says "this looks fine", and the pipeline records a green check. That is
 * a recommendation, not a verification. `evidenceKind: "model_recommendation"`
 * therefore caps out at `UNKNOWN` no matter what the model claimed.
 *
 * ═══⚠️ EVIDENCE IS BOUND TO A REVISION ═══════════════════════════════════════
 *
 * Every result carries `projectRevision`. A result whose revision no longer
 * matches the project is STALE and must not be presented as current. This is the
 * difference between "the build passed" and "the build passed on code that no
 * longer exists".
 *
 * Pure. No I/O, no model calls, no clock reads.
 */

export const QUALITY_CONTRACT_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * CHECK STATUS
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THE DISTINCTIONS ARE THE POINT.
 *
 * `NOT_SUPPORTED`  — this project cannot be checked this way (no build tooling).
 * `NOT_CONFIGURED` — the check exists but nothing configured it.
 * `NOT_RUN`        — it was applicable and configured, but did not execute.
 * `BLOCKED`        — it tried and could not, for an environmental reason.
 * `SKIPPED`        — deliberately not run, with a recorded reason.
 * `UNKNOWN`        — the outcome cannot be established.
 *
 * Collapsing these into "not passed" loses the only information a user needs:
 * whether to fix the code, fix the setup, or stop trusting the report.
 */
export const CHECK_STATUSES = [
  "PENDING",
  "RUNNING",
  "PASSED",
  "FAILED",
  "BLOCKED",
  "NOT_SUPPORTED",
  "NOT_CONFIGURED",
  "NOT_RUN",
  "SKIPPED",
  "UNKNOWN",
] as const;

export type CheckStatus = (typeof CHECK_STATUSES)[number];

export function isCheckStatus(value: unknown): value is CheckStatus {
  return typeof value === "string" && (CHECK_STATUSES as readonly string[]).includes(value);
}

/** The only status that asserts the code is good. */
export function isPassing(status: CheckStatus): boolean {
  return status === "PASSED";
}

/** Statuses that mean "we do not know", as opposed to "we know it is bad". */
export const INCONCLUSIVE_STATUSES: readonly CheckStatus[] = [
  "PENDING",
  "RUNNING",
  "BLOCKED",
  "NOT_SUPPORTED",
  "NOT_CONFIGURED",
  "NOT_RUN",
  "SKIPPED",
  "UNKNOWN",
];

export function isInconclusive(status: CheckStatus): boolean {
  return INCONCLUSIVE_STATUSES.includes(status);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CHECK TYPES
 * ═══════════════════════════════════════════════════════════════════════════ */

export const CHECK_TYPES = [
  "source_contract",
  "dependency",
  "type_structure",
  "build",
  "runtime_startup",
  "api_integration",
  "responsive",
  "visual",
  "accessibility",
  "security",
] as const;

export type CheckType = (typeof CHECK_TYPES)[number];

export function isCheckType(value: unknown): value is CheckType {
  return typeof value === "string" && (CHECK_TYPES as readonly string[]).includes(value);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * EVIDENCE KIND
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THIS IS THE FIELD THAT SEPARATES VERIFICATION FROM OPINION.
 *
 * `command_execution`      — a command ran; there is an exit code.
 * `browser_inspection`     — a page was actually loaded and read.
 * `screenshot`             — an image was actually captured.
 * `api_response`           — a request was made and answered.
 * `static_source_inspection` — source was parsed deterministically (no execution).
 * `parsed_project_metadata`  — a manifest/config was parsed.
 * `model_recommendation`   — a model expressed a view. NOT verification.
 */
export const EVIDENCE_KINDS = [
  "command_execution",
  "browser_inspection",
  "screenshot",
  "api_response",
  "static_source_inspection",
  "parsed_project_metadata",
  "model_recommendation",
] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/**
 * ⚠️ A MODEL RECOMMENDATION IS NOT EVIDENCE OF CORRECTNESS.
 *
 * It may inform a repair plan. It may raise a concern. It may never be the basis
 * on which a check is marked passed, because nothing was executed to establish
 * that the claim is true.
 */
export const NON_VERIFYING_EVIDENCE: readonly EvidenceKind[] = ["model_recommendation"];

export function isVerifyingEvidence(kind: EvidenceKind): boolean {
  return !NON_VERIFYING_EVIDENCE.includes(kind);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * SEVERITY
 * ═══════════════════════════════════════════════════════════════════════════ */

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export function severityRank(severity: Severity): number {
  return SEVERITY_RANK[severity];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * EVIDENCE REFERENCE
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface EvidenceReference {
  kind: EvidenceKind;
  /** A bounded, human-safe label. Never file content, never a secret. */
  label: string;
  /** A snapshot id, artifact id, log reference or command id. */
  reference: string;
  /** The project revision this evidence describes. */
  projectRevision: string;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * QUALITY CHECK RESULT
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface QualityCheckResult {
  schemaVersion: typeof QUALITY_CONTRACT_VERSION;
  checkId: string;
  runId: string;
  projectId: string;
  verificationAttemptId: string;
  checkType: CheckType;
  status: CheckStatus;
  severity: Severity;
  /** ISO timestamps. Null when the check never started. */
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  /** The tool that produced the result, e.g. `e2b`, `static-parser`, `tsc`. */
  tool: string | null;
  /** A command reference, never the raw command with interpolated secrets. */
  commandReference: string | null;
  exitCode: number | null;
  evidence: EvidenceReference[];
  affectedFiles: string[];
  summary: string;
  failureDetails: string | null;
  /** What this check did NOT establish. Always populated for non-passing checks. */
  limitations: string[];
  projectRevision: string;
  /** Which agent or tool is accountable. */
  verifiedBy: string;
  verificationMethod: EvidenceKind;
}

export const MAX_SUMMARY_CHARS = 400;
export const MAX_DETAIL_CHARS = 2_000;
export const MAX_AFFECTED_FILES = 40;
export const MAX_LIMITATIONS = 8;

/* ═══════════════════════════════════════════════════════════════════════════
 * VALIDATION — THE GATE
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface CheckValidation {
  ok: boolean;
  /** Hard violations: the result must not be recorded as-is. */
  violations: string[];
  /** Soft notes: the result is usable but something is worth knowing. */
  notes: string[];
}

/**
 * ⚠️ EVERY CONSUMER CALLS THIS. It is the reason a green check means something.
 *
 * The rules, in order of how badly they matter:
 *
 * 1. A model recommendation can never be `PASSED`. Nothing was executed.
 * 2. `PASSED` requires at least one verifying evidence reference.
 * 3. `PASSED` requires a revision — a pass that names no code is not a pass.
 * 4. `FAILED` requires failure details. A failure nobody can read is not a finding.
 * 5. A check that never started cannot claim a duration or a completion time.
 * 6. `PASSED` with no `limitations` is allowed, but a check that only inspected
 *    source must say so, and that is the caller's job to populate.
 */
export function validateCheckResult(result: QualityCheckResult): CheckValidation {
  const violations: string[] = [];
  const notes: string[] = [];

  if (result.schemaVersion !== QUALITY_CONTRACT_VERSION) {
    violations.push(`unsupported_schema_version:${String(result.schemaVersion)}`);
  }
  if (!isCheckType(result.checkType)) {
    violations.push(`unknown_check_type:${String(result.checkType)}`);
  }
  if (!isCheckStatus(result.status)) {
    violations.push(`unknown_status:${String(result.status)}`);
  }
  if (!result.checkId.trim()) violations.push("missing_check_id");
  if (!result.projectId.trim()) violations.push("missing_project_id");
  if (!result.runId.trim()) violations.push("missing_run_id");

  // ── Rule 1: opinion is not verification ───────────────────────────────────
  if (result.status === "PASSED" && !isVerifyingEvidence(result.verificationMethod)) {
    violations.push("model_recommendation_cannot_pass");
  }

  // ── Rule 2 + 3: a pass needs evidence and a revision ──────────────────────
  if (result.status === "PASSED") {
    const verifying = result.evidence.filter((item) => isVerifyingEvidence(item.kind));
    if (verifying.length === 0) violations.push("pass_without_verifying_evidence");
    if (!result.projectRevision.trim()) violations.push("pass_without_revision");
    for (const item of verifying) {
      if (item.projectRevision !== result.projectRevision) {
        violations.push(`evidence_revision_mismatch:${item.label}`);
      }
    }
  }

  // ── Rule 4: a failure must be readable ────────────────────────────────────
  if (result.status === "FAILED" && !result.failureDetails?.trim()) {
    violations.push("failure_without_details");
  }

  // ── Rule 5: a check that never ran cannot claim it did ────────────────────
  if (result.status === "NOT_RUN" || result.status === "NOT_CONFIGURED" ||
      result.status === "NOT_SUPPORTED" || result.status === "SKIPPED") {
    if (result.durationMs !== null && result.durationMs > 0) {
      violations.push("unexecuted_check_reports_duration");
    }
    if (result.exitCode !== null) {
      violations.push("unexecuted_check_reports_exit_code");
    }
  }

  // ── Soft notes ────────────────────────────────────────────────────────────
  if (result.status === "PASSED" && result.limitations.length === 0 &&
      result.verificationMethod === "static_source_inspection") {
    notes.push("static_pass_without_stated_limitations");
  }
  if (result.status === "FAILED" && result.severity === "info") {
    notes.push("failure_with_info_severity");
  }
  if (result.summary.length > MAX_SUMMARY_CHARS) {
    notes.push("summary_truncated");
  }

  return { ok: violations.length === 0, violations, notes };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * QUALITY LIFECYCLE STATE
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ GENERATION AND QUALITY ARE SEPARATE AXES.
 *
 * A run can be `generation_completed` and `quality_pending` at the same time.
 * There is deliberately no single boolean anywhere in this file that means
 * "the project is good", because that boolean is how a written file becomes a
 * shipped bug.
 */
export const QUALITY_STATES = [
  "not_started",
  "pending",
  "running",
  "partially_completed",
  "passed",
  "failed",
  "repair_required",
  "repair_running",
  "reverifying",
  "verified",
  "verified_with_warnings",
  "blocked",
  "not_verified",
  "cancelled",
] as const;

export type QualityState = (typeof QUALITY_STATES)[number];

export function isQualityState(value: unknown): value is QualityState {
  return typeof value === "string" && (QUALITY_STATES as readonly string[]).includes(value);
}

/** States from which no further automatic work happens. */
export const TERMINAL_QUALITY_STATES: readonly QualityState[] = [
  "verified",
  "verified_with_warnings",
  "failed",
  "blocked",
  "not_verified",
  "cancelled",
];

export function isTerminalQualityState(state: QualityState): boolean {
  return TERMINAL_QUALITY_STATES.includes(state);
}

/**
 * ⚠️ `verified` IS THE ONLY STATE THAT CLAIMS THE CODE IS GOOD, and it requires
 * every applicable check to have actually passed. `verified_with_warnings` means
 * it passed with recorded limitations — honest, and not the same thing.
 */
export function isPositiveQualityState(state: QualityState): boolean {
  return state === "verified" || state === "verified_with_warnings";
}
