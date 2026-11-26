/**
 * ═══ WEBSITE CHANGE CLASSIFICATION AND SCOPE ENFORCEMENT ════════════════════
 *
 * The model chooses WHAT to build. This module decides whether the plan is
 * allowed to leave the project's approved scope. It is the backend-level guard,
 * not a prompt suggestion:
 *
 *   · `.mavly/**` is server-owned and can never be written or deleted by a model;
 *   · a simple edit cannot rewrite half the project;
 *   · a deletion must be requested, not incidental;
 *   · core entry points, API routes and auth/session code are protected from a
 *     silent removal;
 *   · a genuinely broad change needs the user to ask for it.
 *
 * It is PURE and has no Supabase/provider import, so it can run before anything
 * is persisted and a unit test can prove it without a database.
 *
 * ⚠️ Android generation does not use this module. Its source contract and path
 * policy are separate and must stay unchanged.
 */

import { isAgentControlPath } from "./rules";

export type ChangeClass = "simple" | "medium" | "major";

/**
 * ═══ WHAT KIND OF CHANGE WAS ASKED FOR ═════════════════════════════════════
 *
 * `ChangeClass` is the coarse vocabulary the prompts, the work log and the scope
 * caps already share. `ChangeScope` is the smaller-grained answer the editing
 * engine needs:
 *
 *   visual     — copy, colour, spacing, typography, one small style fix;
 *   component  — one component or section added or reworked;
 *   multi_file — a change that only works if several files move together
 *                (a page plus its navigation, an API contract plus its caller,
 *                a shared component plus its dependent pages);
 *   full       — a new project, or a genuinely broad restructure.
 *
 * ⚠️ IT IS DERIVED FROM THE REQUEST, NOT FROM THE PROJECT'S SIZE. A mature
 * 40-file project must still be able to change one button; file count alone used
 * to force every edit of a large project into a full-project change.
 */
export type ChangeScope = "visual" | "component" | "multi_file" | "full";

export interface ChangeClassificationInput {
  mode: "create" | "update";
  prompt: string;
  /**
   * Files outside `.mavly` that the project already has. It is reported for
   * diagnostics and is deliberately NOT a classification input: it cannot make a
   * small edit large.
   */
  existingFileCount: number;
}

export interface ChangeScopeClassification {
  scope: ChangeScope;
  changeClass: ChangeClass;
  /**
   * How sure the deterministic classifier is. `low` means the request named no
   * recognisable target at all, so the caller must BROADEN its file selection
   * rather than act on a narrow guess.
   */
  confidence: "high" | "low";
  /** One human-readable sentence: why this scope was chosen. */
  reason: string;
  /** Deterministic reasons, so a classification can be explained and tested. */
  signals: string[];
}

/**
 * ═══ SCOPE VOCABULARY ════════════════════════════════════════════════════════
 *
 * ⚠️ A FEATURE WORD IS NOT A SIZE. "change the login button color" used to match
 * `login` in the old MAJOR_TERMS list and become a FULL PROJECT generation: one
 * button, eighty files of scope. Feature nouns are now their own list and only
 * mean "large" when the request INTRODUCES them ("add login"), which is when the
 * work really is broad (routes, session handling, a data model).
 */

/** Replacing the project's structure, when it targets the project rather than one element. */
const RESTRUCTURE_TERMS = [
  "redesign",
  "rebrand",
  "overhaul",
  "rewrite",
  "re-architect",
  "rearchitect",
  "restructure",
  "migrate",
  "migration",
  "new architecture",
  "from scratch",
  "start over",
  "rebuild",
] as const;

/** Feature nouns: broad only when introduced, never as a passing mention. */
const FEATURE_TERMS = [
  "authentication",
  "auth",
  "login",
  "log in",
  "signup",
  "sign up",
  "register",
  "oauth",
  "database",
  "postgres",
  "supabase",
  "payment",
  "razorpay",
  "stripe",
  "checkout",
  "admin dashboard",
  "roles",
  "permissions",
  "multi-tenant",
  "multi tenant",
] as const;

/** Verbs that turn a feature noun into a feature-sized change. */
const INTRODUCTION_PATTERN =
  /\b(?:add|adds|adding|create|creates|creating|introduce|introducing|implement|implementing|integrate|integrating|set\s+up|setup|enable|enabling|connect|connecting|wire|wiring|hook\s+up|support|build|building|jodo|jod|banao|bana\s+do|lagao)\b/i;

/** A restructure of the whole product rather than of one element. */
const BROAD_TARGET_PATTERN =
  /\b(?:site|website|app|application|project|everything|codebase|product|entire|whole|poora|poori|sabhi)\b/i;

/** A restructure aimed at a named element is not a project restructure. */
const NARROW_TARGET_PATTERN =
  /\b(?:hero|header|footer|button|card|nav|navbar|navigation|sidebar|menu|section|page|form|modal|banner|table|list|pricing)\b/i;

const VISUAL_TERMS = [
  "color",
  "colors",
  "colours",
  "colour",
  "font",
  "fonts",
  "typography",
  "spacing",
  "margin",
  "padding",
  "radius",
  "border",
  "shadow",
  "background",
  "heading",
  "headline",
  "title text",
  "wording",
  "copy",
  "text",
  "label",
  "hover",
  "opacity",
  "alignment",
  "align",
  "stylesheet",
  "css",
  "icon",
  "size",
  "smaller",
  "larger",
  "bigger",
  "rang",
  "rangeen",
] as const;

/**
 * Whole-surface language: a real change, but not a restructure. "make everything
 * dark mode" is several files, never one component and never a rebuild.
 */
const GLOBAL_SCOPE_PATTERN =
  /\b(?:everywhere|every\s+page|all\s+pages|all\s+of\s+the\s+pages|whole\s+(?:site|app|application|project)|entire\s+(?:site|app|application|project)|site[\s-]?wide|across\s+the\s+(?:site|app)|globally|global\s+(?:theme|style|styles|design|colou?rs?)|dark\s+mode|light\s+mode|theme|poora|poore|poori|sab\s+kuch|sabhi|har\s+page|sab\s+pages)\b/i;

/** Hindi/Hinglish equivalents of the same signals, matched as whole tokens. */
const HINGLISH_STRUCTURAL_TERMS = [
  "naya page",
  "nayi page",
  "naya section",
  "nayi section",
  "naya hissa",
  "naya panna",
] as const;

const STRUCTURAL_TERMS = [
  "section",
  "sections",
  "navigation",
  "navbar",
  "new page",
  "add a page",
  "add page",
  "new section",
  "add a section",
  "add section",
  "new route",
  "add a route",
  "new api",
  "endpoint",
  "backend",
  "component",
  "dashboard",
  "filter",
  "search",
  "cart",
  "upload",
  "integration",
  "localization",
  "internationalization",
  "animation",
  "responsive",
] as const;

/**
 * ⚠️ AUTHORIZATION IS EXPLICIT PERMISSION, NOT AN ACTION WORD. "Redesign the
 * hero" is a real request (and classifies as a major change), but it does not
 * authorize deleting unrelated files. Only sentences that grant broad latitude
 * ("authorize", "full refactor", "across the whole project") do.
 */
const AUTHORIZATION_PATTERNS =
  /(?:^|[^a-z])(?:i\s+)?authori[sz]e|approved\s+to|you\s+may\s+(?:change|edit|modify|refactor|replace)|feel\s+free\s+to|across\s+the\s+(?:whole|entire)\s+project|full\s+refactor|refactor\s+the\s+(?:project|codebase)|go\s+ahead\s+and\s+(?:change|refactor|rewrite)/i;

/**
 * A request that joins two edits ("add a page and update the navigation") can only
 * be satisfied by several coordinated files. Paired with a structural term it is
 * the difference between a component change and a multi-file change.
 */
const COORDINATED_EDIT_PATTERN = /\b(?:and|also|plus|then|as\s+well|together)\b/i;

const DELETION_PATTERN = /\b(?:delete|remove|drop|rename|replace|clean\s*up|no\s+longer\s+(?:need|want|use)|get\s+rid\s+of)\b/i;

const API_TERMS =
  /\b(?:api|route|endpoint|server|backend|auth|login|logout|session|database|data|save|saved|submit|form|email|payment|checkout|order|upload)\b/i;

const ENGINE_TERMS =
  /\b(?:package|dependency|dependencies|install|library|npm|font|animation|chart|icon)\b/i;

/** The user explicitly asked for a broad change. */
export function hasBroadAuthorization(prompt: string): boolean {
  return AUTHORIZATION_PATTERNS.test(prompt);
}

/** Whole-token match so "auth" does not match "author" and "search" not "research". */
function containsTerm(lowerPrompt: string, term: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}([^a-z0-9]|$)`).test(lowerPrompt);
}

/**
 * Classify the requested change into a scope, its coarse class and the reasons.
 *
 * ⚠️ CONSERVATIVE IN ONE DIRECTION ONLY. An ambiguous update is never `visual`;
 * it becomes `component` (medium). What was removed is the opposite mistake: a
 * short, clearly narrow request in a large project used to become `full` purely
 * because the project had 35 files.
 */
export function classifyChangeScope(
  input: ChangeClassificationInput,
): ChangeScopeClassification {
  if (input.mode === "create") {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "A new project is a full generation.",
      signals: ["create"],
    };
  }

  const prompt = input.prompt.trim();
  const lower = prompt.toLowerCase();

  if (hasBroadAuthorization(prompt)) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "The request explicitly grants broad latitude over the project.",
      signals: ["broad_authorization"],
    };
  }

  /** ① A restructure — but of WHAT? "Redesign the hero" is not a project rebuild. */
  const restructure = matchedTerms(lower, RESTRUCTURE_TERMS);
  if (restructure.length > 0) {
    const broadTarget = BROAD_TARGET_PATTERN.test(prompt);
    const narrowTarget = NARROW_TARGET_PATTERN.test(prompt);
    if (narrowTarget && !broadTarget) {
      return {
        scope: "multi_file",
        changeClass: "medium",
        confidence: "high",
        reason: `The request reworks a named element ("${restructure[0]}"), which is a coordinated edit rather than a project restructure.`,
        signals: [...restructure.slice(0, 4).map((term) => `restructure_term:${term}`), "narrow_target"],
      };
    }
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: `The request restructures the project ("${restructure[0]}").`,
      signals: restructure.slice(0, 4).map((term) => `restructure_term:${term}`),
    };
  }

  /**
   * ② A FEATURE NOUN IS A SIZE ONLY WHEN IT IS INTRODUCED. "Change the login
   * button color" mentions a feature; "add login" builds one.
   */
  const feature = matchedTerms(lower, FEATURE_TERMS);
  if (feature.length > 0 && INTRODUCTION_PATTERN.test(prompt)) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: `The request introduces ${feature[0]}, which needs routes, state and a data contract.`,
      signals: [
        ...feature.slice(0, 3).map((term) => `feature_term:${term}`),
        "feature_introduced",
      ],
    };
  }

  const structural = [
    ...matchedTerms(lower, STRUCTURAL_TERMS),
    ...matchedTerms(lower, HINGLISH_STRUCTURAL_TERMS),
  ];
  const visual = matchedTerms(lower, VISUAL_TERMS);
  const coordinated = COORDINATED_EDIT_PATTERN.test(lower);
  const wholeSurface = GLOBAL_SCOPE_PATTERN.test(prompt);

  if (structural.length >= 3) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "Several structural parts of the product are involved at once.",
      signals: structural.slice(0, 4).map((term) => `structural_term:${term}`),
    };
  }

  if (structural.length >= 2) {
    return {
      scope: "multi_file",
      changeClass: "medium",
      confidence: "high",
      reason: "Two structural parts move together.",
      signals: structural.slice(0, 4).map((term) => `structural_term:${term}`),
    };
  }

  if (structural.length === 1) {
    return coordinated
      ? {
          scope: "multi_file",
          changeClass: "medium",
          confidence: "high",
          reason: `"${structural[0]}" plus a joined edit needs several coordinated files.`,
          signals: [`structural_term:${structural[0]}`, "coordinated_edit"],
        }
      : {
          scope: "component",
          changeClass: "medium",
          confidence: "high",
          reason: `The request names one structural element ("${structural[0]}").`,
          signals: [`structural_term:${structural[0]}`],
        };
  }

  if (wholeSurface) {
    return {
      scope: "multi_file",
      changeClass: "medium",
      confidence: "high",
      reason: "The request applies the change across the whole surface, which is more than one component but not a restructure.",
      signals: ["whole_surface"],
    };
  }

  if (visual.length > 0) {
    return {
      scope: "visual",
      changeClass: "simple",
      confidence: "high",
      reason: `The request names a visual or content property ("${visual[0]}").`,
      signals: visual.slice(0, 4).map((term) => `visual_term:${term}`),
    };
  }

  /**
   * ⚠️ NO PROMPT-LENGTH RULE, IN EITHER DIRECTION. A long request is not a bigger
   * change and a short one is not necessarily a small one: length said nothing
   * about scope and decided the answer whenever no vocabulary matched. A request
   * with no recognisable target is COMPONENT with LOW confidence, which the caller
   * answers by broadening its file selection instead of guessing narrowly.
   */
  return {
    scope: "component",
    changeClass: "medium",
    confidence: "low",
    reason: "The request names no recognisable visual, structural or whole-surface target, so it is treated as a component-level edit with a deliberately broadened file selection.",
    signals: ["low_confidence"],
  };
}

/** Whole-token matches from a fixed vocabulary, in list order. */
function matchedTerms(lowerPrompt: string, list: readonly string[]): string[] {
  return list.filter((term) => containsTerm(lowerPrompt, term));
}

/**
 * A deterministic classification used by the prompts, the work log and the
 * scope caps. It is conservative: an ambiguous update is `medium`, never
 * `simple`.
 */
export function classifyChange(input: ChangeClassificationInput): ChangeClass {
  return classifyChangeScope(input).changeClass;
}

export interface ScopeViolation {
  code: string;
  path?: string;
  message: string;
}

export interface ScopeValidationInput {
  mode: "create" | "update";
  prompt: string;
  changeClass: ChangeClass;
  /**
   * Optional finer-grained scope. When present it replaces the class-based file
   * ceiling, so a component change in a large project is bounded by the CHANGE
   * rather than by the project's size.
   */
  changeScope?: ChangeScope | null;
  plannedPaths: readonly string[];
  deletedPaths: readonly string[];
  existingPaths: readonly string[];
  /** Entry points that keep the website runnable and previewable. */
  requiredPaths: readonly string[];
}

export type ScopeValidation =
  | { ok: true }
  | { ok: false; violations: ScopeViolation[]; summary: string };

const SIMPLE_MAX_FILES = 8;
const MEDIUM_MAX_FILES = 24;
const BROAD_MAX_FILES = 60;

/** How many paths one change of each scope may touch. */
export const CHANGE_SCOPE_FILE_LIMITS: Record<ChangeScope, number> = {
  visual: SIMPLE_MAX_FILES,
  component: 12,
  multi_file: MEDIUM_MAX_FILES,
  full: 80,
};

function limitsFor(changeClass: ChangeClass, broad: boolean): number {
  if (broad) return BROAD_MAX_FILES;
  if (changeClass === "simple") return SIMPLE_MAX_FILES;
  if (changeClass === "medium") return MEDIUM_MAX_FILES;
  return 80;
}

/** Path segments that identify a file only together with its full path. */
const GENERIC_SEGMENTS = new Set([
  "app",
  "src",
  "lib",
  "pages",
  "page",
  "index",
  "layout",
  "components",
  "component",
  "public",
  "styles",
  "style",
  "api",
  "route",
  "tsx",
  "ts",
  "js",
  "jsx",
  "css",
  "md",
  "html",
]);

/** The prompt names this file specifically enough to authorize deleting it. */
function mentionsPath(prompt: string, path: string): boolean {
  const lower = prompt.toLowerCase();
  const full = path.toLowerCase();
  if (lower.includes(full)) return true;
  const distinctive = path
    .toLowerCase()
    .split("/")
    .map((segment) => segment.replace(/\.[^.]+$/, ""))
    .filter((segment) => segment.length >= 3 && !GENERIC_SEGMENTS.has(segment));
  /**
   * ⚠️ A GENERIC BASENAME IS NOT AUTHORIZATION. "Delete the page" must not
   * authorize removing `app/page.tsx` or every `page.tsx`; a distinctive
   * directory ("about" in app/about/page.tsx, "hero" in components/Hero.tsx) is
   * what identifies one file.
   */
  return distinctive.some((segment) => containsTerm(lower, segment));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isProtectedFromSilentEdit(path: string): boolean {
  return (
    path === "package.json" ||
    path.startsWith("app/api/") ||
    path.startsWith("src/app/api/") ||
    /(?:^|\/)middleware\.(?:ts|js|tsx|jsx)$/.test(path) ||
    /(?:^|\/)next\.config\.(?:js|cjs|mjs|ts)$/.test(path) ||
    /(?:^|\/)(?:lib|src\/lib)\/(?:auth|supabase|db|database|managed-backend)\//.test(path) ||
    path.startsWith("supabase/")
  );
}

function editAllowedForSimple(path: string, prompt: string): boolean {
  if (!isProtectedFromSilentEdit(path)) return true;
  if (path === "package.json") return ENGINE_TERMS.test(prompt);
  return API_TERMS.test(prompt);
}

function deletionRequested(prompt: string, path: string): boolean {
  if (!mentionsPath(prompt, path)) return false;
  return DELETION_PATTERN.test(prompt);
}

/**
 * Validate one planned manifest before anything is written.
 *
 * ⚠️ THIS RUNS BEFORE `onManifest`, SO A REFUSED PLAN LEAVES THE PROJECT
 * UNTOUCHED. The message names the exact reason and tells the user how to
 * authorize the change explicitly.
 */
export function validateWebsiteScope(input: ScopeValidationInput): ScopeValidation {
  const violations: ScopeViolation[] = [];
  const broad = hasBroadAuthorization(input.prompt);
  const planned = [...new Set(input.plannedPaths)];
  const deleted = [...new Set(input.deletedPaths)];
  const required = new Set(input.requiredPaths);

  for (const path of planned) {
    if (isAgentControlPath(path)) {
      violations.push({
        code: "control_file_write",
        path,
        message: `${path} is a Mavly control file and cannot be written by an agent.`,
      });
    }
  }

  for (const path of deleted) {
    if (isAgentControlPath(path)) {
      violations.push({
        code: "control_file_delete",
        path,
        message: `${path} is a Mavly control file and cannot be deleted.`,
      });
      continue;
    }
    if (required.has(path) && !deletionRequested(input.prompt, path)) {
      violations.push({
        code: "protected_file_delete",
        path,
        message: `${path} is required for the website to run or preview and was not explicitly authorized for deletion.`,
      });
      continue;
    }
    if (
      !broad &&
      !deletionRequested(input.prompt, path) &&
      (input.changeClass === "simple" || input.changeClass === "medium")
    ) {
      violations.push({
        code: "unrelated_delete",
        path,
        message: `Deleting ${path} was not requested by the user.`,
      });
    }
  }

  if (input.mode === "update" && input.changeClass === "simple" && !broad) {
    for (const path of planned) {
      if (!editAllowedForSimple(path, input.prompt)) {
        violations.push({
          code: "protected_file_edit",
          path,
          message: `${path} is a protected API/auth/configuration file; a simple edit must not change it unless the user asks for that change.`,
        });
      }
    }
  }

  const maxFiles = broad
    ? BROAD_MAX_FILES
    : input.changeScope
      ? CHANGE_SCOPE_FILE_LIMITS[input.changeScope]
      : limitsFor(input.changeClass, false);
  if (planned.length + deleted.length > maxFiles) {
    violations.push({
      code: "scope_too_large",
      message: `The plan changes ${planned.length + deleted.length} paths; a ${input.changeClass} change is limited to ${maxFiles}. Ask explicitly if this is intended to be a larger change.`,
    });
  }

  if (violations.length === 0) return { ok: true };

  const summary = violations
    .slice(0, 4)
    .map((violation) => violation.message)
    .join(" ");
  return {
    ok: false,
    violations,
    summary: `${summary} Nothing was changed. If you want this broader change, ask for it explicitly (for example: "authorize a full refactor of ...").`,
  };
}
