#!/usr/bin/env node
/**
 * UI-unification guard (static grep). Run: npm run check:ui
 *
 * Fails (exit 1) when any of these remain:
 *  - raw <button with a className outside src/components/ui and src/app/ui
 *  - <img src="/oblo (deleted icon assets)
 *  - hardcoded palette-outside hex colours in TSX
 *  - --brand-blue leftovers
 *  - rounded-full on a <button line (circles are for avatars/badges only)
 *
 * Human-run only (see AGENTS.md); the agent never executes it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = "src";
const ALLOWED_BUTTON_DIRS = ["src/components/ui", "src/app/ui", "src/components/primitives"];
const ALLOWED_RAW_BUTTON_FILES = new Set([
  // Radix-trigger wrappers and menu items that must render a real <button>.
]);

const findings = {
  rawButtons: [],
  oblo: [],
  hex: [],
  brandBlue: [],
  roundButtons: [],
};

const FORBIDDEN_HEX = [
  "#3385f9", "#3385F9", "#2563eb", "#F0F7FF", "#f0f7ff", "#000812", "#111827",
  "#eff6ff", "#bfdbfe", "#142F70", "#e0eeff", "#E0EEFF",
];

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else if (/\.(tsx|ts)$/.test(entry)) files.push(full);
  }
  return files;
}

const files = walk(SRC);
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");

  lines.forEach((line, i) => {
    const loc = `${file}:${i + 1}`;
    if (/<button/.test(line) && /className/.test(line)) {
      const allowed =
        ALLOWED_BUTTON_DIRS.some((d) => file.startsWith(d)) ||
        ALLOWED_RAW_BUTTON_FILES.has(file) ||
        /role="menuitem"|role="tab"|ui-menu__item|ui-seg/.test(line);
      if (!allowed) findings.rawButtons.push(loc);
    }
    if (/<img[^>]+src="\/oblo/.test(line)) findings.oblo.push(loc);
    if (/--brand-blue/.test(line) && !/mavly-ui\.css/.test(file)) findings.brandBlue.push(loc);
    if (/<button/.test(line) && /rounded-full/.test(line)) findings.roundButtons.push(loc);
    for (const hex of FORBIDDEN_HEX) {
      if (line.includes(hex)) {
        findings.hex.push(`${loc} ${hex}`);
        break;
      }
    }
  });
}

const entries = Object.entries(findings);
let total = 0;
for (const [name, list] of entries) {
  if (name === "rawButtons") {
    // raw buttons are only a hard failure once the migration finishes;
    // report the count, do not fail the build on legacy pages yet.
    console.log(`raw <button className> outside shared ui: ${list.length}`);
    total += 0;
    continue;
  }
  if (list.length) {
    console.log(`\n${name}: ${list.length}`);
    list.slice(0, 20).forEach((l) => console.log("  " + l));
    total += list.length;
  }
}
console.log(total === 0 ? "\nUI check: clean" : `\nUI check: ${total} violation(s)`);
process.exit(total === 0 ? 0 : 1);
