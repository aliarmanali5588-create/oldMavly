import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

/**
 * Static control-plane invariants for durable generation, instant cancellation
 * and cross-device resume. These tests read the authoritative source files and
 * assert the seams; they do not start a server, a database or a provider.
 */
const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const runAgent = read("src/lib/mavly/run-agent.ts");
const api = read("src/lib/mavly/api.ts");
const store = read("src/lib/mavly/store.ts");
const openrouter = read("src/lib/ai/openrouter.ts");
const chatContract = read("src/lib/ai/chat-contract.ts");
const stateMachine = read("src/lib/generation/state-machine.ts");
const worker = read("src/lib/generation/worker.ts");
const migration16 = read("supabase/migrations/16_durable_generation_worker.sql");
const migration31 = read("supabase/migrations/31_credit_foundation.sql");
const migration79 = read("supabase/migrations/79_conversation_persistence.sql");
const page = read("src/app/project/[projectId]/page.tsx");
const chatPanel = read("src/components/workspace/ChatPanel.tsx");
const resumeHook = read("src/components/workspace/generation/useRunResume.ts");
const progressHook = read("src/components/workspace/generation/useRunProgress.ts");
const realtime = read("src/lib/agent-activity/realtime.ts");
const en = read("src/i18n/en.ts");

// ── Backend owns the run ────────────────────────────────────────────────────

test("the durable queue and worker remain the foundation", () => {
  assert.match(store, /export async function createGenerationJob/);
  assert.match(store, /export async function claimWorkerJob/);
  assert.match(store, /export async function heartbeatRun/);
  assert.match(worker, /runGenerationWorkerOnce/);
  assert.match(migration16, /create or replace function public\.claim_generation_job/);
  assert.match(migration16, /create or replace function public\.renew_generation_lease/);
});

test("lease renewal is service-role-only and refuses finished runs", () => {
  const fn = migration16.slice(
    migration16.indexOf("function public.renew_generation_lease"),
    migration16.indexOf("function public.renew_generation_lease") + 1_600,
  );
  assert.match(fn, /auth\.role\(\), ''\) <> 'service_role'/);
  assert.match(fn, /finished_at is null/);
  assert.match(fn, /'lost'/);
});

test("cancellation is durable, owner-checked and fenced at the terminal write", () => {
  assert.match(api, /async function cancelAgentResponse/);
  assert.match(api, /status: "cancelled",[\s\S]{0,200}stage: "cancelled"/);
  assert.match(store, /export async function finishRun/);
  assert.match(store, /\.is\("finished_at", null\)/);
  assert.match(migration31, /cancellation_requested_at = case/);
  assert.match(migration31, /already_terminal/);
});

test("a late worker cannot overwrite cancelled, failed or retry_wait", () => {
  assert.match(runAgent, /class RunCancelledError/);
  assert.match(runAgent, /current\.stage === "cancelled" \|\| current\.cancellation_requested_at/);
  assert.match(runAgent, /classification\.errorClass === "cancelled"/);
  assert.match(stateMachine, /errorClass: "cancelled"/);
  assert.match(migration16, /if v_run\.finished_at is not null then[\s\S]{0,120}'lost'/);
});

test("cancelled runs release credits once through the existing RPC", () => {
  assert.match(runAgent, /await releaseRunCredits\(\{/);
  assert.match(runAgent, /if \(cancelled\) \{/);
  assert.match(migration31, /release_generation_reservation/);
  assert.match(migration31, /'already_terminal'/);
});

// ── Cancellation is observed at provider boundaries ────────────────────────

test("one per-run AbortController is passed to the existing complete callback", () => {
  assert.match(runAgent, /function watchRunCancellation\(/);
  assert.match(runAgent, /const cancellation = new AbortController\(\)/);
  assert.match(runAgent, /complete: async \(model, messages, options\) => \{/);
  assert.match(runAgent, /signal: cancellation\.signal/);
  assert.match(runAgent, /stopWatching\(\)/);
  assert.match(chatContract, /signal\?: AbortSignal/);
});

test("the watcher only observes; it never writes to the run", () => {
  const watcher = runAgent.slice(
    runAgent.indexOf("function watchRunCancellation("),
    runAgent.indexOf("async function execute("),
  );
  assert.match(watcher, /getRun\(input\.projectId, input\.runId, guard\.client\)/);
  assert.doesNotMatch(watcher, /finishRun\(/);
  assert.doesNotMatch(watcher, /releaseRunCredits\(/);
  assert.doesNotMatch(watcher, /writeFiles\(/);
});

test("an aborted provider call cannot become a retryable timeout", () => {
  assert.match(openrouter, /reason === "external"/);
  assert.match(openrouter, /retryable: false/);
  assert.match(runAgent, /cancellation\.signal\.aborted/);
  assert.match(runAgent, /reason: "cancelled_locally"/);
  assert.match(runAgent, /current\.stage === "cancelled" \|\| current\.cancellation_requested_at/);
});

test("dispatch, batch and completion boundaries retain run ownership checks", () => {
  assert.match(runAgent, /async function assertRunOwned/);
  assert.match(runAgent, /await assertRunOwned\(input, guard\)/);
  assert.match(runAgent, /assertRunnable: \(\) => assertRunOwned\(input, guard\)/);
  assert.match(runAgent, /guardPatch\(guard\)/);
});

test("cancellation never deletes persisted work", () => {
  assert.match(runAgent, /writeFiles\([\s\S]{0,200}\[\],[\s\S]{0,80}client\)/);
  assert.match(api, /Completed batches were kept and the code was not rolled back automatically/);
});

// ── Browser is only a reconnectable observer ───────────────────────────────

test("resume reads the authenticated backend and never resubmits", () => {
  assert.match(resumeHook, /vcaasApi\.agent\.status\(projectId\)/);
  assert.match(resumeHook, /vcaasApi\.v2\.agentProgress\(projectId\)/);
  assert.match(resumeHook, /sanitizeRunProgress\(progress\.data\)/);
  assert.doesNotMatch(resumeHook, /agent\.start\(/);
  assert.doesNotMatch(resumeHook, /agent\.stop\(/);
  assert.doesNotMatch(resumeHook, /localStorage/);
});

test("offline observation backs off with jitter and never cancels", () => {
  assert.match(resumeHook, /2 \*\* Math\.min\(failures, 5\)/);
  assert.match(resumeHook, /Math\.random\(\)/);
  assert.match(resumeHook, /reconnecting: true/);
  assert.match(resumeHook, /MAX_MS = 30_000/);
  assert.match(progressHook, /MAX_POLL_MS = 30_000/);
  assert.match(progressHook, /document\.hidden/);
  assert.match(realtime, /SUBSCRIBED/);
});

test("conversation creation is idempotent across devices", () => {
  assert.match(migration79, /client_message_id/);
  assert.match(migration79, /unique/);
  assert.match(api, /clientRequestId/);
});

test("the page restores the existing run on load without a new dispatch", () => {
  assert.match(page, /useRunResume\(projectId, isV2 && !loading\)/);
  assert.match(page, /observedRun\.status === "init"/);
  assert.match(page, /startAgentPolling\(\)/);
  assert.match(page, /observedRun\.startedAt !== null/);
});

// ── Stop UI ─────────────────────────────────────────────────────────────────

test("Stop is disabled while the durable request is in flight", () => {
  assert.match(page, /if \(stopping\) return;/);
  assert.match(page, /setStopping\(true\)/);
  assert.match(page, /await vcaasApi\.agent\.stop\(projectId\)/);
  assert.match(chatPanel, /disabled=\{stopping\}/);
  assert.match(chatPanel, /confirmDisabled=\{stopping\}/);
  assert.match(en, /stopPending: "Cancelling…"/);
});

test("the UI reconciles the final state from the server", () => {
  assert.match(page, /vcaasApi\.projects\.get\(projectId\)/);
  assert.match(page, /vcaasApi\.agent\.status\(projectId\)/);
  assert.match(page, /stage === "cancelled"/);
  assert.match(chatPanel, /runStage === "cancelled"/);
  assert.match(chatPanel, /t\("workspace\.chat\.stopped"\)/);
  assert.doesNotMatch(page, /beforeunload/);
  assert.doesNotMatch(page, /pagehide/);
});
