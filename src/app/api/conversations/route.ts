import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import {
  createConversation,
  createConversationWithFirstMessage,
  listConversations,
} from "@/lib/conversations/store";
import { isSupportedLanguage } from "@/lib/intelligence/languages";
import { emitGenerationEvent } from "@/lib/observability/events";
import { conversationFailure, publicConversationMessage } from "@/lib/conversations/errors";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const params = req.nextUrl.searchParams;
  const cursor = params.get("cursor");
  if (cursor && (!/^\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?$/.test(cursor) || Number.isNaN(Date.parse(cursor)))) {
    return refusal(400, "VALIDATION", "Invalid pagination cursor.");
  }
  const result = await listConversations({
    limit: Number(params.get("limit") ?? 20),
    cursor,
    search: params.get("search"),
  });
  if (!result.ok) {
    const problem = conversationFailure(result);
    return refusal(500, problem.code, publicConversationMessage(problem.code));
  }
  return envelope(result.data);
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
  const rawMessage = typeof body.message === "string" ? body.message.trim().slice(0, 32_000) : "";
  const requestId = typeof body.clientRequestId === "string" ? body.clientRequestId : "";
  const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
  const preferredProjectType = body.preferredProjectType === "android" ? "android" : "website";

  /**
   * A first message is the normal path. It is saved with the conversation in
   * one owner-checked transaction BEFORE the browser navigates. A bare create
   * remains available for compatibility, but never carries a first message.
   */
  if (rawMessage) {
    if (!UUID.test(requestId)) {
      return refusal(400, "VALIDATION", "A valid clientRequestId is required.");
    }
    const title = rawTitle && rawTitle !== "New conversation"
      ? rawTitle
      : rawMessage.replace(/\s+/gu, " ").trim().slice(0, 80) || "New conversation";
    const result = await createConversationWithFirstMessage({
      title,
      message: rawMessage,
      preferredLanguage: preferred,
      clientRequestId: requestId,
      projectId,
      preferredProjectType,
    });
    if (!result.ok) {
      const problem = conversationFailure(result);
      return refusal(
        problem.code === "MIGRATION_REQUIRED" || problem.code === "UNAVAILABLE" ? 503 : problem.code === "AUTHENTICATION" ? 401 : 500,
        problem.code,
        publicConversationMessage(problem.code),
      );
    }
    return envelope({ ...result.data, preferredProjectType });
  }

  const result = await createConversation(rawTitle || "New conversation", preferred, auth.team.userId);
  if (!result.ok) {
    const problem = conversationFailure(result);
    return refusal(problem.code === "UNAVAILABLE" ? 503 : problem.code === "AUTHENTICATION" ? 401 : 500, problem.code, publicConversationMessage(problem.code));
  }
  emitGenerationEvent("conversation.resumed", { conversationId: result.data.id, status: "created" });
  return envelope({ conversation: result.data, message: null, reused: false, clientRequestId: randomUUID(), preferredProjectType });
}
