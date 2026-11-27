import { NextResponse } from "next/server";

import { resolveVcaasContext, authFailed } from "@/app/api/vcaas/_shared";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { listAgentActivityEvents } from "@/lib/agent-activity/store";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Cursor-based activity history. Ownership is enforced by RLS on the caller's
 * Supabase client: a user can never read another user's activity, even with a
 * guessed run id.
 */
export async function GET(request: Request) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    return NextResponse.json(
      { ok: false, data: null, code: "UNAVAILABLE", error: "Activity history is unavailable." },
      { status: 503, headers: NO_STORE },
    );
  }

  const url = new URL(request.url);
  const runId = url.searchParams.get("runId") ?? "";
  if (!UUID.test(runId)) {
    return NextResponse.json(
      { ok: false, data: null, code: "VALIDATION", error: "Invalid run id." },
      { status: 400, headers: NO_STORE },
    );
  }

  const rawCursor = url.searchParams.get("after");
  const afterSequence = rawCursor !== null && /^\d+$/.test(rawCursor) ? Number(rawCursor) : undefined;
  const result = await listAgentActivityEvents({
    client: supabase,
    runId,
    afterSequence,
  });

  if ("code" in result) {
    const status = result.code === "MIGRATION_REQUIRED" ? 503 : 500;
    return NextResponse.json(
      {
        ok: false,
        data: null,
        code: result.code,
        error: result.code === "MIGRATION_REQUIRED"
          ? "Activity history is not available in this deployment."
          : "Activity history could not be loaded.",
      },
      { status, headers: NO_STORE },
    );
  }

  return NextResponse.json(
    { ok: true, data: { events: result.data, nextCursor: result.data.at(-1)?.sequence ?? afterSequence ?? 0 } },
    { headers: NO_STORE },
  );
}
