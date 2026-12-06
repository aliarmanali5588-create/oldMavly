"use client";

import { Box } from "lucide-react";
import { Chip } from "@/components/ui/chip";

/**
 * Composer's local 3D mode control. State is owned by the composer;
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
    <Chip
      icon={Box}
      selected={selected}
      disabled={disabled}
      onClick={onToggle}
      aria-label="Create a 3D website"
      title="Create a 3D website"
      className="shrink-0 text-xs"
    >
      3D
    </Chip>
  );
}
