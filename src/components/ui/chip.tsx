"use client"

import * as React from "react"
import type { LucideProps } from "lucide-react"

import { cn } from "@/lib/utils"

export interface ChipProps extends Omit<React.ComponentProps<"button">, "children"> {
  icon?: React.ComponentType<LucideProps>
  selected?: boolean
  disabled?: boolean
  children?: React.ReactNode
}

/**
 * Mode chip ("3D Mode" etc.): rounded rectangle radius 12, height 36,
 * glass surface — not a full pill.
 */
export function Chip({ icon: IconCmp, selected, disabled, className, children, ...props }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      className={cn(
        "ui-btn ui-btn--sm",
        selected && "border-[rgba(237,53,0,0.14)] bg-[linear-gradient(180deg,#FFE6E6,var(--peach))] text-[var(--ink)]",
        className
      )}
      {...props}
    >
      {IconCmp ? <IconCmp strokeWidth={1.75} aria-hidden="true" className="size-4" /> : null}
      {children}
    </button>
  )
}
