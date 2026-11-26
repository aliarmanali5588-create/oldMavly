import { NextRequest, NextResponse } from "next/server";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import { createConversation, listConversations } from "@/lib/conversations/store";
import { isSupportedLanguage } from "@/lib/intelligence/languages";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

export async function GET() {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const result = await listConversations();
  if (!result.ok) {
    const problem = result as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }
  return envelope({ conversations: result.data });
}

export async function POST(req: NextRequest) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return refusal(400, "VALIDATION", "A JSON body is required.");
  }
  const rawTitle = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "New conversation";
  const preferred = typeof body.preferredLanguage === "string" ? body.preferredLanguage.toLowerCase() : null;
  if (preferred && !isSupportedLanguage(preferred)) {
    return refusal(400, "VALIDATION", "Unsupported language code.");
  }
  const result = await createConversation(rawTitle || "New conversation", preferred, auth.team.userId);
  if (!result.ok) {
    const problem = result as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }
  return envelope({ conversation: result.data });
}
