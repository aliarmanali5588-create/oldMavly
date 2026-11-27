import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const ambient = read("src/components/conversations/ConversationAmbient.tsx");
const chatPanel = read("src/components/workspace/ChatPanel.tsx");
const projectPage = read("src/app/project/[projectId]/page.tsx");
const conversationPage = read("src/app/conversation/[conversationId]/page.tsx");
const css = read("src/app/globals.css");

test("preview empty state is centered in its own content layer", () => {
  assert.match(ambient, /conversation-ambient-caption absolute inset-0 flex flex-col items-center justify-center/);
  assert.doesNotMatch(ambient, /conversation-ambient-caption[^>]*bottom-6/);
  assert.match(ambient, /px-4 text-center/);
  assert.match(ambient, /Your preview will appear here\./);
  assert.match(ambient, /Create a project to see it come to life\./);
});

test("centering reference is the preview panel, not the browser window", () => {
  assert.match(ambient, /className="conversation-ambient absolute inset-0/);
  assert.match(conversationPage, /preview-slide-panel relative min-w-0/);
  assert.match(conversationPage, /<ConversationAmbient \/>/);
  assert.doesNotMatch(ambient, /100vh|100dvh|fixed/);
});

test("mobile caption keeps centering and bounded width", () => {
  assert.match(css, /@media \(max-width: 640px\) \{\s*\.conversation-ambient-caption \{ padding: 0 1\.5rem; \}/);
  assert.doesNotMatch(css, /\.conversation-ambient-caption \{ bottom: 4rem/);
  assert.match(css, /\.conversation-ambient-caption \{[\s\S]*?max-width: 22rem/);
});

test("chat panel has stable flex layout: scroll region flexes, composer shrinks only", () => {
  assert.match(chatPanel, /className="flex flex-col h-full min-h-0 bg-inherit"/);
  assert.match(chatPanel, /ref=\{scrollRef\} className="flex-1 min-h-0 overflow-y-auto/);
  assert.match(chatPanel, /className="shrink-0 px-3 pb-3 pt-2"/);
});

test("execution activity is no longer a sibling below the ChatPanel", () => {
  assert.doesNotMatch(projectPage, /<\/ChatPanel>[\s\S]{0,400}AgentActivityTimeline/);
  assert.doesNotMatch(projectPage, /shrink-0 max-h-\[32%\] overflow-y-auto border-t/);
});

test("execution activity is passed into the file panel slot", () => {
  assert.match(projectPage, /filePanelActivitySlot:/);
  assert.match(projectPage, /<AgentActivityTimeline runId=\{\(runProgress\?\.runId \?\? retainedRunId\)!\} \/>/);
  assert.match(chatPanel, /filePanelActivitySlot\?: React\.ReactNode/);
  assert.match(chatPanel, /activitySlot={filePanelActivitySlot}/);
});

test("activity slot renders inside the message scroll region, in the file panel", () => {
  const scrollStart = chatPanel.indexOf('ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto');
  const slot = chatPanel.indexOf("activitySlot={filePanelActivitySlot}");
  const scrollEnd = chatPanel.indexOf("className=\"shrink-0 px-3 pb-3 pt-2\"");
  assert.ok(scrollStart >= 0 && slot > scrollStart && scrollEnd > slot, "activity must be inside the scroll region, above the composer");
  const stream = read("src/components/workspace/generation/ThinkingStream.tsx");
  const fileListEnd = stream.indexOf("</AnimatePresence>");
  assert.ok(fileListEnd >= 0 && stream.indexOf("{activitySlot && (") > fileListEnd, "activity must be below the file list inside the same panel");
});

test("activity list is bounded so events cannot grow the chat panel", () => {
  assert.match(css, /\.chat-generation-activity \{[\s\S]*?max-height: 14rem[\s\S]*?overflow-y: auto/);
  assert.match(css, /overscroll-behavior: contain/);
});

test("generation animation and thinking stream remain untouched", () => {
  assert.match(chatPanel, /isBuilding && \([\s\S]{0,300}ThinkingStream/);
  assert.match(chatPanel, /GenerationReceipt/);
  assert.match(conversationPage, /<ChatThinking/);
});

test("no backend, persistence, credit or provider logic changed in these files", () => {
  for (const source of [ambient, chatPanel, projectPage, conversationPage]) {
    assert.doesNotMatch(source, /create_conversation_with_first_message|append_conversation_message|reserveCredit|OPENROUTER_API_KEY/);
  }
});
