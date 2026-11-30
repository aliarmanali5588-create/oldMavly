/**
 * ═══ MAVLY MCP — OUTPUT REDACTION ═══════════════════════════════════════════
 *
 * Redacts secrets from tool output before it leaves the server.
 *
 * ── WHY NOT REUSE `redactSensitiveText` ─────────────────────────────────────
 *
 * `src/lib/observability/correlation.ts` is built for log lines: it collapses
 * whitespace and replaces every URL with `[url]`. Both are correct for a log and
 * wrong here — MCP tool output legitimately contains documentation URLs, and those
 * URLs are the citation. Replacing them would delete the most valuable field in a
 * documentation result.
 *
 * So this module redacts structurally instead:
 *
 *   · BY KEY   — a field named `password`, `secret`, `token`, `authorization`,
 *                `apiKey`, `privateKey` has its value replaced regardless of shape.
 *   · BY VALUE — recognizable credential shapes (bearer tokens, JWT, `sk-` keys,
 *                PEM private keys, connection strings with embedded passwords).
 *   · NEVER    — URLs, ids, paths, headings, prose.
 *
 * ⚠️ REDACTION IS APPLIED TO THE STRUCTURE, NOT THE SERIALIZED STRING, so a secret
 * cannot survive by being nested one level deeper or by sitting in an array.
 */

/** Field names whose values are always replaced. Matched case-insensitively. */
const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^password$/i,
  /^passwd$/i,
  /^secret$/i,
  /^client_?secret$/i,
  /^api_?key$/i,
  /^apikey$/i,
  /^access_?token$/i,
  /^refresh_?token$/i,
  /^auth_?token$/i,
  /^bearer$/i,
  /^authorization$/i,
  /^private_?key$/i,
  /^encryption_?key$/i,
  /^signing_?key$/i,
  /^credential$/i,
  /^credentials$/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /^session_?id$/i,
  /^value$/i, // environment-variable writes: the value is the secret
];

/**
 * Value patterns that are credentials regardless of the field they sit in.
 *
 * ⚠️ ORDER MATTERS: PEM blocks and connection strings are matched before the generic
 * token pattern, so a multi-line key is not half-redacted.
 */
const SENSITIVE_VALUE_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  // PEM private keys, including the whole base64 body.
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[redacted-private-key]",
  },
  // Connection strings with an embedded password: scheme://user:pass@host.
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi,
    replacement: "$1:[redacted]@",
  },
  // Bearer tokens.
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "Bearer [redacted]" },
  // JWTs.
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[redacted-jwt]",
  },
  // Provider key shapes, with either separator.
  {
    pattern: /\b(?:sk|rk|pk|gsk|ghp|gho|ghu|ghs|shpat|github_pat)[-_][A-Za-z0-9_-]{8,}\b/gi,
    replacement: "[redacted-key]",
  },
  // AWS access key ids.
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[redacted-aws-key]" },
  // Long opaque tokens. Deliberately 40+ and requiring mixed classes, so a UUID,
  // a sha256 content hash and a documentation slug are all left alone.
  {
    pattern: /\b(?=[A-Za-z0-9+/_-]{40,}={0,2}\b)(?=[^\s]*[A-Z])(?=[^\s]*[a-z])(?=[^\s]*[0-9])[A-Za-z0-9+/_-]{40,}={0,2}\b/g,
    replacement: "[redacted-token]",
  },
];

export const REDACTED = "[redacted]";

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Redact credential shapes inside one string. URLs are preserved. */
export function redactString(input: string): string {
  let text = input;
  for (const { pattern, replacement } of SENSITIVE_VALUE_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export const MAX_REDACTION_DEPTH = 12;

/**
 * Walk a value and redact it.
 *
 * ⚠️ DEPTH IS BOUNDED. A deeply nested or cyclic structure must not hang the server;
 * past the limit the value is replaced rather than traversed further.
 */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACTION_DEPTH) return REDACTED;

  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return REDACTED;

  if (Array.isArray(value)) {
    return value.map((entry) => redactDeep(entry, depth + 1));
  }

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    // ⚠️ Stack traces and messages routinely embed connection strings and file paths.
    return { name: value.name, message: redactString(value.message) };
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        // ⚠️ A null or empty value stays as it is: "no secret set" is useful
        // information and redacting it would hide that fact.
        out[key] = entry === null || entry === undefined || entry === "" ? entry : REDACTED;
        continue;
      }
      out[key] = redactDeep(entry, depth + 1);
    }
    return out;
  }

  return REDACTED;
}
