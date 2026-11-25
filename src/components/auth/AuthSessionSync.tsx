"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { clearProtectedClientData } from "@/lib/auth/client-session";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

const ADMIN_AUTH_PATH = "/adminsh/auth";

function isProtectedPath(pathname: string): boolean {
  return (
    pathname === "/dashboard" ||
    pathname.startsWith("/dashboard/") ||
    pathname.startsWith("/project/") ||
    (pathname.startsWith("/adminsh/") && pathname !== ADMIN_AUTH_PATH) ||
    pathname === "/adminsh" ||
    pathname === "/account-restricted"
  );
}

export function AuthSessionSync() {
  const pathname = usePathname();
  const signedOut = useRef(false);

  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_IN" && session) {
        signedOut.current = false;
        return;
      }

      if (event === "SIGNED_OUT") {
        signedOut.current = true;
        clearProtectedClientData();
        if (pathname !== ADMIN_AUTH_PATH) window.location.replace("/");
        return;
      }

      if (event === "INITIAL_SESSION" && !session && isProtectedPath(pathname)) {
        signedOut.current = true;
        clearProtectedClientData();
        window.location.replace("/");
      }
    });

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && signedOut.current && isProtectedPath(pathname)) {
        window.location.replace("/");
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      subscription.unsubscribe();
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [pathname]);

  useEffect(() => {
    if (signedOut.current && isProtectedPath(pathname)) {
      window.location.replace("/");
    }
  }, [pathname]);

  return null;
}
