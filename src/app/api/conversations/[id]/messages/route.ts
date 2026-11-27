import { NextRequest, NextResponse } from "next/server";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import {
  getConversation,
  insertConversationMessage,
  listConversationMessages,
} from "@/lib/conversations/store";
import { understandAndRoute } from "@/lib/intelligence/intent-service";
import { respondConversationally } from "@/lib/intelligence/conversation-service";
import { emitGenerationEvent } from "@/lib/observability/events";

export const runtime = "nodejs";
export const maxDuration = 120;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return refusal(400, "VALIDATION", "A JSON body is required.");
  }
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 32_000) : "";
  if (!message) return refusal(400, "VALIDATION", "A message is required.");
  const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : "";
  if (clientMessageId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientMessageId)) {
    return refusal(400, "VALIDATION", "Invalid message id.");
  }

  const historyResult = await listConversationMessages(id);
  if (!historyResult.ok) {
    const problem = historyResult as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }
  const history = historyResult.data.map((item) => ({ author: item.author, message: item.message }));

  if (clientMessageId) {
    const duplicate = historyResult.data.find((item) => item.id === clientMessageId);
    if (duplicate) {
      return envelope({
        message: duplicate,
        action: null,
        generationDispatched: false,
        creditsReserved: false,
        language: { detectedCode: duplicate.detectedLanguage, conversationCode: duplicate.detectedLanguage },
      });
    }
  }

  const route = await understandAndRoute({
    message,
    projectId: conversation.data.projectId,
    localeHint: conversation.data.preferredLanguage,
    previousRequirements: [],
  });
  emitGenerationEvent("conversation.routed", {
    conversationId: id,
    action: route.intent.action,
    language: route.intent.language.detectedCode,
    responseLanguage: route.intent.language.conversationCode,
    routingFallback: route.fallback,
  });

  const savedUser = await insertConversationMessage(
    id, "user", message, route.intent.needsClarification ? "clarify" : "regular",
    route.intent.language.detectedCode, route.intent.action,
    clientMessageId || null,
  );
  if (!savedUser.ok) {
    const problem = savedUser as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }

  const response = await respondConversationally({ message, route, history });
  if (!response.ok) {
    const problem = response as { reason: string };
    const savedError = await insertConversationMessage(
      id, "agent", "I could not reply right now. Please try again.", "error",
      route.intent.language.conversationCode, route.intent.action,
      null,
    );
    if (!savedError.ok) {
      const storeProblem = savedError as { code: string; error: string };
      return refusal(500, storeProblem.code, storeProblem.error);
    }
    return refusal(503, "PROVIDER_UNAVAILABLE", problem.reason);
  }

  const savedAgent = await insertConversationMessage(
    id, "agent", response.reply, route.intent.needsClarification ? "clarify" : "regular",
    route.intent.language.conversationCode, route.intent.action,
    null,
  );
  if (!savedAgent.ok) {
    const problem = savedAgent as { code: string; error: string };
    return refusal(500, problem.code, problem.error);
  }

  return envelope({
    message: savedAgent.data,
    action: route.intent.action,
    generationDispatched: false,
    creditsReserved: false,
    language: route.intent.language,
  });
}
