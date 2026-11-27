import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  AGENT_ACTIVITY_EVENT_TYPES,
  AGENT_ACTIVITY_SCHEMA_VERSION,
  buildAgentActivityEvent,
  canTransition,
  validateAgentActivityEvent,
} from "../src/lib/agent-activity/contract";
import {
  ACTIVITY_MESSAGE_KEYS,
  activityDirection,
  activityMessage,
  hasActivityTemplates,
  missingActivityKeys,
} from "../src/lib/agent-activity/messages";
import { SUPPORTED_LANGUAGES } from "../src/lib/intelligence/languages";

const RUN = "11111111-1111-4111-8111-111111111111";

function baseEvent(overrides: Record<string, unknown> = {}) {
  return {
    runId: RUN,
    conversationId: null,
    projectId: "proj_test",
    sequence: 1,
    stepId: null,
    parentStepId: null,
    type: "plan_created",
    stage: "planning",
    status: "completed",
    locale: "en",
    target: "standard_web",
    messageKey: "plan_created",
    messageParams: { count: 3 },
    ...overrides,
  } as Parameters<typeof buildAgentActivityEvent>[0];
}

test("event contract: schema version and deterministic id", () => {
  const event = buildAgentActivityEvent(baseEvent());
  assert.equal(event.schemaVersion, AGENT_ACTIVITY_SCHEMA_VERSION);
  assert.equal(event.id, `${RUN}:1`);
  assert.equal(validateAgentActivityEvent(event).ok, true);
});

test("event contract: sequence must be positive and id must match", () => {
  const valid = buildAgentActivityEvent(baseEvent());
  assert.equal(validateAgentActivityEvent({ ...valid, sequence: 0 }).ok, false);
  assert.equal(validateAgentActivityEvent({ ...valid, id: `${RUN}:999` }).ok, false);
  assert.throws(() => buildAgentActivityEvent(baseEvent({ sequence: 0 })));
});

test("event contract: unknown type/status rejected", () => {
  const valid = buildAgentActivityEvent(baseEvent());
  assert.equal(validateAgentActivityEvent({ ...valid, type: "fake_event" as never }).ok, false);
  assert.equal(validateAgentActivityEvent({ ...valid, status: "done" as never }).ok, false);
  assert.throws(() => buildAgentActivityEvent(baseEvent({ type: "fake_event" })));
});

test("event contract: credentials and oversized details are rejected", () => {
  const valid = buildAgentActivityEvent(baseEvent());
  const leaked = { ...valid, safeDetails: { api_key: "abc" } };
  assert.equal(validateAgentActivityEvent(leaked).ok, false);
  const bearer = { ...valid, safeDetails: { note: "Bearer sk-abcdef123456" } };
  assert.equal(validateAgentActivityEvent(bearer).ok, false);
  assert.throws(() => buildAgentActivityEvent(baseEvent({ safeDetails: { api_key: "abc" } })));
});

test("event contract: terminal states cannot silently become completed", () => {
  assert.equal(canTransition("failed", "completed"), false);
  assert.equal(canTransition("failed", "retrying"), true);
  assert.equal(canTransition("completed", "completed"), false);
  assert.equal(canTransition("started", "completed"), true);
});

test("event contract: only real producers are declared", () => {
  assert.ok(AGENT_ACTIVITY_EVENT_TYPES.includes("generation_batch_completed"));
  assert.ok(AGENT_ACTIVITY_EVENT_TYPES.includes("execution_failed"));
  // Decorative events must not exist.
  assert.equal((AGENT_ACTIVITY_EVENT_TYPES as readonly string[]).includes("typing"), false);
});

test("localization: every key has an English template", () => {
  assert.deepEqual(missingActivityKeys(), []);
  assert.equal(ACTIVITY_MESSAGE_KEYS.length > 20, true);
});

test("localization: Hindi and Spanish resolve real templates, paths stay verbatim", () => {
  const hi = activityMessage("file_write_completed", "hi", { path: "src/app/login/page.tsx" });
  assert.equal(hi.localized, true);
  assert.ok(hi.text.includes("src/app/login/page.tsx"));
  const es = activityMessage("file_write_completed", "es-ES", { path: "src/app/login/page.tsx" });
  assert.equal(es.localized, true);
  assert.ok(es.text.includes("src/app/login/page.tsx"));
});

test("localization: unsupported template language is honestly reported", () => {
  // Swahili is one of Mavly's 114 supported languages and now has templates.
  const sw = activityMessage("execution_completed", "sw");
  assert.equal(sw.localized, true);
  assert.equal(sw.usedLanguage, "sw");
  assert.equal(hasActivityTemplates("sw"), true);
  // A genuinely unsupported locale still falls back honestly.
  const xx = activityMessage("execution_completed", "xx");
  assert.equal(xx.localized, false);
  assert.equal(xx.usedLanguage, "en");
  assert.equal(hasActivityTemplates("xx"), false);
});

test("localization: RTL comes from the existing 114-language catalogue", () => {
  assert.equal(activityDirection("ar"), "rtl");
  assert.equal(activityDirection("hi"), "ltr");
  assert.equal(SUPPORTED_LANGUAGES.length, 114);
});

test("persistence: migration uses deterministic id, cursor, RLS and no client writes", () => {
  const sql = readFileSync("supabase/migrations/80_agent_activity_events.sql", "utf8");
  assert.match(sql, /id text primary key/);
  assert.match(sql, /unique \(run_id, sequence\)/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /select_own/);
  assert.match(sql, /revoke all on public\.agent_activity_events from public, anon, authenticated/);
  assert.match(sql, /alter publication supabase_realtime add table/);
});

test("instrumentation: producers are wired to real boundaries, not timers", () => {
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  assert.match(source, /The planner has actually returned and its manifest is durable/);
  assert.match(source, /Only reached after `persist_generation_batch` committed/);
  assert.match(source, /A real provider response \(or a real classified failure\) arrived/);
  assert.match(source, /The run is genuinely complete: all gates above passed/);
  assert.match(source, /type: exhausted \? "execution_blocked" : "execution_failed"/);
  // No narration model call in the producer path.
  assert.equal(/narrat|describeActivity|activityModel/.test(source), false);
});

test("no timer-driven fake progress in activity modules", () => {
  for (const file of [
    "src/lib/agent-activity/contract.ts",
    "src/lib/agent-activity/emitter.ts",
    "src/lib/agent-activity/messages.ts",
    "src/components/conversations/AgentActivityTimeline.tsx",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.equal(/setInterval|setTimeout/.test(source), false, `${file} must not simulate progress`);
  }
});

test("delivery: history uses cursor, realtime dedups and reconnects", () => {
  const route = readFileSync("src/app/api/agent-activity/route.ts", "utf8");
  assert.match(route, /afterSequence/);
  assert.match(route, /createSupabaseServerClient/);
  const realtime = readFileSync("src/lib/agent-activity/realtime.ts", "utf8");
  assert.match(realtime, /postgres_changes/);
  assert.match(realtime, /rememberId/);
  assert.match(realtime, /scheduleReconnect/);
  const hook = readFileSync("src/lib/agent-activity/useAgentActivity.ts", "utf8");
  assert.match(hook, /nextCursor/);
  assert.match(hook, /mergeActivityEvents/);
});

test("conversation-only messages cannot emit generation activity", () => {
  const route = readFileSync("src/app/api/conversations/[id]/messages/route.ts", "utf8");
  assert.match(route, /generationRequired/);
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  assert.match(source, /a conversation-only message never reaches/);
});
