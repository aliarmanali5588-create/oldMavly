/**
 * ═══ LAYER D — QUALITY AGGREGATION AND STATE ═════════════════════════════════
 *
 * Takes a set of check results and decides what the project's quality state is.
 *
 * ═══⚠️ THERE IS NO SCORE HERE, AND THAT IS DELIBERATE ═══════════════════════
 *
 * A number invites arithmetic: 8 of 10 checks passed is "80%", and 80% reads as
 * "mostly fine" even when the two failures are a leaked key and a missing entry
 * point. The brief allows a weighted score only under five conditions, the first
 * of which is documented weighting — and any weighting that lets a high score
 * survive a critical failure is a lie with a decimal point.
 *
 * So: a status, a count per state, and the findings. No percentage.
 *
 * ═══⚠️ THE THREE OUTCOMES THAT MUST NOT COLLAPSE ════════════════════════════
 *
 *   verified            — every applicable check ran and passed.
 *   verified_with_warnings — passed, with recorded limitations.
 *   not_verified        — we do not know. Something did not run.
 *
 * `not_verified` is not a soft failure. It is the honest answer when the sandbox
 * was unavailable, and it must never be rendered as a pass.
 *
 * Pure. No I/O, no clock reads.
 */

import type {
  CheckStatus,
  CheckType,
  QualityCheckResult,
  QualityState,
  Severity,
} from "./contracts";
import {
  CHECK_STATUSES,
  CHECK_TYPES,
  isInconclusive,
  isPositiveQualityState,
  severityRank,
  validateCheckResult,
} from "./contracts";
import type { ProfileSelection, PlannedCheck } from "./profile";
import { blockedMandatoryChecks } from "./profile";

export const QUALITY_AGGREGATE_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * SUMMARY
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface QualityCounts {
  applicable: number;
  passed: number;
  failed: number;
  blocked: number;
  notRun: number;
  notSupported: number;
  notConfigured: number;
  skipped: number;
  unknown: number;
  pending: number;
  running: number;
}

export interface QualityFinding {
  checkType: CheckType;
  severity: Severity;
  summary: string;
  affectedFiles: string[];
  /** True when a human must act; automatic repair is refused. */
  requiresHuman: boolean;
}

export interface QualitySummary {
  schemaVersion: typeof QUALITY_AGGREGATE_VERSION;
  projectId: string;
  runId: string;
  verificationAttemptId: string;
  /** The revision these results describe. */
  projectRevision: string;
  state: QualityState;
  counts: QualityCounts;
  findings: QualityFinding[];
  /** Checks the profile wanted but the project could not support. */
  unsupported: { checkType: CheckType; missingCapability: string | null }[];
  /** Checks deliberately not in the profile. */
  notSelected: CheckType[];
  /** Why the state is what it is. Always populated. */
  reason: string;
  /** What a reader must not conclude from this summary. */
  limitations: string[];
  /** True when any result was refused by validation and excluded. */
  rejectedResults: { checkId: string; violations: string[] }[];
  /** True when the revision has moved since these results were produced. */
  stale: boolean;
  /** The single sentence a user should read. */
  headline: string;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * COUNTING
 * ═══════════════════════════════════════════════════════════════════════════ */

function emptyCounts(): QualityCounts {
  return {
    applicable: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    notRun: 0,
    notSupported: 0,
    notConfigured: 0,
    skipped: 0,
    unknown: 0,
    pending: 0,
    running: 0,
  };
}

function countInto(counts: QualityCounts, status: CheckStatus): void {
  counts.applicable += 1;
  switch (status) {
    case "PASSED": counts.passed += 1; break;
    case "FAILED": counts.failed += 1; break;
    case "BLOCKED": counts.blocked += 1; break;
    case "NOT_RUN": counts.notRun += 1; break;
    case "NOT_SUPPORTED": counts.notSupported += 1; break;
    case "NOT_CONFIGURED": counts.notConfigured += 1; break;
    case "SKIPPED": counts.skipped += 1; break;
    case "UNKNOWN": counts.unknown += 1; break;
    case "PENDING": counts.pending += 1; break;
    case "RUNNING": counts.running += 1; break;
    default: break;
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * STATE DECISION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface QualityAggregateInput {
  projectId: string;
  runId: string;
  verificationAttemptId: string;
  projectRevision: string;
  /** The revision the project is at NOW. Used to detect staleness. */
  currentRevision?: string | null;
  results: readonly QualityCheckResult[];
  selection: ProfileSelection;
  /** True when the run itself was cancelled. */
  cancelled?: boolean;
  /** True when a repair round is in flight. */
  repairing?: boolean;
  /** True when re-verification is in flight. */
  reverifying?: boolean;
}

/**
 * ⚠️ THE DECISION ORDER IS THE POLICY. Each step can only make the outcome more
 * cautious, never less. Reading it top to bottom is reading the guarantee.
 */
export function aggregateQuality(input: QualityAggregateInput): QualitySummary {
  const rejectedResults: QualitySummary["rejectedResults"] = [];
  const valid: QualityCheckResult[] = [];

  for (const result of input.results) {
    const validation = validateCheckResult(result);
    if (!validation.ok) {
      rejectedResults.push({ checkId: result.checkId, violations: validation.violations });
      continue;
    }
    // A result from another revision is not evidence about this one.
    if (result.projectRevision !== input.projectRevision) {
      rejectedResults.push({
        checkId: result.checkId,
        violations: [`revision_mismatch:${result.projectRevision}`],
      });
      continue;
    }
    valid.push(result);
  }

  const counts = emptyCounts();
  for (const result of valid) countInto(counts, result.status);

  const findings: QualityFinding[] = valid
    .filter((result) => result.status === "FAILED")
    .map((result) => ({
      checkType: result.checkType,
      severity: result.severity,
      summary: result.summary,
      affectedFiles: result.affectedFiles,
      requiresHuman: result.checkType === "security" && result.severity === "critical",
    }))
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

  const unsupported = input.selection.unsupported.map((entry: PlannedCheck) => ({
    checkType: entry.checkType,
    missingCapability: entry.missingCapability ? String(entry.missingCapability) : null,
  }));

  const limitations: string[] = [];
  const stale = Boolean(input.currentRevision && input.currentRevision !== input.projectRevision);

  // ── 1. Cancellation wins over everything ──────────────────────────────────
  if (input.cancelled) {
    return finish("cancelled", "run_cancelled", "Verification was cancelled.");
  }

  // ── 2. Stale evidence is not evidence ─────────────────────────────────────
  if (stale) {
    limitations.push(
      "The project changed after these checks ran, so they describe an earlier revision.",
    );
    return finish(
      "not_verified",
      `stale_revision:checked=${input.projectRevision.slice(0, 12)};current=${(input.currentRevision ?? "").slice(0, 12)}`,
      "The project changed after verification, so the results no longer describe the current code.",
    );
  }

  // ── 3. In-flight states ───────────────────────────────────────────────────
  if (input.repairing) {
    return finish("repair_running", "repair_in_flight", "A repair is running.");
  }
  if (input.reverifying) {
    return finish("reverifying", "reverification_in_flight", "Re-verification is running.");
  }

  // ── 4. Nothing ran yet ────────────────────────────────────────────────────
  if (valid.length === 0) {
    return finish(
      "not_started",
      rejectedResults.length > 0 ? "all_results_rejected" : "no_results",
      "No quality check has produced a result yet.",
    );
  }

  // ── 5. A critical failure is a failure, whatever else passed ──────────────
  const criticalFailures = findings.filter((finding) => finding.severity === "critical");
  const anyFailures = findings.length > 0;

  if (criticalFailures.length > 0) {
    limitations.push(
      "A critical finding cannot be offset by checks that passed; there is no score here that could.",
    );
    return finish(
      "failed",
      `critical_failures=${criticalFailures.length}`,
      `${criticalFailures.length} critical problem(s) found: ${criticalFailures
        .map((finding) => finding.checkType)
        .join(", ")}.`,
    );
  }

  // ── 6. A mandatory check that could not run blocks verification ───────────
  const blockedMandatory = blockedMandatoryChecks(input.selection);
  if (blockedMandatory.length > 0) {
    limitations.push(
      `Mandatory check(s) unavailable: ${blockedMandatory.map((entry) => entry.checkType).join(", ")}.`,
    );
    return finish(
      "blocked",
      `mandatory_unsupported=${blockedMandatory.map((entry) => entry.checkType).join(",")}`,
      "A required check could not run in this environment, so the project is not verified.",
    );
  }

  // ── 7. Any ordinary failure ───────────────────────────────────────────────
  if (anyFailures) {
    return finish(
      "failed",
      `failures=${findings.length}`,
      `${findings.length} check(s) failed: ${findings.map((finding) => finding.checkType).join(", ")}.`,
    );
  }

  // ── 8. Anything inconclusive means we do not know ─────────────────────────
  const inconclusive = valid.filter((result) => isInconclusive(result.status));
  if (inconclusive.length > 0) {
    limitations.push(
      `Inconclusive: ${inconclusive.map((result) => `${result.checkType}:${result.status}`).join(", ")}.`,
    );
    return finish(
      "not_verified",
      `inconclusive=${inconclusive.length}`,
      "Some checks did not run, so the project cannot be called verified.",
    );
  }

  // ── 9. Everything passed. Warnings if limitations were recorded ───────────
  const withLimitations = valid.filter((result) => result.limitations.length > 0);
  if (withLimitations.length > 0) {
    limitations.push(
      ...withLimitations.flatMap((result) =>
        result.limitations.slice(0, 2).map((line) => `${result.checkType}: ${line}`),
      ),
    );
    return finish(
      "verified_with_warnings",
      `passed_with_limitations=${withLimitations.length}`,
      `${counts.passed} check(s) passed, with recorded limitations.`,
    );
  }

  return finish(
    "verified",
    `all_passed=${counts.passed}`,
    `${counts.passed} check(s) passed with no recorded limitations.`,
  );

  function finish(state: QualityState, reason: string, headline: string): QualitySummary {
    return {
      schemaVersion: QUALITY_AGGREGATE_VERSION,
      projectId: input.projectId,
      runId: input.runId,
      verificationAttemptId: input.verificationAttemptId,
      projectRevision: input.projectRevision,
      state,
      counts,
      findings,
      unsupported,
      notSelected: input.selection.notSelected,
      reason,
      limitations: [...new Set(limitations)],
      rejectedResults,
      stale,
      headline,
    };
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * USER-FACING REPORT
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface QualityReportRow {
  label: string;
  status: CheckStatus | "NOT_IN_PROFILE";
  /** One line a non-technical reader can act on. */
  detail: string;
}

export interface QualityReport {
  headline: string;
  state: QualityState;
  rows: QualityReportRow[];
  repairs: string[];
  remainingRisks: string[];
  evidence: string[];
}

const CHECK_LABELS: Record<CheckType, string> = {
  source_contract: "Project structure",
  dependency: "Imports and dependencies",
  type_structure: "Type and structure checks",
  build: "Build",
  runtime_startup: "Application startup",
  api_integration: "API and integrations",
  responsive: "Responsive layout",
  visual: "Visual inspection",
  accessibility: "Accessibility",
  security: "Security and secrets",
};

/**
 * ⚠️ THE LANGUAGE RULES ARE ENFORCED HERE, NOT IN THE UI.
 *
 * "Build passed" is allowed only when a build actually ran and exited zero.
 * "Application started successfully in the isolated preview" is allowed only when
 * a runtime check passed. There is no phrasing in this function that turns a
 * static inspection into a claim about behaviour.
 */
export function buildQualityReport(summary: QualitySummary, results: readonly QualityCheckResult[]): QualityReport {
  const byType = new Map<CheckType, QualityCheckResult>();
  for (const result of results) byType.set(result.checkType, result);

  const rows: QualityReportRow[] = CHECK_TYPES.map((checkType) => {
    const result = byType.get(checkType);
    if (!result) {
      const unsupported = summary.unsupported.find((entry) => entry.checkType === checkType);
      if (unsupported) {
        return {
          label: CHECK_LABELS[checkType],
          status: "NOT_SUPPORTED",
          detail: unsupported.missingCapability
            ? `Not available in this environment (${unsupported.missingCapability}).`
            : "Not available in this environment.",
        };
      }
      return {
        label: CHECK_LABELS[checkType],
        status: "NOT_IN_PROFILE",
        detail: "Not part of the quality profile selected for this change.",
      };
    }
    return {
      label: CHECK_LABELS[checkType],
      status: result.status,
      detail: result.summary,
    };
  });

  const remainingRisks: string[] = [];
  if (summary.state === "not_verified") {
    remainingRisks.push("This project has not been verified. Do not treat it as confirmed working.");
  }
  if (summary.unsupported.length > 0) {
    remainingRisks.push(
      `Not checked here: ${summary.unsupported.map((entry) => CHECK_LABELS[entry.checkType]).join(", ")}.`,
    );
  }
  for (const finding of summary.findings.filter((item) => item.requiresHuman)) {
    remainingRisks.push(
      `${CHECK_LABELS[finding.checkType]}: a credential may be exposed. Rotate it; editing the file is not enough.`,
    );
  }
  for (const limitation of summary.limitations.slice(0, 4)) {
    remainingRisks.push(limitation);
  }

  const evidence = [
    `Verification attempt: ${summary.verificationAttemptId}`,
    `Project revision: ${summary.projectRevision}`,
    `${summary.counts.applicable} check(s) produced a result`,
    ...results
      .filter((result) => result.evidence.length > 0)
      .slice(0, 6)
      .map((result) => `${CHECK_LABELS[result.checkType]}: ${result.evidence[0]?.label ?? "evidence recorded"}`),
  ];

  return {
    headline: summary.headline,
    state: summary.state,
    rows,
    repairs: [],
    remainingRisks: [...new Set(remainingRisks)],
    evidence,
  };
}

/**
 * ⚠️ THE FORBIDDEN PHRASES. A report that says any of these is wrong regardless of
 * what the checks found, because no check in this system establishes them.
 */
export const FORBIDDEN_CLAIMS: readonly string[] = [
  "100% bug-free",
  "fully secure",
  "production-ready",
  "guaranteed",
];

export function containsForbiddenClaim(text: string): string | null {
  const lower = text.toLowerCase();
  for (const phrase of FORBIDDEN_CLAIMS) {
    if (lower.includes(phrase)) return phrase;
  }
  return null;
}

/** True only when the state actually asserts the code is good. */
export function claimsSuccess(summary: QualitySummary): boolean {
  return isPositiveQualityState(summary.state);
}
