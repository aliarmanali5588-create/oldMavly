/**
 * Deterministic end-to-end activity journey.
 *
 * No provider call, no Supabase instance, no browser. The test adapter performs
 * REAL in-memory operations (plan, write file, fail, repair, verify) and emits
 * an event only at the boundary where that operation actually completed. The
 * same contract, journal reducer, history API shape, live-delivery dedup and
 * message catalog used in production are exercised end to end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildAgentActivityEvent,
  validateAgentActivityEvent,
  type AgentActivityEvent,
  type AgentActivityEventType,
  type AgentActivityStatus,
} from "../src/lib/agent-activity/contract";
import { activityMessage, activityDirection, type ActivityMessageKey } from "../src/lib/agent-activity/messages";
import { mergeActivityEvents, terminalActivity } from "../src/lib/agent-activity/timeline-state";
import { normalizeRunLocale } from "../src/lib/agent-activity/locale";

const RUN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONVERSATION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROJECT = "login-website";

interface Operation {
  type: AgentActivityEventType;
  status: AgentActivityStatus;
  messageKey: string;
  params?: Record<string, string | number>;
  evidence?: AgentActivityEvent["evidence"];
}

/** A controlled execution adapter: every returned operation really happened here. */
class ControlledExecutionAdapter {
  readonly files = new Map<string, string>();
  readonly runId: string;
  readonly locale: string;
  private sequence = 0;
  private readonly journal: AgentActivityEvent[] = [];
  private readonly subscribers = new Set<(event: AgentActivityEvent) => void>();

  constructor(runId: string, locale: string) {
    this.runId = runId;
    this.locale = locale;
  }

  private commit(operation: Operation): AgentActivityEvent {
    const event = buildAgentActivityEvent({
      runId: this.runId,
      conversationId: CONVERSATION,
      projectId: PROJECT,
      sequence: ++this.sequence,
      stepId: operation.messageKey,
      parentStepId: null,
      type: operation.type,
      stage: operation.type.split("_")[0],
      status: operation.status,
      locale: this.locale,
      target: "standard_web",
      messageKey: operation.messageKey,
      messageParams: operation.params,
      evidence: operation.evidence,
    });
    assert.equal(validateAgentActivityEvent(event).ok, true);
    this.journal.push(event); // durable journal write
    for (const subscriber of this.subscribers) subscriber(event); // live publish AFTER persistence
    return event;
  }

  subscribe(listener: (event: AgentActivityEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  /** The real planning result: a deterministic 4-step plan. */
  plan(): string[] {
    this.commit({ type: "plan_created", status: "completed", messageKey: "plan_created", params: { count: 4 } });
    return ["login page", "form validation", "session helper", "verification"];
  }

  /** A real in-memory file write. */
  writeFile(path: string, content: string): void {
    this.commit({ type: "file_write_started", status: "started", messageKey: "file_write_started", params: { path }, evidence: { filePath: path } });
    this.files.set(path, content);
    this.commit({ type: "file_write_completed", status: "completed", messageKey: "file_write_completed", params: { path }, evidence: { filePath: path } });
  }

  /** A deliberately injected failure, then a real repair of the same file. */
  failAndRepair(path: string): void {
    this.commit({ type: "issue_detected", status: "failed", messageKey: "issue_detected", params: { reason: "missing export" }, evidence: { filePath: path } });
    this.commit({ type: "repair_started", status: "started", messageKey: "repair_started", params: {}, evidence: { filePath: path } });
    this.files.set(path, `${this.files.get(path) ?? ""}\nexport default LoginPage;`);
    this.commit({ type: "repair_completed", status: "completed", messageKey: "repair_completed", params: {}, evidence: { filePath: path } });
  }

  /** A real verification of the in-memory file map. */
  verify(path: string): boolean {
    this.commit({ type: "validation_started", status: "started", messageKey: "validation_started", params: {} });
    const passed = (this.files.get(path) ?? "").includes("export default LoginPage;");
    this.commit({
      type: passed ? "validation_completed" : "validation_failed",
      status: passed ? "completed" : "failed",
      messageKey: passed ? "validation_completed" : "validation_failed",
      params: passed ? {} : { reason: "missing export" },
    });
    return passed;
  }

  finish(passed: boolean): void {
    this.commit({
      type: passed ? "execution_completed" : "execution_failed",
      status: passed ? "completed" : "failed",
      messageKey: passed ? "execution_completed" : "execution_failed",
      params: passed ? {} : { reason: "verification failed" },
    });
  }

  history(afterSequence = 0): AgentActivityEvent[] {
    return this.journal.filter((event) => event.sequence > afterSequence);
  }
}

/** Simulate a browser timeline: history first, live tail, cursor backfill, dedup. */
class BrowserTimeline {
  events: AgentActivityEvent[] = [];
  cursor = 0;
  private readonly adapter: ControlledExecutionAdapter;
  private release: (() => void) | null = null;

  constructor(adapter: ControlledExecutionAdapter) {
    this.adapter = adapter;
  }

  async refresh(): Promise<void> {
    const page = this.adapter.history(this.cursor);
    this.events = mergeActivityEvents(this.events, page);
    if (page.length) this.cursor = page.at(-1)!.sequence;
  }

  connect(): void {
    this.release?.();
    this.release = this.adapter.subscribe((event) => {
      if (event.runId !== this.adapter.runId) return; // concurrent run isolation
      this.events = mergeActivityEvents(this.events, [event]);
      this.cursor = Math.max(this.cursor, event.sequence);
    });
  }

  disconnect(): void {
    this.release?.();
    this.release = null;
  }

  async reload(): Promise<void> {
    this.disconnect();
    this.events = [];
    this.cursor = 0;
    await this.refresh(); // durable history is the source of truth
    this.connect();
  }
}

function runJourney(locale: string): { adapter: ControlledExecutionAdapter; browser: BrowserTimeline } {
  const adapter = new ControlledExecutionAdapter(RUN_A, normalizeRunLocale(locale));
  const browser = new BrowserTimeline(adapter);
  return { adapter, browser };
}

function executeJourney(adapter: ControlledExecutionAdapter): void {
  const plan = adapter.plan();
  assert.equal(plan.length, 4);
  const path = "app/login/page.tsx";
  adapter.writeFile(path, "export function LoginPage() { return null; }");
  adapter.failAndRepair(path);
  assert.equal(adapter.verify(path), true);
  adapter.finish(true);
}

for (const locale of ["hi", "en", "es", "ar"]) {
  test(`journey: ${locale} Hindi-style login request produces a truthful ordered timeline`, async () => {
    const { adapter, browser } = runJourney(locale);
    await browser.refresh();
    browser.connect();
    executeJourney(adapter);

    // Refresh, disconnect, missed-event replay, duplicate delivery.
    await browser.reload();
    const before = browser.events.length;
    await browser.refresh(); // replay from cursor: no new rows
    assert.equal(browser.events.length, before);
    await browser.refresh(); // duplicate history delivery
    assert.equal(browser.events.length, before);

    const sequences = browser.events.map((event) => event.sequence);
    assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
    assert.equal(new Set(browser.events.map((event) => event.id)).size, browser.events.length);
    assert.equal(browser.events.at(-1)?.type, "execution_completed");
    assert.equal(terminalActivity(browser.events)?.status, "completed");

    // The failed step remains in the journal and is never rewritten to completed.
    const issue = browser.events.find((event) => event.type === "issue_detected");
    assert.equal(issue?.status, "failed");
    const repair = browser.events.find((event) => event.type === "repair_completed");
    assert.ok(repair && repair.sequence > issue!.sequence);

    // Every event renders in the run's immutable locale, with no EN badge.
    for (const event of browser.events) {
      const message = activityMessage(event.messageKey as ActivityMessageKey, event.locale, event.messageParams ?? {});
      assert.equal(message.localized, true, `${locale}: ${event.messageKey} was not localized`);
      assert.equal(message.usedLanguage, locale);
      assert.ok(message.text.length > 0);
      assert.ok(!message.text.includes("{")); // all params interpolated
    }
    assert.equal(activityDirection(locale), locale === "ar" ? "rtl" : "ltr");
    const completion = activityMessage("execution_completed", locale);
    assert.ok(completion.text.length > 0);
  });
}

test("journey: concurrent runs cannot mix timelines", async () => {
  const first = new ControlledExecutionAdapter(RUN_A, "hi");
  const second = new ControlledExecutionAdapter(RUN_B, "en");
  const browser = new BrowserTimeline(first);
  await browser.refresh();
  browser.connect();
  first.plan();
  second.plan(); // different run, same conversation/project fields
  second.writeFile("app/other.tsx", "export const x = 1;");
  assert.equal(browser.events.length, 1);
  assert.ok(browser.events.every((event) => event.runId === RUN_A));
});
