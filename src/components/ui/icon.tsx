import * as React from "react"
import type { LucideProps } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * Single icon wrapper: lucide only, strokeWidth 1.75 everywhere,
 * sizes 16 / 20 / 24 (nothing else). All icons inherit `currentColor`.
 *
 * Usage: <Icon icon={Plus} /> or <Icon icon={Mic} size={16} />
 */
export type IconSize = 16 | 20 | 24

export interface IconProps extends Omit<LucideProps, "size"> {
  icon: React.ComponentType<LucideProps>
  size?: IconSize
}

export function iconClasses(size: IconSize = 20) {
  return cn(size === 16 && "size-4", size === 20 && "size-5", size === 24 && "size-6")
}

export function Icon({ icon: LucideIcon, size = 20, strokeWidth = 1.75, className, ...props }: IconProps) {
  return (
    <LucideIcon
      strokeWidth={strokeWidth}
      aria-hidden="true"
      className={cn(iconClasses(size), className)}
      {...props}
    />
  )
}
