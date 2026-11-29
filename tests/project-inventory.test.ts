/**
 * Project inventory: exclusion, classification, versioning.
 *
 * ⚠️ THE SECRET EXCLUSION TESTS ARE THE IMPORTANT ONES. A `.env` file reaching the
 * inventory means its content can reach a prompt, and no downstream check would
 * catch it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildProjectInventory,
  classifyFileRole,
  detectFramework,
  detectLanguage,
  exclusionReasonFor,
  filesByRole,
  inventoryDiff,
  inventoryFile,
  parseManifestDependencies,
  sameSource,
} from "../src/lib/intelligence/project-inventory";

function file(path: string, content = "export const x = 1;\n") {
  return { path, content };
}

const MANIFEST = JSON.stringify({
  dependencies: { next: "16.0.0", react: "19.0.0", "@supabase/supabase-js": "2.0.0" },
  devDependencies: { typescript: "5.0.0" },
});

test("a secret path is excluded and its content is never read", () => {
  const inventory = buildProjectInventory({
    projectId: "p1",
    files: [
      file(".env.local", "SUPABASE_SERVICE_ROLE_KEY=super-secret-value"),
      file("src/app/page.tsx"),
    ],
  });

  const excluded = inventory.excluded.find((entry) => entry.path === ".env.local");
  assert.ok(excluded, "the env file must appear in the exclusion list");
  assert.equal(excluded.reason, "secret");

  // ⚠️ The decisive assertion: the secret value appears nowhere in the inventory.
  const serialized = JSON.stringify(inventory);
  assert.ok(!serialized.includes("super-secret-value"), "secret content must not be in the inventory");
  assert.equal(inventory.files.length, 1);
});

test("key material and credential files are excluded as secrets", () => {
  for (const path of ["certs/server.pem", "keys/private.key", ".npmrc", "config/credentials.json", "id_rsa"]) {
    assert.equal(exclusionReasonFor(path), "secret", `${path} must be treated as a secret`);
  }
});

test("dependencies, build output and lockfiles are excluded as noise", () => {
  assert.equal(exclusionReasonFor("node_modules/react/index.js"), "dependency");
  assert.equal(exclusionReasonFor(".next/server/page.js"), "build_output");
  assert.equal(exclusionReasonFor("package-lock.json"), "lockfile");
  assert.equal(exclusionReasonFor("public/logo.png"), "binary");
});

test("a file over the size limit is excluded rather than analysed", () => {
  assert.equal(exclusionReasonFor("src/big.ts", 900_000), "too_large");
});

test("a test file under app/api is a test, not a route", () => {
  // ⚠️ Order matters: the route rule would otherwise inventory this as an endpoint.
  assert.equal(classifyFileRole("src/app/api/users/__tests__/route.test.ts"), "test");
  assert.equal(classifyFileRole("src/app/api/users/route.ts"), "route");
});

test("route groups and private folders do not become routes", () => {
  assert.equal(classifyFileRole("src/app/(marketing)/page.tsx"), "page");
  assert.equal(classifyFileRole("src/app/_components/Button.tsx"), "component");
});

test("migrations, styles, config and docs are classified", () => {
  assert.equal(classifyFileRole("supabase/migrations/91_x.sql"), "migration");
  assert.equal(classifyFileRole("src/app/globals.css"), "style");
  assert.equal(classifyFileRole("next.config.ts"), "config");
  assert.equal(classifyFileRole("README.md"), "documentation");
});

test("framework detection reports null rather than guessing", () => {
  assert.equal(detectFramework([]), null);
  assert.equal(detectFramework(["src/lib/foo.ts"]), null, "a bare source tree is not a framework");
  assert.equal(detectFramework(["next.config.ts"]), "next");
  assert.equal(detectFramework(["vite.config.ts"]), "vite");
});

test("language detection picks the dominant extension", () => {
  assert.equal(detectLanguage(["a.ts", "b.ts", "c.js"]), "typescript");
  assert.equal(detectLanguage(["a.js", "b.js", "c.ts"]), "javascript");
  assert.equal(detectLanguage([]), null);
});

test("manifest dependencies are names only, never version ranges", () => {
  const dependencies = parseManifestDependencies(MANIFEST);
  assert.ok(dependencies.includes("next"));
  assert.ok(dependencies.includes("typescript"));
  assert.ok(!dependencies.some((name) => name.includes("16.0.0")), "a version range must not be a dependency");
});

test("a malformed manifest yields no dependencies instead of throwing", () => {
  assert.deepEqual(parseManifestDependencies("{ not json"), []);
  assert.deepEqual(parseManifestDependencies("[]"), []);
});

test("the inventory version is stable regardless of file order", () => {
  const a = buildProjectInventory({ projectId: "p", files: [file("a.ts"), file("b.ts")] });
  const b = buildProjectInventory({ projectId: "p", files: [file("b.ts"), file("a.ts")] });
  assert.equal(a.inventoryVersion, b.inventoryVersion);
  assert.ok(sameSource(a, b));
});

test("a changed byte changes the version", () => {
  const a = buildProjectInventory({ projectId: "p", files: [file("a.ts", "x")] });
  const b = buildProjectInventory({ projectId: "p", files: [file("a.ts", "y")] });
  assert.notEqual(a.inventoryVersion, b.inventoryVersion);
  assert.ok(!sameSource(a, b));
});

test("diff reports added, removed, changed and unchanged", () => {
  const previous = buildProjectInventory({
    projectId: "p",
    files: [file("keep.ts"), file("change.ts", "old"), file("gone.ts")],
  });
  const next = buildProjectInventory({
    projectId: "p",
    files: [file("keep.ts"), file("change.ts", "new"), file("added.ts")],
  });

  const diff = inventoryDiff(previous, next);
  assert.deepEqual(diff.added, ["added.ts"]);
  assert.deepEqual(diff.removed, ["gone.ts"]);
  assert.deepEqual(diff.changed, ["change.ts"]);
  assert.deepEqual(diff.unchanged, ["keep.ts"]);
});

test("role counts and lookups work", () => {
  const inventory = buildProjectInventory({
    projectId: "p",
    files: [file("src/app/api/x/route.ts"), file("src/app/page.tsx"), file("src/lib/a.ts")],
  });
  assert.equal(inventory.roleCounts.route, 1);
  assert.equal(inventory.roleCounts.page, 1);
  assert.equal(filesByRole(inventory, ["route"]).length, 1);
  assert.ok(inventoryFile(inventory, "src/app/page.tsx"));
  assert.equal(inventoryFile(inventory, "nope.ts"), null);
});

test("a project with no manifest says so instead of inventing metadata", () => {
  const inventory = buildProjectInventory({ projectId: "p", files: [file("src/a.ts")] });
  assert.equal(inventory.metadata.hasManifest, false);
  assert.deepEqual(inventory.metadata.dependencies, []);
  assert.ok(inventory.notes.includes("no_package_manifest"));
});

test("the schema version is stamped", () => {
  const inventory = buildProjectInventory({ projectId: "p", files: [] });
  assert.equal(inventory.schemaVersion, 1);
});
