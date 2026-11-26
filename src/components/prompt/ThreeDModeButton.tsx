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
          className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-[background-color,color,box-shadow] duration-200 outline-none focus-visible:shadow-[var(--clay-focus)] disabled:opacity-40 disabled:pointer-events-none clay-press ${
            selected
              ? "bg-[var(--clay-sunken)] text-foreground ring-1 ring-inset ring-[var(--clay-line)] shadow-[var(--clay-well-1)]"
              : "text-muted-foreground hover:bg-[var(--clay-sunken)] hover:text-foreground"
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
