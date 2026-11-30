import { NextRequest } from "next/server";

import {
  invalidRequest,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/storage/files/{id}/download` — short-lived signed download URL.
 *
 * Private files are never served by a permanent URL. The URL is minted only
 * after ownership is checked, and its lifetime is clamped to 60–900 s
 * (default 300 s).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("download");
  if (auth.ok === false) return auth.response;

  const raw = req.nextUrl.searchParams.get("expiresIn");
  if (raw !== null && !/^\d+$/.test(raw)) {
    return invalidRequest("expiresIn must be a whole number of seconds.");
  }

  const { id } = await params;
  const result = await auth.context.service.createDownloadUrl(
    id,
    raw === null ? undefined : Number.parseInt(raw, 10),
  );
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
