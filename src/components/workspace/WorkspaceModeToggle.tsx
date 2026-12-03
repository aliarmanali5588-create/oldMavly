"use client";

import * as React from "react";
import { LayoutGroup, motion } from "framer-motion";
import { Eye, LayoutGrid } from "lucide-react";
import { cn } from "@/lib/utils";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

export type WorkspaceMode = "preview" | "dashboard";

/**
 * ⭐ THE PREVIEW | DASHBOARD TOGGLE REUSES THE PRICING PAGE'S MONTHLY/YEARLY
 * SELECTOR EXACTLY — same structure (`LayoutGroup` + a `layoutId` sliding pill),
 * same radii, same 0.34s `[0.22, 1, 0.36, 1]` transition, same active/inactive
 * typography. Only the labels, icons and the controlled value differ. The
 * Pricing page itself is untouched.
 */
export function WorkspaceModeToggle({
  mode,
  onModeChange,
  className,
}: {
  mode: WorkspaceMode;
  onModeChange: (mode: WorkspaceMode) => void;
  className?: string;
}) {
  const reducedMotion = useReducedMotionSafe();

  const options: { id: WorkspaceMode; label: string; icon: typeof Eye }[] = [
    { id: "preview", label: "Preview", icon: Eye },
    { id: "dashboard", label: "Dashboard", icon: LayoutGrid },
  ];

  return (
    <LayoutGroup id="workspace-mode-toggle">
      <div
        role="radiogroup"
        aria-label="Workspace mode"
        className={cn(
          "relative inline-flex shrink-0 select-none items-center gap-1 rounded-full border border-black/[0.08] bg-[#F3F3F3] p-1.5 outline-none focus-within:ring-2 focus-within:ring-[#3385F9]/40",
          className,
        )}
      >
        {options.map((option) => {
          const Icon = option.icon;
          const active = mode === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onModeChange(option.id)}
              className={cn(
                "relative z-10 inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-colors duration-200",
                active ? "text-[#3385F9]" : "text-[#575757] hover:text-black",
              )}
            >
              {active && (
                <motion.span
                  layoutId="workspace-mode-pill"
                  aria-hidden="true"
                  transition={
                    reducedMotion
                      ? { duration: 0 }
                      : { duration: 0.34, ease: [0.22, 1, 0.36, 1] }
                  }
                  className="absolute inset-0 -z-10 rounded-full border border-[#3385F9]/25 bg-white shadow-[0_2px_10px_-2px_rgba(51,133,249,0.2)]"
                />
              )}
              <Icon
                className={`h-3.5 w-3.5 ${active ? "text-[#3385F9]" : "text-black/45"}`}
                aria-hidden="true"
              />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}
