import { NextRequest, NextResponse } from "next/server";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import { associateConversationProject, getConversation, listConversationMessages } from "@/lib/conversations/store";
import { emitGenerationEvent } from "@/lib/observability/events";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return refusal(400, "VALIDATION", "Invalid conversation id.");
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
  emitGenerationEvent("conversation.resumed", { conversationId: id, status: "loaded" });
  return envelope({ conversation: conversation.data, messages: messages.data });
}

/** Associate an existing conversation with a project the same owner already owns. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return refusal(400, "VALIDATION", "Invalid conversation id.");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return refusal(400, "VALIDATION", "A JSON body is required.");
  }
  const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
  if (!/^[a-z]([a-z0-9-]*[a-z0-9])?$/.test(projectId) || projectId.length > 63) {
    return refusal(400, "VALIDATION", "Invalid project id.");
  }
  const result = await associateConversationProject(id, projectId);
  if (!result.ok) {
    const problem = result as { error: string };
    return refusal(403, "FORBIDDEN", problem.error);
  }
  return envelope({ associated: true, projectId });
}
