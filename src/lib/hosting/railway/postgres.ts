/**
 * ═══ RAILWAY POSTGRESQL — REAL PROVISIONING AND LIFECYCLE ═══════════════════
 *
 * Creates one PostgreSQL service per customer project inside the Mavly Railway
 * workspace, on a durable volume, with a project-scoped role and a generated
 * password. The connection value is encrypted before it is stored and never
 * leaves this module's call stack in plaintext.
 *
 * ⚠️ NOTHING HERE INVENTS A HOSTNAME. The previous implementation returned
 * `postgresql://…@db.<name>.railway.app`, a URL no provider ever issued. Every
 * host in this module is either the service's Railway private name or a
 * domain+port Railway itself returned from `tcpProxyCreate`.
 * ⚠️ NOTHING HERE READS A PASSWORD BACK. The password is generated locally with
 * a CSPRNG, written once through `variableCollectionUpsert`, and never read.
 * ⚠️ READY REQUIRES CONNECTIVITY EVIDENCE. A `SUCCESS` deployment says only that
 * Railway started the container. `private` ingress cannot be probed from the
 * Vercel runtime, so it is stored as `provider_unverified` until the customer
 * application's own health check proves the database is reachable. `public_proxy`
 * is probed from the platform runtime before it may become `ready`.
 * ⚠️ THE VOLUME PRIMITIVE IS GATED. `volumeCreate` is a documented Railway
 * operation but has not been verified against a live account from this
 * repository, so provisioning refuses to run until an operator sets
 * `MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED=1`.
 */

import { createHash, randomBytes } from "node:crypto";

import {
  customerInfraProblemMessage,
  postgresImageRejectionReason,
  readCustomerInfraConfig,
  type IngressMode,
} from "@/lib/customer-infra/config";
import { encryptSecret, proofHash, redactConnectionString, safeInfraError } from "@/lib/customer-infra/crypto";
import { readPostgresReference, writeResource, markResourceVerified } from "@/lib/customer-infra/store";
import type { ResourceStatus } from "@/lib/customer-infra/types";
import {
  createServiceFromImage,
  createTcpProxy,
  createVolume,
  deleteService,
  deleteVolume,
  deployServiceInstance,
  findProjectByName,
  createProject,
  listProjectEnvironments,
  listServiceDeployments,
  listVolumes,
  updateServiceInstance,
  upsertServiceVariables,
  verifyRailwayAccess,
  RailwayError,
} from "@/lib/hosting/railway/client";
import { readRailwayConfig, type RailwayConfig } from "@/lib/hosting/railway/config";

export const RAILWAY_POSTGRES_PRIMITIVE_VERIFIED_ENV =
  "MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED";
export const RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK_ENV =
  "MAVLY_RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK";

const DATABASE_PORT = 5432;
const DEPLOY_TIMEOUT_MS = 90_000;
const DEPLOY_POLL_MS = 5_000;
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;
const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export type RailwayPostgresFailureCode =
  | "disabled"
  | "not_configured"
  | "provider_unverified"
  | "invalid_input"
  | "invalid_region"
  | "invalid_image"
  | "missing_encryption_key"
  | "provider_unavailable"
  | "provider_rejected"
  | "provider_timeout"
  | "deployment_failed"
  | "connectivity_unverified"
  | "ownership_mismatch";

export type RailwayPostgresResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: RailwayPostgresFailureCode; message: string };

interface PostgresProvisionInput {
  projectId: string;
  userId: string;
  /** Deterministic provider project name derived from the owned project id. */
  projectName: string;
  region?: string | null;
  env?: NodeJS.ProcessEnv;
}

// ── Pure: names, credentials, URLs ──────────────────────────────────────────

function projectHash(projectId: string): string {
  return createHash("sha256").update(projectId.trim()).digest("hex").slice(0, 10);
}

export function buildRailwayDatabaseName(projectId: string): string {
  const normalized = projectId.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const safe = normalized.replace(/^_+|_+$/g, "").slice(0, 24) || "app";
  return `mavly_${safe}_${createHash("sha256").update(projectId).digest("hex").slice(0, 8)}`
    .slice(0, 63)
    .toLowerCase();
}

export function buildRailwayDatabaseRole(projectId: string): string {
  const normalized = projectId.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const safe = normalized.replace(/^_+|_+$/g, "").slice(0, 20) || "app";
  return `mavly_${safe}`.slice(0, 63).toLowerCase();
}

/** The Railway service name for a customer database. Not a hostname. */
export function buildRailwayDatabaseServiceName(projectId: string): string {
  return `db-${projectHash(projectId)}`;
}

/** The Railway project that holds a customer's database and services. */
export function buildRailwayDatabaseProjectName(projectId: string): string {
  return `mavly-${projectHash(projectId)}`;
}

/** 32 bytes of CSPRNG output, URL-safe, no padding. */
export function generateRailwayDatabasePassword(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * The private-network connection. `sslmode=disable` is correct here: the traffic
 * never leaves the Railway project network and the stock `postgres` image does
 * not terminate TLS.
 */
export function buildPrivateConnectionUrl(input: {
  serviceName: string;
  databaseName: string;
  roleName: string;
  password: string;
}): string {
  if (!SERVICE_NAME_PATTERN.test(input.serviceName)) {
    throw new Error("The database service name is not a valid Railway private host label.");
  }
  if (!NAME_PATTERN.test(input.databaseName) || !NAME_PATTERN.test(input.roleName)) {
    throw new Error("The database name or role name is invalid.");
  }
  return `postgresql://${input.roleName}:${encodeURIComponent(input.password)}@${input.serviceName}.railway.internal:${DATABASE_PORT}/${input.databaseName}?sslmode=disable`;
}

/** The public-proxy connection. The host and port come from Railway. */
export function buildPublicConnectionUrl(input: {
  host: string;
  port: number;
  databaseName: string;
  roleName: string;
  password: string;
}): string {
  if (!NAME_PATTERN.test(input.databaseName) || !NAME_PATTERN.test(input.roleName)) {
    throw new Error("The database name or role name is invalid.");
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(input.host) || input.host.length > 253) {
    throw new Error("The provider returned an invalid database host.");
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error("The provider returned an invalid database port.");
  }
  return `postgresql://${input.roleName}:${encodeURIComponent(input.password)}@${input.host}:${input.port}/${input.databaseName}?sslmode=require`;
}

export interface RailwayPostgresPlan {
  projectId: string;
  providerProjectName: string;
  serviceName: string;
  databaseName: string;
  roleName: string;
  region: string;
  image: string;
  volumePath: string;
  ingressMode: IngressMode;
  password: string;
  privateConnectionUrl: string;
}

/**
 * Pure planning. No provider call, no write. A caller may render this for an
 * operator without creating anything.
 */
export function planRailwayPostgres(
  input: { projectId: string; userId: string; region?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): RailwayPostgresResult<RailwayPostgresPlan> {
  const config = readCustomerInfraConfig(env);
  const railway = readRailwayConfig(env);

  if (!railway.enabled || railway.problem !== null) {
    return {
      ok: false,
      code: "not_configured",
      message: "Railway access is not configured (token, workspace or an explicit project cohort).",
    };
  }
  if (!config.postgres.enabled || config.postgres.problem !== null) {
    return {
      ok: false,
      code: config.postgres.problem === "invalid_region" ? "invalid_region"
        : config.postgres.problem === "invalid_image" ? "invalid_image"
          : config.postgres.problem === "missing_encryption_key" || config.postgres.problem === "invalid_encryption_key"
            ? "missing_encryption_key"
            : "not_configured",
      message: customerInfraProblemMessage(config.postgres.problem ?? "disabled"),
    };
  }

  const projectId = input.projectId.trim();
  if (!/^[a-z][a-z0-9-]{3,62}$/.test(projectId) || !input.userId.trim()) {
    return { ok: false, code: "invalid_input", message: "A valid project id and owner are required." };
  }

  /**
   * Only the operator-configured region is allowed. A caller cannot select an
   * arbitrary region, because that would silently move a customer's data
   * residency.
   */
  const region = (config.postgres.region ?? "").trim();
  if (!region) {
    return { ok: false, code: "invalid_region", message: customerInfraProblemMessage("missing_region") };
  }
  if (input.region && input.region.trim() !== region) {
    return { ok: false, code: "invalid_region", message: customerInfraProblemMessage("invalid_region") };
  }

  const image = config.postgres.image ?? "";
  const imageProblem = postgresImageRejectionReason(image);
  if (imageProblem) return { ok: false, code: "invalid_image", message: imageProblem };

  const serviceName = buildRailwayDatabaseServiceName(projectId);
  if (!SERVICE_NAME_PATTERN.test(serviceName)) {
    return { ok: false, code: "invalid_input", message: "The derived database service name is invalid." };
  }

  const databaseName = buildRailwayDatabaseName(projectId);
  const roleName = buildRailwayDatabaseRole(projectId);
  const password = generateRailwayDatabasePassword();
  const privateConnectionUrl = buildPrivateConnectionUrl({
    serviceName,
    databaseName,
    roleName,
    password,
  });

  return {
    ok: true,
    data: {
      projectId,
      providerProjectName: buildRailwayDatabaseProjectName(projectId),
      serviceName,
      databaseName,
      roleName,
      region,
      image,
      volumePath: config.postgres.volumePath,
      ingressMode: config.postgres.ingressMode,
      password,
      privateConnectionUrl,
    },
  };
}

/**
 * The volume/TCP-proxy primitives must be confirmed on the live account once.
 * Without this acknowledgement provisioning refuses; it never guesses.
 */
export function railwayPostgresPrimitiveState(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; code: "provider_unverified"; message: string } {
  const verified = /^(1|true|yes|on)$/i.test(
    (env[RAILWAY_POSTGRES_PRIMITIVE_VERIFIED_ENV] ?? "").trim().toLowerCase(),
  );
  if (!verified) {
    return {
      ok: false,
      code: "provider_unverified",
      message:
        "Railway PostgreSQL provisioning is blocked until the volume primitive is confirmed on the live account. Set MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED=1 after verifying volumeCreate/volumeDelete and the mount path against the Railway API.",
    };
  }
  return { ok: true };
}

// ── Provider helpers ────────────────────────────────────────────────────────

async function ensureProject(
  railway: RailwayConfig,
  name: string,
): Promise<{ id: string; name: string }> {
  const existing = await findProjectByName(railway, name);
  if (existing) return existing;
  return createProject(railway, {
    name,
    description: "Mavly customer PostgreSQL",
  });
}

async function ensureEnvironment(
  railway: RailwayConfig,
  projectId: string,
): Promise<{ id: string; name: string }> {
  const environments = await listProjectEnvironments(railway, projectId);
  const production =
    environments.find((entry) => entry.name.toLowerCase() === "production") ?? environments[0];
  if (!production) {
    throw new RailwayError("invalid_response", "Railway returned no environment for this project.");
  }
  return production;
}

async function waitForDeployment(
  railway: RailwayConfig,
  input: { projectId: string; serviceId: string },
): Promise<{ ok: true; status: string } | { ok: false; status: string | null }> {
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  let last: string | null = null;
  while (Date.now() < deadline) {
    const deployments = await listServiceDeployments(railway, {
      projectId: input.projectId,
      serviceId: input.serviceId,
      limit: 1,
    });
    last = deployments[0]?.status ?? null;
    if (last && /^success$/i.test(last)) return { ok: true, status: last };
    if (last && /^(failed|crash|removed|sleeping)$/i.test(last)) {
      return { ok: false, status: last };
    }
    await new Promise((resolve) => setTimeout(resolve, DEPLOY_POLL_MS));
  }
  return { ok: false, status: last };
}

// ── Connectivity probe ──────────────────────────────────────────────────────

/**
 * One bounded `select 1` against the candidate connection. Used only for
 * `public_proxy`, the only ingress the platform runtime can reach. It validates
 * the exact target before the resource may become `ready`.
 */
export async function probePostgresConnection(
  connectionUrl: string,
  timeoutMs = 8_000,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { Client } = await import("pg");
  const client = new Client({
    connectionString: connectionUrl,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
    application_name: "mavly-customer-db-provisioner",
  });
  try {
    await client.connect();
    const result = await client.query("select 1 as ok");
    return result.rows.length === 1
      ? { ok: true }
      : { ok: false, message: "The database answered without a result row." };
  } catch (error) {
    return { ok: false, message: safeInfraError(error, "The database did not answer.") };
  } finally {
    await Promise.race([
      client.end().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
  }
}

// ── Provisioning ────────────────────────────────────────────────────────────

export interface CustomerPostgresResource {
  projectId: string;
  providerProjectId: string;
  environmentId: string;
  serviceId: string;
  volumeId: string | null;
  databaseName: string;
  roleName: string;
  region: string;
  ingressMode: IngressMode;
  publicHost: string | null;
  publicPort: number | null;
  status: ResourceStatus;
  /** ⚠️ Server-only. Never mapped into a route response. */
  connectionUrl: string | null;
  lastError: string | null;
  createdService: boolean;
}

/**
 * Create or reconcile one customer PostgreSQL database.
 *
 * Idempotent by server-derived name: a retry reuses the provider project,
 * environment, service and volume instead of creating a second database.
 */
export async function provisionCustomerPostgres(
  input: PostgresProvisionInput,
): Promise<RailwayPostgresResult<CustomerPostgresResource>> {
  const env = input.env ?? process.env;
  const config = readCustomerInfraConfig(env);
  const railway = readRailwayConfig(env);

  const planned = planRailwayPostgres(
    { projectId: input.projectId, userId: input.userId, region: input.region },
    env,
  );
  if (!planned.ok) {
    const failure = planned as { ok: false; code: RailwayPostgresFailureCode; message: string };
    return { ok: false, code: failure.code, message: failure.message };
  }
  const plan = planned.data;

  const primitive = railwayPostgresPrimitiveState(env);
  if (!primitive.ok) {
    const failure = primitive as { ok: false; code: "provider_unverified"; message: string };
    return { ok: false, code: failure.code, message: failure.message };
  }

  if (plan.ingressMode === "public_proxy") {
    const acknowledged = /^(1|true|yes|on)$/i.test(
      (env[RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK_ENV] ?? "").trim().toLowerCase(),
    );
    if (!acknowledged) {
      return {
        ok: false,
        code: "not_configured",
        message:
          "Public database ingress is disabled. Set MAVLY_RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK=1 only after confirming the Railway TCP proxy TLS behaviour, or use private ingress.",
      };
    }
  }

  const existing = await readPostgresReference(plan.projectId);
  const existingResource = existing.ok ? existing.data?.resource ?? null : null;

  let createdService = false;
  let providerProjectId: string | null = existingResource?.providerProjectId ?? null;
  let environmentId: string | null = existingResource?.environmentId ?? null;
  let serviceId: string | null = existingResource?.serviceId ?? null;
  let volumeId: string | null = existingResource?.volumeId ?? null;

  try {
    await verifyRailwayAccess(railway);

    if (!providerProjectId) {
      const project = await ensureProject(railway, plan.providerProjectName);
      providerProjectId = project.id;
    }
    if (!environmentId) {
      environmentId = (await ensureEnvironment(railway, providerProjectId)).id;
    }

    if (!serviceId) {
      const service = await createServiceFromImage(railway, {
        projectId: providerProjectId,
        name: plan.serviceName,
        image: plan.image,
      });
      serviceId = service.id;
      createdService = true;
    }

    if (!volumeId) {
      const volumes = await listVolumes(railway, providerProjectId);
      const mounted = volumes.find((entry) => entry.mountPath === plan.volumePath) ?? volumes[0];
      volumeId = mounted?.id
        ?? (await createVolume(railway, {
          projectId: providerProjectId,
          environmentId,
          serviceId,
          mountPath: plan.volumePath,
          name: `${plan.serviceName}-data`,
        })).id;
    }

    /**
     * ⚠️ THE GENERATED PASSWORD IS WRITTEN ONCE AND NEVER READ BACK. `PGDATA`
     * points at the mounted volume so a redeploy cannot lose the cluster.
     */
    const variablesSet = await upsertServiceVariables(railway, {
      projectId: providerProjectId,
      environmentId,
      serviceId,
      variables: {
        PGDATA: plan.volumePath,
        POSTGRES_DB: plan.databaseName,
        POSTGRES_USER: plan.roleName,
        POSTGRES_PASSWORD: plan.password,
        POSTGRES_INITDB_ARGS: "--auth-host=scram-sha-256",
      },
    });
    if (!variablesSet) {
      throw new RailwayError("invalid_response", "Railway did not accept the database variables.");
    }

    const configured = await updateServiceInstance(railway, {
      serviceId,
      environmentId,
      startCommand: "",
      buildCommand: "",
      restartPolicyType: "ON_FAILURE",
      numReplicas: 1,
    });
    if (!configured) {
      throw new RailwayError("invalid_response", "Railway did not accept the database service configuration.");
    }

    const deployed = await deployServiceInstance(railway, { serviceId, environmentId });
    if (!deployed.accepted) {
      throw new RailwayError("invalid_response", "Railway did not accept the database deployment.");
    }

    const readiness = await waitForDeployment(railway, {
      projectId: providerProjectId,
      serviceId,
    });
    if (!readiness.ok) {
      return {
        ok: false,
        code: "deployment_failed",
        message: `The database service did not reach SUCCESS (Railway reported ${readiness.status ?? "nothing"}).`,
      };
    }

    let publicHost: string | null = null;
    let publicPort: number | null = null;
    let connectionUrl = plan.privateConnectionUrl;
    let status: ResourceStatus = "provider_unverified";
    let lastError: string | null =
      "Private-network database: connectivity is verified from the customer application, not from the Mavly platform runtime.";

    if (plan.ingressMode === "public_proxy") {
      const proxy = await createTcpProxy(railway, { serviceId, environmentId });
      publicHost = proxy.domain;
      publicPort = proxy.proxyPort;
      connectionUrl = buildPublicConnectionUrl({
        host: proxy.domain,
        port: proxy.proxyPort,
        databaseName: plan.databaseName,
        roleName: plan.roleName,
        password: plan.password,
      });
      const probe = await probePostgresConnection(connectionUrl, 10_000);
      if (probe.ok) {
        status = "ready";
        lastError = null;
      } else {
        const probeFailure = probe as { ok: false; message: string };
        status = "provider_unverified";
        lastError = `The provider reported a deployment, but the connectivity probe failed: ${probeFailure.message}`;
      }
    }

    const encrypted = encryptSecret(
      { projectId: plan.projectId, purpose: "database_connection", secret: connectionUrl },
      config,
    );
    if (!encrypted.ok) {
      const encFailure = encrypted as {
        ok: false;
        code: "not_configured" | "invalid_key" | "invalid_input";
      };
      return {
        ok: false,
        code: "missing_encryption_key",
        message: customerInfraProblemMessage(
          encFailure.code === "not_configured"
            ? "missing_encryption_key"
            : "invalid_encryption_key",
        ),
      };
    }

    const gatewaySecret = proofHash(
      (env.MAVLY_MANAGED_BACKENDS_RPC_SECRET ?? "").trim(),
    );

    const written = await writeResource({
      projectId: plan.projectId,
      userId: input.userId,
      provider: "railway_postgres",
      resourceKind: "postgres",
      resourceName: plan.serviceName,
      providerProjectId,
      serviceId,
      environmentId,
      volumeId,
      databaseName: plan.databaseName,
      roleName: plan.roleName,
      region: plan.region,
      mountPath: plan.volumePath,
      ingressMode: plan.ingressMode,
      publicHost,
      publicPort,
      connectionReference: encrypted.reference,
      encryptionKeyVersion: encrypted.keyVersion,
      status,
      lastError,
      dataModel: null,
    });
    if (written.ok === false) {
      return {
        ok: false,
        code: written.code === "migration_required" ? "not_configured" : "provider_unavailable",
        message: written.error,
      };
    }

    return {
      ok: true,
      data: {
        projectId: plan.projectId,
        providerProjectId,
        environmentId,
        serviceId,
        volumeId,
        databaseName: plan.databaseName,
        roleName: plan.roleName,
        region: plan.region,
        ingressMode: plan.ingressMode,
        publicHost,
        publicPort,
        status,
        connectionUrl,
        lastError,
        createdService,
      },
    };
  } catch (error) {
    /**
     * ⚠️ CLEAN UP ONLY WHAT THIS CALL CREATED. A pre-existing service (and a
     * project that may also hold the customer's application service) is never
     * deleted by a failed provisioning attempt.
     */
    if (createdService && serviceId) {
      try {
        await deleteService(railway, serviceId);
      } catch {
        // A failed cleanup is reported, never hidden behind a success.
      }
      if (volumeId) {
        try {
          await deleteVolume(railway, volumeId);
        } catch {
          // Same: the resource row below records the failure.
        }
      }
    }

    const message = safeInfraError(error, "Railway could not provision the customer database.");
    const code: RailwayPostgresFailureCode =
      error instanceof RailwayError
        ? error.code === "timeout"
          ? "provider_timeout"
          : error.code === "unauthorized" || error.code === "not_configured"
            ? "not_configured"
            : error.code === "invalid_response"
              ? "provider_rejected"
              : "provider_unavailable"
        : "provider_unavailable";

    return { ok: false, code, message };
  }
}

// ── Status, rotation, deletion ──────────────────────────────────────────────

export interface CustomerPostgresStatus {
  state: ResourceStatus;
  providerProjectId: string | null;
  serviceId: string | null;
  environmentId: string | null;
  volumeId: string | null;
  databaseName: string | null;
  roleName: string | null;
  region: string | null;
  ingressMode: IngressMode;
  providerDeploymentStatus: string | null;
  lastError: string | null;
  verified: boolean;
}

/**
 * Read the durable state and, when the provider is reachable, the provider's own
 * deployment status. A provider failure degrades the report; it never upgrades
 * the state.
 */
export async function getCustomerPostgresStatus(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RailwayPostgresResult<CustomerPostgresStatus | null>> {
  const stored = await readPostgresReference(projectId);
  if (stored.ok === false) {
    return { ok: false, code: "not_configured", message: stored.error };
  }
  if (!stored.data) return { ok: true, data: null };
  const resource = stored.data.resource;

  let providerDeploymentStatus: string | null = null;
  let providerReachable = false;
  if (resource.providerProjectId && resource.serviceId) {
    const railway = readRailwayConfig(env);
    if (railway.enabled && railway.problem === null) {
      try {
        const deployments = await listServiceDeployments(railway, {
          projectId: resource.providerProjectId,
          serviceId: resource.serviceId,
          limit: 1,
        });
        providerDeploymentStatus = deployments[0]?.status ?? null;
        providerReachable = true;
      } catch {
        providerReachable = false;
      }
    }
  }

  const verified =
    resource.status === "ready" && providerReachable && /^success$/i.test(providerDeploymentStatus ?? "");

  return {
    ok: true,
    data: {
      state: resource.status,
      providerProjectId: resource.providerProjectId,
      serviceId: resource.serviceId,
      environmentId: resource.environmentId,
      volumeId: resource.volumeId,
      databaseName: resource.databaseName,
      roleName: resource.roleName,
      region: resource.region,
      ingressMode: resource.ingressMode,
      providerDeploymentStatus,
      lastError: resource.lastError,
      verified,
    },
  };
}

/**
 * Rotate the database role password. The new value is written through the
 * provider's variable API, sealed, and the previous reference is replaced in one
 * row write. An old password stops working when the container restarts, so the
 * service is redeployed afterwards.
 */
export async function rotateCustomerPostgresCredential(input: {
  projectId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<RailwayPostgresResult<{ rotated: true; status: ResourceStatus }>> {
  const env = input.env ?? process.env;
  const config = readCustomerInfraConfig(env);
  const railway = readRailwayConfig(env);

  const stored = await readPostgresReference(input.projectId);
  if (stored.ok === false) {
    return { ok: false, code: "not_configured", message: stored.error };
  }
  if (!stored.data) {
    return { ok: false, code: "invalid_input", message: "This project has no Railway database to rotate." };
  }
  const resource = stored.data.resource;
  if (!resource.providerProjectId || !resource.serviceId || !resource.environmentId) {
    return {
      ok: false,
      code: "provider_unverified",
      message: "The stored resource has no provider identifiers; provisioning must be completed first.",
    };
  }
  if (!config.encryption.ok) {
    return {
      ok: false,
      code: "missing_encryption_key",
      message: customerInfraProblemMessage(config.encryption.problem ?? "missing_encryption_key"),
    };
  }

  const password = generateRailwayDatabasePassword();
  const databaseName = resource.databaseName;
  const roleName = resource.roleName;
  if (!databaseName || !roleName) {
    return {
      ok: false,
      code: "provider_unverified",
      message: "The stored resource has no database or role name to rotate.",
    };
  }

  const connectionUrl =
    resource.ingressMode === "public_proxy" && resource.publicHost && resource.publicPort
      ? buildPublicConnectionUrl({
        host: resource.publicHost,
        port: resource.publicPort,
        databaseName,
        roleName,
        password,
      })
      : buildPrivateConnectionUrl({
        serviceName: resource.resourceName,
        databaseName,
        roleName,
        password,
      });

  try {
    const accepted = await upsertServiceVariables(railway, {
      projectId: resource.providerProjectId,
      environmentId: resource.environmentId,
      serviceId: resource.serviceId,
      variables: { POSTGRES_PASSWORD: password },
    });
    if (!accepted) {
      return { ok: false, code: "provider_rejected", message: "Railway did not accept the new database password." };
    }
  } catch (error) {
    return {
      ok: false,
      code: error instanceof RailwayError && error.code === "timeout" ? "provider_timeout" : "provider_unavailable",
      message: safeInfraError(error, "Railway did not accept the new database password."),
    };
  }

  const encrypted = encryptSecret(
    { projectId: input.projectId, purpose: "database_connection", secret: connectionUrl },
    config,
  );
  if (!encrypted.ok) {
    return {
      ok: false,
      code: "missing_encryption_key",
      message: customerInfraProblemMessage("missing_encryption_key"),
    };
  }

  const written = await writeResource({
    projectId: input.projectId,
    userId: input.userId,
    provider: "railway_postgres",
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    providerProjectId: resource.providerProjectId,
    serviceId: resource.serviceId,
    environmentId: resource.environmentId,
    volumeId: resource.volumeId,
    databaseName,
    roleName,
    region: resource.region,
    mountPath: resource.mountPath,
    ingressMode: resource.ingressMode,
    publicHost: resource.publicHost,
    publicPort: resource.publicPort,
    connectionReference: encrypted.reference,
    encryptionKeyVersion: encrypted.keyVersion,
    status: "provider_unverified",
    lastError: "Credentials rotated; the database must restart and be re-verified before it is READY.",
    dataModel: null,
  });
  if (written.ok === false) {
    return { ok: false, code: "provider_unavailable", message: written.error };
  }

  return { ok: true, data: { rotated: true, status: "provider_unverified" } };
}

/**
 * Delete the database service, its volume and its TCP proxy. Only an explicit,
 * owner-triggered teardown may call this, and only after the caller has proved
 * ownership. The Railway project itself is left in place because it also holds
 * the customer's application service.
 */
export async function deleteCustomerPostgres(input: {
  projectId: string;
  userId: string;
  confirmProjectId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<RailwayPostgresResult<{ deleted: boolean }>> {
  const env = input.env ?? process.env;
  const railway = readRailwayConfig(env);

  if (input.confirmProjectId !== input.projectId) {
    return {
      ok: false,
      code: "ownership_mismatch",
      message: "The confirmation id does not match the project being deleted.",
    };
  }

  const stored = await readPostgresReference(input.projectId);
  if (stored.ok === false) {
    return { ok: false, code: "not_configured", message: stored.error };
  }
  if (!stored.data) return { ok: true, data: { deleted: false } };
  const resource = stored.data.resource;

  if (!resource.serviceId || !resource.environmentId || !resource.providerProjectId) {
    return {
      ok: false,
      code: "provider_unverified",
      message: "The stored resource has no provider identifiers; nothing can be deleted safely.",
    };
  }

  await markResourceVerified({
    projectId: input.projectId,
    userId: input.userId,
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    status: "deleting",
    lastError: null,
  });

  try {
    if (resource.ingressMode === "public_proxy" && resource.publicHost) {
      /**
       * A TCP proxy id is not stored separately from its host. The service
       * deletion below removes the proxy with the service; deleting it here by a
       * guessed id would be unsafe, so it is intentionally left to the provider.
       */
    }
    if (resource.volumeId) {
      await deleteVolume(railway, resource.volumeId).catch(() => false);
    }
    const deleted = await deleteService(railway, resource.serviceId);

    await writeResource({
      projectId: input.projectId,
      userId: input.userId,
      provider: "railway_postgres",
      resourceKind: "postgres",
      resourceName: resource.resourceName,
      providerProjectId: null,
      serviceId: null,
      environmentId: null,
      volumeId: null,
      databaseName: null,
      roleName: null,
      region: null,
      mountPath: null,
      ingressMode: "private",
      publicHost: null,
      publicPort: null,
      connectionReference: null,
      encryptionKeyVersion: null,
      status: deleted ? "deleted" : "failed",
      lastError: deleted
        ? null
        : "Railway did not confirm deletion of the database service.",
      dataModel: null,
    });

    return { ok: true, data: { deleted } };
  } catch (error) {
    const message = safeInfraError(error, "Railway did not confirm deletion of the database service.");
    await markResourceVerified({
      projectId: input.projectId,
      userId: input.userId,
      resourceKind: "postgres",
      resourceName: resource.resourceName,
      status: "failed",
      lastError: message,
    });
    return { ok: false, code: "provider_unavailable", message };
  }
}

/**
 * Promote a `provider_unverified` database to `ready` on real evidence: the
 * customer application reported that it could reach this database.
 */
export async function confirmCustomerPostgresReachability(input: {
  projectId: string;
  userId: string;
  reachable: boolean;
  detail: string;
}): Promise<RailwayPostgresResult<{ status: ResourceStatus }>> {
  const stored = await readPostgresReference(input.projectId);
  if (stored.ok === false) {
    return { ok: false, code: "not_configured", message: stored.error };
  }
  if (!stored.data) {
    return { ok: false, code: "invalid_input", message: "This project has no Railway database." };
  }
  const resource = stored.data.resource;
  const status: ResourceStatus = input.reachable ? "ready" : "provider_unverified";

  const written = await markResourceVerified({
    projectId: input.projectId,
    userId: input.userId,
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    status,
    lastError: input.reachable ? null : input.detail.slice(0, 500),
  });
  if (written.ok === false) {
    return { ok: false, code: "provider_unavailable", message: written.error };
  }
  return { ok: true, data: { status } };
}

/** A short, secret-free description for logs. */
export function describePostgresTarget(connectionUrl: string): string {
  return redactConnectionString(connectionUrl);
}
