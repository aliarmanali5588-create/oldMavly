import { NextRequest, NextResponse } from "next/server";

import { authorizeProjectRequest } from "@/app/api/vcaas/_shared";
import { MAX_ATTACHMENT_BYTES } from "@/lib/attachments/content";
import { storeUploadedAttachment } from "@/lib/mavly/attachments";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function failure(
  status: number,
  code: string,
  error: string,
  retryable = false,
): NextResponse {
  return NextResponse.json(
    { ok: false, error, code, data: null, retryable },
    { status, headers: NO_STORE },
  );
}

/**
 * `POST /api/vcaas/upload/{projectId}` — real, owner-scoped attachment upload.
 *
 * The session and project ownership checks happen BEFORE the multipart body is
 * touched. The browser never chooses a Storage path, MIME, extracted text or a
 * public URL: the server derives every one of them and returns only a short-lived
 * signed preview URL plus the server-issued attachment id.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;

  const auth = await authorizeProjectRequest(projectId);
  if ("response" in auth) return auth.response;

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_ATTACHMENT_BYTES + 64 * 1024) {
    return failure(
      413,
      "FILE_TOO_LARGE",
      `Files must be under ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`,
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return failure(400, "VALIDATION", "The upload could not be read.");
  }

  const candidate = form.get("file");
  if (
    !candidate ||
    typeof candidate === "string" ||
    typeof (candidate as Blob).arrayBuffer !== "function"
  ) {
    return failure(400, "VALIDATION", "Choose a file to attach.");
  }
  const file = candidate as File;
  if (!file.name) return failure(400, "VALIDATION", "The file has no name.");

  const client = await createSupabaseServerClient();
  if (!client) {
    return failure(503, "BACKEND_NOT_CONFIGURED", "Supabase is not configured.", true);
  }

  try {
    const result = await storeUploadedAttachment({ client, projectId, file });
    if (result.ok === false) {
      const status =
        result.code === "FILE_TOO_LARGE" || result.code === "VIDEO_NOT_SUPPORTED" ||
        result.code === "UNSUPPORTED_FORMAT" || result.code === "UNSAFE_FILE" ||
        result.code === "MIME_MISMATCH" || result.code === "SIGNATURE_MISMATCH" ||
        result.code === "EMPTY_FILE"
          ? 400
          : result.code === "MIGRATION_REQUIRED"
            ? 503
            : result.retryable === false
              ? 422
              : 503;
      return failure(status, result.code, result.error, result.retryable !== false);
    }
    return NextResponse.json({ ok: true, data: result.data }, { headers: NO_STORE });
  } catch (error) {
    console.error(
      `[mavly] attachment upload failed for project ${projectId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return failure(503, "UPLOAD_FAILED", "The attachment could not be uploaded.", true);
  }
}
