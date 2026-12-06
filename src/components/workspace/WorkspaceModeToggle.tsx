"use client";

import * as React from "react";
import { Eye, LayoutGrid } from "lucide-react";
import { cn } from "@/lib/utils";
import { Segmented } from "@/components/ui/segmented";

export type WorkspaceMode = "preview" | "dashboard";

/**
 * The Preview | Dashboard control — the shared `Segmented` component
 * (sliding white thumb, rounded-rectangle geometry, arrow-key navigation).
 * Identical to the Pricing page's Monthly | Yearly selector by construction.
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
  return (
    <Segmented
      aria-label="Workspace mode"
      className={cn("shrink-0", className)}
      value={mode}
      onChange={(next) => onModeChange(next as WorkspaceMode)}
      options={[
        {
          value: "preview",
          label: (
            <span className="inline-flex items-center gap-1.5">
              <Eye className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Preview
            </span>
          ),
        },
        {
          value: "dashboard",
          label: (
            <span className="inline-flex items-center gap-1.5">
              <LayoutGrid className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Dashboard
            </span>
          ),
        },
      ]}
    />
  );
}
