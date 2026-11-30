import { NextRequest } from "next/server";

import {
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `POST /api/storage/files/{id}/unpublish` — revoke public delivery.
 *
 * The public copy is removed first; only then is the row reset to private. If
 * removal fails the file stays published and the response is retryable, so a
 * revoked asset is never reported as private while its bytes are still public.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("publish");
  if (auth.ok === false) return auth.response;

  const { id } = await params;
  const result = await auth.context.service.unpublishFile(id);
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
