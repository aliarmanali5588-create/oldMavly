"use client";

import { activityLabel, type AgentActivityStage } from "@/lib/workspace/activity";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

/**
 * A quiet, honest status layer over the conversation ambient. It has no run
 * stages, no percentages and no GenerationCanvas: it only names a stage the
 * server has actually reached.
 */
export function ConversationActivity({
  stage,
  language,
}: {
  stage: AgentActivityStage;
  language?: string | null;
}) {
  const reducedMotion = useReducedMotionSafe();
  return (
    <div className="conversation-activity absolute inset-x-0 bottom-0 z-10 flex justify-center px-4 pb-16 sm:pb-6" aria-live="polite">
      <div
        className="conversation-activity-pill flex items-center gap-2 rounded-full border border-[var(--clay-line)] bg-card/90 px-3 py-1.5 text-xs text-muted-foreground shadow-[var(--clay-elev-1)] backdrop-blur-sm"
        data-motion={reducedMotion ? "still" : "active"}
      >
        <span className="conversation-activity-pulse size-1.5 rounded-full bg-[var(--clay-accent)]" />
        <span>{activityLabel(stage, language)}</span>
      </div>
    </div>
  );
}

export default ConversationActivity;
