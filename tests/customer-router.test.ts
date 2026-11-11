import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canonicalHost,
  createForwardRequest,
  forwardedHeaders,
  handleRequest,
  railwayOrigin,
} from "../infra/cloudflare/customer-router/worker.mjs";

const ROUTER_ENV = {
  SUPABASE_URL: "https://mavly-test.supabase.co",
  SUPABASE_ANON_KEY: "test-anon-key",
};
const RAILWAY_ORIGIN = "https://service.up.railway.app";

async function withFetch(handler, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function routeLookup(railwayOrigin = RAILWAY_ORIGIN) {
  return Response.json([
    { project_id: "alpha", railway_origin: railwayOrigin },
  ]);
}

function routedRequest(path = "/") {
  return new Request(`https://alpha.mavly.xyz${path}`, {
    headers: { host: "alpha.mavly.xyz" },
  });
}

test("canonical host accepts only DNS hostnames without authority syntax", () => {
  assert.equal(canonicalHost("Alpha.mavly.xyz"), "alpha.mavly.xyz");
  assert.equal(canonicalHost("example.com."), "example.com");
  for (const invalid of [
    "",
    "localhost",
    "127.0.0.1",
    "alpha.mavly.xyz:443",
    "https://alpha.mavly.xyz",
    "alpha.mavly.xyz.evil.com",
    "a..example.com",
    "*.mavly.xyz",
    "alpha/../beta",
    "customer@example.com",
  ]) {
    assert.equal(canonicalHost(invalid), null, invalid);
  }
});

test("only a plain HTTPS Railway service origin is accepted", () => {
  assert.equal(railwayOrigin("https://mavly-app.up.railway.app"), "https://mavly-app.up.railway.app");
  assert.equal(railwayOrigin("https://edge.mavly-app.up.railway.app"), "https://edge.mavly-app.up.railway.app");
  for (const invalid of [
    "http://mavly-app.up.railway.app",
    "https://127.0.0.1",
    "https://mavly-app.up.railway.app:8443",
    "https://user:pass@mavly-app.up.railway.app",
    "https://mavly-app.up.railway.app/path",
    "https://mavly-app.up.railway.app.evil.com",
  ]) {
    assert.equal(railwayOrigin(invalid), null, invalid);
  }
});

test("the router discards caller-provided forwarding headers", () => {
  const request = new Request("https://alpha.mavly.xyz/path", {
    headers: {
      "cf-connecting-ip": "203.0.113.12",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "victim.example",
      "x-forwarded-proto": "http",
      forwarded: "for=127.0.0.1",
    },
  });
  const headers = forwardedHeaders(request, "alpha.mavly.xyz");
  assert.equal(headers.get("x-forwarded-host"), "alpha.mavly.xyz");
  assert.equal(headers.get("x-forwarded-proto"), "https");
  assert.equal(headers.get("x-forwarded-for"), "203.0.113.12");
  assert.equal(headers.get("forwarded"), null);
});

test("forwarding targets the trusted Railway origin without recursing to the tenant route", async () => {
  const request = new Request("https://alpha.mavly.xyz/a/b?x=1", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "alpha.mavly.xyz",
      "x-forwarded-host": "victim.example",
      "x-forwarded-proto": "http",
    },
    body: JSON.stringify({ ok: true }),
  });
  const forwarded = createForwardRequest(request, RAILWAY_ORIGIN, "alpha.mavly.xyz");
  assert.equal(forwarded.url, "https://service.up.railway.app/a/b?x=1");
  assert.equal(forwarded.method, "POST");
  assert.equal(forwarded.headers.get("host"), "alpha.mavly.xyz");
  assert.equal(forwarded.headers.get("x-forwarded-host"), "alpha.mavly.xyz");
  assert.equal(forwarded.headers.get("x-forwarded-proto"), "https");
  assert.deepEqual(await forwarded.json(), { ok: true });
});

test("the router preserves supported methods, path, query, and POST body upstream", async () => {
  const expectedMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  const upstreamRequests = [];
  const upstreamOptions = [];

  await withFetch(async (input, options) => {
    const request = input instanceof Request ? input : new Request(input);
    if (request.url.includes("/rest/v1/rpc/")) return routeLookup();
    upstreamRequests.push(request);
    upstreamOptions.push(options);
    return new Response("ok");
  }, async () => {
    for (const method of expectedMethods) {
      const request = new Request(`https://alpha.mavly.xyz/item?mode=${method}`, {
        method,
        headers: { host: "alpha.mavly.xyz" },
        ...(method === "GET" || method === "HEAD"
          ? {}
          : { body: method === "POST" ? "payload" : undefined }),
      });
      const response = await handleRequest(request, ROUTER_ENV);
      assert.equal(response.status, 200, method);
    }
  });

  assert.deepEqual(upstreamRequests.map((request) => request.method), expectedMethods);
  for (const request of upstreamRequests) {
    assert.equal(request.url, `https://service.up.railway.app/item?mode=${request.method}`);
    assert.equal(request.headers.get("host"), "alpha.mavly.xyz");
  }
  assert.ok(upstreamOptions.every((options) => options.cache === "no-store"));
  assert.ok(upstreamOptions.every((options) => options.redirect === "manual"));
  assert.equal(await upstreamRequests[2].text(), "payload");
});

test("spoofed Host headers and nonstandard ports are rejected before resolution", async () => {
  let fetchCount = 0;
  await withFetch(async () => {
    fetchCount += 1;
    return routeLookup();
  }, async () => {
    for (const host of ["victim.mavly.xyz", "alpha.mavly.xyz:8443"]) {
      const response = await handleRequest(
        new Request("https://alpha.mavly.xyz/", { headers: { host } }),
        ROUTER_ENV,
      );
      assert.equal(response.status, 404);
      assert.equal((await response.json()).code, "HOST_NOT_ALLOWED");
    }
  });
  assert.equal(fetchCount, 0);
});

test("invalid Railway origins fail closed without an upstream request", async () => {
  let upstreamCount = 0;
  await withFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/rpc/")) {
      return routeLookup("https://attacker.example/");
    }
    upstreamCount += 1;
    return new Response("unexpected");
  }, async () => {
    const response = await handleRequest(routedRequest("/"), ROUTER_ENV);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, "SITE_NOT_FOUND");
  });
  assert.equal(upstreamCount, 0);
});

test("Railway-origin redirects are rewritten to the public tenant hostname", async () => {
  const response = await withFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/rpc/")) return routeLookup();
    return new Response(null, {
      status: 302,
      headers: { location: "/account?next=1" },
    });
  }, () => handleRequest(routedRequest("/login"), ROUTER_ENV));

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://alpha.mavly.xyz/account?next=1");
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal(response.headers.get("cdn-cache-control"), "no-store");
  assert.equal(response.headers.get("cloudflare-cdn-cache-control"), "no-store");
});

test("redirects to other Railway origins are rejected without leaking provider URLs", async () => {
  const response = await withFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/rpc/")) return routeLookup();
    return new Response(null, {
      status: 302,
      headers: { location: "https://other.up.railway.app/private" },
    });
  }, () => handleRequest(routedRequest("/"), ROUTER_ENV));

  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, "UPSTREAM_REDIRECT_REJECTED");
  assert.equal(response.headers.get("location"), null);
});

test("external redirects are returned manually and are never followed by the Worker", async () => {
  let fetchCount = 0;
  const response = await withFetch(async (input) => {
    fetchCount += 1;
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/rpc/")) return routeLookup();
    return new Response(null, {
      status: 303,
      headers: { location: "https://login.example.net/continue" },
    });
  }, () => handleRequest(routedRequest("/login"), ROUTER_ENV));

  assert.equal(fetchCount, 2);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "https://login.example.net/continue");
});

test("unknown routes return a non-cacheable 404", async () => {
  const response = await withFetch(async () => Response.json([]), () =>
    handleRequest(routedRequest("/"), ROUTER_ENV),
  );
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "SITE_NOT_FOUND");
  assert.match(response.headers.get("cache-control"), /no-store/);
});

test("resolver and upstream failures fail closed with non-cacheable responses", async () => {
  const resolverFailure = await withFetch(async () => new Response("failed", { status: 503 }), () =>
    handleRequest(routedRequest("/"), ROUTER_ENV),
  );
  assert.equal(resolverFailure.status, 503);
  assert.equal((await resolverFailure.json()).code, "ROUTING_UNAVAILABLE");
  assert.match(resolverFailure.headers.get("cache-control"), /no-store/);

  let calls = 0;
  const upstreamFailure = await withFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/rpc/")) return routeLookup();
    calls += 1;
    throw new Error("upstream unavailable");
  }, () => handleRequest(routedRequest("/"), ROUTER_ENV));
  assert.equal(calls, 1);
  assert.equal(upstreamFailure.status, 502);
  assert.equal((await upstreamFailure.json()).code, "UPSTREAM_UNAVAILABLE");
});

test("custom hosts are refused until Cloudflare ingress is configured", async () => {
  const response = await handleRequest(new Request("https://customer.example/path"), {});
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "This customer site is not available.",
    code: "HOST_NOT_ALLOWED",
  });
});
