import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canonicalHost,
  createForwardRequest,
  forwardedHeaders,
  handleRequest,
  railwayOrigin,
} from "../infra/cloudflare/customer-router/worker.mjs";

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

test("forwarding preserves the customer URL while replacing spoofable headers", async () => {
  const request = new Request("https://alpha.mavly.xyz/a/b?x=1", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-host": "victim.example",
      "x-forwarded-proto": "http",
    },
    body: JSON.stringify({ ok: true }),
  });
  const forwarded = createForwardRequest(request, "alpha.mavly.xyz");
  assert.equal(forwarded.url, request.url);
  assert.equal(forwarded.method, "POST");
  assert.equal(forwarded.headers.get("x-forwarded-host"), "alpha.mavly.xyz");
  assert.equal(forwarded.headers.get("x-forwarded-proto"), "https");
  assert.deepEqual(await forwarded.json(), { ok: true });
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
