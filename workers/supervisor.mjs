import { spawn } from "node:child_process";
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
 * run, but two live workers still double provider spend. `MAVLY_WORKER_MODE` is
 * either `runtime` (this file owns execution) or `remote` (the legacy dispatcher
 * calls the Vercel tick and this file starts no Next.js process). Never both.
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
const FORCED_EXIT_MS = 25_000;

function readSupervisorConfig(env = process.env) {
  const rawMode = (env.MAVLY_WORKER_MODE ?? "").trim().toLowerCase();
  const mode = rawMode || (env.MAVLY_GENERATION_WORKER_ORIGIN?.trim() ? "remote" : "runtime");
  if (mode !== "runtime" && mode !== "remote") throw new Error("invalid_worker_mode");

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
    supervisor.mode === "runtime" &&
    ((process.env.MAVLY_GENERATION_WORKER_EXECUTION ?? "").trim().toLowerCase() !== "runtime" ||
      process.env.NODE_ENV !== "production")
  ) {
    throw new Error("missing_worker_execution_marker");
  }

  const configuration = readWorkerConfiguration(process.env, { mode: supervisor.mode });

  let currentChild = null;
  let childRestarts = 0;
  let stopping = false;
  let childReady = false;

  const healthExtra = () => ({
    mode: supervisor.mode,
    nextServer:
      supervisor.mode === "remote" ? "not_applicable" : childReady ? "up" : "down",
  });

  // In runtime mode the process is not "healthy" until the loopback app has
  // actually answered; in remote mode there is no app to wait for.
  const server = createHealthServer(
    state,
    healthExtra,
    () => supervisor.mode === "remote" || childReady,
  );
  let closeServerPromise;
  const closeServer = () => {
    if (!server.listening) return Promise.resolve();
    if (!closeServerPromise) {
      closeServerPromise = new Promise((resolve) => server.close(resolve));
    }
    return closeServerPromise;
  };

  const shutdown = (signal, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    state.stopping = true;
    log("generation_worker.shutdown_requested", { signal, mode: supervisor.mode });
    shutdownController.abort();
    void closeServer();
    void stopChild(currentChild).then(() => {
      log("generation_worker.stopped", { mode: supervisor.mode, ticks: state.ticks });
      process.exit(exitCode);
    });
  };

  // A hung shutdown must still leave the platform free to replace the container.
  const forcedExit = setTimeout(() => process.exit(1), FORCED_EXIT_MS);
  if (typeof forcedExit.unref === "function") forcedExit.unref();

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(supervisor.port, "0.0.0.0", resolve);
  });

  let startNext;
  if (supervisor.mode === "runtime") {
    startNext = async () => {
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
  }

  log("generation_worker.started", {
    mode: supervisor.mode,
    pollIntervalMs: configuration.pollIntervalMs,
    maxInFlightTicks: configuration.maxInFlight,
    nextServer: supervisor.mode === "runtime" ? "loopback" : "disabled",
  });

  await startScheduler(configuration, state, shutdownController);
  await closeServer();
  await stopChild(currentChild);
}

run().catch((error) => {
  log("generation_worker.startup_failed", {
    reason: error instanceof Error ? error.message : "unknown_error",
  });
  process.exitCode = 1;
});
