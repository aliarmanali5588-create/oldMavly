/**
 * ═══ ONE DESIGN SYSTEM, NOT TWENTY INDEPENDENT OPINIONS ═════════════════════
 *
 * A real site is written by 3–5 independent provider calls. Each one sees the
 * plan and its own files, not its siblings' output. The result is predictable and
 * it is the most visible quality gap between a generated site and a hand-built
 * one: five different spacing scales, four greys, three radii, and headings that
 * do not share a type scale.
 *
 * This module is the fix, and it is deliberately the cheapest possible one. It
 * does not ask the model to be more consistent — models are not reliably
 * consistent across independent calls. It hands every batch the SAME token layer,
 * authored here on the server, and tells the model to use it.
 *
 * ⚠️ IT IS A CONTRACT, NOT A THEME. The tokens are neutral and structural
 * (spacing, type scale, radius, elevation, semantic colour). The model still
 * decides the palette and the look; it just stops inventing a new scale for every
 * file.
 *
 * Pure and dependency-free so it can be unit-tested and imported anywhere.
 */

export interface DesignTokens {
  /** The CSS custom properties, ready to paste into `app/globals.css`. */
  css: string;
  /** The instruction block appended to every batch prompt. */
  promptBlock: string;
}

/**
 * A 4-px spacing scale, a modular type scale, and semantic colour slots.
 *
 * ⚠️ THE VALUES ARE DELIBERATELY CONVENTIONAL. Unusual tokens would be ignored by
 * a model that already knows Tailwind's defaults; matching the conventions it was
 * trained on is what makes the instruction actually followed.
 */
export function designTokens(): DesignTokens {
  const css = `:root {
  /* Spacing — a 4px scale. Use these, never an arbitrary pixel value. */
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --space-12: 3rem;
  --space-16: 4rem;
  --space-24: 6rem;

  /* Type — one modular scale, 1.25 ratio. */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.125rem;
  --text-xl: 1.25rem;
  --text-2xl: 1.5rem;
  --text-3xl: 1.875rem;
  --text-4xl: 2.25rem;
  --text-5xl: 3rem;

  /* Radius */
  --radius-sm: 0.375rem;
  --radius-md: 0.5rem;
  --radius-lg: 0.75rem;
  --radius-xl: 1rem;
  --radius-full: 9999px;

  /* Elevation */
  --shadow-sm: 0 1px 2px rgb(0 0 0 / 0.06);
  --shadow-md: 0 4px 12px rgb(0 0 0 / 0.08);
  --shadow-lg: 0 12px 32px rgb(0 0 0 / 0.12);

  /* Semantic colour slots — the model fills these, components reference them. */
  --color-bg: #ffffff;
  --color-surface: #f7f7f8;
  --color-border: #e5e5e8;
  --color-text: #16161a;
  --color-muted: #6b6b73;
  --color-accent: #16161a;
  --color-accent-text: #ffffff;

  /* Layout */
  --container: 72rem;
  --container-narrow: 48rem;
}`;

  const promptBlock = `Design system (server-provided — use it, do not invent a second one):
- Every file you write belongs to ONE site. Use the tokens below for spacing, type size, radius, elevation and colour. Do not introduce a new spacing scale, a second grey palette, or an unrelated radius.
- Put these custom properties in app/globals.css once (they are already there if the file exists — extend it, never replace it):
${css}
- Reference the tokens (var(--space-4), var(--text-2xl), var(--color-muted)) or the equivalent Tailwind class. Never write a raw pixel value for spacing or font size.
- Use --container for the page's max width and centre it; do not set a different max width per section.
- Headings: h1 → --text-4xl or --text-5xl, h2 → --text-3xl, h3 → --text-xl. Body copy → --text-base with --color-muted for secondary text.
- Buttons, cards and inputs share --radius-md; only pills use --radius-full.
- If you change a colour, change the semantic token in app/globals.css. Never hard-code a hex value in a component.`;

  return { css, promptBlock };
}

/**
 * Whether a project's stylesheet already carries the token layer.
 *
 * The tokens are injected once. Re-injecting them on every batch would duplicate
 * the block and, worse, overwrite a palette the model legitimately customised.
 */
export function hasDesignTokens(css: string): boolean {
  return css.includes("--space-4") && css.includes("--color-accent");
}

/**
 * Merge the token layer into an existing stylesheet.
 *
 * ⚠️ IT NEVER REPLACES THE FILE. An existing stylesheet may already hold the
 * project's real rules; the tokens are prepended once and everything else is left
 * exactly as the model wrote it.
 */
export function withDesignTokens(css: string): string {
  if (hasDesignTokens(css)) return css;
  const { css: tokens } = designTokens();
  return css.trim().length === 0 ? tokens : `${tokens}\n\n${css}`;
}
