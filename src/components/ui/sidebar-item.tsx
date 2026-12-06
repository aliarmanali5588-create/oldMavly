"use client"

import * as React from "react"
import type { LucideProps } from "lucide-react"
import Link from "next/link"

import { cn } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip"

export interface SidebarItemProps {
  icon: React.ComponentType<LucideProps>
  label: string
  href?: string
  active?: boolean
  onClick?: () => void
  collapsed?: boolean
  className?: string
}

/**
 * Sidebar item: 44px rounded tile, hover grey 6% tile, active = peach tile
 * + 3px orange bar on the left edge. Tooltip to the right when collapsed.
 * Icons 24px, strokeWidth 1.75.
 */
export function SidebarItem({ icon: IconCmp, label, href, active, onClick, collapsed, className }: SidebarItemProps) {
  const item = (
    <>
      <IconCmp strokeWidth={1.75} aria-hidden="true" className="size-6" />
      {!collapsed ? <span className="text-sm font-medium tracking-[-0.01em]">{label}</span> : null}
    </>
  )
  const cls = cn(
    "ui-side",
    !collapsed && "w-auto gap-3 px-3",
    active && "text-[var(--ink)]",
    className
  )
  const body = href ? (
    <Link href={href} aria-current={active ? "page" : undefined} className={cls} onClick={onClick}>
      {item}
    </Link>
  ) : (
    <button type="button" aria-current={active ? "page" : undefined} aria-label={label} className={cls} onClick={onClick}>
      {item}
    </button>
  )
  if (collapsed) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{body}</TooltipTrigger>
        <TooltipContent side="right" sideOffset={8}>{label}</TooltipContent>
      </Tooltip>
    )
  }
  return body
}
