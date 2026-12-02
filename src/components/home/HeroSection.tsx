"use client";

import { useState, useEffect, useCallback } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { ArrowUp, Loader2 } from "lucide-react";
import { AnimatedPlaceholder } from "@/components/builder/AnimatedPlaceholder";
import { shouldSubmitPrompt } from "@/lib/animated-placeholder";
import { routeInitialMessage } from "@/lib/workspace/initial-route";

/**
 * ═══ THE HERO ═════════════════════════════════════════════════════════════
 *
 * A full-width scenic background with ONE chat panel sitting on it.
 *
 * ⚠️ THERE IS EXACTLY ONE CHAT INPUT ON THIS PAGE. The previous hero had a
 * showcase carousel and two OAuth buttons; both are gone. The Google and
 * GitHub buttons live on `/login`, which is untouched — this page no longer
 * offers them.
 *
 * ⚠️ THE SUBMISSION PATH IS THE EXISTING ONE. A prompt is posted to
 * `/api/conversations` exactly as the builder dashboard does it, and the user
 * is routed to the conversation. No new pipeline, no new endpoint.
 *
 * ⚠️ AN ANONYMOUS VISITOR CANNOT CREATE A CONVERSATION. The route requires an
 * authenticated user, so a 401 sends them to `/login` with the prompt kept in
 * sessionStorage rather than silently losing what they typed.
 */

/** Where a prompt typed before signing in is parked. */
const DRAFT_KEY = "mavly.home.prompt.draft";

export function HeroSection() {
  const router = useRouter();
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);

  /**
   * ═══ RESTORE A PARKED PROMPT ══════════════════════════════════════════
   *
   * A visitor who typed a prompt and was sent to sign in gets it back here
   * instead of finding an empty box. The draft is removed as soon as it is
   * read, so it is restored exactly once.
   */
  useEffect(() => {
    try {
      const parked = window.sessionStorage.getItem(DRAFT_KEY);
      if (!parked) return;
      window.sessionStorage.removeItem(DRAFT_KEY);
      setPrompt(parked);
    } catch {
      /* Storage unavailable: nothing to restore, and nothing to report. */
    }
  }, []);

  const submit = useCallback(async () => {
    const value = prompt.trim();
    if (!value || submitting) return;

    setSubmitting(true);
    setError(null);

    const clientRequestId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    try {
      const response = await fetch("/api/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          title: value.replace(/\s+/gu, " ").slice(0, 80),
          message: value,
          clientRequestId,
          preferredProjectType: "website",
          /* The same language hint the dashboard sends, so a non-English
             prompt is routed in its own language rather than defaulting. */
          preferredLanguage: routeInitialMessage(
            value,
            typeof navigator !== "undefined" ? navigator.language : "en",
          ).language,
        }),
      });

      const body = await response.json().catch(() => ({}));

      /* Not signed in: keep the prompt and send them to sign in. */
      if (response.status === 401 || response.status === 403) {
        try {
          window.sessionStorage.setItem(DRAFT_KEY, value);
        } catch {
          /* A blocked storage quota must not block the redirect. */
        }
        router.push("/login");
        return;
      }

      if (!response.ok || body?.ok !== true || !body?.data?.conversation?.id) {
        setError(
          typeof body?.error === "string" && body.error
            ? body.error
            : "Could not start your project. Please try again.",
        );
        return;
      }

      router.push(`/conversation/${body.data.conversation.id}`);
    } catch {
      setError("Mavly could not reach the server. Your prompt is still here; please retry.");
    } finally {
      setSubmitting(false);
    }
  }, [prompt, submitting, router]);

  /* The animated placeholder sits over an empty box only. */
  const showAnimatedPlaceholder = prompt.length === 0 && !focused;

  return (
    <section className="relative isolate overflow-hidden">
      {/* ── BACKGROUND ──────────────────────────────────────────────────
          The supplied banner, exactly as provided. `object-cover` keeps its
          aspect ratio while filling the frame; the overlay is what makes
          white text and a white panel legible on top of it. */}
      <div className="absolute inset-0 -z-10">
        <Image
          src="/HomeBanner.webp"
          alt=""
          fill
          priority
          sizes="100vw"
          className="object-cover object-center"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-black/30 to-black/55" />
      </div>

      <div className="mx-auto flex min-h-[36rem] w-full max-w-3xl flex-col items-center justify-center px-4 pb-20 pt-32 text-center sm:min-h-[40rem] sm:px-6 sm:pt-36 md:min-h-[44rem] md:pb-28">
        <h1 className="text-3xl font-bold leading-[1.15] tracking-tight text-white sm:text-4xl md:text-5xl">
          Build a website by describing it
        </h1>
        <p className="mt-4 max-w-xl text-sm leading-relaxed text-white/85 sm:text-base">
          Tell Mavly what you do. It designs, builds and publishes a site you can edit in plain
          language.
        </p>

        {/* ── THE ONE CHAT PANEL ─────────────────────────────────────── */}
        <div className="mt-8 w-full sm:mt-10">
          <div className="relative rounded-2xl border border-black/[0.06] bg-white shadow-[0_20px_50px_-12px_rgba(0,0,0,0.35)] transition-shadow duration-150 focus-within:shadow-[0_24px_60px_-12px_rgba(0,0,0,0.4)]">
            <div className="relative">
              <textarea
                value={prompt}
                onChange={(event) => {
                  setPrompt(event.target.value);
                  if (error) setError(null);
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                disabled={submitting}
                rows={3}
                placeholder="Describe the website you want to build…"
                aria-label="Describe the website you want to build"
                style={showAnimatedPlaceholder ? { caretColor: "transparent" } : undefined}
                className="block w-full resize-none bg-transparent px-5 pb-2 pt-5 text-left text-[15px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60"
                onKeyDown={(event) => {
                  if (shouldSubmitPrompt(event.key, event.shiftKey)) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
              <AnimatedPlaceholder active={showAnimatedPlaceholder} />
            </div>

            {/* Footer: the send action.
                ⚠️ NO ATTACH CONTROL HERE. The dashboard's composer can attach
                files because it has a project to upload them to; this box has
                none until the conversation exists, so an attach button would be
                a control that does nothing. It is omitted rather than faked. */}
            <div className="flex items-center justify-end gap-2 border-t border-black/[0.06] px-3 py-2.5">
              <button
                type="button"
                onClick={() => void submit()}
                disabled={submitting || prompt.trim().length === 0}
                aria-label="Start building"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-sm font-semibold text-white transition-colors duration-150 hover:bg-[var(--clay-brand-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowUp className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">{submitting ? "Starting" : "Build"}</span>
              </button>
            </div>
          </div>

          {error && (
            <p role="alert" className="mt-3 text-sm text-white">
              {error}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
