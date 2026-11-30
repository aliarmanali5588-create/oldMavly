/**
 * Narrow Railway public API surface used by Mavly.
 *
 * Endpoint, authentication and the operations below are taken from Railway's
 * published public-API documentation (GraphQL at
 * `https://backboard.railway.com/graphql/v2`, `Authorization: Bearer <token>`).
 * Only operations that documentation shows are implemented here: no endpoint is
 * invented, and an unavailable capability is reported rather than guessed.
 *
 * The transport is bounded: a fixed origin, an abort timeout and at most one
 * retry for a rate-limited or server-side transient response. It never follows a
 * caller-supplied URL.
 */

import type { RailwayConfig } from "./config";

export const RAILWAY_API_URL = "https://backboard.railway.com/graphql/v2";
const REQUEST_TIMEOUT_MS = 15_000;

export type RailwayFailureCode =
  | "not_configured"
  | "unauthorized"
  | "rate_limited"
  | "upstream_error"
  | "timeout"
  | "network_error"
  | "invalid_response";

export class RailwayError extends Error {
  // ⚠️ EXPLICIT FIELDS, NOT CONSTRUCTOR PARAMETER PROPERTIES. Node's strip-only
  // TypeScript loader (used by `npm test`) rejects parameter properties outright, so
  // this class was unimportable from any test that reached the Railway client.
  readonly code: RailwayFailureCode;
  readonly status: number;

  constructor(code: RailwayFailureCode, message: string, status = 0) {
    super(message);
    this.name = "RailwayError";
    this.code = code;
    this.status = status;
  }
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message?: string }>;
}

function classify(status: number): RailwayFailureCode {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  return "upstream_error";
}

async function post<T>(
  config: RailwayConfig,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  if (!config.enabled || config.problem !== null || !config.token) {
    throw new RailwayError("not_configured", "Railway hosting is not configured.");
  }

  let lastError: RailwayError | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(RAILWAY_API_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
        redirect: "error",
        signal: controller.signal,
        cache: "no-store",
      });

      if (!response.ok) {
        const code = classify(response.status);
        lastError = new RailwayError(code, `Railway answered ${response.status}.`, response.status);
        if ((code === "rate_limited" || response.status >= 500) && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 750));
          continue;
        }
        throw lastError;
      }

      const payload = (await response.json()) as GraphQLResponse<T>;
      if (payload.errors?.length) {
        /**
         * GraphQL errors are application answers (invalid input, unknown id).
         * They are not transient, so they are never retried.
         */
        throw new RailwayError(
          "invalid_response",
          payload.errors[0]?.message ?? "Railway rejected the request.",
          response.status,
        );
      }
      if (payload.data === undefined) {
        throw new RailwayError("invalid_response", "Railway returned no data.");
      }
      return payload.data;
    } catch (error) {
      if (error instanceof RailwayError) {
        if (error.code === "invalid_response" || error.code === "unauthorized") throw error;
        lastError = error;
      } else if (error instanceof DOMException && error.name === "AbortError") {
        lastError = new RailwayError("timeout", "Railway did not answer in time.");
      } else {
        lastError = new RailwayError("network_error", "Railway could not be reached.");
      }
      if (attempt === 1) break;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new RailwayError("network_error", "Railway could not be reached.");
}

export interface RailwayDeployment {
  id: string;
  status: string;
  createdAt: string | null;
}

export interface RailwayProjectRef {
  id: string;
  name: string;
}

export async function listProjects(
  config: RailwayConfig,
  first = 25,
): Promise<RailwayProjectRef[]> {
  const data = await post<{ projects: { edges: Array<{ node: RailwayProjectRef }> } | null }>(
    config,
    `query projects($first: Int) {
      projects(first: $first) {
        edges { node { id name } }
      }
    }`,
    { first: Math.max(1, Math.min(first, 100)) },
  );
  return (data.projects?.edges ?? []).map((edge) => edge.node);
}

export async function findProjectByName(
  config: RailwayConfig,
  name: string,
): Promise<RailwayProjectRef | null> {
  const projects = await listProjects(config, 100);
  return projects.find((project) => project.name === name) ?? null;
}

/**
 * Create the empty project that will hold one customer service.
 *
 * The name is supplied by Mavly from the owned project id, never by a browser.
 */
export async function createProject(
  config: RailwayConfig,
  input: { name: string; description?: string },
): Promise<RailwayProjectRef> {
  const data = await post<{ projectCreate: RailwayProjectRef }>(
    config,
    `mutation projectCreate($input: ProjectCreateInput!) {
      projectCreate(input: $input) { id name }
    }`,
    {
      input: {
        name: input.name,
        workspaceId: config.workspaceId,
        ...(input.description ? { description: input.description } : {}),
      },
    },
  );
  return data.projectCreate;
}

/** The default environment Railway creates with the project. */
export async function listProjectEnvironments(
  config: RailwayConfig,
  projectId: string,
): Promise<Array<{ id: string; name: string }>> {
  const data = await post<{
    project: { environments: { edges: Array<{ node: { id: string; name: string } }> } } | null;
  }>(
    config,
    `query project($id: String!) {
      project(id: $id) {
        environments { edges { node { id name } } }
      }
    }`,
    { id: projectId },
  );
  if (!data.project) throw new RailwayError("invalid_response", "The Railway project was not found.");
  return data.project.environments.edges.map((edge) => edge.node);
}

/**
 * Existing services in one customer project.
 *
 * ⚠️ USED FOR IDEMPOTENCY, NOT DISCOVERY. `createProject`/`serviceCreate` are not
 * naturally idempotent: a retry after a database write failure could otherwise
 * create a second project or service. The service layer lists by its own
 * deterministic name first and adopts the existing resource.
 */
export async function listProjectServices(
  config: RailwayConfig,
  projectId: string,
): Promise<Array<{ id: string; name: string }>> {
  const data = await post<{
    project: { services: { edges: Array<{ node: { id: string; name: string } }> } } | null;
  }>(
    config,
    `query project($id: String!) {
      project(id: $id) {
        services { edges { node { id name } } }
      }
    }`,
    { id: projectId },
  );
  if (!data.project) throw new RailwayError("invalid_response", "The Railway project was not found.");
  return data.project.services.edges.map((edge) => edge.node);
}

/**
 * Create a service bound to one private GitHub repository and branch.
 *
 * ⚠️ THE RAILWAY GITHUB APP MUST BE INSTALLED ON THE REPOSITORY OWNER. Railway
 * returns a GraphQL error when it cannot read the repository; that is reported
 * as `railway_github_app_required` by the service layer, never as a success.
 */
export async function createServiceFromRepository(
  config: RailwayConfig,
  input: { projectId: string; name: string; repo: string; branch: string },
): Promise<{ id: string; name: string }> {
  const data = await post<{ serviceCreate: { id: string; name: string } }>(
    config,
    `mutation serviceCreate($input: ServiceCreateInput!) {
      serviceCreate(input: $input) { id name }
    }`,
    {
      input: {
        projectId: input.projectId,
        name: input.name,
        source: { repo: input.repo },
        branch: input.branch,
      },
    },
  );
  return data.serviceCreate;
}

/** Attach an existing service to a repository branch. */
export async function connectServiceToRepository(
  config: RailwayConfig,
  input: { serviceId: string; repo: string; branch: string },
): Promise<boolean> {
  const data = await post<{ serviceConnect: { id: string } | null }>(
    config,
    `mutation serviceConnect($id: String!, $input: ServiceConnectInput!) {
      serviceConnect(id: $id, input: $input) { id }
    }`,
    { id: input.serviceId, input: { repo: input.repo, branch: input.branch } },
  );
  return data.serviceConnect?.id === input.serviceId;
}

/** Build/deploy settings for one service instance. */
export async function updateServiceInstance(
  config: RailwayConfig,
  input: {
    serviceId: string;
    environmentId: string;
    startCommand?: string;
    buildCommand?: string;
    healthcheckPath?: string;
    restartPolicyType?: "ON_FAILURE" | "ALWAYS" | "NEVER";
    numReplicas?: number;
  },
): Promise<boolean> {
  const { serviceId, environmentId, ...settings } = input;
  const data = await post<{ serviceInstanceUpdate: boolean }>(
    config,
    `mutation serviceInstanceUpdate($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
      serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
    }`,
    { serviceId, environmentId, input: settings },
  );
  return data.serviceInstanceUpdate === true;
}

/**
 * Deploy one exact commit. The commit SHA is what makes the deployment
 * immutable: a later push to the branch cannot change what was deployed.
 *
 * Railway returns the deployment id as a scalar.
 */
export async function deployServiceAtCommit(
  config: RailwayConfig,
  input: { serviceId: string; environmentId: string; commitSha: string },
): Promise<{ deploymentId: string }> {
  const data = await post<{ serviceInstanceDeployV2: string | null }>(
    config,
    `mutation deploy($serviceId: String!, $environmentId: String!, $commitSha: String!) {
      serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha)
    }`,
    input,
  );
  const deploymentId = data.serviceInstanceDeployV2;
  if (!deploymentId) {
    throw new RailwayError("invalid_response", "Railway did not return a deployment id.");
  }
  return { deploymentId };
}

/** Current state of one deployment. */
export async function getDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<{ id: string; status: string; createdAt: string | null }> {
  const data = await post<{
    deployment: { id: string; status: string; createdAt: string | null } | null;
  }>(
    config,
    `query deployment($id: String!) { deployment(id: $id) { id status createdAt } }`,
    { id: deploymentId },
  );
  if (!data.deployment) {
    throw new RailwayError("invalid_response", "The Railway deployment was not found.");
  }
  return data.deployment;
}

/** Provider-reported resource limits (JSON object), used by the admin view. */
export async function getServiceInstanceLimits(
  config: RailwayConfig,
  input: { serviceId: string; environmentId: string },
): Promise<Record<string, unknown>> {
  const data = await post<{ serviceInstanceLimits: Record<string, unknown> | null }>(
    config,
    `query serviceInstanceLimits($serviceId: String!, $environmentId: String!) {
      serviceInstanceLimits(serviceId: $serviceId, environmentId: $environmentId)
    }`,
    input,
  );
  return data.serviceInstanceLimits ?? {};
}

/** Verify the token and workspace are usable before any customer resource is created. */
export async function verifyRailwayAccess(config: RailwayConfig): Promise<{ workspaceName: string }> {
  const data = await post<{ workspace: { name: string } | null }>(
    config,
    `query workspace($workspaceId: String!) { workspace(workspaceId: $workspaceId) { name } }`,
    { workspaceId: config.workspaceId },
  );
  if (!data.workspace) {
    throw new RailwayError("invalid_response", "The configured Railway workspace was not found.");
  }
  return { workspaceName: data.workspace.name };
}

/**
 * ═══ SERVICE VARIABLES ══════════════════════════════════════════════════════
 *
 * Operations below follow Railway's published "Manage Variables with the Public
 * API" documentation: `variables`, `variableCollectionUpsert` and
 * `variableDelete`. No mutation is invented.
 *
 * ⚠️ `listServiceVariableNames` RETURNS NAMES ONLY. The provider returns every
 * variable's value, including the customer's database credential; this wrapper
 * discards the values before returning so no caller can log, store or return
 * one. Use it to verify presence, never to read a secret.
 */
export async function listServiceVariableNames(
  config: RailwayConfig,
  input: { projectId: string; environmentId: string; serviceId: string },
): Promise<string[]> {
  const data = await post<{ variables: Record<string, string> | null }>(
    config,
    `query variables($projectId: String!, $environmentId: String!, $serviceId: String) {
      variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
    }`,
    input,
  );
  return Object.keys(data.variables ?? {}).sort();
}

/**
 * Compare the exact provider values without returning or logging them.
 *
 * Railway's variables query includes plaintext values; only names that failed
 * comparison leave this function. Callers must never persist the response body.
 */
export async function verifyServiceVariables(
  config: RailwayConfig,
  input: {
    projectId: string;
    environmentId: string;
    serviceId: string;
    variables: Record<string, string>;
  },
): Promise<string[]> {
  const data = await post<{ variables: Record<string, string> | null }>(
    config,
    `query variables($projectId: String!, $environmentId: String!, $serviceId: String) {
      variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
    }`,
    {
      projectId: input.projectId,
      environmentId: input.environmentId,
      serviceId: input.serviceId,
    },
  );
  const actual = data.variables ?? {};
  return Object.entries(input.variables)
    .filter(([name, expected]) => actual[name] !== expected)
    .map(([name]) => name)
    .sort();
}

/**
 * Create or update a set of service variables.
 *
 * `replace` is never sent: merging is the safe default, so a configuration sync
 * cannot delete an unrelated customer variable. Deleting is a separate,
 * explicit call.
 */
export async function upsertServiceVariables(
  config: RailwayConfig,
  input: {
    projectId: string;
    environmentId: string;
    serviceId: string;
    variables: Record<string, string>;
  },
): Promise<boolean> {
  if (Object.keys(input.variables).length === 0) return true;
  const data = await post<{ variableCollectionUpsert: boolean }>(
    config,
    `mutation variableCollectionUpsert($input: VariableCollectionUpsertInput!) {
      variableCollectionUpsert(input: $input)
    }`,
    {
      input: {
        projectId: input.projectId,
        environmentId: input.environmentId,
        serviceId: input.serviceId,
        variables: input.variables,
      },
    },
  );
  return data.variableCollectionUpsert === true;
}

/** Delete one service variable by name. Never deletes by value. */
export async function deleteServiceVariable(
  config: RailwayConfig,
  input: { projectId: string; environmentId: string; serviceId: string; name: string },
): Promise<boolean> {
  const data = await post<{ variableDelete: boolean }>(
    config,
    `mutation variableDelete($projectId: String!, $environmentId: String!, $serviceId: String!, $name: String!) {
      variableDelete(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, name: $name)
    }`,
    input,
  );
  return data.variableDelete === true;
}

/**
 * Create a service from a public image. Documented, but NOT sufficient for a
 * customer database: an image service has no Railway volume, so its data would
 * not persist. Do not use this to provision PostgreSQL.
 */
export async function createServiceFromImage(
  config: RailwayConfig,
  input: { projectId: string; name: string; image: string },
): Promise<{ id: string; name: string }> {
  const data = await post<{ serviceCreate: { id: string; name: string } }>(
    config,
    `mutation serviceCreate($input: ServiceCreateInput!) {
      serviceCreate(input: $input) { id name }
    }`,
    {
      input: {
        projectId: input.projectId,
        name: input.name,
        source: { image: input.image },
      },
    },
  );
  return data.serviceCreate;
}

/** Delete one customer service and all its deployments. */
export async function deleteService(
  config: RailwayConfig,
  serviceId: string,
): Promise<boolean> {
  const data = await post<{ serviceDelete: boolean }>(
    config,
    `mutation serviceDelete($id: String!) { serviceDelete(id: $id) }`,
    { id: serviceId },
  );
  return data.serviceDelete === true;
}

/**
 * Deploy the service's current source. Railway's documented mutation takes the
 * service and environment ids and returns a boolean.
 */
export async function deployServiceInstance(
  config: RailwayConfig,
  input: { serviceId: string; environmentId: string },
): Promise<{ accepted: boolean }> {
  const data = await post<{ serviceInstanceDeploy: boolean }>(
    config,
    `mutation deploy($serviceId: String!, $environmentId: String!) {
      serviceInstanceDeploy(serviceId: $serviceId, environmentId: $environmentId)
    }`,
    { serviceId: input.serviceId, environmentId: input.environmentId },
  );
  return { accepted: data.serviceInstanceDeploy === true };
}

/**
 * Latest deployments for one service. Railway's documented query returns a
 * newest-first edge list; the status string is provider-owned, so it is passed
 * through rather than translated into a Mavly claim.
 */
export async function listServiceDeployments(
  config: RailwayConfig,
  input: { projectId: string; serviceId: string; limit?: number },
): Promise<RailwayDeployment[]> {
  const data = await post<{
    deployments: {
      edges: Array<{
        node: { id: string; status: string; createdAt: string | null };
      }>;
    };
  }>(
    config,
    `query deployments($input: DeploymentListInput!, $first: Int) {
      deployments(input: $input, first: $first) {
        edges { node { id status createdAt } }
      }
    }`,
    {
      input: { projectId: input.projectId, serviceId: input.serviceId },
      first: Math.min(Math.max(input.limit ?? 5, 1), 20),
    },
  );
  return data.deployments.edges.map((edge) => ({
    id: edge.node.id,
    status: edge.node.status,
    createdAt: edge.node.createdAt,
  }));
}

export interface RailwayDomain {
  id: string;
  domain: string;
  kind: "service" | "custom";
  /** Provider verification state, when the provider reports one. */
  verified: boolean | null;
}

/** Both Railway-provided and custom domains for a service. */
export async function listServiceDomains(
  config: RailwayConfig,
  input: { projectId: string; environmentId: string; serviceId: string },
): Promise<RailwayDomain[]> {
  const data = await post<{
    domains: {
      serviceDomains: Array<{ id: string; domain: string }>;
      customDomains: Array<{
        id: string;
        domain: string;
        status: {
          dnsRecords: Array<{ hostlabel: string; requiredValue: string; status: string }>;
        } | null;
      }>;
    };
  }>(
    config,
    `query domains($projectId: String!, $environmentId: String!, $serviceId: String!) {
      domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) {
        serviceDomains { id domain }
        customDomains {
          id
          domain
          status { dnsRecords { hostlabel requiredValue status } }
        }
      }
    }`,
    input,
  );
  return [
    ...data.domains.serviceDomains.map((domain) => ({
      id: domain.id,
      domain: domain.domain,
      kind: "service" as const,
      verified: null,
    })),
    ...data.domains.customDomains.map((domain) => ({
      id: domain.id,
      domain: domain.domain,
      kind: "custom" as const,
      /**
       * Railway reports per-record DNS status, not a single verified flag. Only
       * when it reports no records at all is the claim definitive.
       */
      verified:
        domain.status === null
          ? null
          : domain.status.dnsRecords.length > 0 &&
              domain.status.dnsRecords.every((record) => record.status === "VALID")
            ? true
            : false,
    })),
  ];
}

/**
 * Attach an exact hostname to a service.
 *
 * Railway's `customDomainCreate` is the documented operation for a hostname the
 * customer supplies; `serviceDomainCreate` generates a Railway-provided domain
 * and takes no hostname. The caller must pass a hostname Mavly derived from an
 * owned project, never a browser-supplied value.
 */
export async function createCustomDomain(
  config: RailwayConfig,
  input: { projectId: string; environmentId: string; serviceId: string; domain: string },
): Promise<{
  id: string;
  domain: string;
  verificationToken: string | null;
  dnsRecords: Array<{ hostlabel: string; requiredValue: string }>;
}> {
  const data = await post<{
    customDomainCreate: {
      id: string;
      domain: string;
      status: {
        verificationToken: string | null;
        dnsRecords: Array<{ hostlabel: string; requiredValue: string }>;
      } | null;
    };
  }>(
    config,
    `mutation customDomainCreate($input: CustomDomainCreateInput!) {
      customDomainCreate(input: $input) {
        id
        domain
        status { verificationToken dnsRecords { hostlabel requiredValue } }
      }
    }`,
    { input },
  );
  return {
    id: data.customDomainCreate.id,
    domain: data.customDomainCreate.domain,
    verificationToken: data.customDomainCreate.status?.verificationToken ?? null,
    dnsRecords: data.customDomainCreate.status?.dnsRecords ?? [],
  };
}

/**
 * Domain readiness: every routing record VALID and the certificate ISSUED.
 *
 * Both are required before Mavly may call a hostname live. Railway reports the
 * DNS record states and the certificate state separately, so the two are
 * returned as separate facts rather than squeezed into one optimistic boolean.
 */
export interface RailwayCustomDomainStatus {
  id: string;
  domain: string;
  dns: Array<{
    hostlabel: string;
    requiredValue: string;
    currentValue: string | null;
    status: string;
  }>;
  dnsValid: boolean;
  certificateStatus: string | null;
  certificateIssued: boolean;
  verificationToken: string | null;
}

export async function getCustomDomainStatus(
  config: RailwayConfig,
  input: { id: string; projectId: string },
): Promise<RailwayCustomDomainStatus> {
  const data = await post<{
    customDomain: {
      id: string;
      domain: string;
      status: {
        verificationToken: string | null;
        certificateStatus: string | null;
        dnsRecords: Array<{
          hostlabel: string;
          requiredValue: string;
          currentValue: string | null;
          status: string;
        }>;
      } | null;
    } | null;
  }>(
    config,
    `query customDomain($id: String!, $projectId: String!) {
      customDomain(id: $id, projectId: $projectId) {
        id
        domain
        status {
          verificationToken
          certificateStatus
          dnsRecords { hostlabel requiredValue currentValue status }
        }
      }
    }`,
    input,
  );
  if (!data.customDomain) {
    throw new RailwayError("invalid_response", "The Railway custom domain was not found.");
  }
  const dns = data.customDomain.status?.dnsRecords ?? [];
  return {
    id: data.customDomain.id,
    domain: data.customDomain.domain,
    dns,
    dnsValid: dns.length > 0 && dns.every((record) => record.status === "VALID"),
    certificateStatus: data.customDomain.status?.certificateStatus ?? null,
    certificateIssued: data.customDomain.status?.certificateStatus === "ISSUED",
    verificationToken: data.customDomain.status?.verificationToken ?? null,
  };
}

/** A hostname Railway will accept (not already attached elsewhere). */
export async function checkCustomDomainAvailable(
  config: RailwayConfig,
  domain: string,
): Promise<{ available: boolean; message: string | null }> {
  const data = await post<{
    customDomainAvailable: { available: boolean; message: string | null } | null;
  }>(
    config,
    `query customDomainAvailable($domain: String!) {
      customDomainAvailable(domain: $domain) { available message }
    }`,
    { domain },
  );
  return data.customDomainAvailable ?? { available: false, message: null };
}

export async function deleteCustomDomain(
  config: RailwayConfig,
  id: string,
): Promise<boolean> {
  const data = await post<{ customDomainDelete: boolean }>(
    config,
    `mutation customDomainDelete($id: String!) { customDomainDelete(id: $id) }`,
    { id },
  );
  return data.customDomainDelete === true;
}

/**
 * Roll a service back to a previous deployment. Railway's documented mutation
 * takes the deployment id and returns the new deployment.
 */
export async function rollbackDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<{ id: string }> {
  const data = await post<{ deploymentRollback: { id: string } }>(
    config,
    `mutation deploymentRollback($id: String!) { deploymentRollback(id: $id) { id } }`,
    { id: deploymentId },
  );
  return data.deploymentRollback;
}

export async function deleteServiceDomain(
  config: RailwayConfig,
  domainId: string,
): Promise<boolean> {
  const data = await post<{ serviceDomainDelete: boolean }>(
    config,
    `mutation serviceDomainDelete($id: String!) { serviceDomainDelete(id: $id) }`,
    { id: domainId },
  );
  return data.serviceDomainDelete === true;
}

/**
 * ═══ VOLUMES, ENVIRONMENTS, TCP PROXIES, PROJECT LIFECYCLE ═══════════════════
 *
 * These wrap Railway's published operations only. Every wrapper returns the
 * provider's own identifiers and no credential.
 *
 * ⚠️ `createVolume` AND `createTcpProxy` ARE NOT EXERCISED BY ANY TEST OR LIVE
 * CALL IN THIS REPOSITORY. Their input shapes follow Railway's documented
 * `VolumeCreateInput` / `tcpProxyCreate` contracts, and the provisioning service
 * refuses to run them unless an operator has confirmed them on the live account
 * (`MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED`). See
 * `docs/migration/RAILWAY_POSTGRESQL_IMPLEMENTATION.md`.
 */

export interface RailwayVolumeRef {
  id: string;
  name: string | null;
  mountPath: string | null;
}

/** Create a volume and mount it into one service instance. */
export async function createVolume(
  config: RailwayConfig,
  input: {
    projectId: string;
    environmentId: string;
    serviceId: string;
    mountPath: string;
    name?: string;
  },
): Promise<RailwayVolumeRef> {
  const data = await post<{
    volumeCreate: { id: string; name?: string | null; mountPath?: string | null } | null;
  }>(
    config,
    `mutation volumeCreate($input: VolumeCreateInput!) {
      volumeCreate(input: $input) { id name mountPath }
    }`,
    {
      input: {
        projectId: input.projectId,
        environmentId: input.environmentId,
        serviceId: input.serviceId,
        mountPath: input.mountPath,
        ...(input.name ? { name: input.name } : {}),
      },
    },
  );
  if (!data.volumeCreate?.id) {
    throw new RailwayError("invalid_response", "Railway did not return a volume id.");
  }
  return {
    id: data.volumeCreate.id,
    name: data.volumeCreate.name ?? null,
    mountPath: data.volumeCreate.mountPath ?? input.mountPath,
  };
}

/** List the volumes attached to one project, so a retry reuses one. */
export async function listVolumes(
  config: RailwayConfig,
  projectId: string,
): Promise<RailwayVolumeRef[]> {
  const data = await post<{
    volumes: {
      edges: Array<{
        node: { id: string; name?: string | null; volumeInstances?: { edges: Array<{ node: { mountPath: string | null } }> } | null };
      }>;
    } | null;
  }>(
    config,
    `query volumes($projectId: String!) {
      volumes(projectId: $projectId) {
        edges {
          node {
            id
            name
            volumeInstances { edges { node { mountPath } } }
          }
        }
      }
    }`,
    { projectId },
  );
  return (data.volumes?.edges ?? []).map((edge) => ({
    id: edge.node.id,
    name: edge.node.name ?? null,
    mountPath: edge.node.volumeInstances?.edges[0]?.node.mountPath ?? null,
  }));
}

/** Delete a volume. Used only by an explicit, ownership-checked teardown. */
export async function deleteVolume(
  config: RailwayConfig,
  volumeId: string,
): Promise<boolean> {
  const data = await post<{ volumeDelete: boolean }>(
    config,
    `mutation volumeDelete($volumeId: String!) { volumeDelete(volumeId: $volumeId) }`,
    { volumeId },
  );
  return data.volumeDelete === true;
}

/** Create a named environment (for example a per-project `production`). */
export async function createEnvironment(
  config: RailwayConfig,
  input: { projectId: string; name: string },
): Promise<{ id: string; name: string }> {
  const data = await post<{ environmentCreate: { id: string; name: string } }>(
    config,
    `mutation environmentCreate($input: EnvironmentCreateInput!) {
      environmentCreate(input: $input) { id name }
    }`,
    { input: { projectId: input.projectId, name: input.name } },
  );
  return data.environmentCreate;
}

export interface RailwayTcpProxyRef {
  id: string;
  domain: string;
  proxyPort: number;
}

/**
 * Create a TCP proxy for a database service. The provider reports the external
 * host and port; Mavly never invents one.
 */
export async function createTcpProxy(
  config: RailwayConfig,
  input: { serviceId: string; environmentId: string },
): Promise<RailwayTcpProxyRef> {
  const data = await post<{
    tcpProxyCreate:
      | { id: string; domain: string; proxyPort: number }
      | null;
  }>(
    config,
    `mutation tcpProxyCreate($input: TcpProxyCreateInput!) {
      tcpProxyCreate(input: $input) { id domain proxyPort }
    }`,
    {
      input: {
        serviceId: input.serviceId,
        environmentId: input.environmentId,
        applicationPort: 5432,
      },
    },
  );
  if (!data.tcpProxyCreate?.id || !data.tcpProxyCreate.domain) {
    throw new RailwayError("invalid_response", "Railway did not return a TCP proxy endpoint.");
  }
  return data.tcpProxyCreate;
}

export async function deleteTcpProxy(
  config: RailwayConfig,
  id: string,
): Promise<boolean> {
  const data = await post<{ tcpProxyDelete: boolean }>(
    config,
    `mutation tcpProxyDelete($id: String!) { tcpProxyDelete(id: $id) }`,
    { id },
  );
  return data.tcpProxyDelete === true;
}

/** Delete a whole customer project. Only an explicit, ownership-checked teardown. */
export async function deleteProject(
  config: RailwayConfig,
  projectId: string,
): Promise<boolean> {
  const data = await post<{ projectDelete: boolean }>(
    config,
    `mutation projectDelete($id: String!) { projectDelete(id: $id) }`,
    { id: projectId },
  );
  return data.projectDelete === true;
}

/**
 * Alias kept for callers that must be explicit that the update MERGES settings:
 * `serviceInstanceUpdate` never sends a `replace` flag and `upsertServiceVariables`
 * never deletes an unrelated variable.
 */
export const serviceInstanceUpdateSafe = updateServiceInstance;

/**
 * ═══ DEPLOYMENT OBSERVATION AND CONTROL ═════════════════════════════════════
 *
 * The operations below are taken verbatim from Railway's published public-API
 * cookbook (`/integrations/api/manage-deployments.md`). Nothing here is invented:
 * a capability Railway does not document is not implemented, and the provider
 * abstraction reports it as unsupported rather than simulating it.
 *
 * ⚠️ LOGS ARE UNTRUSTED TEXT. They are returned as-is by this transport layer and
 * MUST be redacted and bounded before they reach a database row, a log line or a
 * browser. `src/lib/deployment/deployment-logs.ts` is the only place allowed to
 * hand them to a caller.
 */

export interface RailwayLogEntry {
  timestamp: string;
  message: string;
  severity: string;
}

/** Railway's documented deployment statuses, plus the values it may add later. */
export const RAILWAY_DEPLOYMENT_STATUSES = [
  "BUILDING",
  "DEPLOYING",
  "SUCCESS",
  "FAILED",
  "CRASHED",
  "REMOVED",
  "SLEEPING",
  "SKIPPED",
  "WAITING",
  "QUEUED",
] as const;

export interface RailwayDeploymentDetail {
  id: string;
  status: string;
  createdAt: string | null;
  url: string | null;
  staticUrl: string | null;
  /** Provider's own answer to "may this be redeployed?" — null when absent. */
  canRedeploy: boolean | null;
  /**
   * Provider's own answer to "may this be rolled back TO?".
   *
   * ⚠️ This is the ONLY authority for rollback eligibility. Railway retains a
   * bounded number of previous images, so an older deployment can exist in
   * Mavly's history and still be ineligible. Guessing from history is wrong.
   */
  canRollback: boolean | null;
}

/**
 * One deployment, including the provider's own rollback/redeploy eligibility.
 *
 * A separate function from `getDeployment` because the reconciler's hot path only
 * needs `status`, and asking for four more fields on every tick is a needless
 * widening of a query that runs constantly.
 */
export async function getDeploymentDetail(
  config: RailwayConfig,
  deploymentId: string,
): Promise<RailwayDeploymentDetail> {
  const data = await post<{
    deployment: {
      id: string;
      status: string;
      createdAt: string | null;
      url: string | null;
      staticUrl: string | null;
      canRedeploy: boolean | null;
      canRollback: boolean | null;
    } | null;
  }>(
    config,
    `query deployment($id: String!) {
      deployment(id: $id) {
        id
        status
        createdAt
        url
        staticUrl
        canRedeploy
        canRollback
      }
    }`,
    { id: deploymentId },
  );
  if (!data.deployment) {
    throw new RailwayError("invalid_response", "The Railway deployment was not found.");
  }
  return {
    id: data.deployment.id,
    status: data.deployment.status,
    createdAt: data.deployment.createdAt,
    url: data.deployment.url,
    staticUrl: data.deployment.staticUrl,
    canRedeploy: data.deployment.canRedeploy ?? null,
    canRollback: data.deployment.canRollback ?? null,
  };
}

const LOG_LIMIT_MAX = 500;

function boundedLogLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return LOG_LIMIT_MAX;
  return Math.min(Math.max(Math.trunc(limit), 1), LOG_LIMIT_MAX);
}

/**
 * Build-time output for one deployment.
 *
 * ⚠️ `buildLogs` is a BUILD log. It is empty for a deployment that never reached
 * the build stage, and it is not a runtime log — conflating the two is how a
 * "no logs" screen gets shown for a deployment that is actually crash-looping.
 */
export async function getBuildLogs(
  config: RailwayConfig,
  input: { deploymentId: string; limit?: number },
): Promise<RailwayLogEntry[]> {
  const data = await post<{ buildLogs: RailwayLogEntry[] | null }>(
    config,
    `query buildLogs($deploymentId: String!, $limit: Int) {
      buildLogs(deploymentId: $deploymentId, limit: $limit) {
        timestamp
        message
        severity
      }
    }`,
    { deploymentId: input.deploymentId, limit: boundedLogLimit(input.limit) },
  );
  return data.buildLogs ?? [];
}

/**
 * Application runtime output for one deployment.
 *
 * The optional time window is Railway's own `startDate`/`endDate` (ISO 8601). It is
 * forwarded only when supplied, so the provider's default window applies otherwise.
 */
export async function getRuntimeLogs(
  config: RailwayConfig,
  input: {
    deploymentId: string;
    limit?: number;
    filter?: string;
    startDate?: string;
    endDate?: string;
  },
): Promise<RailwayLogEntry[]> {
  const data = await post<{ deploymentLogs: RailwayLogEntry[] | null }>(
    config,
    `query deploymentLogs(
      $deploymentId: String!
      $limit: Int
      $filter: String
      $startDate: DateTime
      $endDate: DateTime
    ) {
      deploymentLogs(
        deploymentId: $deploymentId
        limit: $limit
        filter: $filter
        startDate: $startDate
        endDate: $endDate
      ) {
        timestamp
        message
        severity
      }
    }`,
    {
      deploymentId: input.deploymentId,
      limit: boundedLogLimit(input.limit),
      ...(input.filter ? { filter: input.filter } : {}),
      ...(input.startDate ? { startDate: input.startDate } : {}),
      ...(input.endDate ? { endDate: input.endDate } : {}),
    },
  );
  return data.deploymentLogs ?? [];
}

/**
 * Rebuild and redeploy an existing deployment.
 *
 * ⚠️ A REDEPLOY IS NOT A ROLLBACK AND NOT A RESTART. It runs the build again
 * against the same source, so it can fail where the original succeeded (a
 * dependency yanked upstream, a base image change). It is never a substitute for
 * restoring a known-good image.
 */
export async function redeployDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<{ id: string; status: string }> {
  const data = await post<{ deploymentRedeploy: { id: string; status: string } | null }>(
    config,
    `mutation deploymentRedeploy($id: String!) {
      deploymentRedeploy(id: $id) { id status }
    }`,
    { id: deploymentId },
  );
  if (!data.deploymentRedeploy) {
    throw new RailwayError("invalid_response", "Railway did not accept the redeploy request.");
  }
  return data.deploymentRedeploy;
}

/**
 * Restart a running deployment without rebuilding.
 *
 * ⚠️ A RESTART IS NOT A REDEPLOY. It reuses the deployed image, so it cannot fix a
 * build failure — only a crashed or wedged process.
 */
export async function restartDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<boolean> {
  const data = await post<{ deploymentRestart: boolean }>(
    config,
    `mutation deploymentRestart($id: String!) { deploymentRestart(id: $id) }`,
    { id: deploymentId },
  );
  return data.deploymentRestart === true;
}

/**
 * Stop a running deployment.
 *
 * The image and the deployment record survive; the service stops serving. Distinct
 * from unpublish (which detaches the public hostname) and from remove (which drops
 * the record from history).
 */
export async function stopDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<boolean> {
  const data = await post<{ deploymentStop: boolean }>(
    config,
    `mutation deploymentStop($id: String!) { deploymentStop(id: $id) }`,
    { id: deploymentId },
  );
  return data.deploymentStop === true;
}

/**
 * Cancel a deployment that is building or queued.
 *
 * ⚠️ Railway only cancels a deployment that has not finished. Cancelling a
 * `SUCCESS` deployment is not a takedown — it is a provider error, and the caller
 * turns it into a truthful refusal rather than pretending the site went down.
 */
export async function cancelDeployment(
  config: RailwayConfig,
  deploymentId: string,
): Promise<boolean> {
  const data = await post<{ deploymentCancel: boolean }>(
    config,
    `mutation deploymentCancel($id: String!) { deploymentCancel(id: $id) }`,
    { id: deploymentId },
  );
  return data.deploymentCancel === true;
}

/**
 * List deployments for a service in an environment, newest first.
 *
 * `status.successfulOnly` is Railway's documented filter and is used by the
 * rollback-target listing so an eligible target is a deployment that actually ran.
 */
export async function listDeploymentsForService(
  config: RailwayConfig,
  input: {
    projectId: string;
    serviceId: string;
    environmentId: string;
    limit?: number;
    successfulOnly?: boolean;
  },
): Promise<RailwayDeploymentDetail[]> {
  const data = await post<{
    deployments: {
      edges: Array<{
        node: {
          id: string;
          status: string;
          createdAt: string | null;
          url: string | null;
          staticUrl: string | null;
        };
      }>;
    } | null;
  }>(
    config,
    `query deployments($input: DeploymentListInput!, $first: Int) {
      deployments(input: $input, first: $first) {
        edges {
          node { id status createdAt url staticUrl }
        }
      }
    }`,
    {
      input: {
        projectId: input.projectId,
        serviceId: input.serviceId,
        environmentId: input.environmentId,
        ...(input.successfulOnly ? { status: { successfulOnly: true } } : {}),
      },
      first: Math.min(Math.max(input.limit ?? 20, 1), 50),
    },
  );
  return (data.deployments?.edges ?? []).map((edge) => ({
    id: edge.node.id,
    status: edge.node.status,
    createdAt: edge.node.createdAt,
    url: edge.node.url,
    staticUrl: edge.node.staticUrl,
    /**
     * The list query does not return eligibility. `null` means "not asked", and
     * the rollback path asks `getDeploymentDetail` for the specific target before
     * it claims a rollback is possible.
     */
    canRedeploy: null,
    canRollback: null,
  }));
}

/**
 * Create a named environment, optionally cloning another environment's variables.
 *
 * `sourceEnvironmentId` is what makes a preview environment actually usable: a
 * preview cloned from production inherits the variable NAMES and values it needs
 * to boot, without Mavly copying secrets itself.
 *
 * `skipInitialDeploys` is passed so creating an environment does not immediately
 * start a build the user did not ask for.
 */
export async function createEnvironmentFrom(
  config: RailwayConfig,
  input: {
    projectId: string;
    name: string;
    sourceEnvironmentId?: string;
    ephemeral?: boolean;
    skipInitialDeploys?: boolean;
  },
): Promise<{ id: string; name: string }> {
  const data = await post<{ environmentCreate: { id: string; name: string } | null }>(
    config,
    `mutation environmentCreate($input: EnvironmentCreateInput!) {
      environmentCreate(input: $input) { id name }
    }`,
    {
      input: {
        projectId: input.projectId,
        name: input.name,
        ...(input.sourceEnvironmentId
          ? { sourceEnvironmentId: input.sourceEnvironmentId }
          : {}),
        ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
        ...(input.skipInitialDeploys !== undefined
          ? { skipInitialDeploys: input.skipInitialDeploys }
          : {}),
      },
    },
  );
  if (!data.environmentCreate) {
    throw new RailwayError("invalid_response", "Railway did not create the environment.");
  }
  return data.environmentCreate;
}

/**
 * Delete an environment.
 *
 * ⚠️ DESTRUCTIVE AND CASCADING. Railway deletes the environment AND all of its
 * deployments. This must never be reachable for a production environment, and the
 * caller is responsible for that refusal before it gets here.
 */
export async function deleteEnvironment(
  config: RailwayConfig,
  environmentId: string,
): Promise<boolean> {
  const data = await post<{ environmentDelete: boolean }>(
    config,
    `mutation environmentDelete($id: String!) { environmentDelete(id: $id) }`,
    { id: environmentId },
  );
  return data.environmentDelete === true;
}

/** Every environment for a project, excluding ephemeral PR environments. */
export async function listEnvironments(
  config: RailwayConfig,
  projectId: string,
): Promise<Array<{ id: string; name: string; createdAt: string | null }>> {
  const data = await post<{
    environments: {
      edges: Array<{ node: { id: string; name: string; createdAt: string | null } }>;
    } | null;
  }>(
    config,
    `query environments($projectId: String!, $isEphemeral: Boolean) {
      environments(projectId: $projectId, isEphemeral: $isEphemeral) {
        edges { node { id name createdAt } }
      }
    }`,
    { projectId, isEphemeral: false },
  );
  return (data.environments?.edges ?? []).map((edge) => edge.node);
}
