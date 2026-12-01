/**
 * ═══ THE AGENT MODEL CATALOG — ONE PLACE THAT DECIDES WHICH AGENT RUNS WHERE ══
 *
 * This is the authoritative registry for Mavly's *agent plane*: the Planner,
 * Architect, Coder, Reviewer and Tester. `src/lib/ai/registry.ts` stays the
 * operational view of Mavly's two production models (the generation engine and
 * the image model); this module is what the intelligence layer routes through,
 * and it imports the generation engine's id from `./models` so the shared model
 * identifier is never written twice.
 *
 * ═══⚠️ WHAT IS REAL HERE AND WHAT IS NOT ═════════════════════════════════════
 *
 * Every id and every price below was read from OpenRouter's live public model
 * catalog (`GET https://openrouter.ai/api/v1/models`) on 2026-11-29. The prices
 * are the provider's advertised USD-per-token values; they are NOT a billing
 * statement, and the authoritative cost of an attempt is still whatever the
 * provider reports on that response.
 *
 * `availability` therefore means "OpenRouter publicly lists this id". It does
 * NOT mean "this account is entitled to it". Entitlement is a per-account fact
 * and is answered at call time by `provider-model-check.ts`. A model whose
 * entitlement is not verified is NEVER silently substituted: the router refuses
 * and reports why.
 *
 * ═══⚠️ ROLE ASSIGNMENT IS DATA, NOT CODE ═════════════════════════════════════
 *
 * `roles` is the assignment. The router asks "which models declare this role?",
 * filters by required capability, and picks the cheapest. Adding a second
 * Planner model or moving the Reviewer is an edit to one entry here — no call
 * site changes. Nothing in this module reads `process.env`, so it is safe to
 * import from a client component.
 */

import { ENGINEERING_MODEL_ID, type AiModel } from "./models";

export type AgentModelRole = "planner" | "architect" | "coder" | "reviewer" | "tester";

/**
 * Capability tokens. They are the vocabulary the router validates a role
 * requirement against; a model that does not publish the token cannot staff the
 * role, even if its `roles` array says otherwise (defence in depth against a
 * mis-edited entry).
 */
export type AgentCapability =
  | "planning"
  | "multilingual"
  | "architecture-analysis"
  | "review"
  | "debugging"
  | "coding"
  | "frontend-coding"
  | "backend-coding"
  | "code-editing"
  | "testing"
  | "structured-output"
  | "long-context";

export type EntitlementState = "unverified";

export interface AgentModel {
  /** The exact slug sent on the wire. */
  id: string;
  label: string;
  provider: "openrouter";
  active: boolean;
  /** The agent roles this model is configured to staff. */
  roles: readonly AgentModelRole[];
  capabilities: readonly AgentCapability[];
  /** Provider-advertised context window in tokens. */
  contextWindow: number;
  /** Mavly's conservative per-call output cap, not the provider maximum. */
  maxOutputTokens: number;
  /** Provider-advertised prompt price in USD per token. */
  inputUsdPerToken: number;
  /** Provider-advertised completion price in USD per token. */
  outputUsdPerToken: number;
  structuredOutput: boolean;
  toolCalling: boolean;
  reasoningDepth: "standard" | "deep";
  multilingual: boolean;
  /** Public catalog listing, verified 2026-11-29. Not an entitlement. */
  availability: "listed_in_public_catalog";
  /**
   * Entitlement is per-account and is proven at call time. It is never assumed
   * from the public listing.
   */
  entitlement: EntitlementState;
}

/**
 * ⚠️ THE EXACT APPROVED ASSIGNMENT. Changing a role here changes production
 * routing; there is no second table to keep in sync.
 */
export const AGENT_MODEL_CATALOG: readonly AgentModel[] = [
  {
    id: "google/gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    provider: "openrouter",
    active: true,
    roles: ["planner"],
    capabilities: [
      "planning",
      "multilingual",
      "review",
      "frontend-coding",
      "testing",
      "structured-output",
      "long-context",
    ],
    contextWindow: 1_048_576,
    maxOutputTokens: 4_096,
    inputUsdPerToken: 0.000000825,
    outputUsdPerToken: 0.000004125,
    structuredOutput: true,
    toolCalling: true,
    reasoningDepth: "standard",
    multilingual: true,
    availability: "listed_in_public_catalog",
    entitlement: "unverified",
  },
  {
    id: "openai/gpt-6-luna",
    label: "GPT-6 Luna",
    provider: "openrouter",
    active: true,
    roles: ["reviewer"],
    capabilities: [
      "review",
      "architecture-analysis",
      "debugging",
      "coding",
      "structured-output",
      "long-context",
    ],
    contextWindow: 1_050_000,
    maxOutputTokens: 6_000,
    inputUsdPerToken: 0.0000001,
    outputUsdPerToken: 0.0000005,
    structuredOutput: true,
    toolCalling: true,
    reasoningDepth: "deep",
    multilingual: true,
    availability: "listed_in_public_catalog",
    entitlement: "unverified",
  },
  {
    id: "google/gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash Lite",
    provider: "openrouter",
    active: true,
    roles: ["tester"],
    capabilities: ["testing", "structured-output", "planning", "long-context"],
    contextWindow: 1_048_576,
    maxOutputTokens: 4_000,
    inputUsdPerToken: 0.0000003,
    outputUsdPerToken: 0.0000025,
    structuredOutput: true,
    toolCalling: true,
    reasoningDepth: "standard",
    multilingual: true,
    availability: "listed_in_public_catalog",
    entitlement: "unverified",
  },
  {
    id: ENGINEERING_MODEL_ID,
    label: "DeepSeek V4.1 Flash",
    provider: "openrouter",
    active: true,
    /**
     * ⚠️ The intelligence-layer Coder role remains DeepSeek. The generation engine
     * also uses DeepSeek for backend/shared files and manifest planning; a focused
     * repair uses the exact model of its owning batch.
     * `src/lib/ai/generation-coder.ts` assigns frontend batches to
     * `FRONTEND_CODER_MODEL_ID`, which is now this same canonical id. See
     * `coder-routing.ts` for designation and `coder-evidence.ts` for
     * attempt-derived execution truth.
     */
    /**
     * ⚠️ ONE ENTRY, TWO ROLES. The Architect and the Coder are both staffed by
     * the canonical engineering model. They are one catalog entry because the id
     * is one id: a second entry carrying the same slug would collide in the
     * `BY_ID` map and make `agentModel(id)` return whichever was declared last.
     * Role assignment stays data — the router asks which models declare a role.
     */
    roles: ["architect", "coder"],
    capabilities: [
      "coding",
      "backend-coding",
      "frontend-coding",
      "code-editing",
      "debugging",
      "review",
      "architecture-analysis",
      "planning",
      "testing",
      "structured-output",
      "long-context",
    ],
    contextWindow: 1_048_576,
    maxOutputTokens: 24_000,
    inputUsdPerToken: 0.000000051,
    outputUsdPerToken: 0.000000567,
    structuredOutput: true,
    toolCalling: true,
    reasoningDepth: "standard",
    multilingual: true,
    availability: "listed_in_public_catalog",
    entitlement: "unverified",
  },
];

/**
 * The frontend Coder's designated model (a surface, not a role).
 *
 * ⚠️ This is the canonical engineering model, deliberately the same id as
 * `BACKEND_CODER_MODEL_ID`. The frontend/backend split is still a real
 * authorization boundary — `approveCoderAssignment` refuses a role/model pair it
 * did not approve — but both surfaces now execute on one model, so a
 * frontend batch and a backend batch are no longer partitioned apart by model
 * identity. See `partitionCoderBatch` for the size-based grouping that remains.
 */
export const FRONTEND_CODER_MODEL_ID = ENGINEERING_MODEL_ID;

/** The backend Coder's designated model. */
export const BACKEND_CODER_MODEL_ID = ENGINEERING_MODEL_ID;

const BY_ID = new Map(AGENT_MODEL_CATALOG.map((model) => [model.id, model]));

export function agentModel(modelId: string | null | undefined): AgentModel | null {
  if (!modelId) return null;
  return BY_ID.get(modelId) ?? null;
}

/** True only for a model this catalog approves. Unregistered ids are refused. */
export function isAgentModelId(modelId: string | null | undefined): boolean {
  return agentModel(modelId) !== null;
}

export function agentModelIds(): string[] {
  return AGENT_MODEL_CATALOG.map((model) => model.id);
}

/** Every active model configured to staff a role, in catalog order. */
export function agentModelsForRole(role: AgentModelRole): AgentModel[] {
  return AGENT_MODEL_CATALOG.filter((model) => model.active && model.roles.includes(role));
}

/**
 * Blended cost used ONLY to order candidates within one role. It is not a price
 * quote: an invoice is whatever the provider reports for the actual tokens.
 */
export function blendedCostPerToken(model: AgentModel): number {
  return model.inputUsdPerToken + model.outputUsdPerToken;
}

/** Deterministic ordering: cheapest blended cost, then id for stability. */
export function rankByCost(models: readonly AgentModel[]): AgentModel[] {
  return [...models].sort(
    (a, b) => blendedCostPerToken(a) - blendedCostPerToken(b) || a.id.localeCompare(b.id),
  );
}

/**
 * A conservative pre-call estimate from the provider's advertised prices.
 * Returned as a separate number so it is never mistaken for the reported cost.
 */
export function estimateCostUsd(
  model: AgentModel,
  promptTokens: number,
  completionTokens: number,
): number {
  const prompt = Math.max(0, Math.floor(promptTokens));
  const completion = Math.max(0, Math.floor(completionTokens));
  return Math.round(
    (prompt * model.inputUsdPerToken + completion * model.outputUsdPerToken) * 1_000_000_000,
  ) / 1_000_000_000;
}

/**
 * The wire model for a catalog entry. `chatCompletion()` consumes the existing
 * `AiModel` shape, so this is the one adapter between the agent catalog and the
 * unchanged provider boundary.
 */
export function agentAiModel(model: AgentModel): AiModel {
  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    tasks: ["app-generation", "repair"],
    maxOutputTokens: model.maxOutputTokens,
  };
}

export function agentAiModelById(modelId: string): AiModel | null {
  const model = agentModel(modelId);
  return model ? agentAiModel(model) : null;
}
