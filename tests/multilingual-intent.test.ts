import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyTaskComplexity,
  deriveGenerationIntent,
} from "../src/lib/generation/task-complexity";
import { renderComplexityGuidance } from "../src/lib/generation/complexity-guidance";

/**
 * Problem A regression suite: the deterministic complexity signal must not
 * depend on English word order or on English vocabulary alone, and a signal
 * combination must never narrow a request that contains a larger requirement.
 *
 * ⚠️ These are pure unit tests. They make no provider call and touch no
 * database, so they cannot trigger a real (billable) generation.
 */

test("a Hindi full-stack request is planned as a full-stack change", () => {
  const complexity = classifyTaskComplexity({
    prompt: "मुझे एक वेबसाइट बनाओ जिसमें लॉगिन और डेटाबेस हो",
    hasProject: false,
  });
  assert.equal(complexity.class, "E");
  assert.equal(complexity.guidance.planningPass, true);

  const intent = deriveGenerationIntent(
    {
      prompt: "मुझे एक वेबसाइट बनाओ जिसमें लॉगिन और डेटाबेस हो",
      hasProject: false,
    },
    complexity,
  );
  assert.equal(intent.requiresDatabase, true);
  assert.equal(intent.requiresAuth, true);
  assert.equal(intent.projectType, "webapp");
  assert.equal(intent.mode, "create");
  assert.ok(intent.capabilities.includes("database"));
  assert.ok(intent.capabilities.includes("authentication"));
});

test("a Hinglish request detects its database and login requirements", () => {
  const complexity = classifyTaskComplexity({
    prompt: "meri website ke liye login aur database chahiye",
    hasProject: false,
  });
  assert.equal(complexity.class, "E");

  const intent = deriveGenerationIntent(
    { prompt: "meri website ke liye login aur database chahiye", hasProject: false },
    complexity,
  );
  assert.equal(intent.requiresDatabase, true);
  assert.equal(intent.requiresAuth, true);
  assert.ok(intent.capabilities.includes("multi_page"));
});

test("a Spanish full-stack request is not downgraded for lacking English", () => {
  const prompt = "crea una aplicación full-stack con autenticación y base de datos";
  const complexity = classifyTaskComplexity({ prompt, hasProject: false });
  assert.equal(complexity.class, "E");

  const intent = deriveGenerationIntent({ prompt, hasProject: false }, complexity);
  assert.equal(intent.requiresDatabase, true);
  assert.equal(intent.requiresAuth, true);
  assert.equal(intent.requiresPayments, false);
});

test("a Hindi small edit stays a targeted edit on an existing project", () => {
  const complexity = classifyTaskComplexity({
    prompt: "बटन का रंग नीला कर दो",
    hasProject: true,
  });
  assert.equal(complexity.class, "B");
  assert.equal(complexity.guidance.preferTargetedDiff, true);
});

test("a Spanish small edit stays a targeted edit on an existing project", () => {
  const complexity = classifyTaskComplexity({
    prompt: "cambia el color del botón a azul",
    hasProject: true,
  });
  assert.equal(complexity.class, "B");
});

test("a Hindi build failure is a repair, not a small edit", () => {
  const complexity = classifyTaskComplexity({
    prompt: "बिल्ड फेल हो रहा है, एरर ठीक करो",
    hasProject: true,
  });
  assert.equal(complexity.class, "F");
  assert.equal(complexity.guidance.planningPass, false);

  const intent = deriveGenerationIntent(
    { prompt: "बिल्ड फेल हो रहा है, एरर ठीक करो", hasProject: true },
    complexity,
  );
  assert.ok(intent.capabilities.includes("debugging"));
  assert.equal(intent.mode, "modify");
});

test("a greeting prefix cannot turn a real build request into chat", () => {
  const prompt = "Hi, build me a full-stack app with login and payments";
  const complexity = classifyTaskComplexity({ prompt, hasProject: false });
  assert.notEqual(complexity.class, "A");
  assert.equal(complexity.class, "E");
  assert.equal(complexity.guidance.planningPass, true);

  const intent = deriveGenerationIntent({ prompt, hasProject: false }, complexity);
  assert.equal(intent.requiresPayments, true);
  assert.equal(intent.mode, "create");
});

test("a greeting plus a real edit is not treated as conversation", () => {
  const complexity = classifyTaskComplexity({
    prompt: "thanks, now make the hero bigger",
    hasProject: true,
  });
  assert.notEqual(complexity.class, "A");
  assert.equal(complexity.class, "B");
});

test("a backend requirement widens a matched small edit (one-way ratchet)", () => {
  const complexity = classifyTaskComplexity({
    prompt: "change the button colour and add a PostgreSQL database with user accounts",
    hasProject: true,
  });
  assert.equal(complexity.class, "E");
  assert.match(complexity.reasons[0], /backend\/auth\/data requirement/);
  assert.equal(complexity.guidance.maxFocusFiles, 24);
});

test("an unrecognised language falls back conservatively with low confidence", () => {
  const prompt = "簡単なウェブサイトを作って";
  const complexity = classifyTaskComplexity({ prompt, hasProject: false });
  /** No provider call and no silent shrink: a new project plans at D depth. */
  assert.equal(complexity.class, "D");
  assert.ok(complexity.confidence < 0.5);
  assert.match(renderComplexityGuidance(complexity), /does not recognise/);
});

test("a recognised class does not carry the low-confidence language note", () => {
  const complexity = classifyTaskComplexity({
    prompt: "create a full-stack app with authentication and a database",
    hasProject: false,
  });
  assert.doesNotMatch(renderComplexityGuidance(complexity), /does not recognise/);
});

test("structured intent is deterministic and keeps the A-F class", () => {
  const prompt = "change the button color to blue";
  const complexity = classifyTaskComplexity({ prompt, hasProject: true });
  const first = deriveGenerationIntent({ prompt, hasProject: true }, complexity);
  const second = deriveGenerationIntent({ prompt, hasProject: true }, complexity);
  assert.deepEqual(first, second);
  assert.equal(first.taskClass, complexity.class);
  assert.equal(first.complexity, "simple");
  assert.equal(first.mode, "modify");
  assert.ok(first.confidence >= 0 && first.confidence <= 1);
});

test("conversation mode never claims generated work", () => {
  const complexity = classifyTaskComplexity({
    prompt: "hello",
    hasProject: true,
    action: "CHAT",
  });
  const intent = deriveGenerationIntent(
    { prompt: "hello", hasProject: true, action: "CHAT" },
    complexity,
  );
  assert.equal(intent.mode, "conversation");
  assert.equal(intent.taskClass, "A");
  assert.deepEqual(intent.capabilities, []);
});
