import { createServer } from "node:http";
import { isIP } from "node:net";

const TICK_PATH = "/api/internal/generation-worker/tick";
const POLL_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 310_000;
const HEALTH_STALE_MS = 10 * 60_000;
const MAX_IN_FLIGHT_TICKS = 4;
const WORKER_STATUSES = new Set([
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

function log(event, details = {}) {
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`,
  );
}

export function readWorkerConfiguration(env = process.env) {
  const rawOrigin = env.MAVLY_GENERATION_WORKER_ORIGIN?.trim() ?? "";
  const secret = env.CRON_SECRET?.trim() ?? "";
  if (!rawOrigin) throw new Error("missing_worker_origin");
  if (secret.length < 32) throw new Error("missing_or_weak_cron_secret");

  let origin;
  try {
    origin = new URL(rawOrigin);
  } catch {
    throw new Error("invalid_worker_origin");
  }

  const hostname = origin.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    origin.protocol !== "https:" ||
    !hostname ||
    isIP(hostname) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    origin.pathname !== "/" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("invalid_worker_origin");
  }

  return {
    tickUrl: new URL(TICK_PATH, origin.origin).href,
    secret,
  };
}

function logHealth(response, state, statusCode) {
  const healthy =
    !state.stopping && Date.now() - state.lastActivityAt <= HEALTH_STALE_MS;
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(
    JSON.stringify({
      status: healthy ? "healthy" : "unhealthy",
      inFlight: state.inFlight,
      lastTickAt: state.lastTickAt,
      lastTickStatus: state.lastTickStatus,
    }),
  );
}

function createHealthServer(state) {
  return createServer((request, response) => {
    const healthy =
      !state.stopping && Date.now() - state.lastActivityAt <= HEALTH_STALE_MS;
    if (request.method !== "GET" || request.url !== "/health") {
      logHealth(response, state, 404);
      return;
    }
    logHealth(response, state, healthy ? 200 : 503);
  });
}

function delay(milliseconds, signal) {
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

async function invokeTick(configuration, state, shutdownSignal) {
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
      log("generation_worker.dispatch_failed", {
        httpStatus: response.status,
        durationMs: Date.now() - startedAt,
      });
      return false;
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      state.lastTickStatus = "invalid_response";
      log("generation_worker.dispatch_failed", {
        reason: "invalid_response",
        durationMs: Date.now() - startedAt,
      });
      return false;
    }

    const data = payload?.ok === true ? payload.data : null;
    const status = typeof data?.status === "string" ? data.status : "";
    if (!WORKER_STATUSES.has(status)) {
      state.lastTickStatus = "invalid_response";
      log("generation_worker.dispatch_failed", {
        reason: "invalid_response",
        durationMs: Date.now() - startedAt,
      });
      return false;
    }

    state.lastTickStatus = status;
    log("generation_worker.tick_finished", {
      status,
      durationMs: Date.now() - startedAt,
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
      log("generation_worker.dispatch_failed", {
        reason: state.lastTickStatus,
        durationMs: Date.now() - startedAt,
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

async function runScheduler(configuration, state, shutdownController) {
  const activeTicks = new Set();

  function dispatch() {
    if (shutdownController.signal.aborted) return;
    if (state.inFlight >= MAX_IN_FLIGHT_TICKS) {
      log("generation_worker.capacity_reached", {
        maxInFlight: MAX_IN_FLIGHT_TICKS,
      });
      return;
    }

    const tick = invokeTick(configuration, state, shutdownController.signal);
    activeTicks.add(tick);
    void tick.then(() => activeTicks.delete(tick));
  }

  try {
    dispatch();
    while (!shutdownController.signal.aborted) {
      await delay(POLL_INTERVAL_MS, shutdownController.signal);
      dispatch();
    }
  } finally {
    if (!shutdownController.signal.aborted) shutdownController.abort();
    await Promise.allSettled(activeTicks);
  }
}

async function main() {
  const configuration = readWorkerConfiguration();
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("invalid_health_port");
  }

  const state = {
    inFlight: 0,
    lastActivityAt: Date.now(),
    lastTickAt: null,
    lastTickStatus: "starting",
    stopping: false,
  };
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
      pollIntervalMs: POLL_INTERVAL_MS,
      maxInFlightTicks: MAX_IN_FLIGHT_TICKS,
    });
    await runScheduler(configuration, state, shutdownController);
  } finally {
    state.stopping = true;
    if (!shutdownController.signal.aborted) shutdownController.abort();
    await closeServer();
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGINT", onSigint);
  }
  log("generation_worker.stopped");
}

main().catch((error) => {
  log("generation_worker.startup_failed", {
    reason: error instanceof Error ? error.message : "unknown_error",
  });
  process.exitCode = 1;
});
