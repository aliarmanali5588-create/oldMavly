import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function source(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const ROUTES = [
  "src/app/api/integrations/github/start/route.ts",
  "src/app/api/integrations/github/status/route.ts",
  "src/app/api/integrations/github/repositories/route.ts",
  "src/app/api/integrations/github/branches/route.ts",
  "src/app/api/integrations/github/projects/[projectId]/connection/route.ts",
  "src/app/api/integrations/github/projects/[projectId]/push/route.ts",
  "src/app/api/integrations/github/projects/[projectId]/import/route.ts",
];

test("every GitHub API route authenticates before checking server config", () => {
  for (const path of ROUTES) {
    const text = source(path);
    const auth = text.indexOf("requireGithubUser()");
    const config = text.indexOf("requireGithubConfig()");
    assert.notEqual(auth, -1, path);
    assert.notEqual(config, -1, path);
    assert.equal(auth < config, true, `${path} checked config before identity`);
  }
});

test("the config failure response carries only secret-free diagnostics", () => {
  const http = source("src/lib/integrations/github/http.ts");
  assert.equal(http.includes("{ config: result.diagnostics }"), true);

  const contract = source("src/lib/integrations/github/config-contract.ts");
  assert.equal(contract.includes("process.env"), false);
  assert.equal(contract.includes("clientSecret?: string"), false);
  assert.equal(contract.includes("fingerprint"), true); // only the forbidden-doc note
  assert.equal(contract.includes("never appear here"), true);
});

test("admin health reports an invalid GitHub config as degraded with reason codes only", () => {
  const health = source("src/app/api/adminsh/system-health/route.ts");
  assert.equal(health.includes('id: "deployment_source"'), true);
  assert.equal(health.includes('item.status === "invalid"'), true);
  assert.equal(
    health.includes("github.diagnostics.issues.map((item) => item.code)"),
    true,
  );
});

test("the OAuth callback refuses to store a token whose profile cannot be read", () => {
  const callback = source("src/app/auth/github/callback/route.ts");
  const profileGuard = callback.indexOf("if (!viewer.ok)");
  const save = callback.indexOf("saveConnection(");
  assert.notEqual(profileGuard, -1);
  assert.equal(profileGuard < save, true);
  assert.equal(callback.includes('failure(request, returnTo, "profile_unavailable")'), true);
  assert.equal(callback.includes('failure(request, DEFAULT_RETURN, config.reason.toLowerCase())'), true);
});

test("token storage preserves an omitted refresh token and every managed path", () => {
  const store = source("src/lib/integrations/github/store.ts");
  assert.equal(store.includes("...(tokens.refreshToken"), true);
  assert.equal(store.includes("MAX_GITHUB_FILES"), true);
  assert.equal(store.includes("slice(0, 1_000)"), false);
});

test("the modal hides Connect when configuration is unavailable and shows callback reasons", () => {
  const modal = source("src/components/workspace/GithubModal.tsx");
  assert.equal(modal.includes("configUnavailable ? ("), true);
  assert.equal(modal.includes("authorizing || configUnavailable"), true);
  assert.equal(modal.includes("workspace.github.callbackFailed"), true);
  assert.equal(modal.includes('params.get("github") !== "error"'), true);
});

test("the composer reports repository connection, not account authorization", () => {
  const button = source("src/components/prompt/GithubPromptButton.tsx");
  assert.equal(button.includes("onStatusChange?.(!!response.data.connection)"), true);
  assert.equal(button.includes("unavailable ? () => void loadStatus() : onOpenModal"), true);
  assert.equal(button.includes('response.code === "GITHUB_INTEGRATION_NOT_CONFIGURED"'), true);
});

test("the Android workspace reads GitHub status instead of assuming disconnected", () => {
  const android = source("src/components/workspace/AndroidWorkspace.tsx");
  assert.equal(android.includes("githubApi.status(project.projectId)"), true);
  assert.equal(android.includes("response.data?.connection"), true);
});

test("Railway source creation passes GitHub config diagnostics on refusal", () => {
  const hosting = source("src/lib/hosting/customer-hosting/service.ts");
  assert.equal(hosting.includes("github.diagnostics,"), true);
  assert.equal(hosting.includes("config?: GithubConfigDiagnosticView"), true);
});

test("a deployment source is never reused after becoming public", () => {
  const service = source("src/lib/integrations/github/service.ts");
  assert.equal(service.includes('return { ok: false, code: "github_repository_not_private" }'), true);
  assert.equal(service.includes("readConnectedRepositoryState("), true);
  assert.equal(service.includes("hasBlockingExclusion(policy.excluded)"), true);
});
