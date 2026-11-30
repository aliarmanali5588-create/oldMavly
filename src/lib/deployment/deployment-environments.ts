/**
 * ═══ DEPLOYMENT ENVIRONMENTS ════════════════════════════════════════════════
 *
 * Preview, staging and production as real, separate provider environments.
 *
 * ── WHY THIS IS NOT AUTOMATIC ───────────────────────────────────────────────
 *
 * The brief warns: do not assume preview and production are isolated automatically
 * by Railway. They are not. A Railway project has environments, and a service
 * exists per environment, but nothing stops a preview deploy from targeting the
 * production environment unless Mavly enforces it.
 *
 * So the separation is explicit here:
 *
 *   · each environment type maps to a fixed provider environment NAME;
 *   · `production` reuses the environment the publish pipeline already created —
 *     reusing it is what keeps every live site where it is;
 *   · a preview environment is created by cloning production's variables, so it can
 *     boot, and is then deployed into independently;
 *   · deleting production is refused before a provider call is made.
 *
 * ── PREVIEW SECRETS ─────────────────────────────────────────────────────────
 *
 * A cloned environment inherits production's variable VALUES. That is a real
 * trade-off: it makes the preview work, and it means a preview environment holds
 * production secrets. The alternative — an empty preview that cannot boot — is
 * worse for the user and no safer in practice, because the same operator controls
 * both. This is documented, not hidden: `previewInheritsProductionSecrets` is
 * returned to the UI so the risk is visible where the environment is created.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";
import {
  MAX_PREVIEW_ENVIRONMENTS_PER_PROJECT,
  PROVIDER_ENVIRONMENT_NAMES,
  isDeploymentEnvironmentType,
  isProtectedEnvironment,
  readDeploymentConfig,
  type DeploymentEnvironmentType,
} from "./deployment-config";
import {
  isProviderFailure,
  type DeploymentProvider,
} from "./deployment-provider";
import { deploymentErrorResponse, type DeploymentErrorResponse } from "./deployment-errors";

export interface DeploymentEnvironment {
  /** Mavly's environment id — stable, not the provider's. */
  id: string;
  projectId: string;
  type: DeploymentEnvironmentType;
  /** Provider environment id. Never accepted from a client. */
  providerEnvironmentId: string | null;
  /** The deployment currently serving this environment. */
  activeDeploymentId: string | null;
  /** The public URL this environment serves, when it has one. */
  url: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A preview environment inherits production's variable values when it is created.
 *
 * Returned to the UI so the trade-off is stated at the point of the decision.
 */
export const PREVIEW_INHERITS_PRODUCTION_SECRETS = true;

/**
 * The provider environment name for a type.
 *
 * `production` is the existing environment. `preview` and `staging` are created on
 * demand, once per project, and reused thereafter.
 */
export function providerEnvironmentName(type: DeploymentEnvironmentType): string {
  return PROVIDER_ENVIRONMENT_NAMES[type];
}

/**
 * Whether a new environment of this type may be created.
 *
 * ⚠️ Production is never "created" — it is the environment the publish pipeline
 * already provisioned. Asking to create it is a no-op that returns the existing one
 * rather than a second production environment nobody would find again.
 */
export function canCreateEnvironment(input: {
  type: DeploymentEnvironmentType;
  existing: readonly DeploymentEnvironment[];
}): { allowed: boolean; reason: string | null } {
  const config = readDeploymentConfig();
  if (!config.environmentsEnabled) {
    return {
      allowed: false,
      reason: "Deployment environments are not enabled on this deployment.",
    };
  }
  if (input.type === "production") {
    return {
      allowed: false,
      reason:
        "Production is the environment this project already deploys into. It is not created separately.",
    };
  }
  const sameType = input.existing.filter((environment) => environment.type === input.type);
  if (input.type === "staging" && sameType.length > 0) {
    return { allowed: false, reason: "This project already has a staging environment." };
  }
  if (input.type === "preview" && sameType.length >= MAX_PREVIEW_ENVIRONMENTS_PER_PROJECT) {
    return {
      allowed: false,
      reason: `This project already has ${MAX_PREVIEW_ENVIRONMENTS_PER_PROJECT} preview environments. Remove one before creating another.`,
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Whether an environment may be deleted.
 *
 * ⚠️ PRODUCTION IS REFUSED HERE, BEFORE ANY PROVIDER CALL. Railway's
 * `environmentDelete` also deletes every deployment in the environment, so reaching
 * it with production would take a live customer site down and destroy its history.
 */
export function canDeleteEnvironment(
  environment: Pick<DeploymentEnvironment, "type" | "providerEnvironmentId">,
): { allowed: boolean; reason: string | null } {
  if (isProtectedEnvironment(environment.type)) {
    return {
      allowed: false,
      reason:
        "A production environment cannot be deleted. Unpublish the site instead, which detaches the hostname without destroying its deployment history.",
    };
  }
  if (!environment.providerEnvironmentId) {
    return {
      allowed: false,
      reason: "This environment has no provider environment to delete.",
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Create a provider environment for a preview or staging deployment.
 *
 * The source environment is production, so the new environment inherits the
 * variable names and values it needs to boot. `skipInitialDeploys` is set by the
 * provider adapter, so creating an environment does not start a build.
 */
export async function createDeploymentEnvironment(input: {
  provider: DeploymentProvider;
  railway: RailwayConfig;
  projectId: string;
  providerProjectId: string;
  /** The production provider environment to clone variables from. */
  sourceProviderEnvironmentId: string;
  type: DeploymentEnvironmentType;
  existing: readonly DeploymentEnvironment[];
}): Promise<
  | { ok: true; data: { providerEnvironmentId: string; name: string; inheritsSecrets: boolean } }
  | DeploymentErrorResponse
> {
  const decision = canCreateEnvironment({ type: input.type, existing: input.existing });
  if (!decision.allowed) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: decision.reason ?? "This environment cannot be created.",
    });
  }

  const capability = input.provider.capabilities.environments.create;
  if (capability.state === "unsupported") {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message:
        capability.reason ?? "This hosting provider cannot create environments.",
    });
  }

  const result = await input.provider.createEnvironment(
    { railway: input.railway },
    {
      providerProjectId: input.providerProjectId,
      name: providerEnvironmentName(input.type),
      sourceEnvironmentId: input.sourceProviderEnvironmentId,
    },
  );

  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, {
      message: result.message,
    });
  }

  return {
    ok: true,
    data: {
      providerEnvironmentId: result.data.providerEnvironmentId,
      name: result.data.name,
      inheritsSecrets: PREVIEW_INHERITS_PRODUCTION_SECRETS,
    },
  };
}

/**
 * Delete a preview or staging environment.
 *
 * The refusal for production happens before the provider is called, so a bug in a
 * route cannot reach `environmentDelete` with a production id.
 */
export async function deleteDeploymentEnvironment(input: {
  provider: DeploymentProvider;
  railway: RailwayConfig;
  environment: Pick<DeploymentEnvironment, "type" | "providerEnvironmentId">;
}): Promise<{ ok: true; data: { deleted: true } } | DeploymentErrorResponse> {
  const decision = canDeleteEnvironment(input.environment);
  if (!decision.allowed) {
    return deploymentErrorResponse(
      isProtectedEnvironment(input.environment.type) ? 403 : 409,
      isProtectedEnvironment(input.environment.type)
        ? "ENVIRONMENT_DELETE_REFUSED"
        : "INVALID_STATE",
      { message: decision.reason ?? "This environment cannot be deleted." },
    );
  }

  const result = await input.provider.deleteEnvironment(
    { railway: input.railway },
    input.environment.providerEnvironmentId as string,
  );

  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, {
      message: result.message,
    });
  }

  return { ok: true, data: { deleted: true } };
}

/**
 * Validate an environment type from an untrusted request body.
 */
export function parseEnvironmentType(
  value: unknown,
): { ok: true; type: DeploymentEnvironmentType } | { ok: false; message: string } {
  if (value === undefined || value === null || value === "") {
    /**
     * The default is production: a publish with no environment named is the
     * existing behaviour, and changing that default would move live sites.
     */
    return { ok: true, type: "production" };
  }
  if (!isDeploymentEnvironmentType(value)) {
    return {
      ok: false,
      message: "Environment must be one of: preview, staging, production.",
    };
  }
  return { ok: true, type: value };
}
