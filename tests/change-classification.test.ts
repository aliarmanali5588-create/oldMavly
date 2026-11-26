/**
 * ═══ ISSUE C — INTENT-BASED CHANGE CLASSIFICATION ═══════════════════════════
 *
 * The classifier must pick the SMALLEST CORRECT scope, not the smallest possible
 * one, and it must never let the project's size or the prompt's length decide.
 *
 * Two defects motivated this suite:
 *
 *   · a feature noun was treated as a size, so "change the login button color"
 *     matched the old `login` major term and became a FULL project generation;
 *   · prompt length decided the answer whenever no vocabulary matched — short
 *     meant visual, long meant multi-file — which is not evidence about scope.
 *
 * Every case here is deterministic and pure: no provider call, no database.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CHANGE_SCOPE_FILE_LIMITS,
  classifyChange,
  classifyChangeScope,
  type ChangeScope,
} from "../src/lib/project-rules/scope";

/** Project sizes the brief asks about, including "more than 60". */
const SIZES = [3, 12, 20, 35, 60, 95] as const;

function scopeOf(prompt: string, existingFileCount = 20): ChangeScope {
  return classifyChangeScope({ mode: "update", prompt, existingFileCount }).scope;
}

// ── The four categories ─────────────────────────────────────────────────────

test("small visual and text edits are visual at every project size", () => {
  const prompts = [
    "change the primary button color to teal",
    "update the heading text to Welcome home",
    "reduce the spacing between the cards",
    "make the border radius softer",
  ];
  for (const size of SIZES) {
    for (const prompt of prompts) {
      const classification = classifyChangeScope({
        mode: "update",
        prompt,
        existingFileCount: size,
      });
      assert.equal(classification.scope, "visual", `${size}: ${prompt}`);
      assert.equal(classification.changeClass, "simple", `${size}: ${prompt}`);
      assert.equal(classification.confidence, "high", `${size}: ${prompt}`);
      assert.ok(classification.reason.length > 0);
    }
  }
});

test("a component change is component at every project size", () => {
  for (const size of SIZES) {
    assert.equal(scopeOf("add a testimonials section with three cards", size), "component");
    assert.equal(scopeOf("change the navigation layout", size), "component");
    assert.equal(scopeOf("make the pricing page responsive on mobile", size), "component");
  }
});

test("a multi-file change is multi-file, not full", () => {
  for (const size of SIZES) {
    assert.equal(
      scopeOf("add a pricing page and link it in the navigation", size),
      "multi_file",
    );
  }
});

test("genuinely broad requests stay full", () => {
  for (const size of SIZES) {
    assert.equal(scopeOf("redesign the whole site", size), "full");
    assert.equal(scopeOf("rebuild the app from scratch with a new structure", size), "full");
    assert.equal(scopeOf("this is a migration to a new architecture", size), "full");
  }
  assert.equal(
    classifyChangeScope({ mode: "create", prompt: "build me a landing page", existingFileCount: 0 })
      .scope,
    "full",
  );
});

// ── The two fixed defects ───────────────────────────────────────────────────

test("a feature noun is not a size: mentioning login is not building login", () => {
  const mentions = [
    "change the login button color to teal",
    "update the payment badge copy",
    "make the database icon smaller",
    "adjust the checkout page font",
  ];
  for (const prompt of mentions) {
    assert.equal(scopeOf(prompt), "visual", prompt);
  }
});

test("introducing a feature is still a full change", () => {
  for (const prompt of [
    "add login with email and password",
    "integrate razorpay payments",
    "set up a supabase database for orders",
    "implement multi-tenant roles and permissions",
  ]) {
    assert.equal(scopeOf(prompt), "full", prompt);
  }
});

test("prompt length no longer decides the scope, in either direction", () => {
  /** A LONG request that renames one label is still a visual edit. */
  const longButTiny = `${"context ".repeat(60)}renaming the savings label to Offers on the pricing card`;
  assert.equal(longButTiny.length > 400, true);
  assert.equal(scopeOf(longButTiny), "visual");

  /** A SHORT request that reworks everything is still broad. */
  assert.equal(scopeOf("dark mode everywhere"), "multi_file");
  assert.equal(scopeOf("redesign everything"), "full");
});

test("a restructure aimed at one element is coordinated, not a rebuild", () => {
  assert.equal(scopeOf("redesign the hero"), "multi_file");
  assert.equal(scopeOf("rewrite the footer component"), "multi_file");
  /** The same verb with a broad target is the real thing. */
  assert.equal(scopeOf("redesign the site"), "full");
  assert.equal(scopeOf("rewrite the whole project"), "full");
});

// ── Whole-surface changes ───────────────────────────────────────────────────

test("whole-surface language is multi-file, not one component and not a rebuild", () => {
  for (const prompt of [
    "make the whole site dark mode",
    "apply the new brand color everywhere",
    "change the global theme",
    "update all pages to use the new header",
  ]) {
    assert.equal(scopeOf(prompt), "multi_file", prompt);
  }
});

// ── Low confidence broadens instead of guessing ─────────────────────────────

test("an unrecognised request is component with low confidence", () => {
  const classification = classifyChangeScope({
    mode: "update",
    prompt: "the hero looks broken on mobile, fix it",
    existingFileCount: 60,
  });
  assert.equal(classification.scope, "component");
  assert.equal(classification.changeClass, "medium");
  assert.equal(classification.confidence, "low");
  assert.match(classification.reason, /broaden/i);
  assert.deepEqual(classification.signals, ["low_confidence"]);
});

test("an ambiguous request is never classified as visual", () => {
  for (const prompt of [
    "make it feel more premium",
    "this isn't right, please sort it out",
    "can you look at the thing we discussed",
  ]) {
    const classification = classifyChangeScope({
      mode: "update",
      prompt,
      existingFileCount: 12,
    });
    assert.notEqual(classification.scope, "visual", prompt);
    assert.equal(classification.confidence, "low", prompt);
  }
});

// ── Hinglish and Hindi wording ─────────────────────────────────────────────

test("Hinglish wording maps to the same scopes as its English equivalent", () => {
  assert.equal(scopeOf("button ka rang badlo"), "visual");
  assert.equal(scopeOf("heading ka text update karo"), "visual");
  assert.equal(scopeOf("naya page banao pricing ka"), "component");
  assert.equal(scopeOf("poore site ka rang badlo"), "multi_file");
});

// ── Negative cases ─────────────────────────────────────────────────────────

test("a small change never selects a broad scope, however large the project", () => {
  for (const size of [35, 60, 95]) {
    const classification = classifyChangeScope({
      mode: "update",
      prompt: "change the button color",
      existingFileCount: size,
    });
    assert.equal(classification.scope, "visual");
    assert.equal(classification.changeClass, "simple");
  }
});

test("a genuinely broad request is never limited to one component", () => {
  for (const prompt of ["redesign the whole site", "rewrite the app from scratch"]) {
    const classification = classifyChangeScope({
      mode: "update",
      prompt,
      existingFileCount: 3,
    });
    assert.equal(classification.scope, "full");
  }
});

test("explicit broad authorization is full even in a tiny project", () => {
  assert.equal(scopeOf("you may change whatever the project needs", 3), "full");
});

// ── The scopes and their caps agree ────────────────────────────────────────

test("every scope has a distinct, increasing file ceiling", () => {
  assert.deepEqual(
    [
      CHANGE_SCOPE_FILE_LIMITS.visual,
      CHANGE_SCOPE_FILE_LIMITS.component,
      CHANGE_SCOPE_FILE_LIMITS.multi_file,
      CHANGE_SCOPE_FILE_LIMITS.full,
    ],
    [8, 12, 24, 80],
  );
});

test("classifyChange agrees with classifyChangeScope at every size", () => {
  const prompts = [
    "change the button color",
    "add a testimonials section",
    "add a pricing page and link it in the navigation",
    "redesign the whole site",
    "make it feel more premium",
  ];
  for (const size of SIZES) {
    for (const prompt of prompts) {
      assert.equal(
        classifyChange({ mode: "update", prompt, existingFileCount: size }),
        classifyChangeScope({ mode: "update", prompt, existingFileCount: size }).changeClass,
        `${size}: ${prompt}`,
      );
    }
  }
});
