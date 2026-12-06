import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * Canonical Mavly v1 button.
 *
 * Pill-shaped monochrome primary (`#000000`), soft border secondary,
 * warm `#ED3500` accent option, and high-contrast accessible focus ring.
 */
const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-semibold",
    "transition-[background-color,border-color,color,box-shadow,transform] duration-200 ease-[var(--ease)]",
    "active:scale-[0.97]",
    "disabled:pointer-events-none disabled:opacity-45 disabled:shadow-none",
    "[&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0",
    "outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3",
  ].join(" "),
  {
    variants: {
      variant: {
        default:
          "bg-[var(--ink)] text-[var(--bg)] shadow-[var(--sh-1)] hover:-translate-y-0.5 hover:shadow-[var(--sh-3)]",
        accent:
          "bg-[var(--accent)] text-white shadow-[var(--sh-1)] hover:bg-[var(--accent-hover)] hover:-translate-y-0.5 hover:shadow-[var(--sh-2)]",
        destructive:
          "bg-destructive text-white shadow-[var(--sh-1)] hover:bg-destructive/90",
        outline:
          "border-[1.5px] border-[var(--line-strong)] bg-transparent text-[var(--ink)] hover:border-[var(--ink)] hover:bg-[var(--surface-2)]/50 hover:-translate-y-0.5",
        secondary:
          "border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink)] hover:border-[var(--line-strong)] hover:bg-[var(--peach-soft)]",
        ghost:
          "bg-transparent text-[var(--ink)] hover:bg-[var(--surface-2)]",
        link: "text-[var(--accent)] underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-5 py-2 has-[>svg]:px-4",
        sm: "h-8 rounded-full gap-1.5 px-3.5 has-[>svg]:px-3 text-xs",
        lg: "h-12 rounded-full px-7 text-[15px] has-[>svg]:px-5",
        icon: "size-9 rounded-full",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : "button"

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
