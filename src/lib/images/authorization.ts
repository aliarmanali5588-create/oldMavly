/**
 * ═══ PLANNER IMAGE AUTHORIZATION — THE ONLY WAY TO SPEND ON FLUX ════════════
 *
 * ⚠️ THIS IS AN AUTHORIZATION BOUNDARY, NOT A PROMPT INSTRUCTION.
 *
 * The Planner Agent is the only role allowed to decide that a website needs
 * generated imagery. Every other role — Architect, Frontend Coder, Backend
 * Coder, Reviewer, Tester — has no path to the image provider at all: they
 * never receive a provider credential, never import the image adapter, and
 * cannot insert an image job. That is enforced by which module can reach
 * `generateImage` (`src/lib/images/service.ts`) and by the durable
 * authorization record a run must hold before the stage will claim an asset.
 *
 * ═══ WHAT THE MODEL CONTRIBUTES, AND WHAT IT CANNOT ═══
 *
 * The Planner returns CONTENT: whether images are required, the category, the
 * visual style, brand guidance, a short reasoning summary, and the asset list.
 * It does NOT get to name the project or the run. `bindPlannerImageAuthorization`
 * takes those from the trusted server context and rejects a decision whose
 * claimed scope disagrees, so a prompt injected into the planner cannot point
 * the spend at another project or an older run.
 *
 * `plannerDecisionId` is DERIVED here from (project, run, model, authorized
 * assets) — not accepted from the model. A model-supplied id is compared and
 * refused on mismatch, which is what makes "duplicate authorization" and
 * "authorization for another run" detectable rather than decorative.
 *
 * ═══ NO STORED CHAIN OF THOUGHT ═══
 *
 * `reasoningSummary` is audited text an operator can read, so it must be a
 * decision explanation ("the hero needs a real product photograph because the
 * page is a storefront"), never a transcript of the model thinking. Obvious
 * chain-of-thought preambles are rejected rather than stored.
 *
 * Pure: no clock, no environment, no I/O. Hashing is over already-validated text.
 */

import { createHash } from "node:crypto";

import { DEFAULT_IMAGE_MODEL_ID } from "@/lib/ai/image-models";
import {
  DEFAULT_IMAGE_RESOLUTION,
  type ImageResolution,
} from "@/lib/image-generation-options";
import { validateImagePlan, type ImagePlanIssue, type PlannedImage } from "./manifest";
import { normalizeSiteType, type ImageSiteType } from "./policy";

/** The decision schema this build writes and reads. */
export const PLANNER_AUTHORIZATION_SCHEMA_VERSION = 1;

/** A derived decision id is a full SHA-256 hex digest. */
export const PLANNER_DECISION_ID_PATTERN = /^[a-f0-9]{64}$/;

const MAX_VISUAL_STYLE_CHARS = 200;
const MAX_BRAND_GUIDELINE_CHARS = 120;
const MAX_BRAND_GUIDELINES = 12;
const MAX_BRAND_GUIDELINES_TOTAL_CHARS = 1_200;
const MAX_REASONING_CHARS = 600;
const MAX_CLAIMED_ID_CHARS = 128;

export type ImageAuthorizationFailureCode =
  | "authorization_missing"
  | "authorization_invalid"
  | "authorization_scope_mismatch"
  | "authorization_not_required"
  | "authorization_asset_mismatch"
  | "authorization_expired"
  | "authorization_revoked"
  | "authorization_consumed"
  | "authorization_duplicate_decision"
  | "authorization_unavailable";

export interface PlannerImageAuthorization {
  schemaVersion: number;
  /** Server-derived. Never a model-supplied value. */
  plannerDecisionId: string;
  /** SHA-256 over the canonical, bound manifest. Detects a mutated record. */
  authorizationHash: string;
  /** Trusted server context, never model output. */
  projectId: string;
  runId: string;
  imagesRequired: boolean;
  websiteCategory: ImageSiteType;
  visualStyle: string;
  brandGuidelines: string[];
  assets: PlannedImage[];
  reasoningSummary: string;
  modelId: string;
  defaultResolution: ImageResolution;
  /** Server time supplied by the caller (this module owns no clock). */
  createdAt: string;
  /** What the model claimed, retained only so a mismatch is auditable. */
  claimedProjectId: string | null;
  claimedRunId: string | null;
}

export interface ParsedPlannerImageDecision {
  imagesRequired: boolean;
  websiteCategory: ImageSiteType;
  visualStyle: string;
  brandGuidelines: string[];
  assets: PlannedImage[];
  reasoningSummary: string;
  claimedPlannerDecisionId: string | null;
  claimedProjectId: string | null;
  claimedRunId: string | null;
}

export type PlannerImageDecisionParse =
  | { ok: true; decision: ParsedPlannerImageDecision }
  | {
      ok: false;
      code: ImageAuthorizationFailureCode;
      error: string;
      issues: ImagePlanIssue[];
    };

function boundedText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function claimedId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_CLAIMED_ID_CHARS);
}

/**
 * Phrases that indicate the model is emitting its deliberation rather than a
 * decision explanation. This is a storage rule, not a safety filter: Mavly keeps
 * a short reason an operator can audit, never a reasoning transcript.
 */
const CHAIN_OF_THOUGHT_MARKERS = [
  /chain[- ]of[- ]thought/i,
  /let me think/i,
  /step[- ]by[- ]step/i,
  /^\s*(thinking|reasoning)\s*:/i,
  /first,? i (?:need|should|will)/i,
  /here(?:'s| is) my (?:thinking|reasoning)/i,
];

export function looksLikeChainOfThought(value: string): boolean {
  return CHAIN_OF_THOUGHT_MARKERS.some((marker) => marker.test(value));
}

function brandGuidelinesOf(raw: unknown): string[] | { error: string } {
  if (raw === undefined || raw === null || raw === "") return [];
  const list = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(list)) {
    return { error: "`brandGuidelines` must be a short list of strings." };
  }
  if (list.length > MAX_BRAND_GUIDELINES) {
    return { error: `At most ${MAX_BRAND_GUIDELINES} brand guidelines may be stored.` };
  }
  const cleaned: string[] = [];
  let total = 0;
  for (const entry of list) {
    if (typeof entry !== "string") {
      return { error: "Every brand guideline must be a string." };
    }
    const text = entry.trim();
    if (!text) continue;
    if (text.length > MAX_BRAND_GUIDELINE_CHARS) {
      return { error: `A brand guideline is longer than ${MAX_BRAND_GUIDELINE_CHARS} characters.` };
    }
    total += text.length;
    cleaned.push(text);
  }
  if (total > MAX_BRAND_GUIDELINES_TOTAL_CHARS) {
    return { error: "The brand guidance is too long to store." };
  }
  return cleaned;
}

/**
 * Validate the CONTENT of the planner's image decision.
 *
 * ⚠️ CONSISTENCY IS ENFORCED, NOT ASSUMED. `imagesRequired: false` with a
 * non-empty asset list is contradictory and refused: it would let a run declare
 * "no images" while still shipping a plan the stage could execute.
 */
export function parsePlannerImageDecision(
  raw: unknown,
  options: {
    maxAssets?: number;
    modelId?: string;
    defaultResolution?: ImageResolution;
  } = {},
): PlannerImageDecisionParse {
  const fail = (
    code: ImageAuthorizationFailureCode,
    error: string,
    issues: ImagePlanIssue[] = [],
  ): PlannerImageDecisionParse => ({ ok: false, code, error, issues });

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fail("authorization_missing", "The planner returned no image decision.");
  }
  const record = raw as Record<string, unknown>;

  const rawRequired = record.images_required ?? record.imagesRequired;
  if (typeof rawRequired !== "boolean") {
    return fail(
      "authorization_invalid",
      "The image decision must state `imagesRequired` as true or false.",
    );
  }

  const websiteCategory = normalizeSiteType(
    record.website_category ?? record.websiteCategory ?? record.siteType ?? record.site_type,
  );

  const visualStyle = boundedText(
    record.visual_style ?? record.visualStyle ?? record.style,
    MAX_VISUAL_STYLE_CHARS,
  );

  const guidelines = brandGuidelinesOf(record.brand_guidelines ?? record.brandGuidelines);
  if (!Array.isArray(guidelines)) {
    return fail("authorization_invalid", guidelines.error);
  }

  const reasoningSummary = boundedText(
    record.reasoning_summary ?? record.reasoningSummary ?? record.reasoning,
    MAX_REASONING_CHARS,
  );
  if (rawRequired && reasoningSummary.length < 12) {
    return fail(
      "authorization_invalid",
      "An approved image plan needs a short, factual reason why imagery is necessary.",
    );
  }
  if (reasoningSummary && looksLikeChainOfThought(reasoningSummary)) {
    return fail(
      "authorization_invalid",
      "Store a concise decision explanation, not the model's reasoning transcript.",
    );
  }

  const rawAssets = record.assets ?? record.images;
  const assetsProvided = rawAssets !== undefined && rawAssets !== null;
  const assetCount = Array.isArray(rawAssets) ? rawAssets.length : 0;

  if (!rawRequired && assetCount > 0) {
    return fail(
      "authorization_invalid",
      "The planner declined images but listed assets; the decision is contradictory.",
    );
  }
  if (rawRequired && assetCount === 0) {
    return fail(
      "authorization_invalid",
      "The planner approved image generation but listed no assets.",
    );
  }

  let assets: PlannedImage[] = [];
  if (rawRequired) {
    const validated = validateImagePlan(
      { siteType: websiteCategory, images: rawAssets },
      {
        maxAssets: options.maxAssets,
        modelId: options.modelId,
        defaultResolution: options.defaultResolution,
      },
    );
    if ("error" in validated) {
      return fail("authorization_invalid", validated.error, validated.issues);
    }
    assets = validated.plan.images;
  } else if (assetsProvided && !Array.isArray(rawAssets)) {
    return fail("authorization_invalid", "`assets` must be an array of image assets.");
  }

  const claimedPlannerDecisionId = claimedId(
    record.planner_decision_id ?? record.plannerDecisionId,
  );
  if (claimedPlannerDecisionId && !PLANNER_DECISION_ID_PATTERN.test(claimedPlannerDecisionId)) {
    return fail(
      "authorization_invalid",
      "A planner decision id must be the derived 64-character digest.",
    );
  }

  return {
    ok: true,
    decision: {
      imagesRequired: rawRequired,
      websiteCategory,
      visualStyle,
      brandGuidelines: guidelines,
      assets,
      reasoningSummary,
      claimedPlannerDecisionId,
      claimedProjectId: claimedId(record.project_id ?? record.projectId),
      claimedRunId: claimedId(record.run_id ?? record.runId),
    },
  };
}

/**
 * Canonical material for the two digests. Field order is fixed and every value
 * is already bounded, so the same decision against the same run always hashes
 * the same way — on the server and in the SQL mirror.
 */
function canonicalMaterial(input: {
  projectId: string;
  runId: string;
  modelId: string;
  decision: ParsedPlannerImageDecision;
}): string {
  const assets = input.decision.assets
    .map((asset) =>
      [
        asset.assetId,
        asset.purpose,
        asset.pagePath,
        asset.sectionId ?? "",
        asset.productId ?? "",
        asset.aspectRatio,
        asset.resolution,
        asset.required ? "1" : "0",
        asset.prompt,
        asset.reuseKey ?? "",
      ].join("\u001d"),
    )
    .sort();
  return [
    "mavly-planner-image-v1",
    input.projectId,
    input.runId,
    input.modelId,
    input.decision.imagesRequired ? "1" : "0",
    input.decision.websiteCategory,
    input.decision.visualStyle,
    input.decision.brandGuidelines.join("\u001f"),
    input.decision.reasoningSummary,
    ...assets,
  ].join("\u001e");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export type PlannerImageBinding =
  | { ok: true; authorization: PlannerImageAuthorization }
  | { ok: false; code: ImageAuthorizationFailureCode; error: string };

/**
 * Bind a parsed decision to the trusted run it will execute inside.
 *
 * ⚠️ THE MODEL CANNOT CHOOSE THE SCOPE. A claimed project id that differs from
 * the run's own project, or a claimed run id that is not the current run, is a
 * hard refusal — including when the model simply echoed an older run.
 */
export function bindPlannerImageAuthorization(
  decision: ParsedPlannerImageDecision,
  input: {
    projectId: string;
    runId: string;
    modelId?: string;
    defaultResolution?: ImageResolution;
    /** Trusted server time, ISO-8601. */
    createdAt: string;
  },
): PlannerImageBinding {
  const projectId = input.projectId.trim();
  const runId = input.runId.trim();
  if (!projectId || !runId) {
    return {
      ok: false,
      code: "authorization_scope_mismatch",
      error: "The generation run is not bound to a project.",
    };
  }
  if (decision.claimedProjectId && decision.claimedProjectId !== projectId) {
    return {
      ok: false,
      code: "authorization_scope_mismatch",
      error: "The image decision names a different project.",
    };
  }
  if (decision.claimedRunId && decision.claimedRunId !== runId) {
    return {
      ok: false,
      code: "authorization_scope_mismatch",
      error: "The image decision names a different generation run.",
    };
  }

  const modelId = input.modelId ?? DEFAULT_IMAGE_MODEL_ID;
  const material = canonicalMaterial({ projectId, runId, modelId, decision });
  const authorizationHash = sha256(material);
  const plannerDecisionId = sha256(
    [
      "mavly-planner-decision-v1",
      projectId,
      runId,
      modelId,
      ...decision.assets.map((asset) => `${asset.assetId}:${asset.cacheKey}`).sort(),
    ].join("\u001e"),
  );

  if (
    decision.claimedPlannerDecisionId &&
    decision.claimedPlannerDecisionId !== plannerDecisionId
  ) {
    return {
      ok: false,
      code: "authorization_invalid",
      error: "The planner decision id does not match the authorized decision.",
    };
  }

  return {
    ok: true,
    authorization: {
      schemaVersion: PLANNER_AUTHORIZATION_SCHEMA_VERSION,
      plannerDecisionId,
      authorizationHash,
      projectId,
      runId,
      imagesRequired: decision.imagesRequired,
      websiteCategory: decision.websiteCategory,
      visualStyle: decision.visualStyle,
      brandGuidelines: decision.brandGuidelines,
      assets: decision.assets,
      reasoningSummary: decision.reasoningSummary,
      modelId,
      defaultResolution: input.defaultResolution ?? DEFAULT_IMAGE_RESOLUTION,
      createdAt: input.createdAt,
      claimedProjectId: decision.claimedProjectId,
      claimedRunId: decision.claimedRunId,
    },
  };
}

/**
 * The assets a consumed authorization permits. The stage generates from THIS
 * list, so an asset added after authorization (or a plan swapped underneath the
 * run) has no way to become a paid request.
 */
export function authorizedAssetKeys(authorization: PlannerImageAuthorization): string[] {
  return authorization.assets.map((asset) => asset.assetId);
}

/**
 * Whether a FRESH (not yet consumed) record may be granted/executed.
 *
 * `consumed` is deliberately reported as not-usable here: this answers "may a new
 * stage start under this record?". A run that already consumed its own
 * authorization continues through the consume RPC, which is idempotent for the
 * same decision id and relies on the per-asset claim as the spend gate.
 */
export function authorizationUsability(
  record: {
    status?: unknown;
    expiresAt?: unknown;
    plannerDecisionId?: unknown;
  },
  at: number,
): { usable: boolean; code: ImageAuthorizationFailureCode | null } {
  const status = typeof record.status === "string" ? record.status : "";
  if (status === "revoked") return { usable: false, code: "authorization_revoked" };
  if (status === "expired") return { usable: false, code: "authorization_expired" };
  if (status === "consumed") return { usable: false, code: "authorization_consumed" };
  if (status !== "authorized") {
    return { usable: false, code: "authorization_missing" };
  }
  const expiresAt = typeof record.expiresAt === "string" ? Date.parse(record.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt)) {
    // An authorization with no readable expiry is not usable authority.
    return { usable: false, code: "authorization_expired" };
  }
  if (expiresAt <= at) return { usable: false, code: "authorization_expired" };
  if (
    typeof record.plannerDecisionId !== "string" ||
    !PLANNER_DECISION_ID_PATTERN.test(record.plannerDecisionId)
  ) {
    return { usable: false, code: "authorization_invalid" };
  }
  return { usable: true, code: null };
}
