import test from "node:test";
import assert from "node:assert/strict";

import {
  SUPPORTED_LANGUAGES,
  LANGUAGE_CODES,
  isSupportedLanguage,
  languageInfo,
} from "../src/lib/intelligence/languages";
import { normalizeIntent, isConversationalAction } from "../src/lib/intelligence/contracts";
import { routeAction } from "../src/lib/intelligence/action-router";
import { planContext, renderContextPlan, retrievalTerms } from "../src/lib/intelligence/context-engine";
import { retrievalMetrics, renderLanguageDirective } from "../src/lib/intelligence/observability";

test("language catalogue has exactly 114 unique language codes", () => {
  assert.equal(SUPPORTED_LANGUAGES.length, 114);
  assert.equal(new Set(LANGUAGE_CODES).size, 114);
  assert.ok(isSupportedLanguage("hi"));
  assert.ok(isSupportedLanguage("AR"));
  assert.equal(isSupportedLanguage("xx"), false);
  assert.equal(languageInfo("ar")?.rtl, true);
});

test("normalizeIntent rejects invalid actions and preserves original input", () => {
  const invalid = normalizeIntent({ action: "GENERATE_EVERYTHING" }, "hello");
  assert.equal(invalid.ok, false);
  const valid = normalizeIntent({
    action: "CLARIFY",
    originalMessage: "ignored",
    language: { detectedCode: "hi", conversationCode: "hi", websiteCode: "en", confidence: 0.9 },
    requirements: ["menu"],
  }, "mujhe website chahiye");
  assert.equal(valid.ok, true);
  if (!valid.ok) return;
  assert.equal(valid.intent.originalMessage, "mujhe website chahiye");
  assert.equal(valid.intent.language.websiteCode, "en");
  assert.equal(isConversationalAction(valid.intent.action), true);
});

test("greetings never route to generation, even with a bad model decision", () => {
  const route = routeAction({
    message: "Hello Mavly!",
    modelIntent: { action: "CREATE_PROJECT", language: { detectedCode: "en" } },
  });
  assert.equal(route.intent.action, "CHAT");
  assert.equal(route.generationAllowed, false);
  assert.equal(route.fallback, true);
  assert.equal(route.reason, "greeting_safety_floor");
});

test("Hinglish greeting is recognized without an English keyword", () => {
  const route = routeAction({ message: "Namaste Mavly, kaise ho?" });
  assert.equal(route.intent.action, "CHAT");
  assert.equal(route.generationAllowed, false);
});

test("model intent with insufficient requirements becomes CLARIFY", () => {
  const route = routeAction({
    message: "I want a restaurant website",
    modelIntent: { action: "CREATE_PROJECT", needsClarification: true, requirements: [] },
  });
  assert.equal(route.intent.action, "CLARIFY");
  assert.equal(route.generationAllowed, false);
});

test("explicit creation still reaches generation", () => {
  const route = routeAction({
    message: "Build a portfolio site with a contact form and three pages",
    modelIntent: {
      action: "CREATE_PROJECT",
      requirements: ["portfolio", "contact form", "three pages"],
      language: { detectedCode: "en", conversationCode: "en", websiteCode: "en" },
    },
  });
  assert.equal(route.intent.action, "CREATE_PROJECT");
  assert.equal(route.generationAllowed, true);
});

test("response language follows the user, website language stays independent", () => {
  const route = routeAction({
    message: "Responde en español pero crea el sitio en inglés",
    modelIntent: {
      action: "CREATE_PROJECT",
      language: { detectedCode: "es", conversationCode: "es", websiteCode: "en", confidence: 0.8 },
    },
  });
  const directive = renderLanguageDirective(route);
  assert.match(directive, /RESPONSE LANGUAGE: es/);
  assert.match(directive, /WEBSITE CONTENT LANGUAGE: en/);
});

test("progressive retrieval selects only relevant files and reports omissions", () => {
  const files = [
    { path: "app/page.tsx", content: "export default function Page() { return <button className='primary'>Hi</button> }" },
    { path: "app/globals.css", content: ".primary { color: red; }" },
    { path: "lib/auth.ts", content: "export function signIn() { return fetch('/api/auth') }" },
    { path: "README.md", content: "A long unrelated readme. ".repeat(200) },
  ];
  const plan = planContext(files, { prompt: "change the primary button color", maxFiles: 2, maxChars: 10_000 });
  assert.ok(plan.selection.length > 0 && plan.selection.length <= 2);
  assert.ok(plan.selection.some((item) => item.path === "app/globals.css"));
  assert.ok(plan.omittedPaths.length >= 1);
  assert.equal(plan.retrievalMetrics.candidateFiles, 4);
  assert.ok(plan.estimatedChars <= 10_000);
  const rendered = renderContextPlan(files, plan);
  assert.match(rendered, /<file path="app\/globals.css"/);
  assert.match(rendered, /<omitted_files/);
});

test("retrieval terms exclude stop words and deduplicate", () => {
  const terms = retrievalTerms({ prompt: "change the dialog dialog color to blue" });
  assert.ok(terms.includes("dialog"));
  assert.ok(terms.includes("blue"));
  assert.equal(terms.filter((term) => term === "dialog").length, 1);
  assert.equal(terms.includes("the"), false);
});

test("retrieval metrics never include message text", () => {
  const plan = planContext([{ path: "a.ts", content: "const a = 1;" }], { prompt: "secret token abc123" });
  const route = routeAction({ message: "secret token abc123" });
  const metrics = retrievalMetrics(plan, route);
  assert.equal(metrics.routingAction, route.intent.action);
  assert.equal(JSON.stringify(metrics).includes("secret token"), false);
});
