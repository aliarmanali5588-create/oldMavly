import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const panel = readFileSync(
  new URL("../src/components/workspace/PreviewPanel.tsx", import.meta.url),
  "utf8",
);
const runtime = readFileSync(
  new URL("../src/components/workspace/RuntimeDeviceFrame.tsx", import.meta.url),
  "utf8",
);
const page = readFileSync(
  new URL("../src/app/project/[projectId]/page.tsx", import.meta.url),
  "utf8",
);

test("static desktop preview fills the shell without padding or scaling", () => {
  assert.match(panel, /viewport === "desktop" \? "p-0" : "p-3"/);
  assert.match(panel, /viewport === "desktop"\s*\? undefined\s*: \{\s*width: `\$\{preset\.width \* scale/);
  assert.match(panel, /viewport === "desktop"\s*\? undefined\s*: \{\s*width: `\$\{preset\.width\}px`/);
  assert.match(panel, /className=\{`preview-frame-content h-full w-full border-0/);
});

test("live desktop preview uses actual container dimensions at 1:1 scale", () => {
  assert.match(runtime, /const desktop = viewport === "desktop";/);
  assert.match(runtime, /const width = desktop \? Math\.max\(1, Math\.round\(available\.width\)\) : preset\.width;/);
  assert.match(runtime, /const height = desktop \? Math\.max\(1, Math\.round\(available\.height\)\) : preset\.height;/);
  assert.match(runtime, /const scale = desktop\s*\? 1/);
  assert.match(runtime, /desktop\s*\? \{ width: "100%", height: "100%" \}/);
  assert.match(runtime, /desktop \? "p-0" : "p-3"/);
});

test("device presets keep fixed logical viewports and only scale for display", () => {
  assert.match(runtime, /: preset\.width;/);
  assert.match(runtime, /: preset\.height;/);
  assert.match(runtime, /transform: `scale\(\$\{scale\}\)`/);
  assert.match(panel, /: Math\.min\(1, availableWidth \/ \(preset\.width \+ 16\)/);
});

test("resize observer ignores unchanged dimensions to avoid extra renders", () => {
  assert.match(runtime, /setAvailable\(\(current\) =>\s*current\.width === nextWidth && current\.height === nextHeight\s*\? current/);
});

test("tablet split uses its own narrower chat bounds and default", () => {
  assert.match(page, /const TABLET_CHAT_MIN_WIDTH = 240;/);
  assert.match(page, /const TABLET_CHAT_MAX_WIDTH = 420;/);
  assert.match(page, /const TABLET_CHAT_DEFAULT_WIDTH = 320;/);
  assert.match(page, /const NARROW_TABLET_CHAT_DEFAULT_WIDTH = 240;/);
  assert.match(page, /const TABLET_BREAKPOINT = 1024;/);
  assert.match(page, /const NARROW_TABLET_BREAKPOINT = 768;/);
  assert.match(page, /const bounds = chatWidthBounds\(\);/);
  assert.match(page, /Math\.max\(bounds\.min, Math\.min\(bounds\.max/);
});

test("drag still coalesces pointer moves into one animation frame", () => {
  assert.match(page, /window\.requestAnimationFrame\(\(\) => \{/);
  assert.match(page, /setPointerCapture\(e\.pointerId\)/);
  assert.match(page, /fixed inset-0 z-50 cursor-col-resize/);
});

test("mobile keeps an exclusive tab layout instead of a compressed split", () => {
  assert.match(page, /className="hidden sm:flex flex-col h-full min-h-0"/);
  assert.match(page, /mobileTab === "chat" \?/);
  assert.match(page, /paddingBottom: "calc\(0\.5rem \+ env\(safe-area-inset-bottom\)\)"/);
});
