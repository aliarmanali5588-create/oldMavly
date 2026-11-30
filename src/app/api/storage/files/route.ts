import { NextRequest } from "next/server";

import {
  invalidRequest,
  isStorageCategory,
  isStorageStatus,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";
import { parseStorageListQuery } from "@/lib/storage/storage-metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/storage/files` — paginate the caller's own files.
 *
 * `limit` is 1–100 (default 20). Every query is scoped by the verified user id
 * and by RLS; a project filter can only narrow that, never widen it.
 */
export async function GET(req: NextRequest) {
  const auth = await requireStorageRoute("download");
  if (auth.ok === false) return auth.response;

  const params = req.nextUrl.searchParams;
  const parsed = parseStorageListQuery(params);
  if (parsed.ok === false) return storageFailureResponse(parsed.error);

  const projectId = params.get("projectId");
  const category = params.get("category");
  const status = params.get("status");

  if (category !== null && !isStorageCategory(category)) {
    return invalidRequest("Invalid category filter.");
  }
  if (status !== null && !isStorageStatus(status)) {
    return invalidRequest("Invalid status filter.");
  }

  const result = await auth.context.service.listFiles({
    projectId: projectId && projectId.length > 0 ? projectId : null,
    category: category && isStorageCategory(category) ? category : null,
    status: status && isStorageStatus(status) ? status : null,
    query: parsed.query,
  });
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
