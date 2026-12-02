import { NextRequest, NextResponse } from "next/server";
import { authFailed, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import {
  getConversation,
  insertConversationMessage,
  listConversationMessages,
} from "@/lib/conversations/store";
import { understandAndRoute } from "@/lib/intelligence/intent-service";
import { respondConversationally } from "@/lib/intelligence/conversation-service";
import { isConversationalAction } from "@/lib/intelligence/contracts";
import { conversationFailure, conversationHttpStatus, publicConversationMessage } from "@/lib/conversations/errors";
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
    const problem = conversationFailure(conversation);
    return refusal(conversationHttpStatus(problem.code), problem.code, publicConversationMessage(problem.code));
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
    const problem = conversationFailure(historyResult);
    return refusal(conversationHttpStatus(problem.code), problem.code, publicConversationMessage(problem.code));
  }
  const history = historyResult.data.map((item) => ({ author: item.author, message: item.message }));

  /**
   * Idempotency: a retry with the same client id must not append a second user
   * row. The atomic create path already persisted the first message, so when a
   * reply is still missing we resume THAT row through the same router instead
   * of dropping the request or inventing a duplicate.
   */
  let existingUserMessage: (typeof historyResult.data)[number] | null = null;
  if (clientMessageId) {
    const duplicate = historyResult.data.find((item) => item.clientMessageId === clientMessageId);
    if (duplicate) {
      const afterDuplicate = historyResult.data.slice(historyResult.data.indexOf(duplicate) + 1);
      if (afterDuplicate.some((item) => item.author === "agent")) {
        return envelope({
          message: afterDuplicate.find((item) => item.author === "agent"),
          action: duplicate.action,
          generationDispatched: false,
          creditsReserved: false,
          language: { detectedCode: duplicate.detectedLanguage, conversationCode: duplicate.detectedLanguage },
          activity: { stage: "COMPLETED", language: duplicate.detectedLanguage },
        });
      }
      existingUserMessage = duplicate;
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

  /**
   * CHAT/CLARIFY/EXPLAIN/PROJECT_QUESTION are understood and answered here.
   * A generation action is promoted to the existing project/launch pipeline by
   * the client; this route never starts a run or reserves a credit itself.
   */
  const conversational = isConversationalAction(route.intent.action) ||
    route.intent.action === "EXPLAIN" || route.intent.action === "PROJECT_QUESTION";
  if (!conversational && !conversation.data.projectId) {
    return envelope({
      generationRequired: true,
      action: route.intent.action,
      language: route.intent.language,
      activity: {
        stage: "DEFINING_SCOPE",
        action: route.intent.action,
        language: route.intent.language.conversationCode,
      },
    });
  }

  /**
   * ═══ A MODEL OUTAGE MUST NOT LOOK LIKE A FRIENDLY NON-ANSWER ═══════════════
   *
   * When the intent model cannot be resolved, `routeAction` correctly refuses to
   * start building and falls back to CHAT. The user then received a conversational
   * reply that never mentioned the outage, so a provider problem was
   * indistinguishable from Mavly choosing not to build.
   *
   * This flag travels with the response so the composer can say what actually
   * happened and offer a retry.
   */
  const modelUnavailable = route.reason === "model_unavailable";

  const savedUser = existingUserMessage
    ? { ok: true as const, data: existingUserMessage }
    : await insertConversationMessage(
        id, "user", message, route.intent.needsClarification ? "clarify" : "regular",
        route.intent.language.detectedCode, route.intent.action,
        clientMessageId || null,
      );
  if (!savedUser.ok) {
    const problem = conversationFailure(savedUser);
    return refusal(conversationHttpStatus(problem.code), problem.code, publicConversationMessage(problem.code));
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
      const storeProblem = conversationFailure(savedError);
      return refusal(conversationHttpStatus(storeProblem.code), storeProblem.code, publicConversationMessage(storeProblem.code));
    }
    return refusal(503, "PROVIDER_UNAVAILABLE", "Mavly could not reply right now. Please try again.");
  }

  const savedAgent = await insertConversationMessage(
    id, "agent", response.reply, route.intent.needsClarification ? "clarify" : "regular",
    route.intent.language.conversationCode, route.intent.action,
    null,
  );
  if (!savedAgent.ok) {
    const problem = conversationFailure(savedAgent);
    return refusal(conversationHttpStatus(problem.code), problem.code, publicConversationMessage(problem.code));
  }

  return envelope({
    message: savedAgent.data,
    action: route.intent.action,
    generationDispatched: false,
    creditsReserved: false,
    language: route.intent.language,
    /** The composer shows an honest retry notice instead of a silent non-answer. */
    ...(modelUnavailable ? { modelUnavailable: true } : {}),
    activity: {
      stage: "COMPLETED",
      action: route.intent.action,
      language: route.intent.language.conversationCode,
      correlationId: (savedUser.data.clientMessageId ?? clientMessageId) || null,
    },
  });
}
