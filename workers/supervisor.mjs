import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_INTERNAL_ORIGIN,
  createHealthServer,
  createWorkerState,
  log,
  readWorkerConfiguration,
  startScheduler,
} from "./generation-poller.mjs";
import {
  createSchemaCheckProxyHandler,
  SCHEMA_CHECK_TIMEOUT_MS,
} from "./schema-check-proxy.mjs";
import {
  readHostingConfiguration,
  startHostingScheduler,
} from "./hosting-poller.mjs";

/**
 * ═══ RAILWAY GENERATION WORKER SUPERVISOR ════════════════════════════════════
 *
 * The single Railway service that executes Mavly's generation pipeline.
 *
 *   start this Next.js app bound to 127.0.0.1 ONLY
 *     → wait until it answers
 *       → invoke the authenticated tick route over loopback, once per interval
 *         → the tick claims ONE fenced job from `project_runs` and runs the
 *           existing pipeline (claim → provider → checkpoint → settle)
 *
 * Why the app is started rather than a bespoke entrypoint: the generation
 * pipeline is a deep Next.js server module graph (`run-agent`, provider, credits,
 * verification, Android builds, runtime sandbox cleanup). Reusing the existing
 * route is "move the execution environment, not the business logic". The
 * loopback bind is what keeps the platform app unreachable on Railway: no public
 * page, API, login or preview is served by this container.
 *
 * ⚠️ EXACTLY ONE AUTHORITATIVE CONSUMER. The durable queue's claim uses
 * `FOR UPDATE SKIP LOCKED` and a lease fence, so a stray overlap cannot corrupt a
 * run, but two live workers still double provider spend. This supervisor is the
 * only generation execution entrypoint: `MAVLY_WORKER_MODE`, when set, must be
 * `runtime` and any legacy remote origin is refused at startup.
 *
 * ⚠️ BOUNDED, NOT UNBOUNDED. Each tick is one job inside the pipeline's existing
 * 240 s budget; the scheduler allows at most `MAVLY_WORKER_MAX_IN_FLIGHT`
 * concurrent ticks (1–8, default 4). Self-hosting does not lengthen the budget,
 * so a run that cannot finish returns to `retry_wait` with its checkpoints.
 */

const NEXT_BIN = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
/**
 * `next.config.ts` emits `output: "standalone"` outside Vercel, so the image
 * contains a self-contained server at this path. Preferring it avoids `next
 * start`'s unsupported-standalone path and needs no full `node_modules` copy.
 * Falling back to `next start` keeps local/diagnostic runs working.
 */
const STANDALONE_SERVER = path.join(process.cwd(), ".next", "standalone", "server.js");
const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 1_000;
const MAX_CHILD_RESTARTS = 5;
const CHILD_STOP_TIMEOUT_MS = 15_000;
/** Only a hung shutdown gets a hard backstop; never arm this during normal operation. */
const SHUTDOWN_EXIT_MS = 25_000;

function readSupervisorConfig(env = process.env) {
  const rawMode = (env.MAVLY_WORKER_MODE ?? "").trim().toLowerCase();
  if (rawMode && rawMode !== "runtime") throw new Error("invalid_worker_mode");
  if ((env.MAVLY_GENERATION_WORKER_EXECUTION ?? "").trim().toLowerCase() !== "runtime") {
    throw new Error("worker_execution_marker_missing");
  }
  if (env.MAVLY_GENERATION_WORKER_ORIGIN?.trim()) {
    throw new Error("legacy_remote_dispatch_disabled");
  }
  if ((env.MAVLY_GENERATION_WORKER_CLAIM_SECRET ?? "").trim().length < 32) {
    throw new Error("worker_claim_secret_missing");
  }
  for (const name of [
    "RAILWAY_PROJECT_ID",
    "RAILWAY_ENVIRONMENT_ID",
    "RAILWAY_SERVICE_ID",
    "RAILWAY_DEPLOYMENT_ID",
  ]) {
    if (!env[name]?.trim()) throw new Error("railway_runtime_identity_missing");
  }
  const mode = "runtime";

  const port = Number(env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("invalid_health_port");
  }
  const rawInternalPort = (env.MAVLY_WORKER_INTERNAL_PORT ?? "").trim();
  const internalPort = Number(
    rawInternalPort || new URL(DEFAULT_INTERNAL_ORIGIN).port || "3100",
  );
  if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65_535) {
    throw new Error("invalid_internal_port");
  }
  if (internalPort === port) throw new Error("internal_port_conflicts_with_health_port");

  return { mode, port, internalPort };
}

function nextOrigin(internalPort) {
  return `http://127.0.0.1:${internalPort}`;
}

async function wait(ms, signal) {
  if (signal.aborted) return false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveServerCommand(config) {
  if (existsSync(STANDALONE_SERVER)) {
    return { entry: STANDALONE_SERVER, args: [STANDALONE_SERVER], kind: "standalone" };
  }
  if (!existsSync(NEXT_BIN)) throw new Error("next_binary_missing");
  return {
    entry: NEXT_BIN,
    args: [NEXT_BIN, "start", "-H", "127.0.0.1", "-p", String(config.internalPort)],
    kind: "next_start",
  };
}

function spawnNext(config) {
  const command = resolveServerCommand(config);

  return spawn(process.execPath, command.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(config.internalPort),
      HOSTNAME: "127.0.0.1",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
}

/**
 * Wait until the loopback app answers. `/api/config` is the public, no-session
 * route; a readiness probe must not execute work or need a secret.
 */
async function waitForNextReady(config, signal, isAlive) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline && !signal.aborted) {
    if (!isAlive()) return false;
    try {
      const response = await fetch(`${nextOrigin(config.internalPort)}/api/config`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
        cache: "no-store",
      });
      if (response.ok) return true;
    } catch {
      /* not listening yet */
    }
    await wait(READY_POLL_MS, signal);
  }
  return false;
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, CHILD_STOP_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function run() {
  const supervisor = readSupervisorConfig();
  const state = createWorkerState();
  const shutdownController = new AbortController();

  /**
   * A self-hosted process must declare itself, or the route would answer 401 on
   * every tick. Failing at startup makes that misconfiguration obvious instead
   * of looking like an empty queue.
   */
  if (
    (process.env.MAVLY_GENERATION_WORKER_EXECUTION ?? "").trim().toLowerCase() !== "runtime" ||
    process.env.NODE_ENV !== "production"
  ) {
    throw new Error("missing_worker_execution_marker");
  }

  /** The tick client only targets the Railway loopback app. */
  const configuration = readWorkerConfiguration(process.env);

  /**
   * The hosting reconcile loop shares the loopback origin but validates its own
   * configuration up front, so a malformed origin fails at startup instead of
   * producing a tick that silently never runs.
   */
  const hosting = readHostingConfiguration(process.env);
  if (new URL(hosting.url).port !== String(supervisor.internalPort)) {
    throw new Error("hosting_internal_origin_port_mismatch");
  }

  /**
   * ⚠️ ONE PORT, ONE TRUTH. The child listens on `supervisor.internalPort`, but
   * `readWorkerConfiguration` prefers `MAVLY_WORKER_INTERNAL_ORIGIN` when it is
   * set. If the two disagree the scheduler would tick a port nothing listens on
   * and every tick would look like an outage. Fail at startup instead of looping.
   */
  if (process.env.MAVLY_WORKER_INTERNAL_ORIGIN?.trim()) {
    const declaredPort = Number(new URL(configuration.origin).port || "80");
    if (declaredPort !== supervisor.internalPort) {
      throw new Error("internal_origin_port_mismatch");
    }
  }

  let currentChild = null;
  let childRestarts = 0;
  let stopping = false;
  let childReady = false;

  const healthExtra = () => ({
    mode: supervisor.mode,
    nextServer: childReady ? "up" : "down",
  });

  /**
   * ═══ EXPLICIT PROVIDER DIAGNOSTIC REGISTRATION ═══════════════════════════
   *
   * The Next.js route under `src/app/api/internal/generation-worker/provider-check`
   * is served by the loopback app on the internal port, NOT by this health server.
   * Relying on "the operator can shell into the container and curl 3100" is not a
   * registered diagnostic, so this exposes an exact `/provider-check` path on the
   * worker's own HTTP server and proxies it to that route.
   *
   * Why proxy: the credential-check helper lives in TypeScript (Next), and the
   * child process inherits this process's environment (spawnNext only overrides
   * NODE_ENV/PORT/HOSTNAME). Proxying therefore verifies the real Railway worker
   * environment without duplicating credential parsing in JavaScript.
   *
   * ⚠️ SECRET-AUTHENTICATED. The worker health port may be reachable on the
   * Railway network. This path requires the same server-only `CRON_SECRET` as the
   * tick, compared in constant time, and the secret is never echoed or logged.
   * The proxied request uses that env secret, never a caller-supplied header.
   *
   * ⚠️ EXACT PATH, GET ONLY. It cannot be used to reach any other URL; only the
   * optional `expectFingerprint` query value is forwarded (bounded).
   */
  const providerCheckHandler = async (request, response) => {
    const secret = configuration.secret;
    const header = request.headers.authorization ?? "";
    const expected = Buffer.from(`Bearer ${secret}`, "utf8");
    const actual = Buffer.from(header, "utf8");
    const authorized =
      actual.length === expected.length && timingSafeEqual(actual, expected);
    if (!authorized) {
      response.writeHead(401, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(
        JSON.stringify({ ok: false, code: "UNAUTHORIZED", error: "Not authorized." }),
      );
      return;
    }
    if (!childReady) {
      response.writeHead(503, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(
        JSON.stringify({
          ok: false,
          code: "NEXT_NOT_READY",
          error: "The loopback app is not ready yet.",
        }),
      );
      return;
    }

    let target;
    try {
      const incoming = new URL(request.url ?? "/provider-check", "http://worker.local");
      const expect = incoming.searchParams.get("expectFingerprint");
      target = new URL(
        "/api/internal/generation-worker/provider-check",
        nextOrigin(supervisor.internalPort),
      );
      if (expect) target.searchParams.set("expectFingerprint", expect.slice(0, 64));
    } catch {
      response.writeHead(400, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify({ ok: false, code: "INVALID_DIAGNOSTIC_REQUEST" }));
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const result = await fetch(target, {
        method: "GET",
        headers: {
          authorization: `Bearer ${secret}`,
          accept: "application/json",
        },
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      const body = (await result.text()).slice(0, 64 * 1024);
      response.writeHead(result.status, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(body);
    } catch {
      response.writeHead(502, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(
        JSON.stringify({ ok: false, code: "PROVIDER_CHECK_UNREACHABLE" }),
      );
    } finally {
      clearTimeout(timeout);
    }
  };

  const schemaCheckHandler = createSchemaCheckProxyHandler({
    getSecret: () => configuration.secret,
    getMode: () => supervisor.mode,
    isChildReady: () => childReady,
    internalOrigin: nextOrigin(supervisor.internalPort),
    timeoutMs: SCHEMA_CHECK_TIMEOUT_MS,
  });

  // The process is not "healthy" until the loopback app has actually answered.
  const server = createHealthServer(state, healthExtra, () => childReady, {
    "/provider-check": providerCheckHandler,
    "/schema-check": schemaCheckHandler,
  });
  let closeServerPromise;
  const closeServer = () => {
    if (!server.listening) return Promise.resolve();
    if (!closeServerPromise) {
      closeServerPromise = new Promise((resolve) => server.close(resolve));
    }
    return closeServerPromise;
  };

  let shutdownTimer = null;
  const shutdown = (signal, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    state.stopping = true;
    log("generation_worker.shutdown_requested", { signal, mode: supervisor.mode });
    shutdownController.abort();
    void closeServer();
    /**
     * ⚠️ THE HARD BACKSTOP BELONGS TO SHUTDOWN, NOT TO STARTUP.
     *
     * This timer used to be armed unconditionally in `run()`, which made every
     * supervisor lifetime exactly 25 s: the health server and scheduler keep the
     * event loop alive, so `.unref()` did not stop it, and `process.exit(1)`
     * fired mid-service. Railway's ON_FAILURE policy then restarted the
     * container, producing the observed ~25 s crash loop. It is armed here only
     * so a hung shutdown still frees the platform to replace the container, and
     * it is cleared as soon as the child is actually gone.
     */
    shutdownTimer = setTimeout(() => process.exit(1), SHUTDOWN_EXIT_MS);
    if (typeof shutdownTimer.unref === "function") shutdownTimer.unref();
    void stopChild(currentChild).then(() => {
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
      }
      log("generation_worker.stopped", { mode: supervisor.mode, ticks: state.ticks });
      process.exit(exitCode);
    });
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(supervisor.port, "0.0.0.0", resolve);
  });

  const startNext = async () => {
    if (stopping) return;
    let child;
    try {
      child = spawnNext(supervisor);
    } catch (error) {
      log("generation_worker.next_spawn_failed", {
        reason: error instanceof Error ? error.message : "unknown_error",
      });
      process.exitCode = 1;
      shutdown("startup_failed", 1);
      return;
    }
    currentChild = child;
    childReady = false;

    child.once("exit", (code, signal) => {
      childReady = false;
      currentChild = null;
      if (stopping) return;
      log("generation_worker.next_exited", { code, signal, restarts: childRestarts });
      if (childRestarts >= MAX_CHILD_RESTARTS) {
        log("generation_worker.next_restart_exhausted", {
          restarts: childRestarts,
        });
        process.exitCode = 1;
        shutdown("next_restart_exhausted", 1);
        return;
      }
      const backoffMs = Math.min(30_000, 1_000 * 2 ** childRestarts);
      childRestarts += 1;
      void wait(backoffMs, shutdownController.signal).then((alive) => {
        if (alive) void startNext();
      });
    });

    const ready = await waitForNextReady(
      supervisor,
      shutdownController.signal,
      () => currentChild === child && child.exitCode === null,
    );
    if (!ready) {
      if (!stopping) {
        log("generation_worker.next_not_ready", {});
        child.kill("SIGTERM");
      }
      return;
    }
    childReady = true;
    childRestarts = 0;
    log("generation_worker.next_ready", {
      internalPort: supervisor.internalPort,
      server: existsSync(STANDALONE_SERVER) ? "standalone" : "next_start",
    });
  };

  await startNext();
  if (stopping) return;

  log("generation_worker.started", {
    mode: supervisor.mode,
    pollIntervalMs: configuration.pollIntervalMs,
    maxInFlightTicks: configuration.maxInFlight,
    hostingIntervalMs: hosting.intervalMs,
    nextServer: "loopback",
  });

  /**
   * Two independent loops on one loopback app. Hosting reconciliation is
   * deliberately separate from the generation scheduler: a slow Railway/DNS read
   * must never occupy a generation tick slot or delay a claimed run.
   */
  await Promise.all([
    startScheduler(configuration, state, shutdownController),
    startHostingScheduler({ hosting }, shutdownController),
  ]);
  await closeServer();
  await stopChild(currentChild);
}

run().catch((error) => {
  log("generation_worker.startup_failed", {
    reason: error instanceof Error ? error.message : "unknown_error",
  });
  process.exitCode = 1;
});
