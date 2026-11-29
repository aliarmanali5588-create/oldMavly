/**
 * ═══ FILE OWNERSHIP AND SAFE PARALLEL CODING ══════════════════════════════════
 *
 * The rule under test: two coding tasks that can write one path must never be
 * placed in the same concurrent group. Every uncertain case must resolve to
 * sequential, because a wrong "parallel" destroys work silently.
 *
 * NOT RUN. `AGENTS.md` prohibits agents from executing the test runner. These
 * assertions are added for the human developer to run.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  OWNERSHIP_SCHEMA_VERSION,
  assertNoOverlap,
  planFileOwnership,
  surfacesMayRunConcurrently,
  type OwnershipClaim,
} from "../src/lib/intelligence/file-ownership";

function claim(
  taskId: string,
  paths: string[],
  surface: "frontend" | "backend" | "shared" = "frontend",
): OwnershipClaim {
  return { taskId, surface, paths, source: "declared" };
}

describe("file ownership — disjoint scopes", () => {
  it("places two provably disjoint scopes in one parallel group", () => {
    const plan = planFileOwnership([
      claim("t:frontend", ["src/components/booking/**"], "frontend"),
      claim("t:backend", ["src/app/api/bookings/**"], "backend"),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.sequential, false);
    assert.deepEqual(plan.groups[0]!.taskIds, ["t:frontend", "t:backend"]);
    assert.equal(plan.conflicts.length, 0);
  });

  it("keeps fully literal disjoint paths parallel", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/Hero.tsx"]),
      claim("b", ["src/components/Nav.tsx"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.conflicts.length, 0);
  });
});

describe("file ownership — overlapping scopes", () => {
  it("serialises two tasks that declare the same literal path", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/Hero.tsx"]),
      claim("b", ["src/components/Hero.tsx"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 2, "identical paths must not share a group");
    assert.equal(plan.sequential, true);
    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0]!.kind, "exact");
  });

  it("serialises a glob that contains another task's literal path", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/**"]),
      claim("b", ["src/components/ui/Button.tsx"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 2);
    assert.equal(plan.conflicts[0]!.kind, "glob_overlap");
  });

  it("serialises two globs whose literal prefixes nest", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/**"]),
      claim("b", ["src/components/ui/**"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 2);
    assert.equal(plan.conflicts.length, 1);
  });

  it("keeps two globs with disjoint literal prefixes parallel", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/**"]),
      claim("b", ["src/app/api/**"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.conflicts.length, 0);
  });

  it("treats a single-segment wildcard as overlapping its sibling", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/*"]),
      claim("b", ["src/components/Hero.tsx"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 2);
  });

  it("never puts three mutually conflicting tasks in one group", () => {
    const plan = planFileOwnership([
      claim("a", ["src/x.ts"]),
      claim("b", ["src/x.ts"]),
      claim("c", ["src/x.ts"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.groups.length, 3);
    for (const group of plan.groups) assert.equal(group.taskIds.length, 1);
  });
});

describe("file ownership — uncertain ownership defaults to sequential", () => {
  it("refuses a pure wildcard scope", () => {
    const plan = planFileOwnership([claim("a", ["**"])]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.reason, "unknown_ownership");
    assert.equal(plan.conflicts[0]!.kind, "wildcard_scope");
  });

  it("refuses a top-level single wildcard", () => {
    const plan = planFileOwnership([claim("a", ["*"])]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.reason, "unknown_ownership");
  });

  it("refuses a task that declares no scope at all", () => {
    const plan = planFileOwnership([claim("a", [])]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.reason, "unknown_ownership");
    assert.match(plan.conflicts[0]!.detail, /declares no file scope/);
  });

  it("refuses an empty claim set", () => {
    const plan = planFileOwnership([]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.reason, "no_claims");
  });

  it("refuses the whole plan when one task is unbounded", () => {
    const plan = planFileOwnership([
      claim("a", ["src/components/**"]),
      claim("b", []),
    ]);
    assert.equal(plan.ok, false, "one unbounded task must not be silently dropped");
  });
});

describe("file ownership — the pre-launch guard", () => {
  it("passes for disjoint claims", () => {
    const result = assertNoOverlap([
      claim("a", ["src/components/**"]),
      claim("b", ["src/app/api/**"]),
    ]);
    assert.equal(result.ok, true);
  });

  it("fails for an overlap introduced after planning", () => {
    const result = assertNoOverlap([
      claim("a", ["src/components/**"]),
      claim("b", ["src/components/ui/**"]),
    ]);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.conflicts.length, 1);
  });

  it("ignores a task conflicting with itself", () => {
    const result = assertNoOverlap([claim("a", ["src/components/**", "src/components/ui/**"])]);
    assert.equal(result.ok, true);
  });
});

describe("file ownership — surface concurrency", () => {
  it("allows frontend and backend together", () => {
    assert.equal(surfacesMayRunConcurrently("frontend", "backend"), true);
  });

  it("refuses shared against anything", () => {
    assert.equal(surfacesMayRunConcurrently("shared", "frontend"), false);
    assert.equal(surfacesMayRunConcurrently("shared", "backend"), false);
    assert.equal(surfacesMayRunConcurrently("shared", "shared"), false);
  });

  it("refuses a surface against itself", () => {
    assert.equal(surfacesMayRunConcurrently("frontend", "frontend"), false);
  });
});

describe("file ownership — determinism and schema", () => {
  it("produces the same plan for the same input", () => {
    const claims = [
      claim("a", ["src/components/**"]),
      claim("b", ["src/app/api/**"]),
      claim("c", ["src/components/ui/**"]),
    ];
    const first = planFileOwnership(claims);
    const second = planFileOwnership(claims);
    assert.deepEqual(first, second);
  });

  it("stamps the schema version", () => {
    const plan = planFileOwnership([claim("a", ["src/x.ts"])]);
    assert.equal(plan.schemaVersion, OWNERSHIP_SCHEMA_VERSION);
  });

  it("preserves declaration order in the groups", () => {
    const plan = planFileOwnership([
      claim("first", ["src/a/**"]),
      claim("second", ["src/b/**"]),
      claim("third", ["src/c/**"]),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.groups[0]!.taskIds, ["first", "second", "third"]);
  });
});
