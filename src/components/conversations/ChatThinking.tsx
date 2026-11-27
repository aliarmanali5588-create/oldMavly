"use client";

import { activityMessage, activityDirection } from "@/lib/agent-activity/messages";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

/**
 * ═══ CHAT THINKING ═══════════════════════════════════════════════════════════
 *
 * The honest, localized thinking row shown INSIDE the chat, directly under the
 * user's just-submitted message. It never claims a stage the server has not
 * reported: the caller passes only states that correspond to real operations
 * (persist, intent, model request, reply accepted).
 *
 * Labels come from the existing 114-language activity template table. RTL is
 * derived from the existing language catalogue, never guessed. No timer drives
 * a stage transition; the caller changes the stage only on a real event.
 */

export type ChatLifecycleState =
  | "queued"
  | "persisting_user_message"
  | "understanding_request"
  | "resolving_intent"
  | "preparing_response"
  | "waiting_for_model"
  | "streaming_response"
  | "persisting_assistant_message"
  | "completed"
  | "failed"
  | "cancelled";

/** Map a real lifecycle state to an existing localized activity message key. */
const STATE_MESSAGE_KEY = {
  queued: "request_received",
  persisting_user_message: "request_received",
  understanding_request: "intent_resolved",
  resolving_intent: "intent_resolved",
  preparing_response: "provider_request_started",
  waiting_for_model: "provider_request_started",
  streaming_response: "provider_response_received",
  persisting_assistant_message: "validation_started",
  completed: "execution_completed",
  failed: "execution_failed",
  cancelled: "execution_blocked",
} as const satisfies Record<ChatLifecycleState, string>;

export interface ChatThinkingProps {
  state: ChatLifecycleState;
  language?: string | null;
  /** Partial real model output, rendered incrementally. Empty while thinking. */
  text?: string;
}

export function ChatThinking({ state, language, text = "" }: ChatThinkingProps) {
  const reducedMotion = useReducedMotionSafe();
  const key = STATE_MESSAGE_KEY[state];
  const label = activityMessage(key, language);
  const direction = activityDirection(label.usedLanguage);
  const active = state !== "completed" && state !== "failed" && state !== "cancelled";
  const hasText = text.length > 0;

  return (
    <div
      className="chat-thinking flex max-w-full items-start gap-2 py-1"
      dir={direction}
      data-state={state}
      data-motion={reducedMotion ? "still" : "active"}
      role="status"
      aria-live="polite"
    >
      <span className="chat-thinking-dots mt-1.5 flex shrink-0 items-center gap-1" aria-hidden="true">
        <i className="chat-thinking-dot" />
        <i className="chat-thinking-dot" />
        <i className="chat-thinking-dot" />
      </span>
      <div className="min-w-0">
        <span className="text-xs text-muted-foreground">{label.text}</span>
        {hasText && (
          <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-foreground">
            {text}
          </p>
        )}
      </div>
    </div>
  );
}

export default ChatThinking;
