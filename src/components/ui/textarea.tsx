import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Clean flat textarea matching Mavly Design System v1 (`--surface-2`, ink focus border, `--accent-soft` glow).
 */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-24 w-full rounded-[16px] border-[1.5px] border-[var(--line)] bg-[var(--surface-2)] px-4 py-3 text-base text-[var(--ink)]",
        "transition-[border-color,box-shadow,background-color] duration-150 ease-out",
        "placeholder:text-[var(--ink-3)] outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50",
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

export { Textarea }
