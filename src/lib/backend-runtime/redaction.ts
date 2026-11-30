/**
 * ═══ RUNTIME TEXT REDACTION (PURE) ══════════════════════════════════════════
 *
 * Runtime messages come from providers, HTTP responses and generated-app
 * behavior. They are untrusted text. This module bounds their size, removes
 * control characters and redacts shapes that commonly carry credentials.
 *
 * ⚠️ Redaction is defence in depth, not permission to pass a secret in. Callers
 * must never place a secret, payload, authorization header, connection string or
 * provider token into a runtime event in the first place.
 */

const MAX_TEXT = 500;

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(?:postgres(?:ql)?|mysql|mongodb|redis):\/\/[^\s"'<>]+/gi, "[redacted-connection-string]"],
  [/\b(?:api[_-]?key|secret|token|password|authorization)\s*[:=]\s*[^\s,;]{4,}/gi, "$1=[redacted]"],
];

export function redactRuntimeText(value: unknown, maxLength = MAX_TEXT): string {
  const raw = typeof value === "string" ? value : value instanceof Error ? value.message : "";
  let text = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "Runtime operation failed.";
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
}

/** A bounded, JSON-safe metadata object for a runtime event. */
export function boundedRuntimeMetadata(
  value: Record<string, unknown> | null | undefined,
  maxBytes = 4096,
): Record<string, unknown> {
  if (!value) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) continue;
    if (typeof entry === "string") {
      safe[key] = redactRuntimeText(entry, 300);
    } else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) {
      safe[key] = entry;
    } else if (Array.isArray(entry)) {
      safe[key] = entry
        .slice(0, 20)
        .map((item) => (typeof item === "string" ? redactRuntimeText(item, 120) : null))
        .filter((item) => item !== null);
    }
    if (Buffer.byteLength(JSON.stringify(safe), "utf8") > maxBytes) {
      delete safe[key];
      break;
    }
  }
  return safe;
}
