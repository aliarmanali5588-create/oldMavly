/**
 * ═══ INDEPENDENT ENGINEERING REVIEW — ONE PROJECT, ADAPTIVE AGENT SET ════════
 *
 * POST runs an adaptive review of a project's CURRENT saved source against an
 * objective. GET reads the durable task journal back.
 *
 * ═══⚠️ WHAT THIS ROUTE IS NOT ════════════════════════════════════════════════
 *
 *   · it is not a generation path: it never writes `project_files`, never admits
 *     a `project_runs` row, never reserves credits and never dispatches work;
 *   · it is not a second pipeline: the Coder role remains `generateApp`, and
 *     this route reviews what that pipeline produced;
 *   · it is not a verification `passed`: an agent saying "approve" is a review
 *     opinion, not a build, a runtime check or a deployment approval.
 *
 * ═══⚠️ OWNERSHIP AND COST ════════════════════════════════════════════════════
 *
 * Ownership is checked through the existing RLS-scoped project lookup before any
 * read. The number of paid agent calls is hard-capped so a review cannot become
 * an unbounded spend.
 */

import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  authFailed,
  checkProjectAccess,
  resolveVcaasContext,
} from "@/app/api/vcaas/_shared";
import { getProject, isStoreFailure, listFiles } from "@/lib/mavly/store";
import { understandAndRoute } from "@/lib/intelligence/intent-service";
import { isActionKind, type ActionKind } from "@/lib/intelligence/contracts";
import { buildHandoff, type AgentHandoff } from "@/lib/intelligence/handoff";
import { chatModelDecision, routingAuditRecord } from "@/lib/intelligence/model-router";
import { runEngineeringReview } from "@/lib/intelligence/orchestrator";
import { planForSignals } from "@/lib/intelligence/task-assessment";
import type { AgentEvidenceFile } from "@/lib/intelligence/review-service";
import { blockingFindings } from "@/lib/intelligence/findings";
import {
  readCoderExecution,
  type CoderExecutionEvidence,
  type CoderExecutionSpec,
} from "@/lib/intelligence/coder-adapter";
import { coderRoutingPlan } from "@/lib/intelligence/coder-routing";
import {
  loadEngineeringContext,
  recordReviewContext,
} from "@/lib/intelligence/context-service";
import {
  beginAgentTask,
  completeAgentTask,
  listAgentHandoffs,
  listAgentTasks,
  recordAgentHandoff,
} from "@/lib/intelligence/store";

export const runtime = "nodejs";
export const maxDuration = 300;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" };

/** Hard ceiling on paid agent calls for one review request. */
const MAX_INVOCATIONS = 7;
const MAX_EVIDENCE_FILES = 40;

function envelope(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ ok: false, data: null, code, error }, { status, headers: NO_STORE });
}

/**
 * Files that must never be sent to a review agent: secrets, local runtime
 * artifacts and Mavly's own agent-control files.
 */
function isExcludedPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.startsWith(".mavly/")) return true;
  if (lower.startsWith(".git/") || lower.includes("node_modules/")) return true;
  if (lower.startsWith(".env") || lower.includes("/.env")) return true;
  if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(lower)) return true;
  if (/\.(pem|key|p12|jks|keystore|apk|aab)$/.test(lower)) return true;
  return false;
}

interface ReviewRequestBody {
  objective: string;
  action: ActionKind | null;
  requirements: string[];
  changeSummary: string | null;
  /** The EXISTING generation run this review covers. Never created here. */
  runId: string | null;
  conversationId: string | null;
  /** True when the caller claims an implementation, not just a review. */
  coderRequired: boolean;
  signals: {
    securitySensitive?: boolean;
    databaseChange?: boolean;
    paymentChange?: boolean;
    crossCutting?: boolean;
    estimatedFiles?: number;
  };
}

function parseBody(raw: Record<string, unknown>): ReviewRequestBody | { error: string } {
  const objective = typeof raw.objective === "string" ? raw.objective.trim().slice(0, 8_000) : "";
  if (!objective) return { error: "An objective is required." };

  const action = typeof raw.action === "string" && isActionKind(raw.action) ? raw.action : null;

  const requirements = Array.isArray(raw.requirements)
    ? raw.requirements
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.slice(0, 400))
        .slice(0, 20)
    : [];

  const changeSummary =
    typeof raw.changeSummary === "string" ? raw.changeSummary.trim().slice(0, 6_000) : null;

  const rawSignals = raw.signals && typeof raw.signals === "object"
    ? (raw.signals as Record<string, unknown>)
    : {};

  const boundedId = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null;
  const runId = boundedId(raw.runId);

  return {
    objective,
    action,
    requirements,
    changeSummary: changeSummary || null,
    runId,
    conversationId: boundedId(raw.conversationId),
    /** Attaching a run implies this review is about an implementation. */
    coderRequired: raw.coderRequired === true || runId !== null,
    signals: {
      securitySensitive: rawSignals.securitySensitive === true,
      databaseChange: rawSignals.databaseChange === true,
      paymentChange: rawSignals.paymentChange === true,
      crossCutting: rawSignals.crossCutting === true,
      ...(typeof rawSignals.estimatedFiles === "number" &&
      Number.isFinite(rawSignals.estimatedFiles)
        ? { estimatedFiles: Math.max(0, Math.floor(rawSignals.estimatedFiles)) }
        : {}),
    },
  };
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ projectId: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { projectId } = await params;
  const denied = await checkProjectAccess(auth.team, projectId);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    return refusal(400, "VALIDATION", "A JSON body is required.");
  }

  const parsedBody = parseBody(body);
  if ("error" in parsedBody) return refusal(400, "VALIDATION", parsedBody.error);

  const project = await getProject(auth.team.userId, projectId);
  if (isStoreFailure(project)) return refusal(404, "NOT_FOUND", "Project not found.");

  const files = await listFiles(projectId);
  if (isStoreFailure(files)) return refusal(500, "UNKNOWN", "Could not read the project source.");
  if (files.data.length === 0) {
    return refusal(409, "NO_SOURCE", "This project has no saved source to review yet.");
  }

  /** The Planner classifies only when the caller did not already provide intent. */
  let action: ActionKind = parsedBody.action ?? "OTHER_SUPPORTED_ACTION";
  let requirements = parsedBody.requirements;
  let needsClarification = false;
  let language = "en";

  if (!parsedBody.action) {
    const route = await understandAndRoute({
      message: parsedBody.objective,
      projectId,
      localeHint: null,
    });
    action = route.intent.action;
    requirements = requirements.length > 0 ? requirements : [...route.intent.requirements];
    needsClarification = route.intent.needsClarification;
    language = route.intent.language.conversationCode;
  }

  const evidence: AgentEvidenceFile[] = files.data
    .filter((file) => !isExcludedPath(file.path))
    .slice(0, MAX_EVIDENCE_FILES)
    .map((file) => ({ path: file.path, content: file.content }));

  if (evidence.length === 0) {
    return refusal(409, "NO_SOURCE", "This project has no reviewable source files.");
  }

  const savedFiles = files.data.map((file) => ({ path: file.path, content: file.content }));

  /**
   * ── Coder routing plan (deterministic, no model call) ────────────────────
   *
   * The task is classified before implementation so a frontend task is
   * designated to the frontend model and a full-stack task is split. This plan
   * is recorded; whether the RUNNING engine used that model is answered below
   * by durable evidence, not by this plan.
   */
  const coderRouting = coderRoutingPlan({
    request: parsedBody.objective,
    requirements,
    changeSummary: parsedBody.changeSummary,
    paths: savedFiles.map((file) => file.path),
  });

  /**
   * ── Attach to the EXISTING generation run ────────────────────────────────
   *
   * ⚠️ THIS ROUTE NEVER ADMITS A RUN. It reads what the existing engine already
   * persisted for the run id the caller supplied. `readCoderExecution` uses the
   * caller's RLS-scoped client and filters by project id as well.
   */
  let coderSpec: CoderExecutionSpec | null = null;
  let coderEvidence: CoderExecutionEvidence | null = null;
  if (parsedBody.runId) {
    coderSpec = {
      projectId,
      runId: parsedBody.runId,
      conversationId: parsedBody.conversationId,
      /** A hash, never the request text. */
      requestRef: createHash("sha256").update(parsedBody.objective, "utf8").digest("hex"),
      idempotencyKey: null,
      plannerSpec: { action, requirements },
      architectConstraints: [],
      contextRefs: evidence.map((file) => file.path),
      acceptanceCriteria: requirements.map((item) => `Requirement satisfied: ${item}`),
      routing: coderRouting,
    };
    coderEvidence = await readCoderExecution(coderSpec);
  }

  /**
   * ── Durable engineering context (best-effort, reported) ──────────────────
   *
   * A missing migration 91 degrades this review; it never breaks it and never
   * pretends the context was persisted.
   */
  const context = await loadEngineeringContext({
    projectId,
    files: savedFiles,
    terms: [parsedBody.objective, action, ...requirements].filter((term) => term.length > 0),
  });

  /** The Planner handoff is derived from the intent above — no duplicate call. */
  const chatDecision = chatModelDecision();
  const plannerHandoff: AgentHandoff = buildHandoff({
    taskId: "pending",
    projectId,
    agent: "planner",
    modelId: chatDecision.modelId,
    provider: chatDecision.provider,
    routingReason: chatDecision.reason,
    contextRefs: evidence.map((file) => file.path),
    objective: parsedBody.objective,
    analysis: `Classified as ${action} in language ${language}.`,
    assumptions: requirements,
    acceptanceCriteria: requirements.length
      ? requirements.map((item) => `Requirement satisfied: ${item}`)
      : [],
    recommendedNextAction: needsClarification
      ? "Ask the user for the missing requirements before reviewing."
      : "Continue with the planned review agents.",
    findings: [],
    status: "completed",
  });

  /**
   * ⚠️ THE TASK ROW RECORDS THE REAL PLAN. Persisting a placeholder assessment
   * would make the audit trail describe a decision that was never made, so the
   * plan is computed first and the durable row carries that same plan.
   *
   * ⚠️ PERSISTENCE IS BEST-EFFORT AND REPORTED. A missing migration must not make
   * the review silently look durable, and it must not fabricate a task id.
   */
  const planned = planForSignals({
    action,
    requirements,
    needsClarification,
    ...parsedBody.signals,
  });

  const taskId = randomUUID();
  const begun = await beginAgentTask({
    projectId,
    objective: parsedBody.objective,
    action,
    assessment: planned.assessment,
    plan: planned.plan,
  });

  const persistedTaskId = "data" in begun ? begun.data : null;
  const persistenceCode = "code" in begun ? begun.code : null;
  const effectiveTaskId = persistedTaskId ?? taskId;

  const result = await runEngineeringReview({
    taskId: effectiveTaskId,
    projectId,
    request: parsedBody.objective,
    action,
    signals: {
      requirements,
      needsClarification,
      ...parsedBody.signals,
    },
    evidence,
    changeSummary: parsedBody.changeSummary,
    contextBlock: context.block,
    coderEvidence,
    coderSpec,
    coderRouting,
    coderRequired: parsedBody.coderRequired,
    plannerHandoff: { ...plannerHandoff, taskId: effectiveTaskId },
    maxInvocations: MAX_INVOCATIONS,
    ...(persistedTaskId
      ? {
          persist: async (handoff: AgentHandoff, decision, cycle: number) => {
            /**
             * ⚠️ THE AUDIT ROW IS BUILT BY THE ROUTER, NOT INLINE. The stored
             * capability/eligible fields are joined strings; rebuilding this
             * object by hand previously passed arrays into string fields.
             */
            await recordAgentHandoff({
              taskId: persistedTaskId,
              handoff,
              decision: routingAuditRecord(decision),
              cycle,
            });
          },
        }
      : {}),
  });

  const blocking = blockingFindings(result.findings);

  if (persistedTaskId) {
    await completeAgentTask({
      taskId: persistedTaskId,
      status:
        result.verdict === "completed"
          ? "completed"
          : result.verdict === "failed"
            ? "failed"
            : "blocked",
      verdict: result.verdict,
      reworkCycles: Math.max(0, result.cycles - 1),
      blocker: result.blockedReason,
      findingsCount: result.findings.length,
      blockingCount: blocking.length,
    });
  }

  /**
   * ⚠️ CONTEXT IS RECORDED AFTER THE VERDICT, WITH `unverified` VALIDATION.
   * A review is not a build, a runtime check or a deployment, so nothing here
   * claims verification.
   */
  const contextRecorded = await recordReviewContext({
    projectId,
    runId: parsedBody.runId,
    taskId: persistedTaskId,
    verdict: result.verdict,
    files: savedFiles,
    affectedPaths: evidence.map((file) => file.path),
    findingsCount: result.findings.length,
    blockingCount: blocking.length,
    decisions: [
      `Review verdict ${result.verdict} for ${action}${
        result.blockedReason ? ` (blocked: ${result.blockedReason})` : ""
      }.`,
      ...(coderEvidence
        ? [`Coder evidence ${coderEvidence.evidenceCode}; engineExecuted=${coderEvidence.engineExecuted}.`]
        : []),
    ],
  });

  return envelope({
    taskId: persistedTaskId,
    persisted: persistedTaskId !== null,
    persistenceCode,
    verdict: result.verdict,
    ok: result.ok,
    blockedReason: result.blockedReason,
    action,
    language,
    assessment: result.assessment,
    plan: {
      kind: result.plan.kind,
      stages: result.plan.stages.map((stage) => ({
        id: stage.id,
        agents: [...stage.agents],
        mode: stage.mode,
        gate: stage.gate,
        purpose: stage.purpose,
      })),
      maxReworkCycles: result.plan.maxReworkCycles,
      requiresIndependentReview: result.plan.requiresIndependentReview,
    },
    coderExecuted: result.coderExecuted,
    coderMapping: result.coderMapping,
    coder: result.coder,
    coderRouting,
    context: {
      status: context.status,
      code: context.code,
      storedDocuments: context.storedDocuments,
      staleWithheld: context.staleDocuments,
      decisions: context.decisions.length,
      notes: context.notes,
      recorded: {
        ok: contextRecorded.ok,
        code: contextRecorded.code,
        notes: contextRecorded.notes,
      },
    },
    invocations: result.invocations,
    plannedInvocations: result.plannedInvocations,
    cycles: result.cycles,
    cost: result.cost,
    findings: result.findings,
    blockingFindings: blocking,
    disagreements: result.disagreements,
    handoffs: result.handoffs.map((handoff) => ({
      agent: handoff.agent,
      modelId: handoff.modelId,
      provider: handoff.provider,
      routingReason: handoff.routingReason,
      status: handoff.status,
      confidence: handoff.confidence,
      findingsCount: handoff.findings.length,
      filesInspected: handoff.filesInspected.length,
      filesChanged: handoff.filesChanged.length,
      totalTokens: handoff.tokenUsage.totalTokens,
      costUsd: handoff.costUsd,
      costKnown: handoff.costKnown,
    })),
    routing: result.routing,
    notes: result.notes,
    /**
     * ⚠️ A review is not a deployment authorization and not a verification
     * `passed`. Stated on the response so no client can present it as one.
     */
    advisoryOnly: true,
  });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ projectId: string }> }) {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return auth.response;
  const { projectId } = await params;
  const denied = await checkProjectAccess(auth.team, projectId);
  if (denied) return denied;

  const taskId = req.nextUrl.searchParams.get("taskId");

  if (taskId) {
    const handoffs = await listAgentHandoffs(taskId);
    if ("code" in handoffs) {
      return refusal(
        handoffs.code === "MIGRATION_REQUIRED" ? 503 : 500,
        handoffs.code,
        handoffs.error,
      );
    }
    return envelope({ taskId, handoffs: handoffs.data });
  }

  const tasks = await listAgentTasks(projectId);
  if ("code" in tasks) {
    return refusal(tasks.code === "MIGRATION_REQUIRED" ? 503 : 500, tasks.code, tasks.error);
  }
  return envelope({ projectId, tasks: tasks.data });
}
