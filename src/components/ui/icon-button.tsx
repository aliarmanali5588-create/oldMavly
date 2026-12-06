"use client"

import * as React from "react"
import type { LucideProps } from "lucide-react"

import { cn } from "@/lib/utils"
import { Button, type ButtonProps } from "./button"
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip"

export interface IconButtonProps extends Omit<ButtonProps, "children" | "leftIcon" | "rightIcon"> {
  /** REQUIRED for accessibility — describes the action, not the icon. */
  "aria-label": string
  /** lucide icon component. */
  icon: React.ComponentType<LucideProps>
  /** Optional dark tooltip (rendered above). */
  tooltip?: React.ReactNode
}

/**
 * Square icon-only control, same radius family as text buttons (12/14),
 * NEVER a circle. Variants: secondary (default), primary, ghost, soft, accent.
 */
export function IconButton({
  "aria-label": ariaLabel,
  icon: IconCmp,
  tooltip,
  loading,
  className,
  variant,
  size,
  ...props
}: IconButtonProps) {
  const btn = (
    <Button
      aria-label={ariaLabel}
      variant={variant}
      size={size ?? "icon-sm"}
      className={cn("ui-icon", className)}
      loading={loading}
      {...props}
    >
      <IconCmp strokeWidth={1.75} aria-hidden="true" className="size-5" />
    </Button>
  )
  if (tooltip) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{btn}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>{tooltip}</TooltipContent>
      </Tooltip>
    )
  }
  return btn
}

/**
 * The prompt-box send control: primary (black glass) square-rounded button
 * with the white ArrowUp. Arrow rises 2px on hover (`.ui-send`).
 * Disabled until there is text; spinner (same box) while sending.
 */
export function SendButton({
  "aria-label": ariaLabel = "Send",
  disabled,
  loading,
  className,
  ...props
}: Omit<IconButtonProps, "icon" | "tooltip">) {
  return (
    <Button
      aria-label={ariaLabel}
      variant="default"
      className={cn("ui-icon ui-send shrink-0", className)}
      disabled={disabled || undefined}
      loading={loading}
      {...props}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="size-5"
      >
        <path d="m5 12 7-7 7 7" />
        <path d="M12 19V5" />
      </svg>
    </Button>
  )
}
