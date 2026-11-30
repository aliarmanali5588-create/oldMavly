import { NextRequest } from "next/server";

import {
  invalidRequest,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

/**
 * `POST /api/storage/upload/complete` — verify a direct upload.
 *
 * A signed URL is not success. The server reads Storage's own record of the
 * object, takes its real size, and commits it through the quota transaction. If
 * the object does not exist the pending row fails and nothing is charged.
 */
export async function POST(req: NextRequest) {
  const auth = await requireStorageRoute("complete");
  if (auth.ok === false) return auth.response;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return invalidRequest("A JSON body is required.");

  const fileId = body.fileId;
  if (typeof fileId !== "string" || !UUID_PATTERN.test(fileId)) {
    return invalidRequest("Invalid file id.");
  }
  if (
    body.sizeBytes !== undefined &&
    (typeof body.sizeBytes !== "number" || !Number.isFinite(body.sizeBytes))
  ) {
    return invalidRequest("sizeBytes must be a number.");
  }
  if (
    body.checksum !== undefined &&
    body.checksum !== null &&
    (typeof body.checksum !== "string" || !SHA256_PATTERN.test(body.checksum))
  ) {
    return invalidRequest("checksum must be a SHA-256 hex digest.");
  }

  const result = await auth.context.service.completeUpload({
    fileId,
    sizeBytes: body.sizeBytes as number | undefined,
    checksum: typeof body.checksum === "string" ? body.checksum : null,
  });
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
