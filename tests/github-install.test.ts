import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { githubIntegrationConfig } from "../src/lib/integrations/github/config";
import { buildInstallUrl, verifyInstallState } from "../src/lib/integrations/github/install";

const env = {
  GITHUB_APP_CLIENT_ID: "Iv1.testclient",
  GITHUB_APP_CLIENT_SECRET: "testsecret",
  GITHUB_OAUTH_REDIRECT_URI: "https://mavly.xyz/auth/github/callback",
  MAVLY_INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  GITHUB_APP_SLUG: "mavly-test",
  NODE_ENV: "test",
} as NodeJS.ProcessEnv;

function config() {
  const resolved = githubIntegrationConfig(env);
  assert.ok(resolved.ok);
  return resolved.config;
}

test("install URL: official GitHub App URL with signed state", () => {
  const built = buildInstallUrl(config(), "/project/abc", env);
  assert.ok(built.ok);
  const url = new URL(built.authorizationUrl);
  assert.equal(url.origin, "https://github.com");
  assert.equal(url.pathname, "/apps/mavly-test/installations/new");
  assert.ok(url.searchParams.get("state"));
  assert.equal(verifyInstallState(config(), url.searchParams.get("state")), "/project/abc");
});

test("install URL: tampered and unsafe state is rejected", () => {
  const built = buildInstallUrl(config(), "/project/abc", env);
  assert.ok(built.ok);
  const state = new URL(built.authorizationUrl).searchParams.get("state")!;
  assert.equal(verifyInstallState(config(), `${state}x`), null);
  assert.equal(verifyInstallState(config(), "a.b"), null);
  assert.equal(verifyInstallState(config(), null), null);
});

test("install URL: unsafe return path is refused", () => {
  const built = buildInstallUrl(config(), "//evil.example", env);
  assert.ok("code" in built);
  assert.equal(built.code, "INVALID_RETURN_TO");
});

test("install URL: missing app slug fails closed", () => {
  const built = buildInstallUrl(config(), "/project/abc", { ...env, GITHUB_APP_SLUG: "" });
  assert.ok("code" in built);
  assert.equal(built.code, "APP_SLUG_MISSING");
});

test("setup route exists and never trusts installation_id as proof", () => {
  const page = readFileSync("src/app/github/github-app-setup/page.tsx", "utf8");
  assert.match(page, /getCurrentUser/);
  assert.match(page, /verifyInstallState/);
  assert.match(page, /reconcileUserInstallations/);
  assert.doesNotMatch(page, /searchParams\.get\("installation_id"\)/);
});

test("modal exposes real install action and client method exists", () => {
  const modal = readFileSync("src/components/workspace/GithubModal.tsx", "utf8");
  assert.match(modal, /githubApi\.installUrl/);
  assert.match(modal, /workspace\.github\.installApp/);
  const client = readFileSync("src/lib/github-client.ts", "utf8");
  assert.match(client, /installUrl:/);
});
