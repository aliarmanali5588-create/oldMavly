import { NextResponse } from "next/server";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import { getConversation, listConversationMessages } from "@/lib/conversations/store";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return refusal(400, "VALIDATION", "Invalid conversation id.");
  }
  const conversation = await getConversation(id);
  if (!conversation.ok) {
    const problem = conversation as { code: string; error: string };
    return refusal(problem.code === "NOT_FOUND" ? 404 : 500, problem.code, problem.error);
  }
  const messages = await listConversationMessages(id);
  if (!messages.ok) {
    const problem = messages as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }
  return envelope({ conversation: conversation.data, messages: messages.data });
}
