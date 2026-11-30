/**
 * ═══ LIVE DOCUMENTATION — CACHE ═════════════════════════════════════════════
 *
 * Content cache with TTL, conditional-request support, and honest staleness.
 *
 * ── THE RULE THAT MATTERS ───────────────────────────────────────────────────
 *
 * ⚠️ STALE CONTENT IS NEVER PRESENTED AS FRESH. When an upstream fetch fails and a
 * cached copy exists, the copy is returned with `stale: true` and its ORIGINAL
 * `retrievedAt`. The distinction is not cosmetic: an agent told "retrieved 30 seconds
 * ago" will trust a page that may have changed a month ago.
 *
 * ── WHY TTLs DIFFER BY KIND ─────────────────────────────────────────────────
 *
 * Release notes and "latest" pages change weekly; a versioned API reference page is
 * effectively immutable once published. One TTL for both either serves stale release
 * notes or re-fetches immutable pages forever.
 */

import type { DocumentationResult } from "./types";

export type CacheKind = "versioned" | "api-reference" | "general" | "release-notes";

export const DEFAULT_TTL_SECONDS: Record<CacheKind, number> = {
  // A versioned page describes a release that already shipped; it barely changes.
  versioned: 7 * 24 * 60 * 60,
  // API reference pages are stable but do get corrections.
  "api-reference": 24 * 60 * 60,
  general: 6 * 60 * 60,
  // Release notes and "latest" pages change constantly.
  "release-notes": 30 * 60,
};

export interface CacheEntry {
  /** Cache key: provider + canonical URL + version context. */
  key: string;
  result: DocumentationResult;
  /** When the content was actually fetched upstream. */
  retrievedAt: number;
  /** When this entry stops being fresh. */
  expiresAt: number;
  /** Conditional-request validators from the upstream response. */
  etag: string | null;
  lastModified: string | null;
  kind: CacheKind;
}

export interface CacheLookup {
  status: "fresh" | "expired" | "miss";
  entry: CacheEntry | null;
}

/**
 * Cache key.
 *
 * ⚠️ THE VERSION IS PART OF THE KEY. Next.js 14 and Next.js 16 documentation for the
 * same URL path are different content; sharing a key would serve one as the other.
 */
export function cacheKey(input: {
  provider: string;
  canonicalUrl: string;
  version?: string | null;
}): string {
  const version = input.version ?? "unversioned";
  return `${input.provider}::${input.canonicalUrl}::${version}`;
}

export interface DocumentationCache {
  get(key: string): Promise<CacheEntry | null>;
  set(entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  /** Remove entries whose retention has fully elapsed. */
  prune(now?: number): Promise<number>;
}

/** How long an expired entry is still usable as a stale fallback. */
export const STALE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function isFresh(entry: CacheEntry, now = Date.now()): boolean {
  return entry.expiresAt > now;
}

export function isUsableAsStale(entry: CacheEntry, now = Date.now()): boolean {
  return entry.expiresAt + STALE_RETENTION_MS > now;
}

/**
 * In-memory cache.
 *
 * ⚠️ PROCESS-LOCAL AND BOUNDED. This is the default and it is deliberately not a
 * distributed cache: it needs no infrastructure, and its worst failure is a cold
 * start. The `DocumentationCache` interface exists so a database-backed
 * implementation (migration 78's `documentation_cache`) can replace it without
 * changing callers.
 */
export class MemoryDocumentationCache implements DocumentationCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  async get(key: string): Promise<CacheEntry | null> {
    return this.entries.get(key) ?? null;
  }

  async set(entry: CacheEntry): Promise<void> {
    // Simple bound: drop the oldest-inserted entry when full. Map preserves
    // insertion order, so the first key is the oldest.
    if (!this.entries.has(entry.key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(entry.key, entry);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async prune(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (!isUsableAsStale(entry, now)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Test seam. */
  size(): number {
    return this.entries.size;
  }
}

export function buildCacheEntry(input: {
  provider: string;
  result: DocumentationResult;
  kind: CacheKind;
  ttlSeconds?: number;
  etag?: string | null;
  lastModified?: string | null;
  now?: number;
}): CacheEntry {
  const now = input.now ?? Date.now();
  const ttl = (input.ttlSeconds ?? DEFAULT_TTL_SECONDS[input.kind]) * 1000;
  return {
    key: cacheKey({
      provider: input.provider,
      canonicalUrl: input.result.canonicalUrl,
      version: input.result.version,
    }),
    result: input.result,
    retrievedAt: now,
    expiresAt: now + ttl,
    etag: input.etag ?? null,
    lastModified: input.lastModified ?? null,
    kind: input.kind,
  };
}

/**
 * Classify a page so its TTL is sensible.
 *
 * A URL containing an explicit version segment is treated as versioned; a changelog
 * or release page gets the short TTL.
 */
export function classifyPage(url: string): CacheKind {
  const lower = url.toLowerCase();
  if (/changelog|release-notes|releases|whats-new|blog/.test(lower)) return "release-notes";
  if (/\/v?\d+(\.\d+)?(\/|$)/.test(lower)) return "versioned";
  if (/\/api(-reference)?\/|\/reference\//.test(lower)) return "api-reference";
  return "general";
}

/**
 * Turn a cached result into a stale fallback after an upstream failure.
 *
 * ⚠️ `retrievedAt` IS NOT UPDATED. It keeps saying when the content was actually
 * fetched, which is the whole point of marking it stale.
 */
export function asStale(entry: CacheEntry): DocumentationResult {
  return {
    ...entry.result,
    stale: true,
    cacheStatus: "stale-fallback",
  };
}

export function asFreshHit(entry: CacheEntry): DocumentationResult {
  return {
    ...entry.result,
    stale: false,
    cacheStatus: "hit",
  };
}
