/**
 * ═══ LIVE DOCUMENTATION — URL AND ADDRESS GUARDS ════════════════════════════
 *
 * A documentation fetcher is an outbound HTTP client driven by package names, page
 * URLs and search results. That is an SSRF surface, and this file is the only place
 * that decides whether a URL may be fetched.
 *
 * ── THE THREE CHECKS, IN ORDER ──────────────────────────────────────────────
 *
 *   1. SHAPE     — https only, no credentials in the URL, no fragment, bounded length.
 *   2. HOST      — must match a provider's explicit allowlist. Not a suffix match on
 *                  a string; a real host-vs-suffix comparison, so `evil-nextjs.org`
 *                  cannot pass as `nextjs.org`.
 *   3. ADDRESS   — the resolved IP must not be private, loopback, link-local, CGNAT,
 *                  multicast, reserved, or a cloud metadata endpoint. This is checked
 *                  on the RESOLVED address, because a public hostname can resolve to
 *                  169.254.169.254.
 *
 * ── WHY ALL THREE ───────────────────────────────────────────────────────────
 *
 * Host allowlisting alone is defeated by DNS rebinding: an attacker-controlled
 * allowlisted hostname can resolve to an internal address. Address checking alone is
 * defeated by open redirects to arbitrary hosts. Neither alone is enough, so a fetch
 * must pass all three, and redirects are re-validated at every hop.
 *
 * ⚠️ NOTHING HERE DOES NETWORK I/O EXCEPT THE EXPLICIT RESOLVER. The pure checks are
 * separated from resolution so they can be tested exhaustively without a network.
 */

import { isIP } from "node:net";

// ── Failure shape ───────────────────────────────────────────────────────────

export type UrlGuardFailureCode =
  | "blocked_url"
  | "blocked_address"
  | "invalid_url"
  | "too_long";

export interface UrlGuardFailure {
  ok: false;
  code: UrlGuardFailureCode;
  message: string;
}

export type UrlGuardResult = { ok: true; url: URL } | UrlGuardFailure;

function guardFailure(code: UrlGuardFailureCode, message: string): UrlGuardFailure {
  return { ok: false, code, message };
}

export const MAX_URL_LENGTH = 2048;

// ── Check 1: shape ──────────────────────────────────────────────────────────

/**
 * Structural validation only. No host or address opinion.
 *
 * ⚠️ HTTPS ONLY. A documentation fetch over plaintext can be rewritten in transit,
 * and the content is then fed to a model as authoritative reference.
 */
export function checkUrlShape(raw: string): UrlGuardResult {
  if (typeof raw !== "string" || raw.trim() === "") {
    return guardFailure("invalid_url", "The URL is empty.");
  }
  if (raw.length > MAX_URL_LENGTH) {
    return guardFailure("too_long", `The URL exceeds ${MAX_URL_LENGTH} characters.`);
  }

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return guardFailure("invalid_url", "The URL could not be parsed.");
  }

  if (url.protocol !== "https:") {
    return guardFailure("blocked_url", "Only https URLs may be fetched.");
  }
  // Credentials in a URL are never legitimate here, and `user:pass@host` is a
  // classic parser-confusion trick.
  if (url.username !== "" || url.password !== "") {
    return guardFailure("blocked_url", "URLs with embedded credentials are refused.");
  }
  if (url.hostname === "") {
    return guardFailure("invalid_url", "The URL has no host.");
  }
  // Fragments never reach the server; keeping them would break cache keys.
  url.hash = "";

  return { ok: true, url };
}

// ── Check 2: host allowlist ─────────────────────────────────────────────────

/**
 * Does `hostname` equal `domain` or end with `.` + `domain`?
 *
 * ⚠️ THIS IS NOT `endsWith(domain)`. `evil-nextjs.org`.endsWith("nextjs.org") is
 * false, but `notnextjs.org`.endsWith("nextjs.org") is also false while
 * `nextjs.org.evil.com` would pass a naive `includes` check. Comparing on a dot
 * boundary is the only correct form.
 */
export function hostMatchesDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const base = domain.toLowerCase().replace(/\.$/, "");
  if (host === base) return true;
  return host.endsWith(`.${base}`);
}

export interface HostAllowlistDecision {
  allowed: boolean;
  matchedDomain: string | null;
}

export function checkHostAllowlist(
  hostname: string,
  allowedDomains: readonly string[],
): HostAllowlistDecision {
  for (const domain of allowedDomains) {
    if (hostMatchesDomain(hostname, domain)) {
      return { allowed: true, matchedDomain: domain };
    }
  }
  return { allowed: false, matchedDomain: null };
}

// ── Check 3: resolved address ───────────────────────────────────────────────

/**
 * Is this literal IP address one we must never fetch from?
 *
 * ⚠️ FAIL CLOSED ON ANYTHING UNPARSEABLE. A resolver returning something we cannot
 * classify is not permission to proceed.
 *
 * The ranges below are the ones that matter for SSRF: loopback, private, link-local
 * (including the 169.254.169.254 cloud metadata endpoint), CGNAT, multicast,
 * reserved, documentation-only, and the IPv6 equivalents including IPv4-mapped
 * forms — because `::ffff:127.0.0.1` reaches loopback.
 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true; // unparseable → refuse

  if (family === 4) return isBlockedIPv4(address);
  return isBlockedIPv6(address);
}

function isBlockedIPv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts;

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast

  return false;
}

function isBlockedIPv6(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0]; // strip zone id

  if (normalized === "::" || normalized === "::1") return true; // unspecified, loopback
  if (normalized.startsWith("fe80")) return true; // link-local
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // unique local
  if (normalized.startsWith("ff")) return true; // multicast

  // IPv4-mapped (::ffff:127.0.0.1) and IPv4-compatible forms reach IPv4 space.
  const mapped = normalized.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isBlockedIPv4(mapped[1]);

  // 2001:db8::/32 is documentation-only; 64:ff9b::/96 is NAT64 to IPv4.
  if (normalized.startsWith("2001:db8")) return true;
  if (normalized.startsWith("64:ff9b")) return true;

  return false;
}

// ── Combined decision ───────────────────────────────────────────────────────

export interface UrlGuardOptions {
  allowedDomains: readonly string[];
  /**
   * Resolver seam. Production passes `dnsLookup`; tests pass a stub so every
   * address class can be exercised without a network.
   *
   * ⚠️ RETURNING AN EMPTY ARRAY IS A REFUSAL, NOT A PASS. A host that does not
   * resolve cannot be fetched.
   */
  resolve?: (hostname: string) => Promise<string[]>;
}

export interface UrlGuardDecision {
  ok: true;
  url: URL;
  /** The addresses that were checked and accepted. */
  addresses: string[];
}

export type UrlGuardOutcome = UrlGuardDecision | UrlGuardFailure;

/**
 * The full three-check gate.
 *
 * A hostname that is already a literal IP skips resolution and is checked directly.
 */
export async function guardDocumentationUrl(
  raw: string,
  options: UrlGuardOptions,
): Promise<UrlGuardOutcome> {
  const shape = checkUrlShape(raw);
  if (shape.ok === false) return shape;

  const host = checkHostAllowlist(shape.url.hostname, options.allowedDomains);
  if (!host.allowed) {
    return guardFailure(
      "blocked_url",
      `The host ${shape.url.hostname} is not on this provider's documentation allowlist.`,
    );
  }

  // A literal IP in the URL is checked without resolution.
  if (isIP(shape.url.hostname) !== 0) {
    if (isBlockedAddress(shape.url.hostname)) {
      return guardFailure("blocked_address", "That address is not fetchable.");
    }
    return { ok: true, url: shape.url, addresses: [shape.url.hostname] };
  }

  if (!options.resolve) {
    // ⚠️ NO RESOLVER MEANS NO ADDRESS CHECK, WHICH MEANS NO FETCH. Refusing is the
    // only safe default; silently skipping the check would leave the SSRF hole open
    // in exactly the configuration where nobody is looking.
    return guardFailure(
      "blocked_address",
      "Address verification is unavailable, so the URL cannot be fetched.",
    );
  }

  let addresses: string[];
  try {
    addresses = await options.resolve(shape.url.hostname);
  } catch {
    return guardFailure("blocked_address", "The host could not be resolved.");
  }

  if (addresses.length === 0) {
    return guardFailure("blocked_address", "The host did not resolve to any address.");
  }

  // ⚠️ EVERY RESOLVED ADDRESS MUST PASS. A host resolving to one public and one
  // private address is a rebinding attempt, not a lucky coincidence.
  for (const address of addresses) {
    if (isBlockedAddress(address)) {
      return guardFailure(
        "blocked_address",
        "The host resolves to an address that is not fetchable.",
      );
    }
  }

  return { ok: true, url: shape.url, addresses };
}

// ── Redirect revalidation ───────────────────────────────────────────────────

/**
 * A redirect target must pass the same gate as the original URL.
 *
 * ⚠️ REDIRECTS ARE THE MOST COMMON SSRF BYPASS. An allowlisted documentation host
 * that redirects to an internal address defeats a host allowlist entirely, so every
 * hop is re-checked rather than trusting the first decision.
 */
export async function guardRedirect(
  location: string,
  from: URL,
  options: UrlGuardOptions,
): Promise<UrlGuardOutcome> {
  let resolved: URL;
  try {
    resolved = new URL(location, from);
  } catch {
    return guardFailure("invalid_url", "The redirect target could not be parsed.");
  }
  return guardDocumentationUrl(resolved.toString(), options);
}

export const MAX_REDIRECTS = 3;
