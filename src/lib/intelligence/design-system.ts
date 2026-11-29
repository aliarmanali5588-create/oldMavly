/**
 * ═══ DESIGN SYSTEM INTELLIGENCE — THE PROJECT'S VISUAL IDENTITY ══════════════
 *
 * The Frontend Coder's problem is not "what does a button look like". It is "what
 * does a button look like IN THIS PROJECT". Without this, every UI change
 * re-invents the palette and the result drifts.
 *
 * ═══⚠️ EXTRACTED FROM SOURCE, NEVER INVENTED ═════════════════════════════════
 *
 * Every value here is read out of a real file: a CSS custom property, a Tailwind
 * theme key, a font declaration. A value this module cannot find is ABSENT, not
 * defaulted. A plausible-looking default palette would be the worst possible
 * output — it would look authoritative and be wrong for every project.
 *
 * ═══⚠️ `extracted` AND `inferred` ARE DIFFERENT FACTS ════════════════════════
 *
 * `extracted` means the literal string was found in a file. `inferred` means a
 * convention was derived (e.g. "this project uses a 4px spacing scale because the
 * values are all multiples of 4"). An inferred fact is labelled and must never be
 * presented to an agent as though it were read from source.
 *
 * Pure: no I/O, no network, no model.
 */

import type { ProjectInventory } from "./project-inventory";

export const DESIGN_SYSTEM_VERSION = 1 as const;

export const DESIGN_FACT_KINDS = ["extracted", "inferred"] as const;
export type DesignFactKind = (typeof DESIGN_FACT_KINDS)[number];

export interface DesignFact {
  /** `color.primary`, `spacing.4`, `font.sans`, `radius.lg`. */
  key: string;
  value: string;
  /** File the value came from. */
  sourceFile: string;
  kind: DesignFactKind;
  /** For an inferred fact, the rule that produced it. */
  inferenceBasis: string | null;
}

export interface DesignSystemSnapshot {
  schemaVersion: typeof DESIGN_SYSTEM_VERSION;
  projectId: string;
  inventoryVersion: string;
  colors: DesignFact[];
  fonts: DesignFact[];
  spacing: DesignFact[];
  radii: DesignFact[];
  breakpoints: DesignFact[];
  /** True when a Tailwind config or a theme file was found. */
  hasThemeSource: boolean;
  /** Files the facts were extracted from. */
  sourceFiles: string[];
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CSS CUSTOM PROPERTIES
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THE VALUE IS CAPPED AT 120 CHARACTERS. A CSS custom property can hold a
 * whole gradient or a multi-stop shadow; pasting that into a prompt is noise, and
 * the first 120 characters is enough for an agent to reproduce the intent.
 */
const CSS_VARIABLE = /(--[a-z0-9-]+)\s*:\s*([^;{}]{1,120});/gi;

function classifyVariable(name: string): "color" | "font" | "spacing" | "radius" | "other" {
  const lowered = name.toLowerCase();
  if (/(color|colour|bg|background|foreground|primary|secondary|accent|muted|border|ring|destructive|success|warning)/.test(lowered)) {
    return "color";
  }
  if (/(font|typeface|family)/.test(lowered)) return "font";
  if (/(radius|rounded)/.test(lowered)) return "radius";
  if (/(space|spacing|gap|padding|margin)/.test(lowered)) return "spacing";
  return "other";
}

/* ═══════════════════════════════════════════════════════════════════════════
 * TAILWIND THEME
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Tailwind's config is JavaScript, so this reads the `theme.extend` object by
 * pattern rather than by evaluation.
 *
 * ⚠️ IT DOES NOT `eval` OR `require` THE CONFIG. A config is executable code from
 * the project, and the brief treats project source as untrusted. Running it to
 * read a colour would be a remote-code-execution path dressed up as analysis.
 */
function extractTailwindFacts(
  content: string,
  sourceFile: string,
): { colors: DesignFact[]; fonts: DesignFact[]; spacing: DesignFact[]; radii: DesignFact[]; breakpoints: DesignFact[] } {
  const colors: DesignFact[] = [];
  const fonts: DesignFact[] = [];
  const spacing: DesignFact[] = [];
  const radii: DesignFact[] = [];
  const breakpoints: DesignFact[] = [];

  const block = (key: string): string | null => {
    const pattern = new RegExp(`${key}\\s*:\\s*\\{`, "i");
    const match = pattern.exec(content);
    if (!match) return null;
    let depth = 0;
    for (let index = match.index + match[0].length - 1; index < content.length; index += 1) {
      if (content[index] === "{") depth += 1;
      else if (content[index] === "}") {
        depth -= 1;
        if (depth === 0) return content.slice(match.index + match[0].length, index);
      }
    }
    return null;
  };

  const entries = (body: string): { key: string; value: string }[] => {
    const out: { key: string; value: string }[] = [];
    const pattern = /["']?([a-zA-Z0-9_-]+)["']?\s*:\s*["']([^"']{1,120})["']/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(body)) !== null) {
      out.push({ key: match[1]!, value: match[2]! });
    }
    return out;
  };

  const colorBlock = block("colors");
  if (colorBlock) {
    for (const { key, value } of entries(colorBlock)) {
      colors.push({ key: `color.${key}`, value, sourceFile, kind: "extracted", inferenceBasis: null });
    }
  }

  const fontBlock = block("fontFamily");
  if (fontBlock) {
    for (const { key, value } of entries(fontBlock)) {
      fonts.push({ key: `font.${key}`, value, sourceFile, kind: "extracted", inferenceBasis: null });
    }
  }

  const spacingBlock = block("spacing");
  if (spacingBlock) {
    for (const { key, value } of entries(spacingBlock)) {
      spacing.push({ key: `spacing.${key}`, value, sourceFile, kind: "extracted", inferenceBasis: null });
    }
  }

  const radiusBlock = block("borderRadius");
  if (radiusBlock) {
    for (const { key, value } of entries(radiusBlock)) {
      radii.push({ key: `radius.${key}`, value, sourceFile, kind: "extracted", inferenceBasis: null });
    }
  }

  const screensBlock = block("screens");
  if (screensBlock) {
    for (const { key, value } of entries(screensBlock)) {
      breakpoints.push({ key: `breakpoint.${key}`, value, sourceFile, kind: "extracted", inferenceBasis: null });
    }
  }

  return { colors, fonts, spacing, radii, breakpoints };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * INFERENCE
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Infer a spacing scale from the values that were actually found.
 *
 * ⚠️ THIS IS THE ONLY INFERENCE IN THE MODULE, AND IT IS DELIBERATELY WEAK. It
 * reports the greatest common divisor of the numeric spacing values, and only
 * when at least three values agree on it. Two values agreeing on 4 is a
 * coincidence; three is a scale. The result is labelled `inferred` with the
 * basis stated so nobody mistakes it for a read value.
 */
function inferSpacingScale(spacing: readonly DesignFact[]): DesignFact | null {
  const numbers: number[] = [];
  for (const fact of spacing) {
    const match = /^(\d+(?:\.\d+)?)(px|rem|em)$/.exec(fact.value.trim());
    if (!match) continue;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    // Normalise rem/em to a 16px base so a mixed scale still compares.
    numbers.push(match[2] === "px" ? amount : amount * 16);
  }
  if (numbers.length < 3) return null;

  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  let divisor = numbers[0]!;
  for (const value of numbers.slice(1)) divisor = gcd(divisor, value);
  if (!Number.isFinite(divisor) || divisor < 1 || divisor > 16) return null;

  const agreeing = numbers.filter((value) => value % divisor === 0).length;
  if (agreeing < 3) return null;

  return {
    key: "spacing.scale",
    value: `${divisor}px`,
    sourceFile: spacing[0]!.sourceFile,
    kind: "inferred",
    inferenceBasis: `greatest common divisor of ${agreeing} extracted spacing values`,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * SNAPSHOT
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface DesignSystemInput {
  inventory: ProjectInventory;
  files: readonly { path: string; content: string }[];
}

export function buildDesignSystemSnapshot(input: DesignSystemInput): DesignSystemSnapshot {
  const notes: string[] = [];
  const contentByPath = new Map(input.files.map((file) => [file.path, file.content]));

  const colors: DesignFact[] = [];
  const fonts: DesignFact[] = [];
  const spacing: DesignFact[] = [];
  const radii: DesignFact[] = [];
  const breakpoints: DesignFact[] = [];
  const sourceFiles: string[] = [];

  const candidates = input.inventory.files.filter(
    (file) =>
      file.role === "style" ||
      file.role === "config" ||
      /(^|\/)(globals?|theme|tokens?|variables)\.(css|scss|ts|js)$/i.test(file.path),
  );

  for (const file of candidates) {
    const content = contentByPath.get(file.path);
    if (content === undefined) continue;

    let contributed = false;

    CSS_VARIABLE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CSS_VARIABLE.exec(content)) !== null) {
      const name = match[1]!;
      const value = match[2]!.trim();
      if (!value) continue;
      const kind = classifyVariable(name);
      const fact: DesignFact = {
        key: name.replace(/^--/, ""),
        value,
        sourceFile: file.path,
        kind: "extracted",
        inferenceBasis: null,
      };
      if (kind === "color") colors.push(fact);
      else if (kind === "font") fonts.push(fact);
      else if (kind === "radius") radii.push(fact);
      else if (kind === "spacing") spacing.push(fact);
      else continue;
      contributed = true;
    }

    if (/tailwind\.config\./i.test(file.path)) {
      const tailwind = extractTailwindFacts(content, file.path);
      colors.push(...tailwind.colors);
      fonts.push(...tailwind.fonts);
      spacing.push(...tailwind.spacing);
      radii.push(...tailwind.radii);
      breakpoints.push(...tailwind.breakpoints);
      if (tailwind.colors.length + tailwind.fonts.length + tailwind.spacing.length > 0) {
        contributed = true;
      }
    }

    if (contributed) sourceFiles.push(file.path);
  }

  const inferredScale = inferSpacingScale(spacing);
  if (inferredScale) spacing.push(inferredScale);

  const dedupe = (facts: DesignFact[]): DesignFact[] => {
    const seen = new Map<string, DesignFact>();
    for (const fact of facts) {
      if (!seen.has(fact.key)) seen.set(fact.key, fact);
    }
    return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
  };

  const hasThemeSource = sourceFiles.length > 0;
  if (!hasThemeSource) {
    /**
     * ⚠️ THIS NOTE IS THE HONEST ANSWER FOR A PROJECT WITH NO THEME. It is not a
     * failure to report: a project may genuinely define its look inline. What
     * would be a failure is inventing a palette so the field is not empty.
     */
    notes.push("no_theme_source_found");
  }
  if (inferredScale) notes.push("spacing_scale_inferred");

  return {
    schemaVersion: DESIGN_SYSTEM_VERSION,
    projectId: input.inventory.projectId,
    inventoryVersion: input.inventory.inventoryVersion,
    colors: dedupe(colors),
    fonts: dedupe(fonts),
    spacing: dedupe(spacing),
    radii: dedupe(radii),
    breakpoints: dedupe(breakpoints),
    hasThemeSource,
    sourceFiles: [...new Set(sourceFiles)].sort(),
    notes,
  };
}

/** Only the facts that were read from source, never the inferred ones. */
export function extractedFacts(snapshot: DesignSystemSnapshot): DesignFact[] {
  return [
    ...snapshot.colors,
    ...snapshot.fonts,
    ...snapshot.spacing,
    ...snapshot.radii,
    ...snapshot.breakpoints,
  ].filter((fact) => fact.kind === "extracted");
}

/**
 * A compact block for a Frontend Coder prompt.
 *
 * ⚠️ INFERRED FACTS ARE MARKED IN THE TEXT ITSELF. A model reading a bare list
 * cannot tell which values were read from source and which were guessed, and
 * would treat both as equally binding.
 */
export function renderDesignSystem(snapshot: DesignSystemSnapshot, maxFacts = 40): string {
  if (!snapshot.hasThemeSource) return "";

  const lines: string[] = ["PROJECT DESIGN SYSTEM — extracted from this project's own files."];
  const groups: [string, DesignFact[]][] = [
    ["Colors", snapshot.colors],
    ["Fonts", snapshot.fonts],
    ["Spacing", snapshot.spacing],
    ["Radii", snapshot.radii],
    ["Breakpoints", snapshot.breakpoints],
  ];

  let used = 0;
  for (const [label, facts] of groups) {
    if (facts.length === 0) continue;
    const shown = facts.slice(0, Math.max(1, maxFacts - used));
    if (shown.length === 0) break;
    used += shown.length;
    lines.push(`${label}:`);
    for (const fact of shown) {
      const marker = fact.kind === "inferred" ? ` (INFERRED: ${fact.inferenceBasis})` : "";
      lines.push(`  ${fact.key} = ${fact.value}${marker}`);
    }
    if (used >= maxFacts) break;
  }

  lines.push("Follow these values. Do not introduce a new palette or scale.");
  return lines.join("\n");
}
