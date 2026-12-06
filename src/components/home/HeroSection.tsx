"use client";

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Loader2, AlertCircle, Sparkles, Trash2 } from "lucide-react";
import { AnimatedPlaceholder } from "@/components/builder/AnimatedPlaceholder";
import { ThreeDModeButton } from "@/components/prompt/ThreeDModeButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
  "Storytelling",
  "3D",
] as const;

const HERO_PROMPTS = [
  "Build a premium website for my architecture studio with project galleries and booking.",
  "Create an elegant portfolio for a creative agency with smooth case study pages.",
  "Build an interactive website for my SaaS startup with pricing tiers and docs.",
  "Create a modern ecommerce storefront for a specialty coffee roastery.",
] as const;

/**
 * ═══ MINIMAL BROWSER SPEECH RECOGNITION CONTRACT ═════════════════════════
 *
 * Speech recognition is still a non-standard API in most browsers. The DOM
 * types ship the newer `SpeechRecognition` surface inconsistently, and Safari
 * only exposes `webkitSpeechRecognition`, so the small subset we use is typed
 * here instead of depending on a lib that may or may not be present.
 */
type SpeechResultAlternative = { transcript: string };
type SpeechResult = { isFinal: boolean } & ArrayLike<SpeechResultAlternative>;
type SpeechResultEvent = { results: ArrayLike<SpeechResult> };
type SpeechErrorEvent = { error: string };

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

function speechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const scoped = window as typeof window & {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return scoped.SpeechRecognition ?? scoped.webkitSpeechRecognition ?? null;
}

function speechErrorMessage(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was blocked. Allow it in your browser settings and try again.";
    case "audio-capture":
      return "No microphone was found. Check your device and try again.";
    case "network":
      return "Speech recognition needs a connection right now. Check your network and try again.";
    case "no-speech":
      return "No speech was detected. Press the microphone and try again.";
    default:
      return "Speech recognition stopped. You can try again or type your prompt.";
  }
}

/**
 * Hero Section — scenic sky & landscape backdrop, transparent navbar clearance,
 * animated keyword headline, and the translucent glass + white AI prompt composer.
 */
export function HeroSection() {
  const router = useRouter();
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [focused, setFocused] = useState(false);
  const [threeDMode, setThreeDMode] = useState(false);
  const [keywordIndex, setKeywordIndex] = useState(0);
  const [isKeywordExiting, setIsKeywordExiting] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const keywordSlotRef = useRef<HTMLSpanElement>(null);
  const activeKeywordRef = useRef<HTMLSpanElement>(null);
  const keywordIndexRef = useRef(0);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const dictationBaseRef = useRef({ before: "", after: "" });
  const promptRef = useRef("");

  useEffect(() => {
    promptRef.current = prompt;
  }, [prompt]);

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

    let switchTimer: number | undefined;
    const interval = window.setInterval(() => {
      setIsKeywordExiting(true);
      switchTimer = window.setTimeout(() => {
        const nextIndex = (keywordIndexRef.current + 1) % HERO_KEYWORDS.length;
        keywordIndexRef.current = nextIndex;
        setKeywordIndex(nextIndex);
        setIsKeywordExiting(false);
      }, 420);
    }, 2800);

    return () => {
      window.clearInterval(interval);
      if (switchTimer !== undefined) window.clearTimeout(switchTimer);
    };
  }, []);

  useLayoutEffect(() => {
    const slot = keywordSlotRef.current;
    const active = activeKeywordRef.current;
    if (!slot || !active) return;

    const measure = () => {
      slot.style.width = `${active.getBoundingClientRect().width}px`;
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(active);

    return () => {
      observer.disconnect();
    };
  }, [keywordIndex]);

  // Never leave the microphone open after navigating away.
  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
    };
  }, []);

  // The add menu closes on Escape and on any click outside the button/menu.
  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (addMenuRef.current?.contains(target)) return;
      if (addButtonRef.current?.contains(target)) return;
      setAddMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setAddMenuOpen(false);
      addButtonRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [addMenuOpen]);

  const submit = useCallback(async () => {
    const value = prompt.trim();
    if (!value || submitting) return;

    // A prompt that is sent stops dictation; nothing is submitted automatically
    // by speech recognition itself.
    try {
      recognitionRef.current?.stop();
    } catch {
      /* recognition may already have ended */
    }
    setListening(false);
    setAddMenuOpen(false);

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

  /**
   * ═══ MICROPHONE — DICTATE INTO THE EXISTING PROMPT ══════════════════════
   *
   * Recognition appends to the text that exists when the user taps the
   * microphone. Interim results replace only the dictated span, so typed text is
   * never lost and the user can keep editing afterwards. Nothing is submitted
   * automatically.
   */
  const toggleDictation = useCallback(() => {
    if (submitting) return;

    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        /* recognition may already have ended */
      }
      setListening(false);
      return;
    }

    const Recognition = speechRecognitionConstructor();
    if (!Recognition) {
      setVoiceNotice("Speech to text is not supported in this browser. You can type your prompt instead.");
      return;
    }

    setVoiceNotice(null);
    // Dictation always appends to what the user already wrote; existing text is
    // never replaced or cleared.
    const current = promptRef.current;
    dictationBaseRef.current = { before: current, after: "" };

    const recognition = new Recognition();
    recognitionRef.current = recognition;
    recognition.lang = navigator.language || "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      let transcript = "";
      for (let index = 0; index < event.results.length; index += 1) {
        const alternative = event.results[index]?.[0];
        if (alternative?.transcript) transcript += alternative.transcript;
      }

      const spoken = transcript.trim();
      const { before, after } = dictationBaseRef.current;
      let next = before;
      if (spoken) {
        next = !before || /\s$/.test(before) ? `${before}${spoken}` : `${before} ${spoken}`;
      }
      if (after) {
        next = /^\s/.test(after) ? `${next}${after}` : `${next} ${after}`;
      }

      setPrompt(next);
      setError(null);
    };

    recognition.onerror = (event) => {
      if (event.error === "aborted") return;
      setListening(false);
      setVoiceNotice(speechErrorMessage(event.error));
    };

    recognition.onend = () => {
      setListening(false);
      recognitionRef.current = null;
    };

    try {
      recognition.start();
      setListening(true);
    } catch {
      setListening(false);
      recognitionRef.current = null;
      setVoiceNotice("Speech recognition could not start. Please try again.");
    }
  }, [listening, submitting]);

  const addPromptIdea = (idea: string) => {
    setPrompt((current) => {
      const next = !current.trim()
        ? idea
        : /\s$/.test(current)
          ? `${current}${idea}`
          : `${current} ${idea}`;
      promptRef.current = next;
      return next;
    });
    setError(null);
    setVoiceNotice(null);
    setAddMenuOpen(false);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus({ preventScroll: true });
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
  };

  const showAnimatedPlaceholder = prompt.length === 0 && !focused && !listening;
  const activeKeyword = HERO_KEYWORDS[keywordIndex];
  const canSubmit = prompt.trim().length > 0 && !submitting;

  return (
    <section data-home-hero className="relative isolate overflow-hidden">
      {/* Scenic Sky & Landscape Backdrop */}
      <div className="absolute inset-0 -z-10">
        <Image
          src="/homebanner.avif"
          alt=""
          fill
          priority
          sizes="100vw"
          className="object-cover object-center"
        />
        {/* Soft backdrop contrast scrim over the landscape */}
        <div className="absolute inset-0 bg-white/15 backdrop-blur-[2px]" />
        <div className="absolute inset-0 bg-gradient-to-b from-black/35 via-black/15 to-black/45" />
      </div>

      <div className="relative mx-auto min-h-[52rem] w-full max-w-5xl px-4 text-center sm:min-h-[50rem] sm:px-6 md:min-h-[52rem] lg:min-h-[55rem]">
        {/*
          A stable headline region.

          The measured keyword slot animates to each word's width. The surrounding
          words stay in the same centered inline composition and move apart or
          together symmetrically as the slot expands and contracts.
        */}
        <div className="absolute inset-x-4 top-16 flex min-h-[13.5rem] flex-col items-center justify-center sm:inset-x-6 sm:top-20 sm:min-h-[12rem] md:top-24 md:min-h-[13rem] lg:min-h-[14rem]">
          <h1 className="mx-auto flex w-full max-w-[72rem] flex-col items-center text-[clamp(2rem,7.2vw,3.5rem)] font-semibold leading-[1.05] tracking-[-0.04em] text-white sm:text-[clamp(2.5rem,5.72vw,4.25rem)] lg:text-[clamp(3.3rem,5.4vw,4.75rem)]">
            <span className="relative inline-flex items-baseline justify-center whitespace-nowrap">
              <span className="w shrink-0 whitespace-nowrap pr-[0.2em]" style={{ "--i": 0 } as React.CSSProperties}>Build</span>
              <span
                ref={keywordSlotRef}
                className="relative inline-grid h-[1.4em] shrink-0 grid-cols-1 items-center justify-items-center overflow-hidden align-baseline transition-[width] duration-[420ms] ease-[var(--ease)]"
              >
                <span
                  key={activeKeyword}
                  ref={activeKeywordRef}
                  className={`col-start-1 row-start-1 w-max justify-self-center whitespace-nowrap rounded-[16px] px-[0.16em] py-[0.06em] ring-1 ring-white/30 ${
                    isKeywordExiting
                      ? "mavly-keyword-exit bg-white/15 backdrop-blur-md"
                      : "mavly-keyword-enter bg-white/15 backdrop-blur-md"
                  }`}
                >
                  <span className="text-[var(--peach)]">{activeKeyword}</span>
                </span>
              </span>
              <span className="w shrink-0 whitespace-nowrap pl-[0.2em]" style={{ "--i": 1 } as React.CSSProperties}>Websites</span>
            </span>
          </h1>

          <p className="mt-5 max-w-xl text-base leading-relaxed text-white/90 sm:text-lg">
            Tell Mavly what you do. It designs, builds, and publishes a complete website you can
            refine in plain language.
          </p>
        </div>

        {/* ── THE MAVLY AI PROMPT COMPOSER ── */}
        <div className="absolute left-1/2 top-1/2 w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 -translate-y-1/2">
          <div className="rounded-[28px] border border-white/60 bg-white/85 p-2 shadow-[var(--sh-3)] backdrop-blur-md transition-all duration-200 sm:p-2.5">
            <div
              className={`relative rounded-[20px] border bg-[var(--surface)] text-left transition-[border-color,box-shadow] duration-200 ${
                error
                  ? "border-[var(--err)]/45 ring-4 ring-[var(--err)]/10"
                  : "border-[var(--line)] hover:border-[var(--line-strong)] focus-within:border-[var(--ink)] focus-within:shadow-[0_0_0_4px_var(--accent-soft)]"
              }`}
            >
              <div className="relative">
                <textarea
                  ref={textareaRef}
                  value={prompt}
                  onChange={(event) => {
                    promptRef.current = event.target.value;
                    setPrompt(event.target.value);
                    if (error) setError(null);
                    if (voiceNotice) setVoiceNotice(null);
                  }}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  disabled={submitting}
                  rows={3}
                  placeholder="Describe the website you want to build..."
                  aria-label="Describe the website you want to build"
                  style={showAnimatedPlaceholder ? { caretColor: "transparent" } : undefined}
                  className="block min-h-[108px] w-full resize-none bg-transparent px-5 pb-2 pt-5 text-left text-[15px] leading-relaxed text-black outline-none focus-visible:outline-none placeholder:text-muted-foreground disabled:opacity-60 sm:min-h-[120px] sm:text-base"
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

                {/* Listening is signalled without changing the composer's size. */}
                {listening && (
                  <span className="pointer-events-none absolute right-4 top-4 inline-flex items-center gap-1.5 rounded-full bg-[var(--peach-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink)]">
                    <span className="size-1.5 animate-pulse rounded-full bg-[var(--accent)] motion-reduce:animate-none" aria-hidden="true" />
                    Listening
                  </span>
                )}
              </div>

              {/* Composer control bar */}
              <div className="flex items-center justify-between gap-3 border-t border-black/[0.05] px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <div className="relative">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          ref={addButtonRef}
                          type="button"
                          onClick={() => setAddMenuOpen((current) => !current)}
                          disabled={submitting}
                          aria-label="Add to prompt"
                          aria-haspopup="menu"
                          aria-expanded={addMenuOpen}
                          className="inline-flex size-10 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] shadow-[var(--sh-1)] transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none hover:border-[var(--line-strong)] hover:bg-[var(--peach-soft)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2 active:scale-95 disabled:pointer-events-none disabled:opacity-40"
                        >
                          {/* Exact supplied asset. */}
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src="/assets/icons/oblo4.svg"
                            alt=""
                            aria-hidden="true"
                            width={16}
                            height={16}
                            className="h-4 w-4"
                          />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" sideOffset={8}>Add</TooltipContent>
                    </Tooltip>

                    {addMenuOpen && (
                      <div
                        ref={addMenuRef}
                        role="menu"
                        aria-label="Add to prompt"
                        className="absolute bottom-full left-0 z-30 mb-2 w-[min(18rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-black/[0.07] bg-white p-1.5 text-left shadow-[0_18px_48px_-12px_rgba(0,8,18,0.28)]"
                      >
                        <p className="px-2.5 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                          Add to prompt
                        </p>
                        {HERO_PROMPTS.slice(0, 3).map((idea) => (
                          <button
                            key={idea}
                            type="button"
                            role="menuitem"
                            onClick={() => addPromptIdea(idea)}
                            className="flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left text-[13px] leading-snug text-foreground outline-none transition-colors duration-150 hover:bg-[var(--muted)] focus-visible:bg-[var(--muted)]"
                          >
                            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                            <span className="line-clamp-2">{idea}</span>
                          </button>
                        ))}
                        {prompt.trim().length > 0 && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              promptRef.current = "";
                              setPrompt("");
                              setError(null);
                              setAddMenuOpen(false);
                              textareaRef.current?.focus({ preventScroll: true });
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[13px] text-muted-foreground outline-none transition-colors duration-150 hover:bg-[var(--muted)] hover:text-foreground focus-visible:bg-[var(--muted)]"
                          >
                            <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            Clear prompt
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="rounded-full border border-black/[0.07] bg-black/[0.035] shadow-sm transition-colors hover:bg-black/[0.06]">
                    <ThreeDModeButton
                      selected={threeDMode}
                      onToggle={() => setThreeDMode((current) => !current)}
                      disabled={submitting}
                    />
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={toggleDictation}
                        disabled={submitting}
                        aria-label={listening ? "Stop dictation" : "Speech to text"}
                        aria-pressed={listening}
                        className={`inline-flex size-10 items-center justify-center rounded-full border transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2 active:scale-95 disabled:pointer-events-none disabled:opacity-40 ${
                          listening
                            ? "border-[var(--accent)]/30 bg-[var(--peach-soft)] text-[var(--accent)]"
                            : "border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] shadow-[var(--sh-1)] hover:border-[var(--line-strong)] hover:bg-[var(--peach-soft)] hover:text-[var(--ink)]"
                        }`}
                      >
                        {/* Exact supplied asset. */}
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src="/assets/icons/oblo3.svg"
                          alt=""
                          aria-hidden="true"
                          width={16}
                          height={16}
                          className={`h-4 w-4 ${listening ? "animate-pulse motion-reduce:animate-none" : ""}`}
                        />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      {listening ? "Stop listening" : "Speech to text"}
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={() => void submit()}
                        disabled={!canSubmit}
                        aria-label="Build website"
                        className="inline-flex size-10 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--bg)] shadow-[var(--sh-2)] transition-[background-color,box-shadow,transform] duration-200 ease-[var(--ease)] outline-none hover:-translate-y-0.5 hover:bg-[var(--accent)] hover:text-white hover:shadow-[var(--sh-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none"
                      >
                        {submitting ? (
                          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        ) : (
                          /* Exact supplied asset, tinted white for the blue button. */
                          /* eslint-disable-next-line @next/next/no-img-element */
                          <img
                            src="/assets/icons/oblo2.svg"
                            alt=""
                            aria-hidden="true"
                            width={18}
                            height={18}
                            className="h-[18px] w-[18px] brightness-0 invert"
                          />
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>Build website</TooltipContent>
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>

          <span className="sr-only" role="status" aria-live="polite">
            {listening ? "Listening. Speak now. Press the microphone again to stop." : ""}
          </span>

          {error && (
            <div
              role="alert"
              className="absolute left-1/2 top-full mt-3 inline-flex max-w-full -translate-x-1/2 items-center gap-2 rounded-xl border border-destructive/25 bg-white/95 px-4 py-2.5 text-xs font-medium text-destructive shadow-md backdrop-blur-md"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {voiceNotice && !error && (
            <div
              role="status"
              aria-live="polite"
              className="absolute left-1/2 top-full mt-3 inline-flex max-w-full -translate-x-1/2 items-center gap-2 rounded-xl border border-black/[0.08] bg-white/95 px-4 py-2.5 text-xs font-medium text-foreground shadow-md backdrop-blur-md"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{voiceNotice}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
