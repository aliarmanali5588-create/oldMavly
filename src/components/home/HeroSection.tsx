"use client";

import { useState, useEffect, useCallback } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { ArrowUp, Loader2, AlertCircle } from "lucide-react";
import { AnimatedPlaceholder } from "@/components/builder/AnimatedPlaceholder";
import { ThreeDModeButton } from "@/components/prompt/ThreeDModeButton";
import { shouldSubmitPrompt } from "@/lib/animated-placeholder";
import { routeInitialMessage } from "@/lib/workspace/initial-route";

const DRAFT_KEY = "mavly.home.prompt.draft";

const HERO_KEYWORDS = [
  "Interactive",
  "Beautiful",
  "Professional",
  "Animated",
  "Creative",
  "Business-Ready",
] as const;

const HERO_PROMPTS = [
  "Build a premium website for my architecture studio with project galleries and booking.",
  "Create an elegant portfolio for a creative agency with smooth case study pages.",
  "Build an interactive website for my SaaS startup with pricing tiers and docs.",
  "Create a modern ecommerce storefront for a specialty coffee roastery.",
] as const;

/**
 * Hero Section — scenic sky & landscape backdrop, transparent navbar clearance,
 * animated keyword headline, and the translucent glass + white AI prompt composer.
 */
export function HeroSection() {
  const router = useRouter();
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [threeDMode, setThreeDMode] = useState(false);
  const [keywordIndex, setKeywordIndex] = useState(0);

  useEffect(() => {
    try {
      const parked = window.sessionStorage.getItem(DRAFT_KEY);
      if (!parked) return;
      window.sessionStorage.removeItem(DRAFT_KEY);
      setPrompt(parked);
    } catch {
      /* Storage unavailable: nothing to restore. */
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const interval = window.setInterval(() => {
      setKeywordIndex((current) => (current + 1) % HERO_KEYWORDS.length);
    }, 2800);

    return () => window.clearInterval(interval);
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
          preferredLanguage: routeInitialMessage(
            value,
            typeof navigator !== "undefined" ? navigator.language : "en",
          ).language,
        }),
      });

      const body = await response.json().catch(() => ({}));

      if (response.status === 401 || response.status === 403) {
        try {
          window.sessionStorage.setItem(DRAFT_KEY, value);
        } catch {
          /* Ignore storage quota errors */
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

  const showAnimatedPlaceholder = prompt.length === 0 && !focused;
  const activeKeyword = HERO_KEYWORDS[keywordIndex];

  return (
    <section className="relative isolate overflow-hidden">
      {/* Scenic Sky & Landscape Backdrop */}
      <div className="absolute inset-0 -z-10">
        <Image
          src="/HomeBanner.webp"
          alt=""
          fill
          priority
          sizes="100vw"
          className="object-cover object-center"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-[#000812]/35 via-[#000812]/15 to-[#000812]/42" />
      </div>

      <div className="mx-auto flex min-h-[40rem] w-full max-w-5xl flex-col items-center justify-center px-4 pb-24 pt-36 text-center sm:min-h-[45rem] sm:px-6 sm:pt-44 md:min-h-[49rem] md:pb-32">
        {/* Headline with animated keyword */}
        <h1 className="max-w-4xl text-4xl font-bold leading-[1.08] tracking-[-0.03em] text-white sm:text-5xl md:text-6xl lg:text-[4.25rem]">
          <span>Build </span>
          <span className="inline-flex items-center justify-center align-baseline">
            <span
              key={activeKeyword}
              className="mavly-keyword-enter inline-block rounded-xl bg-white/15 px-3 py-0.5 backdrop-blur-md ring-1 ring-white/30"
            >
              <span className="mavly-heading-highlight-light">{activeKeyword}</span>
            </span>
          </span>
          <span className="block sm:inline"> Websites</span>
        </h1>

        <p className="mt-5 max-w-xl text-base leading-relaxed text-white/90 sm:text-lg">
          Tell Mavly what you do. It designs, builds, and publishes a complete website you can
          refine in plain language.
        </p>

        {/* ── THE PREMIUM AI PROMPT COMPOSER ── */}
        <div className="mt-9 w-full max-w-3xl sm:mt-11">
          <div className="mavly-glass-frame rounded-[28px] p-2.5 transition-all duration-200 sm:p-3">
            <div
              className={`relative rounded-[20px] border bg-white text-left transition-all duration-200 ${
                error
                  ? "border-destructive/50 ring-4 ring-destructive/15"
                  : "border-black/[0.08] hover:border-black/[0.15] focus-within:border-[var(--brand-blue)]/65 focus-within:ring-4 focus-within:ring-[var(--brand-blue)]/15"
              }`}
            >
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
                  placeholder="Describe the website you want to build..."
                  aria-label="Describe the website you want to build"
                  style={showAnimatedPlaceholder ? { caretColor: "transparent" } : undefined}
                  className="block min-h-[108px] w-full resize-none bg-transparent px-5 pb-3 pt-5 text-left text-[15px] leading-relaxed text-black outline-none placeholder:text-muted-foreground disabled:opacity-60 sm:min-h-[120px] sm:text-base"
                  onKeyDown={(event) => {
                    if (shouldSubmitPrompt(event.key, event.shiftKey)) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                />
                <AnimatedPlaceholder
                  active={showAnimatedPlaceholder}
                  prompts={HERO_PROMPTS}
                  respectReducedMotion
                />
              </div>

              {/* Composer control bar */}
              <div className="flex items-center justify-between gap-3 border-t border-black/[0.06] px-4 py-3">
                <div className="flex items-center gap-2">
                  <ThreeDModeButton
                    selected={threeDMode}
                    onToggle={() => setThreeDMode((current) => !current)}
                    disabled={submitting}
                  />
                </div>

                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={submitting || prompt.trim().length === 0}
                  aria-label="Start building"
                  className="inline-flex size-10 items-center justify-center rounded-full bg-[var(--brand-blue)] text-white shadow-[0_4px_14px_rgba(51,133,249,0.38)] transition-all duration-150 hover:bg-[var(--brand-blue-hover)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowUp className="h-4 w-4 stroke-[2.25]" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-3 inline-flex items-center gap-2 rounded-xl border border-destructive/25 bg-white/95 px-4 py-2.5 text-xs font-medium text-destructive shadow-md backdrop-blur-md"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
