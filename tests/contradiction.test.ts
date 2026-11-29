/**
 * ═══ EVIDENCE-BASED CONTRADICTION RESOLUTION ═════════════════════════════════
 *
 * Under test: authority ordering, evidence tie-breaking, honest escalation, and
 * the rule that an unresolved critical contradiction blocks dependent work.
 *
 * The failure this prevents: two agents disagree, the orchestrator picks the
 * more confident-sounding one, and a run reports success on a guess.
 *
 * NOT RUN. `AGENTS.md` prohibits agents from executing the test runner.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CONTRADICTION_SCHEMA_VERSION,
  authorityRank,
  contradictionsBlock,
  dedupeContradictions,
  resolveContradiction,
  type Claim,
} from "../src/lib/intelligence/contradiction";

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    claimId: "c1",
    agent: "architect",
    statement: "The bookings API accepts a `date` field.",
    authority: "verified_evidence",
    evidence: ["src/app/api/bookings/route.ts"],
    confidence: 0.9,
    ...overrides,
  };
}

describe("contradiction — authority ordering", () => {
  it("ranks a user requirement above everything", () => {
    assert.ok(authorityRank("user_requirement") < authorityRank("security_constraint"));
    assert.ok(authorityRank("security_constraint") < authorityRank("accepted_architecture"));
    assert.ok(authorityRank("accepted_architecture") < authorityRank("verified_evidence"));
    assert.ok(authorityRank("verified_evidence") < authorityRank("unverified_claim"));
  });

  it("resolves a user requirement over a verified file", () => {
    const resolution = resolveContradiction({
      subject: "requirement_coverage",
      severity: "high",
      disputedClaim: "Does the API accept a date field?",
      claims: [
        claim({ claimId: "req", agent: "planner", authority: "user_requirement", evidence: ["user message"] }),
        claim({ claimId: "file", agent: "coder", authority: "verified_evidence" }),
      ],
    });
    assert.equal(resolution.winnerClaimId, "req");
    assert.equal(resolution.resolution, "resolved_by_authority");
    assert.equal(resolution.blocksDependentWork, false);
  });

  it("resolves a security constraint over convenience evidence", () => {
    const resolution = resolveContradiction({
      subject: "security",
      severity: "critical",
      disputedClaim: "Should the endpoint be public?",
      claims: [
        claim({ claimId: "sec", agent: "reviewer", authority: "security_constraint", evidence: ["RLS policy"] }),
        claim({ claimId: "fast", agent: "coder", authority: "verified_evidence" }),
      ],
    });
    assert.equal(resolution.winnerClaimId, "sec");
    assert.equal(resolution.blocksDependentWork, false);
  });

  it("resolves an accepted decision over an unverified claim", () => {
    const resolution = resolveContradiction({
      subject: "data_model",
      severity: "medium",
      disputedClaim: "Which table owns bookings?",
      claims: [
        claim({ claimId: "dec", agent: "architect", authority: "accepted_architecture", evidence: ["decision d-1"] }),
        claim({ claimId: "guess", agent: "coder", authority: "unverified_claim", evidence: [] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, "dec");
  });

  it("does not let a later agent outrank an earlier one on confidence alone", () => {
    const resolution = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Field name",
      claims: [
        claim({ claimId: "early", agent: "architect", authority: "verified_evidence", confidence: 0.4 }),
        claim({ claimId: "late", agent: "reviewer", authority: "unverified_claim", confidence: 0.99 }),
      ],
    });
    assert.equal(resolution.winnerClaimId, "early", "confidence must never break a tie");
  });
});

describe("contradiction — evidence tie-breaking", () => {
  it("prefers the claim that cites evidence when authority is equal", () => {
    const resolution = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Response shape",
      claims: [
        claim({ claimId: "with", authority: "verified_evidence", evidence: ["src/app/api/x/route.ts"] }),
        claim({ claimId: "without", authority: "verified_evidence", evidence: [] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, "with");
    assert.equal(resolution.resolution, "resolved_by_evidence");
    assert.equal(resolution.blocksDependentWork, false);
  });

  it("does not treat whitespace as evidence", () => {
    const resolution = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Response shape",
      claims: [
        claim({ claimId: "a", authority: "verified_evidence", evidence: ["   "] }),
        claim({ claimId: "b", authority: "verified_evidence", evidence: [] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, null);
    assert.equal(resolution.resolution, "needs_evidence");
  });
});

describe("contradiction — honest escalation", () => {
  it("asks for evidence when neither side has any", () => {
    const resolution = resolveContradiction({
      subject: "requirement_coverage",
      severity: "critical",
      disputedClaim: "Is the requirement met?",
      claims: [
        claim({ claimId: "a", agent: "reviewer", authority: "unverified_claim", evidence: [] }),
        claim({ claimId: "b", agent: "tester", authority: "unverified_claim", evidence: [] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, null);
    assert.equal(resolution.resolution, "needs_evidence");
    assert.equal(resolution.blocksDependentWork, true, "critical must block");
    assert.ok(resolution.nextAction);
  });

  it("routes a design contradiction with evidence on both sides to the Architect", () => {
    const resolution = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Two incompatible API contracts",
      claims: [
        claim({ claimId: "a", agent: "architect", evidence: ["decision d-1"] }),
        claim({ claimId: "b", agent: "coder", evidence: ["src/app/api/x/route.ts"] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, null);
    assert.equal(resolution.resolution, "needs_architect");
    assert.equal(resolution.blocksDependentWork, true);
  });

  it("routes a non-design contradiction to a human", () => {
    const resolution = resolveContradiction({
      subject: "test_outcome",
      severity: "high",
      disputedClaim: "Did the test pass?",
      claims: [
        claim({ claimId: "a", agent: "tester", evidence: ["tests/x.test.ts"] }),
        claim({ claimId: "b", agent: "reviewer", evidence: ["tests/x.test.ts"] }),
      ],
    });
    assert.equal(resolution.resolution, "needs_human");
    assert.equal(resolution.blocksDependentWork, true);
  });

  it("does not block on a low-severity unresolved contradiction", () => {
    const resolution = resolveContradiction({
      subject: "other",
      severity: "low",
      disputedClaim: "Naming preference",
      claims: [
        claim({ claimId: "a", authority: "unverified_claim", evidence: [] }),
        claim({ claimId: "b", authority: "unverified_claim", evidence: [] }),
      ],
    });
    assert.equal(resolution.winnerClaimId, null);
    assert.equal(resolution.blocksDependentWork, false);
  });

  it("handles a single claim without inventing a contradiction", () => {
    const resolution = resolveContradiction({
      subject: "security",
      severity: "critical",
      disputedClaim: "Is RLS enabled?",
      claims: [claim({ claimId: "only" })],
    });
    assert.equal(resolution.winnerClaimId, "only");
    assert.equal(resolution.blocksDependentWork, false);
  });

  it("handles no claims at all", () => {
    const resolution = resolveContradiction({
      subject: "other",
      severity: "low",
      disputedClaim: "Nothing",
      claims: [],
    });
    assert.equal(resolution.winnerClaimId, null);
    assert.equal(resolution.blocksDependentWork, false);
  });
});

describe("contradiction — blocking and deduplication", () => {
  it("blocks the set when one critical contradiction is unresolved", () => {
    const unresolved = resolveContradiction({
      subject: "api_contract",
      severity: "critical",
      disputedClaim: "Contract mismatch",
      claims: [
        claim({ claimId: "a", authority: "unverified_claim", evidence: [] }),
        claim({ claimId: "b", authority: "unverified_claim", evidence: [] }),
      ],
    });
    const resolved = resolveContradiction({
      subject: "security",
      severity: "high",
      disputedClaim: "Public endpoint?",
      claims: [
        claim({ claimId: "c", authority: "security_constraint", evidence: ["policy"] }),
        claim({ claimId: "d", authority: "unverified_claim", evidence: [] }),
      ],
    });
    const verdict = contradictionsBlock([resolved, unresolved]);
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.blocking.length, 1);
    assert.equal(verdict.blocking[0]!.disputedClaim, "Contract mismatch");
  });

  it("does not block when everything resolved", () => {
    const resolved = resolveContradiction({
      subject: "security",
      severity: "critical",
      disputedClaim: "Public endpoint?",
      claims: [
        claim({ claimId: "c", authority: "security_constraint", evidence: ["policy"] }),
        claim({ claimId: "d", authority: "unverified_claim", evidence: [] }),
      ],
    });
    assert.equal(contradictionsBlock([resolved]).blocked, false);
  });

  it("collapses the same dispute re-raised in a rework cycle", () => {
    const first = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Field name mismatch",
      claims: [claim({ claimId: "a" }), claim({ claimId: "b", evidence: ["x"] })],
    });
    const second = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "  field name MISMATCH ",
      claims: [claim({ claimId: "a" }), claim({ claimId: "b", evidence: ["x"] })],
    });
    assert.equal(dedupeContradictions([first, second]).length, 1);
  });

  it("keeps genuinely different disputes", () => {
    const one = resolveContradiction({
      subject: "api_contract",
      severity: "high",
      disputedClaim: "Field name mismatch",
      claims: [claim({ claimId: "a" })],
    });
    const two = resolveContradiction({
      subject: "data_model",
      severity: "high",
      disputedClaim: "Table ownership",
      claims: [claim({ claimId: "b" })],
    });
    assert.equal(dedupeContradictions([one, two]).length, 2);
  });

  it("stamps the schema version", () => {
    const resolution = resolveContradiction({
      subject: "other",
      severity: "low",
      disputedClaim: "x",
      claims: [claim()],
    });
    assert.equal(resolution.schemaVersion, CONTRADICTION_SCHEMA_VERSION);
  });
});
