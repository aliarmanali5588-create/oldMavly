import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Clean flat input surface matching Mavly Design System v1 (`--surface-2`, ink focus border, `--accent-soft` glow).
 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-11 w-full min-w-0 rounded-[16px] border-[1.5px] border-[var(--line)] bg-[var(--surface-2)] px-4 py-2 text-base text-[var(--ink)]",
        "transition-[border-color,box-shadow,background-color] duration-150 ease-out",
        "placeholder:text-[var(--ink-3)] outline-none",
        "file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-[var(--ink)]",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "hover:border-[var(--line-strong)]",
        "focus:border-[var(--ink)] focus:bg-[var(--surface)] focus:shadow-[0_0_0_4px_var(--accent-soft)] focus-visible:border-[var(--ink)] focus-visible:bg-[var(--surface)] focus-visible:shadow-[0_0_0_4px_var(--accent-soft)]",
        "aria-invalid:border-[var(--err)] aria-invalid:ring-2 aria-invalid:ring-[var(--err)]/20",
        "md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Input }
