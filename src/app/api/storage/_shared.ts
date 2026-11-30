import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getCurrentUser, createSupabaseServerClient } from "@/lib/supabase/server";
import { storageConfigProblem } from "@/lib/storage/storage-config";
import {
  storageError,
  type StorageErrorShape,
} from "@/lib/storage/storage-errors";
import {
  consumeStorageRateLimit,
  type StorageRateAction,
} from "@/lib/storage/storage-rate-limit";
import { createStorageService, type StorageService } from "@/lib/storage/storage-service";
import { createSupabaseStorageProvider } from "@/lib/storage/supabase-storage-provider";
import type { StorageCategory, StorageStatus } from "@/lib/storage/storage-types";

export const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;

export function storageOk(data: unknown): NextResponse {
  return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
}

export function storageFailureResponse(error: StorageErrorShape): NextResponse {
  const headers: Record<string, string> = { ...NO_STORE };
  return NextResponse.json(
    {
      ok: false,
      error: error.error,
      code: error.code,
      data: null,
      retryable: error.retryable,
    },
    { status: error.status, headers },
  );
}

export interface StorageRouteContext {
  userId: string;
  client: SupabaseClient;
  service: StorageService;
}

export type StorageRouteAuth =
  | { ok: true; context: StorageRouteContext }
  | { ok: false; response: NextResponse };

/**
 * Authenticate, verify the feature is enabled and apply the per-instance rate
 * limit. The Supabase client is the caller's own session client; no service-role
 * key is involved anywhere in the storage feature.
 */
export async function requireStorageRoute(
  action: StorageRateAction,
): Promise<StorageRouteAuth> {
  const problem = storageConfigProblem();
  if (problem) {
    return {
      ok: false,
      response: storageFailureResponse(
        storageError("STORAGE_DISABLED", { error: problem }),
      ),
    };
  }

  const user = await getCurrentUser();
  if (!user) {
    return {
      ok: false,
      response: storageFailureResponse(storageError("UNAUTHENTICATED")),
    };
  }

  const client = await createSupabaseServerClient();
  if (!client) {
    return {
      ok: false,
      response: storageFailureResponse(storageError("STORAGE_DISABLED")),
    };
  }

  const limit = consumeStorageRateLimit({ userId: user.id, action });
  if (!limit.allowed) {
    const response = storageFailureResponse(storageError("RATE_LIMITED"));
    response.headers.set("retry-after", String(limit.retryAfterSeconds));
    return { ok: false, response };
  }

  return {
    ok: true,
    context: {
      userId: user.id,
      client,
      service: createStorageService({
        client,
        userId: user.id,
        provider: createSupabaseStorageProvider(client),
      }),
    },
  };
}

export function isStorageCategory(value: unknown): value is StorageCategory {
  return (
    value === "user-uploads" ||
    value === "generated-assets" ||
    value === "chat-attachments" ||
    value === "project-assets" ||
    value === "public-assets"
  );
}

export function isStorageStatus(value: unknown): value is StorageStatus {
  return (
    value === "pending" ||
    value === "ready" ||
    value === "failed" ||
    value === "deleting" ||
    value === "deleted"
  );
}

export function invalidRequest(message: string): NextResponse {
  return storageFailureResponse(storageError("VALIDATION", { error: message }));
}
