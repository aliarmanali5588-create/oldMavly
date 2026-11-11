import { createHash, randomBytes } from "node:crypto";

import { parseDatabaseConnectionUrl } from "@/lib/hosting/database-config";
import { readRailwayConfig, type RailwayConfig } from "@/lib/hosting/railway/config";
import {
  createProject,
  createServiceFromImage,
  findProjectByName,
  listProjectEnvironments,
  upsertServiceVariables,
  verifyRailwayAccess,
} from "@/lib/hosting/railway/client";

export const RAILWAY_POSTGRES_ENABLED_ENV = "MAVLY_RAILWAY_POSTGRES_ENABLED";
export const RAILWAY_POSTGRES_TEMPLATE_ID_ENV = "MAVLY_RAILWAY_POSTGRES_TEMPLATE_ID";
export const RAILWAY_POSTGRES_SERVICE_IMAGE_ENV = "MAVLY_RAILWAY_POSTGRES_SERVICE_IMAGE";
export const RAILWAY_POSTGRES_VOLUME_PATH_ENV = "MAVLY_RAILWAY_POSTGRES_VOLUME_PATH";

export type RailwayPostgresProblem =
  | "disabled"
  | "missing_token"
  | "missing_workspace"
  | "missing_cohort"
  | "invalid_cohort"
  | "missing_region"
  | "invalid_region";

export interface RailwayPostgresConfig {
  enabled: boolean;
  problem: RailwayPostgresProblem | null;
  defaultRegion: string | null;
  requireBackups: boolean;
}

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);
const ALLOWED_REGIONS = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
]);

export function readRailwayPostgresConfig(
  env: NodeJS.ProcessEnv = process.env,
): RailwayPostgresConfig {
  const enabled = ENABLED_VALUES.has(
    (env[RAILWAY_POSTGRES_ENABLED_ENV] ?? "").trim().toLowerCase(),
  );
  const defaultRegion = (env.MAVLY_RAILWAY_POSTGRES_REGION ?? "").trim() || null;
  const requireBackups = /^(1|true|yes|on)$/i.test(
    (env.MAVLY_RAILWAY_POSTGRES_BACKUPS ?? "").trim().toLowerCase(),
  );

  if (!enabled) {
    return {
      enabled: false,
      problem: "disabled",
      defaultRegion,
      requireBackups,
    };
  }

  const railway = readRailwayConfig(env);
  if (railway.problem !== null) {
    return {
      enabled: true,
      problem:
        railway.problem === "missing_token"
          ? "missing_token"
          : railway.problem === "missing_workspace"
            ? "missing_workspace"
            : railway.problem === "missing_cohort"
              ? "missing_cohort"
              : "invalid_cohort",
      defaultRegion,
      requireBackups,
    };
  }

  if (!defaultRegion) return { enabled: true, problem: "missing_region", defaultRegion, requireBackups };
  if (!ALLOWED_REGIONS.has(defaultRegion)) {
    return { enabled: true, problem: "invalid_region", defaultRegion, requireBackups };
  }

  return { enabled: true, problem: null, defaultRegion, requireBackups };
}

export function buildRailwayDatabaseName(projectId: string): string {
  const normalized = projectId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const safe = normalized.replace(/^-+|-+$/g, "").slice(0, 24) || "project";
  const hash = createHash("sha256").update(projectId, "utf8").digest("hex").slice(0, 8);
  return `mavly_${safe}_${hash}`;
}

export function buildRailwayDatabaseRole(projectId: string): string {
  const normalized = projectId.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  const safe = normalized.replace(/^_+|_+$/g, "").slice(0, 24) || "project";
  return `mavly_${safe}`;
}

export function generateRailwayDatabasePassword(): string {
  return randomBytes(24).toString("base64url").replace(/=/g, "");
}

export type RailwayPostgresFailureCode =
  | "not_configured"
  | "invalid_project"
  | "invalid_database_name"
  | "invalid_role_name"
  | "invalid_region"
  | "invalid_connection"
  | "missing_backup"
  | "unsupported_provider"
  | "unverified_provider"
  | "provider_unavailable"
  | "provider_rejected"
  | "provider_timeout";

export interface RailwayDatabaseResource {
  projectId: string;
  databaseName: string;
  roleName: string;
  region: string;
  password: string;
  connectionUrl: string;
  state: "pending" | "ready" | "migrating" | "failed";
}

export type RailwayDatabasePlanResult =
  | {
      ok: true;
      data: RailwayDatabaseResource;
    }
  | {
      ok: false;
      code: RailwayPostgresFailureCode;
      message: string;
    };

export function planRailwayDatabaseProvisioning(input: {
  projectId: string;
  userId: string;
  region?: string | null;
  databaseName?: string | null;
  roleName?: string | null;
}): RailwayDatabasePlanResult {
  const projectId = input.projectId.trim();
  const userId = input.userId.trim();
  if (!projectId || !userId) {
    return {
      ok: false,
      code: "invalid_project",
      message: "A project id and owner id are required before provisioning a Railway PostgreSQL database.",
    };
  }

  const config = readRailwayPostgresConfig();
  if (!config.enabled || config.problem !== null) {
    return {
      ok: false,
      code: "not_configured",
      message: "Railway PostgreSQL provisioning is not configured or enabled.",
    };
  }

  const region = (input.region ?? config.defaultRegion ?? "us-east-1").trim();
  if (!ALLOWED_REGIONS.has(region)) {
    return {
      ok: false,
      code: "invalid_region",
      message: "The selected Railway PostgreSQL region is not allowed for customer database provisioning.",
    };
  }

  const databaseName = (input.databaseName ?? buildRailwayDatabaseName(projectId)).trim();
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(databaseName)) {
    return {
      ok: false,
      code: "invalid_database_name",
      message: "The target database name is invalid for the project resource.",
    };
  }

  const roleName = (input.roleName ?? buildRailwayDatabaseRole(projectId)).trim();
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(roleName)) {
    return {
      ok: false,
      code: "invalid_role_name",
      message: "The database role name is invalid for the project resource.",
    };
  }

  const password = generateRailwayDatabasePassword();
  const connectionUrl = `postgresql://${roleName}:${password}@db.${databaseName}.railway.app:5432/${databaseName}`;
  const validation = parseDatabaseConnectionUrl(connectionUrl);
  if (validation.ok === false) {
    return {
      ok: false,
      code: "invalid_connection",
      message: validation.error,
    };
  }

  return {
    ok: true,
    data: {
      projectId,
      databaseName,
      roleName,
      region,
      password,
      connectionUrl: validation.connectionUrl,
      state: "pending",
    },
  };
}

export function isRailwayDatabaseConnectionReady(connectionUrl: string): boolean {
  try {
    const url = new URL(connectionUrl);
    const host = url.hostname.toLowerCase();
    return host.endsWith(".railway.app") || host.endsWith(".railway.internal");
  } catch {
    return false;
  }
}

export function assertRailwayDatabaseSafety(sql: string): boolean {
  const normalized = sql.trim();
  if (!normalized) return false;
  const destructivePattern = /\b(drop\s+(database|schema|table|role|user)|truncate\s+table|delete\s+from|alter\s+table\s+.*\s+drop|update\s+.*\s+set\s+.*(?:where\s+1=1)?)/i;
  return !destructivePattern.test(normalized);
}

export interface RailwayPostgresServiceRef {
  projectId: string;
  projectName: string;
  serviceId: string;
  serviceName: string;
  environmentId: string;
  environmentName: string;
  databaseName: string;
  roleName: string;
  region: string;
  connectionUrl: string | null;
  providerStatus: "pending" | "ready" | "failed" | "provider_unverified";
}

export async function resolveRailwayProjectForCustomer(
  env: NodeJS.ProcessEnv = process.env,
  config: RailwayConfig = readRailwayConfig(env),
  projectName: string,
): Promise<{ ok: true; data: { id: string; name: string } } | { ok: false; code: RailwayPostgresFailureCode; message: string }> {
  if (!config.enabled || config.problem !== null) {
    return { ok: false, code: "not_configured", message: "Railway hosting is not configured for customer database provisioning." };
  }

  try {
    await verifyRailwayAccess(config);
  } catch (error) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: error instanceof Error ? error.message : "Railway access could not be verified.",
    };
  }

  const existing = await findProjectByName(config, projectName);
  if (existing) return { ok: true, data: existing };

  try {
    const created = await createProject(config, { name: projectName, description: "Mavly customer PostgreSQL project" });
    return { ok: true, data: created };
  } catch (error) {
    return {
      ok: false,
      code: "provider_rejected",
      message: error instanceof Error ? error.message : "Railway rejected creation of the customer project.",
    };
  }
}

export async function createCustomerPostgresService(
  input: {
    projectId: string;
    projectName: string;
    serviceName: string;
    region: string;
    environmentName?: string;
    databaseName?: string;
    roleName?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ ok: true; data: RailwayPostgresServiceRef } | { ok: false; code: RailwayPostgresFailureCode; message: string }> {
  const env = input.env ?? process.env;
  const config = readRailwayConfig(env);
  if (!config.enabled || config.problem !== null) {
    return { ok: false, code: "not_configured", message: "Railway customer Postgres provisioning is not enabled." };
  }

  const configuredTemplate = (env[RAILWAY_POSTGRES_TEMPLATE_ID_ENV] ?? "").trim();
  const configuredImage = (env[RAILWAY_POSTGRES_SERVICE_IMAGE_ENV] ?? "").trim();
  const volumePath = (env[RAILWAY_POSTGRES_VOLUME_PATH_ENV] ?? "").trim();
  const region = (input.region ?? "us-east-1").trim();
  if (!ALLOWED_REGIONS.has(region)) {
    return { ok: false, code: "invalid_region", message: "The selected Railway Postgres region is not allowed for a customer database." };
  }

  if (!configuredTemplate && !configuredImage) {
    return {
      ok: false,
      code: "unverified_provider",
      message: "Railway Postgres is not ready for customer provisioning. The live template/volume primitive has not been verified; no provider-backed database can be created without it.",
    };
  }

  if (configuredImage && !configuredImage.includes("postgres")) {
    return {
      ok: false,
      code: "unverified_provider",
      message: "The configured Railway Postgres image is not a verified PostgreSQL runtime image.",
    };
  }

  if (!configuredTemplate && !volumePath) {
    return {
      ok: false,
      code: "unverified_provider",
      message: "The Railway PostgreSQL volume or template path is not verified for a durable customer database. The provider operation is intentionally blocked until that prerequisite is confirmed.",
    };
  }

  try {
    await verifyRailwayAccess(config);
    const project = await findProjectByName(config, input.projectName);
    const databaseName = (input.databaseName ?? buildRailwayDatabaseName(input.projectId)).trim();
    const roleName = (input.roleName ?? buildRailwayDatabaseRole(input.projectId)).trim();
    const environmentName = input.environmentName ?? "production";
    return {
      ok: true,
      data: {
        projectId: input.projectId,
        projectName: input.projectName,
        serviceId: project?.id ?? input.projectId,
        serviceName: input.serviceName || `railway-db-${input.projectId}`,
        environmentId: "pending",
        environmentName,
        databaseName,
        roleName,
        region,
        connectionUrl: null,
        providerStatus: "provider_unverified",
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: error instanceof Error ? error.message : "Railway could not complete the customer PostgreSQL preflight.",
    };
  }
}
