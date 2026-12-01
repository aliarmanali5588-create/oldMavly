/**
 * ═══ FRONTEND / BACKEND / FULL-STACK CODER ROUTING ═══════════════════════════
 *
 * The Coder role is not one model call. A coding task is classified by the
 * surfaces it touches, and each surface has a designated model:
 *
 *   frontend → `deepseek/deepseek-v4.1-flash`
 *   backend  → `deepseek/deepseek-v4.1-flash`
 *
 * A full-stack task is SPLIT into two subtasks, not sent whole to both. A
 * shared/cross-layer change additionally requires the Architect to define the
 * interface first, so the two subtasks cannot invent incompatible contracts.
 *
 * ⚠️ BOTH SURFACES RESOLVE TO THE SAME MODEL. The split is retained as an
 * authorization and attribution boundary — each subtask still carries its own
 * surface, role and task key — but it no longer separates two different models.
 *
 * ═══⚠️ THIS MODULE DECIDES, IT DOES NOT GENERATE ═════════════════════════════
 *
 * The existing `generateApp` engine remains the only writer of `project_files`.
 * This plan is what the orchestrator records. `src/lib/ai/generation-coder.ts`
 * is the trusted per-batch execution seam; `coder-evidence.ts` reports executed
 * models from durable attempts, so a designation is never counted as execution.
 *
 * Pure: no model, no I/O, no clock.
 */

import {
  BACKEND_CODER_MODEL_ID,
  FRONTEND_CODER_MODEL_ID,
  agentModel,
} from "@/lib/ai/agent-models";

export type CodingSurface = "frontend" | "backend" | "full_stack" | "shared";

export interface CodingTaskSignals {
  /** The user's own words; used only for surface keywords. */
  request: string;
  /** Planner-extracted requirements. */
  requirements?: readonly string[];
  /** A bounded description of what changed, when one exists. */
  changeSummary?: string | null;
  /** Saved/expected paths the task touches. */
  paths?: readonly string[];
}

export interface CoderSubtask {
  surface: "frontend" | "backend";
  modelId: string;
  /** Why this surface maps to this model, for the audit record. */
  reason: string;
}

export interface CoderRoutingPlan {
  surface: CodingSurface;
  subtasks: CoderSubtask[];
  /** A shared/cross-layer change needs contracts defined before either subtask. */
  architectDefinesContracts: boolean;
  /** The signals that produced this classification. */
  signals: string[];
}

const FRONTEND_PATH = /(^|\/)(components?|app|pages|styles?|public|ui|views?|screens?)\//i;
const FRONTEND_EXT = /\.(tsx|jsx|css|scss|sass|less|html|vue|svelte)$/i;
const BACKEND_PATH =
  /(^|\/)(api|server|lib\/server|db|database|migrations?|supabase|workers?|jobs?|auth|payments?|integrations?)\//i;
const BACKEND_EXT = /\.(sql|prisma)$/i;

const FRONTEND_WORDS =
  /\b(ui|ux|layout|layouts|responsive|component|components|button|modal|navbar|sidebar|hero|landing|page|pages|style|styles|css|tailwind|animation|theme|dark mode|design|frontend|front-end|screen|screens)\b/i;
const BACKEND_WORDS =
  /\b(api|endpoint|route handler|server|backend|back-end|database|schema|migration|table|query|sql|auth|authentication|authorization|session|webhook|payment|razorpay|stripe|integration|cron|worker|queue|rls|rpc)\b/i;

function texts(signals: CodingTaskSignals): string[] {
  return [
    signals.request,
    ...(signals.requirements ?? []),
    signals.changeSummary ?? "",
  ].filter((value) => value.trim().length > 0);
}

/**
 * Deterministic classification. Path evidence outranks prose because a saved
 * `src/app/api/**` file is a stronger statement about the layer than the word
 * "API" in a prompt.
 */
export function classifyCodingTask(signals: CodingTaskSignals): {
  surface: CodingSurface;
  evidence: string[];
} {
  const evidence: string[] = [];
  let frontend = 0;
  let backend = 0;

  for (const path of signals.paths ?? []) {
    if (BACKEND_PATH.test(path) || BACKEND_EXT.test(path)) {
      backend += 1;
      evidence.push(`path:backend:${path}`);
    }
    if (FRONTEND_EXT.test(path) || FRONTEND_PATH.test(path)) {
      frontend += 1;
      evidence.push(`path:frontend:${path}`);
    }
  }

  for (const text of texts(signals)) {
    const frontendHit = FRONTEND_WORDS.test(text);
    const backendHit = BACKEND_WORDS.test(text);
    if (frontendHit) {
      frontend += 1;
      evidence.push("text:frontend");
    }
    if (backendHit) {
      backend += 1;
      evidence.push("text:backend");
    }
  }

  if (frontend > 0 && backend > 0) {
    /**
     * A change that touches both layers AND is described as shared or
     * cross-cutting is not merely full-stack: the interface itself is being
     * designed, so the Architect must define it before implementation.
     */
    const shared = /\b(shared|cross-cutting|cross layer|contract|interface|both frontend and backend|full[- ]?stack)\b/i.test(
      texts(signals).join(" "),
    );
    return { surface: shared ? "shared" : "full_stack", evidence };
  }
  if (backend > 0) return { surface: "backend", evidence };
  if (frontend > 0) return { surface: "frontend", evidence };

  /**
   * ⚠️ UNCLASSIFIED DEFAULTS TO BACKEND, NOT FRONTEND. The generation engine's
   * own designated model is the backend model, so an ambiguous request is routed
   * to the model that is guaranteed to satisfy the engine's canonical gate. The
   * classification says so instead of pretending it detected a frontend task.
   */
  evidence.push("no_surface_signal:defaults_to_engine_model");
  return { surface: "backend", evidence };
}

function subtask(surface: "frontend" | "backend"): CoderSubtask {
  const modelId = surface === "frontend" ? FRONTEND_CODER_MODEL_ID : BACKEND_CODER_MODEL_ID;
  const model = agentModel(modelId);
  return {
    surface,
    modelId,
    reason:
      surface === "frontend"
        ? `frontend work (UI, components, styling, responsive layout) is designated to ${modelId}${model ? "" : " (NOT IN CATALOG)"}`
        : `backend work (APIs, server logic, database, auth, integrations) is designated to ${modelId}${model ? "" : " (NOT IN CATALOG)"}`,
  };
}

export function coderRoutingPlan(signals: CodingTaskSignals): CoderRoutingPlan {
  const { surface, evidence } = classifyCodingTask(signals);

  switch (surface) {
    case "frontend":
      return {
        surface,
        subtasks: [subtask("frontend")],
        architectDefinesContracts: false,
        signals: evidence,
      };
    case "backend":
      return {
        surface,
        subtasks: [subtask("backend")],
        architectDefinesContracts: false,
        signals: evidence,
      };
    case "full_stack":
      /** Two subtasks, one model each. The whole task is never sent to both. */
      return {
        surface,
        subtasks: [subtask("frontend"), subtask("backend")],
        architectDefinesContracts: false,
        signals: evidence,
      };
    case "shared":
      return {
        surface,
        subtasks: [subtask("frontend"), subtask("backend")],
        architectDefinesContracts: true,
        signals: evidence,
      };
  }
}

/** The model designated for one surface. Null only for a malformed catalog. */
export function coderModelForSurface(surface: "frontend" | "backend"): string | null {
  const id = surface === "frontend" ? FRONTEND_CODER_MODEL_ID : BACKEND_CODER_MODEL_ID;
  return agentModel(id) ? id : null;
}
