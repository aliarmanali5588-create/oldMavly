import Image from "next/image";
import { cn } from "@/lib/utils";

export const MAVLY_WORDMARK_SRC = "/mavly_wordmark_light.png";

export type MavlyLogoSize = "xs" | "sm" | "nav" | "lg";

const SIZE_CLASSES: Record<MavlyLogoSize, string> = {
  xs: "h-5 w-10",
  sm: "h-7 w-14",
  nav: "h-8 w-16 sm:h-9 sm:w-[72px]",
  lg: "h-12 w-24",
};

const DARK_SURFACE_PADDING: Record<MavlyLogoSize, string> = {
  xs: "px-2 py-0.5",
  sm: "px-2.5 py-0.5",
  nav: "px-3 py-0.5",
  lg: "px-4 py-1",
};

export interface MavlyLogoProps {
  size?: MavlyLogoSize;
  /** Use "dark" when placed over a dark photo/hero backdrop so the wordmark keeps crisp contrast. */
  surface?: "light" | "dark";
  alt?: string;
  priority?: boolean;
  className?: string;
  imageClassName?: string;
}

/**
 * Official Mavly main wordmark (`2000x1000`, 2:1 aspect ratio).
 * Preserves aspect ratio without stretching or cropping.
 */
export function MavlyLogo({
  size = "nav",
  surface = "light",
  alt = "Mavly",
  priority = false,
  className,
  imageClassName,
}: MavlyLogoProps) {
  const image = (
    <Image
      src={MAVLY_WORDMARK_SRC}
      alt={alt}
      width={2000}
      height={1000}
      unoptimized
      priority={priority}
      className={cn(
        "block shrink-0 select-none object-contain",
        SIZE_CLASSES[size],
        imageClassName,
      )}
    />
  );

  if (surface === "dark") {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-full bg-white/95 shadow-xs ring-1 ring-black/[0.06]",
          DARK_SURFACE_PADDING[size],
          className,
        )}
      >
        {image}
      </span>
    );
  }

  return (
    <span className={cn("inline-flex shrink-0 items-center", className)}>
      {image}
    </span>
  );
}
