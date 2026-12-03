"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";

const PLACEHOLDER_SUGGESTIONS = [
  "creativestudio.dev",
  "myaistartup.com",
  "coffeeshop.cafe",
];

const BORDER_GRADIENT =
  "linear-gradient(135deg, #3385F9 0%, #7C3AED 36%, #F9266F 70%, #FB923C 100%)";

const ELLIPSE_ARC_GRADIENT =
  "radial-gradient(ellipse 50% 50% at 50% 50%, #FFFFFF 0%, #FFFFFF 22%, #F0F7FF 36%, #C3DDFF 48%, #8DBBFF 59%, #599DFB 68%, #3385F9 76%, #2052AD 85%, #142F70 92%, rgba(0, 8, 18, 0) 100%)";

/**
 * Full-width cinematic Domain Search hero section.
 *
 * Two independent oversized elliptical gradient arcs (an upper arc curving
 * downward and a lower inverted arc curving upward) surround an uninterrupted
 * deep-black (#000812) central region where the Domain Search content sits.
 *
 * Presentation only — no domain search API or registrar lookup.
 */
export function DomainSearchHero() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [value, setValue] = useState("");
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (paused) return;

    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % PLACEHOLDER_SUGGESTIONS.length);
    }, 2800);

    return () => window.clearInterval(timer);
  }, [paused]);

  return (
    <section className="relative flex min-h-[780px] w-full flex-col items-center justify-center overflow-hidden bg-[#000812] px-4 py-60 sm:min-h-[940px] sm:px-6 sm:py-72 lg:min-h-[1060px] lg:py-80">
      {/* ── Upper curved elliptical atmospheric arc ───────────────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[280px] overflow-hidden sm:h-[340px] lg:h-[400px]"
      >
        {/* Oversized upper ellipse curving downward into #000812 */}
        <div
          className="absolute left-1/2 -top-[390px] h-[620px] w-[175%] -translate-x-1/2 sm:-top-[440px] sm:h-[730px] sm:w-[150%] lg:-top-[520px] lg:h-[880px] lg:w-[136%]"
          style={{ backgroundImage: ELLIPSE_ARC_GRADIENT }}
        />

        {/* Soft seamless top edge anchor into pure white (elliptical, no horizontal stripe) */}
        <div
          className="absolute inset-x-0 top-0 h-24 sm:h-28 lg:h-32"
          style={{
            background:
              "radial-gradient(ellipse 135% 100% at 50% 0%, #FFFFFF 0%, rgba(255, 255, 255, 0.92) 38%, rgba(240, 247, 255, 0.36) 68%, transparent 100%)",
          }}
        />
      </div>

      {/* ── Lower inverted curved elliptical atmospheric arc ──────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[280px] overflow-hidden sm:h-[340px] lg:h-[400px]"
      >
        {/* Oversized lower ellipse curving upward from below into #000812 */}
        <div
          className="absolute left-1/2 -bottom-[390px] h-[620px] w-[175%] -translate-x-1/2 sm:-bottom-[440px] sm:h-[730px] sm:w-[150%] lg:-bottom-[520px] lg:h-[880px] lg:w-[136%]"
          style={{ backgroundImage: ELLIPSE_ARC_GRADIENT }}
        />

        {/* Soft seamless bottom edge anchor into pure white (elliptical, no horizontal stripe) */}
        <div
          className="absolute inset-x-0 bottom-0 h-24 sm:h-28 lg:h-32"
          style={{
            background:
              "radial-gradient(ellipse 135% 100% at 50% 100%, #FFFFFF 0%, rgba(255, 255, 255, 0.92) 38%, rgba(240, 247, 255, 0.36) 68%, transparent 100%)",
          }}
        />
      </div>

      {/* ── Centered Domain Search content in the deep-black central region ─ */}
      <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center text-center">
        <p className="mb-3 text-sm font-semibold tracking-wide text-[#3385F9] sm:text-base">
          Find the perfect domain
        </p>

        <h2 className="mb-8 text-3xl font-bold leading-[1.12] tracking-tight text-white sm:mb-10 sm:text-5xl md:text-[3.25rem]">
          Secure Your Own Domain Today
        </h2>

        <div className="relative z-10 w-full max-w-[660px]">
          {/* Restrained cool blue + warm pink/orange ambient shadows */}
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -inset-4 rounded-[28px] blur-xl transition-opacity duration-300 ${
              focused ? "opacity-90" : "opacity-60"
            }`}
            style={{
              backgroundImage:
                "radial-gradient(58% 120% at 24% 50%, rgba(51, 133, 249, 0.28) 0%, transparent 72%), radial-gradient(58% 120% at 76% 50%, rgba(249, 38, 111, 0.16) 0%, rgba(251, 146, 60, 0.12) 45%, transparent 74%)",
            }}
          />

          {/* Soft perimeter glow hugging the multicolor border */}
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -inset-[1.5px] rounded-[20px] blur-[6px] transition-opacity duration-300 ${
              focused ? "opacity-85" : "opacity-55"
            }`}
            style={{ backgroundImage: BORDER_GRADIENT }}
          />

          {/* Multicolor illuminated border wrapping full perimeter */}
          <div
            className="relative rounded-[20px] p-[2px] shadow-[0_18px_46px_-14px_rgba(51,133,249,0.3),0_10px_28px_-12px_rgba(249,38,111,0.16)]"
            style={{ backgroundImage: BORDER_GRADIENT }}
          >
            <div
              role="search"
              className="relative flex h-14 items-center gap-3 rounded-[18px] bg-white px-4 sm:h-[60px] sm:px-5"
            >
              <Search
                className="h-5 w-5 shrink-0 text-black/45"
                strokeWidth={2.1}
                aria-hidden="true"
              />

              <div className="relative min-w-0 flex-1">
                <input
                  ref={inputRef}
                  type="text"
                  name="domain"
                  aria-label="Search for a domain"
                  autoComplete="off"
                  spellCheck={false}
                  value={value}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setPaused(true);
                  }}
                  onFocus={() => {
                    setFocused(true);
                    setPaused(true);
                  }}
                  onBlur={() => setFocused(false)}
                  onMouseDown={() => setPaused(true)}
                  className="h-10 w-full bg-transparent text-base font-medium text-black outline-none"
                />

                {value.length === 0 && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 flex items-center text-base font-medium text-black/40 transition-opacity duration-500"
                  >
                    <span className="truncate">{PLACEHOLDER_SUGGESTIONS[index]}</span>
                  </span>
                )}
              </div>

              <button
                type="button"
                aria-label="Search domains"
                onClick={() => inputRef.current?.focus()}
                className="group grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-xl text-[#000812] transition-colors hover:bg-[#F0F7FF] hover:text-[#3385F9] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3385F9] focus-visible:ring-offset-2"
              >
                <ArrowUpRight
                  className="h-5 w-5 transition-transform duration-200 ease-out group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                  strokeWidth={2.25}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>

        <Link
          href="/dashboard"
          className="mt-4 cursor-pointer text-xs font-medium text-[#cbd5e1] transition-colors hover:text-white"
        >
          Already Have One? Transfer Your Domain
        </Link>
      </div>
    </section>
  );
}
