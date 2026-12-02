"use client";

import { Box } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Dashboard composer's local 3D mode control. State is owned by the composer;
 * this component neither persists a preference nor reads global state.
 */
export function ThreeDModeButton({
  selected,
  onToggle,
  disabled,
}: {
  selected: boolean;
  onToggle: () => void;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-pressed={selected}
          aria-label="Create a 3D website"
          onClick={onToggle}
          disabled={disabled}
          className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-primary/35 disabled:opacity-40 disabled:pointer-events-none ${
            selected
              ? "bg-[var(--brand-pale-blue)] text-[var(--brand-blue)] ring-1 ring-inset ring-[var(--brand-blue)]/35"
              : "text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          <Box className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="font-medium leading-none">3D</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>Create a 3D website</TooltipContent>
    </Tooltip>
  );
}
