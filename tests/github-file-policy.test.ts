import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyFilePolicy,
  hasBlockingExclusion,
  MAX_GITHUB_FILE_BYTES,
} from "../src/lib/integrations/github/safety";

test("intentional policy exclusions do not block a push", () => {
  const result = applyFilePolicy([
    { path: "src/index.ts", content: "export const ok = true;" },
    { path: ".env.local", content: "SECRET=do-not-push" },
  ]);
  assert.equal(result.included.length, 1);
  assert.equal(hasBlockingExclusion(result.excluded), false);
});

test("an oversized file is a blocking exclusion, never a silent partial push", () => {
  const result = applyFilePolicy([
    { path: "src/index.ts", content: "export const ok = true;" },
    { path: "assets/big.txt", content: "x".repeat(MAX_GITHUB_FILE_BYTES + 1) },
  ]);
  assert.equal(hasBlockingExclusion(result.excluded), true);
  assert.equal(result.excluded.some((entry) => entry.path === "assets/big.txt"), true);
});

test("a credential-shaped file is a blocking exclusion", () => {
  const result = applyFilePolicy([
    { path: "src/config.ts", content: 'const token = "ghp_abcdefghijklmnopqrstuvwxyz012345";' },
  ]);
  assert.equal(hasBlockingExclusion(result.excluded), true);
  assert.equal(result.included.length, 0);
});
