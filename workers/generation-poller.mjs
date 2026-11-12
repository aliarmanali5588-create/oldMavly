import { createServer } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";

/**
 * ═══ GENERATION WORKER TICK CLIENT ═══════════════════════════════════════════
 *
 * This module authenticates and invokes one bounded generation-worker tick and
 * validates the answer. It owns no generation logic: the pipeline, the durable
 * claim, the lease fence, checkpoints, retries and credit settlement all stay in
 * `src/lib/generation/worker.ts`, executed by whichever host serves the route.
 *
 * TWO TARGETS, ONE QUEUE, EXACTLY ONE ACTIVE CONSUMER:
 *
 *   · `local`  — `http://127.0.0.1:<port>` (default). Used by
 *                `workers/supervisor.mjs`, which runs this same app on loopback
 *                on the Railway worker service. Generation executes on Railway.
 *   · `remote` — an explicit public HTTPS origin. The legacy dispatcher path
 *                (Railway -> Vercel production tick), preserved unchanged so the
 *                cutover can be rolled back by changing one variable.
 *
 * ⚠️ A LOOPBACK TARGET IS ACCEPTED ONLY IN `local` MODE, and only for an exact
 * loopback literal. It never becomes a general "fetch any URL" primitive: the
 * path is fixed, redirects are refused, and the bearer secret is sent nowhere
 * else.
 */

export const TICK_PATH = "/api/internal/generation-worker/tick";
export const POLL_INTERVAL_MS = 60_000;
export const MIN_POLL_INTERVAL_MS = 5_000;
export const MAX_POLL_INTERVAL_MS = 300_000;
export const REQUEST_TIMEOUT_MS = 310_000;
export const HEALTH_STALE_MS = 10 * 60_000;
export const MAX_IN_FLIGHT_TICKS = 4;
export const MAX_IN_FLIGHT_CEILING = 8;
export const DEFAULT_INTERNAL_ORIGIN = "http://127.0.0.1:3100";

export const WORKER_STATUSES = new Set([
  "completed",
  "failed",
  "retry",
  "dead_letter",
  "cancelled",
  "skipped",
  "empty",
  "unavailable",
  "error",
]);

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);

/** Structured, secret-free log line. */
export function log(event, details = {}) {
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`,
  );
}

function parseBoundedInt(raw, fallback, min, max) {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  if (!/^\d{1,6}$/.test(value)) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (parsed < min || parsed > max) return fallback;
  return parsed;
}

function assertUrlShape(origin, { allowLoopback }) {
  const hostname = origin.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");

  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/"
  ) {
    throw new Error("invalid_worker_origin");
  }
  if (!hostname || hostname.endsWith(".")) throw new Error("invalid_worker_origin");

  if (allowLoopback) {
    // Only an exact loopback literal is acceptable; a hostname that merely
    // resolves to loopback would be a DNS-dependent target.
    if (!LOOPBACK_HOSTNAMES.has(hostname.toLowerCase())) {
      throw new Error("invalid_worker_origin");
    }
    if (origin.protocol !== "http:" && origin.protocol !== "https:") {
      throw new Error("invalid_worker_origin");
    }
    return origin.origin;
  }

  if (
    origin.protocol !== "https:" ||
    isIP(hostname) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new Error("invalid_worker_origin");
  }
  return origin.origin;
}

/**
 * Read and validate the tick client configuration. Pure; reads only `env`.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ mode?: "local" | "remote" }} [options]
 */
export function readWorkerConfiguration(env = process.env, options = {}) {
  const secret = env.CRON_SECRET?.trim() ?? "";
  if (secret.length < 32) throw new Error("missing_or_weak_cron_secret");

  const explicitMode = (options.mode ?? env.MAVLY_GENERATION_WORKER_MODE ?? "")
    .trim()
    .toLowerCase();
  const mode =
    explicitMode || (env.MAVLY_GENERATION_WORKER_ORIGIN?.trim() ? "remote" : "local");
  if (mode !== "local" && mode !== "remote") throw new Error("invalid_worker_mode");

  const internalOrigin =
    env.MAVLY_WORKER_INTERNAL_ORIGIN?.trim() ||
    (env.MAVLY_WORKER_INTERNAL_PORT?.trim()
      ? `http://127.0.0.1:${env.MAVLY_WORKER_INTERNAL_PORT.trim()}`
      : DEFAULT_INTERNAL_ORIGIN);
  const rawOrigin =
    mode === "remote" ? env.MAVLY_GENERATION_WORKER_ORIGIN?.trim() ?? "" : internalOrigin;
  if (!rawOrigin) throw new Error("missing_worker_origin");

  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error("invalid_worker_origin");
  }

  const origin = assertUrlShape(parsed, { allowLoopback: mode === "local" });

  return {
    mode,
    origin,
    tickUrl: new URL(TICK_PATH, origin).href,
    secret,
    pollIntervalMs: parseBoundedInt(
      env.MAVLY_WORKER_POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS,
      MAX_POLL_INTERVAL_MS,
    ),
    maxInFlight: parseBoundedInt(
      env.MAVLY_WORKER_MAX_IN_FLIGHT,
      MAX_IN_FLIGHT_TICKS,
      1,
      MAX_IN_FLIGHT_CEILING,
    ),
  };
}

/** Mutable, secret-free worker status shared by the scheduler and health check. */
export function createWorkerState() {
  return {
    inFlight: 0,
    lastActivityAt: Date.now(),
    lastTickAt: null,
    lastTickStatus: "starting",
    stopping: false,
    startedAt: Date.now(),
    ticks: 0,
    /**
     * Ticks that actually advanced a job (as opposed to an empty queue or an
     * unavailable worker). The scheduler compares this counter to decide whether
     * a freed slot should be refilled immediately instead of waiting a full poll
     * interval. See `shouldDispatchImmediately`.
     */
    workTicks: 0,
    failures: 0,
    consecutiveFailures: 0,
    lastDurationMs: null,
  };
}

/** Is the worker's activity recent enough for the health endpoint to be 200? */
export function isWorkerHealthy(state, now = Date.now()) {
  return !state.stopping && now - state.lastActivityAt <= HEALTH_STALE_MS;
}

function healthPayload(state) {
  return {
    status: isWorkerHealthy(state) ? "healthy" : "unhealthy",
    inFlight: state.inFlight,
    lastTickAt: state.lastTickAt,
    lastTickStatus: state.lastTickStatus,
    ticks: state.ticks,
    failures: state.failures,
    consecutiveFailures: state.consecutiveFailures,
    lastDurationMs: state.lastDurationMs,
    uptimeSeconds: Math.max(0, Math.round((Date.now() - state.startedAt) / 1000)),
  };
}

function respondHealth(response, state, statusCode, extra) {
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ...healthPayload(state), ...(extra ?? {}) }));
}

/**
 * The worker's own health server.
 *
 * Liveness only. It never implies that Supabase, the AI provider or the queue is
 * healthy — the authenticated admin queue view and the tick logs answer that.
 * `getExtra` may add supervisor facts (for example whether the local Next.js
 * process is running).
 *
 * `extraRoutes` exists for one explicit, secret-authenticated diagnostic
 * (`/provider-check`). It is not a general router: exact paths only, and the
 * handler owns its own authentication. Without it the server answers only
 * `/health`, exactly as before.
 */
export function createHealthServer(
  state,
  getExtra,
  isReady = () => true,
  extraRoutes = null,
) {
  return createServer((request, response) => {
    if (extraRoutes && request.method === "GET") {
      let pathname = "/";
      try {
        pathname = new URL(request.url ?? "/", "http://worker.local").pathname;
      } catch {
        pathname = "/";
      }
      const handler = Object.prototype.hasOwnProperty.call(extraRoutes, pathname)
        ? extraRoutes[pathname]
        : null;
      if (handler) {
        Promise.resolve(handler(request, response)).catch(() => {
          if (response.headersSent) {
            response.end();
            return;
          }
          response.writeHead(502, {
            "cache-control": "no-store",
            "content-type": "application/json; charset=utf-8",
          });
          response.end(JSON.stringify({ ok: false, code: "DIAGNOSTIC_FAILED" }));
        });
        return;
      }
    }

    const healthy = isWorkerHealthy(state) && isReady();
    if (request.method !== "GET" || request.url !== "/health") {
      respondHealth(response, state, 404, getExtra?.());
      return;
    }
    respondHealth(response, state, healthy ? 200 : 503, getExtra?.());
  });
}

export function delay(milliseconds, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Invoke exactly one tick and validate its answer.
 * Returns true when the tick was a healthy, recognized outcome.
 */
export async function invokeTick(configuration, state, shutdownSignal) {
  const controller = new AbortController();
  const abortOnShutdown = () => controller.abort();
  shutdownSignal.addEventListener("abort", abortOnShutdown, { once: true });
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();
  state.lastActivityAt = startedAt;
  state.lastTickAt = new Date(startedAt).toISOString();
  state.inFlight += 1;

  try {
    const response = await fetch(configuration.tickUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${configuration.secret}`,
        accept: "application/json",
      },
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      state.lastTickStatus = "http_error";
      state.failures += 1;
      state.consecutiveFailures += 1;
      log("generation_worker.tick_failed", {
        httpStatus: response.status,
        durationMs: Date.now() - startedAt,
        consecutiveFailures: state.consecutiveFailures,
      });
      return false;
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      state.lastTickStatus = "invalid_response";
      state.failures += 1;
      state.consecutiveFailures += 1;
      log("generation_worker.tick_failed", {
        reason: "invalid_response",
        durationMs: Date.now() - startedAt,
      });
      return false;
    }

    const data = payload?.ok === true ? payload.data : null;
    const status = typeof data?.status === "string" ? data.status : "";
    if (!WORKER_STATUSES.has(status)) {
      state.lastTickStatus = "invalid_response";
      state.failures += 1;
      state.consecutiveFailures += 1;
      log("generation_worker.tick_failed", {
        reason: "invalid_response",
        durationMs: Date.now() - startedAt,
      });
      return false;
    }

    state.lastTickStatus = status;
    state.ticks += 1;
    state.lastDurationMs = Date.now() - startedAt;
    /**
     * A job was claimed and executed. This is the work-conserving signal: the
     * slot that this tick occupied is free again, and a queued job should use it
     * now rather than waiting for the next poll.
     */
    if (status !== "empty" && status !== "unavailable" && status !== "error") {
      state.workTicks += 1;
    }
    if (status === "unavailable" || status === "error") {
      state.failures += 1;
      state.consecutiveFailures += 1;
    } else {
      state.consecutiveFailures = 0;
    }

    log("generation_worker.tick_finished", {
      status,
      durationMs: state.lastDurationMs,
      ticks: state.ticks,
      failures: state.failures,
      ...(Number.isInteger(data.recovered) ? { recovered: data.recovered } : {}),
      ...(typeof data.verification?.status === "string"
        ? { verificationStatus: data.verification.status }
        : {}),
      ...(typeof data.androidBuild?.status === "string"
        ? { androidBuildStatus: data.androidBuild.status }
        : {}),
    });
    return status !== "unavailable" && status !== "error";
  } catch (error) {
    if (!shutdownSignal.aborted) {
      state.lastTickStatus =
        error?.name === "AbortError" ? "request_timeout" : "request_failed";
      state.failures += 1;
      state.consecutiveFailures += 1;
      log("generation_worker.tick_failed", {
        reason: state.lastTickStatus,
        durationMs: Date.now() - startedAt,
        consecutiveFailures: state.consecutiveFailures,
      });
    }
    return false;
  } finally {
    clearTimeout(timeout);
    shutdownSignal.removeEventListener("abort", abortOnShutdown);
    state.inFlight -= 1;
    state.lastActivityAt = Date.now();
  }
}

/**
 * ═══ WORK-CONSERVING REFILL (PURE) ═══════════════════════════════════════════
 *
 * The original scheduler dispatched exactly one tick per poll interval, so with
 * four allowed in-flight ticks and 60 s polling the worker could accept at most
 * one new job per minute no matter how fast jobs finished. A 1,000-job backlog
 * then sat idle behind a free worker.
 *
 * The queue is the durable buffer, so the scheduler should keep every allowed
 * slot busy while work exists. This predicate answers exactly one question:
 * after a tick finished and released its slot, should another tick start
 * immediately?
 *
 *   · a tick that processed a job   → yes (there may be more ready work);
 *   · an empty queue                → no  (wait for the poll interval);
 *   · unavailable / errored worker  → no  (do not hot-loop a broken deployment);
 *   · stopping or at the cap        → no.
 *
 * The database claim (`FOR UPDATE SKIP LOCKED` + execution caps) remains the
 * authority; a refill only asks whether to look for more work now.
 */
export function shouldDispatchImmediately(input) {
  if (input.stopping) return false;
  if (input.inFlight >= input.maxInFlight) return false;
  return input.workCompleted === true;
}

/**
 * The bounded scheduler: one immediate dispatch, then one per interval, with at
 * most `maxInFlight` concurrent ticks, refilling a slot immediately after a tick
 * that processed a job.
 *
 * ⚠️ CONCURRENCY IS THE SCALE KNOB, NOT A LOOP INSIDE A TICK. Each tick claims
 * exactly one fenced job. The database's execution caps and
 * `FOR UPDATE SKIP LOCKED` claim remain the authority on how much runs at once;
 * this loop only decides when to fill an available slot.
 */
export async function startScheduler(configuration, state, shutdownController) {
  const activeTicks = new Set();

  function dispatch() {
    if (shutdownController.signal.aborted) return;
    if (state.inFlight >= configuration.maxInFlight) {
      log("generation_worker.capacity_reached", {
        maxInFlight: configuration.maxInFlight,
      });
      return;
    }

    const workBefore = state.workTicks;
    const tick = invokeTick(configuration, state, shutdownController.signal).then(() => {
      activeTicks.delete(tick);
      /**
       * A finished tick freed a slot. If it actually processed a job, look for
       * the next ready job now. `setImmediate` keeps the recursion off the call
       * stack and lets the event loop deliver shutdown signals between ticks.
       */
      if (
        shouldDispatchImmediately({
          stopping: shutdownController.signal.aborted,
          inFlight: state.inFlight,
          maxInFlight: configuration.maxInFlight,
          workCompleted: state.workTicks > workBefore,
        })
      ) {
        setImmediate(dispatch);
      }
    });
    activeTicks.add(tick);
  }

  try {
    dispatch();
    while (!shutdownController.signal.aborted) {
      await delay(configuration.pollIntervalMs, shutdownController.signal);
      dispatch();
    }
  } finally {
    if (!shutdownController.signal.aborted) shutdownController.abort();
    await Promise.allSettled(activeTicks);
  }
}

/**
 * Standalone legacy dispatcher entrypoint.
 *
 * Kept so `node workers/generation-poller.mjs` still runs the pre-Phase-15
 * Railway -> Vercel dispatcher unchanged. The target architecture uses
 * `workers/supervisor.mjs` instead.
 */
export async function runRemoteDispatcher() {
  const configuration = readWorkerConfiguration(process.env, { mode: "remote" });
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("invalid_health_port");
  }

  const state = createWorkerState();
  const shutdownController = new AbortController();
  const server = createHealthServer(state);
  let closeServerPromise;
  const closeServer = () => {
    if (!server.listening) return Promise.resolve();
    if (!closeServerPromise) {
      closeServerPromise = new Promise((resolve) => {
        server.close(resolve);
      });
    }
    return closeServerPromise;
  };
  const onSignal = (signal) => {
    if (shutdownController.signal.aborted) return;
    state.stopping = true;
    log("generation_worker.shutdown_requested", { signal });
    shutdownController.abort();
    void closeServer();
  };
  const onSigterm = () => onSignal("SIGTERM");
  const onSigint = () => onSignal("SIGINT");

  process.once("SIGTERM", onSigterm);
  process.once("SIGINT", onSigint);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", resolve);
    });
    log("generation_worker.started", {
      mode: "remote",
      pollIntervalMs: configuration.pollIntervalMs,
      maxInFlightTicks: configuration.maxInFlight,
    });
    await startScheduler(configuration, state, shutdownController);
  } finally {
    state.stopping = true;
    if (!shutdownController.signal.aborted) shutdownController.abort();
    await closeServer();
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGINT", onSigint);
  }
  log("generation_worker.stopped");
}

const executedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (executedDirectly) {
  runRemoteDispatcher().catch((error) => {
    log("generation_worker.startup_failed", {
      reason: error instanceof Error ? error.message : "unknown_error",
    });
    process.exitCode = 1;
  });
}
