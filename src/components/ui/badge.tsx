import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "ui-badge inline-flex items-center justify-center border px-3 py-0.5 text-xs font-semibold w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1.5 [&>svg]:pointer-events-none outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2 transition-colors duration-150 overflow-hidden",
  {
    variants: {
      variant: {
        default:
          "!bg-[var(--ink)] !text-[var(--bg)] border-transparent",
        accent:
          "!bg-[var(--accent)] text-white border-transparent",
        promo:
          "ui-badge-promo !bg-none border-transparent",
        peach:
          "!bg-[var(--peach)] !text-[var(--ink)] border-transparent",
        soft:
          "bg-[var(--tint)] !text-[var(--ink)] border-[var(--line)]",
        secondary:
          "border-[var(--line)] !bg-[var(--surface-2)] !text-[var(--ink-2)]",
        destructive:
          "!bg-[var(--danger)] text-white border-transparent",
        success:
          "!bg-[var(--ok)] text-white border-transparent",
        outline:
          "border-[var(--line)] !bg-[var(--surface)] !text-[var(--ink)]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "span"

  return (
    <Comp
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
