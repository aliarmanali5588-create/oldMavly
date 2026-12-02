/**
 * ═══ "HERE IS WHAT I BUILT" BEATS "7 STATIC CHECKS PASSED" ══════════════════
 *
 * The strongest claim Mavly could make about a generated site was
 * `structurally_valid`, with `compiled: false, rendered: false, verified: false`
 * set explicitly. A site can pass every static check and still render a blank
 * page — and the user finds out, not the pipeline.
 *
 * This module captures the one piece of evidence that settles it: a screenshot of
 * the running site. It runs AFTER a sandbox runtime is already healthy, uses only
 * the loopback address the health check already proved, and stores the image as
 * bounded base64 that the caller persists.
 *
 * ── WHAT THIS MODULE REFUSES TO DO ──────────────────────────────────────────
 *
 * ⚠️ IT NEVER FAILS A VERIFICATION. A screenshot is evidence, not a gate. A
 * missing browser, a headless crash or a timeout yields `unavailable` with a
 * reason, and the build result stands on its own.
 *
 * ⚠️ IT NEVER REACHES THE NETWORK. The URL is built from the profile's fixed
 * loopback port, never from a manifest value, so a generated project cannot make
 * Mavly's sandbox fetch an arbitrary host.
 *
 * ⚠️ IT NEVER SHIPS AN UNBOUNDED IMAGE. The capture is capped before it can reach
 * a database row or a response.
 */

import type { SandboxAdapter, SandboxSession } from "./adapter";
import { isSandboxOk } from "./adapter";

/** The largest screenshot Mavly will store. A 1280×800 PNG is well under this. */
export const MAX_SCREENSHOT_BYTES = 1_500_000;

/** How long the capture may take. A healthy runtime paints in seconds. */
export const SCREENSHOT_TIMEOUT_MS = 45_000;

export type ScreenshotOutcome =
  | { status: "captured"; base64: string; bytes: number; contentType: "image/png" }
  | { status: "unavailable"; reason: string };

/**
 * The capture script.
 *
 * ⚠️ IT IS A SELF-CONTAINED NODE SCRIPT, NOT A SHELL PIPELINE. The sandbox image
 * has Node (the runtime is a Node app), so `node -e` is the one interpreter that
 * is guaranteed present. It uses Chrome's headless screenshot mode through
 * puppeteer-core ONLY when the project already installed it; otherwise it reports
 * that no browser is available rather than installing one at capture time.
 *
 * The script prints a single JSON line so the caller never parses free-form text.
 */
const CAPTURE_SCRIPT = `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const port = process.argv[1];
const outPath = process.argv[2];
const url = "http://127.0.0.1:" + port + "/";

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

/**
 * Find a Chromium binary the project or image already provides. Nothing is
 * downloaded: a capture is not worth a multi-hundred-megabyte install inside a
 * verification tick, and an unavailable browser is reported honestly.
 */
function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/root/.cache/puppeteer/chrome/linux-*/chrome-linux64/chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

const browser = findBrowser();
if (!browser) {
  emit({ ok: false, reason: "no_browser_in_image" });
  process.exit(0);
}

const result = spawnSync(
  browser,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--hide-scrollbars",
    "--window-size=1280,800",
    "--screenshot=" + outPath,
    "--virtual-time-budget=8000",
    url,
  ],
  { timeout: 40000, encoding: "utf8" },
);

if (result.status !== 0) {
  emit({ ok: false, reason: "browser_failed" });
  process.exit(0);
}
if (!fs.existsSync(outPath)) {
  emit({ ok: false, reason: "no_output" });
  process.exit(0);
}
const size = fs.statSync(outPath).size;
if (size === 0) {
  emit({ ok: false, reason: "empty_output" });
  process.exit(0);
}
emit({ ok: true, bytes: size });
`;

/**
 * Capture the first viewport of a healthy sandbox runtime.
 *
 * ⚠️ THE CALLER MUST HAVE PROVEN THE RUNTIME HEALTHY FIRST. Capturing before a
 * 2xx health response would photograph a blank page and call it evidence.
 */
export async function captureRuntimeScreenshot(
  adapter: SandboxAdapter,
  session: SandboxSession,
  runtimePort: number,
): Promise<ScreenshotOutcome> {
  const outPath = "/tmp/mavly-preview.png";

  const run = await adapter.exec(session, "node", [
    "-e",
    CAPTURE_SCRIPT,
    String(runtimePort),
    outPath,
  ]);
  if (!isSandboxOk(run)) {
    return { status: "unavailable", reason: `capture_failed:${run.error.code}` };
  }

  /**
   * The script always exits 0 and reports its own outcome as JSON, so a browser
   * problem is distinguishable from a transport problem.
   */
  const reported = parseCaptureReport(run.value.stdout);
  if (reported.ok === false) {
    return { status: "unavailable", reason: reported.reason };
  }

  const file = await adapter.readFile(session, outPath, MAX_SCREENSHOT_BYTES);
  if (!isSandboxOk(file)) {
    return { status: "unavailable", reason: `read_failed:${file.error.code}` };
  }
  if (!file.value || file.value.length === 0) {
    return { status: "unavailable", reason: "empty_capture" };
  }
  if (file.value.length > MAX_SCREENSHOT_BYTES) {
    /**
     * ⚠️ AN OVERSIZED CAPTURE IS DROPPED, NOT TRUNCATED. A truncated PNG does not
     * decode, so storing part of one would be worse than storing none.
     */
    return { status: "unavailable", reason: "capture_too_large" };
  }

  return {
    status: "captured",
    base64: file.value.toString("base64"),
    bytes: file.value.length,
    contentType: "image/png",
  };
}

/**
 * The capture script's single JSON line.
 *
 * ⚠️ AN UNPARSEABLE ANSWER IS `unavailable`, NEVER A GUESS. The stdout may carry a
 * browser warning before the JSON, so the last line is the one read.
 */
export function parseCaptureReport(stdout: string): { ok: true } | { ok: false; reason: string } {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (!last) return { ok: false, reason: "no_report" };
  try {
    const parsed = JSON.parse(last) as { ok?: unknown; reason?: unknown };
    if (parsed.ok === true) return { ok: true };
    return {
      ok: false,
      reason: typeof parsed.reason === "string" && parsed.reason ? parsed.reason : "unknown",
    };
  } catch {
    return { ok: false, reason: "unparseable_report" };
  }
}

/**
 * The one sentence a user sees next to the captured image.
 *
 * ⚠️ IT DOES NOT OVERCLAIM. A screenshot proves the first viewport rendered; it
 * does not prove every route works, and saying so would be the same
 * overstatement this module exists to remove.
 */
export function screenshotCaption(outcome: ScreenshotOutcome): string {
  if (outcome.status === "captured") {
    return "This is the generated site's first screen, captured from the running build.";
  }
  switch (outcome.reason) {
    case "no_browser_in_image":
      return "The build passed, but the sandbox image has no browser to capture a screenshot with.";
    case "browser_failed":
      return "The build passed, but the browser could not render the page for a screenshot.";
    case "capture_too_large":
      return "The build passed, but the screenshot was too large to store.";
    default:
      return "The build passed, but no screenshot could be captured.";
  }
}
