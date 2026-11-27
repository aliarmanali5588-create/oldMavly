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
  | { ok: false; reason: ModelVerificationFailureReason };

/**
 * ⚠️ ONE GENERIC REASON IS NOT A DIAGNOSIS.
 *
 * Every failure used to collapse to `verification_store_unavailable`, so a
 * missing migration, a wrong service-role key and a transient network error all
 * read identically in production logs. These codes are the operator-facing
 * distinction; they are derived from the database's own error code and never
 * from a guess, and none of them is ever treated as success.
 */
export type ModelVerificationFailureReason =
  | "MIGRATION_REQUIRED"
  | "DATABASE_PERMISSION_DENIED"
  | "DATABASE_UNAVAILABLE"
  | "VERIFICATION_STORE_ERROR";

/** Postgres/Supabase error codes that mean "the object this needs is not there". */
const MIGRATION_ERROR_CODES = new Set(["42P01", "42883", "PGRST202", "PGRST204"]);
const PERMISSION_ERROR_CODES = new Set(["42501", "PGRST301", "PGRST302"]);

interface DatabaseErrorLike {
  code?: unknown;
  message?: unknown;
  details?: unknown;
  hint?: unknown;
}

function errorCodeOf(error: DatabaseErrorLike): string {
  const code = typeof error.code === "string" ? error.code.trim() : "";
  if (code) return code;
  /**
   * A raised `plpgsql` exception arrives with its SQLSTATE in `code`, but a
   * PostgREST transport failure can arrive with only a message. Match the
   * distinctive markers rather than inventing a code.
   */
  const message = typeof error.message === "string" ? error.message : "";
  if (/does not exist|schema cache|not find the (table|function)/i.test(message)) {
    return "42883";
  }
  return "";
}

export function classifyVerificationStoreError(error: unknown): ModelVerificationFailureReason {
  const record =
    error && typeof error === "object" ? (error as DatabaseErrorLike) : null;
  if (!record) return "DATABASE_UNAVAILABLE";

  const code = errorCodeOf(record);
  if (MIGRATION_ERROR_CODES.has(code)) return "MIGRATION_REQUIRED";
  if (PERMISSION_ERROR_CODES.has(code)) return "DATABASE_PERMISSION_DENIED";
  if (code) return "VERIFICATION_STORE_ERROR";

  /**
   * No code at all is a transport-level failure: DNS, timeout, a refused
   * connection or a non-JSON gateway response. That is availability, not schema.
   */
  const message = typeof record.message === "string" ? record.message : "";
  if (/fetch failed|network|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|timeout|abort/i.test(message)) {
    return "DATABASE_UNAVAILABLE";
  }
  return "VERIFICATION_STORE_ERROR";
}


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
  if (error) return { ok: false, reason: classifyVerificationStoreError(error) };

  const record = Array.isArray(data) ? recordOf(data[0]) : recordOf(data);
  if (!record) return { ok: false, reason: "VERIFICATION_STORE_ERROR" };
  /**
   * A live store can still report the wrong model: that is a code/database
   * contract skew (migration 68/69 without 86), not an unavailable database.
   */
  if (record.model_id !== ENGINEERING_MODEL_ID) {
    return { ok: false, reason: "MIGRATION_REQUIRED" };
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

export type VerificationRecordResult =
  | { ok: true; reason?: undefined }
  | { ok: false; reason: ModelVerificationFailureReason };

export async function recordEngineeringModelVerification(
  client: SupabaseClient,
  input: {
    runtimeId: string;
    credentialFingerprint: string | null;
    status: ProviderModelCheckStatus;
  },
): Promise<VerificationRecordResult> {
  const { error } = await client.rpc("record_engineering_model_verification", {
    p_model_id: ENGINEERING_MODEL_ID,
    p_runtime_id: input.runtimeId,
    p_credential_fingerprint: input.credentialFingerprint,
    p_status: input.status,
  });
  if (!error) return { ok: true };

  const reason = classifyVerificationStoreError(error);
  /**
   * `UNSUPPORTED_MODEL` (22023) is the exact signature of a database whose
   * constraint still expects the previous model. Never reclassify it as a
   * generic store error: the operator needs the migration instruction.
   */
  if (reason === "VERIFICATION_STORE_ERROR" && /unsupported_model/i.test(
    typeof error.message === "string" ? error.message : "",
  )) {
    return { ok: false, reason: "MIGRATION_REQUIRED" };
  }
  return { ok: false, reason };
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
