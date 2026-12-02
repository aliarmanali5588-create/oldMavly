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
 * ⚠️ THE REQUEST MAY END BEFORE THE PUBLISH DOES. Every attempt is recorded in
 * `hosting_deployment_attempts`; the Railway worker reconciles it even when the
 * user closes the tab. This request only performs the fast, bounded provider
 * steps and returns `deploying` — it never claims the build finished.
 *
 * ⚠️ IDEMPOTENT BY PROVIDER IDENTITY. Railway project/service creation is not
 * naturally idempotent, so a deterministic name is looked up BEFORE creating and
 * an existing resource is adopted. A retry after a database write failure cannot
 * create a second project or service.
 */

import type {
  DeploymentAttemptView,
  DeploymentDomainView,
  DeploymentStatus as WireDeploymentStatus,
} from "@/lib/vcaas-types";
import type { GithubConfigDiagnosticView } from "@/lib/integrations/github/config-contract";
import { githubIntegrationConfig } from "@/lib/integrations/github/config";
import {
  ensureDeploymentRepositorySource,
  isGithubServiceFailure,
} from "@/lib/integrations/github/service";
import {
  checkCustomDomainAvailable,
  connectServiceToRepository,
  createCustomDomain,
  createProject,
  createServiceFromRepository,
  deleteCustomDomain,
  deployServiceAtCommit,
  findProjectByName,
  getCustomDomainStatus,
  getDeployment,
  listProjectEnvironments,
  listProjectServices,
  listServiceDomains,
  rollbackDeployment,
  updateServiceInstance,
} from "@/lib/hosting/railway/client";
import {
  railwayExistingDeploymentEligibility,
  railwayProjectEligibility,
  readRailwayConfig,
} from "@/lib/hosting/railway/config";
import {
  deleteTenantWorkerRoute,
  deleteTenantRecords,
  upsertTenantCname,
  upsertTenantVerificationTxt,
} from "@/lib/cloudflare/dns";
import { readCloudflareConfig } from "@/lib/cloudflare/config";
import { appDataGatewayConfig } from "@/lib/app-data/config";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { managedBackendStatus } from "@/lib/managed-backend/store";
import { readCustomerRoutingConfig } from "@/lib/customer-routing/config";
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
import {
  beginHostingAttempt,
  enqueueHostingCleanup,
  failHostingAttempt,
  hostingSchemaVersionForOwner,
  isHostingStoreFailure,
  listCustomerDomains,
  listHostingAttempts,
  recordHostingAttemptResources,
  recordHostingDnsRecord,
  recordHostingProviderOperation,
  reopenHostingAttempt,
  type CustomerDomainRecord,
} from "./store";
import {
  evaluateHostingLifecycle,
  isHostingLifecycle,
  isTerminalLifecycle,
  lifecycleProgress,
  sanitizeHostingMessage,
  type HostingLifecycle,
} from "./lifecycle";

export interface CustomerHostingFailure {
  status: number;
  code: string;
  error: string;
  retryAfterSeconds?: number;
  /** Secret-free GitHub config metadata, only on a GitHub config refusal. */
  config?: GithubConfigDiagnosticView;
}

export type CustomerHostingResult<T> =
  | { ok: true; data: T }
  | ({ ok: false } & CustomerHostingFailure);

function failure(
  status: number,
  code: string,
  error: string,
  config?: GithubConfigDiagnosticView,
): CustomerHostingResult<never> {
  return { ok: false, status, code, error, ...(config ? { config } : {}) };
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
    step: status === "deploying" ? "deploying" : status,
    ...(status === "success" && row.url ? { liveUrl: row.url } : {}),
    /**
     * Only a replacement deployment can have a previous version still serving.
     * An unpublished host has no live address at all, so it never reports one.
     */
    ...((status === "deploying" || status === "error") && row.url
      ? { previousLiveUrl: row.url }
      : {}),
    canUnpublish: status === "success" || status === "error",
    canRollback: Boolean(row.railway_previous_deployment_id),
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

/** Bounded, secret-free provider text. */
function safeMessage(error: unknown, fallback: string): string {
  return sanitizeHostingMessage(error, 300) || fallback;
}

async function recordFailure(
  projectId: string,
  attemptId: string | null,
  code: string,
  message: string,
  status: number,
  previous: { url: string | null; deploymentId: string | null },
): Promise<CustomerHostingResult<never>> {
  const summary = sanitizeHostingMessage(message);
  /**
   * ⚠️ TERMINALIZE THE ATTEMPT FIRST. A mapping that says `error` must never
   * leave a claimable attempt behind for the reconciler to revive. If the attempt
   * cannot be finalized, the provider error is still returned but the current
   * mapping is deliberately left untouched for the worker to resolve.
   */
  if (attemptId) {
    const failed = await failHostingAttempt({ id: attemptId, errorCode: code, errorSummary: summary });
    if (isHostingStoreFailure(failed) || failed.data !== true) {
      return failure(500, "HOSTING_ATTEMPT_FINALIZE_FAILED", "The failed deployment could not be finalized.");
    }
  }
  /**
   * ⚠️ A FAILED REPUBLISH KEEPS THE LAST GOOD DEPLOYMENT RECORDED. `url` is not
   * cleared while a previous deployment id exists, so rollback and recovery can
   * still find it. The wire status still reports `error` and exposes no live URL.
   */
  await updateDeploymentRow(projectId, {
    status: "error",
    url: previous.deploymentId ? previous.url : null,
    railway_previous_deployment_id: previous.deploymentId,
    error_code: code,
    error_message: summary,
  });
  return failure(status, code, message);
}

function lifecycleStepOf(attemptLifecycle: string | undefined, rowStatus: string): string {
  if (rowStatus === "unpublished") return "unpublished";
  if (rowStatus === "unpublishing") return "unpublishing";
  if (attemptLifecycle) return attemptLifecycle;
  if (rowStatus === "ready") return "ready";
  if (rowStatus === "error") return "failed";
  return "deploying";
}

async function attemptHistory(projectId: string): Promise<DeploymentAttemptView[]> {
  const attempts = await listHostingAttempts(projectId, 8);
  if (isHostingStoreFailure(attempts)) return [];
  return attempts.data.map((attempt) => ({
    id: attempt.id,
    lifecycle: attempt.lifecycle,
    attempt: attempt.attempt,
    sourceCommitSha: attempt.sourceCommitSha,
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    errorCode: attempt.errorCode,
    errorSummary: attempt.errorSummary,
    dnsStatus: attempt.dnsStatus,
    certificateStatus: attempt.certificateStatus,
  }));
}

function domainViews(records: CustomerDomainRecord[]): DeploymentDomainView[] {
  return records.map((record) => ({
    hostname: record.hostname,
    ownership: record.ownershipStatus === "verified" ? "verified" : "pending",
    readiness: record.readiness,
    dnsStatus: record.dnsStatus,
    certificateStatus: record.certificateStatus,
  }));
}

/**
 * ═══ THE OPERATOR-OWNED DEPLOYMENT SOURCE TOKEN ═════════════════════════════
 *
 * The deployment source is a Mavly-owned private repository, so the customer's
 * own GitHub connection was never a real requirement for publishing their site.
 * When this server-only token is present, the repository is created under the
 * operator's account and the user's GitHub connection leaves the critical path.
 *
 * ⚠️ SERVER-ONLY AND NEVER ECHOED. It is read at call time, never cached, and
 * never included in a response, a log line or an error message. When it is absent
 * the per-user token is used and behaviour is unchanged.
 */
function deploymentSourceToken(): string | null {
  const token = (process.env.MAVLY_DEPLOYMENT_SOURCE_TOKEN ?? "").trim();
  return token.length > 0 ? token : null;
}

/**
 * One publish. Returns `deploying` while Railway builds or DNS/TLS is pending;
 * only the background reconciler advances the durable row to `success` after
 * provider, DNS/TLS, and public HTTPS checks. An owner status read is a
 * projection of those facts and never writes them.
 */
export async function publishRailwayProject(
  userId: string,
  projectId: string,
): Promise<CustomerHostingResult<WireDeploymentStatus>> {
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

  /**
   * ⚠️ DEFENSE IN DEPTH. Wings of the publish path route here only after their
   * own eligibility check, but a direct caller must still receive the precise
   * reason. Eligibility is an operator switch/optional canary, never ownership:
   * the owned-project read above is the authorization check.
   *
   * A project that already has a Railway mapping stays on that contract even if
   * an operator later changes the rollout switch. Only missing provider
   * credentials can block its republish; the canary no longer applies to it.
   */
  const existing = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(existing)) {
    return failure(500, existing.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const eligibility =
    existing.data?.provider === "railway"
      ? railwayExistingDeploymentEligibility()
      : railwayProjectEligibility(projectId);
  if (eligibility.eligible === false) {
    return failure(eligibility.status, eligibility.code, eligibility.error);
  }
  const railway = eligibility.config;

  /**
   * ⚠️ MIGRATION 76 IS A PUBLISH PREREQUISITE, NOT ONLY A WORKER ONE. Without the
   * fencing marker there is no worker that may terminalize the durable attempt,
   * so starting GitHub/Railway work here would strand the deployment in
   * `deploying`. The marker RPC is granted to `authenticated` by migration 72 and
   * is read through the owner's RLS-scoped client: no service-role client is used
   * on this browser-facing path.
   */
  const schemaVersion = await hostingSchemaVersionForOwner();
  if (schemaVersion === null || schemaVersion < 76) {
    return failure(
      503,
      "HOSTING_SCHEMA_REQUIRED",
      "Apply migrations 72 and 76 before publishing a customer deployment.",
    );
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
  /**
   * ⚠️ THE APP MUST STILL BE CONFIGURED, because the commit is made through the
   * GitHub API. What the operator's own source token removes is the USER's
   * connection requirement, not the platform's credentials.
   */
  if (github.ok === false) {
    return failure(
      503,
      "GITHUB_NOT_CONFIGURED",
      "The GitHub App integration must be configured to create a deployment source.",
      github.diagnostics,
    );
  }

  if (existing.data && !isDeploymentRowStale(existing.data)) {
    if (existing.data.status === "queued" || existing.data.status === "building") {
      return failure(409, "CONFLICT", "A publish is already in progress.");
    }
  }

  /** Captured BEFORE the attempt replaces the row, so a failure can keep it. */
  const previous = {
    url: existing.data?.url ?? null,
    deploymentId: existing.data?.railway_deployment_id ?? null,
  };

  /**
   * ⚠️ KNOWN ORDERING RESIDUAL. The immutable commit is created before durable
   * admission because migration 72 keys one attempt per exact SHA. A capacity or
   * concurrency refusal can therefore leave an append-only repository commit
   * that Mavly never deployed. It is never reported live and no attempt row is
   * created; closing this gap would require a separate reservation RPC.
   */
  const source = await ensureDeploymentRepositorySource(
    {
      userId,
      projectId,
      commitMessage: `Mavly deploy ${new Date().toISOString()}`,
      additionalFiles: runtime.files,
      /**
       * ═══ THE USER DOES NOT HAVE TO CONNECT GITHUB ═══════════════════════════
       *
       * The deployment source is a Mavly-owned private repository. When the
       * operator supplies its own source token, the repository is created under
       * the operator's account and the customer's GitHub connection is not part of
       * the publish path at all — which is what "one click publish" requires.
       *
       * ⚠️ WITHOUT THE TOKEN NOTHING CHANGES: the per-user token is used, and a
       * user who has not connected GitHub still gets `GITHUB_NOT_CONNECTED`.
       */
      platformAccessToken: deploymentSourceToken(),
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

  const hostname = customerHostname(projectId);
  const state = await beginHostingAttempt({
    projectId,
    sourceCommitSha: source.data.commitSha,
    hostname,
    sourceRepository: source.data.fullName,
    sourceBranch: source.data.branch,
  });
  if (isHostingStoreFailure(state)) {
    if (state.code === "42P01" || state.code === "42883") {
      return failure(
        503,
        "HOSTING_SCHEMA_REQUIRED",
        "Apply migrations 72 and 76 before publishing a customer deployment.",
      );
    }
    if (state.code === "53400") {
      return failure(
        429,
        "HOSTING_CONCURRENCY_LIMIT",
        "A deployment is already in progress. Wait for it to finish, then publish again.",
      );
    }
    return failure(500, "UNKNOWN", "The hosting attempt could not be started.");
  }

  /**
   * ⚠️ ONE ATTEMPT PER COMMIT. Re-clicking Publish for the SAME source is
   * idempotent: an in-flight attempt is refused, an already-ready one returns the
   * current deployment, and only a terminal failure is re-opened.
   */
  if (state.data.reused) {
    /**
     * Use the row returned by the atomic begin RPC, not a newest-first listing:
     * a newer attempt for a different commit must not decide whether THIS exact
     * commit may be retried.
     */
    const lifecycle = state.data.lifecycle;
    if (!isTerminalLifecycle(lifecycle)) {
      return failure(409, "CONFLICT", "This commit is already being published.");
    }
    if (lifecycle === "ready") {
      const ready = await getDeploymentRow(projectId);
      if (!isDeploymentStoreFailure(ready) && ready.data && ready.data.status === "ready") {
        return {
          ok: true,
          data: wire(ready.data, {
            phase: "ready",
            progress: 100,
            history: await attemptHistory(projectId),
          }),
        };
      }
      /**
       * A ready attempt whose current mapping is not ready (for example after a
       * rollback) cannot be replayed: the attempt is immutable per commit. Asking
       * the user for a new commit is truthful; silently redeploying is not.
       */
      return failure(
        409,
        "COMMIT_ALREADY_DEPLOYED",
        "This exact source has already been published. Make a change before publishing again.",
      );
    }
    if (lifecycle === "failed" || lifecycle === "cancelled") {
      const reopened = await reopenHostingAttempt(state.data.id);
      if (isHostingStoreFailure(reopened) || reopened.data !== true) {
        return failure(409, "CONFLICT", "This deployment attempt could not be retried.");
      }
    }
  }

  const attemptId = state.data.id;

  const checkpoint = async (
    lifecycle: Parameters<typeof recordHostingAttemptResources>[0]["lifecycle"],
    fields: Parameters<typeof recordHostingAttemptResources>[0]["fields"],
  ): Promise<void> => {
    const result = await recordHostingAttemptResources({ id: attemptId, lifecycle, fields });
    if (isHostingStoreFailure(result)) {
      console.warn("[customer-hosting] attempt checkpoint was not recorded", {
        code: result.code,
      });
    }
  };

  await checkpoint("committing_source", {
    source_repository: source.data.fullName,
    source_branch: source.data.branch,
  });

  const claimed = await beginDeployment(projectId, null, "railway", {
    preserveLastPublishedAt: true,
    preserveLiveUrl: true,
    clearSourceCommitSha: true,
  });
  if (isDeploymentStoreFailure(claimed)) {
    await failHostingAttempt({
      id: attemptId,
      errorCode: claimed.code ?? "HOSTING_CLAIM_FAILED",
      errorSummary: "Mavly could not reserve this project's deployment slot.",
    });
    return failure(
      claimed.code === "CONFLICT" ? 409 : 500,
      claimed.code ?? "UNKNOWN",
      claimed.error,
    );
  }

  const row = claimed.data;

  let railwayProjectId = row.railway_project_id;
  let railwayServiceId = row.railway_service_id;
  let railwayEnvironmentId = row.railway_environment_id;
  let customDomainId = row.custom_domain_id;
  let dnsTarget = row.dns_target;

  try {
    if (!railwayProjectId) {
      const projectName = `mavly-${hostname.split(".")[0]}`;
      const operationKey = `railway_project:${projectId}`;
      await recordHostingProviderOperation({
        operationKey,
        projectId,
        kind: "railway_project",
        status: "pending",
      });

      /**
       * ⚠️ RECONCILE BY NAME BEFORE CREATE. `projectCreate` is not idempotent; a
       * retry after a database write failure must adopt the project Mavly already
       * created rather than create a second one.
       */
      const adopted = await findProjectByName(railway, projectName);
      const created = adopted ?? (await createProject(railway, {
        name: projectName,
        description: "Mavly customer application",
      }));
      railwayProjectId = created.id;

      await recordHostingProviderOperation({
        operationKey,
        projectId,
        kind: "railway_project",
        status: "completed",
        providerId: created.id,
      });
      await checkpoint("provisioning", { railway_project_id: created.id });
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
      await checkpoint("creating_service", { railway_environment_id: environment.id });
    }

    if (!railwayServiceId) {
      const existingServices = await listProjectServices(railway, railwayProjectId);
      const adoptedService = existingServices.find(
        (service) => service.name === railwayServiceName(projectId),
      );
      if (adoptedService) {
        /**
         * An adopted service must still point at this project's repository and
         * branch. A failed reconnect is a real error, not a silent mismatch.
         */
        const connected = await connectServiceToRepository(railway, {
          serviceId: adoptedService.id,
          repo: source.data.fullName,
          branch: source.data.branch,
        });
        if (!connected) {
          throw new Error("Railway did not reconnect the existing customer service.");
        }
        railwayServiceId = adoptedService.id;
      } else {
        const service = await createServiceFromRepository(railway, {
          projectId: railwayProjectId,
          name: railwayServiceName(projectId),
          repo: source.data.fullName,
          branch: source.data.branch,
        });
        railwayServiceId = service.id;
      }
      await checkpoint("creating_service", {
        railway_service_id: railwayServiceId,
        railway_environment_id: railwayEnvironmentId,
      });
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
      return recordFailure(projectId, attemptId, code, message, 503, previous);
    }

    await checkpoint("deploying", { railway_environment_id: railwayEnvironmentId });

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

    const cname = await upsertTenantCname(cloudflare, {
      projectId,
      target: dnsTarget,
      ...(cloudflare.customerRoutingEnabled ? { proxied: true } : {}),
    });
    const txt = await upsertTenantVerificationTxt(cloudflare, { projectId, verificationToken });
    await recordHostingDnsRecord({
      projectId,
      hostname,
      recordName: hostname,
      recordType: "CNAME",
      recordValue: dnsTarget,
      providerRecordId: cname.record.id,
    });
    await recordHostingDnsRecord({
      projectId,
      hostname,
      recordName: `_railway-verify.${hostname}`,
      recordType: "TXT",
      recordValue: `railway-verify=${verificationToken}`,
      providerRecordId: txt.record.id,
    });

    await checkpoint("configuring_domain", {
      railway_deployment_id: deployment.deploymentId,
      custom_domain_id: customDomainId,
      previous_deployment_id: previous.deploymentId,
    });

    const saved = await updateDeploymentRow(projectId, {
      status: "building",
      railway_project_id: railwayProjectId,
      railway_service_id: railwayServiceId,
      railway_environment_id: railwayEnvironmentId,
      railway_deployment_id: deployment.deploymentId,
      railway_previous_deployment_id: previous.deploymentId,
      source_repository: source.data.fullName,
      source_branch: source.data.branch,
      source_commit_sha: source.data.commitSha,
      custom_domain_id: customDomainId,
      dns_target: dnsTarget,
      mavly_hostname: hostname,
      mavly_domain_status: "pending",
      /**
       * The previous live URL is NOT cleared here. The old deployment is still
       * serving while this one builds, and erasing it would lose the last known
       * good address if the worker never got to finish this attempt.
       */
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
          attemptId,
          "RAILWAY_WORKER_DECLARATION_INVALID",
          "The saved worker declaration is not valid.",
          422,
          previous,
        );
      }
      if (!workerEntryExists(requirement, sourceFiles)) {
        return recordFailure(
          projectId,
          attemptId,
          "RAILWAY_WORKER_ENTRY_MISSING",
          "The declared worker entry file does not exist in the saved source.",
          422,
          previous,
        );
      }
      const schema = await checkCustomerInfraSchema();
      if (schema.state !== "SCHEMA_READY") {
        return recordFailure(projectId, attemptId, schema.state, schema.detail, 503, previous);
      }
      const workerProjectId = railwayProjectId;
      const workerEnvironmentId = railwayEnvironmentId;
      if (!workerProjectId || !workerEnvironmentId) {
        return recordFailure(
          projectId,
          attemptId,
          "RAILWAY_WORKER_ENVIRONMENT_MISSING",
          "The Railway project and environment ids were not available for the worker.",
          502,
          previous,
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
          attemptId,
          "RAILWAY_WORKER_FAILED",
          worker.message.slice(0, 300),
          502,
          previous,
        );
      }
    }

    const domains = await listCustomerDomains(projectId);
    return {
      ok: true,
      data: wire(saved.data, {
        phase: "building",
        progress: lifecycleProgress("building"),
        history: await attemptHistory(projectId),
        ...(isHostingStoreFailure(domains) ? {} : { domains: domainViews(domains.data) }),
      }),
    };
  } catch (error) {
    const message = safeMessage(error, "Railway did not accept the deployment.");
    const code = /github/i.test(message)
      ? "RAILWAY_GITHUB_APP_REQUIRED"
      : "RAILWAY_DEPLOY_FAILED";
    return recordFailure(projectId, attemptId, code, message, 502, previous);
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

  const history = await attemptHistory(projectId);
  const latestAttempt = history[0] ?? null;
  const domains = await listCustomerDomains(projectId);
  const domainState = isHostingStoreFailure(domains) ? [] : domainViews(domains.data);

  /**
   * A terminal attempt describes the deployment it produced. Once a rollback
   * replaces the current deployment, the newest attempt is history, so the phase
   * comes from the row instead of claiming `ready`.
   */
  const phaseFor = (fallback: HostingLifecycle): HostingLifecycle =>
    latestAttempt?.lifecycle === "ready" && row.status !== "ready"
      ? "deploying"
      : latestAttempt?.lifecycle && isHostingLifecycle(latestAttempt.lifecycle)
        ? latestAttempt.lifecycle
        : fallback;

  if (row.status === "unpublished" || row.status === "unpublishing") {
    return {
      ok: true,
      data: wire(row, {
        phase: lifecycleStepOf(latestAttempt?.lifecycle, row.status),
        history,
        ...(domainState.length ? { domains: domainState } : {}),
      }),
    };
  }
  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return {
      ok: true,
      data: wire(row, {
        phase: phaseFor(row.status === "ready" ? "ready" : "building"),
        history,
        ...(domainState.length ? { domains: domainState } : {}),
      }),
    };
  }

  try {
    const hostname = customerHostname(projectId);
    if (row.mavly_hostname && row.mavly_hostname !== hostname) {
      return failure(
        409,
        "RAILWAY_HOSTNAME_MISMATCH",
        "The saved deployment hostname does not match the project-owned hostname.",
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

    if (deployment && TERMINAL_PROVIDER_FAILURES.has(deployment.status)) {
      return failure(
        502,
        "RAILWAY_DEPLOY_FAILED",
        `Railway reported ${deployment.status} for this deployment.`,
      );
    }

    const healthOk =
      deployment?.status === "SUCCESS" &&
      domain?.dnsValid === true &&
      domain.certificateIssued === true
        ? (await probeCustomerSite(projectId)).ok === true
        : null;

    /** Provider facts can expose a real failure, but they cannot assert ready. */
    const { lifecycle: observedLifecycle } = evaluateHostingLifecycle({
      deploymentStatus: deployment?.status ?? null,
      dnsValid: domain ? domain.dnsValid : null,
      certificateIssued: domain ? domain.certificateIssued : null,
      ownershipVerified: true,
      healthOk,
    });
    if (observedLifecycle === "failed") {
      return failure(
        502,
        "RAILWAY_DEPLOY_FAILED",
        `Railway reported ${deployment?.status ?? "an invalid state"} for this deployment.`,
      );
    }

    /**
     * ⚠️ A STATUS READ IS A PROJECTION, NOT AN AUTHORITY. Railway/Cloudflare/TLS
     * evidence is never promoted into `ready` or a progress value by an owner
     * request. Only the worker's fenced, lease-held attempt write can do that.
     * A slow or stale owner request must never mutate Railway, Cloudflare, the
     * route registry or the deployment mapping.
     */
    /**
     * `phaseFor` already consults `latestAttempt` itself and only accepts a
     * `HostingLifecycle`; passing the attempt's raw `string` lifecycle here was both
     * redundant and untyped. The fallback is all it needs.
     */
    const phase = phaseFor(row.status === "ready" ? "ready" : "building");
    return {
      ok: true,
      data: wire(row, {
        phase,
        progress: lifecycleProgress(phase),
        history,
        ...(domainState.length ? { domains: domainState } : {}),
      }),
    };
  } catch (error) {
    /**
     * A provider read failure never turns a live row into a failure. It keeps
     * the last truthful state and reports the read problem, so a transient
     * Railway outage does not look like a broken deployment.
     */
    return failure(
      502,
      "RAILWAY_STATUS_UNAVAILABLE",
      safeMessage(error, "Railway status is unavailable."),
    );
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

  /**
   * ⚠️ DURABLE CLEANUP IS ENQUEUED BEFORE ANY PROVIDER MUTATION. If the queue is
   * unavailable, nothing is deleted and no partial Railway/Cloudflare state can
   * be stranded without a retry job. The same job also repairs a fast path that
   * answers successfully but fails to commit elsewhere.
   */
  if (row.mavly_hostname) {
    const queued = await enqueueHostingCleanup({
      projectId,
      kind: "unpublish",
      hostname: row.mavly_hostname,
      railwayProjectId: row.railway_project_id,
      railwayServiceId: row.railway_service_id,
      railwayEnvironmentId: row.railway_environment_id,
      railwayDomainIds: row.custom_domain_id ? [row.custom_domain_id] : [],
    });
    if (isHostingStoreFailure(queued)) {
      return failure(
        503,
        "HOSTING_CLEANUP_UNAVAILABLE",
        "The cleanup job could not be queued, so the hostname was not unpublished.",
      );
    }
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
    return {
      ok: true,
      data: wire(finished.data, { phase: "unpublished", history: await attemptHistory(projectId) }),
    };
  } catch (error) {
    /**
     * A failed fast path keeps the durable job so the deletion is retried, but it
     * does not claim the hostname was removed.
     */
    await updateDeploymentRow(projectId, {
      status: row.status === "unpublishing" ? "unpublishing" : "error",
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

  /**
   * A rollback is a durable attempt and reuses migration 76's stale-evidence
   * clearing. Without that marker there is no fenced worker that may verify the
   * restored deployment, so refuse before reading or reopening any attempt.
   */
  const schemaVersion = await hostingSchemaVersionForOwner();
  if (schemaVersion === null || schemaVersion < 76) {
    return failure(
      503,
      "HOSTING_SCHEMA_REQUIRED",
      "Apply migrations 72 and 76 before rolling back a customer deployment.",
    );
  }

  /**
   * A rollback changes the current deployment id. It must not race a live
   * reconciler that will later coalesce an older attempt's deployment id back
   * into this same mapping row. A rollback also has to become a DURABLE attempt:
   * without one nothing advances the row out of `building` and the browser polls
   * forever while the real state is unknown.
   */
  const attempts = await listHostingAttempts(projectId, 50);
  if (isHostingStoreFailure(attempts)) {
    return failure(500, attempts.code ?? "UNKNOWN", "Could not read the deployment history.");
  }
  if (attempts.data.some((attempt) => !isTerminalLifecycle(attempt.lifecycle))) {
    return failure(
      409,
      "HOSTING_ATTEMPT_IN_FLIGHT",
      "Wait for the current deployment attempt to finish before rolling back.",
    );
  }

  /**
   * `begin_hosting_attempt` is keyed by immutable commit, so a rollback reuses the
   * attempt that originally deployed the target. Its commit is the only safe way
   * to start a reconciled attempt for an id created before this deployment.
   */
  const targetAttempt = attempts.data.find(
    (attempt) => attempt.railwayDeploymentId === target && attempt.sourceCommitSha,
  );
  if (!targetAttempt?.sourceCommitSha) {
    return failure(
      409,
      "ROLLBACK_TARGET_UNKNOWN",
      "The previous deployment has no recorded source commit, so it cannot be rolled back safely.",
    );
  }

  const eligibility = railwayExistingDeploymentEligibility();
  if (eligibility.eligible === false) {
    return failure(eligibility.status, eligibility.code, eligibility.error);
  }

  const begun = await beginHostingAttempt({
    projectId,
    sourceCommitSha: targetAttempt.sourceCommitSha,
    hostname: customerHostname(projectId),
  });
  if (isHostingStoreFailure(begun)) {
    return failure(
      begun.code === "53400" ? 409 : 500,
      begun.code === "53400" ? "HOSTING_ATTEMPT_IN_FLIGHT" : "HOSTING_ATTEMPT_FAILED",
      "The rollback could not be admitted. Nothing was changed.",
    );
  }
  if (
    begun.data.lifecycle !== "queued" &&
    !isTerminalLifecycle(begun.data.lifecycle)
  ) {
    return failure(
      409,
      "HOSTING_ATTEMPT_IN_FLIGHT",
      "Another deployment attempt already owns this project. Nothing was changed.",
    );
  }
  if (begun.data.lifecycle !== "queued") {
    const reopened = await reopenHostingAttempt(begun.data.id);
    if (isHostingStoreFailure(reopened) || reopened.data !== true) {
      return failure(
        409,
        "HOSTING_ATTEMPT_OPEN_FAILED",
        "The rollback attempt could not be reopened. Nothing was changed.",
      );
    }
  }

  /**
   * Durable admission happens BEFORE the provider mutation, but it records only
   * the immutable infrastructure ids — never the target deployment id or an old
   * custom-domain id. Both would be older than the reopened attempt and would be
   * rejected by migration 76's stale-evidence rule. Until Railway answers, the
   * reconciler waits in its short adoption grace window; the NEW deployment id
   * replaces that state immediately after Railway answers.
   */
  const admitted = await recordHostingAttemptResources({
    id: begun.data.id,
    lifecycle: "queued",
    fields: {
      railway_project_id: row.railway_project_id,
      railway_service_id: row.railway_service_id,
      railway_environment_id: row.railway_environment_id,
      previous_deployment_id: row.railway_deployment_id,
    },
  });
  if (isHostingStoreFailure(admitted) || admitted.data !== true) {
    await failHostingAttempt({
      id: begun.data.id,
      errorCode: "ROLLBACK_NOT_ADMITTED",
      errorSummary: "The rollback could not checkpoint its provider identifiers.",
    });
    return failure(409, "ROLLBACK_NOT_ADMITTED", "The rollback could not be admitted. Nothing was changed.");
  }

  let rolled: { id: string };
  try {
    rolled = await rollbackDeployment(eligibility.config, target);
  } catch (error) {
    await failHostingAttempt({
      id: begun.data.id,
      errorCode: "RAILWAY_ROLLBACK_FAILED",
      errorSummary: "Railway rejected the rollback.",
    });
    return failure(502, "RAILWAY_ROLLBACK_FAILED", safeMessage(error, "Railway rejected the rollback."));
  }

  /**
   * Migration 76 clears stale deployment/DNS/TLS/health evidence on reopen. The
   * worker must now observe the NEW Railway deployment id checkpointed here and
   * re-prove DNS, certificate and HTTPS before writing `ready`.
   */
  const tracked = await recordHostingAttemptResources({
    id: begun.data.id,
    lifecycle: "creating_service",
    fields: {
      railway_deployment_id: rolled.id,
    },
  });
  if (isHostingStoreFailure(tracked) || tracked.data !== true) {
    await failHostingAttempt({
      id: begun.data.id,
      errorCode: "ROLLBACK_NOT_RECORDED",
      errorSummary: "Railway started the rollback but its deployment id could not be checkpointed.",
    });
    return failure(
      500,
      "ROLLBACK_NOT_RECORDED",
      "Railway started the rollback, but its deployment could not be tracked. Refresh to see the current state.",
    );
  }

  const saved = await updateDeploymentRow(projectId, {
    status: "building",
    railway_deployment_id: rolled.id,
    railway_previous_deployment_id: row.railway_deployment_id ?? null,
    error_code: null,
    error_message: null,
  });
  if (isDeploymentStoreFailure(saved)) {
    return failure(
      500,
      "ROLLBACK_STATE_FAILED",
      "Railway started the rollback, but its state could not be saved. Refresh to see the current state.",
    );
  }
  return {
    ok: true,
    data: wire(saved.data, {
      phase: "deploying",
      history: await attemptHistory(projectId),
    }),
  };
}

/**
 * ═══ PROJECT DELETION ═══════════════════════════════════════════════════════
 *
 * The Mavly hostname is taken offline NOW (Cloudflare records + Railway custom
 * domain + edge route), and a durable job is queued for the remaining provider
 * resources. The project row can then be deleted without leaving a site serving
 * or losing the provider ids the worker needs.
 *
 * ⚠️ THIS IS NOT A SOURCE DELETION. The private GitHub repository and the
 * customer's code are preserved.
 */
export async function prepareRailwayProjectDeletion(
  userId: string,
  projectId: string,
): Promise<CustomerHostingResult<{ queued: boolean }> | null> {
  const result = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(result)) {
    return failure(500, result.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const row = result.data;
  if (!isRailwayDeploymentRow(row) || !row) return null;

  const project = await getProject(userId, projectId);
  if (isStoreFailure(project)) {
    return failure(500, "UNKNOWN", "Could not load this project.");
  }
  if (!project.data || project.data.user_id !== userId) {
    return failure(403, "FORBIDDEN", "Project not found.");
  }

  const hostname = row.mavly_hostname ?? customerHostname(projectId);

  /**
   * The durable job is enqueued FIRST. If the fast path below fails, the worker
   * still has everything it needs and the project can be deleted.
   */
  const queued = await enqueueHostingCleanup({
    projectId,
    kind: "delete",
    hostname,
    railwayProjectId: row.railway_project_id,
    railwayServiceId: row.railway_service_id,
    railwayEnvironmentId: row.railway_environment_id,
    railwayDomainIds: row.custom_domain_id ? [row.custom_domain_id] : [],
  });
  if (isHostingStoreFailure(queued)) {
    return failure(
      503,
      "HOSTING_CLEANUP_UNAVAILABLE",
      "The project's hosting cleanup could not be queued. The project was not deleted.",
    );
  }

  /**
   * Take the public host offline synchronously. A provider error is logged and the
   * durable job retries it; it must not block deletion of the user's project.
   */
  try {
    const cloudflare = readCloudflareConfig();
    if (cloudflare.enabled && cloudflare.problem === null) {
      await deleteTenantRecords(cloudflare, projectId);
      if (cloudflare.customerRoutingEnabled) {
        await deleteTenantWorkerRoute(cloudflare, projectId);
      }
    }
    const railway = readRailwayConfig();
    if (row.custom_domain_id && railway.enabled && railway.problem === null) {
      await deleteCustomDomain(railway, row.custom_domain_id);
    }
    if (readCustomerRoutingConfig().enabled) {
      await syncCustomerHostRoute({ projectId, hostname, active: false });
    }
  } catch (error) {
    console.warn("[customer-hosting] immediate host teardown was incomplete; the cleanup job will retry", {
      projectId,
      code:
        error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN",
    });
  }

  return { ok: true, data: { queued: true } };
}
