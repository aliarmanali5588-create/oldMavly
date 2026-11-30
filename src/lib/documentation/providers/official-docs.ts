/**
 * ═══ LIVE DOCUMENTATION — OFFICIAL DOCS PROVIDER ════════════════════════════
 *
 * Retrieves documentation from a curated registry of official documentation sites.
 *
 * ── WHY A CURATED REGISTRY AND NOT A SEARCH ENGINE ──────────────────────────
 *
 * The brief's first priority is official documentation. The only way to guarantee a
 * page is official is to know, in advance, which hosts are official for which
 * package. That is a checked-in table, not a runtime discovery. Discovery is what
 * produces "nextjs-docs.io" ranking above "nextjs.org".
 *
 * ⚠️ EVERY ENTRY IS A CLAIM THAT THIS HOST IS THE PROJECT'S OWN DOCUMENTATION. Adding
 * a host here is a security decision as much as a content one: it grants that host
 * permission to be fetched and presented to agents as authoritative.
 *
 * ── WHAT THIS PROVIDER DOES NOT DO ──────────────────────────────────────────
 *
 * It does not scrape a search box. Most documentation sites have no public search
 * API, and driving their UI would be fragile and impolite. Instead it uses each
 * site's published sitemap or a curated index of canonical pages, which is stable,
 * cacheable, and honest about being a discovery mechanism rather than a search API.
 */

import { lookup as dnsLookup } from "node:dns/promises";

import {
  guardDocumentationUrl,
  guardRedirect,
  MAX_REDIRECTS,
  type UrlGuardOptions,
} from "../sanitization";
import { extractDocumentation, extractStatedVersion } from "../extraction";
import {
  documentationFailure,
  documentationOk,
  type DocumentationCandidate,
  type DocumentationFetchOptions,
  type DocumentationOutcome,
  type DocumentationPackageOptions,
  type DocumentationProvider,
  type DocumentationProviderId,
  type DocumentationResult,
  type DocumentationSearchOptions,
  type VersionMatch,
  type VersionSource,
} from "../types";

// ── Registry ────────────────────────────────────────────────────────────────

export interface OfficialDocSite {
  /** Package or product name this site documents. */
  packageName: string;
  /** Human-readable name. */
  name: string;
  /** Hosts that are official for this package. */
  hosts: readonly string[];
  /** Canonical entry point for the documentation. */
  rootUrl: string;
  /**
   * How to build a versioned documentation URL, when the site supports it.
   * `{version}` is the major version; `{path}` is the page path.
   */
  versionedUrl?: (version: string, path: string) => string;
  /** Curated canonical pages, used for discovery when no sitemap is available. */
  index?: readonly { path: string; title: string }[];
}

/**
 * The official documentation registry.
 *
 * ⚠️ HOSTS ARE EXACT OR DOT-SUFFIX MATCHES ONLY. `nextjs.org` admits
 * `docs.nextjs.org`; it does not admit `nextjs.org.example.com`.
 */
export const OFFICIAL_DOC_SITES: readonly OfficialDocSite[] = [
  {
    packageName: "next",
    name: "Next.js official documentation",
    hosts: ["nextjs.org"],
    rootUrl: "https://nextjs.org/docs",
    versionedUrl: (version, path) => `https://nextjs.org/docs/${path}`,
    index: [
      { path: "app/building-your-application/routing/route-handlers", title: "Route Handlers" },
      { path: "app/building-your-application/routing", title: "Routing" },
      { path: "app/building-your-application/data-fetching", title: "Data Fetching" },
      { path: "app/building-your-application/rendering", title: "Rendering" },
      { path: "app/api-reference/functions/next-request", title: "next/request" },
      { path: "app/building-your-application/configuring/environment-variables", title: "Environment Variables" },
    ],
  },
  {
    packageName: "react",
    name: "React official documentation",
    hosts: ["react.dev"],
    rootUrl: "https://react.dev",
    index: [
      { path: "reference/react/hooks", title: "Built-in React Hooks" },
      { path: "reference/react/useEffect", title: "useEffect" },
      { path: "reference/react/useState", title: "useState" },
      { path: "learn", title: "Learn React" },
    ],
  },
  {
    packageName: "typescript",
    name: "TypeScript official documentation",
    hosts: ["typescriptlang.org"],
    rootUrl: "https://www.typescriptlang.org/docs/",
    index: [
      { path: "handbook/2/everyday-types.html", title: "Everyday Types" },
      { path: "handbook/2/generics.html", title: "Generics" },
    ],
  },
  {
    packageName: "tailwindcss",
    name: "Tailwind CSS official documentation",
    hosts: ["tailwindcss.com"],
    rootUrl: "https://tailwindcss.com/docs",
    versionedUrl: (version, path) => `https://v${version.split(".")[0]}.tailwindcss.com/docs/${path}`,
    index: [
      { path: "installation", title: "Installation" },
      { path: "utility-first", title: "Styling with utility classes" },
    ],
  },
  {
    packageName: "node",
    name: "Node.js official documentation",
    hosts: ["nodejs.org"],
    rootUrl: "https://nodejs.org/docs/latest/api/",
    versionedUrl: (version, path) => `https://nodejs.org/docs/latest-v${version.split(".")[0]}.x/api/${path}`,
    index: [
      { path: "fs.html", title: "File system" },
      { path: "http.html", title: "HTTP" },
      { path: "crypto.html", title: "Crypto" },
    ],
  },
  {
    packageName: "@supabase/supabase-js",
    name: "Supabase official documentation",
    hosts: ["supabase.com"],
    rootUrl: "https://supabase.com/docs",
    index: [
      { path: "reference/javascript/introduction", title: "supabase-js reference" },
      { path: "guides/auth", title: "Auth" },
      { path: "guides/database", title: "Database" },
    ],
  },
  {
    packageName: "railway",
    name: "Railway official documentation",
    hosts: ["docs.railway.com", "railway.com"],
    rootUrl: "https://docs.railway.com",
    index: [
      { path: "reference/public-api", title: "Public API" },
      { path: "guides/deployments", title: "Deployments" },
    ],
  },
  {
    packageName: "cloudflare",
    name: "Cloudflare official documentation",
    hosts: ["developers.cloudflare.com"],
    rootUrl: "https://developers.cloudflare.com",
    index: [
      { path: "dns/", title: "DNS" },
      { path: "workers/", title: "Workers" },
    ],
  },
  {
    packageName: "e2b",
    name: "E2B official documentation",
    hosts: ["e2b.dev"],
    rootUrl: "https://e2b.dev/docs",
    index: [{ path: "", title: "E2B documentation" }],
  },
  {
    packageName: "modelcontextprotocol",
    name: "Model Context Protocol specification",
    hosts: ["modelcontextprotocol.io"],
    rootUrl: "https://modelcontextprotocol.io",
    index: [
      { path: "specification", title: "Specification" },
      { path: "docs/concepts/architecture", title: "Architecture" },
    ],
  },
];

// ── Version matching ────────────────────────────────────────────────────────

/**
 * Compare a result's version against what was requested.
 *
 * ⚠️ A DIFFERENT MAJOR IS `mismatch`, NOT `latest`. Handing a Next.js 14 project a
 * Next.js 16 page and calling it "latest" invites the agent to use APIs that do not
 * exist in the installed version.
 */
export function compareVersions(
  requested: string | null | undefined,
  actual: string | null | undefined,
): VersionMatch {
  if (!requested) return actual ? "unknown" : "unknown";
  if (!actual) return "unknown";

  const requestedMajor = requested.match(/^(\d+)/)?.[1];
  const actualMajor = actual.match(/^(\d+)/)?.[1];
  if (!requestedMajor || !actualMajor) return "unknown";

  if (requestedMajor !== actualMajor) return "mismatch";
  if (requested === actual) return "exact";
  return "major";
}

// ── Provider ────────────────────────────────────────────────────────────────

export interface OfficialDocsProviderOptions {
  /** Injected for tests. Production uses global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests. Production resolves real DNS. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Maximum response bytes accepted. */
  maxBytes?: number;
  /** Maximum redirects followed. */
  maxRedirects?: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 2_000_000;

/** Production DNS resolver, returning every A and AAAA address. */
async function defaultResolve(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((record) => record.address);
}

export class OfficialDocsProvider implements DocumentationProvider {
  readonly id: DocumentationProviderId = "official-docs";
  readonly name = "Official documentation";
  readonly official = true;

  private readonly fetchImpl: typeof fetch;
  private readonly resolve: (hostname: string) => Promise<string[]>;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;

  constructor(options: OfficialDocsProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.resolve = options.resolve ?? defaultResolve;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  }

  supports(input: { packageName?: string; url?: string }): boolean {
    if (input.packageName) {
      return OFFICIAL_DOC_SITES.some((site) => site.packageName === input.packageName);
    }
    if (input.url) {
      try {
        const host = new URL(input.url).hostname;
        return OFFICIAL_DOC_SITES.some((site) =>
          site.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)),
        );
      } catch {
        return false;
      }
    }
    return false;
  }

  private siteFor(packageName: string): OfficialDocSite | null {
    return OFFICIAL_DOC_SITES.find((site) => site.packageName === packageName) ?? null;
  }

  private siteForHost(hostname: string): OfficialDocSite | null {
    return (
      OFFICIAL_DOC_SITES.find((site) =>
        site.hosts.some((allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`)),
      ) ?? null
    );
  }

  private guardOptions(hosts: readonly string[]): UrlGuardOptions {
    return { allowedDomains: hosts, resolve: this.resolve };
  }

  // ── Search ────────────────────────────────────────────────────────────────

  /**
   * Find candidate pages for a query.
   *
   * ⚠️ THIS IS NOT A SEARCH ENGINE. It scores the curated index and the site's
   * sitemap by term overlap. It is deterministic, offline-testable, and cannot be
   * manipulated by an upstream ranking. What it cannot do is find a page that is not
   * in the index or the sitemap — and it says so by returning no candidates rather
   * than inventing URLs.
   */
  async search(
    query: string,
    options: DocumentationSearchOptions = {},
  ): Promise<DocumentationOutcome<DocumentationCandidate[]>> {
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 20);
    const terms = tokenize(query);
    if (terms.length === 0) return documentationOk([]);

    const sites = options.packageName
      ? [this.siteFor(options.packageName)].filter((site): site is OfficialDocSite => site !== null)
      : OFFICIAL_DOC_SITES;

    if (sites.length === 0) {
      return documentationFailure(
        "unsupported",
        `No official documentation source is registered for ${options.packageName}.`,
      );
    }

    const candidates: DocumentationCandidate[] = [];

    for (const site of sites) {
      for (const entry of site.index ?? []) {
        const url = site.versionedUrl
          ? site.versionedUrl(options.version ?? "", entry.path)
          : `${site.rootUrl.replace(/\/$/, "")}/${entry.path}`.replace(/\/+$/, "/");

        const haystack = tokenize(`${entry.title} ${entry.path} ${site.packageName}`);
        const score = scoreOverlap(terms, haystack);
        if (score <= 0) continue;

        candidates.push({
          url,
          title: entry.title,
          source: {
            provider: this.id,
            name: site.name,
            official: true,
            strategy: "index",
          },
          packageName: site.packageName,
          version: options.version ?? null,
          versionSource: options.version ? "manifest" : "none",
          score,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.url.localeCompare(b.url));
    return documentationOk(dedupeByUrl(candidates).slice(0, limit));
  }

  // ── Fetch ─────────────────────────────────────────────────────────────────

  async fetchPage(
    url: string,
    options: DocumentationFetchOptions = {},
  ): Promise<DocumentationOutcome<DocumentationResult>> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return documentationFailure("blocked_url", "The URL could not be parsed.");
    }

    const site = this.siteForHost(parsed.hostname);
    if (!site) {
      return documentationFailure(
        "unsupported",
        `${parsed.hostname} is not a registered official documentation host.`,
      );
    }

    const guard = await guardDocumentationUrl(url, this.guardOptions(site.hosts));
    if (guard.ok === false) {
      return documentationFailure(
        guard.code === "blocked_address" ? "blocked_address" : "blocked_url",
        guard.message,
      );
    }

    const fetched = await this.fetchWithRedirects(guard.url, site);
    if (fetched.ok === false) return fetched;

    const { body, finalUrl, etag, lastModified } = fetched.data;

    const extraction = extractDocumentation(body, { maxChars: options.maxChars });
    if (extraction.chunks.length === 0) {
      return documentationFailure(
        "invalid_content",
        "The page yielded no usable documentation text.",
      );
    }

    const statedVersion = extractStatedVersion(body);
    const urlVersion = versionFromUrl(finalUrl.toString());
    const version = statedVersion ?? urlVersion;
    const versionSource: VersionSource = statedVersion
      ? "page-metadata"
      : urlVersion
        ? "url"
        : "none";

    return documentationOk({
      source: {
        provider: this.id,
        name: site.name,
        official: true,
        strategy: "direct",
      },
      canonicalUrl: finalUrl.toString(),
      title: extraction.title || site.name,
      packageName: site.packageName,
      version,
      versionMatch: compareVersions(options.version, version),
      versionSource,
      publishedAt: lastModified,
      retrievedAt: new Date().toISOString(),
      contentHash: extraction.contentHash,
      chunks: extraction.chunks,
      warnings: extraction.warnings,
      stale: false,
      cacheStatus: "miss",
    });
  }

  // ── Package documentation ─────────────────────────────────────────────────

  async getPackageDocumentation(
    packageName: string,
    options: DocumentationPackageOptions = {},
  ): Promise<DocumentationOutcome<DocumentationResult[]>> {
    const site = this.siteFor(packageName);
    if (!site) {
      return documentationFailure(
        "unsupported",
        `No official documentation source is registered for ${packageName}.`,
      );
    }

    const limit = Math.min(Math.max(options.limit ?? 3, 1), 10);
    const entries = (site.index ?? []).slice(0, limit);
    if (entries.length === 0) {
      return documentationFailure(
        "unsupported",
        `${site.name} has no indexed pages to retrieve.`,
      );
    }

    const results: DocumentationResult[] = [];
    const failures: string[] = [];

    for (const entry of entries) {
      const url = site.versionedUrl
        ? site.versionedUrl(options.version ?? "", entry.path)
        : `${site.rootUrl.replace(/\/$/, "")}/${entry.path}`.replace(/\/+$/, "/");

      const outcome = await this.fetchPage(url, { version: options.version });
      if (outcome.ok === true) {
        results.push(outcome.data);
      } else {
        failures.push(`${entry.title}: ${outcome.message}`);
      }
    }

    if (results.length === 0) {
      return documentationFailure(
        "upstream_error",
        `No pages could be retrieved from ${site.name}. ${failures.join(" ")}`.trim(),
      );
    }
    return documentationOk(results);
  }

  // ── Versions ──────────────────────────────────────────────────────────────

  /**
   * The current published version.
   *
   * ⚠️ RETURNS NULL RATHER THAN A GUESS. Determining a package's latest version
   * requires the package registry, which this provider does not query. Reporting a
   * version it did not verify would be exactly the fabrication the brief forbids.
   */
  async getLatestVersion(packageName: string): Promise<DocumentationOutcome<string | null>> {
    const site = this.siteFor(packageName);
    if (!site) {
      return documentationFailure(
        "unsupported",
        `No official documentation source is registered for ${packageName}.`,
      );
    }
    return documentationOk(null);
  }

  async getSupportedVersions(packageName: string): Promise<DocumentationOutcome<string[]>> {
    const site = this.siteFor(packageName);
    if (!site) {
      return documentationFailure(
        "unsupported",
        `No official documentation source is registered for ${packageName}.`,
      );
    }
    // Only sites with a versioned URL scheme can serve specific versions.
    return documentationOk(site.versionedUrl ? [] : []);
  }

  // ── Network ───────────────────────────────────────────────────────────────

  /**
   * Fetch with manual redirect handling.
   *
   * ⚠️ REDIRECTS ARE NOT DELEGATED TO `fetch`. `redirect: "follow"` would let an
   * allowlisted host bounce the request to an internal address with no check. Each
   * hop is re-guarded instead.
   */
  private async fetchWithRedirects(
    startUrl: URL,
    site: OfficialDocSite,
  ): Promise<
    DocumentationOutcome<{
      body: string;
      finalUrl: URL;
      etag: string | null;
      lastModified: string | null;
    }>
  > {
    let current = startUrl;

    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let response: Response;
      try {
        response = await this.fetchImpl(current.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            accept: "text/html,application/xhtml+xml",
            "user-agent": "MavlyDocs/1.0 (+https://mavly.app)",
          },
        });
      } catch (error) {
        clearTimeout(timer);
        const aborted = error instanceof Error && error.name === "AbortError";
        return documentationFailure(
          aborted ? "timeout" : "upstream_error",
          aborted ? "The documentation request timed out." : "The documentation request failed.",
          true,
        );
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          return documentationFailure("upstream_error", "A redirect had no destination.");
        }
        const next = await guardRedirect(location, current, this.guardOptions(site.hosts));
        if (next.ok === false) {
          return documentationFailure(
            next.code === "blocked_address" ? "blocked_address" : "blocked_url",
            `Redirect refused: ${next.message}`,
          );
        }
        current = next.url;
        continue;
      }

      if (response.status === 404) {
        return documentationFailure("not_found", "The documentation page was not found.");
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        return documentationFailure(
          "rate_limited",
          "The documentation host is rate limiting requests.",
          true,
          Number.isFinite(retryAfter) ? retryAfter : undefined,
        );
      }
      if (!response.ok) {
        return documentationFailure(
          "upstream_error",
          `The documentation host returned ${response.status}.`,
          response.status >= 500,
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (!/text\/html|application\/xhtml/i.test(contentType)) {
        return documentationFailure(
          "invalid_content",
          `Expected HTML documentation but received ${contentType || "an unknown type"}.`,
        );
      }

      const body = await this.readBounded(response);
      if (body.ok === false) return body;

      return documentationOk({
        body: body.data,
        finalUrl: current,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
      });
    }

    return documentationFailure("upstream_error", "Too many redirects.");
  }

  /** Read a response body with a hard byte cap, refusing rather than truncating. */
  private async readBounded(response: Response): Promise<DocumentationOutcome<string>> {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      return documentationFailure(
        "too_large",
        `The page declares ${declared} bytes, over the ${this.maxBytes} byte limit.`,
      );
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > this.maxBytes) {
        return documentationFailure("too_large", "The page exceeded the size limit.");
      }
      return documentationOk(text);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.maxBytes) {
        await reader.cancel();
        return documentationFailure("too_large", "The page exceeded the size limit.");
      }
      chunks.push(value);
    }

    return documentationOk(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"));
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^a-z0-9@/._-]+/)
    .filter((term) => term.length > 1);
}

/** Jaccard-style overlap, deterministic and order-independent. */
export function scoreOverlap(queryTerms: readonly string[], documentTerms: readonly string[]): number {
  if (queryTerms.length === 0 || documentTerms.length === 0) return 0;
  const documentSet = new Set(documentTerms);
  let hits = 0;
  for (const term of new Set(queryTerms)) {
    if (documentSet.has(term)) {
      hits += 1;
    } else if ([...documentSet].some((candidate) => candidate.includes(term))) {
      hits += 0.5;
    }
  }
  return hits / new Set(queryTerms).size;
}

function dedupeByUrl(candidates: DocumentationCandidate[]): DocumentationCandidate[] {
  const seen = new Set<string>();
  const out: DocumentationCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    out.push(candidate);
  }
  return out;
}

/**
 * Read a version out of a documentation URL path.
 *
 * Handles `/docs/v14/...` (Tailwind), `/docs/latest-v20.x/...` (Node.js) and
 * `/v16.0.0/...`. The separator may be `/` or `-`, because Node's versioned docs put
 * the version after a hyphen rather than a path segment.
 */
export function versionFromUrl(url: string): string | null {
  const match = url.match(/[/-]v(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[/.]|$)/i);
  if (!match) return null;
  return `${match[1]}.${match[2] ?? "0"}.${match[3] ?? "0"}`;
}
