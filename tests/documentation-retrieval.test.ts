import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkUrlShape,
  checkHostAllowlist,
  hostMatchesDomain,
  isBlockedAddress,
  guardDocumentationUrl,
  guardRedirect,
  MAX_URL_LENGTH,
} from "../src/lib/documentation/sanitization";
import {
  extractDocumentation,
  extractStatedVersion,
  decodeEntities,
  approximateTokens,
  MAX_HTML_BYTES,
} from "../src/lib/documentation/extraction";
import {
  versionFromRange,
  majorOf,
  parseManifest,
  parsePackageLock,
  parsePnpmLock,
  parseYarnLock,
  detectVersions,
  detectVersion,
} from "../src/lib/documentation/version-detection";

// ═══ URL shape ══════════════════════════════════════════════════════════════

test("https URLs are accepted", () => {
  const result = checkUrlShape("https://nextjs.org/docs/app");
  assert.equal(result.ok, true);
});

test("http is refused, because documentation can be rewritten in transit", () => {
  const result = checkUrlShape("http://nextjs.org/docs");
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_url");
});

test("other schemes are refused", () => {
  for (const url of [
    "file:///etc/passwd",
    "ftp://example.com/doc",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "gopher://example.com",
  ]) {
    const result = checkUrlShape(url);
    assert.equal(result.ok, false, `${url} must be refused`);
  }
});

test("embedded credentials are refused", () => {
  const result = checkUrlShape("https://user:pass@nextjs.org/docs");
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_url");
});

test("empty and unparseable URLs are refused", () => {
  for (const url of ["", "   ", "not a url", "https://"]) {
    assert.equal(checkUrlShape(url).ok, false, `${JSON.stringify(url)} must be refused`);
  }
});

test("overlong URLs are refused before parsing", () => {
  const long = `https://nextjs.org/${"a".repeat(MAX_URL_LENGTH)}`;
  const result = checkUrlShape(long);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "too_long");
});

test("fragments are stripped so cache keys stay stable", () => {
  const result = checkUrlShape("https://nextjs.org/docs#section");
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.url.hash, "");
});

// ═══ Host allowlist ═════════════════════════════════════════════════════════

test("exact host matches", () => {
  assert.equal(hostMatchesDomain("nextjs.org", "nextjs.org"), true);
});

test("subdomains match on a dot boundary", () => {
  assert.equal(hostMatchesDomain("docs.nextjs.org", "nextjs.org"), true);
  assert.equal(hostMatchesDomain("a.b.nextjs.org", "nextjs.org"), true);
});

test("a lookalike host does not match", () => {
  // The classic allowlist bypass: the domain appears as a prefix or suffix.
  assert.equal(hostMatchesDomain("notnextjs.org", "nextjs.org"), false);
  assert.equal(hostMatchesDomain("nextjs.org.evil.com", "nextjs.org"), false);
  assert.equal(hostMatchesDomain("evil.com/nextjs.org", "nextjs.org"), false);
});

test("case and trailing dots are normalised", () => {
  assert.equal(hostMatchesDomain("NEXTJS.ORG", "nextjs.org"), true);
  assert.equal(hostMatchesDomain("nextjs.org.", "nextjs.org"), true);
});

test("allowlist reports which domain matched", () => {
  const decision = checkHostAllowlist("docs.railway.app", ["nextjs.org", "railway.app"]);
  assert.equal(decision.allowed, true);
  assert.equal(decision.matchedDomain, "railway.app");
});

test("an unlisted host is refused", () => {
  const decision = checkHostAllowlist("evil.com", ["nextjs.org"]);
  assert.equal(decision.allowed, false);
  assert.equal(decision.matchedDomain, null);
});

// ═══ Address blocking ═══════════════════════════════════════════════════════

test("loopback is blocked in every IPv4 form", () => {
  for (const address of ["127.0.0.1", "127.1.2.3", "127.255.255.255"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("private ranges are blocked", () => {
  for (const address of [
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "192.168.255.255",
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("the cloud metadata endpoint is blocked", () => {
  // 169.254.169.254 is the AWS/GCP/Azure instance metadata service.
  assert.equal(isBlockedAddress("169.254.169.254"), true);
  assert.equal(isBlockedAddress("169.254.0.1"), true);
});

test("CGNAT, benchmarking and multicast are blocked", () => {
  for (const address of ["100.64.0.1", "100.127.255.255", "198.18.0.1", "224.0.0.1", "240.0.0.1", "255.255.255.255"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("0.0.0.0 is blocked", () => {
  assert.equal(isBlockedAddress("0.0.0.0"), true);
  assert.equal(isBlockedAddress("0.1.2.3"), true);
});

test("public addresses are allowed", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "76.76.21.21", "104.18.0.1"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test("IPv6 loopback, link-local and unique-local are blocked", () => {
  for (const address of ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("IPv4-mapped IPv6 cannot smuggle loopback past the check", () => {
  // ::ffff:127.0.0.1 reaches loopback; a naive IPv6 check would miss it.
  assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedAddress("::ffff:169.254.169.254"), true);
  assert.equal(isBlockedAddress("::ffff:8.8.8.8"), false);
});

test("IPv6 zone ids do not bypass the check", () => {
  assert.equal(isBlockedAddress("fe80::1%eth0"), true);
});

test("unparseable addresses fail closed", () => {
  for (const address of ["", "not-an-ip", "999.999.999.999", "1.2.3"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

// ═══ Combined gate ══════════════════════════════════════════════════════════

const ALLOWED = ["nextjs.org", "railway.app"];

test("a public allowlisted host passes all three checks", async () => {
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => ["76.76.21.21"],
  });
  assert.equal(result.ok, true);
});

test("an allowlisted host resolving to a private address is refused", async () => {
  // DNS rebinding: the hostname is fine, the address is not.
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => ["10.0.0.5"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_address");
});

test("one bad address among good ones refuses the whole fetch", async () => {
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => ["76.76.21.21", "127.0.0.1"],
  });
  assert.equal(result.ok, false);
});

test("no resolver means no fetch, not a skipped check", async () => {
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_address");
});

test("a host that does not resolve is refused", async () => {
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => [],
  });
  assert.equal(result.ok, false);
});

test("a resolver that throws is refused", async () => {
  const result = await guardDocumentationUrl("https://nextjs.org/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => {
      throw new Error("DNS down");
    },
  });
  assert.equal(result.ok, false);
});

test("a literal private IP in the URL is refused without resolution", async () => {
  const result = await guardDocumentationUrl("https://127.0.0.1/docs", {
    allowedDomains: ["127.0.0.1"],
    resolve: async () => ["8.8.8.8"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_address");
});

test("a non-allowlisted host is refused even when it resolves publicly", async () => {
  const result = await guardDocumentationUrl("https://evil.com/docs", {
    allowedDomains: ALLOWED,
    resolve: async () => ["8.8.8.8"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "blocked_url");
});

test("redirects are revalidated, so an allowlisted host cannot bounce to an internal one", async () => {
  const from = new URL("https://nextjs.org/docs");
  const result = await guardRedirect("http://169.254.169.254/latest/meta-data/", from, {
    allowedDomains: ALLOWED,
    resolve: async () => ["8.8.8.8"],
  });
  assert.equal(result.ok, false);
});

test("a redirect to another allowlisted host is permitted", async () => {
  const from = new URL("https://nextjs.org/docs");
  const result = await guardRedirect("https://railway.app/docs", from, {
    allowedDomains: ALLOWED,
    resolve: async () => ["8.8.8.8"],
  });
  assert.equal(result.ok, true);
});

// ═══ Extraction ═════════════════════════════════════════════════════════════

const SAMPLE_PAGE = `<!doctype html>
<html><head>
  <title>Route Handlers — Next.js Documentation</title>
  <script>window.__SECRET = "must not appear";</script>
  <style>.x { color: red }</style>
</head><body>
  <nav><a href="/">Home</a><a href="/docs">Docs</a></nav>
  <h1>Route Handlers</h1>
  <p>Route Handlers let you create request handlers using the Web Request and Response APIs.</p>
  <h2>Usage</h2>
  <p>Export an async function named after the HTTP method.</p>
  <pre><code>export async function GET(request) {
  return Response.json({ ok: true });
}</code></pre>
  <h2>Version notes</h2>
  <p>Available since Next.js 13.2.</p>
  <footer>Copyright Next.js</footer>
</body></html>`;

test("scripts and styles never reach the extracted text", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  const all = result.chunks.map((chunk) => chunk.text).join("\n");
  assert.equal(all.includes("__SECRET"), false);
  assert.equal(all.includes("must not appear"), false);
  assert.equal(all.includes("color: red"), false);
});

test("navigation and footer boilerplate are dropped", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  const all = result.chunks.map((chunk) => chunk.text).join("\n");
  assert.equal(all.includes("Copyright Next.js"), false);
});

test("the title is extracted", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  assert.match(result.title, /Route Handlers/);
});

test("headings become the chunk path, so an excerpt says where it came from", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  const paths = result.chunks.map((chunk) => chunk.headingPath.join(" > "));
  assert.ok(paths.some((path) => path.includes("Route Handlers")), `paths: ${paths.join(" | ")}`);
  assert.ok(paths.some((path) => path.includes("Usage")), `paths: ${paths.join(" | ")}`);
});

test("code blocks are extracted verbatim and separately from prose", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  const code = result.chunks.flatMap((chunk) => chunk.code);
  assert.ok(code.some((block) => block.includes("export async function GET")), code.join("\n---\n"));
  // The code must not be left inline in the prose.
  const prose = result.chunks.map((chunk) => chunk.text).join("\n");
  assert.equal(prose.includes("export async function GET"), false);
});

test("the output is plain text, never markup", () => {
  const result = extractDocumentation(SAMPLE_PAGE);
  for (const chunk of result.chunks) {
    assert.equal(/<[a-z][^>]*>/i.test(chunk.text), false, `markup leaked: ${chunk.text.slice(0, 80)}`);
  }
});

test("a content hash is produced and is stable for identical input", () => {
  const a = extractDocumentation(SAMPLE_PAGE);
  const b = extractDocumentation(SAMPLE_PAGE);
  assert.match(a.contentHash, /^[a-f0-9]{64}$/);
  assert.equal(a.contentHash, b.contentHash);
});

test("different content produces a different hash", () => {
  const a = extractDocumentation(SAMPLE_PAGE);
  const b = extractDocumentation(SAMPLE_PAGE.replace("Route Handlers", "Middleware"));
  assert.notEqual(a.contentHash, b.contentHash);
});

test("an oversized page is refused rather than loaded", () => {
  const huge = `<html><body>${"a".repeat(MAX_HTML_BYTES + 100)}</body></html>`;
  const result = extractDocumentation(huge);
  assert.equal(result.chunks.length, 0);
  assert.ok(result.warnings.some((warning) => warning.includes("exceeded")));
});

test("a page with no usable text reports a warning instead of pretending", () => {
  const result = extractDocumentation("<html><body><script>var x=1;</script></body></html>");
  assert.equal(result.chunks.length, 0);
  assert.ok(result.warnings.some((warning) => warning.includes("No documentation text")));
});

test("unclosed script tags cannot leak their contents", () => {
  const result = extractDocumentation(
    "<html><body><p>Real docs</p><script>var secret = 'leak';",
  );
  const all = result.chunks.map((chunk) => chunk.text).join("\n");
  assert.equal(all.includes("leak"), false);
  assert.ok(all.includes("Real docs"));
});

test("entities are decoded", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#65; &#x42;"), "a & b <c> A B");
  assert.equal(decodeEntities("&unknown;"), "&unknown;");
});

test("the maxChars option bounds the returned text", () => {
  const result = extractDocumentation(SAMPLE_PAGE, { maxChars: 40 });
  const total = result.chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
  assert.ok(total <= 40, `expected <= 40, got ${total}`);
});

test("token estimates are conservative", () => {
  assert.equal(approximateTokens("abcd"), 1);
  assert.equal(approximateTokens("a".repeat(400)), 100);
});

test("a stated version is only read from explicit metadata", () => {
  assert.equal(
    extractStatedVersion('<meta name="docsearch:version" content="14.2.3">'),
    "14.2.3",
  );
  assert.equal(extractStatedVersion('<div data-version="16.0.0"></div>'), "16.0.0");
  // Prose mentioning a version is not a statement about the page's version.
  assert.equal(extractStatedVersion("<p>This works in Next.js 16.</p>"), null);
});

// ═══ Version detection ══════════════════════════════════════════════════════

test("ranges resolve to their minimum version", () => {
  assert.equal(versionFromRange("^14.2.3"), "14.2.3");
  assert.equal(versionFromRange("~1.2"), "1.2.0");
  assert.equal(versionFromRange(">=13 <15"), "13.0.0");
  assert.equal(versionFromRange("14"), "14.0.0");
  assert.equal(versionFromRange("16.4.6"), "16.4.6");
});

test("unpinnable ranges return null rather than a guess", () => {
  for (const range of ["*", "latest", "next", "", "workspace:*", "file:../x", "npm:other@1.0.0", "git+https://x/y"]) {
    assert.equal(versionFromRange(range), null, range);
  }
});

test("major version is extracted", () => {
  assert.equal(majorOf("14.2.3"), 14);
  assert.equal(majorOf("16.0.0-canary.1"), 16);
  assert.equal(majorOf(null), null);
});

test("a manifest is parsed into dependency sections", () => {
  const manifest = parseManifest(
    JSON.stringify({
      dependencies: { next: "^14.2.3", react: "^18.3.1" },
      devDependencies: { typescript: "^5.8.3" },
      packageManager: "pnpm@9.0.0",
    }),
  );
  assert.notEqual(manifest, null);
  assert.equal(manifest?.dependencies.next, "^14.2.3");
  assert.equal(manifest?.devDependencies.typescript, "^5.8.3");
  assert.equal(manifest?.packageManager, "pnpm@9.0.0");
});

test("a malformed manifest is rejected, not half-read", () => {
  assert.equal(parseManifest("{not json"), null);
  assert.equal(parseManifest("[]"), null);
  assert.equal(parseManifest("null"), null);
});

test("package-lock v3 resolved versions are read", () => {
  const lock = parsePackageLock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app" },
        "node_modules/next": { version: "14.2.3" },
        "node_modules/@types/node": { version: "24.0.4" },
        "node_modules/next/node_modules/nested": { version: "9.9.9" },
      },
    }),
  );
  assert.equal(lock.get("next"), "14.2.3");
  assert.equal(lock.get("@types/node"), "24.0.4");
  // Nested installs are not the project's own dependency.
  assert.equal(lock.get("nested"), undefined);
});

test("package-lock v1 resolved versions are read", () => {
  const lock = parsePackageLock(
    JSON.stringify({ lockfileVersion: 1, dependencies: { next: { version: "13.5.6" } } }),
  );
  assert.equal(lock.get("next"), "13.5.6");
});

test("pnpm lock resolved versions are read", () => {
  const lock = parsePnpmLock(
    [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      next:",
      "        specifier: ^14.2.3",
      "        version: 14.2.3",
      "packages:",
      "  next@14.2.3:",
      "    resolution: {integrity: sha512-abc}",
    ].join("\n"),
  );
  assert.equal(lock.get("next"), "14.2.3");
});

test("yarn v1 lock resolved versions are read", () => {
  const lock = parseYarnLock(
    [
      '# yarn lockfile v1',
      "",
      'next@^14.0.0, next@^14.2.0:',
      '  version "14.2.3"',
      '  resolved "https://registry.yarnpkg.com/next/-/next-14.2.3.tgz"',
      "",
      'react@^18.0.0:',
      '  version "18.3.1"',
    ].join("\n"),
  );
  assert.equal(lock.get("next"), "14.2.3");
  assert.equal(lock.get("react"), "18.3.1");
});

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({
    dependencies: { next: "^14.2.3", react: "^18.3.1" },
    devDependencies: { typescript: "^5.8.3" },
  }),
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "node_modules/next": { version: "14.2.7" },
      "node_modules/react": { version: "18.3.1" },
      "node_modules/typescript": { version: "5.8.3" },
    },
  }),
};

const readFile = async (path: string) => FILES[path] ?? null;

test("the lockfile wins over the manifest, because it is what is installed", async () => {
  const result = await detectVersions({ readFile, packages: ["next"] });
  const next = result.versions.get("next");
  assert.equal(next?.version, "14.2.7");
  assert.equal(next?.exact, true);
  assert.equal(next?.source, "lockfile");
});

test("the declared range is preserved alongside the resolved version", async () => {
  const result = await detectVersions({ readFile, packages: ["next"] });
  assert.equal(result.versions.get("next")?.declaredRange, "^14.2.3");
});

test("without a lockfile the version is a range minimum and marked inexact", async () => {
  const result = await detectVersions({
    readFile: async (path) => (path === "package.json" ? FILES["package.json"] : null),
    packages: ["next"],
  });
  const next = result.versions.get("next");
  assert.equal(next?.version, "14.2.3");
  assert.equal(next?.exact, false);
  assert.equal(next?.source, "manifest");
  assert.ok(result.warnings.some((warning) => warning.includes("No lockfile")));
});

test("a package that is not a dependency is reported as unknown, not absent", async () => {
  const result = await detectVersions({ readFile, packages: ["svelte"] });
  const svelte = result.versions.get("svelte");
  assert.equal(svelte?.version, null);
  assert.equal(svelte?.source, "none");
});

test("every dependency is resolved when no package list is given", async () => {
  const result = await detectVersions({ readFile });
  assert.equal(result.versions.size, 3);
  assert.equal(result.versions.get("typescript")?.version, "5.8.3");
});

test("a missing manifest is reported, not silently ignored", async () => {
  const result = await detectVersions({ readFile: async () => null, packages: ["next"] });
  assert.ok(result.warnings.some((warning) => warning.includes("No package.json")));
});

test("consulted files are recorded for the audit trail", async () => {
  const result = await detectVersions({ readFile, packages: ["next"] });
  assert.ok(result.consulted.includes("package.json"));
  assert.ok(result.consulted.includes("package-lock.json"));
});

test("detectVersion returns one package's version", async () => {
  const next = await detectVersion(readFile, "next");
  assert.equal(next?.version, "14.2.7");
});
