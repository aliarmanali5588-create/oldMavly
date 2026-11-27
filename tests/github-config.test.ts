import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import {
  githubIntegrationConfig,
  GITHUB_OAUTH_CALLBACK_PATH,
} from "../src/lib/integrations/github/config";
import type { GithubConfigIssueCode } from "../src/lib/integrations/github/config-contract";
import { requireGithubConfig } from "../src/lib/integrations/github/http";
import { buildAuthorizeUrl } from "../src/lib/integrations/github/oauth";

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_APP_CLIENT_ID: "Iv1.test-client",
    GITHUB_APP_CLIENT_SECRET: "test-client-secret",
    GITHUB_OAUTH_REDIRECT_URI: "https://mavly.example/auth/github/callback",
    MAVLY_INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    VERCEL_ENV: "production",
    ...overrides,
  } as unknown as NodeJS.ProcessEnv;
}

test("a valid GitHub App configuration resolves without exposing a value", () => {
  const result = githubIntegrationConfig(validEnv());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.config.clientId, "Iv1.test-client");
  assert.equal(result.config.redirectUri, "https://mavly.example/auth/github/callback");
  assert.equal(result.config.encryptionKey.length, 32);
  assert.equal(result.diagnostics.status, "ready");
  assert.equal(result.diagnostics.runtime, "production");
  assert.deepEqual(result.diagnostics.issues, []);
  assert.equal(
    JSON.stringify(result.diagnostics).includes("test-client-secret"),
    false,
  );
  assert.equal(
    JSON.stringify(result.diagnostics).includes(result.config.encryptionKey.toString("base64")),
    false,
  );
});

test("the callback URL is exact: path, query, scheme and credentials are validated", () => {
  const cases: Array<{ value: string; code: GithubConfigIssueCode }> = [
    { value: "https://mavly.example/auth/github/callback/", code: "REDIRECT_URI_WRONG_PATH" },
    { value: "https://mavly.example/", code: "REDIRECT_URI_WRONG_PATH" },
    { value: "/auth/github/callback", code: "REDIRECT_URI_INVALID" },
    {
      value: "https://mavly.example/auth/github/callback?next=x",
      code: "REDIRECT_URI_QUERY_OR_FRAGMENT",
    },
    {
      value: "https://mavly.example/auth/github/callback#x",
      code: "REDIRECT_URI_QUERY_OR_FRAGMENT",
    },
    { value: "http://mavly.example/auth/github/callback", code: "REDIRECT_URI_INSECURE" },
    {
      value: "https://user:pass@mavly.example/auth/github/callback",
      code: "REDIRECT_URI_CREDENTIALS",
    },
  ];

  for (const entry of cases) {
    const result = githubIntegrationConfig(validEnv({ GITHUB_OAUTH_REDIRECT_URI: entry.value }));
    assert.equal(result.ok, false, entry.value);
    if (result.ok) continue;
    assert.equal(result.diagnostics.requirements.redirectUri, "invalid");
    assert.equal(result.diagnostics.issues[0]?.code, entry.code, entry.value);
  }

  const local = githubIntegrationConfig(
    validEnv({ GITHUB_OAUTH_REDIRECT_URI: "http://localhost:3000/auth/github/callback" }),
  );
  assert.equal(local.ok, true);
});

test("the encryption key must be canonical base64 for exactly 32 bytes", () => {
  const key = randomBytes(32);
  const accepted = [
    key.toString("base64"),
    key.toString("base64url"),
    `  ${key.toString("base64")}  `,
  ];
  for (const value of accepted) {
    const result = githubIntegrationConfig(
      validEnv({ MAVLY_INTEGRATION_ENCRYPTION_KEY: value }),
    );
    assert.equal(result.ok, true, value);
    if (result.ok) assert.equal(result.config.encryptionKey.length, 32);
  }

  const rejected: Array<{ value: string; code: GithubConfigIssueCode }> = [
    { value: "", code: "ENCRYPTION_KEY_MISSING" },
    { value: key.toString("hex"), code: "ENCRYPTION_KEY_INVALID_ENCODING" },
    { value: `"${key.toString("base64")}"`, code: "ENCRYPTION_KEY_INVALID_ENCODING" },
    {
      value: `${key.toString("base64").slice(0, 20)}\n${key.toString("base64").slice(20)}`,
      code: "ENCRYPTION_KEY_INVALID_ENCODING",
    },
    { value: randomBytes(16).toString("base64"), code: "ENCRYPTION_KEY_WRONG_LENGTH" },
  ];
  for (const entry of rejected) {
    const result = githubIntegrationConfig(
      validEnv({ MAVLY_INTEGRATION_ENCRYPTION_KEY: entry.value }),
    );
    assert.equal(result.ok, false, entry.code);
    if (result.ok) continue;
    assert.equal(result.diagnostics.requirements.encryptionKey !== "valid", true);
    assert.equal(result.diagnostics.issues[0]?.code, entry.code);
  }
});

test("multiple failures are reported by field, in a stable order", () => {
  const result = githubIntegrationConfig(
    validEnv({
      GITHUB_APP_CLIENT_ID: "   ",
      GITHUB_APP_CLIENT_SECRET: "a\nb",
      GITHUB_OAUTH_REDIRECT_URI: "",
      MAVLY_INTEGRATION_ENCRYPTION_KEY: "short",
    }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;

  assert.deepEqual(
    result.diagnostics.issues.map((item) => item.code),
    [
      "CLIENT_ID_MISSING",
      "CLIENT_SECRET_INVALID",
      "REDIRECT_URI_MISSING",
      "ENCRYPTION_KEY_WRONG_LENGTH",
    ],
  );
  assert.equal(result.diagnostics.status, "unavailable");
  assert.equal(result.diagnostics.runtime, "production");
});

test("the environment is read per call, so a corrected runtime is observed immediately", () => {
  const first = githubIntegrationConfig(
    validEnv({ GITHUB_APP_CLIENT_ID: "Iv1.first" }),
  );
  const second = githubIntegrationConfig(
    validEnv({ GITHUB_APP_CLIENT_ID: "Iv1.second" }),
  );
  assert.equal(first.ok && first.config.clientId, "Iv1.first");
  assert.equal(second.ok && second.config.clientId, "Iv1.second");
});

test("the authorize URL carries the exact validated callback and PKCE challenge", () => {
  const result = githubIntegrationConfig(validEnv());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const url = new URL(
    buildAuthorizeUrl(result.config, "state-value", "challenge-value"),
  );
  assert.equal(url.pathname, "/login/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "Iv1.test-client");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    "https://mavly.example/auth/github/callback",
  );
  assert.equal(url.searchParams.get("state"), "state-value");
  assert.equal(url.searchParams.get("code_challenge"), "challenge-value");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(GITHUB_OAUTH_CALLBACK_PATH, "/auth/github/callback");
});

test("requireGithubConfig returns safe diagnostic metadata, never a secret", async () => {
  const names = [
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_OAUTH_REDIRECT_URI",
    "MAVLY_INTEGRATION_ENCRYPTION_KEY",
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));

  const secret = "distinct-secret-marker";
  const key = randomBytes(32).toString("base64");
  try {
    for (const name of names) delete process.env[name];
    process.env.GITHUB_APP_CLIENT_ID = "Iv1.test-client";
    process.env.GITHUB_APP_CLIENT_SECRET = secret;
    process.env.GITHUB_OAUTH_REDIRECT_URI = "https://mavly.example/auth/github/callback/";
    process.env.MAVLY_INTEGRATION_ENCRYPTION_KEY = key;

    const result = requireGithubConfig();
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.response.status, 503);
    assert.equal(
      result.response.headers.get("cache-control"),
      "private, no-store, max-age=0",
    );

    const raw = await result.response.text();
    const body = JSON.parse(raw) as {
      ok: boolean;
      code: string;
      config: {
        status: string;
        runtime: string;
        issues: Array<{ field: string; code: string }>;
      };
    };
    assert.equal(body.ok, false);
    assert.equal(body.code, "GITHUB_INTEGRATION_NOT_CONFIGURED");
    assert.deepEqual(body.config.issues.map((item) => item.code), [
      "REDIRECT_URI_WRONG_PATH",
    ]);
    assert.equal(body.config.issues[0]?.field, "redirectUri");
    assert.equal(raw.includes(secret), false);
    assert.equal(raw.includes(key), false);
  } finally {
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
