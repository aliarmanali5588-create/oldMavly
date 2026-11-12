/**
 * GET|POST /api/app/v1/apps/{projectId}/jobs
 *
 * The customer worker's own queue endpoint. It is called by a worker process that
 * Mavly deployed into the customer's Railway project, using:
 *
 *   Authorization: Bearer tlm_pk_…        a project API key with `worker:claim`
 *   (server-only)                         MAVLY_CUSTOMER_WORKER_RPC_SECRET must
 *                                         hash-match the worker's stored proof
 *
 * ⚠️ This is the third `/api/app/v1/` contract and it authenticates itself. The
 * project id in the path must equal the key's project, so a valid key cannot read
 * another project's queue.
 * ⚠️ A job payload is customer application data. It is returned only to the
 * authenticated worker that claimed it, never listed.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  authenticateCustomerWorker,
  claimWorkerJob,
  completeWorkerJob,
  workerHeartbeat,
} from "@/lib/hosting/customer-queue/service";

import {
  badRequest,
  optionsResponse,
  readBody,
  requestOrigin,
  toResponse,
} from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_LEASE_SECONDS = 900;

function queueResponse(
  result: { ok: true; data: unknown } | { ok: false; status: number; code: string; message: string },
  projectId: string,
  origin: string | null,
) {
  if (result.ok === false) {
    return toResponse(
      { status: result.status, body: { ok: false, code: result.code, error: result.message } },
      projectId,
      origin,
    );
  }
  return toResponse({ status: 200, body: { ok: true, data: result.data } }, projectId, origin);
}

async function bodyField(body: unknown, name: string): Promise<unknown> {
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)[name]
    : undefined;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const origin = requestOrigin(request);
  const authorization = request.headers.get("authorization");

  const worker = await authenticateCustomerWorker({ projectId, authorization });
  if (worker.ok === false) {
    return queueResponse(worker, projectId, origin);
  }

  const body = await readBody(request);
  if (body.ok === false) return badRequest(body.status, "invalid_body");

  const action = await bodyField(body.body, "action");
  const claimedBy = await bodyField(body.body, "claimedBy");

  if (action === "claim") {
    if (typeof claimedBy !== "string") {
      return badRequest(422, "claimedBy_required");
    }
    const leaseRaw = await bodyField(body.body, "leaseSeconds");
    const lease = Number(leaseRaw);
    const leaseSeconds =
      Number.isFinite(lease) && lease > 0
        ? Math.min(MAX_LEASE_SECONDS, Math.max(15, Math.floor(lease)))
        : 60;
    const claimed = await claimWorkerJob({
      context: worker.data,
      claimedBy,
      leaseSeconds,
    });
    return queueResponse(claimed, projectId, origin);
  }

  if (action === "complete") {
    const jobId = await bodyField(body.body, "jobId");
    const succeeded = await bodyField(body.body, "succeeded");
    if (typeof jobId !== "string" || typeof claimedBy !== "string" || typeof succeeded !== "boolean") {
      return badRequest(422, "invalid_body");
    }
    const error = await bodyField(body.body, "error");
    const retryable = await bodyField(body.body, "retryable");
    const completed = await completeWorkerJob({
      context: worker.data,
      jobId,
      claimedBy,
      succeeded,
      error: typeof error === "string" ? error : null,
      retryable: retryable === true,
    });
    return queueResponse(completed, projectId, origin);
  }

  if (action === "heartbeat") {
    const detail = await bodyField(body.body, "detail");
    const recorded = await workerHeartbeat({
      context: worker.data,
      detail:
        detail && typeof detail === "object" && !Array.isArray(detail)
          ? (detail as Record<string, unknown>)
          : null,
    });
    return queueResponse(recorded, projectId, origin);
  }

  return badRequest(422, "unknown_action");
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const origin = requestOrigin(request);
  const worker = await authenticateCustomerWorker({
    projectId,
    authorization: request.headers.get("authorization"),
  });
  if (worker.ok === false) {
    return queueResponse(worker, projectId, origin);
  }

  /** Identity only: no payload, no queue contents, no credential. */
  return queueResponse(
    {
      ok: true,
      data: {
        projectId: worker.data.projectId,
        workerName: worker.data.workerName,
        queueEnabled: true,
        maxBatch: 1,
      },
    },
    projectId,
    origin,
  );
}

export async function OPTIONS(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  return optionsResponse(projectId, requestOrigin(request));
}

export function HEAD(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: { "cache-control": "private, no-store, max-age=0" },
  });
}
