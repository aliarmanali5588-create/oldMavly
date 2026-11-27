/**
 * Deterministic design compiler.
 *
 * Turns a resolved target + recipe into a modality-specific design
 * specification. PURE: no model call, no I/O, no randomness. The same inputs
 * always compile to the same contract, which is what keeps a project's design
 * direction stable across retries, resumes and incremental edits.
 */

import {
  DESIGN_CONTRACT_VERSION,
  resolveDesignTarget,
  type AndroidAppDesign,
  type DesignContract,
  type DesignIntent,
  type DesignTarget,
  type Immersive3DWebDesign,
  type StandardWebDesign,
} from "./contract";
import { detectCategory, selectRecipe, type DesignRecipe } from "./recipes";

const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi", "dv"]);

export interface CompileDesignInput {
  prompt: string;
  projectType: "website" | "android";
  generationMode: "standard" | "3d";
  /** User-stated language/locale, when the intent layer resolved one. */
  languageCode?: string | null;
  /** Explicit brand/visual preferences the user stated. */
  explicitPreferences?: readonly string[];
  /** Requirements the intent layer extracted. */
  requirements?: readonly string[];
}

function compileStandardWeb(recipe: DesignRecipe, intent: DesignIntent): StandardWebDesign {
  const rtl = intent.locale.direction === "rtl";
  return {
    kind: "STANDARD_WEB",
    tokens: {
      color: {
        "--background": "surface base from recipe color characteristics",
        "--foreground": "high-contrast ink",
        "--primary": "recipe accent",
        "--muted": "neutral surface step",
        "--border": "subtle divider",
      },
      typography: {
        "--font-display": recipe.typography,
        "--font-body": "readable body face with system fallback",
        "--text-scale": "fluid clamp scale, never below 16px body",
      },
      spacing: { "--space-unit": "8px", "--section-y": "clamp(3rem, 6vw, 6rem)" },
      radius: "consistent radius scale, one system",
      elevation: "at most two shadow levels",
      containerWidth: "72rem content, 90rem full-bleed sections",
    },
    layout: {
      hero: recipe.layoutComposition[0],
      sections: recipe.layoutComposition.slice(1),
      navigation: rtl ? "RTL-aware nav order with mirrored chevrons" : "LTR primary nav with clear active state",
      footer: "contact, navigation repeat, legal",
      responsive: [
        ...recipe.responsive,
        rtl ? "logical properties (margin-inline) so RTL mirrors correctly" : "logical properties for future RTL safety",
      ],
    },
    components: recipe.componentPatterns,
    interactions: [recipe.interactionStyle, recipe.motion],
  };
}

function compile3DWeb(recipe: DesignRecipe, intent: DesignIntent): Immersive3DWebDesign {
  return {
    kind: "IMMERSIVE_3D_WEB",
    scene: {
      purpose: `${intent.category} experience that presents ${recipe.visualDirection}`,
      subject: "category-appropriate hero subject, never a universal placeholder",
      hierarchy: ["hero subject", "supporting environment", "UI overlay", "fallback content"],
      environment: "controlled studio environment matching recipe color characteristics",
    },
    camera: { position: "framed to the subject's real proportions", behavior: "bounded orbit with damped easing" },
    lighting: ["key light defining form", "fill preserving shadow detail", "rim separating subject from background"],
    materials: ["physically plausible finish for the category", "reused material instances"],
    motion: ["entrance choreography", "scroll-linked reveal where it serves the story", "reduced-motion static equivalent"],
    interaction: ["pointer orbit", "touch drag", "keyboard-operable alternative"],
    responsive: ["mobile lower-detail path", "camera reframes per aspect ratio"],
    performance: [...recipe.performance, "lazy-load the scene", "cap device pixel ratio", "dispose GPU resources on unmount"],
    fallback: ["static hero image when WebGL is unavailable", "all content and navigation remain usable"],
  };
}

function compileAndroid(recipe: DesignRecipe, intent: DesignIntent): AndroidAppDesign {
  return {
    kind: "ANDROID_APP",
    theme: {
      colorTokens: ["primary", "onPrimary", "surface", "onSurface", "surfaceVariant", "error", "outline"],
      typography: ["displaySmall", "titleLarge", "bodyLarge", "labelMedium"],
      spacing: ["4dp", "8dp", "16dp", "24dp", "32dp"],
      shapes: ["small 8dp", "medium 12dp", "large 16dp"],
    },
    navigation: {
      architecture: "single-activity Compose navigation with typed destinations",
      topLevel: ["home", "primary task", "profile or settings"],
    },
    screens: ["home", "primary task", "detail", "settings"],
    components: ["top app bar", "card list", "form fields", "dialogs", "bottom sheet", "empty state", "loading state"],
    states: ["loading", "empty", "error with retry", "success"],
    accessibility: ["48dp touch targets", "content descriptions", "semantic headings", "text scaling support"],
    adaptive: ["phone and tablet layouts", "configuration-change survival", "system bar insets"],
  };
}

/** Compile the ONE design contract that owns this request. */
export function compileDesignContract(input: CompileDesignInput): DesignContract {
  const target: DesignTarget = resolveDesignTarget({
    projectType: input.projectType,
    generationMode: input.generationMode,
  });
  const category = detectCategory(input.prompt);
  const languageCode = (input.languageCode ?? "en").toLowerCase().split(/[-_]/)[0];
  const intent: DesignIntent = {
    category,
    audience: "the request's stated audience, otherwise general visitors",
    brandTone: ["professional", "coherent"],
    requirements: [...(input.requirements ?? [])],
    explicitPreferences: [...(input.explicitPreferences ?? [])],
    locale: { code: languageCode, direction: RTL_LANGUAGES.has(languageCode) ? "rtl" : "ltr" },
    accessibility: ["WCAG AA contrast", "keyboard operable", "reduced-motion respected"],
    performance: ["no blocking assets", "lazy below-fold media"],
  };
  const recipe = selectRecipe(intent);
  const design =
    target === "ANDROID_APP" ? compileAndroid(recipe, intent)
    : target === "IMMERSIVE_3D_WEB" ? compile3DWeb(recipe, intent)
    : compileStandardWeb(recipe, intent);

  return {
    version: DESIGN_CONTRACT_VERSION,
    target,
    intent,
    recipeId: recipe.id,
    design,
    verification: [
      "design tokens compiled and applied consistently",
      "semantic structure and heading order valid",
      "responsive/adaptive breakpoints behave",
      "accessible controls with visible focus",
      "no fabricated backend functionality",
    ],
    // Stable: category + recipe + target only. Retries and edits keep it.
    stabilityKey: `${target}:${recipe.id}:v${DESIGN_CONTRACT_VERSION}`,
  };
}
