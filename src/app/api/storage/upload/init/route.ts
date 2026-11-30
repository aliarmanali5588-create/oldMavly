import { NextRequest } from "next/server";

import { isRoutableProjectSlug } from "@/lib/project-slug";
import {
  invalidRequest,
  isStorageCategory,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";
import { storageError } from "@/lib/storage/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `POST /api/storage/upload/init` — authorize one upload.
 *
 * The browser names a project, category, filename, MIME and size. It never names
 * a bucket, a path, a file id or a public URL: all four are server-derived. The
 * response is either a short-lived signed upload URL (then the caller must POST
 * `…/complete`) or, in `server` mode, only the reservation.
 */
export async function POST(req: NextRequest) {
  const auth = await requireStorageRoute("init");
  if (auth.ok === false) return auth.response;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return invalidRequest("A JSON body is required.");

  const category = body.category;
  if (!isStorageCategory(category)) {
    return invalidRequest("A valid storage category is required.");
  }

  const projectIdRaw = body.projectId;
  let projectId: string | null = null;
  if (projectIdRaw === undefined || projectIdRaw === null || projectIdRaw === "") {
    if (category !== "user-uploads") {
      return invalidRequest("This category requires a project.");
    }
  } else {
    if (typeof projectIdRaw !== "string" || !isRoutableProjectSlug(projectIdRaw)) {
      return storageFailureResponse(
        storageError("VALIDATION", { error: "Invalid project." }),
      );
    }
    if (category === "user-uploads") {
      return invalidRequest("A project-level upload must use a project category.");
    }
    projectId = projectIdRaw;
  }

  if (typeof body.filename !== "string" || body.filename.length === 0) {
    return invalidRequest("A filename is required.");
  }
  if (typeof body.sizeBytes !== "number" || !Number.isFinite(body.sizeBytes)) {
    return invalidRequest("sizeBytes must be a number.");
  }
  const mode = body.mode === "server" ? "server" : "signed";

  const result = await auth.context.service.initUpload({
    projectId,
    category,
    filename: body.filename,
    mimeType: typeof body.mimeType === "string" ? body.mimeType : "",
    sizeBytes: body.sizeBytes,
    mode,
  });
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
