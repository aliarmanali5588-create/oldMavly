import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { readOpenRouterCredential } from "./credentials";
import { ENGINEERING_MODEL_ID } from "./models";
import type { ProviderModelCheckStatus } from "./provider-model-check";

const MODEL_VERIFICATION_TTL_MS = 90_000;

export interface EngineeringModelVerificationStatus {
  modelId: typeof ENGINEERING_MODEL_ID;
  status: ProviderModelCheckStatus | "not_checked";
  verified: boolean;
  runtime: "railway" | null;
  checkedAt: string | null;
  expiresAt: string | null;
}

export type ModelVerificationRead =
  | { ok: true; status: EngineeringModelVerificationStatus }
  | { ok: false; reason: "verification_store_unavailable" };

export function railwayGenerationRuntimeId(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (
    env.NODE_ENV !== "production" ||
    (env.MAVLY_GENERATION_WORKER_EXECUTION ?? "").trim().toLowerCase() !== "runtime"
  ) {
    return null;
  }

  const projectId = env.RAILWAY_PROJECT_ID?.trim();
  const environmentId = env.RAILWAY_ENVIRONMENT_ID?.trim();
  const serviceId = env.RAILWAY_SERVICE_ID?.trim();
  const deploymentId = env.RAILWAY_DEPLOYMENT_ID?.trim();
  if (![projectId, environmentId, serviceId, deploymentId].every(Boolean)) return null;
  if (![projectId, environmentId, serviceId, deploymentId].every((value) =>
    /^[A-Za-z0-9_-]{1,128}$/.test(value ?? ""),
  )) {
    return null;
  }

  return `railway:${projectId}:${environmentId}:${serviceId}:${deploymentId}`;
}

export function openRouterCredentialFingerprint(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const credential = readOpenRouterCredential(env);
  if (credential.state !== "configured" || !credential.key) return null;
  return createHash("sha256").update(credential.key, "utf8").digest("hex");
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function readEngineeringModelVerification(
  client: SupabaseClient,
): Promise<ModelVerificationRead> {
  const { data, error } = await client.rpc("engineering_model_verification_status");
  if (error) return { ok: false, reason: "verification_store_unavailable" };

  const record = Array.isArray(data) ? recordOf(data[0]) : recordOf(data);
  if (!record || record.model_id !== ENGINEERING_MODEL_ID) {
    return { ok: false, reason: "verification_store_unavailable" };
  }

  const status =
    typeof record.status === "string" &&
    [
      "available",
      "unavailable",
      "unauthorized",
      "rate_limited",
      "provider_error",
      "unreachable",
      "not_configured",
      "malformed",
      "not_checked",
    ].includes(record.status)
      ? (record.status as EngineeringModelVerificationStatus["status"])
      : "not_checked";

  return {
    ok: true,
    status: {
      modelId: ENGINEERING_MODEL_ID,
      status,
      verified: record.verified === true,
      runtime: record.runtime === "railway" ? "railway" : null,
      checkedAt: typeof record.checked_at === "string" ? record.checked_at : null,
      expiresAt: typeof record.expires_at === "string" ? record.expires_at : null,
    },
  };
}

export async function recordEngineeringModelVerification(
  client: SupabaseClient,
  input: {
    runtimeId: string;
    credentialFingerprint: string | null;
    status: ProviderModelCheckStatus;
  },
): Promise<boolean> {
  const { error } = await client.rpc("record_engineering_model_verification", {
    p_model_id: ENGINEERING_MODEL_ID,
    p_runtime_id: input.runtimeId,
    p_credential_fingerprint: input.credentialFingerprint,
    p_status: input.status,
  });
  return error === null;
}

export function modelVerificationIsFresh(
  status: EngineeringModelVerificationStatus,
  nowMs = Date.now(),
): boolean {
  const checkedAt = status.checkedAt ? Date.parse(status.checkedAt) : Number.NaN;
  const expiresAt = status.expiresAt ? Date.parse(status.expiresAt) : Number.NaN;
  return (
    status.modelId === ENGINEERING_MODEL_ID &&
    status.runtime === "railway" &&
    status.verified &&
    status.status === "available" &&
    Number.isFinite(checkedAt) &&
    Number.isFinite(expiresAt) &&
    checkedAt <= nowMs &&
    nowMs - checkedAt <= MODEL_VERIFICATION_TTL_MS &&
    expiresAt > nowMs
  );
}
