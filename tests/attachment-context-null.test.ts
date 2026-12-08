import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  attachmentContextHasContent,
  type AttachmentRunContext,
} from "../src/lib/mavly/attachments";

const RUN_AGENT_SOURCE = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);

function context(overrides: Partial<AttachmentRunContext> = {}): AttachmentRunContext {
  return { text: null, images: [], ...overrides };
}

function image(): AttachmentRunContext["images"][number] {
  return {
    name: "screenshot.png",
    mime: "image/png",
    dataUrl: "data:image/png;base64,AAAA",
  };
}

test("reproduces the production null.trim crash on the old expression", () => {
  /**
   * The production failure was:
   *   Cannot read properties of null (reading 'trim')
   * at the old `attachmentContext.text.trim()` call. `loadRunAttachmentContext`
   * returns `text: null` whenever the run carries no attachments, which is the
   * ordinary case. This test pins the exact expression so a regression is
   * unmistakable.
   */
  const legacyHasAttachments = (value: AttachmentRunContext): boolean =>
    value.text.trim().length > 0;

  assert.throws(
    () => legacyHasAttachments(context({ text: null })),
    /Cannot read properties of null \(reading 'trim'\)|Cannot read properties of null/,
  );
});

test("a null attachment context is simply 'no attachments'", () => {
  assert.equal(attachmentContextHasContent(context({ text: null })), false);
  assert.equal(attachmentContextHasContent(context({ text: null, images: [] })), false);
});

test("whitespace-only text carries no attachment material", () => {
  assert.equal(attachmentContextHasContent(context({ text: "   \n\t " })), false);
});

test("decoded text or a vision image marks the run as having attachments", () => {
  assert.equal(attachmentContextHasContent(context({ text: "invoice.pdf text" })), true);
  assert.equal(
    attachmentContextHasContent(context({ text: null, images: [image()] })),
    true,
  );
  assert.equal(
    attachmentContextHasContent(context({ text: "   ", images: [image()] })),
    true,
  );
});

test("the generation path never calls .trim() on the nullable attachment text", () => {
  /**
   * Static guard: the loader's `text` is `string | null`, and `strictNullChecks`
   * is off in this repository, so the type checker cannot catch a direct `.trim()`
   * on it. The helper is the only permitted consumer of `text` when testing for
   * presence.
   */
  assert.equal(
    RUN_AGENT_SOURCE.includes("attachmentContext.text.trim()"),
    false,
    "run-agent must not trim the nullable attachment text directly",
  );
  assert.ok(
    RUN_AGENT_SOURCE.includes("attachmentContextHasContent(attachmentContext)"),
    "run-agent must use the null-safe helper for hasAttachments",
  );
});
