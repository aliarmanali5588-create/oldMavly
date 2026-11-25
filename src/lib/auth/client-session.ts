"use client";

import { getSupabaseBrowserClient } from "@/lib/supabase/client";

export const AUTH_SIGNED_OUT_EVENT = "mavly:auth-signed-out";

const PROTECTED_LOCAL_STORAGE_PREFIXES = [
  "vibebuild-code-",
  "totalum:attachments:project:",
  "totalum:database:sql-history:",
  "totalum:project-op:",
  "totalum:run-start:",
  "totalum:server-wake:",
];

export function clearProtectedClientData(): void {
  try {
    const storage = window.localStorage;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key && PROTECTED_LOCAL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        storage.removeItem(key);
      }
    }
  } catch {
    console.warn("[auth] protected local data could not be fully cleared");
  }

  try {
    window.sessionStorage.clear();
  } catch {
    console.warn("[auth] session data could not be fully cleared");
  }

  window.dispatchEvent(new Event(AUTH_SIGNED_OUT_EVENT));
}

/** Emits Supabase's normal SIGNED_OUT event so its BroadcastChannel syncs tabs. */
export async function broadcastBrowserSignOut(): Promise<void> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  try {
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) {
      console.error("[auth] cross-tab sign-out notification failed", { code: error.name });
    }
  } catch (error) {
    console.error("[auth] cross-tab sign-out notification failed", {
      code: error instanceof Error ? error.name : "unknown",
    });
  }
}
