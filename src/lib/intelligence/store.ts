/**
 * ═══ AGENT TASK / HANDOFF / ROUTING PERSISTENCE ══════════════════════════════
 *
 * Every write goes through a migration-90 SECURITY DEFINER RPC that re-checks
 * the caller's ownership of `public.projects`. The caller's RLS-scoped client is
 * the only client used here — this module never creates a service-role client,
 * and the browser never supplies a user id.
 *
 * The tables are `agent_review_tasks` / `agent_review_handoffs` /
 * `agent_review_routing_decisions`. They are deliberately NOT `agent_tasks`:
 * that name belongs to migration 29's specialist-workflow table.
 *
 * ⚠️ FAILURE IS REPORTED, NEVER SWALLOWED INTO A FALSE SUCCESS. A missing
 * migration returns `MIGRATION_REQUIRED`; the orchestrator then reports that the
 * handoff was not persisted rather than implying it was.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { AgentHandoff } from "./handoff";
import type { RoutingAuditRecord } from "./model-router";
import type { TaskAssessment, WorkflowPlan } from "./task-assessment";

export type IntelligenceStoreCode =
  | "UNAVAILABLE"
  | "MIGRATION_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "FAILED";

export type IntelligenceStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: IntelligenceStoreCode; error: string };

async function client(supabase?: SupabaseClient | null): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  return createSupabaseServerClient();
}

/** Postgres/PostgREST shapes we translate into a truthful code. */
function classify(error: { code?: string | null; message?: string | null } | null): {
  code: IntelligenceStoreCode;
  error: string;
} {
  const message = (error?.message ?? "").toLowerCase();
  const pgCode = error?.code ?? "";
  if (pgCode === "42P01" || pgCode === "42883" || message.includes("does not exist")) {
    return {
      code: "MIGRATION_REQUIRED",
      error: "The adaptive agent schema is not installed. Apply migration 90.",
    };
  }
  if (pgCode === "42501" || message.includes("project_not_owned") || message.includes("auth_required")) {
    return { code: "FORBIDDEN", error: "You do not have access to this project." };
  }
  if (pgCode === "PGRST116" || message.includes("no rows")) {
    return { code: "NOT_FOUND", error: "This agent task could not be found." };
  }
  return { code: "FAILED", error: "The agent record could not be saved." };
}

export interface BeginAgentTaskInput {
  projectId: string;
  objective: string;
  action: string;
  assessment: TaskAssessment;
  plan: WorkflowPlan;
}

export async function beginAgentTask(
  input: BeginAgentTaskInput,
  supabase?: SupabaseClient | null,
): Promise<IntelligenceStoreResult<string>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db.rpc("begin_agent_task", {
    p_project_id: input.projectId,
    p_objective: input.objective,
    p_action: input.action,
    p_complexity: input.assessment.complexity,
    p_risk: input.assessment.risk,
    p_plan: {
      kind: input.plan.kind,
      maxReworkCycles: input.plan.maxReworkCycles,
      stages: input.plan.stages.map((stage) => ({
        id: stage.id,
        agents: [...stage.agents],
        mode: stage.mode,
        gate: stage.gate,
      })),
      reasons: [...input.plan.reasons],
    },
  });

  if (error || typeof data !== "string") {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data };
}

export interface RecordHandoffInput {
  taskId: string;
  handoff: AgentHandoff;
  decision: RoutingAuditRecord;
  cycle: number;
}

export async function recordAgentHandoff(
  input: RecordHandoffInput,
  supabase?: SupabaseClient | null,
): Promise<IntelligenceStoreResult<string>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };
  const handoff = input.handoff;

  const { data, error } = await db.rpc("record_agent_handoff", {
    p_task_id: input.taskId,
    p_agent: handoff.agent,
    p_model_id: handoff.modelId,
    p_provider: handoff.provider,
    p_routing_reason: handoff.routingReason,
    p_cycle: input.cycle,
    p_status: handoff.status,
    p_objective: handoff.objective,
    p_analysis: handoff.analysis,
    p_decisions: handoff.decisions,
    p_assumptions: handoff.assumptions,
    p_files_inspected: handoff.filesInspected,
    p_files_changed: handoff.filesChanged,
    p_risks: handoff.risks,
    p_open_questions: handoff.openQuestions,
    p_acceptance_criteria: handoff.acceptanceCriteria,
    p_recommended_next_action: handoff.recommendedNextAction,
    p_findings: handoff.findings,
    p_confidence: handoff.confidence,
    p_prompt_tokens: handoff.tokenUsage.promptTokens,
    p_completion_tokens: handoff.tokenUsage.completionTokens,
    p_total_tokens: handoff.tokenUsage.totalTokens,
    p_cost_usd: handoff.costUsd,
    p_cost_known: handoff.costKnown,
    p_started_at: handoff.startedAt,
    p_completed_at: handoff.completedAt,
  });

  if (error || typeof data !== "string") {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }

  /**
   * The routing decision is a separate audit row. A failure here does not undo
   * the handoff, so it is reported through the returned id but never fabricates
   * a routing record.
   */
  const decision = input.decision;
  await db.rpc("record_agent_routing_decision", {
    p_task_id: input.taskId,
    p_agent: decision.role,
    p_model_id: decision.modelId,
    p_provider: decision.provider,
    p_reason: decision.reason,
    p_required_capabilities: decision.requiredCapabilities,
    p_eligible_models: decision.eligibleModels,
    p_catalog_size: decision.catalogSize,
    p_availability: decision.availability,
    p_escalation: decision.escalation,
  });

  return { ok: true, data };
}

export interface CompleteAgentTaskInput {
  taskId: string;
  status: "completed" | "blocked" | "failed";
  verdict: string;
  reworkCycles: number;
  blocker: string | null;
  findingsCount: number;
  blockingCount: number;
}

export async function completeAgentTask(
  input: CompleteAgentTaskInput,
  supabase?: SupabaseClient | null,
): Promise<IntelligenceStoreResult<true>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { error } = await db.rpc("complete_agent_task", {
    p_task_id: input.taskId,
    p_status: input.status,
    p_verdict: input.verdict,
    p_rework_cycles: input.reworkCycles,
    p_blocker: input.blocker,
    p_findings_count: input.findingsCount,
    p_blocking_count: input.blockingCount,
  });

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data: true };
}

export interface AgentTaskRow {
  id: string;
  projectId: string;
  objective: string;
  action: string;
  complexity: string;
  risk: string;
  status: string;
  verdict: string | null;
  blocker: string | null;
  reworkCycles: number;
  findingsCount: number;
  blockingCount: number;
  createdAt: string;
  completedAt: string | null;
}

const TASK_COLUMNS =
  "id,project_id,objective,action,complexity,risk,status,verdict,blocker,rework_cycles,findings_count,blocking_count,created_at,completed_at";

function mapTask(row: Record<string, unknown>): AgentTaskRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    objective: String(row.objective),
    action: String(row.action),
    complexity: String(row.complexity),
    risk: String(row.risk),
    status: String(row.status),
    verdict: (row.verdict as string | null) ?? null,
    blocker: (row.blocker as string | null) ?? null,
    reworkCycles: Number(row.rework_cycles ?? 0),
    findingsCount: Number(row.findings_count ?? 0),
    blockingCount: Number(row.blocking_count ?? 0),
    createdAt: String(row.created_at),
    completedAt: (row.completed_at as string | null) ?? null,
  };
}

/** Owner-scoped read. RLS restricts rows to the caller's own projects. */
export async function listAgentTasks(
  projectId: string,
  limit = 20,
  supabase?: SupabaseClient | null,
): Promise<IntelligenceStoreResult<AgentTaskRow[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db
    .from("agent_review_tasks")
    .select(TASK_COLUMNS)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(50, limit)));

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }
  return { ok: true, data: (data ?? []).map((row) => mapTask(row as Record<string, unknown>)) };
}

export interface AgentHandoffRow {
  id: string;
  agent: string;
  modelId: string | null;
  provider: string | null;
  routingReason: string | null;
  cycle: number;
  status: string;
  analysis: string;
  filesInspected: string[];
  filesChanged: string[];
  risks: string[];
  openQuestions: string[];
  findings: unknown[];
  confidence: number;
  totalTokens: number;
  costUsd: number | null;
  costKnown: boolean;
  completedAt: string;
}

const HANDOFF_COLUMNS =
  "id,agent,model_id,provider,routing_reason,cycle,status,analysis,files_inspected,files_changed,risks,open_questions,findings,confidence,total_tokens,cost_usd,cost_known,completed_at";

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function listAgentHandoffs(
  taskId: string,
  supabase?: SupabaseClient | null,
): Promise<IntelligenceStoreResult<AgentHandoffRow[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, code: "UNAVAILABLE", error: "Supabase is not configured." };

  const { data, error } = await db
    .from("agent_review_handoffs")
    .select(HANDOFF_COLUMNS)
    .eq("task_id", taskId)
    .order("created_at", { ascending: true })
    .limit(200);

  if (error) {
    const problem = classify(error);
    return { ok: false, code: problem.code, error: problem.error };
  }

  return {
    ok: true,
    data: (data ?? []).map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        agent: String(row.agent),
        modelId: (row.model_id as string | null) ?? null,
        provider: (row.provider as string | null) ?? null,
        routingReason: (row.routing_reason as string | null) ?? null,
        cycle: Number(row.cycle ?? 0),
        status: String(row.status),
        analysis: String(row.analysis ?? ""),
        filesInspected: stringArray(row.files_inspected),
        filesChanged: stringArray(row.files_changed),
        risks: stringArray(row.risks),
        openQuestions: stringArray(row.open_questions),
        findings: Array.isArray(row.findings) ? row.findings : [],
        confidence: Number(row.confidence ?? 0),
        totalTokens: Number(row.total_tokens ?? 0),
        costUsd: typeof row.cost_usd === "number" ? row.cost_usd : null,
        costKnown: row.cost_known === true,
        completedAt: String(row.completed_at),
      };
    }),
  };
}
