/**
 * One bounded model call produces language understanding and intent. The
 * deterministic router then enforces the safety floor on its result.
 */

import { chatCompletion, isChatCompletionFailure, type ChatMessage } from "@/lib/ai/provider";
import { CHAT_ROLE, resolveRoleModel } from "./model-router";
import { routeAction, type RouteInput, type RouteResult } from "./action-router";
import { INTENT_SYSTEM_PROMPT, intentUserPrompt } from "./prompts";

const INTENT_TIMEOUT_MS = 20_000;

export async function understandAndRoute(input: RouteInput): Promise<RouteResult> {
  /**
   * ⚠️ THE UNDERSTANDING MODEL IS THE PLANNER MODEL. It comes from the one
   * central router (`model-router.ts`), which also verifies the account may use
   * it. A resolution failure is handled as `modelUnavailable` so the fallback
   * can never admit a generation run for an ordinary message.
   */
  const resolution = await resolveRoleModel(CHAT_ROLE);
  if (!resolution.ok) {
    return routeAction({ ...input, modelIntent: null, modelUnavailable: true });
  }
  const model = resolution.model;
  const messages: ChatMessage[] = [
    { role: "system", content: INTENT_SYSTEM_PROMPT },
    { role: "user", content: intentUserPrompt(input.message, {
      projectId: input.projectId,
      localeHint: input.localeHint,
      hasProject: Boolean(input.projectId),
      previousRequirements: input.previousRequirements,
    }) },
  ];
  const result = await chatCompletion(model, messages, {
    diagnosticPhase: "planner",
    timeoutMs: INTENT_TIMEOUT_MS,
    maxTokens: 700,
    temperature: 0,
  });
  if (isChatCompletionFailure(result)) {
    return routeAction({ ...input, modelIntent: null });
  }
  let parsed: unknown = null;
  try {
    const match = result.content.match(/\{[\s\S]*\}/);
    if (match) parsed = JSON.parse(match[0]);
  } catch {
    parsed = null;
  }
  return routeAction({ ...input, modelIntent: parsed });
}
