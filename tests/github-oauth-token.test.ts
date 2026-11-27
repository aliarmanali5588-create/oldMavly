import assert from "node:assert/strict";
import { test } from "node:test";

import type { GithubIntegrationConfig } from "../src/lib/integrations/github/config";
import {
  exchangeAuthorizationCode,
  getRepositoryState,
  refreshAccessToken,
} from "../src/lib/integrations/github/oauth";

const config: GithubIntegrationConfig = {
  clientId: "Iv1.test-client",
  clientSecret: "test-client-secret",
  redirectUri: "https://mavly.example/auth/github/callback",
  encryptionKey: Buffer.alloc(32, 7),
};

type FetchCall = { url: string; init?: RequestInit };

async function withFetch<T>(
  handler: (url: string, init?: RequestInit) => Response,
  run: (calls: FetchCall[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test("the authorization code is exchanged with the exact PKCE verifier and callback", async () => {
  await withFetch(
    () =>
      new Response(
        JSON.stringify({
          access_token: "ghu_test",
          refresh_token: "ghr_test",
          expires_in: 3600,
          scope: "repo",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async (calls) => {
      const result = await exchangeAuthorizationCode(
        config,
        "auth-code",
        "pkce-verifier",
      );
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.data.accessToken, "ghu_test");
      assert.equal(result.data.refreshToken, "ghr_test");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, "https://github.com/login/oauth/access_token");

      const body = JSON.parse(String(calls[0]?.init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      assert.equal(body.client_id, config.clientId);
      assert.equal(body.code, "auth-code");
      assert.equal(body.code_verifier, "pkce-verifier");
      assert.equal(body.redirect_uri, config.redirectUri);
    },
  );
});

test("a non-JSON 401 from the token endpoint is still an authorization failure", async () => {
  await withFetch(
    () => new Response("Bad credentials", { status: 401 }),
    async () => {
      const exchanged = await exchangeAuthorizationCode(config, "code", "verifier");
      assert.equal(exchanged.ok, false);
      if (exchanged.ok) return;
      assert.equal(exchanged.code, "github_unauthorized");
    },
  );
});

test("a provider error body refines the status without being returned", async () => {
  await withFetch(
    () =>
      new Response(
        JSON.stringify({ error: "bad_verification_code", error_description: "expired" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    async () => {
      const result = await exchangeAuthorizationCode(config, "code", "verifier");
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "github_unauthorized");
      assert.equal("expired" in result, false);
      assert.equal(JSON.stringify(result).includes("expired"), false);
    },
  );
});

test("refresh failures classify from status even with an empty body", async () => {
  await withFetch(
    () => new Response("", { status: 403 }),
    async () => {
      const result = await refreshAccessToken(config, "ghr_test");
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "github_forbidden");
    },
  );
});

test("a rate-limit refresh response maps to a retryable failure", async () => {
  await withFetch(
    () =>
      new Response(JSON.stringify({ error: "API rate limit exceeded" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    async () => {
      const result = await refreshAccessToken(config, "ghr_test");
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "github_rate_limited");
    },
  );
});

test("repository state reports the immutable id and current visibility", async () => {
  await withFetch(
    () =>
      new Response(
        JSON.stringify({
          id: 4242,
          private: true,
          default_branch: "main",
          size: 0,
          pushed_at: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async (calls) => {
      const result = await getRepositoryState("ghu_test", "owner", "repo");
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.data.id, 4242);
      assert.equal(result.data.private, true);
      assert.equal(result.data.empty, true);
      assert.equal(calls[0]?.url, "https://api.github.com/repos/owner/repo");
    },
  );
});
