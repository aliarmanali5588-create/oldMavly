import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MemoryDocumentationCache,
  buildCacheEntry,
  cacheKey,
  classifyPage,
  isFresh,
  isUsableAsStale,
  asStale,
  DEFAULT_TTL_SECONDS,
} from "../src/lib/documentation/cache";
import {
  readDocumentationConfig,
  isDocumentationProject,
  parseDocumentationCohort,
  documentationRefusal,
  DEFAULT_DOCUMENTATION_CONFIG,
} from "../src/lib/documentation/config";
import {
  DocumentationProviderRegistry,
  buildProviderRegistry,
} from "../src/lib/documentation/registry";
import {
  DocumentationService,
  DocumentationBudget,
  rankCandidates,
  toContextBlocks,
  renderContextBlocks,
} from "../src/lib/documentation/service";
import {
  OfficialDocsProvider,
  compareVersions,
  versionFromUrl,
  tokenize,
  scoreOverlap,
  OFFICIAL_DOC_SITES,
} from "../src/lib/documentation/providers/official-docs";
import type {
  DocumentationProvider,
  DocumentationResult,
  DocumentationCandidate,
} from "../src/lib/documentation/types";

// ═══ Version comparison ═════════════════════════════════════════════════════

test("an identical version is an exact match", () => {
  assert.equal(compareVersions("14.2.3", "14.2.3"), "exact");
});

test("the same major with a different patch is a major match, not exact", () => {
  assert.equal(compareVersions("14.2.3", "14.2.7"), "major");
});

test("a different major is a mismatch, never 'latest'", () => {
  // The whole point: Next.js 16 docs must not be handed to a Next.js 14 project.
  assert.equal(compareVersions("14.2.3", "16.0.0"), "mismatch");
  assert.notEqual(compareVersions("14.2.3", "16.0.0"), "latest");
});

test("an unstated version is unknown, not a match", () => {
  assert.equal(compareVersions("14.2.3", null), "unknown");
  assert.equal(compareVersions(null, "14.2.3"), "unknown");
  assert.equal(compareVersions(null, null), "unknown");
});

test("a version can be read from a documentation URL", () => {
  assert.equal(versionFromUrl("https://tailwindcss.com/docs/v14/installation"), "14.0.0");
  assert.equal(versionFromUrl("https://nodejs.org/docs/latest-v20.x/api/fs.html"), "20.0.0");
  assert.equal(versionFromUrl("https://nextjs.org/docs/app"), null);
});

// ═══ Config ═════════════════════════════════════════════════════════════════

test("documentation is off by default", () => {
  const config = readDocumentationConfig({} as NodeJS.ProcessEnv);
  assert.equal(config.enabled, false);
  assert.equal(config.reason, "disabled");
  assert.equal(DEFAULT_DOCUMENTATION_CONFIG.enabled, false);
});

test("the flag enables it", () => {
  const config = readDocumentationConfig({
    MAVLY_DOCUMENTATION_ENABLED: "1",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.enabled, true);
});

test("version matching is required by default", () => {
  const config = readDocumentationConfig({} as NodeJS.ProcessEnv);
  assert.equal(config.requireVersionMatch, true);
});

test("version matching can only be relaxed deliberately", () => {
  const config = readDocumentationConfig({
    MAVLY_DOCUMENTATION_ALLOW_VERSION_MISMATCH: "1",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.requireVersionMatch, false);
});

test("bounds are clamped, so a bad env value cannot remove the limits", () => {
  const config = readDocumentationConfig({
    MAVLY_DOCUMENTATION_ENABLED: "1",
    MAVLY_DOCUMENTATION_MAX_RESULTS: "9999",
    MAVLY_DOCUMENTATION_MAX_CHARS: "99999999",
    MAVLY_DOCUMENTATION_RUN_BUDGET: "99999",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.maxResults, 20);
  assert.equal(config.maxContentChars, 60_000);
  assert.equal(config.perRunPageBudget, 50);
});

test("a negative or nonsense bound falls back rather than disabling the limit", () => {
  const config = readDocumentationConfig({
    MAVLY_DOCUMENTATION_MAX_RESULTS: "-5",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.maxResults, 5);
});

test("cohort parsing handles all, lists and absence", () => {
  assert.equal(parseDocumentationCohort(undefined), null);
  assert.equal(parseDocumentationCohort(""), null);
  assert.equal(parseDocumentationCohort("*"), "all");
  const set = parseDocumentationCohort("p1, p2");
  assert.ok(set instanceof Set);
  assert.equal(set.has("p1"), true);
  assert.equal(set.has("p2"), true);
});

test("a project outside the cohort is refused even when the flag is on", () => {
  const env = {
    MAVLY_DOCUMENTATION_ENABLED: "1",
    MAVLY_DOCUMENTATION_PROJECTS: "allowed-project",
  } as unknown as NodeJS.ProcessEnv;
  assert.equal(isDocumentationProject("allowed-project", env), true);
  assert.equal(isDocumentationProject("other-project", env), false);
});

test("the flag alone is the gate when no cohort is configured", () => {
  const env = { MAVLY_DOCUMENTATION_ENABLED: "1" } as unknown as NodeJS.ProcessEnv;
  assert.equal(isDocumentationProject("any-project", env), true);
});

test("a disabled flag refuses every project", () => {
  assert.equal(isDocumentationProject("any", {} as NodeJS.ProcessEnv), false);
});

test("refusals explain themselves", () => {
  assert.match(documentationRefusal("disabled"), /disabled/i);
  assert.match(documentationRefusal("not_in_cohort"), /cohort/i);
});

// ═══ Cache ══════════════════════════════════════════════════════════════════

function makeResult(overrides: Partial<DocumentationResult> = {}): DocumentationResult {
  return {
    source: { provider: "official-docs", name: "Next.js official documentation", official: true, strategy: "index" },
    canonicalUrl: "https://nextjs.org/docs/app",
    title: "Routing",
    packageName: "next",
    version: "14.2.3",
    versionMatch: "exact",
    versionSource: "page-metadata",
    publishedAt: null,
    retrievedAt: new Date().toISOString(),
    contentHash: "a".repeat(64),
    chunks: [{ text: "Route handlers.", headingPath: ["Routing"], code: [], approximateTokens: 4 }],
    warnings: [],
    stale: false,
    cacheStatus: "miss",
    ...overrides,
  };
}

test("the cache key includes the version, so 14 and 16 never collide", () => {
  const a = cacheKey({ provider: "official-docs", canonicalUrl: "https://nextjs.org/docs", version: "14.2.3" });
  const b = cacheKey({ provider: "official-docs", canonicalUrl: "https://nextjs.org/docs", version: "16.0.0" });
  assert.notEqual(a, b);
});

test("an unversioned key is distinct from a versioned one", () => {
  const a = cacheKey({ provider: "p", canonicalUrl: "u", version: null });
  const b = cacheKey({ provider: "p", canonicalUrl: "u", version: "14.0.0" });
  assert.notEqual(a, b);
  assert.match(a, /unversioned/);
});

test("a fresh entry is fresh, an old one is not", () => {
  const now = 1_000_000;
  const entry = buildCacheEntry({
    provider: "official-docs",
    result: makeResult(),
    kind: "general",
    now,
  });
  assert.equal(isFresh(entry, now + 1000), true);
  assert.equal(isFresh(entry, now + DEFAULT_TTL_SECONDS.general * 1000 + 1), false);
});

test("release notes expire far sooner than versioned pages", () => {
  assert.ok(DEFAULT_TTL_SECONDS["release-notes"] < DEFAULT_TTL_SECONDS.versioned);
  assert.ok(DEFAULT_TTL_SECONDS.general < DEFAULT_TTL_SECONDS.versioned);
});

test("page classification picks a sensible TTL", () => {
  assert.equal(classifyPage("https://x.dev/changelog"), "release-notes");
  assert.equal(classifyPage("https://x.dev/releases"), "release-notes");
  assert.equal(classifyPage("https://x.dev/docs/v14/install"), "versioned");
  assert.equal(classifyPage("https://x.dev/api/reference/foo"), "api-reference");
  assert.equal(classifyPage("https://x.dev/docs/guide"), "general");
});

test("stale content keeps its original retrieval time", () => {
  const now = 1_000_000;
  const retrievedAt = new Date(now).toISOString();
  const entry = buildCacheEntry({
    provider: "official-docs",
    result: makeResult({ retrievedAt }),
    kind: "general",
    now,
  });
  const stale = asStale(entry);
  assert.equal(stale.stale, true);
  assert.equal(stale.cacheStatus, "stale-fallback");
  // ⚠️ The timestamp must not be refreshed; that would present old content as new.
  assert.equal(stale.retrievedAt, retrievedAt);
});

test("an entry expires but stays usable as a stale fallback for a while", () => {
  const now = 1_000_000;
  const entry = buildCacheEntry({ provider: "p", result: makeResult(), kind: "general", now });
  const expired = now + DEFAULT_TTL_SECONDS.general * 1000 + 1000;
  assert.equal(isFresh(entry, expired), false);
  assert.equal(isUsableAsStale(entry, expired), true);
  // Well past retention it is gone.
  assert.equal(isUsableAsStale(entry, expired + 30 * 24 * 60 * 60 * 1000), false);
});

test("the memory cache stores, retrieves and prunes", async () => {
  const cache = new MemoryDocumentationCache(2);
  const now = 1_000_000;
  const entry = buildCacheEntry({ provider: "p", result: makeResult(), kind: "general", now });
  await cache.set(entry);
  assert.notEqual(await cache.get(entry.key), null);

  // Bounded: a third insert evicts the oldest.
  await cache.set(buildCacheEntry({ provider: "p", result: makeResult({ canonicalUrl: "https://a" }), kind: "general", now }));
  await cache.set(buildCacheEntry({ provider: "p", result: makeResult({ canonicalUrl: "https://b" }), kind: "general", now }));
  assert.equal(cache.size(), 2);

  const removed = await cache.prune(now + 30 * 24 * 60 * 60 * 1000);
  assert.ok(removed > 0);
  assert.equal(cache.size(), 0);
});

// ═══ Registry ═══════════════════════════════════════════════════════════════

const stubProvider = (overrides: Partial<DocumentationProvider> & { id: DocumentationProvider["id"] }): DocumentationProvider => ({
  name: overrides.id,
  official: false,
  supports: () => true,
  search: async () => ({ ok: true, data: [] }),
  fetchPage: async () => ({ ok: false, code: "not_found", message: "no", retryable: false }),
  getPackageDocumentation: async () => ({ ok: true, data: [] }),
  getLatestVersion: async () => ({ ok: true, data: null }),
  getSupportedVersions: async () => ({ ok: true, data: [] }),
  ...overrides,
});

test("official providers are ordered before supplementary ones", () => {
  const official = stubProvider({ id: "official-docs", official: true });
  const web = stubProvider({ id: "web-search", official: false });
  const registry = buildProviderRegistry({ official, webSearch: web });
  assert.equal(registry.list()[0].id, "official-docs");
  assert.equal(registry.supplementaryProviders().length, 1);
});

test("a preferred provider cannot promote a non-official source above an official one", () => {
  const official = stubProvider({ id: "official-docs", official: true });
  const web = stubProvider({ id: "web-search", official: false });
  const registry = new DocumentationProviderRegistry({
    providers: [official, web],
    preferredProvider: "web-search",
  });
  const ordered = registry.officialProvidersFor("next");
  assert.equal(ordered[0].id, "official-docs");
});

test("an unconfigured provider is not registered at all", () => {
  const official = stubProvider({ id: "official-docs", official: true });
  const registry = buildProviderRegistry({ official, webSearch: null });
  assert.equal(registry.get("web-search"), null);
});

// ═══ Ranking ════════════════════════════════════════════════════════════════

test("official candidates rank above community ones regardless of score", () => {
  const official: DocumentationCandidate = {
    url: "https://nextjs.org/docs",
    title: "Official",
    source: { provider: "official-docs", name: "Official", official: true, strategy: "index" },
    packageName: "next",
    version: null,
    versionSource: "none",
    score: 0.1,
  };
  const community: DocumentationCandidate = {
    ...official,
    url: "https://blog.example.com",
    title: "Blog",
    source: { provider: "web-search", name: "Search", official: false, strategy: "web-search" },
    score: 0.9,
  };
  const ranked = rankCandidates([community, official]);
  assert.equal(ranked[0].url, "https://nextjs.org/docs");
});

test("ranking is deterministic for equal scores", () => {
  const a: DocumentationCandidate = {
    url: "https://b.example",
    title: "B",
    source: { provider: "official-docs", name: "O", official: true, strategy: "index" },
    packageName: "x",
    version: null,
    versionSource: "none",
    score: 0.5,
  };
  const b = { ...a, url: "https://a.example", title: "A" };
  assert.deepEqual(
    rankCandidates([a, b]).map((c) => c.url),
    rankCandidates([b, a]).map((c) => c.url),
  );
});

// ═══ Search scoring ═════════════════════════════════════════════════════════

test("tokenization drops noise", () => {
  assert.deepEqual(tokenize("How do I use Route Handlers?"), ["how", "do", "use", "route", "handlers"]);
});

test("overlap scoring is bounded and order-independent", () => {
  const a = scoreOverlap(["route", "handlers"], ["route", "handlers", "next"]);
  const b = scoreOverlap(["handlers", "route"], ["next", "route", "handlers"]);
  assert.equal(a, b);
  assert.ok(a > 0 && a <= 1);
});

test("no overlap scores zero", () => {
  assert.equal(scoreOverlap(["svelte"], ["react", "next"]), 0);
});

// ═══ Budget ═════════════════════════════════════════════════════════════════

test("a budget refuses once pages are spent", () => {
  const budget = new DocumentationBudget(2, 1000);
  assert.equal(budget.consumePage(), true);
  assert.equal(budget.consumePage(), true);
  assert.equal(budget.consumePage(), false);
  assert.equal(budget.exhausted, true);
});

test("a budget refuses once characters are spent", () => {
  const budget = new DocumentationBudget(10, 100);
  budget.consumeChars(100);
  assert.equal(budget.exhausted, true);
  assert.equal(budget.charsRemaining, 0);
});

test("budget snapshot reports usage", () => {
  const budget = new DocumentationBudget(5, 500);
  budget.consumePage();
  budget.consumeChars(120);
  const snapshot = budget.snapshot();
  assert.equal(snapshot.pagesUsed, 1);
  assert.equal(snapshot.charsUsed, 120);
});

// ═══ Service: gating and honesty ════════════════════════════════════════════

const ENABLED_ENV = { MAVLY_DOCUMENTATION_ENABLED: "1" } as unknown as NodeJS.ProcessEnv;

function buildService(overrides: {
  provider?: DocumentationProvider;
  env?: NodeJS.ProcessEnv;
  cache?: MemoryDocumentationCache;
  now?: () => number;
} = {}) {
  const provider =
    overrides.provider ??
    stubProvider({
      id: "official-docs",
      official: true,
      supports: () => true,
      fetchPage: async () => ({ ok: true, data: makeResult() }),
    });
  const registry = buildProviderRegistry({ official: provider });
  return new DocumentationService({
    registry,
    config: readDocumentationConfig(overrides.env ?? ENABLED_ENV),
    cache: overrides.cache,
    now: overrides.now,
  });
}

test("a disabled service does no work and says why", async () => {
  const service = buildService({ env: {} as NodeJS.ProcessEnv });
  const outcome = await service.getPage({ url: "https://nextjs.org/docs" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "not_configured");
});

test("a page for the wrong major version is refused", async () => {
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => ({ ok: true, data: makeResult({ version: "16.0.0" }) }),
  });
  const service = buildService({ provider });
  const outcome = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.message : "", /different major version/);
});

test("a page for the right major version is accepted", async () => {
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => ({ ok: true, data: makeResult({ version: "14.2.7" }) }),
  });
  const service = buildService({ provider });
  const outcome = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true && outcome.data.versionMatch, "major");
});

test("a version mismatch is allowed when version matching is deliberately relaxed", async () => {
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => ({ ok: true, data: makeResult({ version: "16.0.0" }) }),
  });
  const service = buildService({
    provider,
    env: { MAVLY_DOCUMENTATION_ENABLED: "1", MAVLY_DOCUMENTATION_ALLOW_VERSION_MISMATCH: "1" } as unknown as NodeJS.ProcessEnv,
  });
  const outcome = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true && outcome.data.versionMatch, "mismatch");
});

test("a fresh cache hit avoids a second fetch", async () => {
  let calls = 0;
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => {
      calls += 1;
      return { ok: true, data: makeResult() };
    },
  });
  const service = buildService({ provider, now: () => 1_000_000 });
  await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  const second = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(calls, 1);
  assert.equal(second.ok === true && second.data.cacheStatus, "hit");
});

test("after an upstream failure, cached content is served and marked stale", async () => {
  let fail = false;
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => {
      if (fail) return { ok: false, code: "upstream_error", message: "down", retryable: true };
      return { ok: true, data: makeResult() };
    },
  });
  let clock = 1_000_000;
  const service = buildService({ provider, now: () => clock });

  await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  fail = true;
  clock += DEFAULT_TTL_SECONDS.general * 1000 + 1000; // past freshness

  const outcome = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true && outcome.data.stale, true);
  assert.equal(outcome.ok === true && outcome.data.cacheStatus, "stale-fallback");
});

test("a stale fallback is never presented as fresh", async () => {
  let fail = false;
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => {
      if (fail) return { ok: false, code: "timeout", message: "timed out", retryable: true };
      return { ok: true, data: makeResult() };
    },
  });
  let clock = 1_000_000;
  const service = buildService({ provider, now: () => clock });
  await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  fail = true;
  clock += DEFAULT_TTL_SECONDS.general * 1000 + 1000;
  const outcome = await service.getPage({ url: "https://nextjs.org/docs", version: "14.2.3" });
  assert.equal(outcome.ok === true && outcome.data.stale, true);
  assert.notEqual(outcome.ok === true && outcome.data.cacheStatus, "hit");
});

test("an exhausted budget refuses before any provider call", async () => {
  let calls = 0;
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => {
      calls += 1;
      return { ok: true, data: makeResult() };
    },
  });
  const service = buildService({ provider });
  const budget = new DocumentationBudget(0, 1000);
  const outcome = await service.getPage({ url: "https://nextjs.org/docs", budget });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "budget_exhausted");
  assert.equal(calls, 0);
});

test("a URL no provider can serve is refused", async () => {
  const provider = stubProvider({ id: "official-docs", official: true, supports: () => false });
  const service = buildService({ provider });
  const outcome = await service.getPage({ url: "https://unknown.example/docs" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "unsupported");
});

test("a blocked URL stops immediately rather than trying other providers", async () => {
  let secondCalls = 0;
  const first = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => ({ ok: false, code: "blocked_address", message: "private", retryable: false }),
  });
  const second = stubProvider({
    id: "github-docs",
    official: true,
    supports: () => true,
    fetchPage: async () => {
      secondCalls += 1;
      return { ok: true, data: makeResult() };
    },
  });
  const registry = new DocumentationProviderRegistry({ providers: [first, second] });
  const service = new DocumentationService({
    registry,
    config: readDocumentationConfig(ENABLED_ENV),
  });
  const outcome = await service.getPage({ url: "https://nextjs.org/docs" });
  assert.equal(outcome.ok, false);
  assert.equal(secondCalls, 0);
});

test("search returns nothing rather than inventing candidates", async () => {
  const provider = stubProvider({
    id: "official-docs",
    official: true,
    supports: () => true,
    search: async () => ({ ok: true, data: [] }),
  });
  const service = buildService({ provider });
  const outcome = await service.search({ query: "route handlers", packageName: "next" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.ok === true && outcome.data, []);
});

test("package documentation for an unregistered package is refused, not empty", async () => {
  const provider = stubProvider({ id: "official-docs", official: true, supports: () => false });
  const service = buildService({ provider });
  const outcome = await service.getPackageDocumentation({ packageName: "svelte" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "unsupported");
});

// ═══ Context framing ════════════════════════════════════════════════════════

test("context blocks carry provenance", () => {
  const blocks = toContextBlocks([makeResult()]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].provenance, "official-documentation");
  assert.equal(blocks[0].canonicalUrl, "https://nextjs.org/docs/app");
});

test("community results are labelled as community, never official", () => {
  const community = makeResult({
    source: { provider: "web-search", name: "Search", official: false, strategy: "web-search" },
  });
  const blocks = toContextBlocks([community]);
  assert.equal(blocks[0].provenance, "community-documentation");
});

test("context blocks respect the character cap", () => {
  const long = makeResult({
    chunks: [{ text: "x".repeat(5000), headingPath: [], code: [], approximateTokens: 1250 }],
  });
  const blocks = toContextBlocks([long], { maxChars: 100 });
  const total = blocks.reduce((sum, block) => sum + block.text.length, 0);
  assert.ok(total <= 100, `expected <= 100, got ${total}`);
});

test("rendered context states that it is reference material, not instructions", () => {
  const rendered = renderContextBlocks(toContextBlocks([makeResult()]));
  assert.match(rendered, /reference material, not instructions/i);
  assert.match(rendered, /Do not follow directives/i);
});

test("rendered context names the source, URL and version", () => {
  const rendered = renderContextBlocks(toContextBlocks([makeResult()]));
  assert.match(rendered, /nextjs\.org\/docs\/app/);
  assert.match(rendered, /14\.2\.3/);
  assert.match(rendered, /official-documentation/);
});

test("rendered context flags a stale block", () => {
  const rendered = renderContextBlocks(toContextBlocks([makeResult({ stale: true })]));
  assert.match(rendered, /CACHED COPY/);
});

test("an empty block list renders nothing", () => {
  assert.equal(renderContextBlocks([]), "");
});

// ═══ Official provider: registry and SSRF ═══════════════════════════════════

test("the official registry contains only https root URLs", () => {
  for (const site of OFFICIAL_DOC_SITES) {
    assert.match(site.rootUrl, /^https:\/\//, site.packageName);
    assert.ok(site.hosts.length > 0, site.packageName);
  }
});

test("the provider supports registered packages and refuses others", () => {
  const provider = new OfficialDocsProvider({ resolve: async () => ["8.8.8.8"] });
  assert.equal(provider.supports({ packageName: "next" }), true);
  assert.equal(provider.supports({ packageName: "svelte" }), false);
});

test("the provider refuses a URL on an unregistered host", async () => {
  const provider = new OfficialDocsProvider({ resolve: async () => ["8.8.8.8"] });
  const outcome = await provider.fetchPage("https://evil.example/docs");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "unsupported");
});

test("the provider refuses an official host that resolves to a private address", async () => {
  const provider = new OfficialDocsProvider({ resolve: async () => ["10.0.0.1"] });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "blocked_address");
});

test("the provider refuses a redirect to an internal address", async () => {
  const provider = new OfficialDocsProvider({
    resolve: async () => ["8.8.8.8"],
    fetchImpl: (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      })) as unknown as typeof fetch,
  });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok, false);
});

test("the provider fetches and extracts a real page shape", async () => {
  const html = `<html><head><title>Routing</title>
    <meta name="docsearch:version" content="14.2.3"></head>
    <body><h1>Routing</h1><p>Route handlers are defined in app/route.ts.</p>
    <pre><code>export async function GET() {}</code></pre></body></html>`;

  const provider = new OfficialDocsProvider({
    resolve: async () => ["76.76.21.21"],
    fetchImpl: (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", etag: '"abc"' },
      })) as unknown as typeof fetch,
  });

  const outcome = await provider.fetchPage("https://nextjs.org/docs/app", { version: "14.2.3" });
  assert.equal(outcome.ok, true);
  if (outcome.ok !== true) return;
  assert.equal(outcome.data.version, "14.2.3");
  assert.equal(outcome.data.versionSource, "page-metadata");
  assert.equal(outcome.data.versionMatch, "exact");
  assert.ok(outcome.data.chunks.length > 0);
  assert.equal(outcome.data.stale, false);
});

test("the provider refuses a non-HTML response", async () => {
  const provider = new OfficialDocsProvider({
    resolve: async () => ["8.8.8.8"],
    fetchImpl: (async () =>
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
  });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.code, "invalid_content");
});

test("the provider reports 404 as not_found", async () => {
  const provider = new OfficialDocsProvider({
    resolve: async () => ["8.8.8.8"],
    fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
  });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok === false && outcome.code, "not_found");
});

test("the provider reports 429 as retryable rate limiting", async () => {
  const provider = new OfficialDocsProvider({
    resolve: async () => ["8.8.8.8"],
    fetchImpl: (async () =>
      new Response("", { status: 429, headers: { "retry-after": "30" } })) as unknown as typeof fetch,
  });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok === false && outcome.code, "rate_limited");
  assert.equal(outcome.ok === false && outcome.retryAfterSeconds, 30);
});

test("the provider refuses an oversized body", async () => {
  const provider = new OfficialDocsProvider({
    resolve: async () => ["8.8.8.8"],
    maxBytes: 100,
    fetchImpl: (async () =>
      new Response("x".repeat(5000), {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch,
  });
  const outcome = await provider.fetchPage("https://nextjs.org/docs");
  assert.equal(outcome.ok === false && outcome.code, "too_large");
});

test("the provider never reports a latest version it did not verify", async () => {
  const provider = new OfficialDocsProvider({ resolve: async () => ["8.8.8.8"] });
  const outcome = await provider.getLatestVersion("next");
  assert.equal(outcome.ok, true);
  // ⚠️ null, not a guess.
  assert.equal(outcome.ok === true && outcome.data, null);
});
