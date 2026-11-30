import { NextRequest } from "next/server";

import { isRoutableProjectSlug } from "@/lib/project-slug";
import {
  invalidRequest,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/storage/usage[?projectId=…]` — owner-only usage snapshot.
 *
 * Without a project it reports the account's storage. With one it reports that
 * owned project's storage; the RPC re-checks ownership and fails closed.
 */
export async function GET(req: NextRequest) {
  const auth = await requireStorageRoute("download");
  if (auth.ok === false) return auth.response;

  const projectId = req.nextUrl.searchParams.get("projectId");
  if (projectId !== null && projectId !== "" && !isRoutableProjectSlug(projectId)) {
    return invalidRequest("Invalid project.");
  }

  const result = await auth.context.service.getUsage(
    projectId && projectId.length > 0 ? projectId : null,
  );
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
