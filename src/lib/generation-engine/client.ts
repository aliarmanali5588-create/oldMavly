/**
 * ═══ ENGINE CLIENT — AUTHENTICATED, BOUNDED, NO BLIND RETRY ═════════════════
 *
 * Server-only HTTP client for the independent generation engine.
 *
 * ⚠️ THERE IS NO AUTOMATIC RETRY ON SUBMIT. A POST that timed out may already
 * have started a paid run. The engine's idempotency key protects a deliberate
 * retry, but repeating a timed-out submit automatically would burn provider
 * spend and could produce two runs. The caller polls instead.
 *
 * ⚠️ THE TOKEN NEVER LEAVES THIS PROCESS. It is read from configuration, sent
 * as a bearer header, and never logged, returned or embedded in an error.
 *
 * ⚠️ PROVIDER BODIES ARE NEVER FORWARDED. A non-2xx response becomes a closed
 * `code` plus a bounded message; the engine's own error text is truncated and
 * stripped of anything that looks like a credential before it can reach a log.
 */

import type { EngineConfig } from "./config";
import {
  ENGINE_FAILURE_CLASSES,
  ENGINE_CONTRACT_VERSION,
  parseEngineResult,
  type EngineLimits,
  type EngineRequestV1,
  type EngineResultV1,
  type EngineStatus,
} from "./contract";

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type EngineClientResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: EngineClientErrorCode; error: string; status: number };

export type EngineClientErrorCode =
  | "ENGINE_NOT_CONFIGURED"
  | "ENGINE_TIMEOUT"
  | "ENGINE_UNREACHABLE"
  | "ENGINE_INVALID_RESPONSE"
  | "ENGINE_CONTRACT_MISMATCH"
  | "ENGINE_REJECTED"
  | "INVALID_RUN_ID";

export interface EngineStartView {
  runId: string;
  status: "queued" | "running";
  createdAt: string;
}

export interface EngineStatusView {
  runId: string;
  status: EngineStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  /** Parsed only for a terminal status; `null` while the run is in flight. */
  result: EngineResultV1 | null;
  failure: { class: string; message: string } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function nullableInteger(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function failure(
  code: EngineClientErrorCode,
  error: string,
  status: number,
): EngineClientResult<never> {
  return { ok: false, code, error, status };
}

/**
 * Explicit success guard. This project compiles with `strictNullChecks` off,
 * where a bare `if (!result.ok)` does not narrow the union; the same
 * predicate pattern is used in `src/lib/sandbox/adapter.ts`.
 */
function isClientOk<T>(
  result: EngineClientResult<T>,
): result is { ok: true; data: T } {
  return result.ok === true;
}

export function isValidEngineRunId(value: string): boolean {
  return RUN_ID_PATTERN.test(value);
}

/**
 * Truncate and neutralise engine-supplied text. A credential that finds its
 * way into a message must not be forwarded into a log or an error response.
 */
function sanitizeEngineMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  return raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]")
    .slice(0, 500);
}

async function request<T>(
  config: EngineConfig,
  path: string,
  init: { method: "GET" | "POST"; body?: unknown },
): Promise<EngineClientResult<T>> {
  if (!config.ready || !config.token || !config.baseUrl) {
    return failure(
      "ENGINE_NOT_CONFIGURED",
      "The generation engine is not configured on this deployment.",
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
        "x-mavly-engine-contract": ENGINE_CONTRACT_VERSION,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    if (name === "TimeoutError" || name === "AbortError") {
      return failure("ENGINE_TIMEOUT", "The generation engine did not answer in time.", 504);
    }
    return failure("ENGINE_UNREACHABLE", "The generation engine could not be reached.", 502);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const code =
      isRecord(payload) && typeof payload.code === "string"
        ? sanitizeEngineMessage(payload.code, "ENGINE_REJECTED")
        : "ENGINE_REJECTED";
    const message =
      isRecord(payload) && typeof payload.error === "string"
        ? sanitizeEngineMessage(payload.error, `The engine returned HTTP ${response.status}.`)
        : `The engine returned HTTP ${response.status}.`;
    if (response.status === 412 || code === "ENGINE_CONTRACT_MISMATCH") {
      return failure("ENGINE_CONTRACT_MISMATCH", message, response.status);
    }
    return failure("ENGINE_REJECTED", `${code}: ${message}`, response.status);
  }

  if (!isRecord(payload)) {
    return failure("ENGINE_INVALID_RESPONSE", "The engine returned an invalid body.", 502);
  }
  return { ok: true, data: payload as T };
}

export async function submitEngineRun(
  config: EngineConfig,
  requestBody: EngineRequestV1,
): Promise<EngineClientResult<EngineStartView>> {
  const result = await request<Record<string, unknown>>(config, "/v1/engine/runs", {
    method: "POST",
    body: requestBody,
  });
  if (!isClientOk(result)) return result;

  const body = result.data;
  const runId = body.runId;
  const status = body.status;
  const createdAt = body.createdAt;
  if (body.contractVersion !== ENGINE_CONTRACT_VERSION) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine speaks a different contract version.",
      502,
    );
  }
  if (
    typeof runId !== "string" ||
    !isValidEngineRunId(runId) ||
    (status !== "queued" && status !== "running") ||
    typeof createdAt !== "string" ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    return failure(
      "ENGINE_INVALID_RESPONSE",
      "The engine returned an invalid run handle.",
      502,
    );
  }
  return { ok: true, data: { runId, status, createdAt } };
}

export async function getEngineRun(
  config: EngineConfig,
  runId: string,
  limits: Pick<
    EngineLimits,
    "maxFiles" | "maxFileBytes" | "maxTotalBytes" | "maxProviderAttempts"
  >,
): Promise<EngineClientResult<EngineStatusView>> {
  if (!isValidEngineRunId(runId)) {
    return failure("INVALID_RUN_ID", "That engine run id is not valid.", 400);
  }
  const result = await request<Record<string, unknown>>(
    config,
    `/v1/engine/runs/${encodeURIComponent(runId)}`,
    { method: "GET" },
  );
  if (!isClientOk(result)) return result;

  const body = result.data;
  const responseRunId = body.runId;
  const status = body.status;
  const createdAt = body.createdAt;
  if (body.contractVersion !== ENGINE_CONTRACT_VERSION) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine speaks a different contract version.",
      502,
    );
  }
  if (
    responseRunId !== runId ||
    typeof status !== "string" ||
    !["queued", "running", "completed", "failed", "cancelled"].includes(status) ||
    typeof createdAt !== "string" ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    return failure("ENGINE_INVALID_RESPONSE", "The engine returned an invalid status.", 502);
  }

  const terminal = status === "completed" || status === "failed" || status === "cancelled";
  const startedAt = nullableString(body.startedAt);
  const finishedAt = nullableString(body.finishedAt);
  const elapsedMs = nullableInteger(body.elapsedMs);
  if (
    !hasOwn(body, "result") ||
    !hasOwn(body, "failure") ||
    !hasOwn(body, "elapsedMs") ||
    !hasOwn(body, "startedAt") ||
    !hasOwn(body, "finishedAt") ||
    startedAt === undefined ||
    finishedAt === undefined ||
    elapsedMs === undefined ||
    (status === "queued" && (startedAt !== null || finishedAt !== null)) ||
    (status === "running" && (startedAt === null || finishedAt !== null)) ||
    (terminal && finishedAt === null) ||
    ((status === "completed" || status === "failed") && startedAt === null) ||
    (typeof startedAt === "string" && !Number.isFinite(Date.parse(startedAt))) ||
    (typeof finishedAt === "string" && !Number.isFinite(Date.parse(finishedAt)))
  ) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine returned invalid lifecycle timing fields.",
      502,
    );
  }

  /**
   * ⚠️ A TERMINAL RESULT THAT DOES NOT PARSE IS A FAILURE, NOT A SUCCESS WITH
   * MISSING FIELDS. Persisting half a website because one field was malformed
   * is the exact behaviour this contract exists to prevent.
   */
  let parsed: EngineResultV1 | null = null;
  if (terminal && body.result !== undefined && body.result !== null) {
    parsed = parseEngineResult(body.result, limits);
    if (!parsed) {
      return failure(
        "ENGINE_CONTRACT_MISMATCH",
        "The engine returned a result that does not satisfy the contract.",
        502,
      );
    }
  }
  if (terminal && parsed === null) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine omitted its terminal result.",
      502,
    );
  }
  if (!terminal && body.result !== null && body.result !== undefined) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine returned a result before reaching a terminal state.",
      502,
    );
  }
  if (terminal && parsed && parsed.status !== status) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine's status and result disagree.",
      502,
    );
  }

  const rawFailure = body.failure;
  let error: { class: string; message: string } | null = null;
  if (rawFailure !== null && rawFailure !== undefined) {
    if (
      !isRecord(rawFailure) ||
      typeof rawFailure.class !== "string" ||
      !(ENGINE_FAILURE_CLASSES as readonly string[]).includes(rawFailure.class) ||
      typeof rawFailure.message !== "string" ||
      rawFailure.message.trim() === ""
    ) {
      return failure(
        "ENGINE_CONTRACT_MISMATCH",
        "The engine returned an invalid failure description.",
        502,
      );
    }
    error = {
      class: rawFailure.class,
      message: sanitizeEngineMessage(rawFailure.message, "The engine run failed."),
    };
  }
  if (
    (status === "completed" && error !== null) ||
    (status === "failed" && (!error || error.class === "cancelled")) ||
    (status === "cancelled" && (!error || error.class !== "cancelled")) ||
    (parsed && (parsed.failure?.class ?? null) !== (error?.class ?? null)) ||
    (!terminal && error !== null)
  ) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine's status and failure details disagree.",
      502,
    );
  }

  return {
    ok: true,
    data: {
      runId,
      status: status as EngineStatus,
      createdAt,
      startedAt,
      finishedAt,
      elapsedMs,
      result: parsed,
      failure: error,
    },
  };
}

export async function cancelEngineRun(
  config: EngineConfig,
  runId: string,
): Promise<EngineClientResult<{ runId: string; status: EngineStatus }>> {
  if (!isValidEngineRunId(runId)) {
    return failure("INVALID_RUN_ID", "That engine run id is not valid.", 400);
  }
  const result = await request<Record<string, unknown>>(
    config,
    `/v1/engine/runs/${encodeURIComponent(runId)}/cancel`,
    { method: "POST", body: {} },
  );
  if (!isClientOk(result)) return result;
  if (
    result.data.contractVersion !== ENGINE_CONTRACT_VERSION ||
    result.data.runId !== runId
  ) {
    return failure(
      "ENGINE_CONTRACT_MISMATCH",
      "The engine returned a cancel response for a different contract or run.",
      502,
    );
  }
  const status = result.data.status;
  if (
    typeof status !== "string" ||
    !["queued", "running", "completed", "failed", "cancelled"].includes(status)
  ) {
    return failure("ENGINE_INVALID_RESPONSE", "The engine returned an invalid status.", 502);
  }
  return {
    ok: true,
    data: { runId, status: status as EngineStatus },
  };
}

/**
 * Poll one run to a terminal status, bounded by the caller's wall clock. It
 * never retries a submit and never extends its own deadline; when the budget
 * runs out it returns `pending` so the caller can keep the durable run in a
 * resumable state instead of claiming a timeout as a failure.
 */
export async function waitForEngineRun(input: {
  config: EngineConfig;
  runId: string;
  limits: Pick<
    EngineLimits,
    "maxFiles" | "maxFileBytes" | "maxTotalBytes" | "maxProviderAttempts"
  >;
  deadlineAt: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<
  | { ok: true; state: "terminal"; view: EngineStatusView }
  | { ok: true; state: "pending"; view: EngineStatusView }
  | { ok: false; code: EngineClientErrorCode; error: string; status: number }
> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (;;) {
    const polled = await getEngineRun(input.config, input.runId, input.limits);
    if (!isClientOk(polled)) return polled;
    const view = polled.data;
    if (view.status === "completed" || view.status === "failed" || view.status === "cancelled") {
      return { ok: true, state: "terminal", view };
    }
    const remaining = input.deadlineAt - now();
    if (remaining <= input.config.pollIntervalMs) {
      return { ok: true, state: "pending", view };
    }
    await sleep(input.config.pollIntervalMs);
  }
}
