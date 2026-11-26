import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { routeInitialMessage } from "../src/lib/workspace/initial-route";
import {
  workspacePresentation,
  showsConversationAmbient,
  showsGenerationAnimation,
} from "../src/lib/workspace/presentation";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("dashboard greeting routes to a conversation without a project", () => {
  for (const message of [
    "Hello Mavly!", "Hola, ¿cómo estás?", "Hii, kya chal raha hai?",
    "Bonjour, comment allez-vous?", "こんにちは、元気ですか？", "مرحبا", "What can you do?",
  ]) {
    const decision = routeInitialMessage(message, "en");
    assert.equal(decision.kind, "conversation", message);
  }
});

test("real build requests still route to the project pipeline", () => {
  for (const message of [
    "Build an ecommerce website.",
    "Mujhe ek restaurant website chahiye.",
    "Add a hero image to the homepage.",
  ]) {
    const decision = routeInitialMessage(message, "en");
    assert.equal(decision.kind, "project", message);
  }
});

test("workspace presentation states are mutually exclusive and never start generation", () => {
  const conversation = workspacePresentation({
    projectId: null, isBuilding: false, isInitialBuild: false, hasPreview: false, hasError: false,
  });
  assert.equal(conversation, "CONVERSATION_ONLY");
  assert.equal(showsConversationAmbient(conversation), true);
  assert.equal(showsGenerationAnimation(conversation), false);

  const generating = workspacePresentation({
    projectId: "p", isBuilding: true, isInitialBuild: true, hasPreview: false, hasError: false,
  });
  assert.equal(generating, "GENERATION_IN_PROGRESS");
  assert.equal(showsConversationAmbient(generating), false);
  assert.equal(showsGenerationAnimation(generating), true);

  const editing = workspacePresentation({
    projectId: "p", isBuilding: true, isInitialBuild: false, hasPreview: true, hasError: false,
  });
  assert.equal(editing, "PROJECT_EDIT_IN_PROGRESS");

  const preview = workspacePresentation({
    projectId: "p", isBuilding: false, isInitialBuild: false, hasPreview: true, hasError: false,
  });
  assert.equal(preview, "PROJECT_PREVIEW");
  assert.equal(showsConversationAmbient(preview), false);

  const error = workspacePresentation({
    projectId: "p", isBuilding: false, isInitialBuild: false, hasPreview: false, hasError: true,
  });
  assert.equal(error, "ERROR_RECOVERY");
});

test("conversation RLS fix sends the verified server-side owner and never trusts the browser", () => {
  const store = read("src/lib/conversations/store.ts");
  const route = read("src/app/api/conversations/route.ts");
  assert.match(store, /user_id: ownerUserId/);
  assert.match(route, /createConversation\([^)]*auth\.team\.userId/);
  assert.doesNotMatch(route, /body\.user_id/);
  const migration = read("supabase/migrations/78_conversation_sessions.sql");
  assert.match(migration, /with check \(\(select auth\.uid\(\)\) = user_id\)/);
  assert.doesNotMatch(migration, /with check \(true\)/);
});

test("standalone chat page is retired and the navbar link is gone", () => {
  const page = read("src/app/chat/page.tsx");
  assert.match(page, /permanentRedirect\("\/dashboard"\)/);
  assert.doesNotMatch(page, /ConversationWorkspace/);
  const dashboard = read("src/components/builder/BuilderDashboard.tsx");
  assert.doesNotMatch(dashboard, /href="\/chat"/);
});

test("conversation ambient is isolated from the generation animation", () => {
  const ambient = read("src/components/conversations/ConversationAmbient.tsx");
  assert.doesNotMatch(ambient, /import .*GenerationCanvas/);
  assert.doesNotMatch(ambient, /<GenerationCanvas/);
  assert.doesNotMatch(ambient, /progressbar|aria-valuenow/);
  assert.match(ambient, /useReducedMotionSafe/);
  const generation = read("src/components/workspace/generation/GenerationCanvas.tsx");
  assert.match(generation, /generation-canvas/);
});

test("project conversation endpoint never dispatches generation or reserves credits", () => {
  const route = read("src/app/api/projects/[projectId]/conversation/route.ts");
  assert.match(route, /generationDispatched: false/);
  assert.match(route, /creditsReserved: false/);
  assert.match(route, /checkProjectAccess\(auth\.team, projectId\)/);
  assert.doesNotMatch(route, /startAgentResponse|reserveCredits/);
});
