import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Clean flat input surface with crisp border and restrained neutral focus state.
 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-10 w-full min-w-0 rounded-xl border border-input bg-card px-3.5 py-2 text-base text-foreground",
        "transition-[border-color,box-shadow,background-color] duration-150 ease-out",
        "placeholder:text-muted-foreground outline-none",
        "file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "hover:border-black/20",
        "focus-visible:border-black/30 focus-visible:ring-2 focus-visible:ring-black/[0.06] focus-visible:shadow-[0_1px_4px_rgba(0,8,18,0.06)]",
        "aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20",
        "md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Input }
