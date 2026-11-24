import React from "react";

/**
 * Ambient Typography Background
 * ─────────────────────────────────────────────────────────────────────────
 * A decorative, non-interactive texture of scattered characters that sits
 * behind the public marketing pages. It is the lowest layer in the page's
 * stacking context: page plane → this layer → content.
 *
 * Design constraints this file deliberately respects:
 *
 *  • Deterministic, not random at runtime. The layout is generated once at
 *    module scope from a fixed seed, so the server and the client produce
 *    byte-identical markup. No `Math.random()`, no `useEffect` regeneration,
 *    no hydration mismatch, and no work on re-render.
 *  • Server component. No hooks, no state, no client bundle.
 *  • Static CSS only. Nothing animates, so `prefers-reduced-motion` is
 *    satisfied by construction.
 *  • ~160 spans total, positioned with percentage coordinates so the layer
 *    covers the full page height without measuring the viewport.
 *
 * The visual weight (opacity, size, colour) lives in `globals.css` under
 * `.mavly-ambient-*` so the palette stays in one place.
 */

/** Glyph pool: uppercase, lowercase, digits, maths, and a few set symbols. */
const GLYPH_POOL = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."0123456789",
  ..."+\u2212\u00d7\u00f7=%",
  ..."\u2211\u2206\u03c0\u221e\u222b\u221a",
];

/**
 * mulberry32 — a tiny, fast, well-distributed 32-bit PRNG.
 *
 * Chosen over `Math.random()` precisely because it is seedable: the same seed
 * always yields the same sequence, which is what keeps SSR and hydration in
 * agreement.
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface AmbientGlyph {
  id: number;
  char: string;
  /** Percentage across the layer. */
  x: number;
  /** Percentage down the layer. */
  y: number;
  /** Font size in rem, before the mobile scale factor. */
  size: number;
  opacity: number;
  /** Slight rotation so the texture never reads as a typeset grid. */
  rotate: number;
  weight: number;
  /** Hidden on narrow viewports to cut density on phones. */
  hideOnMobile: boolean;
}

/**
 * Builds the glyph field once.
 *
 * Placement uses a jittered grid rather than free random coordinates: a pure
 * random scatter clumps and leaves holes, while a plain grid produces visible
 * rows. Jittering inside each cell gives even coverage with no readable
 * pattern. Cells are dropped at random so the spacing stays generous.
 */
function buildGlyphField(): AmbientGlyph[] {
  const rand = mulberry32(0x5a17c0de);

  const COLUMNS = 14;
  const ROWS = 40;
  const KEEP_RATE = 0.5;

  const glyphs: AmbientGlyph[] = [];
  let id = 0;

  for (let row = 0; row < ROWS; row += 1) {
    for (let col = 0; col < COLUMNS; col += 1) {
      if (rand() > KEEP_RATE) continue;

      // Jitter inside the cell, never across its boundary — this is what
      // prevents both clumping and visible alignment.
      const jitterX = 0.18 + rand() * 0.64;
      const jitterY = 0.18 + rand() * 0.64;

      const x = ((col + jitterX) / COLUMNS) * 100;
      const y = ((row + jitterY) / ROWS) * 100;

      // Most glyphs are small and quiet; a minority are larger to create
      // depth. The distribution is deliberately skewed, not uniform.
      const isLarge = rand() < 0.12;
      const size = isLarge ? 2.1 + rand() * 1.1 : 0.85 + rand() * 1.05;

      // Larger glyphs sit slightly fainter so they read as depth, not noise.
      const opacity = isLarge ? 0.03 + rand() * 0.014 : 0.032 + rand() * 0.024;

      glyphs.push({
        id,
        char: GLYPH_POOL[Math.floor(rand() * GLYPH_POOL.length)],
        x,
        y,
        size,
        opacity,
        rotate: (rand() - 0.5) * 16,
        weight: rand() < 0.55 ? 300 : rand() < 0.85 ? 400 : 500,
        hideOnMobile: rand() < 0.38,
      });

      id += 1;
    }
  }

  return glyphs;
}

/** Generated once per process — never inside render. */
const GLYPHS = buildGlyphField();

export function AmbientTypographyBackground() {
  return (
    <div className="mavly-ambient-layer" aria-hidden="true" data-ambient-layer="">
      {GLYPHS.map((glyph) => (
        <span
          key={glyph.id}
          className="mavly-ambient-glyph"
          data-ambient-mobile={glyph.hideOnMobile ? "hide" : undefined}
          style={
            {
              left: `${glyph.x}%`,
              top: `${glyph.y}%`,
              fontWeight: glyph.weight,
              "--ambient-size": `${glyph.size}rem`,
              "--ambient-opacity": glyph.opacity,
              "--ambient-rotate": `${glyph.rotate}deg`,
            } as React.CSSProperties
          }
        >
          {glyph.char}
        </span>
      ))}
    </div>
  );
}

export default AmbientTypographyBackground;
