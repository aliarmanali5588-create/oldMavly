import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { Loader2 } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * Canonical Mavly button — soft-glass control (UI kit, Webild-style anatomy
 * in Mavly's locked palette).
 *
 * Shapes are rounded RECTANGLES (radius 12/14/16 by height 36/44/52) — never
 * circles or full pills. The visual treatment lives in `src/styles/mavly-ui.css`
 * (`.ui-btn` + variant modifiers), so every surface state (hover lift, shine
 * sweep on primary, active scale, focus ring, disabled, loading) is defined
 * once and shared by every button in the app.
 *
 * Variants:
 *  - default   → primary black glass (Get started, Send, Publish, Continue)
 *  - secondary → white→#F5F2F0 glass, hairline border (Log in, Cancel, chips)
 *  - soft      → peach gradient (Upgrade-style secondary CTAs)
 *  - accent    → orange gradient; AT MOST ONE per screen
 *  - destructive → red gradient (danger)
 *  - ghost     → translucent glass
 *  - link      → text link, ink with underline-on-hover
 *  - outline   → kept as an alias of secondary for existing call sites
 *
 * Sizes: sm 36 · default 44 · lg 52 · icon (square 44) · icon-sm (square 36).
 */
const buttonVariants = cva(
  "ui-btn",
  {
    variants: {
      variant: {
        default: "ui-btn--primary",
        secondary: "",
        soft: "ui-btn--soft",
        accent: "ui-btn--accent",
        destructive: "ui-btn--danger",
        ghost: "ui-btn--ghost",
        outline: "",
        link: "!h-auto !px-0 !shadow-none !border-0 text-[var(--ink)] underline-offset-4 hover:underline hover:text-[var(--accent)]",
      },
      size: {
        default: "",
        sm: "ui-btn--sm",
        lg: "ui-btn--lg",
        icon: "ui-btn--sm ui-icon !h-11 !w-11",
        "icon-sm": "ui-btn--sm ui-icon",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ComponentProps<"button">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
  /** Shows a 16px spinner in place of the children; keeps the same box. */
  loading?: boolean
  leftIcon?: React.ReactNode
  rightIcon?: React.ReactNode
  fullWidth?: boolean
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  leftIcon,
  rightIcon,
  fullWidth = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button"

  return (
    <Comp
      data-slot="button"
      aria-busy={loading || undefined}
      disabled={asChild ? undefined : Boolean(disabled) || loading}
      className={cn(
        buttonVariants({ variant, size }),
        fullWidth && "w-full",
        className
      )}
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {!loading && leftIcon}
          {!loading && children}
          {!loading && rightIcon}
        </>
      )}
    </Comp>
  )
}

export { Button, buttonVariants }
