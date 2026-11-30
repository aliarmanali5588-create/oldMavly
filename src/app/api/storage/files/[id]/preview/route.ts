import { NextRequest } from "next/server";

import {
  requireStorageRoute,
  storageFailureResponse,
  storageOk,
} from "@/app/api/storage/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/storage/files/{id}/preview` — a safe preview.
 *
 * Images and PDFs return a short-lived URL (the browser's own viewer renders
 * them from another origin). Text, Markdown, JSON and CSV are read server-side
 * and returned as bounded DATA. Everything else is download-only. Nothing is
 * ever rendered as an active document on Mavly's origin.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorageRoute("download");
  if (auth.ok === false) return auth.response;

  const { id } = await params;
  const result = await auth.context.service.previewFile(id);
  if (result.ok === false) return storageFailureResponse(result.error);
  return storageOk(result.data);
}
