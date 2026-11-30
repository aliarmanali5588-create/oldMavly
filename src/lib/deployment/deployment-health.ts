/**
 * ═══ DEPLOYMENT HEALTH ══════════════════════════════════════════════════════
 *
 * Health verification for a deployed application, with a standard endpoint
 * contract offered to generated apps.
 *
 * ── WHAT "HEALTHY" IS ALLOWED TO MEAN ───────────────────────────────────────
 *
 * A TCP connection is not health. A 200 from a static file is not health either if
 * the app's own routes are broken. This module therefore verifies, in order:
 *
 *   1. the hostname resolves to a public address (private ranges refused);
 *   2. HTTPS answers with a status the app's own origin accepts;
 *   3. a redirect stays inside the app's own origin;
 *   4. when the app implements `/api/health`, that endpoint answers with a
 *      well-formed body.
 *
 * ── THE STANDARD CONTRACT ───────────────────────────────────────────────────
 *
 * Generated applications may implement `GET /api/health` returning
 * `{ "status": "ok" }`. Mavly uses it when present. When it is absent, Mavly falls
 * back to the root probe and reports REDUCED confidence rather than claiming a
 * full health verification it did not perform.
 *
 * ⚠️ THE RESPONSE BODY IS NEVER FORWARDED TO A USER. It is untrusted text from a
 * customer application and could contain anything. Only the parsed `status` field
 * is read, and only its shape is validated.
 */

import { publicUrlRejectionReason } from "@/lib/safe-url";

export const HEALTH_ENDPOINT_PATH = "/api/health";

/** How long one health probe may take. */
const HEALTH_TIMEOUT_MS = 8_000;
/** How long the DNS safety pre-check may take. */
const DNS_CHECK_TIMEOUT_MS = 2_000;
/** How many times a probe is retried during the startup grace period. */
export const HEALTH_MAX_ATTEMPTS = 3;
/** Delay between probe attempts. */
export const HEALTH_RETRY_DELAY_MS = 3_000;
/** How long after deploy start the app is allowed to still be booting. */
export const HEALTH_STARTUP_GRACE_MS = 90_000;

export type HealthConfidence = "verified" | "reduced" | "failed";

export interface HealthCheckResult {
  ok: boolean;
  confidence: HealthConfidence;
  /** What was probed: the standard endpoint, or the root fallback. */
  probedPath: string;
  httpStatus: number | null;
  /** Bounded, secret-free explanation. */
  message: string | null;
  checkedAt: string;
  durationMs: number;
}

/**
 * Validate a `/api/health` response body.
 *
 * The contract is deliberately minimal: a JSON object with a `status` string. A
 * body that is not JSON, or has no `status`, means the app does not implement the
 * contract — which is a fallback, not a failure.
 *
 * ⚠️ `status` values other than `ok` are treated as a real failure. An app that
 * reports `degraded` or `error` about itself is believed.
 */
export function parseHealthBody(raw: string): { ok: boolean; status: string | null } {
  if (raw.length > 4_096) return { ok: false, status: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: null };
    }
    const status = (parsed as Record<string, unknown>).status;
    if (typeof status !== "string") return { ok: false, status: null };
    return { ok: status.trim().toLowerCase() === "ok", status };
  } catch {
    return { ok: false, status: null };
  }
}

/**
 * Whether an HTTP status counts as a healthy answer.
 *
 * 2xx is healthy. A 3xx is healthy ONLY when it stays on the app's own origin —
 * a redirect to an external login page is not the app being up, it is the app
 * being misconfigured.
 */
export function healthStatusAcceptable(
  status: number,
  location: string | null,
  expectedOrigin: string,
): boolean {
  if (status >= 200 && status < 300) return true;
  if (status >= 300 && status < 400 && location) {
    try {
      const redirect = new URL(location, expectedOrigin);
      return (
        redirect.origin === expectedOrigin &&
        !redirect.username &&
        !redirect.password
      );
    } catch {
      return false;
    }
  }
  return false;
}

export interface ProbeHealthInput {
  hostname: string;
  /** Injectable for tests. Production uses the global fetch. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Probe one exact hostname for health.
 *
 * The URL is built from a validated hostname — never from a caller-supplied URL —
 * so this cannot be pointed at an internal address. Redirects are never followed
 * automatically and the body is read only for the health contract, bounded.
 */
export async function probeDeploymentHealth(
  input: ProbeHealthInput,
): Promise<HealthCheckResult> {
  const now = input.now ?? Date.now;
  const started = now();
  const fetchImpl = input.fetchImpl ?? fetch;

  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(input.hostname)) {
    return {
      ok: false,
      confidence: "failed",
      probedPath: HEALTH_ENDPOINT_PATH,
      httpStatus: null,
      message: "The hostname is not valid.",
      checkedAt: new Date(started).toISOString(),
      durationMs: 0,
    };
  }

  const origin = `https://${input.hostname}`;

  /**
   * The DNS safety pre-check runs once, before any request. A hostname resolving
   * into a private range is refused outright: probing it would be an SSRF.
   */
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const rejection = await Promise.race([
    publicUrlRejectionReason(`${origin}${HEALTH_ENDPOINT_PATH}`),
    new Promise<string>((resolve) => {
      dnsTimer = setTimeout(() => resolve("DNS check timed out"), DNS_CHECK_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (dnsTimer) clearTimeout(dnsTimer);
  });

  if (rejection) {
    return {
      ok: false,
      confidence: "failed",
      probedPath: HEALTH_ENDPOINT_PATH,
      httpStatus: null,
      message: "The hostname did not resolve to a safe public address.",
      checkedAt: new Date(started).toISOString(),
      durationMs: now() - started,
    };
  }

  /**
   * Try the standard contract first. A 404 there means the app does not implement
   * it, and the root probe is the fallback with reduced confidence.
   */
  const contractProbe = await probeOnce(fetchImpl, `${origin}${HEALTH_ENDPOINT_PATH}`, origin, true);
  if (contractProbe.kind === "healthy") {
    return {
      ok: true,
      confidence: "verified",
      probedPath: HEALTH_ENDPOINT_PATH,
      httpStatus: contractProbe.status,
      message: null,
      checkedAt: new Date(started).toISOString(),
      durationMs: now() - started,
    };
  }
  if (contractProbe.kind === "unhealthy") {
    return {
      ok: false,
      confidence: "failed",
      probedPath: HEALTH_ENDPOINT_PATH,
      httpStatus: contractProbe.status,
      message: contractProbe.message,
      checkedAt: new Date(started).toISOString(),
      durationMs: now() - started,
    };
  }

  /**
   * `absent` — no health contract. Fall back to the root document and say plainly
   * that confidence is reduced.
   */
  const rootProbe = await probeOnce(fetchImpl, `${origin}/`, origin, false);
  if (rootProbe.kind === "healthy") {
    return {
      ok: true,
      confidence: "reduced",
      probedPath: "/",
      httpStatus: rootProbe.status,
      message:
        "The application answered over HTTPS but does not implement /api/health, so health confidence is reduced.",
      checkedAt: new Date(started).toISOString(),
      durationMs: now() - started,
    };
  }

  return {
    ok: false,
    confidence: "failed",
    probedPath: "/",
    httpStatus: rootProbe.kind === "unhealthy" ? rootProbe.status : null,
    message:
      rootProbe.kind === "unhealthy"
        ? rootProbe.message
        : "The application did not return a valid HTTPS response.",
    checkedAt: new Date(started).toISOString(),
    durationMs: now() - started,
  };
}

type ProbeOutcome =
  | { kind: "healthy"; status: number }
  | { kind: "unhealthy"; status: number; message: string }
  | { kind: "absent" };

async function probeOnce(
  fetchImpl: typeof fetch,
  url: string,
  expectedOrigin: string,
  readBody: boolean,
): Promise<ProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: { accept: readBody ? "application/json" : "text/html" },
    });

    /**
     * A 404 on the health contract is "not implemented", which is a fallback. On
     * the root probe a 404 is a real failure — the site serves nothing.
     */
    if (readBody && response.status === 404) {
      await response.body?.cancel();
      return { kind: "absent" };
    }

    if (!healthStatusAcceptable(response.status, response.headers.get("location"), expectedOrigin)) {
      const status = response.status;
      await response.body?.cancel();
      return {
        kind: "unhealthy",
        status,
        message: `The application returned HTTP ${status}.`,
      };
    }

    if (!readBody) {
      await response.body?.cancel();
      return { kind: "healthy", status: response.status };
    }

    /**
     * Read at most 4 KiB. A health endpoint that streams megabytes is not a health
     * endpoint, and reading it would be a memory hazard.
     */
    const text = await readBounded(response, 4_096);
    const parsed = parseHealthBody(text);
    if (parsed.status === null) {
      /**
       * A 200 with a body that is not the contract means the app answered but does
       * not implement it. Fall back rather than fail.
       */
      return { kind: "absent" };
    }
    if (!parsed.ok) {
      return {
        kind: "unhealthy",
        status: response.status,
        message: `The application reports its own status as "${parsed.status}".`,
      };
    }
    return { kind: "healthy", status: response.status };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      kind: "unhealthy",
      status: 0,
      message: timedOut
        ? "The application health check timed out."
        : "The application did not return a valid HTTPS response.",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.slice(0, Math.max(0, maxBytes - (total - value.byteLength))));
        break;
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

/**
 * Probe with bounded retries during a startup grace period.
 *
 * A freshly deployed app needs a moment. Retrying is correct; retrying forever is
 * not, so the attempt count is fixed and the total wait is bounded.
 */
export async function probeWithRetries(
  input: ProbeHealthInput & {
    attempts?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<HealthCheckResult> {
  const attempts = Math.min(Math.max(input.attempts ?? HEALTH_MAX_ATTEMPTS, 1), 5);
  const delayMs = input.delayMs ?? HEALTH_RETRY_DELAY_MS;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let last: HealthCheckResult | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await probeDeploymentHealth(input);
    if (last.ok) return last;
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return last as HealthCheckResult;
}

/**
 * Whether a deployment may be called production-ready.
 *
 * ⚠️ REDUCED CONFIDENCE IS NOT READY. A root probe proves the host answers; it does
 * not prove the application works. Only a verified contract counts as ready, and a
 * deployment without one is reported as "live, unverified" rather than ready.
 */
export function isProductionReady(result: HealthCheckResult): boolean {
  return result.ok && result.confidence === "verified";
}
