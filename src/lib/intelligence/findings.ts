/**
 * ═══ FINDINGS, BLOCKING RULES AND BOUNDED REWORK ═════════════════════════════
 *
 * A review is only worth running if its output can stop a change. This module
 * turns an independent reviewer's raw output into typed findings, decides what
 * blocks completion, and decides whether another rework cycle is justified.
 *
 * ═══⚠️ THE ANTI-LOOP RULE ════════════════════════════════════════════════════
 *
 * "Call the same model again with the same context and unchanged evidence" is
 * the failure mode this module exists to prevent. Two guards:
 *
 *   · a hard cycle ceiling (`maxReworkCycles`, from the workflow plan);
 *   · an evidence guard — if the blocking findings are IDENTICAL to the previous
 *     cycle AND no source changed, the cycle is stopped as `no_new_evidence`
 *     rather than repeated.
 *
 * Both outcomes preserve every artifact and return a blocker instead of a
 * fabricated success.
 *
 * ⚠️ CONFIDENCE IS A SIGNAL, NOT PROOF. An agent reporting `confidence: 0.99`
 * does not outrank evidence, and an agent reporting `0.2` is not automatically
 * wrong. Nothing here weighs confidence into correctness.
 *
 * Pure: no model, no I/O, no clock.
 */

import type { AgentRole } from "./agent-roles";

export const SEVERITIES = ["critical", "high", "medium", "low", "informational"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface FindingEvidence {
  path: string;
  line?: number;
  note?: string;
}

export interface Finding {
  severity: Severity;
  /** Free-form but normalized: security, data-integrity, architecture, tests, performance, api, other. */
  category: string;
  claim: string;
  evidence: FindingEvidence[];
  requiredCorrection: string;
  agent: AgentRole;
}

/**
 * Categories that elevate a `high` finding to blocking.
 *
 * The mission is explicit that critical security, data-integrity and
 * architecture violations block completion. A `high` finding in one of these
 * categories is treated with the same seriousness, because shipping a known
 * high-severity authorization gap is not improved by its label.
 */
const BLOCKING_CATEGORIES = new Set([
  "security",
  "authorization",
  "data-integrity",
  "architecture",
]);

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

export function normalizeSeverity(value: unknown): Severity {
  if (isSeverity(value)) return value;
  if (typeof value !== "string") return "medium";
  const normalized = value.trim().toLowerCase();
  if (isSeverity(normalized)) return normalized;
  // Common synonyms a model may emit. Anything unrecognized is `medium`, never
  // `informational`: an unknown severity must not silently stop mattering.
  if (normalized === "blocker" || normalized === "fatal") return "critical";
  if (normalized === "major" || normalized === "important") return "high";
  if (normalized === "minor" || normalized === "nit") return "low";
  if (normalized === "info" || normalized === "note") return "informational";
  return "medium";
}

export function normalizeCategory(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "other";
  const normalized = value.trim().toLowerCase().replace(/[\s_]+/gu, "-");
  const allowed = [
    "security",
    "authorization",
    "data-integrity",
    "architecture",
    "tests",
    "performance",
    "cost",
    "api",
    "concurrency",
    "requirements",
    "other",
  ];
  return allowed.includes(normalized) ? normalized : "other";
}

const MAX_CLAIM = 1_200;
const MAX_CORRECTION = 800;
const MAX_EVIDENCE = 8;

function bounded(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Turn a model's findings array into typed findings.
 *
 * ⚠️ A FINDING WITHOUT A FILE PATH IS DISCARDED. The mission requires
 * evidence-based findings with file references; accepting an unevidenced claim
 * would let a reviewer block work on an assertion it cannot point at. The
 * discarded count is reported so the caller can tell a clean review from a
 * malformed one.
 */
export function parseFindings(
  value: unknown,
  agent: AgentRole,
): { findings: Finding[]; discarded: number } {
  if (!Array.isArray(value)) return { findings: [], discarded: 0 };
  const findings: Finding[] = [];
  let discarded = 0;

  for (const raw of value.slice(0, 40)) {
    if (!raw || typeof raw !== "object") {
      discarded += 1;
      continue;
    }
    const record = raw as Record<string, unknown>;
    const claim = bounded(record.claim ?? record.finding ?? record.message, MAX_CLAIM);
    const evidenceValue = Array.isArray(record.evidence) ? record.evidence : [];
    const evidence: FindingEvidence[] = [];

    for (const item of evidenceValue.slice(0, MAX_EVIDENCE)) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const path = bounded(entry.path ?? entry.file, 400);
      if (!path) continue;
      const lineValue = entry.line ?? entry.lineNumber;
      const line =
        typeof lineValue === "number" && Number.isInteger(lineValue) && lineValue > 0
          ? lineValue
          : undefined;
      const note = bounded(entry.note ?? entry.excerpt, 300);
      evidence.push({ path, ...(line ? { line } : {}), ...(note ? { note } : {}) });
    }

    /** A single string path is also accepted; models often emit it that way. */
    if (evidence.length === 0) {
      const singlePath = bounded(record.path ?? record.file, 400);
      if (singlePath) evidence.push({ path: singlePath });
    }

    if (!claim || evidence.length === 0) {
      discarded += 1;
      continue;
    }

    findings.push({
      severity: normalizeSeverity(record.severity),
      category: normalizeCategory(record.category),
      claim,
      evidence,
      requiredCorrection: bounded(
        record.requiredCorrection ?? record.correction ?? record.recommendation,
        MAX_CORRECTION,
      ) || "Describe the required correction.",
      agent,
    });
  }

  return { findings, discarded };
}

export function blocksCompletion(findings: readonly Finding[]): boolean {
  return findings.some(
    (finding) =>
      finding.severity === "critical" ||
      (finding.severity === "high" && BLOCKING_CATEGORIES.has(finding.category)),
  );
}

export function blockingFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter(
    (finding) =>
      finding.severity === "critical" ||
      (finding.severity === "high" && BLOCKING_CATEGORIES.has(finding.category)),
  );
}

/**
 * Stable identity for a finding across rework cycles. Ordering and evidence
 * order are normalized so a re-ordered response is recognized as the same
 * finding, which is what makes the anti-loop guard reliable.
 */
export function findingFingerprint(finding: Finding): string {
  const evidence = finding.evidence
    .map((item) => `${item.path}${item.line ? `:${item.line}` : ""}`)
    .slice()
    .sort()
    .join("|");
  return `${finding.severity}:${finding.category}:${finding.claim.toLowerCase().slice(0, 200)}:${evidence}`;
}

export function findingFingerprints(findings: readonly Finding[]): string[] {
  return findings.map(findingFingerprint).slice().sort();
}

export type ReworkDecision =
  | { kind: "complete"; reason: "no_blocking_findings" | "review_not_required" }
  | { kind: "rework"; cycle: number; findings: Finding[]; reason: "blocking_findings" }
  | {
      kind: "blocked";
      reason: "rework_limit" | "no_new_evidence";
      detail: string;
      findings: Finding[];
    };

export interface ReworkInput {
  /** Completed cycles so far. 0 on the first review. */
  cycle: number;
  maxCycles: number;
  findings: readonly Finding[];
  /** Fingerprints from the previous cycle, when there was one. */
  previousFingerprints?: readonly string[];
  /** Did any source file change since the previous review? */
  evidenceChanged: boolean;
}

/**
 * Decide whether to complete, rework once more, or stop and ask a human.
 *
 * Order matters: the evidence guard runs BEFORE the cycle ceiling, because a
 * stalled loop is a different problem from an exhausted budget and produces a
 * different operator action.
 */
export function reworkDecision(input: ReworkInput): ReworkDecision {
  const blocking = blockingFindings(input.findings);
  if (blocking.length === 0) {
    return { kind: "complete", reason: "no_blocking_findings" };
  }

  const current = findingFingerprints(blocking);
  const previous = input.previousFingerprints ? [...input.previousFingerprints].sort() : null;
  if (previous && !input.evidenceChanged && previous.length === current.length) {
    const identical = previous.every((value, index) => value === current[index]);
    if (identical) {
      return {
        kind: "blocked",
        reason: "no_new_evidence",
        detail:
          "The same blocking findings were reported again and no source changed. Repeating the review with unchanged evidence cannot resolve them.",
        findings: blocking,
      };
    }
  }

  if (input.cycle >= input.maxCycles) {
    return {
      kind: "blocked",
      reason: "rework_limit",
      detail: `The configured ${input.maxCycles}-cycle rework limit was reached with ${blocking.length} blocking finding(s) unresolved.`,
      findings: blocking,
    };
  }

  return { kind: "rework", cycle: input.cycle + 1, findings: blocking, reason: "blocking_findings" };
}

/**
 * ═══ DISAGREEMENT IS RESOLVED WITH EVIDENCE, NOT A VOTE ══════════════════════
 *
 * When two agents disagree, the disputed claim is recorded with each position
 * and the evidence each side cited. Nothing here counts votes; the orchestrator
 * returns the record so a human (or a further evidence-gathering step) can
 * decide. A three-agent majority would let two wrong agents outvote a correct
 * one, which is exactly the failure this avoids.
 */
export interface AgentPosition {
  agent: AgentRole;
  position: "approve" | "revise" | "clarify" | "reject";
  rationale: string;
  evidence: FindingEvidence[];
}

export interface Disagreement {
  disputedClaim: string;
  positions: AgentPosition[];
  /** True when no position is supported by any file evidence. */
  evidenceMissing: boolean;
  resolution: "needs_evidence" | "architect_review" | "human_review" | "decided";
  resolutionNote: string;
}

export function recordDisagreement(
  disputedClaim: string,
  positions: readonly AgentPosition[],
): Disagreement {
  const evidenceMissing = positions.every((position) => position.evidence.length === 0);
  const distinct = new Set(positions.map((position) => position.position));

  if (evidenceMissing) {
    return {
      disputedClaim,
      positions: [...positions],
      evidenceMissing: true,
      resolution: "needs_evidence",
      resolutionNote:
        "No position cited file evidence. The disagreement cannot be resolved on opinion; evidence must be gathered first.",
    };
  }

  if (distinct.size <= 1) {
    return {
      disputedClaim,
      positions: [...positions],
      evidenceMissing: false,
      resolution: "decided",
      resolutionNote: "The agents agree once evidence is considered.",
    };
  }

  if (distinct.has("reject") || distinct.has("revise")) {
    return {
      disputedClaim,
      positions: [...positions],
      evidenceMissing: false,
      resolution: "architect_review",
      resolutionNote:
        "Positions differ and at least one agent requires revision. An Architect reassessment with the cited evidence decides; unresolved critical disagreement escalates to a human.",
    };
  }

  return {
    disputedClaim,
    positions: [...positions],
    evidenceMissing: false,
    resolution: "human_review",
    resolutionNote: "Positions differ on a claim the evidence does not settle.",
  };
}
