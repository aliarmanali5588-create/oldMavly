import { NextRequest } from "next/server";

import {
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `GET /api/storage/files/{id}` — metadata for one owned file. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("download");
  if (auth.ok === false) return auth.response;

  const { id } = await params;
  const result = await auth.context.service.getFile(id);
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}

/**
 * `DELETE /api/storage/files/{id}` — two-phase, retryable deletion.
 *
 * The row moves to `deleting`, the private object is removed, a published copy
 * is removed, and only then does the row become `deleted`. A failed removal
 * answers retryable 503 and leaves the row `deleting`, so calling DELETE again
 * resumes cleanup rather than losing track of the object.
 */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("delete");
  if (auth.ok === false) return auth.response;

  const { id } = await params;
  const result = await auth.context.service.deleteFile(id);
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
