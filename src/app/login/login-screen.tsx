"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { ArrowLeft, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { startOAuth } from "@/lib/auth/oauth";
import { isOAuthProvider, type OAuthProvider } from "@/lib/auth/oauth-url";
import { signInErrorMessage } from "@/lib/auth/error-copy";
import { supabaseConfigProblem } from "@/lib/supabase/config";
import { AnnouncementBanner } from "@/components/common/AnnouncementBanner";

type LoginScreenProps = {
  redirectPath: string;
  initialProvider: string | null;
  initialError: string | null;
};

export default function LoginScreen({
  redirectPath,
  initialProvider,
  initialError,
}: LoginScreenProps) {
  const [loadingProvider, setLoadingProvider] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(
    initialError
      ? signInErrorMessage(initialError)
      : supabaseConfigProblem()
        ? signInErrorMessage("not_configured")
        : null,
  );
  const autoStarted = useRef(false);

  const beginOAuth = async (provider: OAuthProvider) => {
    if (loadingProvider) return;
    setError(null);
    setLoadingProvider(provider);

    try {
      const result = await startOAuth(provider, redirectPath);
      if (!result.ok) {
        setLoadingProvider(null);
        setError(signInErrorMessage(result.error));
        toast.error("We could not start the sign-in. Please try again.");
      }
    } catch {
      setLoadingProvider(null);
      setError("We could not start the sign-in. Please try again.");
    }
  };

  useEffect(() => {
    if (autoStarted.current) return;
    if (!isOAuthProvider(initialProvider)) return;
    autoStarted.current = true;
    void beginOAuth(initialProvider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialProvider]);

  return (
    <div className="min-h-screen bg-white font-sans text-foreground mavly-page-enter flex flex-col">
      <AnnouncementBanner />

      <div className="grid flex-1 lg:grid-cols-2">
        {/* Left: Scenic split-screen brand panel (desktop) */}
        <div className="relative hidden overflow-hidden bg-[var(--brand-dark-navy)] p-10 text-white lg:flex lg:flex-col lg:justify-between xl:p-14">
          <Image
            src="/HomeBanner.webp"
            alt=""
            fill
            priority
            sizes="50vw"
            className="object-cover object-center"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-[#000812]/55 via-[#000812]/35 to-[#000812]/80" />

          {/* Top brand */}
          <div className="relative z-10 flex items-center justify-between">
            <Link href="/" className="inline-flex items-center gap-2.5 select-none">
              <div className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl bg-white p-0.5 shadow-sm">
                <Image
                  src="/applogo/applogo.png"
                  alt="Mavly Logo"
                  width={32}
                  height={32}
                  className="h-full w-full rounded-lg object-contain"
                  priority
                  referrerPolicy="no-referrer"
                />
              </div>
              <span className="text-lg font-bold tracking-tight text-white">Mavly</span>
            </Link>

            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-4 py-1.5 text-xs font-medium text-white backdrop-blur-md transition-colors hover:bg-white/20"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to Mavly</span>
            </Link>
          </div>

          {/* Bottom editorial statement */}
          <div className="relative z-10 max-w-md space-y-5">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/12 px-3 py-1 text-xs font-medium text-[var(--brand-pale-blue)] backdrop-blur-md">
              <Sparkles className="h-3.5 w-3.5 text-[var(--brand-blue)]" aria-hidden="true" />
              <span>AI Website Builder</span>
            </span>
            <h2 className="text-3xl font-bold leading-tight tracking-tight text-white xl:text-4xl">
              Describe what you want. Watch it come alive.
            </h2>
            <p className="text-sm leading-relaxed text-white/80">
              Design, edit visually in your browser, connect databases, and publish to your custom
              domain in one workspace.
            </p>
          </div>
        </div>

        {/* Right: Clean centered authentication surface */}
        <div className="flex flex-col justify-between px-4 py-6 sm:px-8 sm:py-10">
          {/* Mobile top header */}
          <div className="flex items-center justify-between lg:hidden">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-white px-3.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to Mavly</span>
            </Link>

            <Link href="/" className="flex items-center gap-2 select-none" aria-label="Mavly Home">
              <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-lg border border-border bg-white p-0.5">
                <Image
                  src="/applogo/applogo.png"
                  alt="Mavly Logo"
                  width={28}
                  height={28}
                  className="h-full w-full object-contain"
                  priority
                  referrerPolicy="no-referrer"
                />
              </div>
              <span className="text-base font-bold tracking-tight text-foreground">Mavly</span>
            </Link>
          </div>

          <div className="hidden lg:block" />

          {/* Centered Auth Card */}
          <main className="mx-auto my-8 w-full max-w-[400px]">
            <div className="rounded-3xl border border-border bg-white p-7 shadow-[0_16px_48px_-16px_rgba(0,8,18,0.1)] sm:p-10">
              <div className="flex flex-col items-center text-center">
                <div className="mb-5 flex h-14 w-14 shrink-0 select-none items-center justify-center overflow-hidden rounded-2xl border border-border bg-white p-1.5 shadow-xs">
                  <Image
                    src="/applogo/applogo.png"
                    alt="Mavly Logo"
                    width={48}
                    height={48}
                    className="h-full w-full rounded-xl object-contain"
                    priority
                    referrerPolicy="no-referrer"
                  />
                </div>

                <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[26px]">
                  Welcome to Mavly
                </h1>
                <p className="mt-2 max-w-[260px] text-sm text-muted-foreground">
                  Sign in to keep building with AI.
                </p>
              </div>

              <div className="mt-8 flex flex-col gap-3">
                {error ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-destructive/25 bg-destructive-subtle px-3.5 py-3 text-xs text-destructive-subtle-foreground sm:text-sm"
                  >
                    <span className="shrink-0 font-semibold">
                      {supabaseConfigProblem() ? "Sign-in unavailable." : "Sign-in failed."}
                    </span>
                    <span className="min-w-0">{error}</span>
                  </div>
                ) : null}

                <button
                  type="button"
                  disabled={!!loadingProvider}
                  onClick={() => void beginOAuth("google")}
                  className="flex h-12 w-full cursor-pointer select-none items-center justify-center gap-3 rounded-xl bg-[var(--brand-blue)] px-4 text-sm font-semibold text-white shadow-xs transition-colors duration-150 hover:bg-[var(--brand-blue-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-65"
                >
                  {loadingProvider === "google" ? (
                    <Loader2 className="h-4 w-4 animate-spin text-white" />
                  ) : (
                    <span className="grid size-6 place-items-center rounded-full bg-white">
                      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          fill="#4285F4"
                          d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.17z"
                        />
                        <path
                          fill="#34A853"
                          d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.34 24 12 24z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.17 0 9.97 0 12s.45 3.83 1.25 5.42l4.03-3.15z"
                        />
                        <path
                          fill="#EA4335"
                          d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.34 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z"
                        />
                      </svg>
                    </span>
                  )}
                  <span>Continue with Google</span>
                </button>

                <button
                  type="button"
                  disabled={!!loadingProvider}
                  onClick={() => void beginOAuth("github")}
                  className="flex h-12 w-full cursor-pointer select-none items-center justify-center gap-3 rounded-xl border border-border bg-white px-4 text-sm font-semibold text-foreground shadow-xs transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[#F3F3F3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-65"
                >
                  {loadingProvider === "github" ? (
                    <Loader2 className="h-4 w-4 animate-spin text-foreground" />
                  ) : (
                    <svg
                      className="h-4 w-4 shrink-0 fill-current text-foreground"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        clipRule="evenodd"
                        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
                      />
                    </svg>
                  )}
                  <span>Continue with GitHub</span>
                </button>
              </div>

              <div className="mt-8 border-t border-border pt-6 text-center">
                <p className="text-balance text-xs leading-relaxed text-muted-foreground">
                  By continuing, you agree to our{" "}
                  <Link
                    href="/terms"
                    className="whitespace-nowrap text-foreground underline underline-offset-2 transition-colors hover:text-[var(--brand-blue)]"
                  >
                    Terms of Service
                  </Link>{" "}
                  and{" "}
                  <Link
                    href="/privacy"
                    className="whitespace-nowrap text-foreground underline underline-offset-2 transition-colors hover:text-[var(--brand-blue)]"
                  >
                    Privacy Policy
                  </Link>
                  .
                </p>
              </div>
            </div>
          </main>

          <footer className="w-full py-2 text-center text-xs text-muted-foreground">
            © {new Date().getFullYear()} Mavly. All rights reserved.
          </footer>
        </div>
      </div>
    </div>
  );
}
