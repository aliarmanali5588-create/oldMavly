/**
 * ═══ UNIFIED STORAGE — QUOTA MATH (PURE) ═════════════════════════════════════
 *
 * The database RPCs are the enforcement point (serialized advisory lock + real
 * byte count). This module exists so the API can answer honestly BEFORE an
 * upload and so the arithmetic has one tested definition. It never writes.
 */

import type { StorageLimits, StorageUsageView } from "./storage-types";

export interface QuotaAssessment {
  allowed: boolean;
  remainingBytes: number;
  usedBytes: number;
  limitBytes: number;
  reason: "ok" | "file_too_large" | "quota_exceeded" | "invalid_size";
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Can `sizeBytes` fit in `limitBytes - usedBytes`? */
export function assessQuota(input: {
  sizeBytes: number;
  usedBytes: number;
  limitBytes: number;
  maxFileBytes?: number;
}): QuotaAssessment {
  const used = nonNegative(input.usedBytes);
  const limit = nonNegative(input.limitBytes);
  const size = Number.isFinite(input.sizeBytes) ? Math.floor(input.sizeBytes) : 0;

  const base = {
    usedBytes: used,
    limitBytes: limit,
    remainingBytes: Math.max(0, limit - used),
  };

  if (size <= 0) {
    return { ...base, allowed: false, reason: "invalid_size" };
  }
  if (input.maxFileBytes !== undefined && size > input.maxFileBytes) {
    return { ...base, allowed: false, reason: "file_too_large" };
  }
  if (used + size > limit) {
    return { ...base, allowed: false, reason: "quota_exceeded" };
  }
  return { ...base, allowed: true, reason: "ok" };
}

/** Pure projection of the `storage_usage` RPC payload onto the public view. */
export function usageViewFromRpc(
  payload: Record<string, unknown> | null | undefined,
  fallbackLimits: StorageLimits,
): StorageUsageView {
  const record = payload ?? {};
  const number = (key: string): number => {
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const byCategoryValue = record.by_category;
  const byCategory: Record<string, number> = {};
  if (byCategoryValue && typeof byCategoryValue === "object") {
    for (const [key, value] of Object.entries(byCategoryValue as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) byCategory[key] = value;
    }
  }

  return {
    scope: record.scope === "project" ? "project" : "user",
    projectId: typeof record.project_id === "string" ? record.project_id : null,
    accountedBytes: number("accounted_bytes"),
    readyBytes: number("ready_bytes"),
    pendingBytes: number("pending_bytes"),
    objectCount: number("object_count"),
    pendingCount: number("pending_count"),
    failedCount: number("failed_count"),
    deletedCount: number("deleted_count"),
    byCategory,
    limits: {
      maxFileBytes: number("max_file_bytes") || fallbackLimits.maxFileBytes,
      userQuotaBytes: number("user_quota_bytes") || fallbackLimits.userQuotaBytes,
      projectQuotaBytes: number("project_quota_bytes") || fallbackLimits.projectQuotaBytes,
      maxObjectsPerProject:
        number("max_objects_per_project") || fallbackLimits.maxObjectsPerProject,
    },
  };
}
