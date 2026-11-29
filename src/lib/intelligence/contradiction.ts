/**
 * ═══ EVIDENCE-BASED CONTRADICTION RESOLUTION ═════════════════════════════════
 *
 * `findings.ts` already records a disagreement between two agents and says how
 * it should be escalated (`needs_evidence` / `architect_review` / `human_review`
 * / `decided`). What it deliberately does not do is decide anything, because a
 * vote between models is not evidence.
 *
 * This module adds the missing half: given two conflicting CLAIMS about the same
 * subject, decide which one the evidence supports — and refuse to decide when the
 * evidence does not settle it.
 *
 * ═══⚠️ THE AUTHORITY ORDER IS FIXED AND IT IS NOT "LATEST WINS" ══════════════
 *
 *   1. USER REQUIREMENT      — the user said it; nothing overrides it.
 *   2. SECURITY CONSTRAINT   — a weaker design never wins on convenience.
 *   3. ACCEPTED ARCHITECTURE — a persisted, accepted decision.
 *   4. VERIFIED EVIDENCE     — a file that actually exists with that content.
 *   5. UNVERIFIED CLAIM      — an assertion with nothing behind it.
 *
 * A later agent does not outrank an earlier one. A more confident model does not
 * outrank a less confident one. Only the authority of the SOURCE decides, which
 * is why two agents can disagree and the answer is still deterministic.
 *
 * ═══⚠️ UNRESOLVED CRITICAL CONTRADICTIONS BLOCK ══════════════════════════════
 *
 * `blocksDependentWork` is true whenever a critical contradiction has no
 * evidence-backed winner. The orchestrator must not let dependent tasks proceed
 * on a guess, and this module never invents the missing evidence to unblock them.
 *
 * Pure: no I/O, no clock, no model.
 */

import type { Severity } from "./findings";
import type { AgentRole } from "./agent-roles";

export const CONTRADICTION_SCHEMA_VERSION = 1 as const;

/** Where a claim's authority comes from. Ordered: lower index wins. */
export const CLAIM_AUTHORITIES = [
  "user_requirement",
  "security_constraint",
  "accepted_architecture",
  "verified_evidence",
  "unverified_claim",
] as const;
export type ClaimAuthority = (typeof CLAIM_AUTHORITIES)[number];

export function authorityRank(authority: ClaimAuthority): number {
  return CLAIM_AUTHORITIES.indexOf(authority);
}

/** What the contradiction is about, which decides who may resolve it. */
export const CONTRADICTION_SUBJECTS = [
  "api_contract",
  "data_model",
  "file_ownership",
  "security",
  "requirement_coverage",
  "test_outcome",
  "architecture",
  "other",
] as const;
export type ContradictionSubject = (typeof CONTRADICTION_SUBJECTS)[number];

export interface Claim {
  claimId: string;
  agent: AgentRole;
  /** The assertion, stated as a single checkable proposition. */
  statement: string;
  authority: ClaimAuthority;
  /** Concrete references backing the claim: a path, a decision id, a requirement. */
  evidence: readonly string[];
  /** The agent's own confidence. Recorded, never used to break a tie. */
  confidence: number;
}

export type ResolutionKind =
  | "resolved_by_authority"
  | "resolved_by_evidence"
  | "needs_evidence"
  | "needs_architect"
  | "needs_human";

export interface ContradictionResolution {
  schemaVersion: typeof CONTRADICTION_SCHEMA_VERSION;
  subject: ContradictionSubject;
  severity: Severity;
  /** The proposition both sides disagree about. */
  disputedClaim: string;
  claims: readonly Claim[];
  /** The winning claim id, or null when nothing settled it. */
  winnerClaimId: string | null;
  resolution: ResolutionKind;
  /** Why this resolution, in terms an operator can audit. */
  rationale: string;
  /** True when dependent work must not proceed on this contradiction. */
  blocksDependentWork: boolean;
  /** The concrete next action when it is not resolved. */
  nextAction: string | null;
}

/**
 * The evidence a claim cites must be non-empty AND must be a reference the
 * caller can actually point at. An empty list is an assertion, not evidence.
 */
function hasEvidence(claim: Claim): boolean {
  return claim.evidence.some((item) => item.trim().length > 0);
}

/**
 * Resolve one contradiction.
 *
 * ⚠️ THE ORDER OF THESE BRANCHES IS THE ALGORITHM. Authority is checked before
 * evidence because a user requirement outranks a file that contradicts it; a
 * verified file outranks an unsupported assertion. Only when neither separates
 * the claims does this escalate.
 */
export function resolveContradiction(input: {
  subject: ContradictionSubject;
  severity: Severity;
  disputedClaim: string;
  claims: readonly Claim[];
}): ContradictionResolution {
  const { subject, severity, disputedClaim } = input;
  const claims = [...input.claims];
  const base = {
    schemaVersion: CONTRADICTION_SCHEMA_VERSION,
    subject,
    severity,
    disputedClaim,
    claims,
  } as const;

  const critical = severity === "critical" || severity === "high";

  if (claims.length < 2) {
    return {
      ...base,
      winnerClaimId: claims[0]?.claimId ?? null,
      resolution: "resolved_by_authority",
      rationale:
        claims.length === 1
          ? "Only one claim was made, so there is no contradiction to resolve."
          : "No claims were made; there is nothing to resolve.",
      blocksDependentWork: false,
      nextAction: null,
    };
  }

  /** 1. Authority separation. The strongest authority present wins outright. */
  const bestRank = Math.min(...claims.map((claim) => authorityRank(claim.authority)));
  const strongest = claims.filter((claim) => authorityRank(claim.authority) === bestRank);
  if (strongest.length === 1) {
    const winner = strongest[0]!;
    return {
      ...base,
      winnerClaimId: winner.claimId,
      resolution: "resolved_by_authority",
      rationale:
        `Claim ${winner.claimId} from ${winner.agent} carries the highest authority present (${winner.authority}); ` +
        `${claims
          .filter((claim) => claim.claimId !== winner.claimId)
          .map((claim) => `${claim.claimId} (${claim.authority})`)
          .join(", ")} rank lower.`,
      blocksDependentWork: false,
      nextAction: null,
    };
  }

  /**
   * 2. Two claims share the top authority. Evidence is the only tie-breaker that
   * is not an opinion, so it is checked next.
   */
  const withEvidence = strongest.filter(hasEvidence);
  const withoutEvidence = strongest.filter((claim) => !hasEvidence(claim));
  if (withEvidence.length === 1 && withoutEvidence.length >= 1) {
    const winner = withEvidence[0]!;
    return {
      ...base,
      winnerClaimId: winner.claimId,
      resolution: "resolved_by_evidence",
      rationale:
        `Claims ${strongest.map((claim) => claim.claimId).join(" and ")} share the same authority (${winner.authority}). ` +
        `Only ${winner.claimId} cites concrete evidence (${winner.evidence.join(", ")}); ` +
        `${withoutEvidence.map((claim) => claim.claimId).join(", ")} cite none.`,
      blocksDependentWork: false,
      nextAction: null,
    };
  }

  /**
   * 3. Both sides cite evidence, or neither does. Nothing here can settle it
   * honestly, so the escalation depends on what kind of contradiction it is.
   */
  const evidenceMissing = withEvidence.length === 0;
  if (evidenceMissing) {
    return {
      ...base,
      winnerClaimId: null,
      resolution: "needs_evidence",
      rationale:
        `Claims ${strongest.map((claim) => claim.claimId).join(" and ")} share authority ${strongest[0]!.authority} ` +
        `and neither cites evidence. A contradiction between two unsupported assertions cannot be decided on confidence.`,
      blocksDependentWork: critical,
      nextAction: "Gather file, decision or requirement evidence that distinguishes the two claims.",
    };
  }

  /**
   * ⚠️ BOTH SIDES HAVE EVIDENCE. This is the genuinely hard case: two agents
   * each read a real file and reached opposite conclusions. That is a design
   * question, not a data question.
   */
  const architectCanDecide =
    subject === "api_contract" ||
    subject === "data_model" ||
    subject === "architecture" ||
    subject === "file_ownership";

  return {
    ...base,
    winnerClaimId: null,
    resolution: architectCanDecide ? "needs_architect" : "needs_human",
    rationale:
      `Claims ${strongest.map((claim) => claim.claimId).join(" and ")} share authority ${strongest[0]!.authority} ` +
      `and both cite evidence (${strongest.map((claim) => claim.evidence.join(",")).join(" vs ")}). ` +
      `The evidence does not distinguish them, so this is a design decision, not a fact to look up.`,
    blocksDependentWork: critical,
    nextAction: architectCanDecide
      ? "Request an Architect reassessment against the cited evidence; escalate to a human if it stays split."
      : "Escalate to a human reviewer with both claims and their evidence.",
  };
}

/**
 * Whether a set of resolutions permits dependent work to proceed.
 *
 * ⚠️ ONE UNRESOLVED CRITICAL CONTRADICTION BLOCKS THE WHOLE SET. Partial progress
 * on a plan whose foundation is disputed is how a run reports success while
 * building on a guess.
 */
export function contradictionsBlock(
  resolutions: readonly ContradictionResolution[],
): { blocked: boolean; blocking: ContradictionResolution[] } {
  const blocking = resolutions.filter((resolution) => resolution.blocksDependentWork);
  return { blocked: blocking.length > 0, blocking };
}

/**
 * Deduplicate identical contradictions.
 *
 * ⚠️ THE SAME DISPUTE ARRIVES TWICE IN A REWORK CYCLE. Two agents re-raise the
 * same point with reworded prose; without this the operator sees a growing list
 * of one problem and the rework loop looks like progress.
 */
export function dedupeContradictions(
  resolutions: readonly ContradictionResolution[],
): ContradictionResolution[] {
  const seen = new Set<string>();
  const unique: ContradictionResolution[] = [];
  for (const resolution of resolutions) {
    const key = `${resolution.subject}:${resolution.disputedClaim.trim().toLowerCase().slice(0, 200)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolution);
  }
  return unique;
}
