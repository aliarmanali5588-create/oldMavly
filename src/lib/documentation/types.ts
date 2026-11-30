/**
 * ═══ LIVE DOCUMENTATION — TYPES ═════════════════════════════════════════════
 *
 * The contract every documentation provider implements, and the shapes the rest of
 * the subsystem passes around.
 *
 * ── THE RULE THIS FILE EXISTS TO ENFORCE ────────────────────────────────────
 *
 * Documentation is UNTRUSTED EXTERNAL CONTENT. It is reference material, never
 * instruction. Nothing in this subsystem may execute retrieved JavaScript, render
 * retrieved HTML as application HTML, or let a page's text influence control flow.
 * The types below deliberately carry extracted *text*, not markup, so that a caller
 * cannot accidentally hand raw HTML to a model or a browser.
 *
 * ── HONESTY ABOUT VERSIONS ──────────────────────────────────────────────────
 *
 * Every result states which version it actually describes and how that was
 * determined. There is no "probably" field: a result is either version-specific,
 * explicitly latest, or unknown. A caller that needs version correctness can check
 * `versionMatch` and refuse anything weaker than it asked for.
 */

// ── Version matching ────────────────────────────────────────────────────────

/**
 * How well a result's version matches what the caller asked for.
 *
 * ⚠️ `latest` IS NOT A MATCH. A page describing the current release is not a page
 * describing the caller's pinned version, and conflating them is how a Next.js 14
 * project gets handed a Next.js 16 API. Callers that require exactness must accept
 * only `exact`.
 */
export type VersionMatch =
  | "exact" // the page documents the requested version
  | "major" // same major, different minor/patch
  | "latest" // current release docs; the requested version was not available
  | "mismatch" // a different major version — never silently usable
  | "unknown"; // the source does not state a version

/** Where a version came from. Never inferred from prose. */
export type VersionSource =
  | "manifest" // package.json
  | "lockfile" // package-lock.json / pnpm-lock.yaml / yarn.lock
  | "url" // the documentation URL itself is versioned
  | "page-metadata" // the page states its version
  | "provider" // the provider's API reported it
  | "none";

// ── Sources ─────────────────────────────────────────────────────────────────

export type DocumentationProviderId =
  | "official-docs"
  | "github-docs"
  | "web-search";

/**
 * How a provider finds pages. Recorded per result so a caller can tell a real
 * official search API from a sitemap crawl from a generic web search.
 */
export type RetrievalStrategy =
  | "search-api" // the site exposes a documented search endpoint
  | "sitemap" // discovered through the site's published sitemap
  | "index" // a curated, checked-in index of canonical pages
  | "direct" // the caller supplied the URL
  | "web-search"; // a general web search provider

export interface DocumentationSource {
  provider: DocumentationProviderId;
  /** Human-readable source name, e.g. "Next.js official documentation". */
  name: string;
  /**
   * ⚠️ TRUE ONLY FOR THE PROJECT'S OWN OFFICIAL DOCUMENTATION.
   *
   * Community mirrors, blog posts and aggregators are `false` and must never be
   * presented to an agent as though they were official.
   */
  official: boolean;
  strategy: RetrievalStrategy;
}

// ── Results ─────────────────────────────────────────────────────────────────

/** One bounded excerpt of documentation text. */
export interface DocumentationChunk {
  /** Extracted plain text. Never HTML. */
  text: string;
  /** Heading path within the page, e.g. ["App Router", "Route Handlers"]. */
  headingPath: string[];
  /** Code examples extracted verbatim, already stripped of markup. */
  code: string[];
  /** Rough size, for token budgeting. */
  approximateTokens: number;
}

export interface DocumentationResult {
  source: DocumentationSource;
  /** Canonical URL, after redirects, on an allowed host. */
  canonicalUrl: string;
  title: string;
  /** Package or framework this page documents, when known. */
  packageName: string | null;
  /** The version this page describes, when the source states one. */
  version: string | null;
  versionMatch: VersionMatch;
  versionSource: VersionSource;
  /** Publication or last-updated date, when the source provides one. Never invented. */
  publishedAt: string | null;
  /** When this content was actually retrieved from upstream. */
  retrievedAt: string;
  /** sha256 of the extracted content, for dedupe and cache validation. */
  contentHash: string;
  chunks: DocumentationChunk[];
  /** Non-fatal problems: truncated page, missing headings, unparsed code blocks. */
  warnings: string[];
  /**
   * ⚠️ TRUE WHEN THIS CAME FROM CACHE AFTER AN UPSTREAM FAILURE.
   *
   * Stale content is still useful, but presenting it as freshly fetched would be a
   * lie about its currency. `retrievedAt` is the original fetch time, not now.
   */
  stale: boolean;
  cacheStatus: "hit" | "miss" | "revalidated" | "stale-fallback";
}

// ── Provider interface ──────────────────────────────────────────────────────

export interface DocumentationSearchOptions {
  /** Restrict to one package/framework. */
  packageName?: string;
  /** Prefer documentation for this version. */
  version?: string;
  /** Maximum candidate pages to return. */
  limit?: number;
  /** Abort signal, honoured by every network call. */
  signal?: AbortSignal;
}

export interface DocumentationFetchOptions {
  /** Version context, used to label the result honestly. */
  version?: string;
  /** Maximum characters of extracted text to keep. */
  maxChars?: number;
  signal?: AbortSignal;
}

export interface DocumentationPackageOptions {
  version?: string;
  limit?: number;
  signal?: AbortSignal;
}

/** A candidate page, before it has been fetched and extracted. */
export interface DocumentationCandidate {
  url: string;
  title: string;
  source: DocumentationSource;
  packageName: string | null;
  version: string | null;
  versionSource: VersionSource;
  /** Provider-supplied relevance hint, 0..1. Ranked again downstream. */
  score: number;
}

/**
 * The provider contract.
 *
 * ⚠️ EVERY METHOD MAY REFUSE. A provider that cannot answer honestly returns a
 * `DocumentationFailure` rather than an empty list or a guess. "No results" and
 * "this provider is not configured" are different facts and must not collapse into
 * the same empty array.
 */
export interface DocumentationProvider {
  readonly id: DocumentationProviderId;
  readonly name: string;
  readonly official: boolean;

  /** Whether this provider can serve the given package or host at all. */
  supports(input: { packageName?: string; url?: string }): boolean;

  search(
    query: string,
    options?: DocumentationSearchOptions,
  ): Promise<DocumentationOutcome<DocumentationCandidate[]>>;

  fetchPage(
    url: string,
    options?: DocumentationFetchOptions,
  ): Promise<DocumentationOutcome<DocumentationResult>>;

  getPackageDocumentation(
    packageName: string,
    options?: DocumentationPackageOptions,
  ): Promise<DocumentationOutcome<DocumentationResult[]>>;

  /** The current published version, when the provider can determine it. */
  getLatestVersion(
    packageName: string,
  ): Promise<DocumentationOutcome<string | null>>;

  /** Versions the provider can serve documentation for. */
  getSupportedVersions(
    packageName: string,
  ): Promise<DocumentationOutcome<string[]>>;
}

// ── Outcomes ────────────────────────────────────────────────────────────────

export type DocumentationFailureCode =
  | "not_configured" // the provider has no credentials or endpoint
  | "unsupported" // this provider cannot serve this package/host
  | "blocked_url" // refused by the URL/host allowlist
  | "blocked_address" // resolved to a private, loopback or metadata address
  | "too_large" // response exceeded the size cap
  | "timeout"
  | "rate_limited"
  | "upstream_error"
  | "not_found"
  | "invalid_content" // could not be extracted into usable text
  | "budget_exhausted"; // per-run retrieval budget spent

export interface DocumentationFailure {
  ok: false;
  code: DocumentationFailureCode;
  message: string;
  /** Whether retrying later could plausibly succeed. */
  retryable: boolean;
  /** Seconds to wait, when the upstream told us. */
  retryAfterSeconds?: number;
}

export type DocumentationOutcome<T> =
  | { ok: true; data: T }
  | DocumentationFailure;

export function documentationOk<T>(data: T): DocumentationOutcome<T> {
  return { ok: true, data };
}

export function documentationFailure(
  code: DocumentationFailureCode,
  message: string,
  retryable = false,
  retryAfterSeconds?: number,
): DocumentationFailure {
  return { ok: false, code, message, retryable, retryAfterSeconds };
}

export function isDocumentationFailure<T>(
  outcome: DocumentationOutcome<T>,
): outcome is DocumentationFailure {
  return outcome.ok === false;
}

// ── Retrieved-context framing ───────────────────────────────────────────────

/**
 * What an agent is told about a piece of documentation.
 *
 * ⚠️ THE `provenance` LABEL IS THE POINT. An agent must be able to tell retrieved
 * official documentation from its own training knowledge from project facts. These
 * four values are the only permitted labels, and the prompt framing uses them
 * verbatim so nothing is presented as more authoritative than it is.
 */
export type ContextProvenance =
  | "official-documentation"
  | "community-documentation"
  | "project-fact"
  | "model-knowledge";

export interface DocumentationContextBlock {
  provenance: ContextProvenance;
  source: string;
  canonicalUrl: string;
  version: string | null;
  versionMatch: VersionMatch;
  retrievedAt: string;
  stale: boolean;
  text: string;
  approximateTokens: number;
}
