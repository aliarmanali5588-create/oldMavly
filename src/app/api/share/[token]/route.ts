/**
 * ═══ THE SHARED PREVIEW — A REAL URL FOR A GENERATED SITE ═══════════════════
 *
 * `GET /api/share/{token}` serves one project's derived preview document to
 * anyone holding a valid, unexpired link.
 *
 * ⚠️ THE TOKEN IS THE WHOLE CREDENTIAL. It is an HMAC over the project id and an
 * expiry, so it cannot be forged, cannot be widened to another project, and
 * cannot outlive its expiry. There is no session here by design: a share link
 * that required a login would not be a share link.
 *
 * ⚠️ IT SERVES ONLY THE PREVIEW DOCUMENT, NEVER PROJECT SOURCE. The response is
 * the single derived `preview.html`; no other project file is reachable, no
 * directory traversal is possible, and no generated server code runs.
 *
 * ⚠️ IT IS NOT A DEPLOYMENT. It is a preview of the site as it stands, served by
 * Mavly. A real deployment (build, custom domain, server runtime) is the Railway
 * customer-hosting path and is reported separately.
 */

import { NextResponse } from "next/server";

import { derivePreviewDocument } from "@/lib/preview-derivation";
import { isStoreFailure, listFiles } from "@/lib/mavly/store";
import { shareLinkSecret, verifyShareToken } from "@/lib/hosting/share-link";
import { createSupabaseWorkerClient } from "@/lib/supabase/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  /**
   * A shared preview is untrusted generated content. `no-store` keeps it out of
   * shared caches (the token is a credential, and a CDN keyed by path would leak
   * one project's page to another's link), and `nosniff` stops a browser treating
   * it as another type.
   */
  "cache-control": "no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function plain(status: number, message: string): NextResponse {
  return new NextResponse(message, {
    status,
    headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<NextResponse> {
  const { token } = await params;

  const secret = shareLinkSecret();
  if (secret.ok === false) {
    return plain(
      503,
      "Share links are not configured on this deployment. Set MAVLY_SHARE_LINK_SECRET (32+ characters) and redeploy.",
    );
  }

  const verified = verifyShareToken(token, secret.secret);
  if (verified.ok === false) {
    /**
     * ⚠️ ONE MESSAGE FOR EVERY FAILURE. Distinguishing "expired" from "invalid"
     * would tell a caller which project ids exist.
     */
    return plain(404, "This link is not valid or has expired.");
  }

  /**
   * ⚠️ THE TOKEN IS THE AUTHORIZATION, SO THE READ NEEDS A CLIENT THAT IS NOT
   * BOUND TO A SESSION. `project_files` is owner-scoped by RLS, and this request
   * has no session by design — reading with the caller's client would return zero
   * rows for every valid link and the preview would 404 forever.
   *
   * The scope is exactly one project id, taken from a verified HMAC, and the only
   * data read is the preview document. No other project is reachable from here.
   */
  const client = createSupabaseWorkerClient();
  if (!client) {
    return plain(503, "This preview is temporarily unavailable.");
  }

  const files = await listFiles(verified.projectId, client);
  if (isStoreFailure(files)) {
    return plain(503, "This preview is temporarily unavailable.");
  }

  const source = files.data.map((file) => ({ path: file.path, content: file.content }));
  if (source.length === 0) {
    return plain(404, "This project has no preview yet.");
  }

  /**
   * `derivePreviewDocument` prefers a complete generated `preview.html` and only
   * derives from the app when there is none, so both cases produce a standalone
   * document and the response is never a half page.
   */
  const document = derivePreviewDocument(source).html;

  return new NextResponse(document, { status: 200, headers: HEADERS });
}
