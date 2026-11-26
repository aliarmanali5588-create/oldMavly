import { NextRequest, NextResponse } from "next/server";
import {
  authFailed,
  checkProjectAccess,
  resolveVcaasContext,
} from "@/app/api/vcaas/_shared";
import { getProject, insertMessage, listMessages } from "@/lib/mavly/store";
import { understandAndRoute } from "@/lib/intelligence/intent-service";
import { respondConversationally } from "@/lib/intelligence/conversation-service";
import { isConversationalAction } from "@/lib/intelligence/contracts";
import { emitGenerationEvent } from "@/lib/observability/events";
import { isStoreFailure } from "@/lib/mavly/store";

export const runtime = "nodejs";
export const maxDuration = 120;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

/**
 * A conversational answer inside an EXISTING project. This endpoint never
 * admits a generation run and never reserves credits. Generation actions are
 * refused with `generationRequired: true`; the client then uses the unchanged
 * `agent/start` pipeline. Ownership is checked through the existing RLS-scoped
 * project lookup before any read or write.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ projectId: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { projectId } = await params;
  const denied = await checkProjectAccess(auth.team, projectId);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return refusal(400, "VALIDATION", "A JSON body is required.");
  }
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 32_000) : "";
  if (!message) return refusal(400, "VALIDATION", "A message is required.");

  const project = await getProject(auth.team.userId, projectId);
  if (isStoreFailure(project)) return refusal(404, "NOT_FOUND", "Project not found.");

  const historyResult = await listMessages(projectId, { limit: 200 });
  if (isStoreFailure(historyResult)) return refusal(500, "UNKNOWN", "Could not read the conversation.");
  const history = [...historyResult.data].reverse().map((item) => ({ author: item.author, message: item.message }));

  const route = await understandAndRoute({
    message,
    projectId,
    localeHint: null,
    previousRequirements: [],
  });
  emitGenerationEvent("conversation.routed", {
    projectId,
    action: route.intent.action,
    language: route.intent.language.detectedCode,
    responseLanguage: route.intent.language.conversationCode,
    routingFallback: route.fallback,
  });

  const nonGenerating = !route.generationAllowed || isConversationalAction(route.intent.action) ||
    route.intent.action === "EXPLAIN" || route.intent.action === "PROJECT_QUESTION";
  if (!nonGenerating) {
    return envelope({
      generationRequired: true,
      action: route.intent.action,
      language: route.intent.language,
    });
  }

  const savedUser = await insertMessage(projectId, "user", message, "regular");
  if (isStoreFailure(savedUser)) return refusal(500, "UNKNOWN", "Could not save the message.");

  const response = await respondConversationally({
    message,
    route,
    history,
    projectContext: project.data.label ?? null,
  });
  if (!response.ok) {
    await insertMessage(projectId, "agent", "I could not reply right now. Please try again.", "error");
    return refusal(503, "PROVIDER_UNAVAILABLE", "The reply is temporarily unavailable.");
  }

  const savedAgent = await insertMessage(projectId, "agent", response.reply, "regular");
  if (isStoreFailure(savedAgent)) return refusal(500, "UNKNOWN", "Could not save the reply.");

  return envelope({
    message: savedAgent.data,
    action: route.intent.action,
    generationDispatched: false,
    creditsReserved: false,
    language: route.intent.language,
  });
}
