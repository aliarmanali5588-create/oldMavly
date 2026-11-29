/**
 * ═══ THE ADAPTIVE ORCHESTRATOR ═══════════════════════════════════════════════
 *
 * Coordinates the agents selected by `task-assessment.ts`. It is NOT a fixed
 * five-step chain:
 *
 *   · a conversational message plans ONE agent and stops;
 *   · a trivial change plans Planner → Coder and no independent review;
 *   · a complex or security-sensitive change plans Planner → Architect
 *     (approval gate) → Coder → Reviewer ∥ Tester, with bounded rework.
 *
 * ═══⚠️ THE CODER IS THE EXISTING PIPELINE, NOT A SECOND ONE ══════════════════
 *
 * `AGENTS.md` protects the generation pipeline. This orchestrator never writes
 * `project_files`, never admits a run and never calls `generateApp`. When the
 * caller attaches a real run, `coder-adapter.ts` reads that run's durable
 * evidence (checkpoints, written files, batches, terminal stage) and the Coder
 * handoff is built from it. `coderExecuted` is therefore a fact derived from the
 * engine's own records: true only when the engine actually produced work.
 *
 * ⚠️ WHEN NO RUN IS ATTACHED, THIS IS A REVIEW OF SAVED SOURCE AND SAYS SO. It
 * reports `coderExecuted: false` and `coder.evidenceCode: null` — it never
 * implies that generation happened.
 *
 * ═══⚠️ HARD COST CEILING ═════════════════════════════════════════════════════
 *
 * `maxInvocations` bounds the number of paid agent calls for one task. A stage
 * that would exceed it is not run, and the result says so. No unbounded loop and
 * no repeat call with identical evidence (see `findings.ts`).
 *
 * ═══⚠️ IT CANNOT DECLARE SUCCESS IT DID NOT EARN ════════════════════════════
 *
 * `completed` requires every planned agent to have returned a real handoff, the
 * Architect (when gated) to approve, and the review to have no blocking finding.
 * A failed agent call makes the verdict `failed`; it is never smoothed over.
 */

import type { ActionKind } from "./contracts";
import {
  planForSignals,
  plannedAgentInvocations,
  workflowAgentRoles,
  type TaskAssessment,
  type TaskSignals,
  type WorkflowPlan,
  type WorkflowStage,
} from "./task-assessment";
import {
  invokeAgent,
  roleObjective,
  type AgentEvidenceFile,
  type ReviewProviderAttempt,
} from "./review-service";
import {
  blockingFindings,
  findingFingerprints,
  recordDisagreement,
  reworkDecision,
  type AgentPosition,
  type Disagreement,
  type Finding,
} from "./findings";
import { buildHandoff, type AgentHandoff } from "./handoff";
import { agentRoleDefinition, type AgentRole } from "./agent-roles";
import { routingAuditRecord, type RoutingAuditRecord, type RoutingDecision } from "./model-router";
import type { CoderExecutionEvidence, CoderExecutionSpec } from "./coder-adapter";
import type { CoderRoutingPlan } from "./coder-routing";

export interface ReworkRequest {
  cycle: number;
  findings: readonly Finding[];
  reason: string;
}

export type ReworkOutcome =
  | {
      status: "applied";
      /** Current source after the engine ran; required to continue a review. */
      evidence: readonly AgentEvidenceFile[];
      changeSummary?: string | null;
    }
  | { status: "not_applied"; reason: string }
  | { status: "cancelled" };

export interface EngineeringReviewInput {
  taskId: string;
  projectId: string | null;
  runId?: string | null;
  /** The untouched user request. Never a paraphrase. */
  request: string;
  action: ActionKind;
  signals?: Omit<TaskSignals, "action">;
  evidence: readonly AgentEvidenceFile[];
  changeSummary?: string | null;
  /** Durable engineering context, rendered. Subordinate to the file evidence. */
  contextBlock?: string | null;
  /**
   * The Planner handoff produced by the conversation path, when it already ran.
   * Supplying it prevents a duplicate Planner model call for the same request.
   */
  plannerHandoff?: AgentHandoff | null;
  /**
   * The durable evidence of the EXISTING generation run this review covers.
   * Produced by `readCoderExecution`; read-only.
   */
  coderEvidence?: CoderExecutionEvidence | null;
  /** The approved execution inputs the evidence belongs to. */
  coderSpec?: CoderExecutionSpec | null;
  /** The deterministic frontend/backend routing plan for this task. */
  coderRouting?: CoderRoutingPlan | null;
  /**
   * `required` means this task claims an implementation, so absent generation
   * evidence blocks completion instead of silently reviewing saved source.
   */
  coderRequired?: boolean;
  /** Hard ceiling on paid agent calls. */
  maxInvocations?: number;
  /** Clamped to the adaptive plan; a caller may lower but never raise it. */
  maxReworkCycles?: number;
  /** Stops every pending review call and refuses any late result. */
  signal?: AbortSignal;
  /** One record per real extra provider attempt, for forward-only migration 94. */
  onProviderAttempt?: (attempt: ReviewProviderAttempt) => void | Promise<void>;
  /**
   * The ONLY permitted rework path. It must invoke the existing generation
   * engine (or decline); the orchestrator never edits source itself.
   */
  rework?: (request: ReworkRequest) => Promise<ReworkOutcome>;
  /**
   * Re-read source after rework. When omitted, `ReworkOutcome.evidence` is used.
   * Both are bounded by the caller, never invented here.
   */
  refreshEvidence?: () => Promise<readonly AgentEvidenceFile[]> | readonly AgentEvidenceFile[];
  /** Persistence hook. Called once per completed/failed handoff and routing record. */
  persist?: (
    handoff: AgentHandoff,
    decision: RoutingDecision,
    cycle: number,
  ) => Promise<void>;
}

export type OrchestrationVerdict =
  | "conversational"
  | "needs_clarification"
  | "completed"
  | "rework_required"
  | "blocked"
  | "failed";

export interface OrchestrationResult {
  ok: boolean;
  taskId: string;
  assessment: TaskAssessment;
  plan: WorkflowPlan;
  verdict: OrchestrationVerdict;
  blockedReason: string | null;
  handoffs: AgentHandoff[];
  findings: Finding[];
  disagreements: Disagreement[];
  routing: RoutingAuditRecord[];
  cycles: number;
  invocations: number;
  plannedInvocations: number;
  /** True only when the existing engine's durable evidence proves it ran. */
  coderExecuted: boolean;
  coderMapping: string;
  coder: {
    attached: boolean;
    required: boolean;
    engineExecuted: boolean;
    evidenceCode: string | null;
    runId: string | null;
    status: string | null;
    model: string | null;
    modelsUsed: string[];
    filesWritten: number;
    checkpointCount: number;
    routing: CoderRoutingPlan | null;
    surfaceModelExecuted: boolean;
  };
  cost: { knownUsd: number; unknownInvocations: number };
  notes: string[];
}

const DEFAULT_MAX_INVOCATIONS = 10;

function positionsFromHandoffs(handoffs: readonly AgentHandoff[]): AgentPosition[] {
  return handoffs.map((handoff) => {
    const blocking = blockingFindings(handoff.findings).length > 0;
    return {
      agent: handoff.agent,
      position: handoff.status === "failed" ? "clarify" : blocking ? "revise" : "approve",
      rationale: handoff.analysis.slice(0, 1_000),
      evidence: handoff.findings.flatMap((finding) => finding.evidence).slice(0, 8),
    };
  });
}

function deriveAcceptanceCriteria(
  request: string,
  requirements: readonly string[],
): string[] {
  const criteria = requirements.slice(0, 12).map((item) => `Requirement satisfied: ${item}`);
  if (criteria.length === 0 && request.trim()) {
    criteria.push("The stated request is implemented without regressing existing behavior.");
  }
  criteria.push("No security, ownership or RLS invariant is weakened.");
  return criteria.slice(0, 14);
}

function stageById(plan: WorkflowPlan, id: string): WorkflowStage | null {
  return plan.stages.find((stage) => stage.id === id) ?? null;
}

export async function runEngineeringReview(
  input: EngineeringReviewInput,
): Promise<OrchestrationResult> {
  const { assessment, plan: adaptivePlan } = planForSignals({
    action: input.action,
    ...input.signals,
  });
  /**
   * ⚠️ A caller can lower the rework ceiling but not raise it. The adaptive plan
   * remains authoritative for roles and gates; only its bounded loop count is
   * tightened by an explicit deployment configuration.
   */
  const requestedRework =
    typeof input.maxReworkCycles === "number" && Number.isFinite(input.maxReworkCycles)
      ? Math.max(0, Math.floor(input.maxReworkCycles))
      : adaptivePlan.maxReworkCycles;
  const plan: WorkflowPlan = {
    ...adaptivePlan,
    maxReworkCycles: Math.min(adaptivePlan.maxReworkCycles, requestedRework),
  };

  const handoffs: AgentHandoff[] = [];
  const routing: RoutingAuditRecord[] = [];
  const disagreements: Disagreement[] = [];
  const notes: string[] = [...assessment.reasons];
  let invocations = 0;
  let cycles = 0;
  const maxInvocations = Math.max(1, Math.min(40, input.maxInvocations ?? DEFAULT_MAX_INVOCATIONS));
  const invoked = new Set<string>();
  let currentEvidence: readonly AgentEvidenceFile[] = input.evidence;
  let currentChangeSummary: string | null = input.changeSummary ?? null;
  const cancelled = (): boolean => input.signal?.aborted === true;

  const coderMapping = agentRoleDefinition("coder").implementation;

  /**
   * ⚠️ THE CODER STATE IS DERIVED FROM THE ATTACHED RUN, NOT DECLARED HERE.
   * `coderExecuted` starts false — the safe answer — and is only raised when the
   * adapter read durable evidence that the existing engine produced source.
   */
  let coderExecuted = false;
  const coderEvidence: CoderExecutionEvidence | null = input.coderEvidence ?? null;
  const coderRouting: CoderRoutingPlan | null =
    input.coderRouting ?? coderEvidence?.routing ?? input.coderSpec?.routing ?? null;

  const base: OrchestrationResult = {
    ok: false,
    taskId: input.taskId,
    assessment,
    plan,
    verdict: "failed",
    blockedReason: null,
    handoffs,
    findings: [],
    disagreements: [],
    routing,
    cycles,
    invocations,
    plannedInvocations: plannedAgentInvocations(plan),
    coderExecuted: false,
    coderMapping,
    coder: {
      attached: coderEvidence !== null,
      required: input.coderRequired === true,
      engineExecuted: coderEvidence?.engineExecuted ?? false,
      evidenceCode: coderEvidence?.evidenceCode ?? null,
      runId: coderEvidence?.runId ?? null,
      status: coderEvidence?.status ?? null,
      model: coderEvidence?.modelUsed ?? coderEvidence?.model ?? null,
      modelsUsed: coderEvidence?.modelsUsed ?? [],
      filesWritten: coderEvidence?.filesWritten ?? 0,
      checkpointCount: coderEvidence?.checkpointCount ?? 0,
      routing: coderRouting,
      surfaceModelExecuted: coderEvidence?.surfaceModelExecuted ?? false,
    },
    cost: { knownUsd: 0, unknownInvocations: 0 },
    notes,
  };

  const finalize = (result: Partial<OrchestrationResult> & { verdict: OrchestrationVerdict }): OrchestrationResult => {
    const allFindings = handoffs.flatMap((handoff) => handoff.findings);
    let knownUsd = 0;
    let unknownInvocations = 0;
    for (const handoff of handoffs) {
      if (handoff.costKnown && handoff.costUsd !== null) knownUsd += handoff.costUsd;
      else if (handoff.tokenUsage.totalTokens > 0) unknownInvocations += 1;
    }
    return {
      ...base,
      ...result,
      handoffs,
      findings: allFindings,
      disagreements,
      routing,
      cycles,
      invocations,
      cost: {
        knownUsd: Math.round(knownUsd * 1_000_000) / 1_000_000,
        unknownInvocations,
      },
      coderExecuted,
      coder: {
        attached: coderEvidence !== null,
        required: input.coderRequired === true,
        engineExecuted: coderEvidence?.engineExecuted ?? false,
        evidenceCode: coderEvidence?.evidenceCode ?? null,
        runId: coderEvidence?.runId ?? null,
        status: coderEvidence?.status ?? null,
        model: coderEvidence?.modelUsed ?? coderEvidence?.model ?? null,
        modelsUsed: coderEvidence?.modelsUsed ?? [],
        filesWritten: coderEvidence?.filesWritten ?? 0,
        checkpointCount: coderEvidence?.checkpointCount ?? 0,
        routing: coderRouting,
        surfaceModelExecuted: coderEvidence?.surfaceModelExecuted ?? false,
      },
      notes,
    };
  };

  if (cancelled()) {
    return finalize({ verdict: "blocked", blockedReason: "cancelled" });
  }

  /** Conversational and clarification work never staffs the implementation. */
  if (plan.kind === "conversational" || plan.kind === "clarification") {
    return finalize({
      ok: true,
      verdict: plan.kind === "clarification" ? "needs_clarification" : "conversational",
    });
  }

  const acceptanceCriteria = deriveAcceptanceCriteria(
    input.request,
    input.signals?.requirements ?? [],
  );

  /** ⚠️ The Planner already ran for this request; do not bill a duplicate call. */
  if (input.plannerHandoff) {
    handoffs.push(input.plannerHandoff);
    notes.push("planner_reused_from_conversation_path");
  } else {
    handoffs.push(
      buildHandoff({
        taskId: input.taskId,
        runId: input.runId ?? null,
        projectId: input.projectId,
        agent: "planner",
        objective: "Understand the request and state the acceptance criteria.",
        analysis: `Action ${input.action}. ${assessment.requiresClarification ? "Requirements are incomplete." : "Requirements are sufficient to proceed."}`,
        assumptions: input.signals?.requirements ?? [],
        acceptanceCriteria,
        recommendedNextAction: assessment.requiresClarification ? "Clarify before implementing." : "Proceed to the next planned agent.",
        status: "skipped",
      }),
    );
    notes.push("planner_handoff_derived_without_extra_model_call");
  }

  if (assessment.requiresClarification) {
    return finalize({ ok: true, verdict: "needs_clarification" });
  }

  const callAgent = async (
    role: AgentRole,
    cycle: number,
    objective: string,
  ): Promise<{ handoff: AgentHandoff; decision: RoutingDecision } | null> => {
    const key = `${role}:${cycle}`;
    if (cancelled()) {
      notes.push(`review_cancelled:${role}`);
      return null;
    }
    if (invoked.has(key)) {
      notes.push(`duplicate_invocation_refused:${role}`);
      return null;
    }
    if (invocations >= maxInvocations) {
      notes.push(`invocation_ceiling_reached:${role}`);
      return null;
    }
    invoked.add(key);
    invocations += 1;

    const result = await invokeAgent(role, {
      taskId: input.taskId,
      projectId: input.projectId,
      runId: input.runId ?? null,
      originalRequest: input.request,
      objective,
      acceptanceCriteria,
      evidence: currentEvidence,
      priorHandoffs: handoffs.filter((handoff) => handoff.agent !== role),
      changeSummary: currentChangeSummary,
      contextBlock: input.contextBlock ?? null,
    }, {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onProviderAttempt ? { onProviderAttempt: input.onProviderAttempt } : {}),
    });

    /**
     * ⚠️ A provider may return just as Stop is observed. The call was real and
     * its usage stays recorded, but its handoff is a late result: do not add it
     * to the review or persist it as evidence for this run.
     */
    if (cancelled()) {
      notes.push(`review_cancelled_after_call:${role}`);
      return null;
    }

    handoffs.push(result.handoff);
    routing.push(routingAuditRecord(result.decision));
    if (input.persist) {
      try {
        await input.persist(result.handoff, result.decision, cycle);
      } catch {
        /** Persistence failure is reported, never allowed to fabricate success. */
        notes.push(`handoff_persist_failed:${role}`);
      }
    }
    return { handoff: result.handoff, decision: result.decision };
  };

  /**
   * ── Explanation: answer from evidence, never implement ───────────────────
   *
   * The plan may still include an Architect for a complex explanation. Running
   * it keeps the executed set identical to the planned set, and there is no
   * Coder or verify stage because nothing is being changed.
   */
  if (plan.kind === "explanation") {
    const explainStage = stageById(plan, "explain");
    if (explainStage?.agents.includes("architect")) {
      const architect = await callAgent(
        "architect",
        0,
        roleObjective(
          "architect",
          "Explain the existing architecture from the evidence provided. Do not propose or make changes.",
          acceptanceCriteria,
        ),
      );
      if (!architect || architect.handoff.status !== "completed") {
        return finalize({
          verdict: "failed",
          blockedReason: architect ? "architect_agent_failed" : "invocation_ceiling_reached",
        });
      }
    }
    return finalize({ ok: true, verdict: "completed" });
  }

  /** ── Architect stage (only when the plan requires a design review) ───────── */
  const designStage = stageById(plan, "design");
  if (designStage) {
    const architectObjective = roleObjective(
      "architect",
      `Analyse the proposed implementation of this request against the existing system.`,
      acceptanceCriteria,
    );
    const architect = await callAgent("architect", 0, architectObjective);
    if (!architect || architect.handoff.status !== "completed") {
      return finalize({
        verdict: "failed",
        blockedReason: architect ? "architect_agent_failed" : "invocation_ceiling_reached",
      });
    }

    const architectBlocking = blockingFindings(architect.handoff.findings);
    const approvalRequired = designStage.gate === "architect_approval";
    const architectRejected = architectBlocking.length > 0;

    if (approvalRequired && architectRejected) {
      return finalize({
        verdict: "blocked",
        blockedReason: "architect_did_not_approve",
      });
    }
    if (!approvalRequired && architectRejected) {
      /** A non-gated design review still surfaces its blocking findings. */
      notes.push("architect_reported_blocking_findings_without_gate");
    }
  }

  /**
   * ── Implement stage: attach to the EXISTING engine, never replace it ──────
   *
   * ⚠️ THERE IS NO GENERATION CALL IN THIS FILE. When evidence is attached the
   * orchestrator records what the engine durably produced; when it is not, the
   * review either continues as an explicitly review-only pass or blocks because
   * the task required implementation it cannot prove.
   */
  if (stageById(plan, "implement")) {
    notes.push(`coder_mapped_to_existing_pipeline:${coderMapping}`);

    if (!coderEvidence) {
      notes.push("coder_execution_not_attached");
      if (input.coderRequired) {
        return finalize({
          verdict: "blocked",
          blockedReason: "coder_execution_unavailable",
        });
      }
      notes.push("review_only:no_generation_run_was_attached");
    } else {
      coderExecuted = coderEvidence.engineExecuted;
      for (const note of coderEvidence.notes) notes.push(`coder:${note}`);

      handoffs.push(
        buildHandoff({
          taskId: input.taskId,
          runId: coderEvidence.runId,
          projectId: input.projectId,
          agent: "coder",
          modelId: coderEvidence.modelUsed ?? coderEvidence.model,
          provider: coderEvidence.model ? "openrouter" : null,
          routingReason: `existing_generation_engine:${coderEvidence.routing.surface}`,
          contextRefs: input.coderSpec?.contextRefs ?? [],
          objective:
            "Execute the approved scope through the existing generation engine.",
          analysis:
            `The existing generateApp run ${coderEvidence.runId} reported ` +
            `${coderEvidence.evidenceCode} with ${coderEvidence.checkpointCount} checkpoint(s), ` +
            `${coderEvidence.filesWritten} written file(s) and ${coderEvidence.batchCount} batch(es). ` +
            `modelsUsed=${coderEvidence.modelsUsed.join(",") || "unknown"}. ` +
            `engineExecuted=${coderEvidence.engineExecuted}. ` +
            `surfaceModelExecuted=${coderEvidence.surfaceModelExecuted}. ` +
            `The orchestrator did not write source; the engine did.`,
          acceptanceCriteria: input.coderSpec?.acceptanceCriteria ?? acceptanceCriteria,
          recommendedNextAction: coderEvidence.engineExecuted
            ? "Independently review the generated source."
            : "Do not treat this as a completed implementation; no generation evidence exists.",
          status: coderEvidence.cancellationRequested
            ? "blocked"
            : coderEvidence.engineExecuted
              ? "completed"
              : "failed",
          /** The engine's own run row carries its cost; this review is not it. */
          costUsd: null,
          tokenUsage: null,
        }),
      );
      notes.push(`coder_execution:${coderEvidence.evidenceCode}`);

      if (coderEvidence.cancellationRequested) {
        return finalize({ verdict: "blocked", blockedReason: "coder_cancelled" });
      }
      if (!coderEvidence.engineExecuted && input.coderRequired) {
        return finalize({
          verdict: "blocked",
          blockedReason: `coder_${coderEvidence.evidenceCode}`,
        });
      }
      if (!coderEvidence.engineExecuted) {
        notes.push("coder_not_executed_reviewing_saved_source_only");
      }
    }
  }

  /** ── Verify stage, with bounded rework ───────────────────────────────────── */
  const verifyStage = stageById(plan, "verify");
  if (!verifyStage) {
    return finalize({ ok: true, verdict: "completed" });
  }

  const verifyRoles = verifyStage.agents;
  let previousFingerprints: string[] | null = null;
  let evidenceChanged = false;

  for (let cycle = 0; cycle <= plan.maxReworkCycles; cycle += 1) {
    cycles = cycle + 1;
    const priorBlocking = blockingFindings(handoffs.flatMap((handoff) => handoff.findings));

    const objectives: Record<string, string> = {
      reviewer:
        "Review this implementation independently against the request and acceptance criteria. Report only findings you can support with the files provided.",
      tester:
        "Independently validate the acceptance criteria. Separate what was actually executed from what was only added, and name unverified assumptions.",
    };

    const results = await Promise.all(
      verifyRoles.map((role) =>
        callAgent(
          role,
          cycle,
          `${objectives[role] ?? "Complete your assigned responsibility."}${
            priorBlocking.length > 0
              ? ` Previous review cycle reported: ${priorBlocking
                  .map((finding) => `${finding.claim} (required: ${finding.requiredCorrection})`)
                  .join(" | ")}`
              : ""
          }`,
        ),
      ),
    );

    /**
     * ⚠️ THE TWO FAILURES ARE DIFFERENT FACTS. `null` means the call was never
     * made (ceiling or duplicate guard); a non-completed handoff means the call
     * was made and did not produce a review. Reporting both as "agent failed"
     * would hide a spend ceiling behind a provider error.
     */
    const notAttempted = results.some((result) => !result);
    const agentFailed = results.some(
      (result) => result !== null && result.handoff.status !== "completed",
    );
    if (notAttempted || agentFailed) {
      return finalize({
        verdict: "failed",
        blockedReason: notAttempted ? "invocation_ceiling_reached" : "verification_agent_failed",
      });
    }

    const current = results
      .filter((result): result is { handoff: AgentHandoff; decision: RoutingDecision } => result !== null)
      .map((result) => result.handoff);
    const cycleFindings = current.flatMap((handoff) => handoff.findings);

    /** Record disagreement between the verify agents, resolved by evidence. */
    const verifyPositions = positionsFromHandoffs(current);
    const distinctPositions = new Set(verifyPositions.map((position) => position.position));
    if (distinctPositions.size > 1) {
      disagreements.push(
        recordDisagreement(
          "Whether the implementation satisfies the request and acceptance criteria",
          verifyPositions,
        ),
      );
    }

    const decision = reworkDecision({
      cycle,
      maxCycles: plan.maxReworkCycles,
      findings: cycleFindings,
      ...(previousFingerprints ? { previousFingerprints } : {}),
      evidenceChanged,
    });

    if (decision.kind === "complete") {
      return finalize({ ok: true, verdict: "completed" });
    }
    if (decision.kind === "blocked") {
      notes.push(`rework_blocked:${decision.reason}`);
      return finalize({
        verdict: decision.reason === "rework_limit" ? "rework_required" : "blocked",
        blockedReason: decision.reason,
      });
    }

    previousFingerprints = findingFingerprints(blockingFindings(cycleFindings));
    notes.push(`rework_requested:cycle=${decision.cycle}`);

    /**
     * ⚠️ THIS ORCHESTRATOR DOES NOT EDIT SOURCE. In normal generation the caller
     * supplies a bounded hook that invokes the SAME `generateApp` engine and
     * returns refreshed evidence. With no hook the standalone review API keeps
     * its prior behavior: it reports the request and lets the anti-loop guard
     * stop a second identical review.
     */
    if (!input.rework) {
      notes.push("rework_not_attached:evidence_unchanged");
      continue;
    }

    const outcome = await input.rework({
      cycle: decision.cycle,
      findings: cycleFindings,
      reason: decision.reason,
    });
    if (cancelled() || outcome.status === "cancelled") {
      return finalize({ verdict: "blocked", blockedReason: "cancelled" });
    }
    if (outcome.status === "not_applied") {
      notes.push(`rework_not_applied:${outcome.reason}`);
      return finalize({
        verdict: "rework_required",
        blockedReason: `rework_not_applied:${outcome.reason}`,
      });
    }

    const refreshed =
      outcome.evidence.length > 0
        ? outcome.evidence
        : input.refreshEvidence
          ? await input.refreshEvidence()
          : [];
    if (cancelled()) {
      return finalize({ verdict: "blocked", blockedReason: "cancelled" });
    }
    if (refreshed.length === 0) {
      notes.push("rework_evidence_not_refreshed");
      return finalize({
        verdict: "rework_required",
        blockedReason: "rework_evidence_not_refreshed",
      });
    }
    currentEvidence = refreshed;
    currentChangeSummary = outcome.changeSummary ?? currentChangeSummary;
    evidenceChanged = true;
    notes.push(`rework_engine_applied:cycle=${decision.cycle}`);
  }

  return finalize({ verdict: "rework_required", blockedReason: "rework_limit" });
}

/** Roles that will be staffed for a request, used by the API and the docs. */
export function plannedRoles(plan: WorkflowPlan): AgentRole[] {
  return workflowAgentRoles(plan);
}
