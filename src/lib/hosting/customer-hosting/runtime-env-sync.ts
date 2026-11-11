/**
 * Apply the planned runtime configuration to ONE Railway customer service.
 *
 * ⚠️ PROVIDER BOOLEAN IS NOT PROOF. `variableCollectionUpsert` returning true
 * only means Railway accepted the request; this module re-reads the service's
 * variable NAMES and reports success only when every planned name is present.
 * A partial sync is reported as a failure, never as configured.
 *
 * ⚠️ VALUES NEVER LEAVE THIS MODULE. The upsert body carries them once; errors
 * name only the missing variable names and the provider failure code. Nothing is
 * logged, persisted or returned to a route.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";
import {
  RailwayError,
  listServiceVariableNames,
  upsertServiceVariables,
} from "@/lib/hosting/railway/client";
import { missingInjectedNames } from "./runtime-env";

export type RuntimeEnvSyncResult =
  | {
      ok: true;
      /** Names written by this call. Empty when everything was already present. */
      injected: string[];
      /** Names the provider reported after the sync. */
      verified: string[];
    }
  | {
      ok: false;
      reason: "provider_rejected" | "not_verified";
      failureCode?: string;
      missing: string[];
    };

/** Narrow a sync result without relying on discriminated-union truthiness. */
export function isRuntimeEnvSyncFailure(
  result: RuntimeEnvSyncResult,
): result is Extract<RuntimeEnvSyncResult, { ok: false }> {
  return result.ok === false;
}

function providerFailure(error: unknown): RuntimeEnvSyncResult {
  return {
    ok: false,
    reason: "provider_rejected",
    failureCode: error instanceof RailwayError ? error.code : "unknown",
    missing: [],
  };
}

export async function syncRailwayRuntimeEnvironment(
  config: RailwayConfig,
  input: {
    projectId: string;
    environmentId: string;
    serviceId: string;
    variables: Record<string, string>;
  },
): Promise<RuntimeEnvSyncResult> {
  const planned = Object.keys(input.variables).sort();
  if (planned.length === 0) return { ok: true, injected: [], verified: [] };

  let present: string[];
  try {
    present = await listServiceVariableNames(config, input);
  } catch (error) {
    return providerFailure(error);
  }

  const missing = planned.filter((name) => !present.includes(name));
  const injected: string[] = [];

  if (missing.length > 0) {
    const subset: Record<string, string> = {};
    for (const name of missing) subset[name] = input.variables[name];

    try {
      const accepted = await upsertServiceVariables(config, { ...input, variables: subset });
      if (!accepted) {
        return { ok: false, reason: "provider_rejected", failureCode: "rejected", missing };
      }
    } catch (error) {
      return providerFailure(error);
    }
    injected.push(...missing);
  }

  /**
   * Verification is a separate read. It also catches a provider that accepted the
   * request but stored nothing (for example a service/environment mismatch).
   */
  let after: string[];
  try {
    after = await listServiceVariableNames(config, input);
  } catch (error) {
    return providerFailure(error);
  }

  const stillMissing = missingInjectedNames(planned, after);
  if (stillMissing.length > 0) {
    return { ok: false, reason: "not_verified", missing: stillMissing };
  }

  return { ok: true, injected, verified: planned };
}
