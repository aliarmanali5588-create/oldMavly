import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CHANGE_SCOPE_FILE_LIMITS,
  classifyChange,
  classifyChangeScope,
  validateWebsiteScope,
} from "../src/lib/project-rules/scope";
import {
  SMALL_PROJECT_FILE_LIMIT,
  selectBatchContext,
  selectIncrementalCandidates,
  summarizeProject,
} from "../src/lib/ai/project-context";

/**
 * The editing engine chooses a scope from the REQUEST, and a file selection from
 * the project's real dependencies. These tests prove the decisions that matter:
 *
 *   · a small edit in a mature project stays small;
 *   · a broad request is never silently narrowed to a visual tweak;
 *   · a shared component brings its dependents, and unrelated files stay out;
 *   · a batch never loses the file it was asked to write.
 *
 * Nothing here touches a database, a provider or a file system.
 */

function files(count: number, prefix = "app/blog/post"): Array<{ path: string; content: string }> {
  const list: Array<{ path: string; content: string }> = [
    { path: "package.json", content: '{"dependencies":{"next":"16.0.0"}}' },
    { path: "app/layout.tsx", content: "export default function Layout() { return null; }" },
    { path: "app/page.tsx", content: "export default function Page() { return null; }" },
    { path: "app/globals.css", content: "body { margin: 0; }" },
  ];
  for (let index = list.length; index < count; index += 1) {
    list.push({
      path: `${prefix}-${index}.tsx`,
      content: `export default function Post${index}() { return null; }`,
    });
  }
  return list;
}

// ── Change scope classification ─────────────────────────────────────────────

test("a small visual edit stays small in small, medium and mature projects", () => {
  for (const existingFileCount of [3, 20, 60]) {
    const result = classifyChangeScope({
      mode: "update",
      prompt: "change the primary button color to teal",
      existingFileCount,
    });
    assert.equal(result.scope, "visual");
    assert.equal(result.changeClass, "simple");
  }
});

test("a component request is a component change, not a full regeneration", () => {
  const result = classifyChangeScope({
    mode: "update",
    prompt: "add a testimonials section with three cards",
    existingFileCount: 48,
  });
  assert.equal(result.scope, "component");
  assert.equal(result.changeClass, "medium");
});

test("a coordinated structural request becomes a multi-file change", () => {
  const page = classifyChangeScope({
    mode: "update",
    prompt: "add a pricing page and link it in the navigation",
    existingFileCount: 22,
  });
  assert.equal(page.scope, "multi_file");
  assert.equal(page.changeClass, "medium");

  const twoTerms = classifyChangeScope({
    mode: "update",
    prompt: "add a section to the dashboard and extend the API endpoint",
    existingFileCount: 12,
  });
  assert.equal(twoTerms.scope, "full"); // three structural signals is a restructure
});

test("create, redesign and broad authorization are full changes", () => {
  assert.equal(
    classifyChangeScope({ mode: "create", prompt: "a landing page", existingFileCount: 0 }).scope,
    "full",
  );
  assert.equal(
    classifyChangeScope({
      mode: "update",
      prompt: "redesign the whole marketing site",
      existingFileCount: 5,
    }).scope,
    "full",
  );
  assert.equal(
    classifyChangeScope({
      mode: "update",
      prompt: "authorize a full refactor of the component tree",
      existingFileCount: 9,
    }).scope,
    "full",
  );
});

test("an ambiguous update is never classified as simple", () => {
  /**
   * Long enough to be more than a one-line request, short enough not to claim a
   * restructure, and deliberately free of any structural or visual vocabulary.
   */
  const ambiguous = "Please make the thing we discussed earlier feel more like the reference material the team shared last week ".repeat(4).trim();
  assert.ok(ambiguous.length > 280 && ambiguous.length < 700);
  const result = classifyChangeScope({
    mode: "update",
    prompt: ambiguous,
    existingFileCount: 6,
  });
  assert.equal(result.changeClass, "medium");
  assert.notEqual(result.scope, "visual");
});

test("classifyChange keeps its published contract", () => {
  assert.equal(
    classifyChange({ mode: "create", prompt: "anything", existingFileCount: 0 }),
    "major",
  );
  assert.equal(
    classifyChange({
      mode: "update",
      prompt: "change the heading text",
      existingFileCount: 40,
    }),
    "simple",
  );
});

// ── Scope caps ──────────────────────────────────────────────────────────────

const requiredPaths = ["app/layout.tsx", "app/page.tsx", "app/globals.css"];

test("the scope ceiling follows the change, not the project size", () => {
  const planned = Array.from({ length: 9 }, (_, index) => `components/block-${index}.tsx`);

  const visual = validateWebsiteScope({
    mode: "update",
    prompt: "change the button color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: planned,
    deletedPaths: [],
    existingPaths: [],
    requiredPaths,
  });
  assert.equal(visual.ok, false);
  assert.equal(visual.ok === false && visual.violations[0].code, "scope_too_large");
  assert.equal(CHANGE_SCOPE_FILE_LIMITS.visual, 8);

  const component = validateWebsiteScope({
    mode: "update",
    prompt: "add a testimonials section",
    changeClass: "medium",
    changeScope: "component",
    plannedPaths: planned,
    deletedPaths: [],
    existingPaths: [],
    requiredPaths,
  });
  assert.equal(component.ok, true);

  const full = validateWebsiteScope({
    mode: "update",
    prompt: "redesign the whole site",
    changeClass: "major",
    changeScope: "full",
    plannedPaths: planned,
    deletedPaths: [],
    existingPaths: [],
    requiredPaths,
  });
  assert.equal(full.ok, true);
});

test("a visual change still may not silently edit protected API/session files", () => {
  const result = validateWebsiteScope({
    mode: "update",
    prompt: "nudge the spacing",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["app/api/orders/route.ts"],
    deletedPaths: [],
    existingPaths: ["app/api/orders/route.ts"],
    requiredPaths,
  });
  assert.equal(result.ok, false);
  assert.equal(
    result.ok === false && result.violations.some((v) => v.code === "protected_file_edit"),
    true,
  );
});

test("an unrequested deletion is still refused", () => {
  const result = validateWebsiteScope({
    mode: "update",
    prompt: "change the button color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: [],
    deletedPaths: ["app/about/page.tsx"],
    existingPaths: ["app/about/page.tsx"],
    requiredPaths,
  });
  assert.equal(result.ok, false);
  assert.equal(
    result.ok === false && result.violations.some((v) => v.code === "unrelated_delete"),
    true,
  );
});

// ── Incremental file selection ──────────────────────────────────────────────

const DEPENDENT_PROJECT = [
  { path: "package.json", content: '{"dependencies":{"next":"16.0.0"}}' },
  { path: "app/layout.tsx", content: 'import { Hero } from "@/components/Hero";\nexport default function Layout() { return <Hero />; }' },
  { path: "app/page.tsx", content: 'import { Hero } from "@/components/Hero";\nexport default function Page() { return <Hero />; }' },
  { path: "app/pricing/page.tsx", content: 'import { Card } from "@/components/Card";\nexport default function Page() { return <Card />; }' },
  { path: "app/globals.css", content: "body { margin: 0; }" },
  { path: "components/Hero.tsx", content: "export function Hero() { return null; }" },
  { path: "components/Card.tsx", content: "export function Card() { return null; }" },
  { path: "components/Footer.tsx", content: "export function Footer() { return null; }" },
  { path: "lib/utils.ts", content: "export const cn = (value: string) => value;" },
];

test("an update focuses on the named component and its dependents only", () => {
  const candidates = selectIncrementalCandidates({
    files: DEPENDENT_PROJECT,
    prompt: "change the Hero heading",
  });
  assert.equal(candidates.broadened, false);
  assert.ok(candidates.paths.includes("components/Hero.tsx"));
  assert.ok(candidates.paths.includes("app/page.tsx"));
  assert.ok(!candidates.paths.includes("components/Footer.tsx"));
  assert.ok(!candidates.paths.includes("lib/utils.ts"));
});

test("an ambiguous update broadens instead of guessing one file", () => {
  const candidates = selectIncrementalCandidates({
    files: DEPENDENT_PROJECT,
    prompt: "make it better somehow",
  });
  assert.equal(candidates.broadened, true);
  assert.ok(candidates.paths.length >= 3);
});

// ── Per-batch context ───────────────────────────────────────────────────────

test("a small project keeps its complete context", () => {
  const small = files(SMALL_PROJECT_FILE_LIMIT);
  const context = selectBatchContext({
    files: small,
    requestedPaths: ["app/page.tsx"],
    maxChars: 60_000,
  });
  assert.equal(context.files.length, small.length);
  assert.deepEqual(context.omittedPaths, []);
  assert.equal(context.broadened, false);
});

test("a large project sends only relevant files and names the rest", () => {
  const large = files(30);
  const context = selectBatchContext({
    files: large,
    requestedPaths: ["app/page.tsx"],
    maxChars: 60_000,
  });
  const sent = context.files.map((file) => file.path);
  assert.ok(sent.includes("app/page.tsx"));
  assert.ok(sent.includes("app/layout.tsx"));
  assert.ok(sent.includes("package.json"));
  assert.ok(context.omittedPaths.length > 0);
  assert.ok(context.omittedPaths.includes("app/blog/post-10.tsx"));
  assert.ok(!sent.includes("app/blog/post-10.tsx"));
});

test("the requested file is never dropped for surrounding context", () => {
  const large = files(20);
  const huge = large.map((file) =>
    file.path === "app/blog/post-5.tsx"
      ? { ...file, content: `export const big = ${JSON.stringify("x".repeat(2_000))};` }
      : file,
  );
  const context = selectBatchContext({
    files: huge,
    requestedPaths: ["app/blog/post-5.tsx"],
    maxChars: 1_500,
  });
  assert.deepEqual(context.files.map((file) => file.path)[0], "app/blog/post-5.tsx");
});

test("a changed shared component brings the page that consumes it", () => {
  const context = selectBatchContext({
    files: DEPENDENT_PROJECT,
    requestedPaths: ["components/Card.tsx"],
    maxChars: 60_000,
  });
  // Nine files is at or below the small-project limit, so the whole project is
  // sent unchanged; the closure is what matters for a project above that limit.
  assert.ok(context.files.some((file) => file.path === "components/Card.tsx"));
  assert.equal(context.omittedPaths.length, 0);

  const bigger = [
    ...files(14),
    { path: "components/Card.tsx", content: "export function Card() { return null; }" },
    {
      path: "app/pricing/page.tsx",
      content: 'import { Card } from "@/components/Card";\nexport default function Page() { return <Card />; }',
    },
  ];
  const trimmed = selectBatchContext({
    files: bigger,
    requestedPaths: ["components/Card.tsx"],
    maxChars: 60_000,
  });
  const sent = trimmed.files.map((file) => file.path);
  assert.ok(sent.includes("components/Card.tsx"));
  assert.ok(sent.includes("app/pricing/page.tsx"));
});

// ── Stable project summary ──────────────────────────────────────────────────

test("the project summary is derived from the current source and keyed by it", () => {
  const project = files(6);
  const first = summarizeProject(project);
  assert.match(first.summary, /Next\.js/);
  assert.equal(first.sourceHash.length, 64);

  const same = summarizeProject(project);
  assert.equal(same.sourceHash, first.sourceHash);

  const edited = summarizeProject(
    project.map((file) =>
      file.path === "app/page.tsx" ? { ...file, content: "export default function Page() { return 1; }" } : file,
    ),
  );
  assert.notEqual(edited.sourceHash, first.sourceHash);
});
