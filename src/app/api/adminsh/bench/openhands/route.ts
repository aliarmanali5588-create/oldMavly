import { adminError, adminJson, requireAdmin } from "@/lib/admin/http";
import {
  cancelBenchRun,
  getBenchRun,
  isValidBenchRunId,
  startBenchRun,
  type BenchRunView,
} from "@/lib/openhands-bench/client";
import {
  openHandsBenchConfig,
  openHandsBenchProblemSummary,
} from "@/lib/openhands-bench/config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// Start + a bounded wait. The sidecar keeps running if the platform ends this
// request; the admin UI then polls GET with the same run id.
export const maxDuration = 300;

const START_WINDOW_MS = 10 * 60 * 1_000;
const MAX_STARTS_PER_WINDOW = 5;
const MAX_IN_FLIGHT = 2;
const MAX_BODY_BYTES = 32 * 1024;
const RUN_INPUT_PATTERN = /^[A-Za-z0-9 _-]{1,60}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

/**
 * Per-instance admission. The durable boundary is `requireAdmin()` plus the
 * sidecar's own bearer check and concurrency cap; this only stops one browser
 * from firing benchmarks in a loop at a single instance.
 */
const startTimes = new Map<string, number[]>();
let inFlight = 0;

function admitStart(userId: string): { ok: true } | { ok: false; error: string } {
  const now = Date.now();
  const recent = (startTimes.get(userId) ?? []).filter((time) => now - time < START_WINDOW_MS);
  if (recent.length >= MAX_STARTS_PER_WINDOW) {
    return {
      ok: false,
      error: `At most ${MAX_STARTS_PER_WINDOW} benchmark starts are allowed per 10 minutes.`,
    };
  }
  if (inFlight >= MAX_IN_FLIGHT) {
    return { ok: false, error: "Two benchmark requests are already in flight on this instance." };
  }
  recent.push(now);
  startTimes.set(userId, recent);
  if (startTimes.size > 500) {
    for (const [key, times] of startTimes) {
      if (times.every((time) => now - time >= START_WINDOW_MS)) startTimes.delete(key);
    }
  }
  return { ok: true };
}



function isTerminal(status: BenchRunView["status"]): boolean {
  return status === "finished" || status === "failed" || status === "cancelled";
}

function viewPayload(view: BenchRunView, extra: Record<string, unknown> = {}) {
  return {
    runId: view.runId,
    status: view.status,
    createdAt: view.createdAt,
    startedAt: view.startedAt,
    finishedAt: view.finishedAt,
    elapsedMs: view.elapsedMs,
    benchmark: view.result,
    error: view.error,
    ...extra,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const config = openHandsBenchConfig();
  if (!config.ready) {
    return adminError(503, "BENCH_NOT_CONFIGURED", openHandsBenchProblemSummary(config));
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return adminError(413, "BENCH_BODY_TOO_LARGE", "The benchmark request body is too large.");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminError(400, "INVALID_BODY", "A JSON request body is required.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return adminError(400, "INVALID_BODY", "A JSON object is required.");
  }
  const record = body as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter(
    (key) => key !== "prompt" && key !== "projectName",
  );
  if (unknownFields.length > 0) {
    return adminError(
      400,
      "UNKNOWN_FIELD",
      "Only prompt and projectName are accepted; the model and limits are server-side.",
    );
  }

  const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
  if (prompt.length < 20 || prompt.length > config.maxPromptChars) {
    return adminError(
      400,
      "INVALID_PROMPT",
      `The prompt must be between 20 and ${config.maxPromptChars} characters.`,
    );
  }
  if (CONTROL_CHARS.test(prompt)) {
    return adminError(400, "INVALID_PROMPT", "The prompt contains unsupported control characters.");
  }

  let projectName: string | undefined;
  if (record.projectName !== undefined && record.projectName !== null) {
    if (typeof record.projectName !== "string") {
      return adminError(400, "INVALID_PROJECT_NAME", "projectName must be a string.");
    }
    const cleaned = record.projectName.trim();
    if (cleaned !== "" && !RUN_INPUT_PATTERN.test(cleaned)) {
      return adminError(
        400,
        "INVALID_PROJECT_NAME",
        "projectName may contain letters, numbers, spaces, '-' and '_' (max 60).",
      );
    }
    projectName = cleaned === "" ? undefined : cleaned;
  }

  const admitted = admitStart(auth.user.id);
  if ("error" in admitted) {
    return adminError(429, "BENCH_RATE_LIMITED", admitted.error);
  }

  inFlight += 1;
  try {
    const started = await startBenchRun(config, { prompt, projectName });
    if ("code" in started) {
      return adminError(started.status, started.code, started.error);
    }

    const deadline = Date.now() + config.startWaitSeconds * 1_000;
    let last: BenchRunView | null = null;
    while (Date.now() < deadline) {
      const polled = await getBenchRun(config, started.data.runId);
      if ("code" in polled) {
        // The run was already accepted. Never lose its id because a status
        // read failed; the admin can poll it again.
        const lastView = last;
        return adminJson(
          {
            ok: true,
            data: lastView
              ? viewPayload(lastView, {
                  pending: true,
                  pollAfterMs: config.pollIntervalMs,
                  warning: polled.error,
                })
              : {
                  runId: started.data.runId,
                  status: started.data.status,
                  createdAt: started.data.createdAt,
                  pending: true,
                  pollAfterMs: config.pollIntervalMs,
                  warning: polled.error,
                },
          },
          202,
        );
      }
      last = polled.data;
      if (isTerminal(last.status)) {
        return adminJson({ ok: true, data: viewPayload(last) });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(config.pollIntervalMs, Math.max(250, remaining)));
    }

    if (last) {
      return adminJson(
        {
          ok: true,
          data: viewPayload(last, {
            pending: true,
            pollAfterMs: config.pollIntervalMs,
          }),
        },
        202,
      );
    }
    return adminJson(
      {
        ok: true,
        data: {
          runId: started.data.runId,
          status: "running",
          pending: true,
          pollAfterMs: config.pollIntervalMs,
        },
      },
      202,
    );
  } finally {
    inFlight = Math.max(0, inFlight - 1);
  }
}

export async function GET(request: Request) {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const config = openHandsBenchConfig();
  if (!config.ready) {
    return adminError(503, "BENCH_NOT_CONFIGURED", openHandsBenchProblemSummary(config));
  }

  const runId = new URL(request.url).searchParams.get("runId") ?? "";
  if (!isValidBenchRunId(runId)) {
    return adminError(400, "INVALID_RUN_ID", "A valid benchmark runId is required.");
  }

  const polled = await getBenchRun(config, runId);
  if ("code" in polled) return adminError(polled.status, polled.code, polled.error);
  return adminJson({ ok: true, data: viewPayload(polled.data) });
}

export async function DELETE(request: Request) {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const config = openHandsBenchConfig();
  if (!config.ready) {
    return adminError(503, "BENCH_NOT_CONFIGURED", openHandsBenchProblemSummary(config));
  }

  const runId = new URL(request.url).searchParams.get("runId") ?? "";
  if (!isValidBenchRunId(runId)) {
    return adminError(400, "INVALID_RUN_ID", "A valid benchmark runId is required.");
  }

  const cancelled = await cancelBenchRun(config, runId);
  if ("code" in cancelled) return adminError(cancelled.status, cancelled.code, cancelled.error);
  return adminJson({ ok: true, data: cancelled.data });
}
