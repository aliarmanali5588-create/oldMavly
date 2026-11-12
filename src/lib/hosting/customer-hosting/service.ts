/**
 * ═══ CUSTOMER HOSTING: RAILWAY + CLOUDFLARE ══════════════════════════════════
 *
 * One customer app, one private GitHub repository, one Railway project/service,
 * one Mavly hostname. Mavly's platform (Vercel + Supabase) never runs customer
 * compute; Railway never runs Mavly's own work.
 *
 * ⚠️ EVERY DEPLOYMENT IS BOUND TO AN IMMUTABLE COMMIT. The source is pushed to
 * the customer's private repository first, GitHub returns the commit SHA, and
 * Railway is asked to deploy that exact SHA (`serviceInstanceDeployV2` with
 * `commitSha`). A later push cannot change what a recorded deployment means.
 *
 * ⚠️ A HOSTNAME IS NEVER CALLED LIVE WITHOUT PROVIDER AND NETWORK PROOF.
 * Readiness requires Railway deployment `SUCCESS`, every routing DNS record
 * `VALID`, the TLS certificate `ISSUED`, and an HTTPS response from the
 * project-derived public hostname.
 *
 * ⚠️ TWO EXTERNAL PREREQUISITES MAVLY CANNOT SATISFY ITSELF:
 *   1. the Railway GitHub App must be installed on the repository owner;
 *   2. the `mavly.xyz` zone must be managed by the configured Cloudflare token.
 * Both are reported as actionable failures, never as successful deployments.
 */

import type { DeploymentStatus as WireDeploymentStatus } from "@/lib/vcaas-types";
import { githubIntegrationConfig } from "@/lib/integrations/github/config";
import {
  ensureDeploymentRepositorySource,
  isGithubServiceFailure,
} from "@/lib/integrations/github/service";
import {
  checkCustomDomainAvailable,
  createCustomDomain,
  createProject,
  createServiceFromRepository,
  deleteCustomDomain,
  deployServiceAtCommit,
  getCustomDomainStatus,
  getDeployment,
  listProjectEnvironments,
  listServiceDomains,
  rollbackDeployment,
  updateServiceInstance,
} from "@/lib/hosting/railway/client";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import {
  deleteTenantWorkerRoute,
  deleteTenantRecords,
  upsertTenantWorkerRoute,
  upsertTenantCname,
  upsertTenantVerificationTxt,
} from "@/lib/cloudflare/dns";
import { readCloudflareConfig } from "@/lib/cloudflare/config";
import { appDataGatewayConfig } from "@/lib/app-data/config";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { managedBackendStatus } from "@/lib/managed-backend/store";
import {
  railwayOriginFromTarget,
  readCustomerRoutingConfig,
} from "@/lib/customer-routing/config";
import { syncCustomerHostRoute } from "@/lib/customer-routing/store";
import {
  beginDeployment,
  claimUnpublish,
  finishUnpublish,
  getDeploymentRow,
  isDeploymentRowStale,
  isDeploymentStoreFailure,
  updateDeploymentRow,
  type DeploymentRow,
} from "@/lib/deployments/store";
import { getProject, isStoreFailure, listFiles } from "@/lib/mavly/store";
import { customerHostname, railwayServiceName } from "./naming";
import { planCustomerRuntime } from "./profile";
import {
  checkManagedBackendPublishReadiness,
  hasDirectDatabaseReference,
} from "./managed-backend-readiness";
import { probeCustomerSite } from "./site-health";
import {
  checkRailwayProjectSecrets,
  preflightRailwaySecretSync,
} from "./secret-sync";
import {
  isRuntimeEnvPlanFailure,
  planRuntimeEnvironment,
  railwayRuntimeEnvEnabled,
} from "./runtime-env";
import {
  isRuntimeEnvSyncFailure,
  syncRailwayRuntimeEnvironment,
} from "./runtime-env-sync";
import {
  detectInfrastructureRequirement,
  workerEntryExists,
} from "@/lib/hosting/customer-infra/requirements";
import { deployCustomerWorker } from "@/lib/hosting/customer-worker/service";
import { checkCustomerInfraSchema } from "@/lib/customer-infra/schema";

export interface CustomerHostingFailure {
  status: number;
  code: string;
  error: string;
  retryAfterSeconds?: number;
}

export type CustomerHostingResult<T> =
  | { ok: true; data: T }
  | ({ ok: false } & CustomerHostingFailure);

function failure(
  status: number,
  code: string,
  error: string,
): CustomerHostingResult<never> {
  return { ok: false, status, code, error };
}

const TERMINAL_PROVIDER_FAILURES = new Set([
  "FAILED",
  "CRASHED",
  "REMOVED",
  "SKIPPED",
  "NEEDS_APPROVAL",
]);

export function isRailwayDeploymentRow(row: DeploymentRow | null): boolean {
  return row?.provider === "railway";
}

/** True when this project's mapping is owned by the Railway contract. */
export async function isRailwayProjectRow(projectId: string): Promise<boolean> {
  const result = await getDeploymentRow(projectId);
  return !isDeploymentStoreFailure(result) && result.data?.provider === "railway";
}

/** The exact error text for a provider refusal, bounded and secret-free. */
function safeMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = message.replace(/\s+/g, " ").trim();
  return (cleaned || fallback).slice(0, 300);
}

function wire(
  row: DeploymentRow,
  overrides: Partial<WireDeploymentStatus> = {},
): WireDeploymentStatus {
  const status =
    row.status === "ready"
      ? "success"
      : row.status === "error"
        ? "error"
        : row.status === "unpublished"
          ? "unpublished"
          : row.status === "unpublishing"
            ? "unpublishing"
            : "deploying";

  return {
    status,
    createdAt: row.last_published_at ?? row.created_at,
    ...(row.railway_deployment_id ? { deploymentId: row.railway_deployment_id } : {}),
    step: status === "deploying" ? (row.dns_status ?? "building") : status,
    ...(status === "success" && row.url ? { liveUrl: row.url } : {}),
    canUnpublish: status === "success" || status === "error",
    ...(status === "error" && row.error_message
      ? {
          errorDetails: {
            stage: row.error_code === "RAILWAY_APP_HEALTH_FAILED" ? "probe" : "build",
            title: "Deployment failed",
            message: row.error_message,
            ...(row.error_code ? { fixSummary: row.error_code } : {}),
          },
        }
      : {}),
    ...overrides,
  };
}

async function recordFailure(
  projectId: string,
  code: string,
  message: string,
  status: number,
): Promise<CustomerHostingResult<never>> {
  await updateDeploymentRow(projectId, {
    status: "error",
    url: null,
    error_code: code,
    error_message: message.slice(0, 500),
  });
  return failure(status, code, message);
}

/**
 * One publish. Returns `deploying` while Railway builds or DNS/TLS is pending;
 * the status read advances the row to `success` only after provider, DNS/TLS,
 * and public HTTPS checks.
 */
export async function publishRailwayProject(
  userId: string,
  projectId: string,
): Promise<CustomerHostingResult<WireDeploymentStatus>> {
  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return failure(
      503,
      "BACKEND_NOT_CONFIGURED",
      "Railway customer hosting is not configured for this deployment.",
    );
  }
  if (!railway.cohort?.has(projectId.trim().toLowerCase())) {
    return failure(
      503,
      "BACKEND_NOT_CONFIGURED",
      "This project is not in the Railway hosting cohort.",
    );
  }

  /**
   * ⚠️ OWNERSHIP BEFORE ANY GITHUB WRITE. `ensureDeploymentRepositorySource`
   * creates a repository, so a request for a project the caller does not own must
   * be refused here — never after a repository already exists.
   */
  const project = await getProject(userId, projectId);
  if (isStoreFailure(project)) {
    return failure(500, "UNKNOWN", "Could not load this project.");
  }
  if (!project.data || project.data.user_id !== userId) {
    return failure(403, "FORBIDDEN", "Project not found.");
  }

  const projectFiles = await listFiles(projectId);
  if (isStoreFailure(projectFiles)) {
    return failure(500, "UNKNOWN", "Could not read the project source.");
  }
  const runtime = planCustomerRuntime(
    projectFiles.data.map((file) => ({ path: file.path, content: file.content })),
  );
  if (runtime.ok === false) {
    return failure(422, runtime.code, runtime.error);
  }

  /** Requirements come from persisted source, not a browser-supplied claim. */
  const sourceFiles = projectFiles.data.map((file) => ({
    path: file.path,
    content: file.content,
  }));
  const requirement = detectInfrastructureRequirement(sourceFiles);
  if (requirement.database || hasDirectDatabaseReference(sourceFiles)) {
    return failure(
      422,
      "DIRECT_DATABASE_UNSUPPORTED",
      "This deployment must use Mavly's managed data API; direct DATABASE_URL access is not supported.",
    );
  }

  const projectUsesDataApi = sourceFiles.some(
    (file) =>
      !/\.mdx?$/i.test(file.path) &&
      file.content.includes("/api/app/v1/apps/"),
  );
  if (projectUsesDataApi) {
    const client = await createSupabaseServerClient();
    if (!client) {
      return failure(
        503,
        "MANAGED_BACKEND_UNAVAILABLE",
        "The project's managed database could not be verified for deployment.",
      );
    }

    const backend = await managedBackendStatus({ client, projectId });
    if (backend.ok === false) {
      return failure(
        503,
        "MANAGED_BACKEND_UNAVAILABLE",
        "The project's managed database could not be verified for deployment.",
      );
    }

    const gateway = appDataGatewayConfig();
    const gate = checkManagedBackendPublishReadiness({
      projectId,
      files: sourceFiles,
      backend: backend.data,
      configuredGatewayReady: gateway.ready,
      configuredGatewayOrigin: gateway.origin,
    });
    if (gate.required && gate.ok === false) {
      if (gate.reason === "cross_project_reference") {
        return failure(
          422,
          "DATA_API_PROJECT_MISMATCH",
          "The project source references another project's data API.",
        );
      }
      if (gate.reason === "gateway_origin_mismatch") {
        return failure(
          503,
          "DATA_GATEWAY_CONFIGURATION_MISMATCH",
          "The managed data gateway configuration changed; regenerate or reconnect the project before publishing.",
        );
      }
      if (gate.reason === "gateway_configuration_unavailable") {
        return failure(
          503,
          "DATA_GATEWAY_NOT_CONFIGURED",
          "The server-side data gateway is not fully configured for this deployment.",
        );
      }
      return failure(
        409,
        "MANAGED_BACKEND_NOT_READY",
        "The project's managed database, schema, and data gateway must be ready before publishing.",
      );
    }
  }

  const secretPreflight = await preflightRailwaySecretSync({ projectId, userId });
  if (secretPreflight.ok === false) {
    return failure(
      503,
      secretPreflight.reason === "migration_required"
        ? "RAILWAY_SECRET_SCHEMA_REQUIRED"
        : "RAILWAY_SECRET_SYNC_UNAVAILABLE",
      secretPreflight.reason === "migration_required"
        ? "Apply the Railway secret-sync migration before deploying a project with saved production secrets."
        : "Project secret storage could not be verified.",
    );
  }

  const cloudflare = readCloudflareConfig();
  if (!cloudflare.enabled || cloudflare.problem !== null) {
    return failure(
      503,
      "BACKEND_NOT_CONFIGURED",
      "Cloudflare DNS is required for a Railway hostname and is not configured.",
    );
  }
  if (
    cloudflare.customerRoutingEnabled &&
    readCustomerRoutingConfig().problem !== null
  ) {
    return failure(
      503,
      "CUSTOMER_ROUTING_NOT_CONFIGURED",
      "Customer routing is enabled but its server-side RPC secret is not configured.",
    );
  }

  const github = githubIntegrationConfig();
  if (github.ok === false) {
    return failure(
      503,
      "GITHUB_NOT_CONFIGURED",
      "The GitHub App integration must be configured to create a deployment source.",
    );
  }

  const existing = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(existing)) {
    return failure(500, existing.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  if (existing.data && !isDeploymentRowStale(existing.data)) {
    if (existing.data.status === "queued" || existing.data.status === "building") {
      return failure(409, "CONFLICT", "A publish is already in progress.");
    }
  }

  const source = await ensureDeploymentRepositorySource(
    {
      userId,
      projectId,
      commitMessage: `Mavly deploy ${new Date().toISOString()}`,
      additionalFiles: runtime.files,
    },
    github.config,
  );
  if (isGithubServiceFailure(source)) {
    if (source.code === "github_no_write_permission") {
      return failure(
        403,
        "GITHUB_REPOSITORY_PERMISSION",
        "Mavly is not allowed to create a private repository for this GitHub account.",
      );
    }
    if (source.code === "github_unauthorized" || source.code === "github_not_configured") {
      return failure(401, "GITHUB_NOT_CONNECTED", "Connect GitHub before publishing.");
    }
    return failure(
      502,
      "GITHUB_SOURCE_FAILED",
      "The deployment source could not be committed to GitHub.",
    );
  }

  const claimed = await beginDeployment(projectId, null, "railway", {
    preserveLastPublishedAt: true,
  });
  if (isDeploymentStoreFailure(claimed)) {
    return failure(
      claimed.code === "CONFLICT" ? 409 : 500,
      claimed.code ?? "UNKNOWN",
      claimed.error,
    );
  }

  const row = claimed.data;
  const hostname = customerHostname(projectId);

  let railwayProjectId = row.railway_project_id;
  let railwayServiceId = row.railway_service_id;
  let railwayEnvironmentId = row.railway_environment_id;
  let customDomainId = row.custom_domain_id;
  let dnsTarget = row.dns_target;

  try {
    if (!railwayProjectId) {
      const created = await createProject(railway, {
        name: `mavly-${hostname.split(".")[0]}`,
        description: "Mavly customer application",
      });
      railwayProjectId = created.id;
    }

    if (!railwayEnvironmentId) {
      const environments = await listProjectEnvironments(railway, railwayProjectId);
      const environment =
        environments.find((entry) => entry.name.toLowerCase() === "production") ??
        environments[0];
      if (!environment) {
        throw new Error("Railway created no environment for this project.");
      }
      railwayEnvironmentId = environment.id;
    }

    if (!railwayServiceId) {
      const service = await createServiceFromRepository(railway, {
        projectId: railwayProjectId,
        name: railwayServiceName(projectId),
        repo: source.data.fullName,
        branch: source.data.branch,
      });
      railwayServiceId = service.id;

    }

    /**
     * The committed, Mavly-generated Dockerfile owns dependency installation,
     * build and startup. Clear Railway's old command overrides so a prior
     * generic `npm run start` setting cannot bypass the validated profile.
     */
    const configured = await updateServiceInstance(railway, {
      serviceId: railwayServiceId,
      environmentId: railwayEnvironmentId,
      buildCommand: "",
      startCommand: "",
      healthcheckPath: "/",
      restartPolicyType: "ON_FAILURE",
      numReplicas: 1,
    });
    if (!configured) {
      throw new Error("Railway did not accept the validated customer runtime configuration.");
    }

    const savedTarget = await updateDeploymentRow(projectId, {
      railway_project_id: railwayProjectId,
      railway_service_id: railwayServiceId,
      railway_environment_id: railwayEnvironmentId,
      source_repository: source.data.fullName,
      source_branch: source.data.branch,
      source_commit_sha: source.data.commitSha,
    });
    if (isDeploymentStoreFailure(savedTarget)) {
      throw new Error("Railway resource identifiers could not be saved.");
    }

    /**
     * ═══ CUSTOMER RUNTIME CONFIGURATION (opt-in) ═══════════════════════════
     *
     * Only non-secret values are planned here: `NODE_ENV`, `PORT` and the
     * customer's own origin. Customer database credentials are never injected;
     * generated apps use the Mavly data gateway. Project secret values are
     * write-only by design, so they are not read here.
     *
     * ⚠️ FAIL CLOSED WHEN ENABLED. A service that cannot be verified as
     * configured must not be presented as deployed; the catch below records the
     * attempt as an error and keeps the previous deployment authoritative.
     */
    if (railwayRuntimeEnvEnabled()) {
      const plan = planRuntimeEnvironment({
        appOrigin: `https://${hostname}`,
      });
      if (isRuntimeEnvPlanFailure(plan)) throw new Error(plan.message);

      const synced = await syncRailwayRuntimeEnvironment(railway, {
        projectId: railwayProjectId,
        environmentId: railwayEnvironmentId,
        serviceId: railwayServiceId,
        variables: plan.data.variables,
      });
      if (isRuntimeEnvSyncFailure(synced)) {
        throw new Error(
          synced.reason === "not_verified"
            ? "Railway did not retain the customer runtime configuration."
            : "Railway rejected the customer runtime configuration.",
        );
      }
    }

    const secretState = await checkRailwayProjectSecrets({
      projectId,
      userId,
      railwayServiceId,
    });
    if (secretState.ok === false) {
      const code =
        secretState.reason === "migration_required"
          ? "RAILWAY_SECRET_SCHEMA_REQUIRED"
          : secretState.reason === "unsynced"
            ? "RAILWAY_SECRETS_UNSYNCED"
            : "RAILWAY_SECRET_SYNC_UNAVAILABLE";
      const message =
        secretState.reason === "migration_required"
          ? "Apply the Railway secret-sync migration before deploying a project with saved secrets."
          : secretState.reason === "unsynced"
            ? "Re-save every production project secret after the Railway service is created."
            : "Project secret sync status could not be verified.";
      return recordFailure(projectId, code, message, 503);
    }

    const deployment = await deployServiceAtCommit(railway, {
      serviceId: railwayServiceId,
      environmentId: railwayEnvironmentId,
      commitSha: source.data.commitSha,
    });

    /**
     * ⚠️ A RETRY MUST NOT CREATE A SECOND DOMAIN. If a previous attempt added the
     * hostname but died before saving its id, the same domain is reused by
     * listing the service's current custom domains instead of asking Railway to
     * add it again.
     */
    let verificationToken: string | null = null;
    if (!customDomainId) {
      const existingDomains = await listServiceDomains(railway, {
        projectId: railwayProjectId,
        environmentId: railwayEnvironmentId,
        serviceId: railwayServiceId,
      });
      const match = existingDomains.find(
        (entry) => entry.kind === "custom" && entry.domain.toLowerCase() === hostname,
      );
      if (match) {
        customDomainId = match.id;
        const status = await getCustomDomainStatus(railway, {
          id: match.id,
          projectId: railwayProjectId,
        });
        dnsTarget = status.dns[0]?.requiredValue ?? null;
        verificationToken = status.verificationToken;
      } else {
        const availability = await checkCustomDomainAvailable(railway, hostname);
        if (!availability.available) {
          throw new Error(
            availability.message ?? "Railway will not attach this hostname.",
          );
        }
        const domain = await createCustomDomain(railway, {
          projectId: railwayProjectId,
          environmentId: railwayEnvironmentId,
          serviceId: railwayServiceId,
          domain: hostname,
        });
        customDomainId = domain.id;
        dnsTarget = domain.dnsRecords[0]?.requiredValue ?? null;
        verificationToken = domain.verificationToken;
      }

    }
    if (customDomainId && (!verificationToken || !dnsTarget)) {
      const domainStatus = await getCustomDomainStatus(railway, {
        id: customDomainId,
        projectId: railwayProjectId,
      });
      dnsTarget = domainStatus.dns[0]?.requiredValue ?? dnsTarget;
      verificationToken = domainStatus.verificationToken;
    }
    if (!verificationToken) throw new Error("Railway returned no domain verification token.");
    if (!dnsTarget) throw new Error("Railway returned no routing target for this hostname.");

    await upsertTenantCname(cloudflare, {
      projectId,
      target: dnsTarget,
      ...(cloudflare.customerRoutingEnabled ? { proxied: true } : {}),
    });
    await upsertTenantVerificationTxt(cloudflare, { projectId, verificationToken });

    const saved = await updateDeploymentRow(projectId, {
      status: "building",
      railway_project_id: railwayProjectId,
      railway_service_id: railwayServiceId,
      railway_environment_id: railwayEnvironmentId,
      railway_deployment_id: deployment.deploymentId,
      railway_previous_deployment_id: row.railway_deployment_id ?? null,
      source_repository: source.data.fullName,
      source_branch: source.data.branch,
      source_commit_sha: source.data.commitSha,
      custom_domain_id: customDomainId,
      dns_target: dnsTarget,
      mavly_hostname: hostname,
      mavly_domain_status: "pending",
      url: null,
      error_code: null,
      error_message: null,
    });
    if (isDeploymentStoreFailure(saved)) {
      return failure(500, "UNKNOWN", "The deployment was started but its state could not be saved.");
    }

    /**
     * ═══ CUSTOMER WORKER (only when the source declares one) ═════════════════
     *
     * It uses the provider ids persisted above — never the Mavly project id — and
     * becomes `healthy` only after its own health endpoint answers. A declared
     * worker that cannot deploy fails the publish instead of quietly shipping an
     * app whose background work never runs.
     */
    if (requirement.worker) {
      const declaration = requirement.workerDeclaration;
      if (!declaration) {
        return recordFailure(
          projectId,
          "RAILWAY_WORKER_DECLARATION_INVALID",
          "The saved worker declaration is not valid.",
          422,
        );
      }
      if (!workerEntryExists(requirement, sourceFiles)) {
        return recordFailure(
          projectId,
          "RAILWAY_WORKER_ENTRY_MISSING",
          "The declared worker entry file does not exist in the saved source.",
          422,
        );
      }
      const schema = await checkCustomerInfraSchema();
      if (schema.state !== "SCHEMA_READY") {
        return recordFailure(projectId, schema.state, schema.detail, 503);
      }
      /**
       * The provider ids are narrowed here: a worker cannot be deployed against a
       * project or environment that was not persisted.
       */
      const workerProjectId = railwayProjectId;
      const workerEnvironmentId = railwayEnvironmentId;
      if (!workerProjectId || !workerEnvironmentId) {
        return recordFailure(
          projectId,
          "RAILWAY_WORKER_ENVIRONMENT_MISSING",
          "The Railway project and environment ids were not available for the worker.",
          502,
        );
      }

      const worker = await deployCustomerWorker({
        projectId,
        userId,
        railwayProjectId: workerProjectId,
        railwayEnvironmentId: workerEnvironmentId,
        workerName: `${railwayServiceName(projectId)}-worker`.slice(0, 63),
        repository: source.data.fullName,
        branch: source.data.branch,
        commitSha: source.data.commitSha,
        startCommand: declaration.startCommand,
        buildCommand: null,
        healthCheckPath: declaration.healthCheckPath,
        env: process.env,
      });
      if (worker.ok === false) {
        return recordFailure(
          projectId,
          "RAILWAY_WORKER_FAILED",
          worker.message.slice(0, 300),
          502,
        );
      }
    }

    return { ok: true, data: wire(saved.data) };
  } catch (error) {
    const message = safeMessage(error, "Railway did not accept the deployment.");
    const code = /github/i.test(message)
      ? "RAILWAY_GITHUB_APP_REQUIRED"
      : "RAILWAY_DEPLOY_FAILED";
    return recordFailure(projectId, code, message, 502);
  }
}

/**
 * Advance a Railway row from provider state. Returns `null` when the row is not
 * a Railway deployment, so the caller can fall through to the legacy paths.
 */
export async function getRailwayDeploymentStatus(
  projectId: string,
): Promise<CustomerHostingResult<WireDeploymentStatus> | null> {
  const result = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(result)) {
    return failure(500, result.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const row = result.data;
  if (!isRailwayDeploymentRow(row) || !row) return null;
  if (row.status === "unpublished" || row.status === "unpublishing") {
    return { ok: true, data: wire(row) };
  }
  const cloudflare = readCloudflareConfig();

  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return { ok: true, data: wire(row) };
  }

  try {
    const hostname = customerHostname(projectId);
    if (row.mavly_hostname && row.mavly_hostname !== hostname) {
      return recordFailure(
        projectId,
        "RAILWAY_HOSTNAME_MISMATCH",
        "The saved deployment hostname does not match the project-owned hostname.",
        409,
      );
    }

    const deployment = row.railway_deployment_id
      ? await getDeployment(railway, row.railway_deployment_id)
      : null;

    const domain =
      row.custom_domain_id && row.railway_project_id
        ? await getCustomDomainStatus(railway, {
            id: row.custom_domain_id,
            projectId: row.railway_project_id,
          })
        : null;

    const dnsStatus = domain
      ? domain.dnsValid
        ? "valid"
        : (domain.dns[0]?.status.toLowerCase() ?? "pending")
      : null;
    const certificateStatus = domain?.certificateStatus ?? null;

    if (deployment && TERMINAL_PROVIDER_FAILURES.has(deployment.status)) {
      return recordFailure(
        projectId,
        "RAILWAY_DEPLOY_FAILED",
        `Railway reported ${deployment.status} for this deployment.`,
        502,
      );
    }

    const ready =
      deployment?.status === "SUCCESS" &&
      domain?.dnsValid === true &&
      domain.certificateIssued === true;

    if (ready && cloudflare.customerRoutingEnabled) {
      if (!cloudflare.enabled || cloudflare.problem !== null) {
        return failure(
          503,
          "CUSTOMER_ROUTE_NOT_READY",
          "Railway is ready, but Cloudflare customer routing is not configured.",
        );
      }
      try {
        await upsertTenantWorkerRoute(cloudflare, projectId);
      } catch (error) {
        console.error("[customer-hosting] Cloudflare Worker route could not be attached", {
          projectId,
          code:
            error && typeof error === "object" && "code" in error
              ? String(error.code)
              : "UNKNOWN",
        });
        return failure(
          503,
          "CUSTOMER_ROUTE_NOT_READY",
          "Railway is ready, but Cloudflare could not attach the customer route.",
        );
      }
      const origin = railwayOriginFromTarget(domain?.dns[0]?.requiredValue);
      const route = origin
        ? await syncCustomerHostRoute({
            projectId,
            hostname,
            railwayOrigin: origin,
            active: true,
          })
        : { ok: false as const, code: "INVALID_RAILWAY_ORIGIN" };
      if ("code" in route) {
        console.error("[customer-hosting] ready Railway route could not be synchronized", {
          projectId,
          code: route.code,
        });
        return failure(
          503,
          "CUSTOMER_ROUTE_NOT_READY",
          "Railway is ready, but customer hostname routing is not ready yet.",
        );
      }
    }

    if (ready) {
      const health = await probeCustomerSite(projectId);
      if (health.ok === false) {
        return recordFailure(
          projectId,
          "RAILWAY_APP_HEALTH_FAILED",
          health.message,
          502,
        );
      }
    }

    const saved = await updateDeploymentRow(projectId, {
      status: ready ? "ready" : "building",
      url: ready ? `https://${hostname}` : null,
      mavly_domain_status: ready ? "verified" : "pending",
      mavly_domain_checked_at: new Date().toISOString(),
      dns_status: dnsStatus,
      certificate_status: certificateStatus,
      ...(ready ? { error_code: null, error_message: null } : {}),
      ...(ready && row.last_published_at === null
        ? { last_published_at: new Date().toISOString() }
        : {}),
    });
    if (isDeploymentStoreFailure(saved)) {
      return failure(500, "UNKNOWN", "Could not save the deployment status.");
    }

    return { ok: true, data: wire(saved.data) };
  } catch (error) {
    /**
     * A provider read failure never turns a live row into a failure. It keeps
     * the last truthful state and reports the read problem, so a transient
     * Railway outage does not look like a broken deployment.
     */
    return failure(502, "RAILWAY_STATUS_UNAVAILABLE", safeMessage(error, "Railway status is unavailable."));
  }
}

/**
 * Remove the public hostname. The private repository and the generated source
 * are never deleted: the customer's code is theirs, and a later publish
 * reattaches the same hostname.
 */
export async function unpublishRailwayProject(
  projectId: string,
): Promise<CustomerHostingResult<WireDeploymentStatus> | null> {
  const result = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(result)) {
    return failure(500, result.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const row = result.data;
  if (!isRailwayDeploymentRow(row) || !row) return null;

  const claimed = await claimUnpublish(projectId, row);
  if (isDeploymentStoreFailure(claimed)) {
    if (claimed.code === "CONFLICT") {
      return failure(409, "CONFLICT", "The deployment is already being changed.");
    }
    return failure(500, claimed.code ?? "UNKNOWN", claimed.error);
  }

  try {
    const railway = readRailwayConfig();
    if (row.custom_domain_id && railway.enabled && railway.problem === null) {
      await deleteCustomDomain(railway, row.custom_domain_id);
    }

    const cloudflare = readCloudflareConfig();
    if (cloudflare.enabled && cloudflare.problem === null) {
      await deleteTenantRecords(cloudflare, projectId);
      if (cloudflare.customerRoutingEnabled) {
        await deleteTenantWorkerRoute(cloudflare, projectId);
      }
    }

    const finished = await finishUnpublish(projectId, claimed.data.updated_at);
    if (isDeploymentStoreFailure(finished)) {
      return failure(500, "UNKNOWN", "The hostname was removed but its state could not be saved.");
    }
    if (readCloudflareConfig().customerRoutingEnabled) {
      const route = await syncCustomerHostRoute({
        projectId,
        hostname: row.mavly_hostname ?? customerHostname(projectId),
        active: false,
      });
      if ("code" in route) {
        console.error("[customer-hosting] unpublished route cleanup was incomplete", {
          projectId,
          code: route.code,
        });
        return failure(
          503,
          "CUSTOMER_ROUTE_CLEANUP_INCOMPLETE",
          "The hostname is unpublished, but its routing metadata cleanup is incomplete.",
        );
      }
    }
    return { ok: true, data: wire(finished.data) };
  } catch (error) {
    await updateDeploymentRow(projectId, {
      status: "error",
      error_code: "RAILWAY_UNPUBLISH_FAILED",
      error_message: safeMessage(error, "The hostname could not be removed."),
    });
    return failure(502, "RAILWAY_UNPUBLISH_FAILED", "The hostname could not be removed.");
  }
}

/**
 * Roll back to the previous successful Railway deployment. The previous id is
 * recorded when a new publish starts; Railway's rollback returns the new
 * deployment, which becomes the current id.
 */
export async function rollbackRailwayProject(
  projectId: string,
): Promise<CustomerHostingResult<WireDeploymentStatus> | null> {
  const result = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(result)) {
    return failure(500, result.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const row = result.data;
  if (!isRailwayDeploymentRow(row) || !row) return null;

  const target = row.railway_previous_deployment_id;
  if (!target) {
    return failure(409, "NO_ROLLBACK_TARGET", "There is no previous deployment to roll back to.");
  }

  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return failure(503, "BACKEND_NOT_CONFIGURED", "Railway customer hosting is not configured.");
  }

  try {
    const rolled = await rollbackDeployment(railway, target);
    const saved = await updateDeploymentRow(projectId, {
      status: "building",
      railway_deployment_id: rolled.id,
      railway_previous_deployment_id: row.railway_deployment_id ?? null,
      error_code: null,
      error_message: null,
    });
    if (isDeploymentStoreFailure(saved)) {
      return failure(500, "UNKNOWN", "The rollback started but its state could not be saved.");
    }
    return { ok: true, data: wire(saved.data) };
  } catch (error) {
    return failure(502, "RAILWAY_ROLLBACK_FAILED", safeMessage(error, "Railway rejected the rollback."));
  }
}
