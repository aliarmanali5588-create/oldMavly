import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { activityMessage, activityDirection, missingActivityKeys } from "../src/lib/agent-activity/messages";
import { SUPPORTED_LANGUAGES } from "../src/lib/intelligence/languages";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const page = read("src/app/conversation/[conversationId]/page.tsx");
const chatPanel = read("src/components/workspace/ChatPanel.tsx");
const ambient = read("src/components/conversations/ConversationAmbient.tsx");
const thinking = read("src/components/conversations/ChatThinking.tsx");
const css = read("src/app/globals.css");

test("user bubble is inserted before the persistence request", () => {
  const insert = page.indexOf("setPendingUser({ clientMessageId, message: text, state: \"queued\", error: null })");
  const request = page.indexOf('`/api/conversations/${conversationId}/messages`');
  assert.ok(insert >= 0, "optimistic insert missing");
  assert.ok(request > insert, "user bubble must be inserted before the fetch");
  assert.match(page, /setPendingUser\(\(current\) => current \? \{ \.\.\.current, state: "persisting_user_message" \} : current\)/);
});

test("optimistic message is reconciled by clientMessageId, not array position", () => {
  assert.match(page, /message\.clientMessageId !== pendingUser\.clientMessageId/);
  assert.match(page, /id: `pending-\$\{pendingUser\.clientMessageId\}`/);
  assert.match(page, /clientMessageId: pendingUser\.clientMessageId/);
  assert.match(page, /return \[\.\.\.canonical, optimistic\]/);
});

test("failed persistence keeps the bubble and retries with the same idempotency key", () => {
  assert.match(page, /state: "failed", error:/);
  assert.match(page, /void send\(pendingUser\.message, pendingUser\.clientMessageId\)/);
  assert.match(page, /Retry sending/);
});

test("stale history fetches cannot erase pending local state", () => {
  assert.match(page, /const generation = \+\+loadGenerationRef\.current/);
  assert.match(page, /if \(generation !== loadGenerationRef\.current\) return/);
});

test("in-chat thinking uses the ChatPanel activity slot, not the preview panel", () => {
  assert.match(chatPanel, /activitySlot\?: React\.ReactNode/);
  assert.match(chatPanel, /\{activitySlot\}/);
  assert.match(page, /activitySlot=\{turnState \?/);
  assert.match(page, /<ChatThinking/);
  assert.doesNotMatch(page, /<ChatThinking[\s\S]{0,400}ConversationAmbient/);
});

test("thinking states are explicit and no timer advances a stage", () => {
  for (const state of [
    "queued", "persisting_user_message", "understanding_request", "resolving_intent",
    "preparing_response", "waiting_for_model", "streaming_response",
    "persisting_assistant_message", "completed", "failed", "cancelled",
  ]) {
    assert.ok(thinking.includes(`| "${state}"`), state);
  }
  assert.doesNotMatch(thinking, /setTimeout|setInterval|Date\.now/);
  assert.doesNotMatch(page, /setTimeout\(\(\) => setTurnState/);
});

test("thinking labels come from the existing 114-language table with RTL direction", () => {
  assert.match(thinking, /activityMessage\(key, language\)/);
  assert.match(thinking, /activityDirection\(label\.usedLanguage\)/);
  assert.match(thinking, /dir=\{direction\}/);
  assert.equal(SUPPORTED_LANGUAGES.length, 114);
  assert.deepEqual(missingActivityKeys(), []);
  for (const language of ["en", "hi", "es", "ar", "ur"]) {
    assert.ok(activityMessage("provider_request_started", language).text.length > 0, language);
  }
  assert.equal(activityDirection("ar"), "rtl");
  assert.equal(activityDirection("ur"), "rtl");
  assert.equal(activityDirection("hi"), "ltr");
});

test("no second model call is introduced for animation", () => {
  const code = page.split("\n").filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//")).join("\n");
  const calls = code.match(/respondConversationally\(|chatCompletion\(|understandAndRoute\(/g) ?? [];
  assert.deepEqual(calls, []);
  assert.match(page, /await api</);
});

test("the reply is only shown after the server confirms persistence", () => {
  const resultCheck = page.indexOf("if (!result.ok || !result.data)");
  const streamText = page.indexOf("setStreamText(result.data.message?.message ?? \"\")");
  assert.ok(resultCheck >= 0 && streamText > resultCheck);
  assert.match(page, /setTurnState\("persisting_assistant_message"\)/);
});

test("preview empty state uses the new concise copy and has a bounded width", () => {
  assert.match(ambient, /Your preview will appear here\./);
  assert.match(ambient, /Create a project to see it come to life\./);
  assert.doesNotMatch(ambient, /Mavly is here\. Tell me what you have in mind\./);
  assert.match(css, /\.conversation-ambient-caption \{[\s\S]*?max-width: 22rem/);
});

test("expand control changes the actual workspace layout and exposes pressed state", () => {
  assert.match(page, /onClick=\{\(\) => setExpanded\(\(value\) => !value\)\}/);
  assert.match(page, /aria-pressed=\{expanded\}/);
  assert.match(page, /expanded \? "w-full"/);
  assert.match(page, /expanded \? "hidden"/);
  assert.match(page, /transition-\[width\] duration-200/);
});

test("only one panel-layout control remains; the slide control was removed", () => {
  assert.doesNotMatch(page, /setPanelSlid|panelSlid/);
  const layoutButtons = page.match(/aria-label=\{expanded \?|aria-label=\{panelSlid \?/g) ?? [];
  assert.equal(layoutButtons.length, 1);
  assert.match(page, /aria-label=\{expanded \? "Restore split workspace layout" : "Expand chat workspace"\}/);
});

test("thinking animation is restrained and respects reduced motion", () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.chat-thinking-dot \{ animation: none !important/);
  assert.match(thinking, /data-motion=\{reducedMotion \? "still" : "active"\}/);
  assert.match(thinking, /role="status"/);
  assert.match(thinking, /aria-live="polite"/);
});

test("generation animation is untouched", () => {
  assert.match(chatPanel, /isBuilding && \([\s\S]{0,300}ThinkingStream/);
  assert.match(page, /isBuilding=\{false\}/);
});
