import { createHmac } from "node:crypto";

import { createSupabaseServerClient } from "@/lib/supabase/server";
import { projectSecretsCryptoConfig } from "@/lib/project-secrets/config";
import { listProjectSecretMetadata } from "@/lib/project-secrets/store";
import {
  deleteServiceVariable,
  listServiceVariableNames,
  RailwayError,
  upsertServiceVariables,
  verifyServiceVariables,
} from "@/lib/hosting/railway/client";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import { secretEnvKeyRejectionReason } from "@/lib/hosting/deployment-env";
import {
  getDeploymentRow,
  isDeploymentStoreFailure,
} from "@/lib/deployments/store";
import type { SecretEnvironment } from "@/lib/project-secrets/validation";

type SyncStatus = "pending" | "synced" | "awaiting_service" | "failed" | "revoked";
type SyncErrorCode =
  | "service_missing"
  | "configuration_unavailable"
  | "name_rejected"
  | "resave_required"
  | "conflicting_secret"
  | "metadata_unavailable"
  | "provider_rejected"
  | "provider_unverified"
  | "provider_failed"
  | "provider_removal_unverified";

interface SecretSyncRow {
  secret_name: string;
  environment: SecretEnvironment;
  railway_service_id: string | null;
  sync_status: SyncStatus;
}

function fingerprint(input: {
  value: string;
  projectId: string;
  secretName: string;
  environment: SecretEnvironment;
}): string | null {
  const config = projectSecretsCryptoConfig();
  if (!config.ok) return null;
  return createHmac("sha256", config.config.encryptionKey)
    .update("mavly:railway-project-secret-sync:v1\0")
    .update(`${input.projectId}\0${input.secretName}\0${input.environment}\0`)
    .update(input.value)
    .digest("hex");
}

async function record(input: {
  projectId: string;
  secretName: string;
  environment: SecretEnvironment;
  railwayServiceId?: string | null;
  status: SyncStatus;
  valueFingerprint?: string | null;
  errorCode?: SyncErrorCode | null;
}): Promise<boolean> {
  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    console.warn("[railway-secrets] metadata write skipped (Supabase unavailable)");
    return false;
  }
  const { error } = await supabase.rpc("record_railway_secret_sync", {
    p_project_id: input.projectId,
    p_secret_name: input.secretName,
    p_environment: input.environment,
    p_railway_service_id: input.railwayServiceId ?? null,
    p_sync_status: input.status,
    p_value_fingerprint: input.valueFingerprint ?? null,
    p_error_code: input.errorCode ?? null,
  });
  if (error) {
    console.warn(`[railway-secrets] metadata write failed (${error.code ?? "unknown"})`);
    return false;
  }
  return true;
}

type RailwayTargetResult =
  | { kind: "not_railway" }
  | { kind: "unavailable" }
  | { kind: "service_missing" }
  | { kind: "not_configured" }
  | {
      kind: "ready";
      target: {
        config: ReturnType<typeof readRailwayConfig>;
        projectId: string;
        environmentId: string;
        serviceId: string;
      };
    };

async function railwayTarget(projectId: string): Promise<RailwayTargetResult> {
  const deployment = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(deployment)) {
    return { kind: "unavailable" };
  }
  if (deployment.data?.provider !== "railway") {
    return { kind: "not_railway" };
  }
  const row = deployment.data;
  if (
    !row.railway_project_id ||
    !row.railway_environment_id ||
    !row.railway_service_id
  ) {
    return { kind: "service_missing" };
  }
  const config = readRailwayConfig();
  if (
    !config.enabled ||
    config.problem !== null ||
    (config.restriction && !config.restriction.has(projectId.toLowerCase()))
  ) {
    return { kind: "not_configured" };
  }
  return {
    kind: "ready",
    target: {
      config,
      projectId: row.railway_project_id,
      environmentId: row.railway_environment_id,
      serviceId: row.railway_service_id,
    },
  };
}

async function recordAwaitingService(input: {
  projectId: string;
  secretName: string;
  environment: SecretEnvironment;
  value: string | null;
}): Promise<void> {
  await record({
    ...input,
    status: input.environment === "development" ? "pending" : "awaiting_service",
    valueFingerprint:
      input.value === null
        ? null
        : fingerprint({ ...input, value: input.value }),
    errorCode: input.environment === "development" ? null : "service_missing",
  });
}

async function syncOne(input: {
  projectId: string;
  userId: string;
  secretName: string;
  environment: SecretEnvironment;
  value: string | null;
}): Promise<void> {
  const resolved = await railwayTarget(input.projectId);
  if (resolved.kind === "not_railway") return;

  if (input.environment === "development") {
    await recordAwaitingService(input);
    return;
  }

  const rejection = secretEnvKeyRejectionReason(input.secretName);
  if (rejection) {
    await record({
      ...input,
      status: "failed",
      valueFingerprint:
        input.value === null
          ? null
          : fingerprint({ ...input, value: input.value }),
      errorCode: "name_rejected",
    });
    return;
  }

  if (input.value === null) {
    await record({
      ...input,
      status: "failed",
      errorCode: "resave_required",
    });
    return;
  }

  if (resolved.kind === "service_missing") {
    await recordAwaitingService(input);
    return;
  }
  if (resolved.kind !== "ready") {
    await record({
      ...input,
      status: "failed",
      valueFingerprint: fingerprint({ ...input, value: input.value }),
      errorCode: "configuration_unavailable",
    });
    return;
  }
  const target = resolved.target;
  const valueFingerprint = fingerprint({ ...input, value: input.value });
  if (!valueFingerprint) {
    await record({
      ...input,
      status: "failed",
      railwayServiceId: target.serviceId,
      errorCode: "configuration_unavailable",
    });
    return;
  }

  const otherSecrets = await listProjectSecretMetadata(input.projectId, input.userId);
  if (otherSecrets.ok === false) {
    await record({
      ...input,
      status: "failed",
      railwayServiceId: target.serviceId,
      valueFingerprint,
      errorCode: "metadata_unavailable",
    });
    return;
  }
  if (otherSecrets.data.some(
    (secret) =>
      secret.secret_name === input.secretName &&
      secret.environment !== input.environment &&
      secret.environment !== "development",
  )) {
    await record({
      ...input,
      status: "failed",
      railwayServiceId: target.serviceId,
      valueFingerprint,
      errorCode: "conflicting_secret",
    });
    return;
  }

  try {
    const accepted = await upsertServiceVariables(target.config, {
      ...target,
      variables: { [input.secretName]: input.value },
    });
    if (!accepted) {
      await record({
        ...input,
        status: "failed",
        railwayServiceId: target.serviceId,
        valueFingerprint,
        errorCode: "provider_rejected",
      });
      return;
    }

    const unverified = await verifyServiceVariables(target.config, {
      ...target,
      variables: { [input.secretName]: input.value },
    });
    if (unverified.length > 0) {
      await record({
        ...input,
        status: "failed",
        railwayServiceId: target.serviceId,
        valueFingerprint,
        errorCode: "provider_unverified",
      });
      return;
    }

    await record({
      ...input,
      status: "synced",
      railwayServiceId: target.serviceId,
      valueFingerprint,
    });
  } catch (error) {
    const code = error instanceof RailwayError ? error.code : "unknown";
    await record({
      ...input,
      status: "failed",
      railwayServiceId: target.serviceId,
      valueFingerprint,
      errorCode: code === "not_configured" ? "configuration_unavailable" : "provider_failed",
    });
  }
}

export async function syncRailwayProjectSecretSaved(input: {
  projectId: string;
  userId: string;
  secretName: string;
  environment: SecretEnvironment;
  value: string | null;
  previous?: { secretName: string; environment: SecretEnvironment } | null;
}): Promise<void> {
  let railwayServiceId: string | null = null;
  try {
    const resolved = await railwayTarget(input.projectId);
    if (resolved.kind === "not_railway") return;
    const target = resolved.kind === "ready" ? resolved.target : null;
    railwayServiceId = target?.serviceId ?? null;
    if (
      input.previous &&
      (input.previous.secretName !== input.secretName ||
        input.previous.environment !== input.environment) &&
      input.previous.environment !== "development"
    ) {
      if (target) {
        await deleteServiceVariable(target.config, {
          ...target,
          name: input.previous.secretName,
        });
        const remaining = await listServiceVariableNames(target.config, target);
        const removed = !remaining.includes(input.previous.secretName);
        await record({
          projectId: input.projectId,
          secretName: input.previous.secretName,
          environment: input.previous.environment,
          railwayServiceId: target.serviceId,
          status: removed ? "revoked" : "failed",
          errorCode: removed ? null : "provider_removal_unverified",
        });
      } else {
        await record({
          projectId: input.projectId,
          secretName: input.previous.secretName,
          environment: input.previous.environment,
          status: "failed",
          errorCode: "provider_removal_unverified",
        });
      }
    }
    await syncOne(input);
  } catch (error) {
    console.error(
      "[railway-secrets] write-through failed:",
      error instanceof Error ? error.name : "unknown",
    );
    await record({
      ...input,
      railwayServiceId,
      status: "failed",
      valueFingerprint:
        input.value === null
          ? null
          : fingerprint({ ...input, value: input.value }),
      errorCode: "provider_failed",
    });
  }
}

export async function syncRailwayProjectSecretRemoved(input: {
  projectId: string;
  userId: string;
  secretName: string;
  environment: SecretEnvironment;
}): Promise<void> {
  let railwayServiceId: string | null = null;
  try {
    const resolved = await railwayTarget(input.projectId);
    if (resolved.kind === "not_railway") return;
    if (input.environment === "development") {
      await record({ ...input, status: "revoked" });
      return;
    }
    if (resolved.kind !== "ready") {
      await record({
        ...input,
        status: "failed",
        errorCode: "provider_removal_unverified",
      });
      return;
    }
    const target = resolved.target;
    railwayServiceId = target.serviceId;
    await deleteServiceVariable(target.config, {
      ...target,
      name: input.secretName,
    });
    const remaining = await listServiceVariableNames(target.config, target);
    if (remaining.includes(input.secretName)) {
      await record({
        ...input,
        railwayServiceId,
        status: "failed",
        errorCode: "provider_removal_unverified",
      });
      return;
    }
    await record({ ...input, railwayServiceId, status: "revoked" });
  } catch {
    await record({
      ...input,
      railwayServiceId,
      status: "failed",
      errorCode: "provider_failed",
    });
  }
}

export async function checkRailwayProjectSecrets(input: {
  projectId: string;
  userId: string;
  railwayServiceId: string;
}): Promise<{ ok: true } | { ok: false; reason: "migration_required" | "unsynced" | "unavailable" }> {
  const secrets = await listProjectSecretMetadata(input.projectId, input.userId);
  if (secrets.ok === false) return { ok: false, reason: "unavailable" };
  const required = secrets.data.filter((secret) => secret.environment !== "development");

  const supabase = await createSupabaseServerClient();
  if (!supabase) return { ok: false, reason: "unavailable" };
  const { data, error } = await supabase
    .from("project_railway_secret_sync")
    .select("secret_name,environment,railway_service_id,sync_status")
    .eq("project_id", input.projectId);
  if (error) {
    const missing = [
      "42P01",
      "42703",
      "PGRST202",
      "PGRST204",
      "PGRST205",
    ].includes(error.code ?? "");
    if (required.length === 0 && missing) return { ok: true };
    return { ok: false, reason: missing ? "migration_required" : "unavailable" };
  }

  const rows = (data ?? []) as SecretSyncRow[];
  const current = new Set(
    secrets.data.map((secret) => `${secret.secret_name}\0${secret.environment}`),
  );
  const staleUnrevoked = rows.some(
    (row) =>
      row.railway_service_id === input.railwayServiceId &&
      row.sync_status !== "revoked" &&
      !current.has(`${row.secret_name}\0${row.environment}`),
  );
  if (staleUnrevoked) return { ok: false, reason: "unsynced" };

  const ready = required.every((secret) =>
    rows.some(
      (row) =>
        row.secret_name === secret.secret_name &&
        row.environment === secret.environment &&
        row.railway_service_id === input.railwayServiceId &&
        row.sync_status === "synced",
    ),
  );
  return ready ? { ok: true } : { ok: false, reason: "unsynced" };
}

export async function preflightRailwaySecretSync(input: {
  projectId: string;
  userId: string;
}): Promise<{ ok: true } | { ok: false; reason: "migration_required" | "unavailable" }> {
  const secrets = await listProjectSecretMetadata(input.projectId, input.userId);
  if (secrets.ok === false) return { ok: false, reason: "unavailable" };
  if (!secrets.data.some((secret) => secret.environment !== "development")) {
    return { ok: true };
  }

  const supabase = await createSupabaseServerClient();
  if (!supabase) return { ok: false, reason: "unavailable" };
  const { error } = await supabase
    .from("project_railway_secret_sync")
    .select("project_id")
    .eq("project_id", input.projectId)
    .limit(1);
  if (!error) return { ok: true };
  const missing = [
    "42P01",
    "42703",
    "PGRST202",
    "PGRST204",
    "PGRST205",
  ].includes(error.code ?? "");
  return { ok: false, reason: missing ? "migration_required" : "unavailable" };
}
