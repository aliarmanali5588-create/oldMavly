/**
 * ═══ MAVLY MCP — TRANSPORT SECURITY ═════════════════════════════════════════
 *
 * Origin validation and DNS-rebinding defense for the MCP endpoint.
 *
 * ── THE TWO ATTACKS THIS STOPS ──────────────────────────────────────────────
 *
 * 1. DNS REBINDING. A page on `evil.example` resolves its own hostname to
 *    `127.0.0.1` after the browser has already loaded it, then calls
 *    `http://127.0.0.1:3000/api/mcp` with the victim's cookies. The `Host` header says
 *    `evil.example`, so rejecting a `Host` that is not one of ours stops it.
 *
 * 2. CROSS-SITE REQUEST FORGERY. A page on any origin POSTs to the endpoint. The
 *    browser attaches `Origin: https://evil.example`. Rejecting an `Origin` that is
 *    not allowlisted stops it — and this must apply to GET as well as POST, because
 *    the SSE stream is a GET.
 *
 * ⚠️ BOTH ARE REQUIRED. Origin alone misses a non-browser client that sets no Origin;
 * Host alone misses a same-host cross-origin request. Together they cover the browser
 * threat model, and the session check covers the rest.
 */

export type TransportRejection =
  | "origin_missing"
  | "origin_not_allowed"
  | "host_not_allowed"
  | "method_not_allowed"
  | "content_type_invalid";

export interface TransportCheckInput {
  method: string;
  headers: Headers;
  /** Origins explicitly allowed. Empty means same-origin only. */
  allowedOrigins: readonly string[];
  /** The deployment's own origin, e.g. `https://mavly.app`. */
  selfOrigin: string | null;
  /** Whether a request with no Origin header may proceed (non-browser clients). */
  allowMissingOrigin: boolean;
}

export type TransportCheck =
  | { ok: true }
  | { ok: false; reason: TransportRejection; message: string; status: number };

/**
 * Validate the request's Origin.
 *
 * ⚠️ `null` ORIGIN IS NOT "NO ORIGIN". A sandboxed iframe sends the literal string
 * `null`, which is an opaque origin and must be treated as untrusted, not as absent.
 */
export function checkOrigin(input: {
  headers: Headers;
  allowedOrigins: readonly string[];
  selfOrigin: string | null;
  allowMissingOrigin: boolean;
}): TransportCheck {
  const raw = input.headers.get("origin");

  if (raw === null) {
    if (input.allowMissingOrigin) return { ok: true };
    return {
      ok: false,
      reason: "origin_missing",
      message: "This endpoint requires an Origin header.",
      status: 403,
    };
  }

  const origin = raw.trim();

  // ⚠️ The literal string "null" is an opaque origin from a sandboxed context or a
  // file:// page. It is never allowlisted.
  if (origin === "" || origin.toLowerCase() === "null") {
    return {
      ok: false,
      reason: "origin_not_allowed",
      message: "This origin is not allowed.",
      status: 403,
    };
  }

  if (input.selfOrigin && normalizeOrigin(origin) === normalizeOrigin(input.selfOrigin)) {
    return { ok: true };
  }

  for (const allowed of input.allowedOrigins) {
    if (normalizeOrigin(origin) === normalizeOrigin(allowed)) return { ok: true };
  }

  return {
    ok: false,
    reason: "origin_not_allowed",
    message: "This origin is not allowed.",
    status: 403,
  };
}

/**
 * Validate the Host header against the deployment's own host.
 *
 * ⚠️ A MISSING HOST IS REFUSED. HTTP/1.1 requires it, and a request without one is
 * either malformed or an attempt to dodge the check.
 */
export function checkHost(input: {
  headers: Headers;
  allowedHosts: readonly string[];
}): TransportCheck {
  const host = input.headers.get("host");
  if (!host || host.trim() === "") {
    return {
      ok: false,
      reason: "host_not_allowed",
      message: "This host is not allowed.",
      status: 421,
    };
  }

  const normalized = host.trim().toLowerCase();
  // Strip a default port so `mavly.app:443` matches `mavly.app`.
  const withoutPort = normalized.replace(/:(80|443)$/, "");

  for (const allowed of input.allowedHosts) {
    const candidate = allowed.trim().toLowerCase().replace(/:(80|443)$/, "");
    if (candidate === "" ) continue;
    if (withoutPort === candidate) return { ok: true };
  }

  return {
    ok: false,
    reason: "host_not_allowed",
    message: "This host is not allowed.",
    status: 421,
  };
}

/**
 * The full transport check.
 *
 * ⚠️ METHODS ARE LIMITED BEFORE ANY PARSING. Streamable HTTP uses POST for messages
 * and GET for the server-to-client stream; DELETE ends a session. Anything else is
 * refused without reading the body.
 */
export function checkTransport(input: TransportCheckInput): TransportCheck {
  const method = input.method.toUpperCase();
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    return {
      ok: false,
      reason: "method_not_allowed",
      message: "Only POST, GET and DELETE are supported.",
      status: 405,
    };
  }

  const origin = checkOrigin({
    headers: input.headers,
    allowedOrigins: input.allowedOrigins,
    selfOrigin: input.selfOrigin,
    allowMissingOrigin: input.allowMissingOrigin,
  });
  if (origin.ok === false) return origin;

  if (input.selfOrigin) {
    const selfHost = hostFromOrigin(input.selfOrigin);
    const allowedHosts = selfHost ? [selfHost] : [];
    const host = checkHost({ headers: input.headers, allowedHosts });
    if (host.ok === false) return host;
  }

  // ⚠️ POST MUST BE JSON. A form-encoded POST is a classic CSRF shape and is also not
  // a valid MCP message.
  if (method === "POST") {
    const contentType = (input.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      return {
        ok: false,
        reason: "content_type_invalid",
        message: "POST requires Content-Type: application/json.",
        status: 415,
      };
    }
  }

  return { ok: true };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, "");
}

function hostFromOrigin(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Derive the deployment's own origin from a request URL.
 *
 * ⚠️ USES THE FORWARDED PROTOCOL, NOT THE SOCKET'S. Behind a proxy the socket is
 * plain HTTP while the public origin is HTTPS; using the socket protocol would make
 * every same-origin request fail the check.
 */
export function selfOriginFromRequest(url: URL, headers: Headers): string {
  const forwardedProto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : url.protocol.replace(":", "");
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || headers.get("host") || url.host;
  return `${proto}://${host}`;
}
