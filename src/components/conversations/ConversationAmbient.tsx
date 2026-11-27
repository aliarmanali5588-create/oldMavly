"use client";

import { useEffect, useState } from "react";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

/**
 * ═══ CONVERSATION AMBIENT ═══════════════════════════════════════════════════
 *
 * A calm, continuously running visual for conversation-only workspace
 * sessions. It is deliberately NOT GenerationCanvas: no run stage, no file
 * rain, no progress, no fake website. The animation is keyed to nothing but
 * mount state, so sending a message never restarts it.
 *
 * Reduced-motion visitors get the same composition as a still frame.
 */

const ORB_COUNT = 5;

export function ConversationAmbient() {
  const reducedMotion = useReducedMotionSafe();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(true);
  }, []);

  return (
    <div
      className="conversation-ambient absolute inset-0 overflow-hidden"
      data-motion={reducedMotion ? "still" : "active"}
      data-visible={visible ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="conversation-ambient-grid absolute inset-0" />
      <div className="conversation-ambient-glow absolute inset-0" />
      <div className="absolute inset-0 flex items-center justify-center">
        <div className="conversation-ambient-orbit relative size-[min(58vw,340px)]">
          {Array.from({ length: ORB_COUNT }, (_, index) => (
            <span
              key={index}
              className="conversation-ambient-orb absolute rounded-full"
              style={{ "--orb-index": index } as React.CSSProperties}
            />
          ))}
          <span className="conversation-ambient-core absolute left-1/2 top-1/2 size-16 -translate-x-1/2 -translate-y-1/2 rounded-full" />
        </div>
      </div>
      {/*
        The caption is centered against THIS preview content layer (`inset-0` of
        the right-side panel, below the workspace toolbar), never the browser
        window. The orbit stays behind it; the message group occupies the same
        visual center so the empty state reads as one balanced composition.
      */}
      <div className="conversation-ambient-caption absolute inset-0 flex flex-col items-center justify-center gap-1 px-4 text-center">
        <p className="text-sm font-medium text-foreground">Your preview will appear here.</p>
        <p className="text-xs text-muted-foreground">Create a project to see it come to life.</p>
      </div>
    </div>
  );
}

export default ConversationAmbient;
