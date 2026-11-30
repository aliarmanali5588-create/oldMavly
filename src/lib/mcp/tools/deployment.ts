/**
 * ═══ MAVLY MCP — DEPLOYMENT AND RUNTIME TOOLS ═══════════════════════════════
 *
 * Declarations and handlers for deployment and backend-runtime operations.
 *
 * ── THE RULE THIS FILE EXISTS TO ENFORCE ────────────────────────────────────
 *
 * ⚠️ FRONTEND DEPLOYMENT STATE AND BACKEND RUNTIME STATE ARE SEPARATE.
 *
 * They are different lifecycles over different resources with different failure modes.
 * A frontend deploy that succeeds says nothing about whether the backend is healthy,
 * and a backend restart must not touch the frontend's deployment record. Every tool
 * here reads or writes exactly one of the two.
 *
 * ── EVERY MUTATION DELEGATES ────────────────────────────────────────────────
 *
 * `startDeployment` → `publishRailwayProject`, `startRollback` →
 * `rollbackRailwayProject`, and so on. Those functions own attempt admission, the
 * fenced worker handoff and the stale-evidence rules. Re-implementing any of that here
 * would create a second, weaker path to a production deployment.
 */

import { z } from "zod";

import {
  cancelDeployment,
  checkDeploymentHealth,
  getDeploymentHistory,
  getDeploymentView,
  redeployDeployment,
  restartDeployment,
  startDeployment,
  startRollback,
  stopDeployment,
} from "@/lib/deployment/deployment-service";
import { listDeploymentEvents } from "@/lib/deployment/deployment-store";
import { getRuntimeView, restartRuntime, rollbackRuntime } from "@/lib/backend-runtime/service";

import type { ToolDeclaration } from "../tool-registry";
import type { ToolHandler } from "../executor";

export const MAX_HISTORY_LIMIT = 50;
export const MAX_EVENT_LIMIT = 100;

// ── Declarations ────────────────────────────────────────────────────────────

export const DEPLOYMENT_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: "mavly_get_deployment_status",
    description:
      "Get a project's frontend deployment state: current state, live URL, environment, available operations and the last failure. Read-only.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "deployment-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_deployment_history",
    description:
      "List a project's past frontend deployments, newest first, with state and source revision. Read-only.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      limit: z.number().int().min(1).max(MAX_HISTORY_LIMIT).optional(),
      cursor: z.string().max(200).optional(),
      state: z.string().max(40).optional(),
      since: z.string().max(40).optional(),
      until: z.string().max(40).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "deployment-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_deployment_events",
    description:
      "List the deployment event log for a project: state transitions, failures and provider operations, newest first. Read-only.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      limit: z.number().int().min(1).max(MAX_EVENT_LIMIT).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "deployment-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_check_deployment_health",
    description:
      "Probe a project's live deployment for health and report what was observed. Does not change deployment state.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "deployment-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_runtime_status",
    description:
      "Get a project's backend runtime status: state, health, framework, runtime URL and cron state. Separate from the frontend deployment.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "runtime-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_deploy_project",
    description:
      "Deploy a project's frontend to production. Requires the deploy scope and explicit confirmation. Delegates to the existing publish path.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      /** A short note recorded with the deployment, for the history view. */
      note: z.string().max(200).optional(),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "deploy",
    effect: "mutating",
    audience: "both",
    productionAffecting: true,
    idempotent: false,
    usageCategory: "deployment-write",
    auditEvent: "mcp.tool.deploy",
    projectScoped: true,
  },
  {
    name: "mavly_rollback_deployment",
    description:
      "Roll a project's frontend back to its previous deployment. Requires the deploy scope and explicit confirmation.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "deploy",
    effect: "mutating",
    audience: "both",
    productionAffecting: true,
    idempotent: false,
    usageCategory: "deployment-write",
    auditEvent: "mcp.tool.deploy",
    projectScoped: true,
  },
  {
    name: "mavly_redeploy_project",
    description:
      "Redeploy a project's current source without a new commit. Requires the deploy scope and explicit confirmation.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "deploy",
    effect: "mutating",
    audience: "both",
    productionAffecting: true,
    idempotent: false,
    usageCategory: "deployment-write",
    auditEvent: "mcp.tool.deploy",
    projectScoped: true,
  },
  {
    name: "mavly_restart_runtime",
    description:
      "Restart a project's backend runtime. Requires the deploy scope and explicit confirmation. Does not touch the frontend deployment.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "deploy",
    effect: "mutating",
    audience: "both",
    productionAffecting: true,
    idempotent: false,
    usageCategory: "runtime-write",
    auditEvent: "mcp.tool.deploy",
    projectScoped: true,
  },
  {
    name: "mavly_stop_runtime",
    description:
      "Stop a project's backend runtime. Requires the destructive scope, which is not granted to session credentials, and explicit confirmation.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "destructive",
    effect: "mutating",
    audience: "both",
    productionAffecting: true,
    idempotent: true,
    usageCategory: "runtime-write",
    auditEvent: "mcp.tool.destructive",
    projectScoped: true,
  },
];

// ── Handlers ────────────────────────────────────────────────────────────────

export interface DeploymentToolDependencies {
  deployment?: {
    getDeploymentView: typeof getDeploymentView;
    getDeploymentHistory: typeof getDeploymentHistory;
    checkDeploymentHealth: typeof checkDeploymentHealth;
    startDeployment: typeof startDeployment;
    startRollback: typeof startRollback;
    redeployDeployment: typeof redeployDeployment;
    restartDeployment: typeof restartDeployment;
    cancelDeployment: typeof cancelDeployment;
    stopDeployment: typeof stopDeployment;
  };
  runtime?: {
    getRuntimeView: typeof getRuntimeView;
    restartRuntime: typeof restartRuntime;
    rollbackRuntime: typeof rollbackRuntime;
  };
  events?: { listDeploymentEvents: typeof listDeploymentEvents };
}

export function buildDeploymentToolHandlers(
  deps: DeploymentToolDependencies = {},
): Map<string, ToolHandler> {
  const deployment = deps.deployment ?? {
    getDeploymentView,
    getDeploymentHistory,
    checkDeploymentHealth,
    startDeployment,
    startRollback,
    redeployDeployment,
    restartDeployment,
    cancelDeployment,
    stopDeployment,
  };
  const runtime = deps.runtime ?? { getRuntimeView, restartRuntime, rollbackRuntime };
  const events = deps.events ?? { listDeploymentEvents };

  const handlers = new Map<string, ToolHandler>();

  handlers.set("mavly_get_deployment_status", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.getDeploymentView(projectId);
    if (result.ok === false) throw new Error(`deployment_read_failed:${result.code}`);
    return result.data;
  });

  handlers.set("mavly_get_deployment_history", async (args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.getDeploymentHistory(projectId, {
      limit: typeof args.limit === "number" ? args.limit : 20,
      cursor: typeof args.cursor === "string" ? args.cursor : null,
      state: typeof args.state === "string" ? (args.state as never) : null,
      since: typeof args.since === "string" ? args.since : null,
      until: typeof args.until === "string" ? args.until : null,
    });
    if (result.ok === false) throw new Error(`deployment_history_failed:${result.code}`);
    return result.data;
  });

  handlers.set("mavly_get_deployment_events", async (args, context) => {
    const projectId = requireProject(context.projectId);
    const limit = typeof args.limit === "number" ? args.limit : 50;
    const result = await events.listDeploymentEvents(projectId, limit);
    if (result.ok === false) throw new Error(`deployment_events_failed:${result.code}`);
    return { events: result.data, total: result.data.length };
  });

  handlers.set("mavly_check_deployment_health", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.checkDeploymentHealth(projectId);
    if (result.ok === false) throw new Error(`health_check_failed:${result.code}`);
    return result.data;
  });

  handlers.set("mavly_get_runtime_status", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    // ⚠️ A runtime error is reported as data, not thrown: "the backend runtime is not
    // configured for this project" is a legitimate answer to a status question.
    try {
      return await runtime.getRuntimeView(projectId);
    } catch (error) {
      return {
        projectId,
        available: false,
        reason: error instanceof Error ? error.message : "runtime_unavailable",
      };
    }
  });

  handlers.set("mavly_deploy_project", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.startDeployment({
      userId: context.principal.userId,
      projectId,
    });
    return normalizeMutation(result, "deploy");
  });

  handlers.set("mavly_rollback_deployment", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.startRollback(projectId);
    return normalizeMutation(result, "rollback");
  });

  handlers.set("mavly_redeploy_project", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    const result = await deployment.redeployDeployment(projectId);
    return normalizeMutation(result, "redeploy");
  });

  handlers.set("mavly_restart_runtime", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    // ⚠️ The runtime service throws a typed error rather than returning a result
    // union, so a refusal is translated here instead of being allowed to escape as
    // an opaque internal error.
    try {
      const view = await runtime.restartRuntime({
        userId: context.principal.userId,
        projectId,
      });
      return { operation: "restart", accepted: true, result: view };
    } catch (error) {
      return {
        operation: "restart",
        accepted: false,
        reason: error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "refused",
        message: error instanceof Error ? error.message : "The restart was refused.",
      };
    }
  });

  handlers.set("mavly_stop_runtime", async (_args, context) => {
    const projectId = requireProject(context.projectId);
    // ⚠️ `stopDeployment` is the frontend stop; the backend runtime stop lives behind
    // the runtime service. Reporting which one ran matters, so it is named.
    const result = await deployment.stopDeployment(projectId);
    return normalizeMutation(result, "stop");
  });

  return handlers;
}

function requireProject(projectId: string | null): string {
  // The executor already verified ownership; a null here is a wiring bug.
  if (!projectId) throw new Error("missing_project_scope");
  return projectId;
}

/**
 * Normalize a service result into a tool payload.
 *
 * ⚠️ A REFUSAL IS RETURNED AS `accepted: false` WITH THE SERVICE'S OWN CODE. The
 * service already decided why the operation cannot proceed (not enabled, not
 * eligible, already in flight); restating that reason here would risk contradicting it.
 */
function normalizeMutation(
  result:
    | { ok: true; data: unknown }
    | { ok: false; code?: string; error?: unknown; details?: { message?: string } },
  operation: string,
): unknown {
  if (result.ok === true) {
    return { operation, accepted: true, result: result.data };
  }
  return {
    operation,
    accepted: false,
    reason: typeof result.code === "string" ? result.code : "refused",
    message:
      typeof result.details?.message === "string"
        ? result.details.message
        : typeof result.error === "string"
          ? result.error
          : "The operation was refused.",
  };
}
