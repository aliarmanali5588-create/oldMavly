/**
 * ═══ CUSTOMER HOSTING RECONCILER ════════════════════════════════════════════
 *
 * The server-side owner of "what happened to that publish?". It is executed by
 * the Railway worker over an authenticated loopback tick and never by a browser.
 *
 *   1. claim in-flight attempts under a short lease (`FOR UPDATE SKIP LOCKED`);
 *   2. adopt only provider resources whose identity is deterministic (service
 *      name) or already persisted; it never guesses a deployment from the top of
 *      a newest-first list;
 *   3. read Railway's deployment, routing-DNS and certificate state;
 *   4. repair Mavly-owned Cloudflare records when they are missing;
 *   5. run Mavly's own HTTPS probe;
 *   6. write the next lifecycle and the project's current deployment mapping in
 *      ONE fenced database call;
 *   7. release with bounded backoff on a transient provider failure, or record a
 *      terminal failure after the attempt budget.
 *
 * ⚠️ NO FABRICATED SUCCESS. `ready` is written only by `evaluateHostingLifecycle`
 * when every fact is present. A deployment Railway accepted but never built stays
 * `building` and eventually fails with a truthful code.
 *
 * ⚠️ NO DUPLICATE PROVIDER WORK. The reconciler never creates a Railway service
 * or deployment; it only adopts or observes. Creation stays in the publish path,
 * which persists its identifiers before deploying.
 */

import {
  getCustomDomainStatus,
  getDeployment,
  listProjectEnvironments,
  listProjectServices,
  listServiceDomains,
  type RailwayCustomDomainStatus,
} from "@/lib/hosting/railway/client";
import type { RailwayConfig } from "@/lib/hosting/railway/config";
import type { CloudflareConfig } from "@/lib/cloudflare/config";
import {
  upsertTenantCname,
  upsertTenantVerificationTxt,
} from "@/lib/cloudflare/dns";
import {
  railwayOriginFromTarget,
  type CustomerRoutingConfig,
} from "@/lib/customer-routing/config";

import {
  applyHostingAttemptResult,
  claimHostingAttempts,
  recordHostingDnsRecord,
  releaseHostingAttempt,
  syncHostRouteAsWorker,
  verifyHostingAttemptOwner,
  type ClaimedHostingAttempt,
  type HostingAttemptPatch,
  type HostingStoreResult,
} from "./store";
import {
  classifyHostingFailure,
  evaluateHostingLifecycle,
  hostingAttemptExpired,
  hostingRetryDelaySeconds,
  HOSTING_MAX_RETRIES,
  sanitizeHostingMessage,
  type HostingLifecycle,
} from "./lifecycle";
import { customerHostname, railwayServiceName } from "./naming";
import { probeCustomerSite } from "./site-health";

export const HOSTING_WORKER_ID = "railway-generation-worker";
const RECONCILE_LEASE_SECONDS = 120;
const ADOPTION_GRACE_MS = 2 * 60_000;

export interface HostingReconcileDeps {
  railway: RailwayConfig;
  cloudflare: CloudflareConfig;
  routing: CustomerRoutingConfig;
  workerId?: string;
  now?: () => number;
  /** Injectable seams (tests supply fakes; production uses the real wrappers). */
  claim?: typeof claimHostingAttempts;
  verifyOwner?: typeof verifyHostingAttemptOwner;
  apply?: typeof applyHostingAttemptResult;
  release?: typeof releaseHostingAttempt;
  readDeployment?: typeof getDeployment;
  readDomain?: typeof getCustomDomainStatus;
  listServices?: typeof listProjectServices;
  listEnvironments?: typeof listProjectEnvironments;
  listDomains?: typeof listServiceDomains;
  probe?: (projectId: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  writeCname?: typeof upsertTenantCname;
  writeTxt?: typeof upsertTenantVerificationTxt;
  syncRoute?: typeof syncHostRouteAsWorker;
  recordDns?: typeof recordHostingDnsRecord;
}

export type ReconcileOutcome =
  | "ready"
  | "advanced"
  | "retrying"
  | "failed"
  | "skipped";

function storeFailed<T>(result: HostingStoreResult<T>): result is { ok: false; code: string; error: string } {
  return result.ok === false;
}

function patchFromDomain(domain: RailwayCustomDomainStatus | null): HostingAttemptPatch {
  const records = domain?.dns ?? [];
  return {
    dns_status: domain
      ? domain.dnsValid
        ? "valid"
        : (records[0]?.status.toLowerCase() ?? "pending")
      : null,
    certificate_status: domain?.certificateStatus ?? null,
  };
}

/**
 * Reconcile one claimed attempt. Pure decision logic with injected I/O, so the
 * transition rules can be exercised without Railway, Cloudflare or Supabase.
 */
export async function reconcileHostingAttempt(
  attempt: ClaimedHostingAttempt,
  deps: HostingReconcileDeps,
): Promise<{ outcome: ReconcileOutcome; detail?: string }> {
  const workerId = deps.workerId ?? HOSTING_WORKER_ID;
  const now = deps.now ?? Date.now;
  const apply = deps.apply ?? applyHostingAttemptResult;
  const verifyOwner = deps.verifyOwner ?? verifyHostingAttemptOwner;
  const release = deps.release ?? releaseHostingAttempt;
  const readDeployment = deps.readDeployment ?? getDeployment;
  const readDomain = deps.readDomain ?? getCustomDomainStatus;
  const listServices = deps.listServices ?? listProjectServices;
  const listEnvironments = deps.listEnvironments ?? listProjectEnvironments;
  const listDomains = deps.listDomains ?? listServiceDomains;
  const probe = deps.probe ?? probeCustomerSite;
  const writeCname = deps.writeCname ?? upsertTenantCname;
  const writeTxt = deps.writeTxt ?? upsertTenantVerificationTxt;
  const syncRoute = deps.syncRoute ?? syncHostRouteAsWorker;
  const recordDns = deps.recordDns ?? recordHostingDnsRecord;

  if (hostingAttemptExpired(attempt.startedAt, now())) {
    await apply({
      id: attempt.id,
      workerId,
      lifecycle: "failed",
      patch: {
        error_code: "HOSTING_TIMED_OUT",
        error_summary: "The deployment did not become live before the hosting deadline.",
      },
    });
    return { outcome: "failed", detail: "deadline" };
  }

  const projectId = attempt.projectId;
  /**
   * ⚠️ OWNERSHIP IS RE-PROVEN BEFORE ANY READ OR WRITE. The claim RPC already
   * restricted the row to service_role, and the attempt was created by an
   * owner-checked RPC; this second check makes a stale or tampered row harmless.
   */
  if (!(await verifyOwner(projectId, attempt.ownerId))) {
    return { outcome: "skipped", detail: "owner_mismatch" };
  }
  let railwayProjectId = attempt.railwayProjectId;
  let railwayServiceId = attempt.railwayServiceId;
  let railwayDeploymentId = attempt.railwayDeploymentId;
  let customDomainId = attempt.customDomainId;

  try {
    if (!deps.railway.enabled || deps.railway.problem !== null) {
      return { outcome: "skipped", detail: "railway_not_configured" };
    }
    if (!railwayProjectId) {
      // The publish path persists ids before deploying. A row without a project id
      // is either queued work the publish path still owns, or an attempt that died
      // before its first provider call.
      if (now() - Date.parse(attempt.startedAt) < ADOPTION_GRACE_MS) {
        return { outcome: "skipped", detail: "awaiting_publish" };
      }
      return await failAttempt(apply, attempt, workerId, {
        code: "HOSTING_PROVISIONING_STALLED",
        summary: "The publish stopped before a Railway project was recorded.",
      });
    }

    if (!railwayServiceId) {
      const services = await listServices(deps.railway, railwayProjectId);
      const match = services.find((service) => service.name === railwayServiceName(projectId));
      if (!match) {
        return { outcome: "skipped", detail: "awaiting_service" };
      }
      railwayServiceId = match.id;
      const advanced = await apply({
        id: attempt.id,
        workerId,
        lifecycle: "creating_service",
        patch: { railway_service_id: railwayServiceId },
      });
      if (storeFailed(advanced) || advanced.data !== true) return { outcome: "skipped" };
    }

    if (!attempt.railwayEnvironmentId) {
      /**
       * A crash between the environment read and its checkpoint leaves the service
       * attached to a real environment. Adopt it by name rather than failing a
       * deployment whose provider resources already exist.
       */
      const environments = await listEnvironments(deps.railway, railwayProjectId);
      const environment =
        environments.find((entry) => entry.name.toLowerCase() === "production") ??
        environments[0];
      if (!environment) {
        return { outcome: "skipped", detail: "awaiting_environment" };
      }
      const advanced = await apply({
        id: attempt.id,
        workerId,
        lifecycle: "creating_service",
        patch: { railway_environment_id: environment.id },
      });
      if (storeFailed(advanced) || advanced.data !== true) return { outcome: "skipped" };
    }

    if (!railwayDeploymentId) {
      /**
       * Railway's deployment list is newest-first and does not prove which commit
       * produced an entry. Taking `deployments[0]` could mark a manual or newer
       * deployment as this attempt's success. A publish that deployed but died
       * before its checkpoint must therefore fail with a truthful code; the
       * operator can reopen the immutable attempt after the persisted state is
       * reconciled, rather than the worker inventing a deployment identity.
       */
      if (now() - Date.parse(attempt.startedAt) < ADOPTION_GRACE_MS) {
        return { outcome: "skipped", detail: "awaiting_deployment_checkpoint" };
      }
      return await failAttempt(apply, attempt, workerId, {
        code: "HOSTING_DEPLOYMENT_NOT_RECORDED",
        summary: "Railway did not record a deployment id for this attempt.",
      });
    }

    const deployment = await readDeployment(deps.railway, railwayDeploymentId);
    /**
     * A reopened attempt keeps its original provider ids. Railway's deployment
     * timestamp is the only local evidence that the observed deployment belongs
     * to THIS attempt; if it predates the attempt, stale DNS/TLS/health evidence
     * must never be promoted to `ready` for a new publish.
     */
    const deploymentCreatedAt = Date.parse(deployment.createdAt ?? "");
    const attemptStartedAt = Date.parse(attempt.startedAt);
    if (
      !Number.isFinite(deploymentCreatedAt) ||
      !Number.isFinite(attemptStartedAt) ||
      deploymentCreatedAt < attemptStartedAt - 60_000 ||
      deploymentCreatedAt > now() + 300_000
    ) {
      return await failAttempt(apply, attempt, workerId, {
        code: "HOSTING_DEPLOYMENT_NOT_FOR_ATTEMPT",
        summary: "The recorded Railway deployment was not created by this deployment attempt.",
      });
    }

    /**
     * Adopt a custom-domain id that the publish path attached but failed to
     * checkpoint. The hostname is always the project-derived one; the worker
     * never guesses a domain from another project or from a literal in the row.
     */
    if (
      !customDomainId &&
      railwayProjectId &&
      railwayServiceId &&
      attempt.railwayEnvironmentId &&
      attempt.hostname
    ) {
      const domains = await listDomains(deps.railway, {
        projectId: railwayProjectId,
        environmentId: attempt.railwayEnvironmentId,
        serviceId: railwayServiceId,
      });
      const match = domains.find(
        (entry) =>
          entry.kind === "custom" &&
          entry.domain.toLowerCase() === attempt.hostname?.toLowerCase(),
      );
      if (match) {
        customDomainId = match.id;
        const adoptionLifecycle = (
          ["verifying_dns", "issuing_certificate", "verifying_site"] as string[]
        ).includes(attempt.lifecycle)
          ? attempt.lifecycle
          : "configuring_domain";
        const adopted = await apply({
          id: attempt.id,
          workerId,
          lifecycle: adoptionLifecycle,
          patch: { custom_domain_id: customDomainId },
        });
        if (storeFailed(adopted) || adopted.data !== true) return { outcome: "skipped" };
      } else if (now() - attemptStartedAt >= ADOPTION_GRACE_MS) {
        return await failAttempt(apply, attempt, workerId, {
          code: "HOSTING_DOMAIN_NOT_RECORDED",
          summary: "Railway did not record a custom domain for this deployment attempt.",
        });
      } else {
        return { outcome: "skipped", detail: "awaiting_domain_checkpoint" };
      }
    }

    let domain: RailwayCustomDomainStatus | null = null;
    if (railwayProjectId && attempt.hostname) {
      try {
        domain = await readPlatformDomain(deps, attempt, customDomainId, readDomain);
      } catch (error) {
        return await releaseWithError(apply, release, attempt, workerId, error, "DOMAIN");
      }
    }

    /**
     * Repair Mavly-owned DNS when the publish died between the Railway domain
     * attach and the Cloudflare write. Both writes are idempotent and refuse to
     * touch a record Mavly does not own.
     */
    if (domain && deps.cloudflare.enabled && deps.cloudflare.problem === null) {
      const dnsTarget = domain.dns[0]?.requiredValue ?? null;
      const token = domain.verificationToken;
      if (dnsTarget && attempt.hostname) {
        try {
          const cname = await writeCname(deps.cloudflare, {
            projectId,
            target: dnsTarget,
            ...(deps.cloudflare.customerRoutingEnabled ? { proxied: true } : {}),
          });
          await recordDns({
            projectId,
            hostname: attempt.hostname,
            recordName: attempt.hostname,
            recordType: "CNAME",
            recordValue: dnsTarget,
            providerRecordId: cname.record.id,
          });
        } catch (error) {
          return await releaseWithError(apply, release, attempt, workerId, error, "DNS");
        }
      }
      if (token && attempt.hostname) {
        try {
          const txt = await writeTxt(deps.cloudflare, {
            projectId,
            verificationToken: token,
          });
          await recordDns({
            projectId,
            hostname: attempt.hostname,
            recordName: `_railway-verify.${attempt.hostname}`,
            recordType: "TXT",
            recordValue: `railway-verify=${token}`,
            providerRecordId: txt.record.id,
          });
        } catch (error) {
          return await releaseWithError(apply, release, attempt, workerId, error, "DNS");
        }
      }
    }

    const facts = {
      deploymentStatus: deployment.status,
      dnsValid: domain ? domain.dnsValid : null,
      certificateIssued: domain ? domain.certificateIssued : null,
      /** The platform hostname is Mavly-owned; ownership is proven by derivation. */
      ownershipVerified: true,
      healthOk: null as boolean | null,
    };

    let { lifecycle } = evaluateHostingLifecycle(facts);

    if (facts.deploymentStatus === "SUCCESS") {
      if (!domain?.dnsValid) {
        lifecycle = "verifying_dns";
      } else if (!domain.certificateIssued) {
        lifecycle = "issuing_certificate";
      } else {
        const health = await probe(projectId);
        if (health.ok === true) {
          facts.healthOk = true;
          lifecycle = "ready";
        } else {
          lifecycle = "verifying_site";
        }
      }
    }

    if (lifecycle === "failed") {
      return await failAttempt(apply, attempt, workerId, {
        code: "RAILWAY_DEPLOY_FAILED",
        summary: `Railway reported ${deployment.status} for this deployment.`,
      });
    }

    /**
     * ⚠️ A FAILED HEALTH PROBE IS RETRYABLE, NOT A DEAD DEPLOYMENT. DNS may still
     * be propagating at the edge or the container may still be starting. It gets
     * the bounded retry budget and only then becomes a terminal failure.
     */
    if (lifecycle === "verifying_site") {
      if (attempt.retryCount >= HOSTING_MAX_RETRIES) {
        return await failAttempt(apply, attempt, workerId, {
          code: "RAILWAY_APP_HEALTH_FAILED",
          summary: "Railway deployed the app, but Mavly's HTTPS health check did not succeed.",
        });
      }
      const released = await release({
        id: attempt.id,
        workerId,
        delaySeconds: hostingRetryDelaySeconds(attempt.retryCount),
        errorCode: "HOSTING_HEALTH_PENDING",
        errorSummary: "The deployment is live; the public HTTPS check has not succeeded yet.",
      });
      return storeFailed(released) ? { outcome: "skipped" } : { outcome: "retrying" };
    }

    if (lifecycle === "ready") {
      /**
       * Optional edge routing is opt-in. When it is enabled, allow-list state must
       * be synchronized before the host can be called live.
       */
      if (deps.routing.enabled) {
        if (!deps.routing.secretHash) {
          return await failAttempt(apply, attempt, workerId, {
            code: "CUSTOMER_ROUTING_NOT_CONFIGURED",
            summary: "Customer routing is enabled but its server-side secret is missing.",
          });
        }
        const origin = railwayOriginFromTarget(domain?.dns[0]?.requiredValue);
        const route = await syncRoute({
          projectId,
          hostname: attempt.hostname ?? customerHostname(projectId),
          railwayOrigin: origin,
          active: true,
          secretHash: deps.routing.secretHash,
        });
        if (storeFailed(route) || route.data !== true) {
          return await releaseWithError(
            apply,
            release,
            attempt,
            workerId,
            new Error("The customer route could not be activated."),
            "ROUTE",
          );
        }
      }
    }

    const applied = await apply({
      id: attempt.id,
      workerId,
      lifecycle,
      patch: {
        ...(railwayServiceId ? { railway_service_id: railwayServiceId } : {}),
        ...(railwayDeploymentId ? { railway_deployment_id: railwayDeploymentId } : {}),
        ...(customDomainId ? { custom_domain_id: customDomainId } : {}),
        ...patchFromDomain(domain),
        ...(facts.healthOk === true ? { health_status: "ok" } : {}),
      },
    });
    if (storeFailed(applied) || applied.data !== true) {
      return { outcome: "skipped", detail: "lease_lost" };
    }

    return { outcome: lifecycle === "ready" ? "ready" : "advanced" };
  } catch (error) {
    return await releaseWithError(apply, release, attempt, workerId, error, "PROVIDER");
  }
}

async function readPlatformDomain(
  deps: HostingReconcileDeps,
  attempt: ClaimedHostingAttempt,
  customDomainId: string | null,
  readDomain: typeof getCustomDomainStatus,
): Promise<RailwayCustomDomainStatus | null> {
  if (!customDomainId || !attempt.railwayProjectId) return null;
  try {
    return await readDomain(deps.railway, {
      id: customDomainId,
      projectId: attempt.railwayProjectId,
    });
  } catch {
    /**
     * A provider read failure is NOT the same as "no domain". It is thrown so
     * the caller can apply the bounded retry policy instead of waiting silently
     * until the attempt deadline.
     */
    throw new Error("The Railway custom-domain status is temporarily unavailable.");
  }
}

async function failAttempt(
  apply: typeof applyHostingAttemptResult,
  attempt: ClaimedHostingAttempt,
  workerId: string,
  failure: { code: string; summary: string },
): Promise<{ outcome: ReconcileOutcome; detail?: string }> {
  const result = await apply({
    id: attempt.id,
    workerId,
    lifecycle: "failed",
    patch: {
      error_code: failure.code.slice(0, 120),
      error_summary: sanitizeHostingMessage(failure.summary),
    },
  });
  return storeFailed(result) ? { outcome: "skipped" } : { outcome: "failed", detail: failure.code };
}

async function releaseWithError(
  apply: typeof applyHostingAttemptResult,
  release: typeof releaseHostingAttempt,
  attempt: ClaimedHostingAttempt,
  workerId: string,
  error: unknown,
  stage: string,
): Promise<{ outcome: ReconcileOutcome; detail?: string }> {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status?: number }).status ?? 0)
      : 0;
  const classified = classifyHostingFailure({
    status,
    message: error instanceof Error ? error.message : String(error ?? ""),
  });
  const summary = sanitizeHostingMessage(
    error instanceof Error ? error.message : "The hosting provider did not answer.",
  );

  if (!classified.retryable || attempt.retryCount >= HOSTING_MAX_RETRIES) {
    return failAttempt(apply, attempt, workerId, {
      code: classified.code,
      summary: `${stage}: ${summary}`,
    });
  }

  const released = await release({
    id: attempt.id,
    workerId,
    delaySeconds: hostingRetryDelaySeconds(attempt.retryCount),
    errorCode: classified.code,
    errorSummary: `${stage}: ${summary}`,
  });
  return storeFailed(released) ? { outcome: "skipped" } : { outcome: "retrying" };
}

/**
 * One bounded reconciler tick. It claims at most `limit` attempts (default 2) so
 * it can never starve the generation queue or exceed the route's time budget.
 */
export async function runHostingReconcilerOnce(
  deps: HostingReconcileDeps,
  limit = 2,
): Promise<{
  claimed: number;
  ready: number;
  advanced: number;
  retrying: number;
  failed: number;
  skipped: number;
}> {
  const workerId = deps.workerId ?? HOSTING_WORKER_ID;
  const claim = deps.claim ?? claimHostingAttempts;
  const claimed = await claim(workerId, limit, RECONCILE_LEASE_SECONDS);
  const summary = { claimed: 0, ready: 0, advanced: 0, retrying: 0, failed: 0, skipped: 0 };
  if (storeFailed(claimed)) return summary;

  summary.claimed = claimed.data.length;
  for (const attempt of claimed.data) {
    try {
      const result = await reconcileHostingAttempt(attempt, deps);
      if (result.outcome === "ready") summary.ready += 1;
      else if (result.outcome === "advanced") summary.advanced += 1;
      else if (result.outcome === "retrying") summary.retrying += 1;
      else if (result.outcome === "failed") summary.failed += 1;
      else summary.skipped += 1;
    } catch (error) {
      /** One bad attempt must not abort the tick and strand the others' leases. */
      summary.skipped += 1;
      console.error("[customer-hosting] reconcile attempt threw", {
        projectId: attempt.projectId,
        reason: sanitizeHostingMessage(
          error instanceof Error ? error.message : String(error),
          120,
        ),
      });
    }
  }
  return summary;
}
