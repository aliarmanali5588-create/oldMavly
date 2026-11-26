import { log } from "./generation-poller.mjs";

/**
 * ═══ CUSTOMER HOSTING RECONCILE TICK CLIENT ══════════════════════════════════
 *
 * A second, independent loopback scheduler on the same Railway worker service.
 * It owns no hosting logic: the claim, lease, provider reads, lifecycle write and
 * cleanup all live in the TypeScript service behind the authenticated route.
 *
 *   · the target is derived from the already-validated loopback origin, never
 *     from a caller-supplied URL;
 *   · the bearer secret is the same server-only `CRON_SECRET` the generation
 *     tick uses; it is sent nowhere else;
 *   · at most ONE reconcile tick is in flight, so a slow Railway read cannot
 *     pile up and a second process cannot double-advance an attempt.
 *
 * ⚠️ THE HOSTING LOOP MUST NEVER STARVE GENERATION. It runs on its own timer,
 * independent of `startScheduler`, and its tick is bounded by the route's own
 * two-attempt claim.
 */

export const HOSTING_TICK_PATH = "/api/internal/hosting-reconciler/tick";
export const DEFAULT_HOSTING_INTERVAL_MS = 60_000;
export const MIN_HOSTING_INTERVAL_MS = 15_000;
export const MAX_HOSTING_INTERVAL_MS = 300_000;
const TICK_TIMEOUT_MS = 110_000;

function parseInterval(raw) {
  const value = (raw ?? "").trim();
  if (!/^\d{4,6}$/.test(value)) return DEFAULT_HOSTING_INTERVAL_MS;
  const parsed = Number.parseInt(value, 10);
  if (parsed < MIN_HOSTING_INTERVAL_MS || parsed > MAX_HOSTING_INTERVAL_MS) {
    return DEFAULT_HOSTING_INTERVAL_MS;
  }
  return parsed;
}

export function readHostingConfiguration(env = process.env) {
  const secret = (env.CRON_SECRET ?? "").trim();
  if (secret.length < 32) throw new Error("missing_or_weak_cron_secret");
  // The hosting claim RPCs reuse migration 71's private Railway proof. Fail at
  // startup instead of producing ticks the database must refuse.
  const claimSecret = (env.MAVLY_GENERATION_WORKER_CLAIM_SECRET ?? "").trim();
  if (claimSecret.length < 32) throw new Error("missing_or_weak_worker_claim_secret");
  const origin = new URL(
    env.MAVLY_WORKER_INTERNAL_ORIGIN?.trim() ||
      (env.MAVLY_WORKER_INTERNAL_PORT?.trim()
        ? `http://127.0.0.1:${env.MAVLY_WORKER_INTERNAL_PORT.trim()}`
        : "http://127.0.0.1:3100"),
  );
  const hostname = origin.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    origin.protocol !== "http:" ||
    !["127.0.0.1", "::1", "localhost"].includes(hostname) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/"
  ) {
    throw new Error("invalid_hosting_origin");
  }
  return {
    secret,
    url: new URL(HOSTING_TICK_PATH, origin).href,
    intervalMs: parseInterval(env.MAVLY_HOSTING_RECONCILE_INTERVAL_MS),
  };
}

function sleep(ms, signal) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(true), ms);
    function finish(value) {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }
    function onAbort() {
      finish(false);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run one hosting reconcile tick. Exported for a focused unit test of the URL and
 * authorization shape; the supervisor calls the scheduler below.
 */
export async function invokeHostingTick(configuration) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TICK_TIMEOUT_MS);
  try {
    const response = await fetch(configuration.url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${configuration.secret}`,
        accept: "application/json",
      },
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.ok !== true) {
      log("hosting_worker.tick_failed", {
        status: response.status,
        code: payload?.code ?? "UNKNOWN",
      });
      return false;
    }
    const data = payload.data ?? {};
    log("hosting_worker.tick_finished", {
      reconcile: data.reconcile ?? null,
      cleanup: data.cleanup ?? null,
    });
    return true;
  } catch (error) {
    log("hosting_worker.tick_failed", {
      reason: error instanceof Error && error.name === "AbortError" ? "timeout" : "unreachable",
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start the hosting loop. It resolves when the supervisor shuts down; a tick
 * failure is logged and retried on the next interval.
 */
export async function startHostingScheduler(configuration, shutdownController) {
  const hosting = configuration.hosting ?? readHostingConfiguration();
  let inFlight = false;

  const tick = async () => {
    if (inFlight || shutdownController.signal.aborted) return;
    inFlight = true;
    try {
      await invokeHostingTick(hosting);
    } finally {
      inFlight = false;
    }
  };

  log("hosting_worker.started", { intervalMs: hosting.intervalMs });
  await tick();
  while (await sleep(hosting.intervalMs, shutdownController.signal)) {
    await tick();
  }
  log("hosting_worker.stopped", {});
}
