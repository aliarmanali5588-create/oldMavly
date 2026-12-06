/**
 * Server-only HTTP client for the Railway OpenHands benchmark sidecar.
 *
 * ⚠️ NEVER import this from a client component, a browser catalog or a barrel
 * that reaches the browser. The bearer token lives in this process only.
 *
 * There are no automatic retries: a POST that timed out may already have
 * started a paid run, and repeating it would start a second one. A caller that
 * receives `BENCH_TIMEOUT` should poll the run it was given, if any.
 */

import type { OpenHandsBenchConfig } from "./config";

export type BenchRunState = "queued" | "running" | "finished" | "failed" | "cancelled";

export interface BenchRunError {
  code: string;
  message: string;
  detail?: string;
}

export interface BenchRunView {
  ok: boolean;
  runId: string;
  status: BenchRunState;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  result: Record<string, unknown> | null;
  error: BenchRunError | null;
}

export interface BenchStartView {
  ok: true;
  runId: string;
  status: "queued" | "running";
  createdAt: string;
}

export type BenchClientResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; error: string; status: number };

const RUN_ID_PATTERN = /^ohb_[a-f0-9]{20}$/;

export function isValidBenchRunId(value: string): boolean {
  return RUN_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(code: string, error: string, status: number): BenchClientResult<never> {
  return { ok: false, code, error, status };
}

async function request<T = Record<string, unknown>>(
  config: OpenHandsBenchConfig,
  path: string,
  init: { method: "GET" | "POST"; body?: unknown },
): Promise<BenchClientResult<T>> {
  if (!config.ready || !config.token || !config.baseUrl) {
    return failure(
      "BENCH_NOT_CONFIGURED",
      "The OpenHands benchmark service is not configured on this deployment.",
      503,
    );
  }

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    if (name === "TimeoutError" || name === "AbortError") {
      return failure(
        "BENCH_TIMEOUT",
        "The benchmark service did not answer in time.",
        504,
      );
    }
    return failure("BENCH_UNREACHABLE", "The benchmark service could not be reached.", 502);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const code =
      isRecord(payload) && typeof payload.code === "string" ? payload.code : "BENCH_REQUEST_FAILED";
    const message =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : `The benchmark service returned HTTP ${response.status}.`;
    return failure(code.slice(0, 80), message.slice(0, 500), response.status);
  }
  if (!isRecord(payload)) {
    return failure("BENCH_INVALID_RESPONSE", "The benchmark service returned an invalid body.", 502);
  }
  return { ok: true, data: payload as T };
}

export async function startBenchRun(
  config: OpenHandsBenchConfig,
  input: { prompt: string; projectName?: string },
): Promise<BenchClientResult<BenchStartView>> {
  const result = await request<BenchStartView>(config, "/v1/bench/runs", {
    method: "POST",
    body: {
      prompt: input.prompt,
      ...(input.projectName ? { projectName: input.projectName } : {}),
    },
  });
  if (!result.ok) return result;
  const { runId, status, createdAt } = result.data;
  if (
    typeof runId !== "string" ||
    !isValidBenchRunId(runId) ||
    (status !== "queued" && status !== "running") ||
    typeof createdAt !== "string"
  ) {
    return failure("BENCH_INVALID_RESPONSE", "The benchmark service returned an invalid run.", 502);
  }
  return {
    ok: true,
    data: {
      ok: true,
      runId: runId as string,
      status: status as "queued" | "running",
      createdAt: createdAt as string,
    },
  };
}

export async function getBenchRun(
  config: OpenHandsBenchConfig,
  runId: string,
): Promise<BenchClientResult<BenchRunView>> {
  if (!isValidBenchRunId(runId)) {
    return failure("INVALID_RUN_ID", "That benchmark run id is not valid.", 400);
  }
  const result = await request<BenchRunView>(config, `/v1/bench/runs/${encodeURIComponent(runId)}`, {
    method: "GET",
  });
  if (!result.ok) return result;

  const body = result.data;
  const status = body.status;
  if (
    typeof body.runId !== "string" ||
    typeof status !== "string" ||
    !["queued", "running", "finished", "failed", "cancelled"].includes(status)
  ) {
    return failure("BENCH_INVALID_RESPONSE", "The benchmark service returned an invalid run.", 502);
  }

  return {
    ok: true,
    data: {
      ok: body.ok === true,
      runId: body.runId as string,
      status: status as BenchRunState,
      createdAt: typeof body.createdAt === "string" ? body.createdAt : "",
      startedAt: typeof body.startedAt === "string" ? body.startedAt : null,
      finishedAt: typeof body.finishedAt === "string" ? body.finishedAt : null,
      elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : null,
      result: isRecord(body.result) ? body.result : null,
      error:
        isRecord(body.error) && typeof body.error.code === "string"
          ? {
              code: body.error.code,
              message:
                typeof body.error.message === "string"
                  ? body.error.message
                  : "The benchmark run failed.",
              ...(typeof body.error.detail === "string" ? { detail: body.error.detail } : {}),
            }
          : null,
    },
  };
}

export async function cancelBenchRun(
  config: OpenHandsBenchConfig,
  runId: string,
): Promise<BenchClientResult<{ runId: string; status: string; message: string }>> {
  if (!isValidBenchRunId(runId)) {
    return failure("INVALID_RUN_ID", "That benchmark run id is not valid.", 400);
  }
  const result = await request<{ runId: string; status: string; message: string }>(
    config,
    `/v1/bench/runs/${encodeURIComponent(runId)}/cancel`,
    { method: "POST" },
  );
  if (!result.ok) return result;
  const { runId: returned, status, message } = result.data;
  if (typeof returned !== "string" || typeof status !== "string" || typeof message !== "string") {
    return failure("BENCH_INVALID_RESPONSE", "The benchmark service returned an invalid body.", 502);
  }
  return { ok: true, data: { runId: returned, status, message } };
}
