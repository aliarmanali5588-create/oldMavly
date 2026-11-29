/**
 * ═══ THE ONE CENTRAL MODEL ROUTER ════════════════════════════════════════════
 *
 * Every agent role resolves its model HERE. No agent carries its own model id,
 * no prompt builder hardcodes a slug, and no call site may bypass this module.
 *
 * ═══ WHAT THE ROUTER ACTUALLY DOES ═══════════════════════════════════════════
 *
 *   1. Reads the role assignment from the authoritative catalog
 *      (`src/lib/ai/agent-models.ts`): which models declare this role.
 *   2. Filters to models that publish EVERY capability the role requires, so a
 *      mis-assigned entry fails closed instead of staffing the role badly.
 *   3. Ranks the survivors by the provider's advertised blended price, so the
 *      least expensive sufficient model wins.
 *   4. Asks the provider whether this account may actually use that exact model
 *      (`cachedOpenRouterModelAccess(modelId)`), and refuses rather than guessing.
 *   5. Returns a decision record carrying the reason, the capability, the
 *      eligible set, prices, context window, entitlement status and the
 *      availability status — so every routing outcome is auditable afterwards.
 *
 * ═══ THE ACTIVE ASSIGNMENT (must match `AGENT_MODEL_CATALOG`) ════════════════
 *
 *   planner   → google/gemini-3.8-flash          (chat default)
 *   architect → anthropic/claude-sonnet-5.5
 *   coder     → deepseek/deepseek-v4.1-flash     (the generation engine's model)
 *   reviewer  → openai/gpt-6-luna
 *   tester    → google/gemini-3.5-flash-lite
 *
 * The frontend/backend Coder split is a SURFACE decision, not a role decision:
 * see `coder-routing.ts` for designation and `generation-coder.ts` for the
 * server-owned per-batch execution assignment inside `generateApp`. The Coder
 * role above remains DeepSeek for intelligence-layer role resolution; it is not
 * a client override of the generation engine's surface-specific calls.
 *
 * ⚠️ NO SILENT FALLBACK. A refused resolution returns `ok: false` with a code,
 * the provider's own status and the decision record. It never returns another
 * model, and it never pretends the check passed.
 *
 * ⚠️ NO `process.env` CREDENTIAL HERE. The key lives behind the existing
 * provider check; this module only consumes its status.
 */

import {
  AGENT_MODEL_CATALOG,
  agentAiModel,
  agentModel,
  agentModelsForRole,
  blendedCostPerToken,
  rankByCost,
  type AgentCapability,
  type AgentModel,
} from "@/lib/ai/agent-models";
import type { AiModel } from "@/lib/ai/models";
import {
  cachedOpenRouterModelAccess,
  type ProviderModelCheckStatus,
} from "@/lib/ai/provider-model-check";
import type { AgentRole } from "./agent-roles";

/**
 * The capability contract per role.
 *
 * These are CAPABILITY REQUIREMENTS, not model assignments. Every token must be
 * published by the assigned model's catalog entry, so a missing capability
 * fails closed instead of silently matching nothing and then falling through to
 * "any model".
 */
export interface RoleModelRequirement {
  requiredCapabilities: readonly AgentCapability[];
  reasoningDepth: "standard" | "deep";
  longContext: boolean;
  /** Why this role needs these capabilities, for the audit record. */
  purpose: string;
}

export const ROLE_MODEL_REQUIREMENTS: Readonly<Record<AgentRole, RoleModelRequirement>> = {
  planner: {
    requiredCapabilities: ["planning", "multilingual"],
    reasoningDepth: "standard",
    longContext: false,
    purpose:
      "Instruction following plus multilingual understanding for intent, language analysis and conversation.",
  },
  architect: {
    requiredCapabilities: ["architecture-analysis", "long-context"],
    reasoningDepth: "deep",
    longContext: true,
    purpose: "Deep reasoning over a large context to judge a design and its blast radius.",
  },
  coder: {
    requiredCapabilities: ["coding"],
    reasoningDepth: "standard",
    longContext: true,
    purpose:
      "Code generation that preserves existing contracts. Executed by the existing generateApp engine.",
  },
  reviewer: {
    requiredCapabilities: ["review", "long-context"],
    reasoningDepth: "deep",
    longContext: true,
    purpose: "Independent defect and risk analysis of code the role did not author.",
  },
  tester: {
    requiredCapabilities: ["testing", "structured-output"],
    reasoningDepth: "standard",
    longContext: false,
    purpose: "Structured reasoning about acceptance criteria, edge cases and executable evidence.",
  },
};

/**
 * Declared relative cost, derived from the catalog's advertised prices.
 *
 * ⚠️ A MODEL THAT IS NOT DECLARED HERE SORTS LAST (99). That is intentional: an
 * undocumented model must never become the default by appearing somewhere else.
 */
export const MODEL_COST_TIER: Readonly<Record<string, number>> = Object.fromEntries(
  rankByCost(AGENT_MODEL_CATALOG).map((model, index) => [model.id, index + 1]),
);

export function modelCostTier(modelId: string): number {
  return MODEL_COST_TIER[modelId] ?? 99;
}

function satisfies(model: AgentModel, requirement: RoleModelRequirement): boolean {
  return requirement.requiredCapabilities.every((capability) =>
    model.capabilities.includes(capability),
  );
}

/**
 * Every active model configured for this role that ALSO satisfies the role's
 * capability requirement, cheapest first. An empty result is a real answer: the
 * role cannot be staffed from the current catalog, and the caller must refuse
 * rather than pick something unsuitable.
 */
export function modelsSatisfying(role: AgentRole): AgentModel[] {
  const requirement = ROLE_MODEL_REQUIREMENTS[role];
  return rankByCost(agentModelsForRole(role).filter((model) => satisfies(model, requirement)));
}

export type EscalationState = "not_needed" | "unavailable" | "applied";

/**
 * One routing outcome. This is the audit record: it says which role asked, what
 * it needed, what was eligible, what was chosen, why the model costs what the
 * provider advertises, and what the provider said.
 */
export interface RoutingDecision {
  role: AgentRole;
  modelId: string | null;
  modelLabel: string | null;
  provider: "openrouter" | null;
  requiredCapabilities: readonly string[];
  reasoningDepth: RoleModelRequirement["reasoningDepth"];
  eligibleModels: readonly string[];
  /** How many approved agent models exist at all — the routing headroom. */
  catalogSize: number;
  costTier: number | null;
  inputUsdPerToken: number | null;
  outputUsdPerToken: number | null;
  contextWindow: number | null;
  structuredOutput: boolean;
  entitlement: "unverified" | "verified" | "refused";
  reason: string;
  availability: ProviderModelCheckStatus | "not_checked";
  escalation: EscalationState;
  /** Always false: this router has no substitution path. */
  fallbackUsed: false;
  model: AiModel | null;
}

export type AvailabilityInput = ProviderModelCheckStatus | "not_checked";

/**
 * Pure routing decision. No network, no environment, no clock. This is the
 * function the tests exercise and the function the audit trail is built from.
 */
export function decideRoleRouting(
  role: AgentRole,
  availability: AvailabilityInput = "not_checked",
): RoutingDecision {
  const requirement = ROLE_MODEL_REQUIREMENTS[role];
  const eligible = modelsSatisfying(role);
  const catalogSize = AGENT_MODEL_CATALOG.filter((model) => model.active).length;

  const base = {
    role,
    modelLabel: null as string | null,
    requiredCapabilities: requirement.requiredCapabilities,
    reasoningDepth: requirement.reasoningDepth,
    eligibleModels: eligible.map((model) => model.id),
    catalogSize,
    availability,
    escalation: "not_needed" as EscalationState,
    fallbackUsed: false as const,
    structuredOutput: false,
    entitlement: "unverified" as RoutingDecision["entitlement"],
  };

  const selected = eligible[0];
  if (!selected) {
    return {
      ...base,
      modelId: null,
      provider: null,
      costTier: null,
      inputUsdPerToken: null,
      outputUsdPerToken: null,
      contextWindow: null,
      reason: "no_registered_role_model_satisfies_capability",
      model: null,
    };
  }

  return {
    ...base,
    modelId: selected.id,
    modelLabel: selected.label,
    provider: selected.provider,
    costTier: modelCostTier(selected.id),
    inputUsdPerToken: selected.inputUsdPerToken,
    outputUsdPerToken: selected.outputUsdPerToken,
    contextWindow: selected.contextWindow,
    structuredOutput: selected.structuredOutput,
    reason:
      eligible.length === 1
        ? "single_configured_role_model"
        : "cheapest_capable_role_model",
    model: agentAiModel(selected),
  };
}

/**
 * The chat model is the Planner model. This function exists so that statement is
 * code, not documentation: there is exactly one place that answers "which model
 * replies to a normal chat message", and it delegates to the same role decision.
 */
export const CHAT_ROLE: AgentRole = "planner";

export function chatModelDecision(availability: AvailabilityInput = "not_checked"): RoutingDecision {
  return decideRoleRouting(CHAT_ROLE, availability);
}

export type RoleModelFailureCode =
  | "NO_ELIGIBLE_MODEL"
  | "MODEL_UNAVAILABLE"
  | "UNREGISTERED_MODEL";

export type RoleModelResolution =
  | { ok: true; decision: RoutingDecision; model: AiModel }
  | { ok: false; code: RoleModelFailureCode; detail: string; decision: RoutingDecision };

/**
 * Resolve the model for one role AND verify the account may use that exact model.
 *
 * The availability check is the provider's authenticated, non-billable model
 * listing, cached per (credential, model) inside `provider-model-check.ts`. A
 * failed check is a refusal, never a reason to try another model.
 */
export async function resolveRoleModel(role: AgentRole): Promise<RoleModelResolution> {
  const decision = decideRoleRouting(role);

  if (!decision.model || !decision.modelId) {
    return {
      ok: false,
      code: "NO_ELIGIBLE_MODEL",
      detail: `No approved agent model satisfies the ${role} role's capability requirement.`,
      decision,
    };
  }

  /**
   * ⚠️ THE SELECTED ID MUST COME FROM THE CATALOG. This is redundant with
   * `agentModelsForRole`, and it is deliberate: a future edit that assembled a
   * decision some other way must not be able to send an unapproved slug.
   */
  if (!agentModel(decision.modelId)) {
    return {
      ok: false,
      code: "UNREGISTERED_MODEL",
      detail: "The routed model is not in the approved agent model catalog.",
      decision,
    };
  }

  const access = await cachedOpenRouterModelAccess(process.env, fetch, decision.modelId);
  const checked: RoutingDecision = {
    ...decision,
    availability: access.status,
    entitlement: access.verified ? "verified" : "refused",
  };

  if (!access.verified) {
    return {
      ok: false,
      code: "MODEL_UNAVAILABLE",
      detail: access.detail,
      decision: checked,
    };
  }

  return { ok: true, decision: checked, model: decision.model };
}

/** Why escalation could not be applied. Never a silent model change. */
export interface EscalationOutcome {
  applied: false;
  reason: "no_stronger_registered_model" | "escalation_not_enabled";
  detail: string;
  currentModelId: string | null;
  candidateModelIds: readonly string[];
}

/**
 * Cost-aware escalation, bounded by construction.
 *
 * Escalation may only move to a STRONGER model that is already configured for
 * the same role. When no such model exists the answer is `applied: false` with
 * a reason — the caller keeps its current model and must not retry the same
 * request hoping for a different result.
 */
export function evaluateEscalation(role: AgentRole): EscalationOutcome {
  const eligible = modelsSatisfying(role);
  const current = eligible[0] ?? null;
  const currentCost = current ? blendedCostPerToken(current) : Number.POSITIVE_INFINITY;

  const candidates = eligible
    .filter((model) => model.id !== current?.id && blendedCostPerToken(model) > currentCost)
    .map((model) => model.id);

  if (candidates.length === 0) {
    return {
      applied: false,
      reason: "no_stronger_registered_model",
      detail:
        "No stronger model is configured for this role, so it cannot escalate. Mavly does not substitute a model it is not entitled to use.",
      currentModelId: current?.id ?? null,
      candidateModelIds: [],
    };
  }

  return {
    applied: false,
    reason: "escalation_not_enabled",
    detail:
      "A stronger model is configured for this role but automatic escalation is not enabled for this deployment. Refusing to switch silently.",
    currentModelId: current?.id ?? null,
    candidateModelIds: candidates,
  };
}

/** A compact, secret-free audit row for one routing decision. */
export interface RoutingAuditRecord {
  role: AgentRole;
  modelId: string | null;
  provider: string | null;
  reason: string;
  requiredCapabilities: string;
  eligibleModels: string;
  catalogSize: number;
  availability: string;
  escalation: EscalationState;
}

export function routingAuditRecord(decision: RoutingDecision): RoutingAuditRecord {
  return {
    role: decision.role,
    modelId: decision.modelId,
    provider: decision.provider,
    reason: decision.reason,
    requiredCapabilities: decision.requiredCapabilities.join(","),
    eligibleModels: decision.eligibleModels.join(","),
    catalogSize: decision.catalogSize,
    availability: decision.availability,
    escalation: decision.escalation,
  };
}

/** The active role → model assignment, for docs, admin and diagnostics. */
export interface RoleAssignment {
  role: AgentRole;
  modelId: string | null;
  modelLabel: string | null;
  costTier: number | null;
  inputUsdPerToken: number | null;
  outputUsdPerToken: number | null;
  contextWindow: number | null;
  entitlement: "unverified";
}

export function roleModelAssignments(): RoleAssignment[] {
  return (Object.keys(ROLE_MODEL_REQUIREMENTS) as AgentRole[]).map((role) => {
    const decision = decideRoleRouting(role);
    const configured = agentModel(decision.modelId);
    return {
      role,
      modelId: decision.modelId,
      modelLabel: decision.modelLabel,
      costTier: decision.costTier,
      inputUsdPerToken: decision.inputUsdPerToken,
      outputUsdPerToken: decision.outputUsdPerToken,
      contextWindow: decision.contextWindow,
      entitlement: configured?.entitlement ?? "unverified",
    };
  });
}
