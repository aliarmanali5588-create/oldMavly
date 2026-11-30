import { NextRequest } from "next/server";

import { isRoutableProjectSlug } from "@/lib/project-slug";
import {
  invalidRequest,
  isStorageCategory,
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";
import { STORAGE_DISPLAY_LIMITS } from "@/lib/storage/storage-config";
import { storageError } from "@/lib/storage/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `POST /api/storage/upload/direct` — server-mediated multipart upload.
 *
 * Used for files that need server-side inspection (all of them here: the bytes
 * are signature-checked before anything is written). The body is bounded by
 * Content-Length, the file is validated, then written through the caller's own
 * RLS client into the caller's own pending path.
 */
export async function POST(req: NextRequest) {
  const auth = await requireStorageRoute("init");
  if (auth.ok === false) return auth.response;

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  const hardLimit = STORAGE_DISPLAY_LIMITS.maxFileBytes + 1024 * 1024;
  if (Number.isFinite(contentLength) && contentLength > hardLimit) {
    return storageFailureResponse(
      storageError("FILE_TOO_LARGE", {
        error: `Files must be ${Math.round(STORAGE_DISPLAY_LIMITS.maxFileBytes / (1024 * 1024))} MB or smaller.`,
      }),
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return invalidRequest("The upload could not be read.");
  }

  const candidate = form.get("file");
  if (
    !candidate ||
    typeof candidate === "string" ||
    typeof (candidate as Blob).arrayBuffer !== "function"
  ) {
    return invalidRequest("Choose a file to upload.");
  }

  const category = form.get("category");
  if (typeof category !== "string" || !isStorageCategory(category)) {
    return invalidRequest("A valid storage category is required.");
  }

  const rawProjectId = form.get("projectId");
  const projectId =
    typeof rawProjectId === "string" && rawProjectId.trim() !== ""
      ? rawProjectId.trim()
      : null;
  if (projectId !== null && !isRoutableProjectSlug(projectId)) {
    return invalidRequest("Invalid project.");
  }
  if (projectId === null && category !== "user-uploads") {
    return invalidRequest("This category requires a project.");
  }
  if (projectId !== null && category === "user-uploads") {
    return invalidRequest("A project-level upload must use a project category.");
  }

  const file = candidate as File;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return invalidRequest("The file could not be read.");
  }

  const result = await auth.context.service.uploadFile({
    projectId,
    category,
    filename: file.name,
    declaredMime: file.type,
    bytes,
  });
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
