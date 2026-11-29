/**
 * ═══ IMAGE GENERATION — THE VALUES BOTH HALVES MUST AGREE ON ══════════════
 *
 * Pure data, no `process.env`, no provider client: the browser imports this to
 * render the form and the server imports it to validate a request. One list
 * means the UI cannot offer a value the server refuses, and the server cannot
 * accept one the UI never shows.
 *
 * ⚠️ THESE ARE THE LOCKED MODEL'S ACCEPTED VALUES, NOT A WISH LIST. They come
 * from OpenRouter's endpoint record for
 * `black-forest-labs/flux-3-image-klein`
 * (`GET /api/v1/images/models/black-forest-labs/flux-3-image-klein/endpoints`,
 * checked 2026-11-29):
 *
 *   resolution     "768" | "1K" | "1.5K" | "2K" | "4K"
 *   aspect_ratio   21:9, 2:1, 16:9, 3:2, 7:5, 4:3, 5:4, 1:1, 4:5, 3:4, 5:7,
 *                  2:3, 9:16, 1:2, 9:21, auto
 *   output_format  "jpeg" | "png"
 *   n              1..1  (exactly one image per call)
 *   input_references 0..10 (Mavly has no upload path, so never sent)
 *
 * Re-check the record before widening any of these — an unsupported value is a
 * provider 400, not a silent fallback.
 */

export const IMAGE_ASPECT_RATIOS = [
  "21:9",
  "2:1",
  "16:9",
  "3:2",
  "7:5",
  "4:3",
  "5:4",
  "1:1",
  "4:5",
  "3:4",
  "5:7",
  "2:3",
  "9:16",
  "1:2",
  "9:21",
  "auto",
] as const;

export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

export const IMAGE_OUTPUT_FORMATS = ["png", "jpeg"] as const;

export type ImageOutputFormat = (typeof IMAGE_OUTPUT_FORMATS)[number];

/**
 * Normalized resolution tiers. The provider derives concrete pixel dimensions
 * per provider from these — Mavly never invents a width/height pair.
 */
export const IMAGE_RESOLUTIONS = ["768", "1K", "1.5K", "2K", "4K"] as const;

export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];

/**
 * 1K is the default: it is the tier that keeps a hero image inside the
 * standalone route's delivery cap while still looking like a real photograph.
 * Any tier may be requested per asset when the plan justifies it.
 */
export const DEFAULT_IMAGE_RESOLUTION: ImageResolution = "1K";

/**
 * The endpoint accepts exactly one image per request (`n` 1..1), which is also
 * what every planned asset needs: its own prompt, ratio, resolution, durable
 * row and cost.
 */
export const IMAGE_MAX_PER_REQUEST = 1;

/** Kept short on purpose: an image prompt is a brief, not a source file. */
export const IMAGE_PROMPT_MAX_LENGTH = 2_000;

export function isImageAspectRatio(value: unknown): value is ImageAspectRatio {
  return typeof value === "string" && (IMAGE_ASPECT_RATIOS as readonly string[]).includes(value);
}

export function isImageOutputFormat(value: unknown): value is ImageOutputFormat {
  return typeof value === "string" && (IMAGE_OUTPUT_FORMATS as readonly string[]).includes(value);
}

export function isImageResolution(value: unknown): value is ImageResolution {
  return typeof value === "string" && (IMAGE_RESOLUTIONS as readonly string[]).includes(value);
}

/** The file extension a downloaded image should carry. */
export function imageExtensionFor(format: ImageOutputFormat): string {
  return format === "jpeg" ? "jpg" : "png";
}
