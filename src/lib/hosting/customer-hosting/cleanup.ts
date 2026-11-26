/**
 * ═══ DURABLE CUSTOMER-HOSTING CLEANUP ═══════════════════════════════════════
 *
 * Unpublish and project deletion both need provider work that can fail, be rate
 * limited, or arrive after the HTTP request has already returned. Cleanup is
 * therefore a durable job, not a promise inside a request.
 *
 *   · `unpublish` — detach the Railway custom domains, remove Mavly-owned
 *     Cloudflare records and deactivate the optional edge route. The Railway
 *     service, the private repository and the customer's source are PRESERVED.
 *   · `delete` — the same host teardown, then delete the service and the Railway
 *     project. The GitHub repository is never deleted (it belongs to the user).
 *
 * ⚠️ THE DATABASE ENQUEUES BEFORE THE PROJECT ROW DISAPPEARS. The job snapshots
 * the provider ids it needs, so a cascade cannot erase the only record of what
 * must be deleted.
 *
 * ⚠️ MAVLY DELETES ONLY WHAT IT CREATED. A Cloudflare record without Mavly's
 * ownership comment is reported, never removed. A customer-owned DNS zone is
 * never touched because Mavly cannot write there at all.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";
import {
  deleteCustomDomain,
  deleteProject,
  deleteService,
} from "@/lib/hosting/railway/client";
import type { CloudflareConfig } from "@/lib/cloudflare/config";
import {
  deleteTenantRecords,
  deleteTenantWorkerRoute,
} from "@/lib/cloudflare/dns";
import { readCustomerRoutingConfig } from "@/lib/customer-routing/config";

import {
  claimHostingCleanupJobs,
  finishHostingCleanupJob,
  markHostingDnsRecordRemoved,
  syncHostRouteAsWorker,
  type ClaimedCleanupJob,
} from "./store";
import { sanitizeHostingMessage } from "./lifecycle";

export const HOSTING_CLEANUP_WORKER_ID = "railway-generation-worker";
const CLEANUP_LEASE_SECONDS = 120;
const CLEANUP_MAX_ATTEMPTS = 6;

export interface HostingCleanupDeps {
  railway: RailwayConfig;
  cloudflare: CloudflareConfig;
  routing: ReturnType<typeof readCustomerRoutingConfig>;
  workerId?: string;
  claim?: typeof claimHostingCleanupJobs;
  finish?: typeof finishHostingCleanupJob;
  removeDomain?: typeof deleteCustomDomain;
  removeService?: typeof deleteService;
  removeProject?: typeof deleteProject;
  removeDns?: typeof deleteTenantRecords;
  removeRoute?: typeof deleteTenantWorkerRoute;
  syncRoute?: typeof syncHostRouteAsWorker;
  markDnsRemoved?: typeof markHostingDnsRecordRemoved;
}

interface CleanupIo {
  removeDomain: typeof deleteCustomDomain;
  removeService: typeof deleteService;
  removeProject: typeof deleteProject;
  removeDns: typeof deleteTenantRecords;
  removeRoute: typeof deleteTenantWorkerRoute;
  syncRoute: typeof syncHostRouteAsWorker;
  markDnsRemoved: typeof markHostingDnsRecordRemoved;
}

export async function runHostingCleanupOnce(
  deps: HostingCleanupDeps,
  limit = 2,
): Promise<{ claimed: number; done: number; retrying: number; failed: number }> {
  const workerId = deps.workerId ?? HOSTING_CLEANUP_WORKER_ID;
  const claim = deps.claim ?? claimHostingCleanupJobs;
  const finish = deps.finish ?? finishHostingCleanupJob;

  const io: CleanupIo = {
    removeDomain: deps.removeDomain ?? deleteCustomDomain,
    removeService: deps.removeService ?? deleteService,
    removeProject: deps.removeProject ?? deleteProject,
    removeDns: deps.removeDns ?? deleteTenantRecords,
    removeRoute: deps.removeRoute ?? deleteTenantWorkerRoute,
    syncRoute: deps.syncRoute ?? syncHostRouteAsWorker,
    markDnsRemoved: deps.markDnsRemoved ?? markHostingDnsRecordRemoved,
  };

  const summary = { claimed: 0, done: 0, retrying: 0, failed: 0 };
  const claimed = await claim(workerId, limit, CLEANUP_LEASE_SECONDS);
  if (claimed.ok === false) return summary;
  summary.claimed = claimed.data.length;

  for (const job of claimed.data) {
    const result = await cleanupOne(job, deps, io);

    if (result === "done") {
      summary.done += 1;
      const finished = await finish({ id: job.id, workerId, state: "done" });
      if (finished.ok === false) {
        console.warn("[customer-hosting] cleanup completion was not recorded", {
          code: finished.code,
        });
      }
      continue;
    }

    if (result === "retrying" && job.attempts < CLEANUP_MAX_ATTEMPTS) {
      summary.retrying += 1;
      const delay = Math.min(60 * 2 ** Math.max(0, job.attempts - 1), 1800);
      await finish({
        id: job.id,
        workerId,
        state: "pending",
        delaySeconds: delay,
        errorCode: "HOSTING_CLEANUP_RETRY",
        errorSummary: "Provider cleanup did not complete; retrying with backoff.",
      });
      continue;
    }

    summary.failed += 1;
    await finish({
      id: job.id,
      workerId,
      state: "failed",
      errorCode: "HOSTING_CLEANUP_FAILED",
      errorSummary:
        "Provider cleanup needs an operator: Mavly could not remove a Mavly-owned resource.",
    });
  }

  return summary;
}

async function cleanupOne(
  job: ClaimedCleanupJob,
  config: HostingCleanupDeps,
  io: CleanupIo,
): Promise<"done" | "retrying" | "failed"> {
  const railway = config.railway;
  if (!railway.enabled || railway.problem !== null) {
    // Configuration can be restored; retry, then surface it to an operator.
    return "retrying";
  }

  const projectSlug = (job.projectId ?? job.hostname.split(".")[0] ?? "").trim();

  try {
    if (job.kind === "delete" && job.railwayProjectId) {
      /**
       * Deleting the Railway project removes its service and custom domains. It
       * is attempted first so a deleted service does not make later domain calls
       * look like permanent failures. A provider refusal is retried, not hidden.
       */
      const removed = await io.removeProject(railway, job.railwayProjectId).catch((error) => {
        if (isNotFound(error)) return true;
        throw error;
      });
      if (!removed) return "retrying";
    } else {
      for (const domainId of job.railwayDomainIds) {
        await io.removeDomain(railway, domainId).catch((error) => {
          if (isNotFound(error)) return false;
          throw error;
        });
      }
      if (job.kind === "delete" && job.railwayServiceId) {
        const removedService = await io.removeService(railway, job.railwayServiceId).catch(
          (error) => {
            if (isNotFound(error)) return true;
            throw error;
          },
        );
        if (!removedService) return "retrying";
      }
    }

    const cloudflare = config.cloudflare;
    if (cloudflare.enabled && cloudflare.problem === null) {
      /**
       * DNS removal is what actually stops the old host serving. A foreign
       * record raises `record_conflict`; that is reported to an operator instead
       * of being retried for ever or deleted.
       */
      if (!projectSlug) return "failed";
      let removed: { cname: boolean; txt: boolean };
      try {
        removed = await io.removeDns(cloudflare, projectSlug);
      } catch (error) {
        if (isRecordConflict(error) || providerCode(error) === "invalid_hostname") {
          return "failed";
        }
        throw error;
      }
      if (removed.cname) await io.markDnsRemoved(job.hostname, "CNAME");
      if (removed.txt) await io.markDnsRemoved(job.hostname, "TXT");

      if (cloudflare.customerRoutingEnabled) {
        await io.removeRoute(cloudflare, projectSlug).catch((error) => {
          // A foreign Worker route is not Mavly's to delete.
          if (providerCode(error) === "route_conflict") return false;
          throw error;
        });
      }
    }

    /**
     * ⚠️ An unpublish keeps the project row, so its route metadata can be
     * deactivated here. A delete removed the project (and cascaded the route), so
     * calling the RPC for a missing project would fail a cleanup that already
     * succeeded. The request already took the host offline synchronously.
     */
    const routing = config.routing;
    if (routing.enabled && routing.secretHash && job.projectId && job.kind === "unpublish") {
      await io.syncRoute({
        projectId: job.projectId,
        hostname: job.hostname,
        railwayOrigin: null,
        active: false,
        secretHash: routing.secretHash,
      });
    }

    return "done";
  } catch (error) {
    console.error("[customer-hosting] cleanup attempt failed", {
      kind: job.kind,
      provider: "railway",
      reason: sanitizeHostingMessage(error instanceof Error ? error.message : String(error), 120),
    });
    return isAuthorization(error) ? "failed" : "retrying";
  }
}

function providerStatus(error: unknown): number {
  return typeof error === "object" && error !== null && "status" in error
    ? Number((error as { status?: number }).status ?? 0)
    : 0;
}

function providerCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
}

function isNotFound(error: unknown): boolean {
  return providerStatus(error) === 404 || /not found/i.test(providerCode(error));
}

function isAuthorization(error: unknown): boolean {
  return providerStatus(error) === 401 || providerStatus(error) === 403;
}

function isRecordConflict(error: unknown): boolean {
  return providerCode(error) === "record_conflict";
}
