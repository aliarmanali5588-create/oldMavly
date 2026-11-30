import { NextRequest } from "next/server";

import {
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `POST /api/storage/files/{id}/publish` — publish one asset explicitly.
 *
 * Only an owner can publish, only for asset categories, and only a `ready`
 * private file. The server copies the bytes into the public bucket under the
 * server-derived public path; the browser cannot choose the path or set
 * visibility directly.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("publish");
  if (auth.ok === false) return auth.response;

  const { id } = await params;
  const result = await auth.context.service.publishFile(id);
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
