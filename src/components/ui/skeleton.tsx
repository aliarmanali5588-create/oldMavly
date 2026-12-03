import { cn } from "@/lib/utils"

/**
 * Loading placeholder.
 *
 * A hairline surface with an optional restrained shimmer sweep. The shimmer is
 * disabled automatically under `prefers-reduced-motion: reduce` (see
 * `.mavly-skeleton` in globals.css), so the element degrades to a calm pulse.
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("mavly-skeleton rounded-lg bg-muted", className)}
      {...props}
    />
  )
}

export { Skeleton }